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
    return jsonResponse({ ok: true, fixflow: "demo-autodoor-menu2-2026-12-28" });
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
          await sendReplyMessages(fetchImpl, env, event.replyToken,
            [fixflowTroubleshootCard(shopPhone)]);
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
        await sendReplyMessages(fetchImpl, env, event.replyToken,
          [fixflowTroubleshootCard(shopPhone)]);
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
