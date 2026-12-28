// LINE 私人管家 — Cloudflare Worker 接線生
// 職責：驗證 LINE webhook 簽章 → 只收「1:1 訊息」或「群組/聊天室中有 @ 自己」的文字訊息
//       → 存入 KV 佇列（TTL 24 小時）→ 用 replyToken 秒回（不扣 LINE 額度）。
// 沒 @ 的群組訊息直接丟棄、不儲存（隱私）。
// 另外提供受 Bearer 保護的 /queue、/ack、/push 給本機 poller 與提醒推播用。
//
// Secrets（在 Cloudflare 後台填，不要寫進程式或聊天）：
//   LINE_CHANNEL_SECRET        LINE Developers Console 的 Channel secret
//   LINE_CHANNEL_ACCESS_TOKEN  Channel access token (long-lived)
//   QUEUE_TOKEN                自訂長隨機字串，本機 poller 用同一組
// KV binding：QUEUE

const LINE_REPLY_URL = "https://api.line.me/v2/bot/message/reply";
const LINE_PUSH_URL = "https://api.line.me/v2/bot/message/push";
const QUEUE_TTL_SECONDS = 24 * 60 * 60;
// KV 節流（2026-12-26 修）：舊版每次 /queue 都 list，110 秒 poll＝785 list/日，
// 逼近免費 list 1,000/日（12/26 00:19 50% 警告主因）。改旗標：有訊息才寫
// pending，poll 先 get 旗標（read 額度 10 萬/日），沒訊息不 list；
// ?full=1 每小時強制 list 自我修復（24/日）。
const PENDING_KEY = "__pending__";
const ACK_TEXT = "收到，我先記下來";

// ---------- 簽章驗證 ----------
export async function verifySignature(channelSecret, bodyText, signatureB64) {
  if (!channelSecret || !signatureB64) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(channelSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(bodyText));
  const expected = btoa(String.fromCharCode(...new Uint8Array(mac)));
  return timingSafeEqual(expected, signatureB64);
}

export function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ---------- mention 過濾 ----------
// 只收文字訊息；1:1 全收；群組/聊天室必須有 @ 自己（mentionee.isSelf === true）。
export function shouldAccept(event) {
  if (!event || event.type !== "message") return false;
  if (!event.message || event.message.type !== "text") return false;
  const sourceType = event.source && event.source.type;
  if (sourceType === "user") return true;
  if (sourceType === "group" || sourceType === "room") {
    const mentionees =
      (event.message.mention && event.message.mention.mentionees) || [];
    return mentionees.some((m) => m && m.isSelf === true);
  }
  return false;
}

export function queueKey(event) {
  const ts = event.timestamp || Date.now();
  const id = (event.message && event.message.id) || "noid";
  return `${ts}-${id}`;
}

export function toQueueRecord(event) {
  const source = event.source || {};
  return {
    text: event.message.text,
    userId: source.userId || null,
    groupId: source.groupId || null,
    roomId: source.roomId || null,
    sourceType: source.type || null,
    replyToken: event.replyToken || null,
    timestamp: event.timestamp || null,
    messageId: event.message.id || null,
  };
}


// ---------- FixFlow AI 示範版（2026-12-28，自動門業） ----------
// 1:1 自動門訊息 → 秒回確認＋追問缺資訊（reply 不扣額度）→ 進佇列由 agent
// 分類/寫 Sheet/Email 老闆/push 一次確認。AI 不報價、不承諾到場時間。
// 案件狀態存 KV fixflow:open:<userId>（TTL 24h），補充訊息併同一案；
// fixflow:seen:<eventId> 去重；fixflow:seq:<日期> 案件序號。
// 即時性（2026-12-28 延遲修）：新案/緊急/資料齊全時 Worker 立即 push 老闆
// （fixflow:owner 存老闆 userId，POST /fixflow/owner 設定，不寫死程式碼），
// 不等 hook agent（實測 agent 段 3–6 分鐘）；agent 改背景同步 Sheet/Email。
// push 扣額度：每案最多新案 1 則＋資料齊全 1 則，補充未齊不推。
// 這些內部 key 不進 /queue 清單（isInternalKey 過濾），不影響原管家佇列。
// 關鍵字不用太泛的單字「門」，避免一般訊息誤判。
export const FIXFLOW_KEYWORDS = [
  "自動門", "感應門", "電動門", "玻璃門", "門弓器", "地鉸鏈",
  "LTN", "HOTRON", "感應器", "機組", "詢價", "估價", "保養",
  "遙控器沒反應", "感應不到", "門卡住", "門不開", "門不關", "門異音", "門馬達",
  "刷卡門禁", "門禁", "門感應", "門片", "裝門", "換門", "維修", "修理",
  // 次要詞（目標店家以自動門為主，捲門類保留但不主打）
  "鐵捲門", "捲門", "車庫門",
];
export const FIXFLOW_EMERGENCY = {
  "夾到人": "先切掉門的電源、不要硬拉門片；有人受傷先打 119，並讓傷者離開門的作動範圍。",
  "門掉下來": "先切掉門的電源、不要靠近或扶門片，清空門下方和周圍；有人受傷打 119。",
  "門失控": "先切掉門的電源、不要站在門的作動範圍內，也不要硬拉門片。",
  "冒煙": "先切掉門的電源、不要碰冒煙的馬達或控制箱，離開現場到安全的地方；有火勢直接打 119。",
  "漏電": "先切掉門的電源、不要碰門體和控制箱，離開現場到安全的地方。",
};

export function isFixflowText(text) {
  if (typeof text !== "string") return false;
  const t = text.trim();
  if (t.startsWith("維修")) return true;
  return FIXFLOW_KEYWORDS.some((k) => t.includes(k)) ||
    Object.keys(FIXFLOW_EMERGENCY).some((k) => t.includes(k));
}

export function classifyFixflow(text) {
  const t = String(text || "");
  const emergencyKey = Object.keys(FIXFLOW_EMERGENCY).find((k) => t.includes(k));
  if (emergencyKey) {
    return { category: "緊急", urgency: "high", emergency: true, safety: FIXFLOW_EMERGENCY[emergencyKey] };
  }
  let category = "自動門維修";
  if (/詢價|LTN|HOTRON|感應器|機組/.test(t) && !/新裝|安裝|換新|裝門|換門/.test(t)) category = "產品詢價";
  else if (/新裝|安裝|估價|報價|換新|新門|裝門|換門/.test(t)) category = "新裝估價";
  else if (/保養|維護|定期檢查|上油/.test(t)) category = "保養維護";
  const urgency = /門不開|門不關|門卡住|感應不到|遙控器沒反應/.test(t) ? "high" : "medium";
  return { category, urgency, emergency: false, safety: "" };
}

export function extractFixflowInfo(text) {
  const t = String(text || "");
  const phoneMatch = t.match(/09\d{2}[-\s]?\d{3}[-\s]?\d{3}/) || t.match(/0\d{1,2}-\d{6,8}/);
  const areaMatch =
    t.match(/([\u4e00-\u9fff]{2,3}[市縣]\s*[\u4e00-\u9fff]{1,3}[區鄉鎮])/) ||
    t.match(/([\u4e00-\u9fff]{1,3}區)/);
  const timeMatch = t.match(
    /((?:今天|明天|後天|下週[一二三四五六日天]|週[一二三四五六日天])\s*(?:早上|上午|中午|下午|晚上|傍晚)?\s*(?:\d{1,2}\s*點(?:半|\d{1,2}分)?)?|(?:早上|上午|中午|下午|晚上|傍晚)\s*(?:\d{1,2}\s*點(?:半|\d{1,2}分)?)?|\d{1,2}\s*點(?:半|\d{1,2}分)?)/,
  );
  const preferredTime = timeMatch ? timeMatch[1].replace(/\s+/g, "") : "";
  const doorTypeMatch = t.match(/自動門|感應門|電動門|玻璃門|鐵捲門|車庫門|捲門/);
  const symptomMatch = t.match(/感應不到|遙控器沒反應|門不開|門不關|門卡住|門異音|不開|不關|卡住|異音|沒反應/);
  // B2B 情境：公司/門市名稱（「公司：○○」「○○門市/藥局/醫院」等）
  const companyMatch =
    t.match(/([\u4e00-\u9fffA-Za-z0-9]{2,12}(?:股份有限公司|有限公司|公司|門市|藥局|醫院|銀行|飯店|便利商店|超商|診所|大樓|商場))/) ||
    t.match(/(?:公司|門市|店名|單位)(?:名稱)?[：:]+([^\s，。,、]{2,20})/);
  return {
    phone: phoneMatch ? phoneMatch[0].replace(/[-\s]/g, "") : "",
    area: areaMatch ? areaMatch[1].replace(/\s+/g, "") : "",
    preferredTime,
    doorType: doorTypeMatch ? doorTypeMatch[0] : "",
    symptom: symptomMatch ? symptomMatch[0] : "",
    company: companyMatch ? companyMatch[1].replace(/\s+/g, "") : "",
  };
}

export function fixflowMissing(info) {
  const missing = [];
  if (!info.doorType) missing.push("門的種類（自動門/玻璃門/鐵捲門）");
  if (!info.symptom) missing.push("門的狀況（不開/不關/卡住/異音）");
  if (!info.company) missing.push("公司或門市名稱");
  if (!info.area) missing.push("地點（所在區域）");
  if (!info.phone) missing.push("聯絡電話");
  if (!info.preferredTime) missing.push("方便聯絡的時間");
  return missing;
}

// 未結案件的補充訊息：含電話/區域/時間，或短句補充；管家指令（提醒/查詢/取消）不併案
export function isSupplementText(text, info) {
  const t = String(text || "").trim();
  if (/提醒|查清單|取消|功能|說明|額度/.test(t)) return false;
  if (info.phone || info.area || info.doorType || info.symptom || info.company) return true;
  if (info.preferredTime) return true;
  return t.length > 0 && t.length <= 20;
}

export function taipeiDateStamp(ts) {
  const d = new Date((ts || Date.now()) + 8 * 60 * 60 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`;
}

export function fixflowReply({ leadId, isNew, missing, emergency, safety }) {
  const lines = [];
  if (emergency) lines.push(`⚠️ 這看起來比較緊急，我先幫你標記緊急、通知店家優先處理。${safety}`);
  lines.push(isNew
    ? `收到，幫你登記自動門需求了（案件編號 ${leadId}）。`
    : `收到，補充資料併入案件 ${leadId} 了。`);
  if (missing.length) {
    lines.push(`為了讓師傅好判斷和聯絡，麻煩再補一下：${missing.join("、")}，直接回我就行。`);
  } else {
    lines.push("資料齊了，店家確認後會跟你聯絡。");
  }
  lines.push("價格和到場時間要等店家確認，我這邊先不亂報喔。");
  return lines.join("\n");
}

export const FIXFLOW_OWNER_KEY = "fixflow:owner";

export function fixflowOwnerText({ leadId, isNew, category, urgency, emergency, info, missing, text }) {
  const head = emergency ? "🚨【FixFlow 緊急案件】" : isNew ? "🔔【FixFlow 新案件】" : "✅【FixFlow 資料齊全】";
  const lines = [
    `${head} ${leadId}`,
    `分類：${category}／急迫度：${urgency === "high" ? "高" : "中"}`,
  ];
  if (info.company) lines.push(`公司/門市：${info.company}`);
  if (info.doorType || info.symptom) lines.push(`狀況：${[info.doorType, info.symptom].filter(Boolean).join(" ")}`);
  lines.push(`客戶訊息：${String(text || "").slice(0, 120)}`);
  if (info.area) lines.push(`地點：${info.area}`);
  if (info.phone) lines.push(`電話：${info.phone}`);
  if (info.preferredTime) lines.push(`方便時間：${info.preferredTime}`);
  lines.push(missing.length ? `還缺：${missing.join("、")}` : "資料齊全，請確認後聯絡客戶。");
  return lines.join("\n");
}

// LINE API 呼叫一律帶逾時並回傳狀態/錯誤（2026-12-28 深夜除錯）：
// 舊版無逾時、失敗無聲，呼叫卡住時 webhook handler 跟著卡，
// 佇列還沒寫就中斷＝案件整筆消失，LINE 重送又被去重擋掉。
export const LINE_API_TIMEOUT_MS = 4000;

export async function lineApi(fetchImpl, env, url, payload) {
  const timeoutMs = Number(env.LINE_API_TIMEOUT_MS) || LINE_API_TIMEOUT_MS;
  let timer;
  try {
    const fetchPromise = Promise.resolve(fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
      body: JSON.stringify(payload),
    }));
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ __timeout: true }), timeoutMs);
    });
    const res = await Promise.race([fetchPromise, timeoutPromise]);
    if (res && res.__timeout) return { ok: false, status: 0, error: `timeout>${timeoutMs}ms` };
    let error = "";
    if (res && !res.ok) {
      try { error = (await res.text()).slice(0, 200); } catch { /* 讀不到錯誤內容就算了 */ }
    }
    return { ok: Boolean(res && res.ok), status: res ? res.status : 0, error };
  } catch (e) {
    return { ok: false, status: 0, error: String((e && e.message) || e).slice(0, 200) };
  } finally {
    clearTimeout(timer);
  }
}

async function sendPushDetailed(fetchImpl, env, to, text) {
  if (!to || !env.LINE_CHANNEL_ACCESS_TOKEN) return { ok: false, status: 0, error: "no recipient/token", attempts: 0 };
  let result = await lineApi(fetchImpl, env, LINE_PUSH_URL, { to, messages: [{ type: "text", text }] });
  let attempts = 1;
  // 5xx/網路/逾時重試一次；4xx 是請求本身問題，重試無用
  if (!result.ok && (result.status === 0 || result.status >= 500)) {
    result = await lineApi(fetchImpl, env, LINE_PUSH_URL, { to, messages: [{ type: "text", text }] });
    attempts = 2;
  }
  return { ...result, attempts };
}

async function sendPush(fetchImpl, env, to, text) {
  return (await sendPushDetailed(fetchImpl, env, to, text)).ok;
}

// FixFlow 診斷紀錄：最近 20 次投遞的狀態/錯誤（不含 token/secret/個資全文），
// GET /fixflow/diag（Bearer）查詢。秒回再失敗時直接看 LINE 回什麼。
export const FIXFLOW_DIAG_KEY = "fixflow:diag";
async function appendDiag(env, entry) {
  try {
    let list = [];
    try { list = JSON.parse((await env.QUEUE.get(FIXFLOW_DIAG_KEY)) || "[]"); } catch { list = []; }
    if (!Array.isArray(list)) list = [];
    list.push(entry);
    await env.QUEUE.put(FIXFLOW_DIAG_KEY, JSON.stringify(list.slice(-20)), {
      expirationTtl: QUEUE_TTL_SECONDS,
    });
  } catch { /* 診斷寫入失敗不影響主流程 */ }
}

export function isInternalKey(name) {
  return name === PENDING_KEY || name.startsWith("fixflow:");
}

// ---------- 關鍵字即時回覆層 ----------
// 精確關鍵字用 replyToken 秒回固定內容：不進 KV 佇列、不耗推播額度。
// 其餘訊息照舊進佇列由 AI 處理。群組仍須 @ 自己才會到這裡（shouldAccept 先過濾）。
export const KEYWORD_REPLIES = {
  "功能": "我可以幫你：\n・提醒：打「明天早上8點提醒我出門」\n・查詢：打「查清單」看交代過的事\n・取消：打「取消剛才的提醒」\n・自動門登記：打「自動門感應不到人，門不開」幫你建案件\n・說明：打「說明」看用法\n其他事直接打字交代就好，我會記下來處理。",
  "說明": "用法很簡單，直接打字交代：\n・「明天早上8點提醒我出門」\n・「查清單」看目前交代的事\n・「取消剛才的提醒」\n關鍵字秒回：功能／清單／額度／撿漏／補貨。群組裡記得 @ 我，沒 @ 的訊息我看不到、也不會存。",
  "提醒": "要設提醒，直接打時間＋事情，例如「明天早上8點提醒我出門」「下午3點提醒我打電話」。我收到會確認，到點推播提醒你。",
  "查詢": "想查什麼直接打，例如「查清單」「我交代過什麼」。打「功能」看我能做什麼。",
  "清單": "查你交代過的提醒和事項，打「查清單」我幫你整理回覆。新增就直接打字交代，例如「明天早上8點提醒我出門」。",
  "額度": "LINE 推播免費額度每月 200 則（群組以人數乘算），關鍵字秒回和即時回覆不扣額度。實際已用多少我這邊查不到即時數字，打「查額度」我幫你確認。",
  "撿漏": "二手精品撿漏監測目前在 Telegram／Discord 通知，LINE 這邊還沒開放訂閱，不先承諾。想試用打「撿漏試用」留一句，我記下來，開放時通知你。",
  "補貨": "SKYLRK 補貨監測目前以 Discord 和聊天通知為主，LINE 補貨推播還沒開放，不先承諾。想收到打「補貨通知」留一句，我記下來，開放時通知你。",
};

// 快速回覆按鈕：點了送出固定關鍵字（走同一層秒回，不耗推播）
export const QUICK_REPLY = {
  items: ["提醒", "清單", "查詢", "說明"].map((label) => ({
    type: "action",
    action: { type: "message", label, text: label },
  })),
};

// 正規化：去頭尾空白、去掉群組 @ 提及前綴（如「@大拇哥管家 功能」→「功能」）
export function normalizeKeyword(text) {
  if (typeof text !== "string") return "";
  return text.trim().replace(/^@\S+\s*/, "").trim();
}

export function keywordReply(text) {
  const key = normalizeKeyword(text);
  return Object.prototype.hasOwnProperty.call(KEYWORD_REPLIES, key)
    ? KEYWORD_REPLIES[key]
    : null;
}


// ---------- Flex 提醒卡片 ----------
// 額度區分：reply 卡片（關鍵字/按鈕回覆）不耗推播額度；
// /push 卡片與純文字推播一樣耗 1 則（群組乘人數），只是版面不同。
// 按鈕走 postback webhook（不耗推播），動作進 KV 佇列由 AI 處理，
// Worker 不直接改提醒狀態（提醒資料在 AI/poller 端，Worker 無從得知）。
export function reminderCard({ title, detail = "", id = "" } = {}) {
  const safeTitle = String(title || "提醒").slice(0, 60);
  const safeDetail = String(detail || "").slice(0, 200);
  const safeId = String(id || "").slice(0, 64);
  const body = [
    { type: "text", text: "⏰ " + safeTitle, weight: "bold", size: "lg", wrap: true },
  ];
  if (safeDetail) body.push({ type: "text", text: safeDetail, size: "sm", color: "#666666", wrap: true, margin: "md" });
  return {
    type: "flex",
    altText: safeDetail ? `${safeTitle}：${safeDetail}` : safeTitle, // 純文字 fallback（通知列/舊版）
    contents: {
      type: "bubble",
      body: { type: "box", layout: "vertical", contents: body },
      footer: {
        type: "box", layout: "horizontal", spacing: "sm",
        contents: [
          { type: "button", style: "primary", height: "sm",
            action: { type: "postback", label: "完成", data: `action=done&id=${encodeURIComponent(safeId)}`, displayText: "完成" } },
          { type: "button", style: "secondary", height: "sm",
            action: { type: "postback", label: "延後一天", data: `action=snooze&id=${encodeURIComponent(safeId)}`, displayText: "延後一天" } },
        ],
      },
    },
  };
}

// 清單關鍵字卡片（reply，不耗額度）：Worker 沒有清單資料，卡片引導查清單進佇列
export function listCard() {
  return {
    type: "flex",
    altText: KEYWORD_REPLIES["清單"],
    contents: {
      type: "bubble",
      body: { type: "box", layout: "vertical", contents: [
        { type: "text", text: "📋 你的清單", weight: "bold", size: "lg" },
        { type: "text", text: "點下面「查清單」我整理回覆；新增直接打字交代，例如「明天早上8點提醒我出門」。", size: "sm", color: "#666666", wrap: true, margin: "md" },
      ]},
      footer: { type: "box", layout: "horizontal", spacing: "sm", contents: [
        { type: "button", style: "primary", height: "sm", action: { type: "message", label: "查清單", text: "查清單" } },
        { type: "button", style: "secondary", height: "sm", action: { type: "message", label: "新增提醒", text: "提醒" } },
      ]},
    },
  };
}

// postback 解析：只認自家格式 action=done|snooze&id=...
export function parsePostback(data) {
  if (typeof data !== "string") return null;
  const params = new URLSearchParams(data);
  const action = params.get("action");
  if (action !== "done" && action !== "snooze") return null;
  return { action, id: (params.get("id") || "").slice(0, 64) };
}

export function postbackQueueRecord(event, parsed) {
  const source = event.source || {};
  const label = parsed.action === "done" ? "完成" : "延後一天";
  return {
    type: "postback",
    action: parsed.action,
    reminderId: parsed.id || null,
    // 合成文字讓既有 poller/AI 不用改就能懂
    text: `【按鈕】${label}提醒${parsed.id ? "（id=" + parsed.id + "）" : ""}`,
    userId: source.userId || null,
    groupId: source.groupId || null,
    roomId: source.roomId || null,
    sourceType: source.type || null,
    replyToken: event.replyToken || null,
    timestamp: event.timestamp || null,
    messageId: null,
  };
}

async function sendReplyMessages(fetchImpl, env, replyToken, messages) {
  if (!replyToken || !env.LINE_CHANNEL_ACCESS_TOKEN) return;
  await lineApi(fetchImpl, env, LINE_REPLY_URL, { replyToken, messages });
}

// reply token 只能用一次：只在 LINE 明確回 quickReply 格式錯誤（token 未消耗）
// 時才退純文字重試；其他失敗（token 已用/逾時/網路）不重試同一 token，
// 交給呼叫端 push 補送，避免無效重試掩蓋真錯誤。
async function sendReplyDetailed(fetchImpl, env, replyToken, text, withQuickReply = false) {
  if (!replyToken || !env.LINE_CHANNEL_ACCESS_TOKEN) {
    return { ok: false, status: 0, error: "no replyToken/token", attempts: 0 };
  }
  const attempt = (quick) => {
    const message = { type: "text", text };
    if (quick) message.quickReply = QUICK_REPLY;
    return lineApi(fetchImpl, env, LINE_REPLY_URL, { replyToken, messages: [message] });
  };
  const first = await attempt(withQuickReply);
  if (first.ok) return { ...first, attempts: 1 };
  if (withQuickReply && first.status === 400 && /quick/i.test(first.error || "")) {
    const second = await attempt(false);
    return { ...second, attempts: 2 };
  }
  return { ...first, attempts: 1 };
}

async function sendReply(fetchImpl, env, replyToken, text, withQuickReply = false) {
  return (await sendReplyDetailed(fetchImpl, env, replyToken, text, withQuickReply)).ok;
}

// pending 旗標值存寫入時間戳：/queue 列到空時，只有旗標夠舊才清，
// 避免 KV 最終一致性下「新訊息已寫、list 還看不到」就把旗標清掉，
// 之後 poller 以為佇列空、訊息卡死到每小時 full 自我修復（2026-12-28 實測）。
async function markPending(env) {
  for (let i = 0; i < 2; i++) {
    try {
      await env.QUEUE.put(PENDING_KEY, String(Date.now()), { expirationTtl: QUEUE_TTL_SECONDS });
      return true;
    } catch { /* 重試一次 */ }
  }
  return false;
}

// ---------- 授權 ----------
function isAuthorized(request, env) {
  const header = request.headers.get("Authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  return Boolean(env.QUEUE_TOKEN) && timingSafeEqual(token, env.QUEUE_TOKEN);
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// ---------- 主處理（fetchImpl 可注入供測試） ----------
export async function handleRequest(request, env, fetchImpl = fetch) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/health" && request.method === "GET") {
    return jsonResponse({ ok: true, fixflow: "demo-autodoor-fix2-2026-12-28" });
  }

  // FixFlow 老闆通知對象：存 KV，不寫死在公開 repo；示範期設使用者本人
  if (path === "/fixflow/owner" && request.method === "POST") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: "invalid json" }, 400); }
    if (!body.userId) return jsonResponse({ error: "userId is required" }, 400);
    await env.QUEUE.put(FIXFLOW_OWNER_KEY, String(body.userId));
    return jsonResponse({ ok: true });
  }

  // FixFlow 診斷：最近投遞狀態（reply/owner push/fallback 的 HTTP 狀態與錯誤）
  if (path === "/fixflow/diag" && request.method === "GET") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    let list = [];
    try { list = JSON.parse((await env.QUEUE.get(FIXFLOW_DIAG_KEY)) || "[]"); } catch { list = []; }
    return jsonResponse({ ok: true, diag: Array.isArray(list) ? list : [] });
  }

  // FixFlow 結案：agent 處理完且資料齊全後關閉未結案件，下一筆維修開新案
  if (path === "/fixflow/close" && request.method === "POST") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: "invalid json" }, 400); }
    if (!body.userId) return jsonResponse({ error: "userId is required" }, 400);
    await env.QUEUE.delete(`fixflow:open:${body.userId}`);
    return jsonResponse({ ok: true });
  }

  if (path === "/webhook" && request.method === "POST") {
    const bodyText = await request.text();
    const signature = request.headers.get("X-Line-Signature");
    const valid = await verifySignature(env.LINE_CHANNEL_SECRET, bodyText, signature);
    if (!valid) return jsonResponse({ error: "invalid signature" }, 401);

    let payload;
    try {
      payload = JSON.parse(bodyText);
    } catch {
      return jsonResponse({ error: "invalid json" }, 400);
    }
    const events = Array.isArray(payload.events) ? payload.events : [];
    let accepted = 0;
    for (const event of events) {
      // Flex 按鈕 postback：不耗推播；動作進佇列由 AI 處理，reply 秒回確認（不耗額度）
      if (event && event.type === "postback") {
        const parsed = parsePostback(event.postback && event.postback.data);
        if (!parsed) continue; // 非自家格式丟棄
        const key = `${event.timestamp || Date.now()}-pb-${parsed.action}-${parsed.id || "noid"}`;
        await env.QUEUE.put(key, JSON.stringify(postbackQueueRecord(event, parsed)), {
          expirationTtl: QUEUE_TTL_SECONDS,
        });
        accepted++;
        const label = parsed.action === "done" ? "完成" : "延後一天";
        await sendReply(fetchImpl, env, event.replyToken, `好，記下了：${label}。我處理完再跟你確認。`, true);
        await markPending(env);
        continue;
      }
      if (!shouldAccept(event)) continue; // 沒 @ 的群組訊息：丟棄、不儲存
      // FixFlow 示範版：只處理 1:1；維修關鍵字或未結案件的補充訊息走接單流程
      const src = event.source || {};
      if (src.type === "user" && src.userId && !keywordReply(event.message.text)) {
        const text = event.message.text;
        const openKey = `fixflow:open:${src.userId}`;
        const text0 = text;
        const info = extractFixflowInfo(text0);
        const wantsNew = /新案件|另外一扇|另一道門|再一扇|第二扇/.test(text0);
        const dedupId = event.webhookEventId || event.message.id;
        const seenKey = dedupId ? `fixflow:seen:${dedupId}` : null;
        const stamp = taipeiDateStamp(event.timestamp);
        const seqKey = `fixflow:seq:${stamp}`;
        // KV 讀取平行化：reply token 有時效，秒回前少做循序 KV 操作
        const [openRaw, seenRaw, seqRaw] = await Promise.all([
          env.QUEUE.get(openKey).catch(() => null),
          seenKey ? env.QUEUE.get(seenKey).catch(() => null) : Promise.resolve(null),
          env.QUEUE.get(seqKey).catch(() => null),
        ]);
        let open = null;
        try { open = JSON.parse(openRaw || "null"); } catch { open = null; }
        const routeFixflow = isFixflowText(text0) || (open && !wantsNew && isSupplementText(text0, info));
        if (routeFixflow) {
          if (seenRaw === "1") continue; // 已完整處理過的重送才跳過
          const isNew = !open || wantsNew;
          let leadId, mergedInfo, allMessages, createdAt;
          if (isNew) {
            const seq = (parseInt(seqRaw || "0", 10) || 0) + 1;
            await env.QUEUE.put(seqKey, String(seq), { expirationTtl: 2 * QUEUE_TTL_SECONDS });
            leadId = `FF-${stamp}-${String(seq).padStart(3, "0")}`;
            mergedInfo = info;
            allMessages = [text0];
            createdAt = event.timestamp || Date.now();
          } else {
            leadId = open.leadId;
            mergedInfo = {
              phone: info.phone || open.info?.phone || "",
              area: info.area || open.info?.area || "",
              preferredTime: info.preferredTime || open.info?.preferredTime || "",
              doorType: info.doorType || open.info?.doorType || "",
              symptom: info.symptom || open.info?.symptom || "",
              company: info.company || open.info?.company || "",
            };
            allMessages = [...(open.messages || []), text0];
            createdAt = open.createdAt || event.timestamp || Date.now();
          }
          const cls = classifyFixflow(allMessages.join(" "));
          const missing = fixflowMissing(mergedInfo);
          const replyText = fixflowReply({
            leadId, isNew, missing, emergency: cls.emergency, safety: cls.safety,
          });
          // 佇列先寫（2026-12-28 15:10 教訓）：LINE API 卡住/handler 中斷時
          // 案件不能整筆消失；agent 背景同步看得到，delivery 狀態事後補記 diag。
          const record = {
            ...toQueueRecord(event),
            type: "fixflow",
            text: `【FixFlow${isNew ? "新案件" : "補充"} ${leadId}】${text0}`,
            fixflow: {
              leadId, isNew, category: cls.category, urgency: cls.urgency,
              emergency: cls.emergency, area: mergedInfo.area, phone: mergedInfo.phone,
              preferredTime: mergedInfo.preferredTime, doorType: mergedInfo.doorType,
              symptom: mergedInfo.symptom, company: mergedInfo.company,
              missing, allMessages, createdAt,
              ownerNotified: false, replyDelivered: false, delivery: "pending",
            },
          };
          await env.QUEUE.put(queueKey(event), JSON.stringify(record), {
            expirationTtl: QUEUE_TTL_SECONDS,
          });
          accepted++;
          await markPending(env);
          // 即時段：客戶秒回與老闆 push 並行，皆帶逾時；老闆只在新案/緊急/齊全推
          const shouldNotifyOwner = isNew || cls.emergency || missing.length === 0;
          const [replyResult, ownerResult] = await Promise.all([
            sendReplyDetailed(fetchImpl, env, event.replyToken, replyText, true),
            (async () => {
              if (!shouldNotifyOwner) return { ok: false, status: 0, error: "not-notified", attempts: 0 };
              const ownerId = await env.QUEUE.get(FIXFLOW_OWNER_KEY).catch(() => null);
              if (!ownerId) return { ok: false, status: 0, error: "no-owner-set", attempts: 0 };
              return sendPushDetailed(fetchImpl, env, ownerId, fixflowOwnerText({
                leadId, isNew, category: cls.category, urgency: cls.urgency,
                emergency: cls.emergency, info: mergedInfo, missing, text: text0,
              }));
            })(),
          ]);
          // 秒回失敗 → push 補送客戶確認，只在失敗時扣 1 則
          let fallbackResult = { ok: false, status: 0, error: "not-needed", attempts: 0 };
          if (!replyResult.ok) fallbackResult = await sendPushDetailed(fetchImpl, env, src.userId, replyText);
          // 案件狀態、去重、診斷最後平行寫；去重在完整處理後才標，
          // 中途失敗時 LINE 重送能再處理，不會被去重擋死
          record.fixflow.ownerNotified = ownerResult.ok;
          record.fixflow.replyDelivered = replyResult.ok || fallbackResult.ok;
          record.fixflow.delivery = record.fixflow.replyDelivered ? "delivered" : "failed";
          await Promise.all([
            env.QUEUE.put(queueKey(event), JSON.stringify(record), {
              expirationTtl: QUEUE_TTL_SECONDS,
            }).catch(() => {}),
            env.QUEUE.put(openKey, JSON.stringify({
              leadId, createdAt, info: mergedInfo, messages: allMessages,
              category: cls.category, urgency: cls.urgency, emergency: cls.emergency,
            }), { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {}),
            seenKey ? env.QUEUE.put(seenKey, "1", { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {}) : Promise.resolve(),
            appendDiag(env, {
              ts: new Date().toISOString(), leadId, isNew,
              reply: { ok: replyResult.ok, status: replyResult.status, error: replyResult.error, attempts: replyResult.attempts },
              ownerPush: { ok: ownerResult.ok, status: ownerResult.status, error: ownerResult.error, attempts: ownerResult.attempts },
              fallbackPush: { ok: fallbackResult.ok, status: fallbackResult.status, error: fallbackResult.error, attempts: fallbackResult.attempts },
            }),
          ]);
          continue;
        }
      }
      const kw = keywordReply(event.message.text);
      if (kw) {
        // 關鍵字秒回：不進佇列、不耗推播額度；清單改 Flex 卡片（reply 卡片不耗額度）
        if (normalizeKeyword(event.message.text) === "清單") {
          await sendReplyMessages(fetchImpl, env, event.replyToken, [listCard()]);
        } else {
          await sendReply(fetchImpl, env, event.replyToken, kw, true);
        }
        accepted++;
        continue;
      }
      const key = queueKey(event);
      await env.QUEUE.put(key, JSON.stringify(toQueueRecord(event)), {
        expirationTtl: QUEUE_TTL_SECONDS,
      });
      accepted++;
      // 秒回（reply 不扣額度）＋快速回覆按鈕；失敗不影響已存佇列
      await sendReply(fetchImpl, env, event.replyToken, ACK_TEXT, true);
      await markPending(env);
    }
    return jsonResponse({ ok: true, accepted });
  }

  if (path === "/queue" && request.method === "GET") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    // full 也要先讀旗標：舊版 full 時 pending=null，列空就誤刪新旗標，
    // 之後 poller 以為佇列空（2026-12-28 補充訊息卡住同型態）
    const pending = await env.QUEUE.get(PENDING_KEY);
    if (url.searchParams.get("full") !== "1" && !pending) {
      return jsonResponse({ ok: true, count: 0, messages: [] });
    }
    const listed = await env.QUEUE.list();
    const messages = [];
    for (const { name } of listed.keys) {
      if (isInternalKey(name)) continue;
      const raw = await env.QUEUE.get(name);
      if (raw == null) continue;
      let record;
      try {
        record = JSON.parse(raw);
      } catch {
        record = { text: raw };
      }
      messages.push({ key: name, ...record });
    }
    messages.sort((a, b) => a.key.localeCompare(b.key));
    if (messages.length === 0) {
      // 旗標夠舊（>180 秒）或舊版 "1" 才清；新旗標保留等 KV 一致性跟上，
      // 下一輪 poll 會再 list，不會卡死（2026-12-28 FF-001 卡住根源）
      const pendingTs = parseInt(pending || "", 10);
      if (!pending || pending === "1" || !(pendingTs > 0) || Date.now() - pendingTs > 180000) {
        await env.QUEUE.delete(PENDING_KEY);
      }
    }
    return jsonResponse({ ok: true, count: messages.length, messages });
  }

  if (path === "/ack" && request.method === "POST") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "invalid json" }, 400);
    }
    const keys = Array.isArray(body.keys) ? body.keys : [];
    for (const key of keys) {
      if (typeof key === "string" && key && !isInternalKey(key)) await env.QUEUE.delete(key);
    }
    // 不在 ack 清 pending：ack 的 list 看不到剛寫入的新訊息時會誤清旗標，
    // 新訊息就卡死（2026-12-28 實測）。旗標由 /queue 列空且夠舊時清。
    return jsonResponse({ ok: true, deleted: keys.length });
  }

  if (path === "/push" && request.method === "POST") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "invalid json" }, 400);
    }
    if (!body.to || !body.text) {
      return jsonResponse({ error: "to and text are required" }, 400);
    }
    // push 扣 LINE 額度（群組以人數乘算），只用於提醒/確認。
    // 帶 card:{title,detail,id} 改送 Flex 卡片（同樣耗 1 則，altText=純文字 fallback）；
    // card 格式不對就退回純文字，不讓提醒送不出去。
    const pushMessage = (body.card && typeof body.card === "object" && body.card.title)
      ? reminderCard({ title: body.card.title, detail: body.card.detail || body.text, id: body.card.id || "" })
      : { type: "text", text: String(body.text) };
    const res = await fetchImpl(LINE_PUSH_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`,
      },
      body: JSON.stringify({
        to: body.to,
        messages: [pushMessage],
      }),
    });
    const resultText = await res.text();
    let result;
    try {
      result = JSON.parse(resultText);
    } catch {
      result = { raw: resultText };
    }
    return jsonResponse({ ok: res.ok, status: res.status, line: result }, res.ok ? 200 : 502);
  }

  return jsonResponse({ error: "not found" }, 404);
}

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },
};
