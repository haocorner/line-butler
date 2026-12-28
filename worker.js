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
  "LTN", "HOTRON", "感應器", "機組", "詢價", "估價", "保養", "新機安裝",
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
  if (t.includes("緊急狀況")) {
    return { category: "緊急", urgency: "high", emergency: true, safety: "先切掉門的電源、不要站在門的作動範圍內；有人受傷先打 119。" };
  }
  let category = "自動門維修";
  // 詢價＋估價合併「新機安裝」（2026-12-28 使用者定）：新裝/安裝/估價都走新機安裝；
  // 純產品詢價（型號/零件）仍分產品詢價，關鍵字建案不消失
  if (/新機安裝|新裝|安裝|估價|報價|換新|新門|裝門|換門/.test(t)) category = "新機安裝";
  else if (/詢價|LTN|HOTRON|感應器|機組/.test(t)) category = "產品詢價";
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

export function fixflowMissing(info, category = "") {
  const missing = [];
  if (category === "新機安裝" || category === "新裝估價" || category === "產品詢價") {
    // 新機安裝/詢價追問需求，不問故障狀況
    if (!info.doorType && !info.symptom) missing.push("需求（新裝/換機/想問的產品型號）");
  } else {
    if (!info.doorType) missing.push("門的種類（自動門/玻璃門/鐵捲門）");
    if (!info.symptom) missing.push("門的狀況（不開/不關/卡住/異音）");
  }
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


// 明確管家指令（2026-12-28 使用者定原則）：有未結 FixFlow 案件時，
// 所有 1:1 訊息優先併案＋情境按鈕，只有這些指令才回一般管家。
export function isButlerCommand(text) {
  const t = normalizeKeyword(String(text || ""));
  if (Object.prototype.hasOwnProperty.call(KEYWORD_REPLIES, t)) return true;
  return /查清單|取消.*提醒|提醒我|設提醒|新增提醒|交代過什麼/.test(t);
}

// open 狀態遺失時（handler 中斷/結案競態）從佇列找最近未完成案件：
// 只在補充訊息且無 open 時呼叫，KV list 成本可接受。
export async function findRecentFixflowCase(env, userId) {
  try {
    const listed = await env.QUEUE.list();
    let best = null;
    for (const { name } of listed.keys) {
      if (isInternalKey(name)) continue;
      const raw = await env.QUEUE.get(name).catch(() => null);
      if (!raw) continue;
      let rec;
      try { rec = JSON.parse(raw); } catch { continue; }
      if (rec.type !== "fixflow" || rec.userId !== userId || !rec.fixflow) continue;
      if (!best || (rec.timestamp || 0) > (best.timestamp || 0)) best = rec;
    }
    if (!best) {
      // 佇列紀錄可能已被 cron 同步 ack，改從案件索引找該客戶最近未結案件
      const idx = await env.QUEUE.list({ prefix: "fixflow:case:" }).catch(() => ({ keys: [] }));
      let bestCase = null;
      for (const { name } of idx.keys || []) {
        const raw = await env.QUEUE.get(name).catch(() => null);
        if (!raw) continue;
        let c; try { c = JSON.parse(raw); } catch { continue; }
        if (c.customerUserId !== userId || c.status !== "待處理") continue;
        if (!bestCase || (c.createdAt || 0) > (bestCase.createdAt || 0)) bestCase = c;
      }
      if (!bestCase) return null;
      return {
        leadId: bestCase.leadId, createdAt: bestCase.createdAt,
        info: bestCase.info || {}, messages: bestCase.messages || [],
        photos: [], category: bestCase.category, urgency: bestCase.urgency,
        emergency: bestCase.emergency, status: bestCase.status,
        completeAt: bestCase.completeAt || null, photoOwnerNotified: false,
      };
    }
    const ff = best.fixflow;
    return {
      leadId: ff.leadId, createdAt: ff.createdAt || best.timestamp,
      info: {
        phone: ff.phone || "", area: ff.area || "", preferredTime: ff.preferredTime || "",
        doorType: ff.doorType || "", symptom: ff.symptom || "", company: ff.company || "",
      },
      messages: ff.allMessages || [], photos: ff.photos || [],
      category: ff.category, urgency: ff.urgency, emergency: ff.emergency,
      status: ff.status || "待處理", photoOwnerNotified: false,
    };
  } catch { return null; }
}

// ---------- FixFlow 介面（2026-12-28 卡片＋情境按鈕） ----------
// 示範店家電話：僅示範設定（泰山自動門公開電話），正式交付換店家自己的；
// 可用 POST /fixflow/shop {phone} 存 KV 覆蓋，不用改程式。
export const FIXFLOW_SHOP_PHONE_KEY = "fixflow:shopPhone";
export const FIXFLOW_DEFAULT_SHOP_PHONE = "04-2291-1234";
// 案件表連結（老闆通知卡「📋 案件表」按鈕）：存 KV 不寫死公開 repo，
// 正式交付換店家自己的表；POST /fixflow/sheet {url} 設定，
// KV 沒設定或格式不對就不顯示按鈕（不猜預設連結，避免連到別人的表）。
// 客戶案件卡絕不放此連結（表內有所有客戶個資）。
export const FIXFLOW_SHEET_URL_KEY = "fixflow:sheetUrl";
// 圖文選單「公司介紹」官網連結：存 KV 可換店家官網，不寫死交付版；
// POST /fixflow/website {url} 設定（只收 https），沒設定用示範官網產品介紹頁
// （2026-12-28 使用者定：公司介紹直接連產品介紹，不是首頁；實開驗證產品目錄頁）。
export const FIXFLOW_WEBSITE_URL_KEY = "fixflow:websiteUrl";
export const FIXFLOW_DEFAULT_WEBSITE_URL = "https://m.auto-door.com.tw/shop.php";

// 未聯絡逾時提醒＋每日未處理彙總（2026-12-28 使用者選定，目的：系統接完
// 老闆不能不知道）。案件索引 fixflow:case:<leadId> 存完整狀態（TTL 30 天，
// 跨背景同步不靠佇列）；Worker cron 每 5 分鐘掃索引（腳本先擋、不喚醒 AI）：
// 資料齊全 30 分鐘未點「已聯絡」推提醒卡（緊急案建案 10 分鐘），每案最多
// 2 次（第二次隔 2 小時）；早上 9 點（Asia/Taipei）推未處理彙總，無則不推。
// 推播額度：每案上限 新案1＋齊全1＋提醒2＝4 則，每日彙總最多 1 則/日。
export const FIXFLOW_CASE_TTL_SECONDS = 30 * 24 * 60 * 60;
export const FIXFLOW_REMIND_AFTER_MS = 30 * 60 * 1000;
export const FIXFLOW_REMIND_EMERGENCY_MS = 10 * 60 * 1000;
export const FIXFLOW_REMIND_SECOND_GAP_MS = 2 * 60 * 60 * 1000;
export const FIXFLOW_REMIND_MAX = 2;

export function taipeiParts(ts) {
  const d = new Date((ts || Date.now()) + 8 * 60 * 60 * 1000);
  return { hour: d.getUTCHours(), minute: d.getUTCMinutes(), stamp: taipeiDateStamp(ts) };
}

// 逾時判斷（純函數供測試）：只有待處理、且（緊急已建案或資料已齊全）才提醒
export function fixflowReminderDue(caseInfo, now) {
  if (!caseInfo || caseInfo.status !== "待處理") return false;
  const count = caseInfo.remindCount || 0;
  if (count >= FIXFLOW_REMIND_MAX) return false;
  if ((caseInfo.remindFailures || 0) >= 3) return false; // 投遞一直失敗不無限重試燒額度
  const base = caseInfo.emergency
    ? (caseInfo.createdAt || caseInfo.completeAt || 0)
    : (caseInfo.completeAt || 0);
  if (!base) return false;
  if (count === 0) {
    const after = caseInfo.emergency ? FIXFLOW_REMIND_EMERGENCY_MS : FIXFLOW_REMIND_AFTER_MS;
    return now - base >= after;
  }
  return now - (caseInfo.lastRemindAt || base) >= FIXFLOW_REMIND_SECOND_GAP_MS;
}

export function fixflowUnhandled(cases) {
  return cases
    .filter((c) => c && c.leadId && c.status === "待處理")
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

export function fixflowDailySummaryText(unhandled, sheetUrl = "") {
  const lines = [`📋【FixFlow 每日彙總】今天有 ${unhandled.length} 件未處理：`];
  for (const c of unhandled.slice(0, 10)) {
    const info = c.info || {};
    const bits = [c.leadId, truncateText(info.company, 20), [info.doorType, info.symptom].filter(Boolean).join(" "),
      info.phone, c.emergency ? "🚨緊急" : "", (c.missing || []).length ? "（資料未齊）" : ""]
      .filter(Boolean);
    lines.push(`・${bits.join("｜")}`);
  }
  if (unhandled.length > 10) lines.push(`…還有 ${unhandled.length - 10} 件，開案件表看全部。`);
  const sheet = validSheetUrl(sheetUrl);
  if (sheet) lines.push(`案件表：${sheet}`);
  lines.push("處理完記得點老闆卡「✅ 已聯絡」或「✔ 已完成」，就不會再提醒。");
  return lines.join("\n");
}

export function validSheetUrl(url) {
  try {
    const u = new URL(String(url || ""));
    return u.protocol === "https:" ? u.toString() : "";
  } catch { return ""; }
}

// 官網連結驗證：只收 https，保留原字串（不補尾斜線，選單連結照設定走）
export function validWebsiteUrl(url) {
  const raw = String(url || "").trim();
  try { return new URL(raw).protocol === "https:" ? raw : ""; } catch { return ""; }
}

export function telUri(phone) {
  const digits = String(phone || "").replace(/[^\d+]/g, "");
  if (!digits) return "";
  if (digits.startsWith("+")) return `tel:${digits}`;
  if (digits.startsWith("0")) return `tel:+886${digits.slice(1)}`;
  return `tel:${digits}`;
}

function quickItems(pairs) {
  return pairs.map(([label, text]) => ({
    type: "action",
    action: { type: "message", label: label.slice(0, 20), text },
  }));
}

// 情境按鈕：新案入口；追問中依缺項動態給（門種/狀況/時間），點了直接補。
// 只缺聯絡資訊（公司/地點/電話）時不給新案入口按鈕（會誤導客戶重開案），
// 改給傳照片（postback 引導）＋時間選項＋緊急。
export function fixflowQuickReply(missing = [], leadId = "") {
  const missingText = missing.join("、");
  let pairs;
  if (missingText.includes("門的種類")) {
    pairs = [["🚪 自動門", "自動門"], ["🪟 玻璃門", "玻璃門"], ["🎚️ 鐵捲門", "鐵捲門"], ["🚗 車庫門", "車庫門"]];
  } else if (missingText.includes("門的狀況")) {
    pairs = [["🚪 門不開", "門不開"], ["👀 感應不到", "感應不到"], ["🧱 門卡住", "門卡住"], ["🔊 門異音", "門異音"]];
  } else if (missingText.includes("方便聯絡的時間")) {
    pairs = [["🌅 明天上午方便", "明天上午方便"], ["🌇 明天下午方便", "明天下午方便"], ["☀️ 今天下午方便", "今天下午方便"], ["🌙 明天晚上方便", "明天晚上方便"]];
  } else if (missing.length > 0) {
    return { items: [
      { type: "action", action: { type: "postback", label: "📷 傳照片",
        data: `action=fixflow_photo&id=${encodeURIComponent(leadId)}`, displayText: "📷 傳照片" } },
      ...quickItems([["🌇 明天下午方便", "明天下午方便"], ["🌅 明天上午方便", "明天上午方便"],
        ["🚨 緊急狀況", "自動門緊急狀況"]]),
    ] };
  } else {
    pairs = [
      ["🚪 門不開", "自動門門不開"],
      ["👀 感應不到", "自動門感應不到人"],
      ["📐 新機安裝", "想新機安裝自動門，請估價"],
      ["🧰 保養", "自動門保養"],
      ["🚨 緊急狀況", "自動門緊急狀況"],
    ];
  }
  return { items: quickItems(pairs) };
}

export function truncateText(text, max) {
  const t = String(text || "");
  return [...t].length > max ? [...t].slice(0, max - 1).join("") + "…" : t;
}

function flexRow(label, value) {
  const has = Boolean(value);
  return {
    type: "box", layout: "horizontal", spacing: "sm", margin: "sm",
    contents: [
      { type: "text", text: has ? "✅" : "⬜", size: "md", flex: 0 },
      { type: "text", text: label, size: "md", color: "#666666", flex: 3 },
      { type: "text", text: has ? truncateText(value, 40) : "待補", size: "md",
        weight: has ? "bold" : "regular", color: has ? "#111111" : "#999999", wrap: true, flex: 5 },
    ],
  };
}

function urgencyLabel(urgency, emergency) {
  return emergency ? "🚨 緊急" : urgency === "high" ? "🔴 急迫度高" : "🟡 一般";
}

function categoryUrgencyText(category, urgency, emergency) {
  // 分類本身就是「緊急」時不要再疊一次急迫標籤（避免「緊急 🚨 緊急」）
  if (emergency && category === "緊急") return urgencyLabel(urgency, emergency);
  return `${category}　${urgencyLabel(urgency, emergency)}`;
}

// 客戶案件卡片：編號大字、分類急迫色標、缺項清單、打給店家/傳照片按鈕
export function fixflowCustomerCard({ leadId, isNew, category, urgency, emergency, safety, info, missing, shopPhone }) {
  const headerColor = emergency ? "#D32F2F" : urgency === "high" ? "#E65100" : "#06C755";
  const body = [
    { type: "text", text: categoryUrgencyText(category, urgency, emergency), size: "lg", weight: "bold", color: headerColor, wrap: true },
  ];
  if (emergency && safety) {
    body.push({ type: "text", text: `⚠️ ${safety}`, size: "lg", weight: "bold", color: "#D32F2F", wrap: true, margin: "md" });
  }
  body.push(
    flexRow("公司/門市", info.company),
    flexRow("地點", info.area),
    flexRow("電話", info.phone),
    flexRow("方便時間", info.preferredTime),
    flexRow("門種/狀況", [info.doorType, info.symptom].filter(Boolean).join(" ")),
  );
  body.push({
    type: "text", wrap: true, size: "md", color: "#666666", margin: "lg",
    text: missing.length
      ? "缺的直接回訊息補給我就行，價格和到場時間等店家確認，我先不亂報。"
      : "資料齊了，店家確認後會跟你聯絡。價格和到場時間等店家確認，我先不亂報。",
  });
  const footerButtons = [];
  const shopTel = telUri(shopPhone);
  if (shopTel) {
    footerButtons.push({ type: "button", style: "primary", height: "md", color: "#06C755",
      action: { type: "uri", label: "📞 打給店家", uri: shopTel } });
  }
  footerButtons.push({ type: "button", style: "secondary", height: "md",
    action: { type: "postback", label: "📷 傳照片", data: `action=fixflow_photo&id=${encodeURIComponent(leadId)}`, displayText: "📷 傳照片" } });
  return {
    type: "flex",
    altText: truncateText(fixflowReply({ leadId, isNew, missing, emergency, safety }), 400),
    contents: {
      type: "bubble", size: "mega",
      header: { type: "box", layout: "vertical", backgroundColor: headerColor, paddingAll: "16px", contents: [
        { type: "text", text: isNew ? "✅ 案件已登記" : "🔄 資料已補充", size: "md", color: "#FFFFFF" },
        { type: "text", text: leadId, size: "xxl", weight: "bold", color: "#FFFFFF", margin: "sm" },
      ]},
      body: { type: "box", layout: "vertical", paddingAll: "16px", contents: body },
      footer: { type: "box", layout: "vertical", spacing: "sm", paddingAll: "12px", contents: footerButtons },
    },
  };
}

// 老闆通知卡：電話大字、一鍵撥號/導航/案件表/已聯絡（postback 更新狀態）
// 按鈕兩排避免手機寬度擠壓：第一排一鍵撥號（全寬大按鍵），
// 第二排導航＋案件表並排，第三排已聯絡；沒電話/沒導航/沒案件表時自動收合。
export function fixflowOwnerCard({ leadId, isNew, category, urgency, emergency, info, missing, text, photoCount = 0, sheetUrl = "", titleOverride = "", altTextOverride = "" }) {
  const headerColor = emergency ? "#D32F2F" : isNew ? "#E65100" : "#06C755";
  const title = titleOverride || (emergency ? "🚨 緊急案件" : isNew ? "🔔 新案件" : "✅ 資料齊全");
  const body = [
    { type: "text", text: categoryUrgencyText(category, urgency, emergency), size: "lg", weight: "bold", color: headerColor, wrap: true },
  ];
  if (info.company) body.push(flexRow("公司/門市", info.company));
  if (info.doorType || info.symptom) body.push(flexRow("狀況", [info.doorType, info.symptom].filter(Boolean).join(" ")));
  if (info.area) body.push(flexRow("地點", info.area));
  if (info.preferredTime) body.push(flexRow("方便時間", info.preferredTime));
  if (info.phone) {
    body.push({ type: "text", text: `📞 ${info.phone}`, size: "xl", weight: "bold", color: "#111111", margin: "lg" });
  }
  body.push({ type: "text", text: `💬 ${truncateText(text, 80)}`, size: "sm", color: "#666666", wrap: true, margin: "md" });
  if (photoCount > 0) body.push({ type: "text", text: `📷 客戶已傳 ${photoCount} 張照片`, size: "md", color: "#1565C0", margin: "sm" });
  body.push({ type: "text", wrap: true, size: "md", margin: "md",
    color: missing.length ? "#E65100" : "#06C755",
    text: missing.length ? `還缺：${missing.join("、")}` : "資料齊全，請確認後聯絡客戶。" });
  const footerButtons = [];
  const customerTel = telUri(info.phone);
  if (customerTel) {
    footerButtons.push({ type: "button", style: "primary", height: "md", color: "#06C755",
      action: { type: "uri", label: "📞 一鍵撥號", uri: customerTel } });
  }
  const navQuery = [info.company, info.area].filter(Boolean).join(" ");
  const sheet = validSheetUrl(sheetUrl);
  const secondRow = [];
  if (navQuery) {
    secondRow.push({ type: "button", style: "secondary", height: "md", flex: 1,
      action: { type: "uri", label: "🧭 導航",
        uri: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(navQuery)}` } });
  }
  if (sheet) {
    secondRow.push({ type: "button", style: "secondary", height: "md", flex: 1,
      action: { type: "uri", label: "📋 案件表", uri: sheet } });
  }
  if (secondRow.length === 1) {
    const { flex, ...only } = secondRow[0];
    footerButtons.push(only);
  } else if (secondRow.length > 1) {
    footerButtons.push({ type: "box", layout: "horizontal", spacing: "sm", contents: secondRow });
  }
  footerButtons.push({ type: "box", layout: "horizontal", spacing: "sm", contents: [
    { type: "button", style: "secondary", height: "md", flex: 1,
      action: { type: "postback", label: "✅ 已聯絡", data: `action=fixflow_contacted&id=${encodeURIComponent(leadId)}`, displayText: "✅ 已聯絡" } },
    { type: "button", style: "secondary", height: "md", flex: 1,
      action: { type: "postback", label: "✔ 已完成", data: `action=fixflow_done&id=${encodeURIComponent(leadId)}`, displayText: "✔ 已完成" } },
  ] });
  return {
    type: "flex",
    altText: truncateText(altTextOverride || fixflowOwnerText({ leadId, isNew, category, urgency, emergency, info, missing, text }), 400),
    contents: {
      type: "bubble", size: "mega",
      header: { type: "box", layout: "vertical", backgroundColor: headerColor, paddingAll: "16px", contents: [
        { type: "text", text: title, size: "md", color: "#FFFFFF" },
        { type: "text", text: leadId, size: "xxl", weight: "bold", color: "#FFFFFF", margin: "sm" },
      ]},
      body: { type: "box", layout: "vertical", paddingAll: "16px", contents: body },
      footer: { type: "box", layout: "vertical", spacing: "sm", paddingAll: "12px", contents: footerButtons },
    },
  };
}


// 簡易排除（2026-12-28 使用者定）：選單一格傳基礎判斷知識，先自己檢查看看，
// 不亂診斷電路故障；還是不行一鍵登記維修。緊急狀況先安全提醒。
export const FIXFLOW_TROUBLESHOOT_SECTIONS = [
  ["👀 感應不到人", "用乾布擦感應器鏡面；看感應器前方有沒有海報、盆栽擋住；站到門前正中間再試一次。"],
  ["🧱 門卡住／有異音", "看軌道和門下方有沒有石頭、垃圾卡住，清掉再試；不要硬推門片，推不動就停。"],
  ["🚪 門一直不關", "看感應範圍裡有沒有人站著、推車或箱子擋著；移開等幾秒，門應該自己關。"],
  ["🎮 遙控器沒反應", "先換遙控器電池；靠近一點再按；還是不行可能是接收或機組問題，登記維修。"],
  ["🔌 停電時", "先確認是整棟停電還是只有門沒電；多數自動門可輕推門片手動開，推不動不要硬拉，打給店家。"],
];
export function isTroubleshootText(text) {
  return /^(自動門)?簡易排除(教學)?$/.test(String(text || "").trim());
}
export function fixflowTroubleshootText() {
  const lines = ["🔧 簡易排除：先自己檢查看看，多數小狀況這樣就好。"];
  for (const [title, body] of FIXFLOW_TROUBLESHOOT_SECTIONS) lines.push(`${title}：${body}`);
  lines.push("🚨 夾到人、冒煙、漏電、門失控：先切掉門的電源、不要站在門的作動範圍內，有人受傷先打 119，再登記緊急。");
  lines.push("試完還是不行，點「還是不行，登記維修」我幫你建案件。");
  return lines.join("\n");
}
export function fixflowTroubleshootCard(shopPhone = "") {
  const body = [
    { type: "text", text: "先自己檢查看看，多數小狀況這樣就好。不用拆機組、不用碰電線。", size: "md", color: "#666666", wrap: true },
  ];
  for (const [title, text] of FIXFLOW_TROUBLESHOOT_SECTIONS) {
    body.push({ type: "text", text: title, size: "lg", weight: "bold", color: "#6A1B9A", margin: "lg" });
    body.push({ type: "text", text, size: "md", color: "#111111", wrap: true, margin: "sm" });
  }
  body.push({ type: "text", wrap: true, size: "md", weight: "bold", color: "#D32F2F", margin: "lg",
    text: "🚨 夾到人、冒煙、漏電、門失控：先切掉門的電源、不要站在門的作動範圍內，有人受傷先打 119，再登記緊急。" });
  const footerButtons = [
    { type: "button", style: "primary", height: "md", color: "#E65100",
      action: { type: "message", label: "還是不行，登記維修", text: "簡易排除後還是不行，想登記自動門維修" } },
  ];
  const shopTel = telUri(shopPhone);
  if (shopTel) {
    footerButtons.push({ type: "button", style: "secondary", height: "md",
      action: { type: "uri", label: "📞 打給店家", uri: shopTel } });
  }
  return {
    type: "flex",
    altText: truncateText(fixflowTroubleshootText(), 400),
    contents: {
      type: "bubble", size: "mega",
      header: { type: "box", layout: "vertical", backgroundColor: "#6A1B9A", paddingAll: "16px", contents: [
        { type: "text", text: "🔧 簡易排除", size: "xxl", weight: "bold", color: "#FFFFFF" },
        { type: "text", text: "基礎判斷，先檢查看看", size: "md", color: "#FFFFFF", margin: "sm" },
      ]},
      body: { type: "box", layout: "vertical", paddingAll: "16px", contents: body },
      footer: { type: "box", layout: "vertical", spacing: "sm", paddingAll: "12px", contents: footerButtons },
    },
  };
}


// 簡易排除步驟圖（1080x1540，rich-menu/make-troubleshoot.py 產生後轉 128 色）：
// 內嵌 base64 由 Worker 公開供圖 GET /fixflow/troubleshoot.png，
// 不用圖床、不會過期；LINE 圖片訊息用同網址 original+preview。
export const FIXFLOW_TROUBLESHOOT_IMAGE_B64 = [
  "iVBORw0KGgoAAAANSUhEUgAABDgAAAYECAMAAAA/6UpCAAABgFBMVEX//////v3+/v79/f39+/38/Pz6+/v8+fr5+fn3+fn49vf5",
  "8/b88O/18Pr18Pj76+j54d/319L2xrLy9fXy8vLw8PDt7e7w6fXp6urn5+fh6Ojm4uje3t7i2+bb29vX2NjF3N7f0uHU1NTR0dHN",
  "zc3pyNXuv8PKysrSv97GyczExMTAwMC8vLy4wL+dxcXvr6vRr9S1tbW7rsOvr6+srKyoqKjtopbsmYzpj4PphGvAn9SooqvIia6u",
  "hMidpaWenp6ampqTk5OOjo6Kiop7q7CEiY6Dg4OAgIBgp5lcm45MjJAnhmuKfZIufTIIfXDldmPha2LdXl7hWDHaUVHmUQDZSkrW",
  "Pz/VODjUMTHTLy+jcsGBeYZ5eXl2dnZycnJvb29ra2tnZ2cmcMQVZcCPXa5hYWFeXl5bW1tYWFhUVFRwUYNQUFBNTU2FRa17NqZK",
  "SkpERERAQEA8PDw6Ojo1NTUyMjIvLy8De20AeWtyKKBsHptqG5otLS0rKyspKSkoKCjXWMOYAAD3H0lEQVR42uy96VMiWfb/n4MF",
  "pXxnamaaRSkptJQI/CntFKHMTBthAVIBvUT3RHR8Hhm4UO1GuACyzGgB+a//8t6by80NMllc4P1+UAVJ7uZ55bnnnnuu8A2CIMil",
  "BNwCCIIADgiCAA4IggAOCIIADgiCAA4IgiCAA4IggAOCIIADgiCAA4IggAOCIAjggCAI4IAgCOCAIAjggCAI4IAgCAI4IAgCOCAI",
  "AjggCAI4IAgCOCAIAjggCIIADgiCAA4IggAOCIIADgiCAA4IgiCAA4IggAOCIIADgiCAA4IggAOCIAjggCAI4IAgCOCAIAjggCAI",
  "4IAgCAI4IAgCOCAIAjggCAI4IAgCOCAIAjggCIIADgiCAA4IggAOCIIADgiCAA4IgiCAA4IggAOCIIADgiCAY3b1iFsAARzOtbdx",
  "eNfn57uPe2cPT2/FD7IszPnhjome1eMd/20EnS3u3+GBggAOh7r1CILwYe/W7oW7L/3s+bB3+LRWdSvIsjjsJ/mnfd2K+yOS6oN0",
  "mRtncDsggMORNmTDe3dobVCLimXeTjU49tle4HZAAIcjD10xvLd3/X//MA0ex+OtTYvm7i/Kfg7xVEEAhxMPnWmvv0PizKAUm3au",
  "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",
  "I2uV1MGFQR/f9XunW4CDS9ZZfBwBHLd+wZwaah4du4+CHBDA8QTgMMy8u6cYN5eQ/uHBqr1gUR5Da5Wo4LhbtvRbXIOD81u4YQtm",
  "cDz0K98BQQCHO3AorZF5g41+sslrO3xjldLL26+uQ/rs8PDs7Ozwo66wKFl/WRCsXBTX4HhUwzAfHr893N7d3T083N3tm2GikG0Z",
  "bRUI4BgaHO+WPxAt2kUmDnUlLxTM6JI6zr6d7e3v0+yVPa1Yx7JuN8ZzkP2WM64VpKvcNkSMQy4fQgYpmcfdcrv5oMtRhyCAoz84",
  "Pt6ZZSoNaEr3PFNjB2zEMbVcQ1KH1QB5wyx5+tKlyuSNXMkP/UzWw/SqPBCasUFK+33ORmouvdlDOR8I4HAKDouVD+0mX7NofajJ",
  "53cfjJ2z5gHybwydsRtWg+d5h0Mfchguc/RwXl7/4a1dRQZJHzeQxAEBHAPBcfiByaru5p2n70hhnhyfHrRXu8cwSvZWGASgQ8uj",
  "aF0qhvWHHKtyq6xuCM0s8g0TeBsQwOEAHH310VDzxKrpT8jxTkcUtbT4IldLWmepthO16fPF5PJLZHKrcYCDb48MwCEEARzDg0Mf",
  "Dfhg7cSfvTV697LBv7u1ecOb98OhZZlrOLCyS6YG0qjgeOSjLm8wMgUCOMYLDv7VvGjb1WDmAO1X0aoa6Fsinyz4owY53ukjkxI5",
  "3vQpTjokOLiYimcDg+ghgGPM4KCTM755t8iXw3Gmfc/ynZk/nsWNfUtD3XszLx1lY+/M2Ih5+GhxonfLsg6HBMe+583bd4sfNvYO",
  "EQmFAA4nUrpanQYBh61jcsab5OMDSbi6Q+ARgl4pOCAIAjggCIIADgiCAA4IggAOCIIADgiCAA4IgiCAA4IggAOCIIADgiCAA4Ig",
  "gAOCIAjggCAI4IAgCOCAIAjggCAI4IAgCOCAIAgCOCAIAjggCAI4IAgCOCAIAjggCIIADgiCAA4IggAOCIIADgiCAA4IgiCAA4Ig",
  "gAOCIIADgiCAA4IggAOCIAjggCAI4IAgCOCAIAjggCAI4IAgCOCAIAgCOCAIAjggCAI4IAgCOCAIAjggCIIGgOMvEARBLgVwQBAE",
  "cEAQBHBAEARwQBAEcEAQBHBAEAQBHBAEARwQBAEcEAQBHBAEARwQBEEABwRBAAcEQQAHBEEABwRBAAcEQRDAAUEQwAFBEMABQRDA",
  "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",
].join("");
export function fixflowTroubleshootMessages(origin, shopPhone = "") {
  const imageUrl = `${String(origin || "").replace(/\/$/, "")}/fixflow/troubleshoot.png`;
  return [
    { type: "image", originalContentUrl: imageUrl, previewImageUrl: imageUrl },
    fixflowTroubleshootCard(shopPhone),
  ];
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

async function sendPushMessagesDetailed(fetchImpl, env, to, messages, fallbackText = "") {
  if (!to || !env.LINE_CHANNEL_ACCESS_TOKEN) return { ok: false, status: 0, error: "no recipient/token", attempts: 0 };
  let result = await lineApi(fetchImpl, env, LINE_PUSH_URL, { to, messages });
  let attempts = 1;
  // Flex 格式被拒（400）退純文字重送，不讓通知消失
  if (!result.ok && result.status === 400 && fallbackText && messages[0] && messages[0].type === "flex") {
    result = await lineApi(fetchImpl, env, LINE_PUSH_URL, { to, messages: [{ type: "text", text: fallbackText }] });
    attempts = 2;
    return { ...result, attempts };
  }
  // 5xx/網路/逾時重試一次；4xx 是請求本身問題，重試無用
  if (!result.ok && (result.status === 0 || result.status >= 500)) {
    result = await lineApi(fetchImpl, env, LINE_PUSH_URL, { to, messages });
    attempts = 2;
  }
  return { ...result, attempts };
}

async function sendPushDetailed(fetchImpl, env, to, text, quickReply = null) {
  const message = { type: "text", text };
  if (quickReply) message.quickReply = quickReply;
  return sendPushMessagesDetailed(fetchImpl, env, to, [message]);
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


// FixFlow 投遞（2026-12-28 手動聊天模式教訓）：OA「聊天」打開＝手動模式，
// Messaging API reply/push 會卡住或被擋；舊版 handler 同步等 LINE API
// （逾時串連最長約 16 秒）且不用 waitUntil，LINE 斷線後執行被取消，
// diag 在最後才寫＝無紀錄、案件卡 pending 無聲（FF-005/006 實測）。
// 修法：案件先落地、webhook 先回 200，投遞走 ctx.waitUntil 背景執行；
// diag 在 finally 必寫；投遞失敗由 /fixflow/redeliver 補 push（poller 自動觸發）。
export async function deliverFixflow(fetchImpl, env, { recordKey, record, replyToken = null, shopPhone = "", redeliver = false, ownerId = undefined, sheetUrl = undefined }) {
  const deliverStartedAt = Date.now();
  const ff = record.fixflow || {};
  const info = {
    company: ff.company || "", area: ff.area || "", phone: ff.phone || "",
    preferredTime: ff.preferredTime || "", doorType: ff.doorType || "", symptom: ff.symptom || "",
  };
  const missing = Array.isArray(ff.missing) ? ff.missing : fixflowMissing(info, ff.category || "");
  const text = (ff.allMessages && ff.allMessages[ff.allMessages.length - 1]) || record.text || "";
  const safety = ff.safety || (ff.emergency
    ? (FIXFLOW_EMERGENCY[Object.keys(FIXFLOW_EMERGENCY).find((k) => text.includes(k))] || "")
    : "");
  const replyText = fixflowReply({
    leadId: ff.leadId, isNew: ff.isNew, missing, emergency: ff.emergency, safety,
  });
  const shouldNotifyOwner = (ff.isNew || ff.emergency || missing.length === 0) && !ff.ownerNotified;
  let replyResult = { ok: false, status: 0, error: "not-attempted", attempts: 0 };
  let ownerResult = { ok: false, status: 0, error: ff.ownerNotified ? "already-notified" : "not-notified", attempts: 0 };
  let fallbackResult = { ok: false, status: 0, error: "not-needed", attempts: 0 };
  let thrown = "";
  try {
    const customerCard = fixflowCustomerCard({
      leadId: ff.leadId, isNew: ff.isNew, category: ff.category, urgency: ff.urgency,
      emergency: ff.emergency, safety, info, missing, shopPhone,
    });
    customerCard.quickReply = fixflowQuickReply(missing, ff.leadId);
    const ownerText = fixflowOwnerText({
      leadId: ff.leadId, isNew: ff.isNew, category: ff.category, urgency: ff.urgency,
      emergency: ff.emergency, info, missing, text,
    });
    const customerPromise = (async () => {
      if (ff.replyDelivered) return { ok: true, status: 200, error: "already-delivered", attempts: 0 };
      if (!redeliver && replyToken) {
        const r = await sendReplyMessageDetailed(fetchImpl, env, replyToken, customerCard, replyText);
        if (r.ok) return r;
        fallbackResult = await sendPushDetailed(fetchImpl, env, record.userId, replyText, fixflowQuickReply(missing, ff.leadId));
        return r;
      }
      // 補送：replyToken 已過期，直接 push 卡片（Flex 被拒退純文字）
      return sendPushMessagesDetailed(fetchImpl, env, record.userId, [customerCard], replyText);
    })();
    const ownerPromise = (async () => {
      if (!shouldNotifyOwner) return ownerResult;
      // owner/sheet 由 handler 在同步段平行預讀傳入，投遞段不再等 KV
      const [oid, surl] = ownerId !== undefined
        ? [ownerId, sheetUrl || ""]
        : await Promise.all([
          env.QUEUE.get(FIXFLOW_OWNER_KEY).catch(() => null),
          env.QUEUE.get(FIXFLOW_CASES_URL_KEY).catch(() => null).then(async (u) => u || env.QUEUE.get(FIXFLOW_SHEET_URL_KEY).catch(() => null)),
        ]);
      if (!oid) return { ok: false, status: 0, error: "no-owner-set", attempts: 0 };
      const ownerCard = fixflowOwnerCard({
        leadId: ff.leadId, isNew: ff.isNew, category: ff.category, urgency: ff.urgency,
        emergency: ff.emergency, info, missing, text, photoCount: ff.photoCount || 0,
        sheetUrl: surl || "",
      });
      return sendPushMessagesDetailed(fetchImpl, env, oid, [ownerCard], ownerText);
    })();
    [replyResult, ownerResult] = await Promise.all([customerPromise, ownerPromise]);
    // 第一次投遞失敗不要等 poller 45 秒補送（2026-12-28 FF-009 體感卡 1 分鐘）：
    // 同一 waitUntil 內等 5 秒快速重試 push 一次；已送達不重送防重複推播
    const customerOkNow = Boolean(ff.replyDelivered || replyResult.ok || fallbackResult.ok);
    const ownerOkNow = Boolean(ff.ownerNotified || ownerResult.ok);
    if (!customerOkNow || (shouldNotifyOwner && !ownerOkNow)) {
      const delayMs = Number(env.FIXFLOW_RETRY_DELAY_MS) >= 0 && env.FIXFLOW_RETRY_DELAY_MS !== undefined
        ? Number(env.FIXFLOW_RETRY_DELAY_MS) : 5000;
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      const retryJobs = [];
      if (!customerOkNow) {
        retryJobs.push(sendPushMessagesDetailed(fetchImpl, env, record.userId, [customerCard], replyText)
          .then((r) => { fallbackResult = { ...r, attempts: (fallbackResult.attempts || 0) + r.attempts }; }));
      }
      if (shouldNotifyOwner && !ownerOkNow) {
        retryJobs.push((async () => {
          const oid = ownerId !== undefined ? ownerId : await env.QUEUE.get(FIXFLOW_OWNER_KEY).catch(() => null);
          if (!oid) return;
          const surl = sheetUrl !== undefined ? sheetUrl : (await env.QUEUE.get(FIXFLOW_CASES_URL_KEY).catch(() => null)) || await env.QUEUE.get(FIXFLOW_SHEET_URL_KEY).catch(() => null);
          const ownerCard = fixflowOwnerCard({
            leadId: ff.leadId, isNew: ff.isNew, category: ff.category, urgency: ff.urgency,
            emergency: ff.emergency, info, missing, text, photoCount: ff.photoCount || 0,
            sheetUrl: surl || "",
          });
          const r = await sendPushMessagesDetailed(fetchImpl, env, oid, [ownerCard], ownerText);
          ownerResult = { ...r, attempts: (ownerResult.attempts || 0) + r.attempts };
        })());
      }
      await Promise.all(retryJobs);
    }
  } catch (e) {
    thrown = String((e && e.message) || e).slice(0, 200);
  } finally {
    const customerOk = Boolean(ff.replyDelivered || replyResult.ok || fallbackResult.ok);
    const ownerOk = Boolean(ff.ownerNotified || ownerResult.ok);
    const updated = {
      ...record,
      fixflow: {
        ...ff,
        replyDelivered: customerOk,
        ownerNotified: ownerOk,
        delivery: customerOk && (!shouldNotifyOwner || ownerOk) ? "delivered" : "failed",
        ...(redeliver ? {
          redeliverAttempts: (ff.redeliverAttempts || 0) + 1,
          lastRedeliverAt: Date.now(),
        } : {}),
        ...(thrown ? { deliveryError: thrown } : {}),
      },
    };
    // 佇列紀錄還在才更新，避免把 agent 已 ack 的紀錄復活
    try {
      const existing = await env.QUEUE.get(recordKey).catch(() => null);
      if (existing != null) {
        await env.QUEUE.put(recordKey, JSON.stringify(updated), { expirationTtl: QUEUE_TTL_SECONDS });
      }
    } catch { /* 更新失敗不影響 diag */ }
    await appendDiag(env, {
      ts: new Date().toISOString(), leadId: ff.leadId, isNew: ff.isNew, redeliver, durationMs: Date.now() - deliverStartedAt,
      reply: { ok: replyResult.ok, status: replyResult.status, error: replyResult.error, attempts: replyResult.attempts },
      ownerPush: { ok: ownerResult.ok, status: ownerResult.status, error: ownerResult.error, attempts: ownerResult.attempts },
      fallbackPush: { ok: fallbackResult.ok, status: fallbackResult.status, error: fallbackResult.error, attempts: fallbackResult.attempts },
      ...(thrown ? { thrown } : {}),
    });
    deliverFixflow.lastUpdated = updated;
  }
  return { replyResult, ownerResult, fallbackResult, record: deliverFixflow.lastUpdated };
}

// ---------- FixFlow 後台獨立化（2026-12-28 使用者拍板先做） ----------
// 背景整理不再靠 Muse hook：Worker 自己把佇列案件同步進案件紀錄、
// 產生摘要、（有設定才）寄通知信，同步成功自己 ack 佇列。
// 儲存：有 D1 binding（env.DB）寫 D1；沒有就用 KV 案件索引
// fixflow:case:<leadId>（完整欄位＋狀態歷程，TTL 180 天），兩者介面相同，
// 案件頁讀同一份。Google Sheet 降為選配鏡像，不再是必要路徑。
// AI 摘要：規則版先行不靠 key；填了 FIXFLOW_AI_API_KEY（Cloudflare secret）
// 才呼叫 OpenAI 相容 API 潤飾摘要＋核對分類，失敗自動退規則版。
// 通知信：填了 RESEND_API_KEY＋FIXFLOW_NOTIFY_EMAIL＋FIXFLOW_EMAIL_FROM
// 才寄，沒設定不寄也不卡流程（老闆 LINE 推播是主通知）。
export const FIXFLOW_CASES_URL_KEY = "fixflow:casesUrl";
export const FIXFLOW_CASES_TOKEN_KEY = "fixflow:casesToken";
export const FIXFLOW_RECORD_TTL_SECONDS = 180 * 24 * 60 * 60;

export function fixflowRuleSummary(c) {
  const info = c.info || {};
  const bits = [];
  bits.push(c.emergency && c.category === "緊急" ? "緊急" : `${c.category || "自動門維修"}${c.emergency ? "（緊急）" : c.urgency === "high" ? "（急迫度高）" : ""}`);
  const cond = [info.doorType, info.symptom].filter(Boolean).join(" ");
  if (cond) bits.push(cond);
  if (info.company) bits.push(info.company);
  if (info.area) bits.push(info.area);
  if (info.phone) bits.push(`電話 ${info.phone}`);
  if (info.preferredTime) bits.push(`方便時間 ${info.preferredTime}`);
  if ((c.photoCount || 0) > 0) bits.push(`照片 ${c.photoCount} 張`);
  bits.push((c.missing || []).length ? `還缺：${c.missing.join("、")}` : "資料齊全");
  bits.push(`狀態：${c.status || "待處理"}`);
  return bits.join("｜");
}

// 把佇列紀錄（fixflow / fixflow_photo / fixflow_status）併進案件紀錄。
// existing 為已存案件（可 null），回傳合併後完整案件，含狀態歷程 history。
export function mergeFixflowCaseRecord(existing, record, now = Date.now()) {
  const ff = (record && record.fixflow) || {};
  const leadId = ff.leadId || (existing && existing.leadId);
  if (!leadId) return null;
  const prev = existing || {};
  const info = { ...(prev.info || {}) };
  for (const k of ["company", "area", "phone", "preferredTime", "doorType", "symptom"]) {
    const v = ff[k] !== undefined ? ff[k] : (ff.info && ff.info[k]);
    if (v) info[k] = v;
  }
  const missing = ff.missing !== undefined ? ff.missing : fixflowMissing(info, ff.category || prev.category || "");
  const status = ff.status || prev.status || "待處理";
  const messages = ff.allMessages && ff.allMessages.length
    ? ff.allMessages
    : (prev.messages || []);
  const history = Array.isArray(prev.history) ? [...prev.history] : [];
  const eventLabel = record.type === "fixflow_photo" ? `客戶傳照片（共 ${ff.photoCount || 0} 張）`
    : record.type === "fixflow_status" ? `狀態改為${status}`
    : ff.isNew ? "新案件登記" : "客戶補充資料";
  const lastHist = history[history.length - 1];
  if (!lastHist || lastHist.label !== eventLabel || now - (lastHist.at || 0) > 60000) {
    history.push({ at: record.timestamp || now, label: eventLabel });
  }
  const merged = {
    ...prev,
    leadId,
    customerUserId: record.userId && record.type !== "fixflow_status"
      ? record.userId : (ff.customerUserId || prev.customerUserId || null),
    status,
    category: ff.category || prev.category || "自動門維修",
    urgency: ff.urgency || prev.urgency || "medium",
    emergency: Boolean(ff.emergency || prev.emergency),
    info,
    missing,
    messages,
    photoCount: Math.max(ff.photoCount || 0, prev.photoCount || 0),
    createdAt: ff.createdAt || prev.createdAt || record.timestamp || now,
    updatedAt: now,
    completeAt: missing.length === 0
      ? (prev.completeAt || record.timestamp || now)
      : (prev.completeAt || null),
    remindCount: prev.remindCount || 0,
    lastRemindAt: prev.lastRemindAt || null,
    remindFailures: prev.remindFailures || 0,
    emailedStages: prev.emailedStages || [],
    history: history.slice(-30),
  };
  merged.summary = fixflowRuleSummary(merged);
  merged.summarySource = "rule";
  return merged;
}

async function d1EnsureSchema(env) {
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS fixflow_cases (lead_id TEXT PRIMARY KEY, status TEXT, category TEXT, urgency TEXT, emergency INTEGER, company TEXT, phone TEXT, area TEXT, summary TEXT, data TEXT, created_at INTEGER, updated_at INTEGER)",
  ).run();
}

async function storeFixflowCase(env, caseInfo) {
  // D1 優先；失敗或沒 binding 退 KV，案件紀錄不能因儲存層掛掉而消失
  if (env.DB) {
    try {
      await d1EnsureSchema(env);
      const info = caseInfo.info || {};
      await env.DB.prepare(
        "INSERT INTO fixflow_cases (lead_id,status,category,urgency,emergency,company,phone,area,summary,data,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) "
        + "ON CONFLICT(lead_id) DO UPDATE SET status=excluded.status,category=excluded.category,urgency=excluded.urgency,emergency=excluded.emergency,company=excluded.company,phone=excluded.phone,area=excluded.area,summary=excluded.summary,data=excluded.data,updated_at=excluded.updated_at",
      ).bind(
        caseInfo.leadId, caseInfo.status, caseInfo.category, caseInfo.urgency,
        caseInfo.emergency ? 1 : 0, info.company || "", info.phone || "",
        info.area || "", caseInfo.summary || "", JSON.stringify(caseInfo),
        caseInfo.createdAt || 0, caseInfo.updatedAt || 0,
      ).run();
      // KV 索引同步一份給逾時提醒/每日彙總掃（既有路徑不動）
      await env.QUEUE.put(`fixflow:case:${caseInfo.leadId}`, JSON.stringify(caseInfo), {
        expirationTtl: FIXFLOW_RECORD_TTL_SECONDS,
      }).catch(() => {});
      return "d1";
    } catch { /* 落到 KV */ }
  }
  await env.QUEUE.put(`fixflow:case:${caseInfo.leadId}`, JSON.stringify(caseInfo), {
    expirationTtl: FIXFLOW_RECORD_TTL_SECONDS,
  });
  return "kv";
}

export async function loadFixflowCases(env) {
  // D1 與 KV 合併（同 leadId 以 D1 為準）：D1 上線前的舊案件在 KV，
  // 只讀 D1 會漏舊案；KV 索引也持續同步，兩邊互為備援。
  const byId = new Map();
  const listed = await env.QUEUE.list({ prefix: "fixflow:case:" }).catch(() => ({ keys: [] }));
  for (const { name } of listed.keys || []) {
    const raw = await env.QUEUE.get(name).catch(() => null);
    if (!raw) continue;
    try { const c = JSON.parse(raw); if (c.leadId) byId.set(c.leadId, c); } catch { /* 壞紀錄跳過 */ }
  }
  if (env.DB) {
    try {
      await d1EnsureSchema(env);
      const { results } = await env.DB.prepare(
        "SELECT data FROM fixflow_cases ORDER BY created_at DESC LIMIT 500",
      ).all();
      for (const r of results || []) {
        try { const c = JSON.parse(r.data); if (c.leadId) byId.set(c.leadId, c); } catch { /* 跳過 */ }
      }
    } catch { /* D1 掛了用 KV */ }
  }
  return [...byId.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

// 清除 FixFlow 測試案件記錄（2026-12-28 使用者確認）：只刪案件/佇列/診斷/
// 序號等記錄狀態，保留老闆綁定、店家電話、案件表/官網連結、案件頁 token、
// 圖文選單 id 與一般管家佇列。未知 fixflow:* key 一律保留並回報，避免誤刪設定。
export const FIXFLOW_PRESERVED_KEYS = [
  FIXFLOW_OWNER_KEY,
  FIXFLOW_SHOP_PHONE_KEY,
  FIXFLOW_SHEET_URL_KEY,
  FIXFLOW_WEBSITE_URL_KEY,
  FIXFLOW_CASES_URL_KEY,
  FIXFLOW_CASES_TOKEN_KEY,
  "fixflow:richMenuId",
];

const FIXFLOW_RECORD_KEY_PREFIXES = [
  "fixflow:case:",
  "fixflow:open:",
  "fixflow:last:",
  "fixflow:pending-photos:",
  "fixflow:seen:",
  "fixflow:seq:",
  "fixflow:daily:",
];

async function listAllKvKeys(env) {
  const names = [];
  let cursor;
  do {
    const page = await env.QUEUE.list({ limit: 1000, ...(cursor ? { cursor } : {}) });
    for (const key of page.keys || []) names.push(key.name);
    cursor = page.list_complete === false ? page.cursor : null;
  } while (cursor);
  return names;
}

export async function purgeFixflowRecords(env) {
  const preserved = new Set(FIXFLOW_PRESERVED_KEYS);
  const beforeNames = await listAllKvKeys(env);
  const preservedBefore = Object.fromEntries(
    FIXFLOW_PRESERVED_KEYS.map((name) => [name, beforeNames.includes(name)]),
  );

  // 先確認 D1 可讀，避免刪到一半才發現案件紀錄刪不掉。
  let d1CasesBefore = null;
  if (env.DB) {
    await d1EnsureSchema(env);
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM fixflow_cases").first();
    d1CasesBefore = Number(row && row.n) || 0;
  }

  const deleted = {
    queueRecords: 0,
    kvCaseIndex: 0,
    kvOpen: 0,
    kvLast: 0,
    kvPendingPhotos: 0,
    kvSeen: 0,
    kvSeq: 0,
    kvDaily: 0,
    kvDiag: 0,
    d1Cases: 0,
    pendingFlag: 0,
  };
  const unknownPreserved = [];
  let remainingButlerQueue = 0;

  // 先刪佇列 FixFlow 紀錄，避免 cron 在清除途中又同步回案件紀錄。
  for (const name of beforeNames) {
    if (isInternalKey(name)) continue;
    const raw = await env.QUEUE.get(name).catch(() => null);
    if (raw == null) continue;
    let record = null;
    try { record = JSON.parse(raw); } catch { record = null; }
    const isFixflow = Boolean(record && (
      ["fixflow", "fixflow_photo", "fixflow_status"].includes(record.type)
      || record.fixflow
    ));
    if (isFixflow) {
      await env.QUEUE.delete(name);
      deleted.queueRecords++;
    } else {
      remainingButlerQueue++;
    }
  }

  if (env.DB) {
    await env.DB.prepare("DELETE FROM fixflow_cases").run();
    deleted.d1Cases = d1CasesBefore;
  }

  const categoryByPrefix = [
    ["fixflow:case:", "kvCaseIndex"],
    ["fixflow:open:", "kvOpen"],
    ["fixflow:last:", "kvLast"],
    ["fixflow:pending-photos:", "kvPendingPhotos"],
    ["fixflow:seen:", "kvSeen"],
    ["fixflow:seq:", "kvSeq"],
    ["fixflow:daily:", "kvDaily"],
  ];
  for (const name of beforeNames) {
    if (preserved.has(name)) continue;
    if (name === FIXFLOW_DIAG_KEY) {
      await env.QUEUE.delete(name);
      deleted.kvDiag++;
      continue;
    }
    const category = categoryByPrefix.find(([prefix]) => name.startsWith(prefix));
    if (category) {
      await env.QUEUE.delete(name);
      deleted[category[1]]++;
    } else if (name.startsWith("fixflow:")) {
      unknownPreserved.push(name);
    }
  }

  // 佇列已無任何訊息才清 pending 旗標；有管家訊息就保留原狀態。
  if (remainingButlerQueue === 0 && beforeNames.includes(PENDING_KEY)) {
    await env.QUEUE.delete(PENDING_KEY);
    deleted.pendingFlag = 1;
  }

  const afterNames = await listAllKvKeys(env);
  let remainingFixflowQueue = 0;
  for (const name of afterNames) {
    if (isInternalKey(name)) continue;
    const raw = await env.QUEUE.get(name).catch(() => null);
    if (raw == null) continue;
    try {
      const record = JSON.parse(raw);
      if (["fixflow", "fixflow_photo", "fixflow_status"].includes(record.type) || record.fixflow) {
        remainingFixflowQueue++;
      }
    } catch { /* 非 JSON 視為一般佇列，不刪 */ }
  }
  const remainingCases = (await loadFixflowCases(env)).length;
  const preservedAfter = Object.fromEntries(
    FIXFLOW_PRESERVED_KEYS.map((name) => [name, afterNames.includes(name)]),
  );

  return {
    ok: remainingCases === 0 && remainingFixflowQueue === 0,
    deleted,
    remainingCases,
    remainingFixflowQueue,
    remainingButlerQueue,
    preservedBefore,
    preservedAfter,
    unknownPreserved,
  };
}

// AI 潤飾（選配）：有 key 才呼叫 OpenAI 相容 API；任何失敗回 null 用規則版。
export async function aiPolishSummary(fetchImpl, env, caseInfo) {
  const key = env.FIXFLOW_AI_API_KEY;
  if (!key) return null;
  const base = (env.FIXFLOW_AI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta/openai").replace(/\/$/, "");
  // 預設新版 Flash-Lite：免費額度約 500 次/日（2.5 版僅約 20 次/日）；
  // Google 不保證額度，以 AI Studio 專案頁為準。FIXFLOW_AI_MODEL 可覆蓋。
  const model = env.FIXFLOW_AI_MODEL || "gemini-3.5-flash-lite";
  let timer;
  try {
    const res = await Promise.race([
      fetchImpl(`${base}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model,
          messages: [
            { role: "system", content: "你是自動門維修接單助理。依案件資料回 JSON：{\"summary\":\"一句話中文摘要\",\"category\":\"自動門維修|新機安裝|保養維護|產品詢價|緊急\"}。不要報價、不要承諾到場時間。" },
            { role: "user", content: JSON.stringify({ messages: caseInfo.messages || [], info: caseInfo.info, missing: caseInfo.missing, ruleSummary: caseInfo.summary }) },
          ],
          temperature: 0.2,
        }),
      }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("ai timeout")), 8000); }),
    ]);
    if (!res || !res.ok) return null;
    const body = await res.json().catch(() => null);
    const text = body && body.choices && body.choices[0] && body.choices[0].message
      ? body.choices[0].message.content : "";
    const m = String(text || "").match(/\{[\s\S]*\}/);
    if (!m) return null;
    const parsed = JSON.parse(m[0]);
    if (!parsed.summary) return null;
    return { summary: String(parsed.summary).slice(0, 300), category: parsed.category || null };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// 通知信（選配 Resend）：三個設定齊了才寄；回傳是否寄出，不丟例外。
export async function sendFixflowEmail(fetchImpl, env, caseInfo, stage) {
  const key = env.RESEND_API_KEY;
  const to = env.FIXFLOW_NOTIFY_EMAIL;
  const from = env.FIXFLOW_EMAIL_FROM;
  if (!key || !to || !from) return false;
  const head = stage === "emergency" ? "🚨 緊急案件" : stage === "complete" ? "✅ 資料齊全" : "🔔 新案件";
  try {
    const res = await fetchImpl("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        from, to: [to],
        subject: `【FixFlow ${head}】${caseInfo.leadId} ${caseInfo.category || ""}`,
        text: `${caseInfo.summary}\n\n案件編號：${caseInfo.leadId}\n狀態：${caseInfo.status}\n客戶訊息：${(caseInfo.messages || []).join(" / ")}`,
      }),
    });
    return Boolean(res && res.ok);
  } catch {
    return false;
  }
}

// 同步單筆佇列紀錄進案件紀錄；成功且投遞已完成就 ack（刪佇列）。
// 投遞 pending/failed 的新案只同步紀錄、不 ack，留給 redeliver 補送。
export async function syncFixflowRecord(env, fetchImpl, key, record, now = Date.now(), opts = {}) {
  if (!record || !["fixflow", "fixflow_photo", "fixflow_status"].includes(record.type)) {
    return { synced: false, acked: false };
  }
  const leadId = record.fixflow && record.fixflow.leadId;
  if (!leadId) return { synced: false, acked: false };
  let existing = null;
  try { existing = JSON.parse((await env.QUEUE.get(`fixflow:case:${leadId}`)) || "null"); } catch { existing = null; }
  let merged = mergeFixflowCaseRecord(existing, record, now);
  if (!merged) return { synced: false, acked: false };
  const ai = await aiPolishSummary(fetchImpl, env, merged);
  if (ai) {
    merged = { ...merged, summary: ai.summary, summarySource: "ai",
      ...(ai.category ? { category: ai.category } : {}) };
  }
  const stage = merged.emergency ? "emergency"
    : (merged.missing || []).length === 0 ? "complete" : "new";
  if (record.type === "fixflow" && !merged.emailedStages.includes(stage)) {
    const sent = await sendFixflowEmail(fetchImpl, env, merged, stage);
    if (sent) merged = { ...merged, emailedStages: [...merged.emailedStages, stage] };
  }
  const stored = await storeFixflowCase(env, merged);
  // 即時同步只寫紀錄不 ack（opts.ack=false）：佇列紀錄留給 redeliver 補送
  // 與診斷，cron 同步時才 ack。poller 已改為 FixFlow 不喚醒 agent。
  const deliveryDone = opts.ack !== false && (record.type !== "fixflow"
    || (record.fixflow && record.fixflow.delivery === "delivered"));
  let acked = false;
  if (deliveryDone && key) {
    await env.QUEUE.delete(key).catch(() => {});
    acked = true;
  }
  return { synced: true, acked, stored, leadId };
}

// cron 同步：掃佇列裡所有 FixFlow 紀錄同步＋ack（一般管家訊息不碰）。
export async function syncFixflowQueue(env, fetchImpl = fetch, now = Date.now(), listedKeys = null) {
  const result = { synced: 0, acked: 0 };
  const listed = listedKeys || (await env.QUEUE.list().catch(() => ({ keys: [] }))).keys || [];
  for (const { name } of listed) {
    if (isInternalKey(name)) continue;
    const raw = await env.QUEUE.get(name).catch(() => null);
    if (!raw) continue;
    let record;
    try { record = JSON.parse(raw); } catch { continue; }
    if (!["fixflow", "fixflow_photo", "fixflow_status"].includes(record.type)) continue;
    try {
      const r = await syncFixflowRecord(env, fetchImpl, name, record, now);
      if (r.synced) result.synced++;
      if (r.acked) result.acked++;
    } catch { /* 單筆失敗下一輪 cron 再試，不擋其他案件 */ }
  }
  return result;
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function taipeiTimeText(ts) {
  if (!ts) return "";
  const d = new Date(ts + 8 * 60 * 60 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

// 案件查詢頁（老闆用，token 連結授權）：手機版明亮大字、狀態篩選、搜尋。
export function fixflowCasesPage(cases, { status = "", q = "", token = "" } = {}) {
  const filtered = cases.filter((c) => {
    if (status && c.status !== status) return false;
    if (q) {
      const hay = [c.leadId, c.category, c.summary, c.info && c.info.company,
        c.info && c.info.phone, c.info && c.info.area].join(" ");
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  const chip = (label, value) => {
    const active = status === value;
    const href = `/fixflow/cases?key=${encodeURIComponent(token)}${value ? `&status=${encodeURIComponent(value)}` : ""}${q ? `&q=${encodeURIComponent(q)}` : ""}`;
    return `<a class="chip${active ? " on" : ""}" href="${href}">${label}</a>`;
  };
  const statusColor = { "待處理": "#E65100", "已聯絡": "#1565C0", "已完成": "#06C755", "已關閉": "#888888" };
  const cards = filtered.map((c) => {
    const info = c.info || {};
    const tel = telUri(info.phone);
    const hist = (c.history || []).slice(-5).map((h) =>
      `<div class="hist">${escapeHtml(taipeiTimeText(h.at))}　${escapeHtml(h.label)}</div>`).join("");
    return `<section class="card">
      <div class="row"><span class="lead">${escapeHtml(c.leadId)}</span>
      <span class="badge" style="background:${statusColor[c.status] || "#666"}">${escapeHtml(c.status || "待處理")}</span></div>
      <div class="cat">${escapeHtml(c.category || "")}${c.emergency && c.category !== "緊急" ? "　🚨緊急" : !c.emergency && c.urgency === "high" ? "　🔴急" : ""}　<span class="time">${escapeHtml(taipeiTimeText(c.createdAt))}</span></div>
      <p class="summary">${escapeHtml(c.summary || fixflowRuleSummary(c))}</p>
      ${info.company ? `<div class="line">🏢 ${escapeHtml(info.company)}</div>` : ""}
      ${info.area ? `<div class="line">📍 ${escapeHtml(info.area)}</div>` : ""}
      ${info.preferredTime ? `<div class="line">🕐 ${escapeHtml(info.preferredTime)}</div>` : ""}
      ${(c.photoCount || 0) > 0 ? `<div class="line">📷 照片 ${c.photoCount} 張（在 LINE 對話裡）</div>` : ""}
      ${tel ? `<a class="call" href="${tel}">📞 ${escapeHtml(info.phone)}</a>` : ""}
      ${hist ? `<details><summary>歷程</summary>${hist}</details>` : ""}
    </section>`;
  }).join("");
  return `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>FixFlow 案件表</title><style>
*{box-sizing:border-box}body{margin:0;font-family:-apple-system,"PingFang TC","Microsoft JhengHei",sans-serif;background:#F5F7FA;color:#111}
header{background:#06C755;color:#fff;padding:18px 16px}h1{margin:0;font-size:28px}
.sub{font-size:16px;opacity:.92;margin-top:4px}
.bar{padding:14px 16px;display:flex;flex-wrap:wrap;gap:10px}
.chip{font-size:19px;font-weight:700;padding:12px 20px;border-radius:999px;background:#fff;color:#333;text-decoration:none;border:2px solid #DCE3EA}
.chip.on{background:#06C755;color:#fff;border-color:#06C755}
form{padding:0 16px 14px;display:flex;gap:10px}
input{flex:1;font-size:19px;padding:14px;border:2px solid #DCE3EA;border-radius:14px;min-width:0}
button{font-size:19px;font-weight:700;padding:14px 22px;border:0;border-radius:14px;background:#1565C0;color:#fff}
main{padding:0 16px 32px;display:grid;gap:14px}
.card{background:#fff;border-radius:18px;padding:18px;box-shadow:0 2px 10px rgba(0,0,0,.06)}
.row{display:flex;justify-content:space-between;align-items:center;gap:10px}
.lead{font-size:24px;font-weight:800;word-break:break-all}
.badge{color:#fff;font-size:16px;font-weight:700;padding:6px 14px;border-radius:999px;white-space:nowrap}
.cat{font-size:19px;font-weight:700;margin-top:8px}.time{color:#888;font-weight:400;font-size:16px}
.summary{font-size:18px;line-height:1.55;margin:10px 0}
.line{font-size:18px;margin-top:6px}
.call{display:block;margin-top:14px;background:#06C755;color:#fff;text-align:center;font-size:22px;font-weight:800;padding:16px;border-radius:14px;text-decoration:none}
details{margin-top:12px;font-size:16px;color:#555}summary{font-size:17px;font-weight:700;cursor:pointer}
.hist{margin-top:6px}.empty{font-size:20px;text-align:center;color:#777;padding:40px 0}
</style></head><body>
<header><h1>📋 FixFlow 案件表</h1><div class="sub">共 ${filtered.length} 件（全部 ${cases.length} 件）</div></header>
<nav class="bar">${chip("全部", "")}${chip("🟠 待處理", "待處理")}${chip("🔵 已聯絡", "已聯絡")}${chip("🟢 已完成", "已完成")}</nav>
<form method="get" action="/fixflow/cases">
<input type="hidden" name="key" value="${escapeHtml(token)}">
${status ? `<input type="hidden" name="status" value="${escapeHtml(status)}">` : ""}
<input name="q" value="${escapeHtml(q)}" placeholder="搜尋電話 / 公司 / 編號">
<button type="submit">搜尋</button></form>
<main>${cards || '<div class="empty">沒有符合的案件</div>'}</main>
</body></html>`;
}

// ---------- FixFlow 逾時提醒＋每日彙總（cron 每 5 分鐘） ----------
// 純腳本掃 KV 案件索引，不喚醒 AI。KV 成本：list 288/日（免費 1,000/日，
// 加上 poller full 自我修復約 288/日仍在額度內），案件 get 只在有索引時。
export async function handleScheduled(env, fetchImpl = fetch, now = Date.now(), opts = {}) {
  const result = { checked: 0, reminded: [], dailySent: false, unhandled: 0, dryRun: Boolean(opts.dryRun) };
  // 後台獨立化：cron 先把佇列 FixFlow 紀錄同步進案件紀錄並 ack（不靠 Muse），
  // 再掃案件索引做逾時提醒/每日彙總。一次 list 全用，省 KV list 額度。
  const allListed = await env.QUEUE.list().catch(() => ({ keys: [] }));
  if (!opts.dryRun) {
    result.sync = await syncFixflowQueue(env, fetchImpl, now, allListed.keys || [])
      .catch(() => ({ synced: 0, acked: 0 }));
  }
  const [ownerId, sheetUrlRaw, casesUrlRaw] = await Promise.all([
    env.QUEUE.get(FIXFLOW_OWNER_KEY).catch(() => null),
    env.QUEUE.get(FIXFLOW_SHEET_URL_KEY).catch(() => null),
    env.QUEUE.get(FIXFLOW_CASES_URL_KEY).catch(() => null),
  ]);
  const sheetUrl = casesUrlRaw || sheetUrlRaw;
  const listed = { keys: (allListed.keys || []).filter((k) => k.name.startsWith("fixflow:case:")) };
  const cases = [];
  for (const { name } of listed.keys || []) {
    if (!name.startsWith("fixflow:case:")) continue;
    const raw = await env.QUEUE.get(name).catch(() => null);
    if (!raw) continue;
    try { cases.push(JSON.parse(raw)); } catch { /* 壞紀錄跳過 */ }
  }
  result.checked = cases.length;
  const unhandled = fixflowUnhandled(cases);
  result.unhandled = unhandled.length;
  if (!ownerId) return result;

  // 逾時提醒：每案最多 2 次，推老闆卡（撥號/案件表/已聯絡/已完成都在卡上）
  for (const caseInfo of cases) {
    if (!fixflowReminderDue(caseInfo, now)) continue;
    if (opts.dryRun) { result.reminded.push(caseInfo.leadId); continue; }
    const info = caseInfo.info || {};
    const nth = (caseInfo.remindCount || 0) + 1;
    const altText = `⏰【FixFlow 還沒聯絡】案件 ${caseInfo.leadId} 已登記一段時間還沒聯絡（第 ${nth} 次提醒）`
      + `${info.company ? `，${info.company}` : ""}${info.phone ? `，電話 ${info.phone}` : ""}。請盡快聯絡客戶，處理完點「✅ 已聯絡」。`;
    const card = fixflowOwnerCard({
      leadId: caseInfo.leadId, isNew: false, category: caseInfo.category || "自動門維修",
      urgency: caseInfo.urgency || "medium", emergency: Boolean(caseInfo.emergency),
      info, missing: caseInfo.missing || [], text: altText,
      photoCount: caseInfo.photoCount || 0, sheetUrl: sheetUrl || "",
      titleOverride: `⏰ 還沒聯絡（第 ${nth} 次提醒）`, altTextOverride: altText,
    });
    const pushResult = await sendPushMessagesDetailed(fetchImpl, env, ownerId, [card], altText);
    const updated = pushResult.ok
      ? { ...caseInfo, remindCount: nth, lastRemindAt: now, remindFailures: 0 }
      : { ...caseInfo, remindFailures: (caseInfo.remindFailures || 0) + 1 };
    await env.QUEUE.put(`fixflow:case:${caseInfo.leadId}`, JSON.stringify(updated), {
      expirationTtl: FIXFLOW_CASE_TTL_SECONDS,
    }).catch(() => {});
    if (pushResult.ok) result.reminded.push(caseInfo.leadId);
    await appendDiag(env, {
      ts: new Date(now).toISOString(), leadId: caseInfo.leadId, remind: nth,
      ownerPush: { ok: pushResult.ok, status: pushResult.status, error: pushResult.error, attempts: pushResult.attempts },
    });
  }

  // 每日彙總：台北 9:00–9:59 視窗內推一次（cron 漏跑一輪還補得到），
  // fixflow:daily:<日期> 去重；無未處理不推（但記已檢查，不重複掃推）。
  const tp = taipeiParts(now);
  const inWindow = tp.hour === 9;
  if ((inWindow || opts.forceDaily) && !opts.dryRun) {
    const dailyKey = `fixflow:daily:${tp.stamp}`;
    const already = opts.forceDaily ? null : await env.QUEUE.get(dailyKey).catch(() => null);
    if (!already) {
      await env.QUEUE.put(dailyKey, String(now), { expirationTtl: 2 * QUEUE_TTL_SECONDS }).catch(() => {});
      if (unhandled.length > 0) {
        const text = fixflowDailySummaryText(unhandled, sheetUrl || "");
        const pushResult = await sendPushDetailed(fetchImpl, env, ownerId, text);
        result.dailySent = pushResult.ok;
        if (!pushResult.ok) await env.QUEUE.delete(dailyKey).catch(() => {}); // 失敗刪去重，視窗內下一輪重試
        await appendDiag(env, {
          ts: new Date(now).toISOString(), dailySummary: unhandled.length,
          ownerPush: { ok: pushResult.ok, status: pushResult.status, error: pushResult.error, attempts: pushResult.attempts },
        });
      }
    }
  } else if (opts.dryRun && (inWindow || opts.forceDaily)) {
    result.dailyWouldSend = unhandled.length > 0;
  }
  return result;
}

// ---------- FixFlow 圖文選單（rich menu 六格） ----------
// 維修/新機安裝/緊急送訊息開案件（文字經 classifyFixflow 驗證分類正確），
// 公司介紹開官網產品介紹頁（KV fixflow:websiteUrl 可換，預設示範產品頁）、
// 簡易排除 postback 回基礎判斷卡、聯絡撥號示範店家。
// 詢價/估價合併新機安裝一格；保養/詢價/估價關鍵字仍可建案不消失。
// 選單常駐對話下方，與快速回覆（輸入框上方）共存不打架；
// 一般管家使用時選單也在（示範期同一個 OA），正式交付店家 OA 時即為店家選單。
export function fixflowRichMenu(shopPhone, websiteUrl) {
  const cellW = [833, 833, 834];
  const actions = [
    { type: "message", label: "維修", text: "新案件，自動門門不開想預約維修" },
    { type: "message", label: "新機安裝", text: "想新機安裝自動門，請估價" },
    { type: "uri", label: "公司介紹", uri: validWebsiteUrl(websiteUrl) || FIXFLOW_DEFAULT_WEBSITE_URL },
    { type: "postback", label: "簡易排除", data: "action=fixflow_troubleshoot", displayText: "簡易排除" },
    { type: "message", label: "緊急", text: "自動門緊急狀況" },
    { type: "uri", label: "聯絡", uri: telUri(shopPhone) || "tel:+886422911234" },
  ];
  return {
    size: { width: 2500, height: 1686 },
    selected: true,
    name: "FixFlow 自動門選單",
    chatBarText: "自動門服務",
    areas: actions.map((action, i) => ({
      bounds: {
        x: cellW.slice(0, i % 3).reduce((a, b) => a + b, 0),
        y: Math.floor(i / 3) * 843,
        width: cellW[i % 3], height: 843,
      },
      action,
    })),
  };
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
  const safeDetail = truncateText(detail, 120);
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

// postback 解析：只認自家格式 action=done|snooze|fixflow_contacted|fixflow_photo&id=...
export function parsePostback(data) {
  if (typeof data !== "string") return null;
  const params = new URLSearchParams(data);
  const action = params.get("action");
  if (!["done", "snooze", "fixflow_contacted", "fixflow_done", "fixflow_photo", "fixflow_troubleshoot"].includes(action)) return null;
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

// 簡易排除附圖回覆：圖片＋文字步驟卡同一則 reply；
// 圖被拒（格式/網址問題）退回只送文字卡，客人仍看得到步驟與登記按鈕
export async function sendTroubleshootReply(fetchImpl, env, replyToken, origin, shopPhone = "") {
  if (!replyToken || !env.LINE_CHANNEL_ACCESS_TOKEN) return { ok: false, fallback: false };
  const first = await lineApi(fetchImpl, env, LINE_REPLY_URL,
    { replyToken, messages: fixflowTroubleshootMessages(origin, shopPhone) });
  if (first.ok) return { ok: true, fallback: false };
  const second = await lineApi(fetchImpl, env, LINE_REPLY_URL,
    { replyToken, messages: [fixflowTroubleshootCard(shopPhone)] });
  return { ok: second.ok, fallback: true };
}

// reply token 只能用一次：只在 LINE 明確回 quickReply 格式錯誤（token 未消耗）
// 時才退純文字重試；其他失敗（token 已用/逾時/網路）不重試同一 token，
// 交給呼叫端 push 補送，避免無效重試掩蓋真錯誤。
async function sendReplyDetailed(fetchImpl, env, replyToken, text, withQuickReply = false) {
  const message = { type: "text", text };
  if (withQuickReply) message.quickReply = withQuickReply === true ? QUICK_REPLY : withQuickReply;
  return sendReplyMessageDetailed(fetchImpl, env, replyToken, message, text);
}

// 卡片秒回：同一 reply token 只用一次；LINE 明確回格式錯誤（400，token 未消耗）
// 才退純文字重試，其他失敗交給呼叫端 push 補送。
async function sendReplyMessageDetailed(fetchImpl, env, replyToken, message, fallbackText) {
  if (!replyToken || !env.LINE_CHANNEL_ACCESS_TOKEN) {
    return { ok: false, status: 0, error: "no replyToken/token", attempts: 0 };
  }
  const first = await lineApi(fetchImpl, env, LINE_REPLY_URL, { replyToken, messages: [message] });
  if (first.ok) return { ...first, attempts: 1 };
  if (first.status === 400 && /quick|flex/i.test(first.error || "") && !/reply token/i.test(first.error || "") && fallbackText) {
    const second = await lineApi(fetchImpl, env, LINE_REPLY_URL, {
      replyToken, messages: [{ type: "text", text: fallbackText }],
    });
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
export async function handleRequest(request, env, fetchImpl = fetch, ctx = null) {
  const background = [];
  // waitUntil 立即註冊（2026-12-28 FF-009 教訓）：舊版等 handler 最後才註冊，
  // 同步段 KV 寫入拖長時 LINE 先斷線、執行被取消，投遞根本沒開始也無 diag，
  // 靠 poller 45 秒後補送才到（新案 5 件 3 件如此）。註冊後斷線也不取消。
  const scheduleBackground = (promise) => {
    const p = Promise.resolve(promise).catch(() => {});
    background.push(p);
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p);
  };
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/health" && request.method === "GET") {
    return jsonResponse({ ok: true, fixflow: "demo-autodoor-menu3-2026-12-28" });
  }

  // 簡易排除步驟圖公開供圖（LINE 圖片訊息抓取，無個資不需授權）
  if (path === "/fixflow/troubleshoot.png" && request.method === "GET") {
    const bin = atob(FIXFLOW_TROUBLESHOOT_IMAGE_B64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Response(bytes, { headers: {
      "Content-Type": "image/png",
      "Cache-Control": "public, max-age=86400",
    } });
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

  // FixFlow 示範店家電話（客戶卡片「打給店家」）：存 KV，預設示範號碼
  if (path === "/fixflow/shop" && request.method === "POST") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: "invalid json" }, 400); }
    if (!body.phone) return jsonResponse({ error: "phone is required" }, 400);
    await env.QUEUE.put(FIXFLOW_SHOP_PHONE_KEY, String(body.phone).slice(0, 32));
    return jsonResponse({ ok: true });
  }

  // FixFlow 案件表連結（老闆通知卡「📋 案件表」按鈕）：存 KV 不寫死 repo，
  // 正式交付換店家自己的表；只接受 https，沒設定就不顯示按鈕
  if (path === "/fixflow/sheet" && request.method === "POST") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: "invalid json" }, 400); }
    const sheetUrl = validSheetUrl(body.url);
    if (!sheetUrl) return jsonResponse({ error: "valid https url is required" }, 400);
    await env.QUEUE.put(FIXFLOW_SHEET_URL_KEY, sheetUrl);
    return jsonResponse({ ok: true });
  }

  // FixFlow 公司介紹官網連結（圖文選單「公司介紹」格）：存 KV 可換店家官網，
  // 只接受 https；換連結後要重跑 setup-fixflow-rich-menu.py 更新預設選單才生效
  if (path === "/fixflow/website" && request.method === "POST") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: "invalid json" }, 400); }
    const websiteUrl = validWebsiteUrl(body.url);
    if (!websiteUrl) return jsonResponse({ error: "valid https url is required" }, 400);
    await env.QUEUE.put(FIXFLOW_WEBSITE_URL_KEY, websiteUrl);
    return jsonResponse({ ok: true, websiteUrl });
  }

  // FixFlow 診斷：最近投遞狀態（reply/owner push/fallback 的 HTTP 狀態與錯誤）
  if (path === "/fixflow/diag" && request.method === "GET") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    let list = [];
    try { list = JSON.parse((await env.QUEUE.get(FIXFLOW_DIAG_KEY)) || "[]"); } catch { list = []; }
    return jsonResponse({ ok: true, diag: Array.isArray(list) ? list : [] });
  }

  // FixFlow 圖文選單建立（Bearer）：圖片由本機腳本 base64 傳入，Worker 用
  // 既有 LINE token 建選單→上傳圖→設全體預設，token 不出 Cloudflare。
  // GET 回目前預設選單 id 驗證真的掛上。
  if (path === "/fixflow/richmenu" && request.method === "GET") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    const res = await fetchImpl("https://api.line.me/v2/bot/user/all/richmenu", {
      headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
    }).catch(() => null);
    let body = {};
    try { body = res ? await res.json() : {}; } catch { body = {}; }
    return jsonResponse({
      ok: Boolean(res && res.ok), status: res ? res.status : 0,
      defaultRichMenuId: body.richMenuId || null,
      storedRichMenuId: await env.QUEUE.get("fixflow:richMenuId").catch(() => null),
      websiteUrl: validWebsiteUrl(await env.QUEUE.get(FIXFLOW_WEBSITE_URL_KEY).catch(() => null)) || FIXFLOW_DEFAULT_WEBSITE_URL,
    });
  }
  if (path === "/fixflow/richmenu" && request.method === "POST") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: "invalid json" }, 400); }
    if (!body.imageBase64) return jsonResponse({ error: "imageBase64 is required" }, 400);
    const shopPhone = (await env.QUEUE.get(FIXFLOW_SHOP_PHONE_KEY).catch(() => null)) || FIXFLOW_DEFAULT_SHOP_PHONE;
    // 公司介紹連結：body.websiteUrl 可同時設定並存 KV，沒給讀 KV、再沒給用示範官網
    let websiteUrl = validWebsiteUrl(body.websiteUrl);
    if (websiteUrl) await env.QUEUE.put(FIXFLOW_WEBSITE_URL_KEY, websiteUrl).catch(() => {});
    else websiteUrl = validWebsiteUrl(await env.QUEUE.get(FIXFLOW_WEBSITE_URL_KEY).catch(() => null)) || FIXFLOW_DEFAULT_WEBSITE_URL;
    const oldRichMenuId = await env.QUEUE.get("fixflow:richMenuId").catch(() => null);
    const auth = { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` };
    const createRes = await fetchImpl("https://api.line.me/v2/bot/richmenu", {
      method: "POST", headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify(fixflowRichMenu(shopPhone, websiteUrl)),
    }).catch(() => null);
    let created = {};
    try { created = createRes ? await createRes.json() : {}; } catch { created = {}; }
    if (!createRes || !createRes.ok || !created.richMenuId) {
      return jsonResponse({ ok: false, step: "create", status: createRes ? createRes.status : 0, line: created }, 502);
    }
    const richMenuId = created.richMenuId;
    const binary = Uint8Array.from(atob(body.imageBase64), (c) => c.charCodeAt(0));
    const upRes = await fetchImpl(`https://api-data.line.me/v2/bot/richmenu/${richMenuId}/content`, {
      method: "POST", headers: { ...auth, "Content-Type": "image/png" }, body: binary,
    }).catch(() => null);
    if (!upRes || !upRes.ok) {
      return jsonResponse({ ok: false, step: "upload", richMenuId, status: upRes ? upRes.status : 0 }, 502);
    }
    const defRes = await fetchImpl(`https://api.line.me/v2/bot/user/all/richmenu/${richMenuId}`, {
      method: "POST", headers: auth,
    }).catch(() => null);
    if (!defRes || !defRes.ok) {
      return jsonResponse({ ok: false, step: "set-default", richMenuId, status: defRes ? defRes.status : 0 }, 502);
    }
    await env.QUEUE.put("fixflow:richMenuId", richMenuId).catch(() => {});
    // 清理舊選單（已不是預設才刪，失敗不影響新選單生效）
    let deletedOldRichMenuId = null;
    if (oldRichMenuId && oldRichMenuId !== richMenuId) {
      const delRes = await fetchImpl(`https://api.line.me/v2/bot/richmenu/${oldRichMenuId}`, {
        method: "DELETE", headers: auth,
      }).catch(() => null);
      if (delRes && delRes.ok) deletedOldRichMenuId = oldRichMenuId;
    }
    return jsonResponse({ ok: true, richMenuId, websiteUrl, deletedOldRichMenuId });
  }

  // FixFlow 逾時提醒/每日彙總手動觸發（Bearer）：cron 每 5 分鐘自動跑，
  // 這支給 agent 驗證用——offsetMinutes 把「現在」往後推（不用乾等 30 分鐘），
  // forceDaily 立即推彙總（略過去重，慎用會多推一則），dryRun 只回報不推。
  if (path === "/fixflow/remind-check" && request.method === "POST") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    let body = {};
    try { body = await request.json(); } catch { body = {}; }
    const now = Date.now() + (Number(body.offsetMinutes) || 0) * 60 * 1000;
    const result = await handleScheduled(env, fetchImpl, now, {
      forceDaily: Boolean(body.forceDaily), dryRun: Boolean(body.dryRun),
    });
    return jsonResponse({ ok: true, ...result });
  }

  // FixFlow 案件索引補登/更新（Bearer）：舊案件索引欄位不全時由 agent 補齊
  // （狀態/資訊/completeAt），讓逾時提醒與每日彙總掃得到；不覆蓋提醒計數。
  if (path === "/fixflow/case" && request.method === "POST") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: "invalid json" }, 400); }
    if (!body.case || !body.case.leadId) return jsonResponse({ error: "case.leadId is required" }, 400);
    const key = `fixflow:case:${body.case.leadId}`;
    let existing = null;
    try { existing = JSON.parse((await env.QUEUE.get(key)) || "null"); } catch { existing = null; }
    const merged = {
      ...(existing || {}), ...body.case,
      remindCount: (existing && existing.remindCount) || body.case.remindCount || 0,
      lastRemindAt: (existing && existing.lastRemindAt) || body.case.lastRemindAt || null,
    };
    await env.QUEUE.put(key, JSON.stringify(merged), { expirationTtl: FIXFLOW_CASE_TTL_SECONDS });
    return jsonResponse({ ok: true, leadId: merged.leadId, status: merged.status || null });
  }

  // FixFlow 結案：agent 處理完且資料齊全後關閉未結案件，下一筆維修開新案。
  // 結案不刪案件記憶：搬到 fixflow:last:<userId>，之後客戶補傳照片仍能
  // 附到最近案件並秒回確認（2026-12-28 FF-004 已聯絡後傳照片無回覆教訓）。
  if (path === "/fixflow/close" && request.method === "POST") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: "invalid json" }, 400); }
    if (!body.userId) return jsonResponse({ error: "userId is required" }, 400);
    const openKey = `fixflow:open:${body.userId}`;
    let open = null;
    try { open = JSON.parse((await env.QUEUE.get(openKey)) || "null"); } catch { open = null; }
    if (open && open.leadId) {
      const closedStatus = open.status === "已聯絡" || open.status === "已完成" ? open.status : "已關閉";
      await env.QUEUE.put(`fixflow:last:${body.userId}`, JSON.stringify({
        ...open, status: closedStatus, closedAt: Date.now(),
      }), { expirationTtl: QUEUE_TTL_SECONDS });
      // 案件索引同步結案：已關閉不再逾時提醒、不進每日彙總
      try {
        const caseInfo = JSON.parse((await env.QUEUE.get(`fixflow:case:${open.leadId}`)) || "null");
        if (caseInfo) {
          await env.QUEUE.put(`fixflow:case:${open.leadId}`, JSON.stringify({
            ...caseInfo, status: closedStatus, closedAt: Date.now(),
          }), { expirationTtl: FIXFLOW_CASE_TTL_SECONDS });
        }
      } catch { /* 索引更新失敗不擋結案 */ }
    }
    await env.QUEUE.delete(openKey);
    return jsonResponse({ ok: true });
  }

  // FixFlow 最近案件補登（Bearer）：舊案件在 last 機制上線前已結案時，
  // 由 agent 從 Sheet 補登，讓客戶補傳照片仍附得到最近案件
  if (path === "/fixflow/last" && request.method === "POST") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: "invalid json" }, 400); }
    if (!body.userId || !body.case || !body.case.leadId) {
      return jsonResponse({ error: "userId and case.leadId are required" }, 400);
    }
    await env.QUEUE.put(`fixflow:last:${body.userId}`, JSON.stringify(body.case), {
      expirationTtl: QUEUE_TTL_SECONDS,
    });
    return jsonResponse({ ok: true });
  }


  // FixFlow 補送：投遞卡 pending/failed（例如 OA 被切手動聊天模式擋下）時，
  // 補 push 客戶確認＋老闆通知。已送達不重送；poller 發現卡住會自動呼叫。
  if (path === "/fixflow/redeliver" && request.method === "POST") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: "invalid json" }, 400); }
    if (!body.key) return jsonResponse({ error: "key is required" }, 400);
    const raw = await env.QUEUE.get(body.key).catch(() => null);
    if (raw == null) return jsonResponse({ ok: true, skipped: "record-gone" });
    let record;
    try { record = JSON.parse(raw); } catch { return jsonResponse({ error: "invalid record" }, 400); }
    if (!record.fixflow || record.type !== "fixflow") {
      return jsonResponse({ ok: true, skipped: "not-fixflow" });
    }
    const ff = record.fixflow;
    const ownerNeeded = ff.isNew || ff.emergency || (ff.missing || []).length === 0;
    if (ff.replyDelivered && (!ownerNeeded || ff.ownerNotified)) {
      return jsonResponse({ ok: true, skipped: "already-delivered", leadId: ff.leadId });
    }
    if (ff.delivery === "redelivering" && Date.now() - (ff.lastRedeliverAt || 0) < 30000) {
      return jsonResponse({ ok: true, skipped: "redelivering", leadId: ff.leadId });
    }
    const shopPhone = (await env.QUEUE.get(FIXFLOW_SHOP_PHONE_KEY).catch(() => null)) || FIXFLOW_DEFAULT_SHOP_PHONE;
    // 先標 redelivering 防 poller/hook 同時重複補送
    const marked = { ...record, fixflow: { ...ff, delivery: "redelivering", lastRedeliverAt: Date.now() } };
    await env.QUEUE.put(body.key, JSON.stringify(marked), { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {});
    const result = await deliverFixflow(fetchImpl, env, {
      recordKey: body.key, record: marked, shopPhone, redeliver: true,
    });
    return jsonResponse({
      ok: result.record.fixflow.delivery === "delivered",
      leadId: ff.leadId,
      delivery: result.record.fixflow.delivery,
      reply: { ok: result.replyResult.ok, status: result.replyResult.status, error: result.replyResult.error },
      ownerPush: { ok: result.ownerResult.ok, status: result.ownerResult.status, error: result.ownerResult.error },
    });
  }

  // FixFlow 案件查詢頁（老闆用）：token 連結授權，不公開客戶電話。
  // POST /fixflow/cases-token（Bearer）產生/輪替 token 並回案件頁路徑；
  // 之後把完整連結存 KV fixflow:casesUrl，老闆卡「📋 案件表」就連這頁。
  if (path === "/fixflow/cases-token" && request.method === "POST") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    const token = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
    await env.QUEUE.put(FIXFLOW_CASES_TOKEN_KEY, token);
    return jsonResponse({ ok: true, path: `/fixflow/cases?key=${token}` });
  }
  if (path === "/fixflow/cases-url" && request.method === "POST") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: "invalid json" }, 400); }
    const casesUrl = validSheetUrl(body.url);
    if (!casesUrl) return jsonResponse({ error: "valid https url is required" }, 400);
    await env.QUEUE.put(FIXFLOW_CASES_URL_KEY, casesUrl);
    return jsonResponse({ ok: true });
  }
  if (path === "/fixflow/cases" && request.method === "GET") {
    const key = url.searchParams.get("key") || "";
    const stored = await env.QUEUE.get(FIXFLOW_CASES_TOKEN_KEY).catch(() => null);
    if (!stored || !timingSafeEqual(key, stored)) {
      return new Response("連結無效或已輪替，請從老闆通知卡的「📋 案件表」重新開啟。",
        { status: 401, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
    const cases = await loadFixflowCases(env);
    const html = fixflowCasesPage(cases, {
      status: url.searchParams.get("status") || "",
      q: (url.searchParams.get("q") || "").slice(0, 60),
      token: key,
    });
    return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
  }
  // 清除 FixFlow 測試案件記錄（Bearer＋確認字串）：刪 D1/KV 案件、佇列
  // FixFlow 紀錄、diag、序號與每日去重；保留設定/選單/token/管家佇列。
  if (path === "/fixflow/purge-records" && request.method === "POST") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: "invalid json" }, 400); }
    if (body.confirm !== "DELETE_FIXFLOW_RECORDS") {
      return jsonResponse({ error: "confirm DELETE_FIXFLOW_RECORDS is required" }, 400);
    }
    try {
      return jsonResponse(await purgeFixflowRecords(env));
    } catch (e) {
      return jsonResponse({ ok: false, error: String((e && e.message) || e).slice(0, 300) }, 500);
    }
  }

  // 後台獨立化手動同步（Bearer）：cron 每 5 分鐘自動跑，這支給驗證用
  if (path === "/fixflow/sync" && request.method === "POST") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    const result = await syncFixflowQueue(env, fetchImpl);
    const cases = await loadFixflowCases(env);
    return jsonResponse({ ok: true, ...result, cases: cases.length,
      storage: env.DB ? "d1-or-kv" : "kv",
      aiConfigured: Boolean(env.FIXFLOW_AI_API_KEY),
      emailConfigured: Boolean(env.RESEND_API_KEY && env.FIXFLOW_NOTIFY_EMAIL && env.FIXFLOW_EMAIL_FROM) });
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
        const pbSource = event.source || {};
        if (parsed.action === "fixflow_troubleshoot") {
          // 簡易排除：回基礎判斷卡，不建案、不進佇列
          const shopPhone = (await env.QUEUE.get(FIXFLOW_SHOP_PHONE_KEY).catch(() => null))
            || FIXFLOW_DEFAULT_SHOP_PHONE;
          await sendTroubleshootReply(fetchImpl, env, event.replyToken, url.origin, shopPhone);
          accepted++;
          continue;
        }
        if (parsed.action === "fixflow_photo") {
          // 客戶點「傳照片」：引導直接傳圖，不進佇列
          await sendReply(fetchImpl, env, event.replyToken,
            `好，直接把門的照片傳給我就行，我會附到案件 ${parsed.id || ""}，師傅先看照片好判斷。`,
            fixflowQuickReply([]));
          accepted++;
          continue;
        }
        if (parsed.action === "fixflow_contacted" || parsed.action === "fixflow_done") {
          // 老闆點「已聯絡」/「已完成」：更新案件狀態＋進佇列讓背景 Sheet 同步；
          // 兩種狀態都不再逾時提醒、不進每日彙總
          const leadId = parsed.id;
          const newStatus = parsed.action === "fixflow_done" ? "已完成" : "已聯絡";
          let customerUserId = null;
          try {
            const caseRaw = await env.QUEUE.get(`fixflow:case:${leadId}`);
            const caseInfo = JSON.parse(caseRaw || "null");
            if (caseInfo) {
              customerUserId = caseInfo.customerUserId || null;
              caseInfo.status = newStatus;
              if (newStatus === "已完成") caseInfo.doneAt = event.timestamp || Date.now();
              else caseInfo.contactedAt = event.timestamp || Date.now();
              await env.QUEUE.put(`fixflow:case:${leadId}`, JSON.stringify(caseInfo), {
                expirationTtl: FIXFLOW_CASE_TTL_SECONDS,
              });
              if (customerUserId) {
                const openRaw = await env.QUEUE.get(`fixflow:open:${customerUserId}`);
                const open = JSON.parse(openRaw || "null");
                if (open && open.leadId === leadId) {
                  open.status = newStatus;
                  await Promise.all([
                    env.QUEUE.put(`fixflow:open:${customerUserId}`, JSON.stringify(open), {
                      expirationTtl: QUEUE_TTL_SECONDS,
                    }),
                    // 最近案件同步：之後結案/補照片都找得到這筆
                    env.QUEUE.put(`fixflow:last:${customerUserId}`, JSON.stringify(open), {
                      expirationTtl: QUEUE_TTL_SECONDS,
                    }),
                  ]);
                } else {
                  await env.QUEUE.put(`fixflow:last:${customerUserId}`, JSON.stringify({
                    ...caseInfo, status: newStatus,
                  }), { expirationTtl: QUEUE_TTL_SECONDS });
                }
              }
            }
          } catch { /* 狀態更新失敗仍進佇列讓 agent 補 */ }
          const key = `${event.timestamp || Date.now()}-pb-fixflow-${newStatus === "已完成" ? "done" : "contacted"}-${leadId || "noid"}`;
          await env.QUEUE.put(key, JSON.stringify({
            type: "fixflow_status",
            text: `【FixFlow ${newStatus} ${leadId}】老闆已點「${newStatus}」，請更新 Sheet 案件狀態為${newStatus}。`,
            userId: pbSource.userId || null,
            sourceType: pbSource.type || null,
            replyToken: event.replyToken || null,
            timestamp: event.timestamp || null,
            messageId: null,
            fixflow: { leadId, status: newStatus, customerUserId },
          }), { expirationTtl: QUEUE_TTL_SECONDS });
          accepted++;
          await sendReply(fetchImpl, env, event.replyToken, `${newStatus === "已完成" ? "✔" : "✅"} 已標記案件 ${leadId}「${newStatus}」，案件表會同步更新，不會再提醒。`);
          scheduleBackground((async () => {
            const raw = await env.QUEUE.get(key).catch(() => null);
            if (raw) { try { await syncFixflowRecord(env, fetchImpl, key, JSON.parse(raw), Date.now(), { ack: false }); } catch { /* cron 再同步 */ } }
          })());
          continue;
        }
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
      // FixFlow 傳照片：1:1 圖片在任何狀態都要秒回確認，不准無聲消失
      // （2026-12-28 FF-004 已聯絡後直接傳照片沒回覆教訓：舊版只認
      // fixflow:open，案件結案後 open 被刪，照片就被 continue 丟掉）。
      // 有未結或最近案件（已聯絡/已關閉）→ 附到該案件；完全沒案件 →
      // 先留著照片並引導描述狀況，開新案時自動附上。群組圖片不進這裡
      // （source 非 user），維持非 @ 丟棄規則。
      if (event && event.type === "message" && event.message && event.message.type === "image"
          && event.source && event.source.type === "user" && event.source.userId) {
        const imgUserId = event.source.userId;
        const openKey = `fixflow:open:${imgUserId}`;
        const lastKey = `fixflow:last:${imgUserId}`;
        const pendingPhotosKey = `fixflow:pending-photos:${imgUserId}`;
        const dedupId = event.webhookEventId || event.message.id;
        const seenKey = dedupId ? `fixflow:seen:${dedupId}` : null;
        const [openRaw, lastRaw, pendingRaw, seenRaw, ownerId, sheetUrl] = await Promise.all([
          env.QUEUE.get(openKey).catch(() => null),
          env.QUEUE.get(lastKey).catch(() => null),
          env.QUEUE.get(pendingPhotosKey).catch(() => null),
          seenKey ? env.QUEUE.get(seenKey).catch(() => null) : Promise.resolve(null),
          env.QUEUE.get(FIXFLOW_OWNER_KEY).catch(() => null),
          env.QUEUE.get(FIXFLOW_SHEET_URL_KEY).catch(() => null),
        ]);
        const parse = (raw) => { try { return JSON.parse(raw || "null"); } catch { return null; } };
        const open = parse(openRaw);
        const last = parse(lastRaw);
        const target = (open && open.leadId) ? open : (last && last.leadId ? last : null);
        accepted++;
        if (seenRaw === "1") {
          // 重送去重：不重複附案/進佇列，但仍秒回確認，不讓客戶以為沒收到
          const replyResult = await sendReplyDetailed(fetchImpl, env, event.replyToken,
            `📷 這張照片已經收到了${target ? `，有附在案件 ${target.leadId} 裡` : ""}，不用重傳。`,
            fixflowQuickReply([]));
          await appendDiag(env, {
            ts: new Date().toISOString(), leadId: target ? target.leadId : null,
            isNew: false, photo: true, dedup: true,
            reply: { ok: replyResult.ok, status: replyResult.status, error: replyResult.error, attempts: replyResult.attempts },
          });
          continue;
        }
        const photo = { messageId: event.message.id || null, timestamp: event.timestamp || Date.now() };
        if (!target) {
          // 完全沒案件：照片先留著，引導描述狀況或點按鈕開案，開案自動附上
          const pending = Array.isArray(parse(pendingRaw)) ? parse(pendingRaw) : [];
          const pendingPhotos = [...pending, photo].slice(-10);
          await env.QUEUE.put(pendingPhotosKey, JSON.stringify(pendingPhotos), {
            expirationTtl: QUEUE_TTL_SECONDS,
          }).catch(() => {});
          const replyResult = await sendReplyDetailed(fetchImpl, env, event.replyToken,
            `📷 照片收到了，先幫你留著（共 ${pendingPhotos.length} 張）。`
            + "還沒有案件紀錄，麻煩直接描述門的狀況（例如「自動門門不開」），"
            + "或點下面按鈕開始登記，我會把照片附到新案件。",
            fixflowQuickReply([]));
          let fallbackResult = { ok: false, status: 0, error: "not-needed", attempts: 0 };
          if (!replyResult.ok) {
            fallbackResult = await sendPushDetailed(fetchImpl, env, imgUserId,
              "📷 照片收到了，先幫你留著。麻煩直接描述門的狀況（例如「自動門門不開」），我會把照片附到新案件。",
              fixflowQuickReply([]));
          }
          await Promise.all([
            seenKey ? env.QUEUE.put(seenKey, "1", { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {}) : Promise.resolve(),
            appendDiag(env, {
              ts: new Date().toISOString(), leadId: null, isNew: false, photo: true, noCase: true,
              reply: { ok: replyResult.ok, status: replyResult.status, error: replyResult.error, attempts: replyResult.attempts },
              fallbackPush: { ok: fallbackResult.ok, status: fallbackResult.status, error: fallbackResult.error, attempts: fallbackResult.attempts },
            }),
          ]);
          continue;
        }
        const photos = [...(target.photos || []), photo];
        const missing = fixflowMissing(target.info || {}, target.category || "");
        const record = {
          type: "fixflow_photo",
          text: `【FixFlow 照片 ${target.leadId}】客戶已傳照片（第 ${photos.length} 張，messageId=${photo.messageId || "未知"}），請在 Sheet 案件備註客戶已傳照片共 ${photos.length} 張。`,
          userId: imgUserId,
          sourceType: "user",
          replyToken: event.replyToken || null,
          timestamp: event.timestamp || null,
          messageId: photo.messageId,
          fixflow: {
            leadId: target.leadId, isNew: false, category: target.category || "自動門維修",
            urgency: target.urgency || "medium", emergency: Boolean(target.emergency),
            ...(target.info || {}), missing, photos, photoCount: photos.length,
            status: target.status || "待處理",
            createdAt: target.createdAt || null,
          },
        };
        // 佇列先寫再投遞：照片紀錄不因 LINE API 卡住消失，背景 Sheet 同步張數
        await env.QUEUE.put(queueKey(event), JSON.stringify(record), { expirationTtl: QUEUE_TTL_SECONDS });
        await markPending(env);
        // 老闆通知額度原則：案件還在進行中補照片只走背景同步（老闆已收過
        // 新案/齊全通知）；已聯絡/已關閉後補照片代表客戶有新資訊，推一則
        // 提醒，每案只推第一次，之後照片只同步 Sheet，避免連傳洗版扣額度。
        const settled = target.status === "已聯絡" || target.status === "已完成" || target.status === "已關閉" || !open;
        const shouldNotifyOwner = settled && !target.photoOwnerNotified && Boolean(ownerId);
        const replyText = `📷 照片收到了，已附到案件 ${target.leadId}（第 ${photos.length} 張），師傅會先看照片判斷。`
          + (missing.length ? `還缺：${missing.join("、")}，直接回我就行。` : "資料齊了，店家確認後會跟你聯絡。");
        const ownerPhotoText = `📷【FixFlow 補照片】案件 ${target.leadId} 客戶補傳照片（共 ${photos.length} 張，狀態：${target.status || "最近案件"}），照片在 LINE 對話裡，案件表會同步張數。`;
        const ownerPhotoCard = fixflowOwnerCard({
          leadId: target.leadId, isNew: false, category: target.category || "自動門維修",
          urgency: target.urgency || "medium", emergency: Boolean(target.emergency),
          info: target.info || {}, missing, text: ownerPhotoText,
          photoCount: photos.length, sheetUrl: sheetUrl || "",
          titleOverride: "📷 客戶補照片", altTextOverride: ownerPhotoText,
        });
        const [replyResult, ownerResult] = await Promise.all([
          sendReplyDetailed(fetchImpl, env, event.replyToken, replyText, fixflowQuickReply(missing, target.leadId)),
          shouldNotifyOwner
            ? sendPushMessagesDetailed(fetchImpl, env, ownerId, [ownerPhotoCard], ownerPhotoText)
            : Promise.resolve({ ok: false, status: 0, error: "not-notified", attempts: 0 }),
        ]);
        let fallbackResult = { ok: false, status: 0, error: "not-needed", attempts: 0 };
        if (!replyResult.ok) {
          fallbackResult = await sendPushDetailed(fetchImpl, env, imgUserId, replyText, fixflowQuickReply(missing, target.leadId));
        }
        const updated = {
          ...target, photos,
          photoOwnerNotified: Boolean(target.photoOwnerNotified) || ownerResult.ok,
        };
        await Promise.all([
          open && open.leadId === target.leadId
            ? env.QUEUE.put(openKey, JSON.stringify(updated), { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {})
            : Promise.resolve(),
          env.QUEUE.put(lastKey, JSON.stringify(updated), { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {}),
          // 案件索引合併更新：保留提醒計數/completeAt，只更新照片張數與狀態
          (async () => {
            let existing = null;
            try { existing = JSON.parse((await env.QUEUE.get(`fixflow:case:${target.leadId}`)) || "null"); } catch { existing = null; }
            await env.QUEUE.put(`fixflow:case:${target.leadId}`, JSON.stringify({
              ...(existing || {}),
              leadId: target.leadId, customerUserId: imgUserId,
              status: target.status || (existing && existing.status) || "待處理",
              createdAt: target.createdAt || (existing && existing.createdAt) || null,
              info: target.info || (existing && existing.info) || {},
              category: target.category || (existing && existing.category) || "自動門維修",
              urgency: target.urgency || (existing && existing.urgency) || "medium",
              emergency: Boolean(target.emergency || (existing && existing.emergency)),
              missing, photoCount: photos.length,
            }), { expirationTtl: FIXFLOW_CASE_TTL_SECONDS });
          })().catch(() => {}),
          seenKey ? env.QUEUE.put(seenKey, "1", { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {}) : Promise.resolve(),
          appendDiag(env, {
            ts: new Date().toISOString(), leadId: target.leadId, isNew: false, photo: true,
            reply: { ok: replyResult.ok, status: replyResult.status, error: replyResult.error, attempts: replyResult.attempts },
            ownerPush: { ok: ownerResult.ok, status: ownerResult.status, error: ownerResult.error, attempts: ownerResult.attempts },
            fallbackPush: { ok: fallbackResult.ok, status: fallbackResult.status, error: fallbackResult.error, attempts: fallbackResult.attempts },
          }),
        ]);
        scheduleBackground(syncFixflowRecord(env, fetchImpl, queueKey(event), record, Date.now(), { ack: false }).catch(() => {}));
        continue;
      }
      if (!shouldAccept(event)) continue; // 沒 @ 的群組訊息：丟棄、不儲存
      // 簡易排除打字也通：回基礎判斷卡，不併未結案件、不建案
      if (event.message && isTroubleshootText(event.message.text)) {
        const shopPhone = (await env.QUEUE.get(FIXFLOW_SHOP_PHONE_KEY).catch(() => null))
          || FIXFLOW_DEFAULT_SHOP_PHONE;
        await sendTroubleshootReply(fetchImpl, env, event.replyToken, url.origin, shopPhone);
        accepted++;
        continue;
      }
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
        const pendingPhotosKey = `fixflow:pending-photos:${src.userId}`;
        const lastKey = `fixflow:last:${src.userId}`;
        const [openRaw, lastRaw, seenRaw, seqRaw, shopPhoneRaw, pendingPhotosRaw, ownerIdRaw, sheetUrlRaw] = await Promise.all([
          env.QUEUE.get(openKey).catch(() => null),
          env.QUEUE.get(lastKey).catch(() => null),
          seenKey ? env.QUEUE.get(seenKey).catch(() => null) : Promise.resolve(null),
          env.QUEUE.get(seqKey).catch(() => null),
          env.QUEUE.get(FIXFLOW_SHOP_PHONE_KEY).catch(() => null),
          env.QUEUE.get(pendingPhotosKey).catch(() => null),
          env.QUEUE.get(FIXFLOW_OWNER_KEY).catch(() => null),
          env.QUEUE.get(FIXFLOW_SHEET_URL_KEY).catch(() => null),
        ]);
        const shopPhone = shopPhoneRaw || FIXFLOW_DEFAULT_SHOP_PHONE;
        const parseCase = (raw) => { try { return JSON.parse(raw || "null"); } catch { return null; } };
        let open = parseCase(openRaw);
        const last = parseCase(lastRaw);
        // 路由原則（2026-12-28 使用者定）：有未結案件時所有 1:1 優先併案，
        // 只有明確管家指令才回管家；open 遺失時，強補充訊息（電話/區域/
        // 公司/時間）從佇列最近案件或最近案件找回併案，不掉回管家
        // （FF-006 補資料只回「收到，我先記下來」教訓）。
        const strongSupplement = isSupplementText(text0, info)
          && Boolean(info.phone || info.area || info.company || info.preferredTime);
        if (!open && !wantsNew && strongSupplement && !isButlerCommand(text0)) {
          open = await findRecentFixflowCase(env, src.userId)
            || (last && last.leadId ? last : null);
        }
        const routeFixflow = !isButlerCommand(text0)
          && (isFixflowText(text0) || (open && !wantsNew));
        if (routeFixflow) {
          if (seenRaw === "1") continue; // 已完整處理過的重送才跳過
          const isNew = !open || wantsNew;
          let leadId, mergedInfo, allMessages, createdAt;
          // 開案前先傳的照片（無案件時留著的）自動附到新案件
          let pendingPhotos = [];
          try { pendingPhotos = JSON.parse(pendingPhotosRaw || "[]"); } catch { pendingPhotos = []; }
          if (!Array.isArray(pendingPhotos)) pendingPhotos = [];
          const photos = isNew ? pendingPhotos : (open.photos || []);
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
          const missing = fixflowMissing(mergedInfo, cls.category);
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
              emergency: cls.emergency, safety: cls.safety, area: mergedInfo.area, phone: mergedInfo.phone,
              preferredTime: mergedInfo.preferredTime, doorType: mergedInfo.doorType,
              symptom: mergedInfo.symptom, company: mergedInfo.company,
              missing, allMessages, createdAt, photos, photoCount: photos.length,
              status: isNew ? "待處理" : (open.status || "待處理"),
              ownerNotified: false, replyDelivered: false, delivery: "pending",
            },
          };
          await env.QUEUE.put(queueKey(event), JSON.stringify(record), {
            expirationTtl: QUEUE_TTL_SECONDS,
          });
          accepted++;
          // 投遞優先（FF-009 教訓）：佇列落地後立刻開始投遞並註冊 waitUntil，
          // 狀態寫入（open/last/索引/seen/pending）移背景與投遞並行，
          // 同步段只剩平行讀＋seq＋佇列寫，webhook 盡快回 200 不被 LINE 斷線取消
          const deliverPromise = deliverFixflow(fetchImpl, env, {
            recordKey: queueKey(event), record, replyToken: event.replyToken, shopPhone,
            ownerId: ownerIdRaw, sheetUrl: sheetUrlRaw,
          });
          const statePromise = (async () => {
          await markPending(env);
          // 資料齊全時間：逾時提醒起算點（齊全後 30 分鐘未聯絡才提醒）；
          // 已齊全過就不重置，避免補一句話把提醒往後延
          const completeAt = missing.length === 0
            ? ((open && open.completeAt) || event.timestamp || Date.now())
            : ((open && open.completeAt) || null);
          const openState = {
            leadId, createdAt, info: mergedInfo, messages: allMessages, photos,
            category: cls.category, urgency: cls.urgency, emergency: cls.emergency,
            status: record.fixflow.status, completeAt,
            photoOwnerNotified: isNew ? false : Boolean(open.photoOwnerNotified),
          };
          await Promise.all([
            env.QUEUE.put(openKey, JSON.stringify(openState), { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {}),
            env.QUEUE.put(`fixflow:last:${src.userId}`, JSON.stringify(openState), { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {}),
            isNew && pendingPhotos.length
              ? env.QUEUE.delete(pendingPhotosKey).catch(() => {})
              : Promise.resolve(),
            // 案件索引完整寫入（逾時提醒/每日彙總掃這份，TTL 30 天）；
            // 合併保留提醒計數與已聯絡/已完成狀態，不被補充訊息洗掉
            (async () => {
              let existing = null;
              try { existing = JSON.parse((await env.QUEUE.get(`fixflow:case:${leadId}`)) || "null"); } catch { existing = null; }
              const keepStatus = existing && (existing.status === "已聯絡" || existing.status === "已完成")
                ? existing.status : record.fixflow.status;
              await env.QUEUE.put(`fixflow:case:${leadId}`, JSON.stringify({
                ...(existing || {}),
                leadId, customerUserId: src.userId, status: keepStatus, createdAt,
                info: mergedInfo, category: cls.category, urgency: cls.urgency,
                emergency: cls.emergency, missing, photoCount: photos.length,
                completeAt: completeAt || (existing && existing.completeAt) || null,
              }), { expirationTtl: FIXFLOW_CASE_TTL_SECONDS });
            })().catch(() => {}),
            seenKey ? env.QUEUE.put(seenKey, "1", { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {}) : Promise.resolve(),
          ]);
          })();
          scheduleBackground(Promise.all([deliverPromise, statePromise]).then(async () => {
            // 後台獨立化：投遞後立刻同步案件紀錄＋ack，不等 cron、不靠 Muse hook
            const raw = await env.QUEUE.get(queueKey(event)).catch(() => null);
            if (raw) {
              try { await syncFixflowRecord(env, fetchImpl, queueKey(event), JSON.parse(raw), Date.now(), { ack: false }); } catch { /* cron 會再同步 */ }
            }
          }));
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
    if (!(ctx && typeof ctx.waitUntil === "function")) {
      await Promise.all(background);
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
  fetch(request, env, ctx) {
    return handleRequest(request, env, fetch, ctx);
  },
  // cron 每 5 分鐘：FixFlow 逾時提醒＋每日 9 點未處理彙總（純腳本，不喚醒 AI）
  scheduled(event, env, ctx) {
    ctx.waitUntil(handleScheduled(env, fetch, Date.now()).catch(() => {}));
  },
};
