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
// ---------- SHOP_CONFIG 行業設定檔（2026-12-28 抽出） ----------
// 換行業只改這份設定（或部署後用 POST /fixflow/shop-config /
// 環境變數 FIXFLOW_SHOP_CONFIG_JSON 覆蓋），不改接單邏輯。
// 店家資訊預設留空：未設定電話/官網時按鈕隱藏或改訊息提示，
// 絕不顯示示範店家值（交付把關，status 會列 warnings）。
export const DEFAULT_SHOP_CONFIG = {
  industry: "自動門",
  productName: "自動門",
  casePrefix: "FF",
  shop: { name: "", phone: "", websiteProductUrl: "", serviceArea: "", businessHours: "" },
  keywords: [
    "自動門", "感應門", "電動門", "玻璃門", "門弓器", "地鉸鏈",
    "LTN", "HOTRON", "感應器", "機組", "詢價", "估價", "保養", "新機安裝",
    "遙控器沒反應", "感應不到", "門卡住", "門不開", "門不關", "門異音", "門馬達",
    "刷卡門禁", "門禁", "門感應", "門片", "裝門", "換門", "維修", "修理",
    "遙控器壞了", "馬達壞了", "門很慢",
    "鐵捲門", "捲門", "車庫門",
  ],
  triggerPrefixes: ["維修"],
  emergency: {
    keywords: {
      "夾到人": "先切掉門的電源、不要硬拉門片；有人受傷先打 119，並讓傷者離開門的作動範圍。",
      "門掉下來": "先切掉門的電源、不要靠近或扶門片，清空門下方和周圍；有人受傷打 119。",
      "門失控": "先切掉門的電源、不要站在門的作動範圍內，也不要硬拉門片。",
      "冒煙": "先切掉門的電源、不要碰冒煙的馬達或控制箱，離開現場到安全的地方；有火勢直接打 119。",
      "漏電": "先切掉門的電源、不要碰門體和控制箱，離開現場到安全的地方。",
    },
    genericText: "緊急狀況",
    genericSafety: "先切掉門的電源、不要站在門的作動範圍內；有人受傷先打 119。",
    category: "緊急",
  },
  // 分類規則依序比對 patterns（任一命中）；askNeed=追問需求不問故障，
  // askFault=要有具體故障說明才齊全。
  categories: [
    { name: "新機安裝", patterns: ["新機安裝", "新裝", "安裝", "估價", "報價", "換新", "新門", "裝門", "換門"], askNeed: true },
    { name: "產品詢價", patterns: ["詢價", "LTN", "HOTRON", "感應器", "機組"], askNeed: true },
    { name: "保養維護", patterns: ["保養", "維護", "定期檢查", "上油"], askFault: true },
  ],
  defaultCategory: "自動門維修",
  maintenanceCategory: "保養維護",
  urgentPatterns: ["門不開", "門不關", "門卡住", "感應不到", "遙控器沒反應"],
  productTypes: ["自動門", "感應門", "電動門", "玻璃門", "鐵捲門", "車庫門", "捲門"],
  symptoms: ["夾到人", "門掉下來", "門失控", "冒煙", "漏電", "感應不到", "感應很慢", "反應很慢",
    "遙控器沒反應", "遙控沒反應", "門不開", "門不關", "開不起來", "關不起來", "無法開啟",
    "無法關閉", "門卡住", "卡住", "門異音", "異音", "一直開著", "一直關不起來", "不會動", "沒反應", "不開", "不關",
    "遙控器壞了", "馬達壞了", "門很慢", "遙控器壞", "馬達壞"],
  // 追問欄位（順序即追問順序）；label=缺項全名，short=口語短版
  followupFields: [
    { key: "need", label: "需求（新裝/換機/想問的產品型號）", short: "想裝什麼樣的門" },
    { key: "symptom", label: "故障問題簡易說明（門卡住/感應不到/異音/遙控沒反應）",
      short: "故障問題簡易說明（例如門卡住、感應不到、異音、遙控沒反應）" },
    { key: "contact", label: "公司/門市或聯絡人姓名", short: "公司/門市名稱，或你的姓名" },
    { key: "address", label: "地址（縣市區＋路名門牌）", short: "地址（縣市區＋路名門牌）" },
    { key: "phone", label: "聯絡電話", short: "聯絡電話" },
    { key: "preferredTime", label: "方便聯絡的時間", short: "方便聯絡的時間" },
  ],
  quickReplies: {
    symptom: [["🚪 門不開", "門不開"], ["🚪 門不關", "門不關"], ["👀 感應不到", "感應不到"],
      ["🧱 門卡住", "門卡住"], ["🔊 門異音", "門異音"], ["🎮 遙控沒反應", "遙控沒反應"]],
    entry: [["🚪 門不開", "自動門門不開"], ["👀 感應不到", "自動門感應不到人"],
      ["📐 新機安裝", "想新機安裝自動門，請估價"], ["🧰 保養", "自動門保養"],
      ["🚨 緊急狀況", "自動門緊急狀況"]],
    emergencyText: "自動門緊急狀況",
  },
  menu: {
    name: "FixFlow 自動門選單", chatBarText: "自動門服務",
    cells: [
      { label: "維修", action: "message", text: "新案件，自動門門不開想預約維修" },
      { label: "新機安裝", action: "message", text: "想新機安裝自動門，請估價" },
      { label: "公司介紹", action: "website" },
      { label: "簡易排除", action: "troubleshoot" },
      { label: "緊急", action: "message", text: "自動門緊急狀況" },
      { label: "聯絡", action: "phone" },
    ],
  },
  troubleshoot: {
    title: "🔧 簡易排除", subtitle: "基礎判斷，先檢查看看",
    intro: "先自己檢查看看，多數小狀況這樣就好。不用拆機組、不用碰電線。",
    sections: [
      ["👀 感應不到人", "用乾布擦感應器鏡面；看感應器前方有沒有海報、盆栽擋住；站到門前正中間再試一次。"],
      ["🧱 門卡住／有異音", "看軌道和門下方有沒有石頭、垃圾卡住，清掉再試；不要硬推門片，推不動就停。"],
      ["🚪 門一直不關", "看感應範圍裡有沒有人站著、推車或箱子擋著；移開等幾秒，門應該自己關。"],
      ["🎮 遙控器沒反應", "先換遙控器電池；靠近一點再按；還是不行可能是接收或機組問題，登記維修。"],
      ["🔌 停電時", "先確認是整棟停電還是只有門沒電；多數自動門可輕推門片手動開，推不動不要硬拉，打給店家。"],
    ],
    safety: "🚨 夾到人、冒煙、漏電、門失控：先切掉門的電源、不要站在門的作動範圍內，有人受傷先打 119，再登記緊急。",
    registerLabel: "還是不行，登記維修",
    registerText: "簡易排除後還是不行，想登記自動門維修",
    triggerPattern: "^(自動門)?簡易排除(教學)?$",
    imageIndustry: "自動門", // 步驟圖為自動門版；換行業重產圖或關閉附圖
  },
  welcomeText: "你好，這裡是自動門服務。門有狀況直接傳訊息或點下方選單，我先幫你登記，店家確認後會跟你聯絡。急的話點「緊急」，先切電源、有人受傷打 119。",
  exampleText: "自動門門不開",
  reminders: { afterMinutes: 30, emergencyMinutes: 10, max: 2, secondGapMinutes: 120, dailySummaryHourTaipei: 9, dailySummaryHour: 9 },
  // 助理回覆六項（2026-12-28 使用者拍板全加）：每項可開關/調參數。
  // 額度：完工推播 1 則/件、保養提醒 1 則/件、不滿意通知老闆 1 則、
  // 找真人通知老闆 1 則、資訊修改通知老闆 1 則；確認/評分 reply 不扣額度。
  features: {
    humanHandoff: { enabled: true,
      keywords: ["找真人", "真人客服", "真人接手", "跟老闆講", "找老闆", "客服人員", "人工客服", "轉人工", "不要機器人"] },
    completionReport: { enabled: true, text: "" },
    satisfaction: { enabled: true },
    maintenanceReminder: { enabled: true, days: 180, text: "" },
    infoConfirm: { enabled: true },
    // 非營業時間成立回覆講明何時聯絡（預設週一至週六 09:00–18:00，
    // 週日休息；下班後/週日→「明天早上9:00後聯絡」，可設定）
    contactHours: { enabled: true, openHour: 9, closeHour: 18, closedWeekdays: [0] },
  },
};
export let SHOP_CONFIG = structuredClone(DEFAULT_SHOP_CONFIG);
function mergeShopConfig(base, override) {
  if (!override || typeof override !== "object" || Array.isArray(override)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (v && typeof v === "object" && !Array.isArray(v) && base[k] && typeof base[k] === "object" && !Array.isArray(base[k])) {
      out[k] = mergeShopConfig(base[k], v);
    } else if (v !== undefined) out[k] = v;
  }
  return out;
}
// 深層剔除秘密欄位（事故：shop-config 巢狀 apiKey/secret/token 曾原樣存 KV/回傳）
export function stripShopSecrets(value) {
  if (Array.isArray(value)) return value.map(stripShopSecrets);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (/secret|token|password|api[_-]?key/i.test(k)) continue;
    out[k] = stripShopSecrets(v);
  }
  return out;
}
// 套用覆蓋設定（env JSON 或 KV）；回傳目前設定。秘密欄位不接受。
// configureShop(null) 明確重置預設（事故：傳 null 曾保留上一家店設定）。
export function configureShop(override) {
  let o = override;
  if (typeof o === "string") { try { o = JSON.parse(o); } catch { o = null; } }
  if (!o || typeof o !== "object" || Array.isArray(o)) {
    SHOP_CONFIG = structuredClone(DEFAULT_SHOP_CONFIG);
    return SHOP_CONFIG;
  }
  const clean = stripShopSecrets(o);
  if (clean.reminders && clean.reminders.dailySummaryHour !== undefined
      && clean.reminders.dailySummaryHourTaipei === undefined) {
    clean.reminders.dailySummaryHourTaipei = clean.reminders.dailySummaryHour;
  }
  SHOP_CONFIG = mergeShopConfig(structuredClone(DEFAULT_SHOP_CONFIG), clean);
  return SHOP_CONFIG;
}
export function resetShopConfig() { SHOP_CONFIG = structuredClone(DEFAULT_SHOP_CONFIG); return SHOP_CONFIG; }
export const FIXFLOW_SHOP_CONFIG_KEY = "fixflow:shopConfig";
let shopConfigLoadedAt = 0;
export async function loadShopConfig(env, force = false) {
  const now = Date.now();
  if (!force && now - shopConfigLoadedAt < 60000) return SHOP_CONFIG;
  shopConfigLoadedAt = now;
  let kv = null;
  try { const raw = await env.QUEUE.get(FIXFLOW_SHOP_CONFIG_KEY); if (raw) kv = JSON.parse(raw); } catch {}
  configureShop(kv || (env && env.FIXFLOW_SHOP_CONFIG_JSON) || null);
  // KV 店家電話/官網（既有設定方式）優先於設定檔 shop 欄位
  try {
    const [phone, website] = await Promise.all([
      env.QUEUE.get("fixflow:shopPhone").catch(() => null),
      env.QUEUE.get("fixflow:websiteUrl").catch(() => null),
    ]);
    if (phone) SHOP_CONFIG.shop.phone = phone;
    if (website) SHOP_CONFIG.shop.websiteProductUrl = website;
  } catch {}
  return SHOP_CONFIG;
}
export function shopConfigWarnings(cfg = SHOP_CONFIG) {
  const w = [];
  if (!cfg.shop || !cfg.shop.phone) w.push("shopPhone 未設定：打給店家/聯絡按鈕隱藏或改訊息提示");
  if (!cfg.shop || !cfg.shop.websiteProductUrl) w.push("websiteProductUrl 未設定：公司介紹改訊息提示，不連示範官網");
  if (!cfg.shop || !cfg.shop.name) w.push("shop.name 未設定");
  return w;
}
export const FIXFLOW_KEYWORDS = DEFAULT_SHOP_CONFIG.keywords;
export const FIXFLOW_EMERGENCY = DEFAULT_SHOP_CONFIG.emergency.keywords;

export function isFixflowText(text) {
  if (typeof text !== "string") return false;
  const t = text.trim();
  if ((SHOP_CONFIG.triggerPrefixes || []).some((p) => p && t.startsWith(p))) return true;
  return (SHOP_CONFIG.keywords || []).some((k) => t.includes(k)) ||
    Object.keys(SHOP_CONFIG.emergency.keywords || {}).some((k) => t.includes(k));
}

export function classifyFixflow(text) {
  const t = String(text || "");
  const em = SHOP_CONFIG.emergency || {};
  const emergencyKey = Object.keys(em.keywords || {}).find((k) => t.includes(k));
  if (emergencyKey) {
    return { category: em.category || "緊急", urgency: "high", emergency: true, safety: em.keywords[emergencyKey] };
  }
  if (em.genericText && t.includes(em.genericText)) {
    return { category: em.category || "緊急", urgency: "high", emergency: true, safety: em.genericSafety || "" };
  }
  let category = SHOP_CONFIG.defaultCategory;
  for (const rule of SHOP_CONFIG.categories || []) {
    if ((rule.patterns || []).some((p) => t.includes(p))) { category = rule.name; break; }
  }
  const urgency = (SHOP_CONFIG.urgentPatterns || []).some((p) => t.includes(p)) ? "high" : "medium";
  return { category, urgency, emergency: false, safety: "" };
}
function configPattern(list) {
  const items = (list || []).filter(Boolean).sort((a, b) => b.length - a.length)
    .map((x) => String(x).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return items.length ? new RegExp(items.join("|")) : null;
}

export function extractFixflowInfo(text) {
  // 正規化全形數字/連字號，合併訊息（姓名 電話 地址）也要抓得到
  const t = String(text || "")
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[－–—]/g, "-");
  const intlPhone = t.match(/\+?886[-\s]?9\d{2}[-\s]?\d{3}[-\s]?\d{3}/);
  const phoneMatch = intlPhone || t.match(/09\d{2}[-\s]?\d{3}[-\s]?\d{3}/) || t.match(/0\d{1,2}-\d{6,8}/);
  const areaMatch =
    t.match(/([\u4e00-\u9fff]{2,3}[市縣]\s*[\u4e00-\u9fff]{1,3}[區鄉鎮市])/) ||
    t.match(/([\u4e00-\u9fff]{1,3}[區鄉鎮])/);
  // 完整地址保留（市區＋路街段巷弄號），師傅導航不用再問一次
  const addressMatch = t.match(/([\u4e00-\u9fff]{2,3}[市縣][\u4e00-\u9fff]{1,3}[區鄉鎮市][^\s，。,、]{0,24}?(?:路|街|大道)(?:[一二三四五六七八九十\d]+段)?(?:\d+巷)?(?:\d+弄)?\d+號(?:之\d+)?(?:\d+樓)?)/)
    // 分開補路名門牌（先給台中市北屯區、再給太原路三段100號）也要抓，
    // 之後與 area 合併成完整地址；只給路名沒門牌不算完整。
    || t.match(/([\u4e00-\u9fff]{1,3}[區鄉鎮市][^\s，。,、]{0,16}?(?:路|街|大道)(?:[一二三四五六七八九十\d]+段)?(?:\d+巷)?(?:\d+弄)?\d+號(?:之\d+)?(?:\d+樓)?)/)
    || t.match(/([\u4e00-\u9fff]{1,8}?(?:路|街|大道)(?:[一二三四五六七八九十\d]+段)?\s*(?:\d+巷)?\s*(?:\d+弄)?\s*\d+\s*號(?:之\d+)?(?:\d+樓)?)/);
  // 「今天」單獨出現不算方便時間（事故：今天傳的訊息被誤判已給時間），
  // 要有今天下午/明天早上/週五晚上/今天3點等明確時段。
  const timeMatch = t.match(
    /((?:今天|明天|後天|下週[一二三四五六日天]|週[一二三四五六日天])\s*(?:(?:早上|上午|中午|下午|晚上|傍晚)\s*(?:\d{1,2}\s*點(?:半|\d{1,2}分)?)?|\d{1,2}\s*點(?:半|\d{1,2}分)?)|(?:早上|上午|中午|下午|晚上|傍晚)\s*(?:\d{1,2}\s*點(?:半|\d{1,2}分)?)?|\d{1,2}\s*點(?:半|\d{1,2}分)?)/,
  );
  const preferredTime = timeMatch ? timeMatch[1].replace(/\s+/g, "") : "";
  const doorRe = configPattern(SHOP_CONFIG.productTypes); const doorTypeMatch = doorRe ? t.match(doorRe) : null;
  const symRe = configPattern(SHOP_CONFIG.symptoms); const symptomMatch = symRe ? t.match(symRe) : null;
  // B2B 情境：公司/門市名稱（「公司：○○」「○○門市/藥局/醫院」等）
  const companyMatch =
    t.match(/([\u4e00-\u9fffA-Za-z0-9]{2,12}(?:股份有限公司|有限公司|公司|門市|藥局|醫院|銀行|飯店|便利商店|超商|診所|大樓|商場))/) ||
    t.match(/(?:公司|門市|店名|單位)(?:名稱)?[：:]+([^\s，。,、]{2,20})/);
  // 聯絡人姓名（住宅客戶沒有公司名）：「我是○○」「姓名：○○」，
  // 或合併訊息開頭 2-4 字中文名接電話/地址（例：張柏芝 0912-123-456 台中市…）
  const nameStop = /^(自動|感應|電動|玻璃|鐵捲|車庫|維修|修理|保養|緊急|簡易|新機|想|門|今天|明天|後天|方便|謝謝|感謝|地址|電話|地點|公司|門市|另外|併入|取消|不用|真人|客服|嗯|喔|哦|啊|欸|哈|好)/;
  let contactName = "";
  const explicitName = t.match(/(?:名字改成|名字改|姓名改成|姓名改|聯絡人改成|聯絡人改|改名為|改名|我是|我叫|姓名|聯絡人|聯絡姓名)[：:\s]*([\u4e00-\u9fff]{2,4})/);
  if (explicitName && !nameStop.test(explicitName[1])) contactName = explicitName[1];
  if (!contactName && !companyMatch) {
    const leadName = t.trim().match(/^([\u4e00-\u9fff]{2,4})(?=[\s，。,、]+(?:09\d|0\d{1,2}-|[\u4e00-\u9fff]{2,3}[市縣]))/);
    if (leadName && !nameStop.test(leadName[1]) && !/(市|縣|區|路|街|門|店)$/.test(leadName[1])) {
      contactName = leadName[1];
    }
  }
  if (!contactName && !companyMatch) {
    // 狀況後接姓名再接電話（例：門卡住 張柏芝 0912-123-456 …）
    const beforePhone = t.match(/(?:^|[\s，。,、])([\u4e00-\u9fff]{2,4})[\s，。,、]+(?:09\d|0\d{1,2}-)/);
    if (beforePhone && !nameStop.test(beforePhone[1]) && !/(市|縣|區|路|街|門|店|卡住|異音)$/.test(beforePhone[1])) {
      contactName = beforePhone[1];
    }
  }
  if (!contactName && !companyMatch) {
    // 只傳姓名（事故：補充只傳「張柏芝」抓不到）：整則 2-4 字中文且非關鍵字
    const only = t.trim();
    if (/^[\u4e00-\u9fff]{2,4}$/.test(only) && !nameStop.test(only)
        && !/(市|縣|區|路|街|門|店|卡住|異音|壞了|很慢)$/.test(only)
        && !(SHOP_CONFIG.keywords || []).includes(only)
        && !/^(.)\1+$/.test(only)) contactName = only;
  }
  return {
    phone: phoneMatch
      ? (intlPhone ? "0" + phoneMatch[0].replace(/[^\d]/g, "").replace(/^886/, "")
                     : phoneMatch[0].replace(/[-\s]/g, ""))
      : "",
    area: areaMatch ? areaMatch[1].replace(/\s+/g, "") : "",
    address: addressMatch ? addressMatch[1].replace(/\s+/g, "") : "",
    preferredTime,
    doorType: doorTypeMatch ? doorTypeMatch[0] : "",
    symptom: symptomMatch ? symptomMatch[0] : "",
    company: companyMatch ? companyMatch[1].replace(/\s+/g, "") : "",
    contactName,
  };
}

// 完整地址（2026-12-28 使用者定）：縣市區＋路名門牌才算齊，
// 只給台中市北屯區這種區域仍追問完整地址；區域與路名門牌分開傳可合併。
export function fixflowFullAddress(info = {}) {
  const address = String(info.address || "").replace(/\s+/g, "");
  const area = String(info.area || "").replace(/\s+/g, "");
  const roadNo = /(?:路|街|大道)(?:[一二三四五六七八九十\d]+段)?(?:\d+巷)?(?:\d+弄)?\d+號/.test(address);
  if (!roadNo) return "";
  // 縣轄市（台東縣台東市）與區+路名門牌（北屯區太原路100號）都算齊；
  // 只有路名門牌、沒有區/鄉/鎮/市不算（近失例）。
  if (/[市縣][\u4e00-\u9fff]{1,3}[區鄉鎮市]/.test(address)) return address;
  if (/^[\u4e00-\u9fff]{1,3}[區鄉鎮].*(?:路|街|大道)/.test(address)) {
    return area && /[市縣]/.test(area) && !address.startsWith(area.slice(-3))
      ? area + address.replace(/^[\u4e00-\u9fff]{1,3}[區鄉鎮]/, "") : address;
  }
  if (area && /[區鄉鎮市]$/.test(area)) {
    // area 與 address 開頭重疊（台東市＋台東市中正路）去重合併
    for (let n = Math.min(area.length, address.length); n >= 2; n--) {
      if (address.startsWith(area.slice(-n))) return area + address.slice(n);
    }
    return area + address;
  }
  return "";
}
export function fixflowDisplayAddress(info = {}) {
  return fixflowFullAddress(info) || info.address || info.area || "";
}

export function fixflowMissing(info, category = "") {
  const missing = [];
  const field = (key) => (SHOP_CONFIG.followupFields || []).find((f) => f.key === key) || { label: key };
  const rule = (SHOP_CONFIG.categories || []).find((c) => c.name === category);
  if (rule && rule.askNeed) {
    if (!info.doorType && !info.symptom) missing.push(field("need").label);
  } else if (!info.symptom) {
    // 只說「維修」不算故障說明，要有具體狀況才齊全
    if (!(category === SHOP_CONFIG.maintenanceCategory && info.doorType)) missing.push(field("symptom").label);
  }
  if (!info.company && !info.contactName) missing.push(field("contact").label);
  if (!fixflowFullAddress(info)) missing.push(field("address").label);
  if (!info.phone) missing.push(field("phone").label);
  if (!info.preferredTime) missing.push(field("preferredTime").label);
  return missing;
}

// 未結案件的補充訊息：含電話/區域/時間，或短句補充；管家指令（提醒/查詢/取消）不併案
export function isSupplementText(text, info) {
  const t = String(text || "").trim();
  if (/提醒|查清單|取消|功能|說明|額度/.test(t)) return false;
  if (info.phone || info.area || info.address || info.doorType || info.symptom || info.company || info.contactName) return true;
  if (info.preferredTime) return true;
  return t.length > 0 && t.length <= 20;
}

export function taipeiDateStamp(ts) {
  const d = new Date((ts || Date.now()) + 8 * 60 * 60 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`;
}

// 人性化回覆（2026-12-28 使用者定）：卡片只在新案與訂單成立出現兩次，
// 補充資料未齊只回短文字確認收到什麼＋還缺什麼，語氣像真人接單員。
export function fixflowMissingShort(missing = []) {
  const fields = SHOP_CONFIG.followupFields || [];
  return missing.map((m) => {
    const f = fields.find((x) => x.label === m) ||
      fields.find((x) => m.includes(x.key === "symptom" ? "故障" : x.key === "need" ? "需求" :
        x.key === "contact" ? "公司" : x.key === "address" ? "地址" : x.key === "phone" ? "電話" : "時間"));
    return (f && (f.short || f.label)) || m;
  });
}

export function fixflowReceivedLabels(prevInfo = {}, info = {}) {
  const labels = [];
  const got = (key) => !prevInfo[key] && info[key];
  if (got("contactName")) labels.push(`${info.contactName}，名字`);
  if (got("company")) labels.push(info.company);
  if (got("phone")) labels.push("電話");
  if (fixflowFullAddress(info) && !fixflowFullAddress(prevInfo)) labels.push("地址");
  else if (got("area")) labels.push("區域");
  if (got("preferredTime")) labels.push(info.preferredTime);
  if (got("symptom")) labels.push(info.symptom);
  if (got("doorType") && !info.symptom) labels.push(info.doorType);
  return labels;
}

export function isPoliteText(text) {
  return /^(謝謝您|謝謝你喔|謝謝你|謝謝|感謝您|感謝你|感謝|好|好的|好喔|OK|ok|Ok|收到|了解|知道了|麻煩你了|麻煩您了|辛苦了|好的謝謝|好謝謝)[。！!~～\s]*$/.test(String(text || "").trim());
}
export function isCancelCaseText(text) {
  const t = String(text || "").trim();
  if (/取消.*提醒|提醒.*取消/.test(t)) return false; // 管家取消提醒不取消案件
  return /取消這件|取消案件|取消登記|取消預約|不用了|不需要了|先不用了|不用修了|不修了/.test(t);
}

// 助理回覆六項開關（SHOP_CONFIG.features，缺設定視為開）
export function fixflowFeature(name) {
  const f = (SHOP_CONFIG.features || {})[name];
  return f && typeof f === "object" ? f : { enabled: true };
}
export function fixflowFeatureOn(name) {
  return fixflowFeature(name).enabled !== false;
}

export function isHumanHandoffText(text) {
  if (!fixflowFeatureOn("humanHandoff")) return false;
  const t = String(text || "").trim();
  const keywords = fixflowFeature("humanHandoff").keywords || [];
  return keywords.some((k) => k && t.includes(k)) || /^真人[。！!~～\s]*$/.test(t);
}

// 營業時間聯絡提示（2026-12-28 使用者定）：營業時間內「盡快聯絡」，
// 下班後/休息日講明下一個營業日早上幾點後聯絡，客人不用空等。
export function fixflowContactNotice(now = Date.now()) {
  const cfg = fixflowFeature("contactHours");
  if (cfg.enabled === false) return "店家確認後會跟你聯絡";
  const openHour = Number.isFinite(cfg.openHour) ? cfg.openHour : 9;
  const closeHour = Number.isFinite(cfg.closeHour) ? cfg.closeHour : 18;
  const closed = Array.isArray(cfg.closedWeekdays) ? cfg.closedWeekdays : [0];
  const tp = new Date(now + 8 * 3600e3);
  const weekday = tp.getUTCDay();
  const hour = tp.getUTCHours();
  const isOpenDay = !closed.includes(weekday);
  if (isOpenDay && hour >= openHour && hour < closeHour) {
    return "店家確認後盡快跟你聯絡";
  }
  if (isOpenDay && hour < openHour) {
    return `現在還沒營業，店家今天早上${openHour}:00後跟你聯絡，緊急請直接打給店家`;
  }
  // 找下一個營業日
  const dayNames = ["週日", "週一", "週二", "週三", "週四", "週五", "週六"];
  for (let add = 1; add <= 7; add++) {
    const wd = (weekday + add) % 7;
    if (closed.includes(wd)) continue;
    const label = add === 1 ? "明天" : dayNames[wd];
    return `現在是非營業時間，店家${label}早上${openHour}:00後跟你聯絡，緊急請直接打給店家`;
  }
  return "店家確認後會跟你聯絡";
}

export const FIXFLOW_SATISFACTION = {
  good: "😊 很滿意", ok: "😐 普通", bad: "😞 不滿意",
};

export function fixflowReply({ leadId, isNew, missing, emergency, safety, category = "", info = {}, received = [], replyMode = "", contactNotice = "" }) {
  const short = fixflowMissingShort(missing);
  const notice = contactNotice || fixflowContactNotice();
  if (replyMode === "supplement-text") {
    const got = received.length ? `好，${received.join("、")}收到了。` : "好，我記下來了。";
    if (emergency && safety) return `⚠️ 先注意安全：${safety}\n${got}還差${short.join("、")}，補給我我馬上通知店家優先處理。`;
    if (short.length === 0) return `${got}訂單已經成立，${notice}。`;
    if (short.length === 1) return `${got}再給我${short[0]}就齊了，直接回我就行。`;
    return `${got}還差${short.join("、")}，一起回我也可以，不用分開傳。`;
  }
  const lines = [];
  if (emergency) lines.push(`⚠️ 這看起來比較緊急，我先幫你標記緊急、通知店家優先處理。${safety || ""}`);
  if (isNew) {
    const what = info.symptom || category || SHOP_CONFIG.productName;
    lines.push(emergency ? `案件編號 ${leadId}，我先登記了。` : `收到，${what}我先幫你登記（案件編號 ${leadId}）。`);
  } else if (missing.length === 0) {
    lines.push(`✅ 訂單成立（案件編號 ${leadId}），資料都齊了。`);
  } else {
    lines.push(`收到，補充資料併入案件 ${leadId} 了。`);
  }
  if (missing.length) {
    lines.push(`再麻煩你補一下：${short.join("、")}，直接回訊息給我就行。價格和到場時間等店家確認，我先不亂報喔。`);
  } else if (!isNew) {
    lines.push(`${notice}，價格和到場時間等店家確認，我先不亂報喔。`);
  } else {
    lines.push(`資料齊了，${notice}。價格和到場時間等店家確認，我先不亂報喔。`);
  }
  return lines.join("\n");
}

// ---------- FixFlow 模組設定（換店/換行業先看這裡） ----------
// 每家店可換值優先存 KV（電話/官網/老闆/群組/案件表），不用改程式；
// 行業內容（關鍵字 FIXFLOW_KEYWORDS、分類 classifyFixflow、簡易排除卡、
// 選單圖）目前寫在程式，換行業改這幾處，見 README 模組手冊。
export const FIXFLOW_MODULE = {
  version: "module-paused-butler-2026-12-30",
  get industry() { return SHOP_CONFIG.industry; },
  get casePrefix() { return SHOP_CONFIG.casePrefix; },
  get remindAfterMinutes() { return SHOP_CONFIG.reminders.afterMinutes; },
  get remindEmergencyMinutes() { return SHOP_CONFIG.reminders.emergencyMinutes; },
  get remindMax() { return SHOP_CONFIG.reminders.max; },
  get dailySummaryHourTaipei() { const r = SHOP_CONFIG.reminders || {}; const h = r.dailySummaryHourTaipei ?? r.dailySummaryHour; return Number.isFinite(h) && h >= 0 && h <= 23 ? h : 9; },
};
export const FIXFLOW_OWNER_KEY = "fixflow:owner";
// FF 模組暫停旗標（2026-12-30 使用者定：測試模組先暫停，管家繼續）。
// KV fixflow:paused="1" 時所有 FF 專屬分支不觸發（不建案/不追問/不推播/
// 不掛圖文選單），一般訊息照常走管家佇列；案件/設定/綁定全保留，
// POST /fixflow/pause {paused:false} 即可恢復（選單重新掛預設）。
export const FIXFLOW_PAUSED_KEY = "fixflow:paused";
export async function fixflowPaused(env) {
  return (await env.QUEUE.get(FIXFLOW_PAUSED_KEY).catch(() => null)) === "1";
}
export const FIXFLOW_OWNER_BIND_CODE_KEY = "fixflow:ownerBindCode";
// 老闆群組接收（2026-12-28 使用者拍板）：老闆＋師傅群組邀 OA 加入，
// 群組 @OA 傳「綁定老闆群組」存 groupId；模式 personal/group/both，
// 綁定後預設 group 為主（LINE 群組 push 以成員數計額度，兩者都推
// 每案上限 4 則×目標數、群組再乘人數，額度燒最快，故預設只推群組，
// 個人可切回或兩者）。解綁：群組 @OA 傳「解綁老闆群組」。
export const FIXFLOW_OWNER_GROUP_KEY = "fixflow:ownerGroup";
export const FIXFLOW_OWNER_MODE_KEY = "fixflow:ownerMode";
// 模式（2026-12-28 使用者拍板最省為預設）：
// mixed 最省混合（綁群組後預設）：新案/緊急推群組（多人第一時間看到），
//   資料齊全/逾時提醒/每日彙總/照片提醒只推老闆個人。
//   額度範例群組 3 人：每件約新案 3＋齊全 1＋提醒最多 2＝6 則（緊急另計）。
// group 群組全推；personal 只推個人；both 兩者全推（額度最兇，保留可切）。
export function resolveOwnerTargets({ ownerId = "", groupId = "", mode = "", stage = "new" } = {}) {
  const m = ["personal", "group", "both", "mixed"].includes(mode)
    ? mode : (groupId ? "mixed" : "personal");
  const personal = ownerId ? { to: ownerId, kind: "personal" } : null;
  const group = groupId ? { to: groupId, kind: "group" } : null;
  let targets = [];
  if (m === "personal") targets = [personal];
  else if (m === "group") targets = [group];
  else if (m === "both") targets = [personal, group];
  else targets = (stage === "new" || stage === "emergency") ? [group] : [personal];
  targets = targets.filter(Boolean);
  if (!targets.length && personal) targets = [personal];
  if (!targets.length && group) targets = [group];
  return targets;
}
export async function loadOwnerConfig(env) {
  const [ownerId, groupId, mode] = await Promise.all([
    env.QUEUE.get(FIXFLOW_OWNER_KEY).catch(() => null),
    env.QUEUE.get(FIXFLOW_OWNER_GROUP_KEY).catch(() => null),
    env.QUEUE.get(FIXFLOW_OWNER_MODE_KEY).catch(() => null),
  ]);
  return { ownerId: ownerId || "", groupId: groupId || "", mode: mode || "" };
}
export async function loadOwnerTargets(env, stage = "new") {
  return resolveOwnerTargets({ ...(await loadOwnerConfig(env)), stage });
}

// 狀態只進不退（事故：舊同步/舊 postback 把已完成洗回待處理復活提醒）
export const FIXFLOW_STATUS_RANK = { "待處理": 0, "已聯絡": 1, "已完成": 2, "已關閉": 2, "已取消": 2 };
export function fixflowStatusRank(status) { return FIXFLOW_STATUS_RANK[status] ?? 0; }
export function fixflowAdvanceStatus(current, next) {
  if (!next) return current || "待處理";
  if (!current) return next;
  return fixflowStatusRank(next) > fixflowStatusRank(current) ? next : current;
}
export function fixflowCasePrefix() {
  const raw = String(SHOP_CONFIG.casePrefix || "FF").replace(/[^A-Za-z0-9]/g, "").slice(0, 8);
  return raw || "FF";
}
export function fixflowLeadId(stamp, seq) {
  return `${fixflowCasePrefix()}-${stamp}-${String(seq).padStart(3, "0")}`;
}
export async function listKvKeys(env, opts = {}) {
  const names = [];
  let cursor;
  do {
    const page = await env.QUEUE.list({ limit: 1000, ...opts, ...(cursor ? { cursor } : {}) });
    for (const key of (page && page.keys) || []) names.push(key.name);
    cursor = page && page.list_complete === false ? page.cursor : null;
  } while (cursor);
  return names;
}
export function mergeMessageLists(a = [], b = []) {
  const out = []; const seen = new Set();
  for (const m of [...(a || []), ...(b || [])]) {
    const key = String(m);
    if (seen.has(key)) continue;
    seen.add(key); out.push(m);
  }
  return out.slice(-30);
}
export function mergeHistoryLists(a = [], b = []) {
  const out = []; const seen = new Set();
  for (const h of [...(a || []), ...(b || [])].sort((x, y) => (x.at || 0) - (y.at || 0))) {
    const key = `${h.at}|${h.label}`;
    if (seen.has(key)) continue;
    seen.add(key); out.push(h);
  }
  return out.slice(-30);
}
function mergedInfoConfirmed(a, b) {
  const confAt = Math.max(a.confirmedAt || 0, b.confirmedAt || 0);
  const corrAt = Math.max(a.correctionAt || 0, b.correctionAt || 0);
  return confAt > 0 && confAt >= corrAt && Boolean(a.infoConfirmed || b.infoConfirmed);
}
// D1/KV 同案合併：狀態取較新、旗標 OR、messages 合併去重，不讓舊值蓋新值
export function mergeFixflowCasePair(a, b) {
  if (!a) return b; if (!b) return a;
  const newer = (b.updatedAt || 0) >= (a.updatedAt || 0) ? b : a;
  const older = newer === b ? a : b;
  const status = fixflowAdvanceStatus(a.status, b.status);
  const info = { ...(older.info || {}) };
  for (const [k, v] of Object.entries(newer.info || {})) if (v) info[k] = v;
  for (const [k, v] of Object.entries(older.info || {})) if (!info[k] && v) info[k] = v;
  const merged = {
    ...older, ...newer, info, status,
    customerUserId: newer.customerUserId || older.customerUserId || null,
    emergency: Boolean(a.emergency || b.emergency),
    infoConfirmed: Boolean(a.infoConfirmed || b.infoConfirmed),
    maintenanceOptOut: Boolean(a.maintenanceOptOut || b.maintenanceOptOut),
    photoOwnerNotified: Boolean(a.photoOwnerNotified || b.photoOwnerNotified),
    humanHandoff: status === "待處理" ? Boolean(a.humanHandoff || b.humanHandoff) : false,
    awaitingCorrection: Boolean(a.awaitingCorrection || b.awaitingCorrection) && !mergedInfoConfirmed(a, b),
    messages: mergeMessageLists(a.messages, b.messages),
    photoCount: Math.max(a.photoCount || 0, b.photoCount || 0),
    remindCount: Math.max(a.remindCount || 0, b.remindCount || 0),
    remindFailures: Math.min(a.remindFailures || 0, b.remindFailures || 0),
    createdAt: Math.min(a.createdAt || Infinity, b.createdAt || Infinity),
    updatedAt: Math.max(a.updatedAt || 0, b.updatedAt || 0),
    completeAt: [a.completeAt, b.completeAt].filter(Boolean).sort((x, y) => x - y)[0] || null,
    completionNotifiedAt: a.completionNotifiedAt || b.completionNotifiedAt || null,
    satisfaction: newer.satisfaction || older.satisfaction || "",
    history: mergeHistoryLists(a.history, b.history),
  };
  if (!Number.isFinite(merged.createdAt)) merged.createdAt = newer.createdAt || older.createdAt || null;
  merged.missing = fixflowMissing(info, merged.category || "");
  merged.summary = fixflowRuleSummary(merged);
  return merged;
}

export function fixflowOwnerText({ leadId, isNew, category, urgency, emergency, info, missing, text }) {
  const head = emergency ? "🚨【FixFlow 緊急案件】" : isNew ? "🔔【FixFlow 新案件】" : "✅【FixFlow 資料齊全】";
  const lines = [
    `${head} ${leadId}`,
    `分類：${category}／急迫度：${urgency === "high" ? "高" : "中"}`,
  ];
  if (info.company) lines.push(`公司/門市：${info.company}`);
  if (info.contactName) lines.push(`聯絡人：${info.contactName}`);
  if (info.doorType || info.symptom) lines.push(`狀況：${[info.doorType, info.symptom].filter(Boolean).join(" ")}`);
  lines.push(`客戶訊息：${String(text || "").slice(0, 120)}`);
  if (info.address || info.area) lines.push(`地址：${fixflowDisplayAddress(info)}`);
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
    const listedNames = await listKvKeys(env);
    let best = null;
    for (const name of listedNames) {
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
      const idxNames = await listKvKeys(env, { prefix: "fixflow:case:" }).catch(() => []);
      let bestCase = null;
      for (const name of idxNames) {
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
        completeAt: bestCase.completeAt || null, photoOwnerNotified: Boolean(bestCase.photoOwnerNotified),
        humanHandoff: Boolean(bestCase.humanHandoff), infoConfirmed: Boolean(bestCase.infoConfirmed),
        awaitingCorrection: Boolean(bestCase.awaitingCorrection),
      };
    }
    const ff = best.fixflow;
    return {
      leadId: ff.leadId, createdAt: ff.createdAt || best.timestamp,
      info: {
        phone: ff.phone || "", area: ff.area || "", address: ff.address || "", preferredTime: ff.preferredTime || "",
        doorType: ff.doorType || "", symptom: ff.symptom || "", company: ff.company || "", contactName: ff.contactName || "",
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
export const FIXFLOW_DEFAULT_SHOP_PHONE = ""; // 未設定不顯示示範值
// 案件表連結（老闆通知卡「📋 案件表」按鈕）：存 KV 不寫死公開 repo，
// 正式交付換店家自己的表；POST /fixflow/sheet {url} 設定，
// KV 沒設定或格式不對就不顯示按鈕（不猜預設連結，避免連到別人的表）。
// 客戶案件卡絕不放此連結（表內有所有客戶個資）。
export const FIXFLOW_SHEET_URL_KEY = "fixflow:sheetUrl";
// 圖文選單「公司介紹」官網連結：存 KV 可換店家官網，不寫死交付版；
// POST /fixflow/website {url} 設定（只收 https），沒設定用示範官網產品介紹頁
// （2026-12-28 使用者定：公司介紹直接連產品介紹，不是首頁；實開驗證產品目錄頁）。
export const FIXFLOW_WEBSITE_URL_KEY = "fixflow:websiteUrl";
export const FIXFLOW_DEFAULT_WEBSITE_URL = ""; // 未設定不連示範官網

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
export function fixflowReminderConfig() {
  const r = SHOP_CONFIG.reminders || {};
  const num = (v, d) => Number.isFinite(v) && v >= 0 ? v : d;
  return {
    afterMs: num(r.afterMinutes, 30) * 60000,
    emergencyMs: num(r.emergencyMinutes, 10) * 60000,
    max: Math.max(0, Math.floor(num(r.max, FIXFLOW_REMIND_MAX))),
    secondGapMs: num(r.secondGapMinutes, 120) * 60000,
  };
}
export function fixflowReminderDue(caseInfo, now) {
  if (!caseInfo || caseInfo.status !== "待處理") return false;
  const cfg = fixflowReminderConfig();
  const count = caseInfo.remindCount || 0;
  if (count >= cfg.max) return false;
  if ((caseInfo.remindFailures || 0) >= 3) return false; // 投遞一直失敗不無限重試燒額度
  const base = caseInfo.emergency
    ? (caseInfo.createdAt || caseInfo.completeAt || 0)
    : (caseInfo.completeAt || 0);
  if (!base) return false;
  if (count === 0) {
    const after = caseInfo.emergency ? cfg.emergencyMs : cfg.afterMs;
    return now - base >= after;
  }
  return now - (caseInfo.lastRemindAt || base) >= cfg.secondGapMs;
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
    const bits = [c.leadId, truncateText(info.company || info.contactName, 20), [info.doorType, info.symptom].filter(Boolean).join(" "),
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
  const qr = SHOP_CONFIG.quickReplies || {};
  let pairs;
  if (missingText.includes("故障")) {
    pairs = qr.symptom || [];
  } else if (missingText.includes("方便聯絡的時間")) {
    pairs = [["🌅 明天上午方便", "明天上午方便"], ["🌇 明天下午方便", "明天下午方便"], ["☀️ 今天下午方便", "今天下午方便"], ["🌙 明天晚上方便", "明天晚上方便"]];
  } else if (missing.length > 0) {
    return { items: [
      { type: "action", action: { type: "postback", label: "📷 傳照片",
        data: `action=fixflow_photo&id=${encodeURIComponent(leadId)}`, displayText: "📷 傳照片" } },
      ...quickItems([["🌇 明天下午方便", "明天下午方便"], ["🌅 明天上午方便", "明天上午方便"],
        ["🚨 緊急狀況", qr.emergencyText || "緊急狀況"]]),
    ] };
  } else {
    pairs = qr.entry || [];
  }
  return { items: quickItems(pairs) };
}

export function truncateText(text, max) {
  const t = String(text || "");
  return [...t].length > max ? [...t].slice(0, max - 1).join("") + "…" : t;
}

// 專業配色（2026-12-28 使用者定）：深藍灰表頭、墨綠成立/主按鈕、
// 沉穩紅緊急、灰階文字；不再用亮橘/亮綠/紫色
export const FIXFLOW_COLORS = {
  navy: "#1F3A4D", slate: "#2F4858", inkGreen: "#2E6B5E",
  mutedRed: "#B03A3A", mutedAmber: "#A85B2A", gray: "#5A6B76", dark: "#1C2B33",
};

function flexRow(label, value) {
  const has = Boolean(value);
  return {
    type: "box", layout: "horizontal", spacing: "sm", margin: "sm",
    contents: [
      { type: "text", text: has ? "✅" : "⬜", size: "md", flex: 0 },
      { type: "text", text: label, size: "md", color: "#5A6B76", flex: 3 },
      { type: "text", text: has ? truncateText(value, 40) : "待補", size: "md",
        weight: has ? "bold" : "regular", color: has ? "#1C2B33" : "#8A99A3", wrap: true, flex: 5 },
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
export function fixflowCustomerCard({ leadId, isNew, category, urgency, emergency, safety, info, missing, shopPhone, infoConfirmed = false, contactNotice = "" }) {
  const headerColor = emergency ? FIXFLOW_COLORS.mutedRed : (!isNew && missing.length === 0) ? FIXFLOW_COLORS.inkGreen : FIXFLOW_COLORS.navy;
  const body = [
    { type: "text", text: categoryUrgencyText(category, urgency, emergency), size: "lg", weight: "bold", color: emergency ? FIXFLOW_COLORS.mutedRed : FIXFLOW_COLORS.slate, wrap: true },
  ];
  if (emergency && safety) {
    body.push({ type: "text", text: `⚠️ ${safety}`, size: "lg", weight: "bold", color: FIXFLOW_COLORS.mutedRed, wrap: true, margin: "md" });
  }
  body.push(
    flexRow(info.company ? "公司/門市" : "聯絡人", info.company || info.contactName),
    flexRow("地址", fixflowDisplayAddress(info)),
    flexRow("電話", info.phone),
    flexRow("方便時間", info.preferredTime),
    flexRow("故障說明", info.symptom || (category === "新機安裝" || category === "產品詢價" ? info.doorType : "")),
  );
  body.push({
    type: "text", wrap: true, size: "md", color: "#5A6B76", margin: "lg",
    text: missing.length
      ? "缺的直接回訊息補給我就行，不用分開傳。價格和到場時間等店家確認，我先不亂報。"
      : `${contactNotice || fixflowContactNotice()}。價格和到場時間等店家確認，我先不亂報喔。`,
  });
  // 確認資訊（2026-12-28 使用者定）：成立卡附「資訊正確嗎」，
  // 正確標記已確認、要修改引導補正；確認後不再顯示按鈕。
  const showConfirm = missing.length === 0 && fixflowFeatureOn("infoConfirm") && !infoConfirmed;
  if (showConfirm) {
    body.push({ type: "text", text: "👀 上面資訊正確嗎？確認一下，師傅才不會跑錯地方。",
      wrap: true, size: "md", weight: "bold", color: FIXFLOW_COLORS.slate, margin: "lg" });
  } else if (missing.length === 0 && infoConfirmed) {
    body.push({ type: "text", text: "✅ 資訊已確認", size: "md", weight: "bold",
      color: FIXFLOW_COLORS.inkGreen, margin: "lg" });
  }
  const footerButtons = [];
  if (showConfirm) {
    footerButtons.push({ type: "box", layout: "horizontal", spacing: "sm", contents: [
      { type: "button", style: "primary", height: "md", flex: 1, color: FIXFLOW_COLORS.inkGreen,
        action: { type: "postback", label: "✅ 資訊正確", data: `action=fixflow_confirm_ok&id=${encodeURIComponent(leadId)}`, displayText: "✅ 資訊正確" } },
      { type: "button", style: "secondary", height: "md", flex: 1,
        action: { type: "postback", label: "✏️ 要修改", data: `action=fixflow_confirm_edit&id=${encodeURIComponent(leadId)}`, displayText: "✏️ 要修改" } },
    ] });
  }
  const shopTel = telUri(shopPhone);
  if (shopTel) {
    footerButtons.push({ type: "button", style: "primary", height: "md", color: FIXFLOW_COLORS.inkGreen,
      action: { type: "uri", label: "📞 打給店家", uri: shopTel } });
  }
  footerButtons.push({ type: "button", style: "secondary", height: "md",
    action: { type: "postback", label: "📷 傳照片", data: `action=fixflow_photo&id=${encodeURIComponent(leadId)}`, displayText: "📷 傳照片" } });
  return {
    type: "flex",
    altText: truncateText(fixflowReply({ leadId, isNew, missing, emergency, safety, category, info, contactNotice }), 400),
    contents: {
      type: "bubble", size: "mega",
      header: { type: "box", layout: "vertical", backgroundColor: headerColor, paddingAll: "16px", contents: [
        { type: "text", text: isNew ? "✅ 案件已登記" : missing.length ? "🔄 資料已補充" : "✅ 訂單成立", size: "md", color: "#FFFFFF" },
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
export function fixflowOwnerCard({ leadId, isNew, category, urgency, emergency, info, missing, text, photoCount = 0, sheetUrl = "", titleOverride = "", altTextOverride = "", infoConfirmed = null, humanHandoff = false, satisfaction = "" }) {
  // 老闆卡與客人卡區分（2026-12-28 使用者定）：老闆卡表頭一律深藍灰
  // ＋「老闆通知」標示（緊急沉穩紅但仍有標示），客人訂單成立才是墨綠。
  const headerColor = emergency ? FIXFLOW_COLORS.mutedRed : FIXFLOW_COLORS.navy;
  const rawTitle = titleOverride || (emergency ? "🚨 緊急案件" : isNew ? "🔔 新案件" : "✅ 資料齊全");
  const title = rawTitle.includes("老闆通知") ? rawTitle : `老闆通知・${rawTitle}`;
  const body = [
    { type: "text", text: categoryUrgencyText(category, urgency, emergency), size: "lg", weight: "bold", color: emergency ? FIXFLOW_COLORS.mutedRed : FIXFLOW_COLORS.slate, wrap: true },
  ];
  if (info.company || info.contactName) body.push(flexRow(info.company ? "公司/門市" : "聯絡人", info.company || info.contactName));
  if (info.doorType || info.symptom) body.push(flexRow("故障說明", [info.doorType, info.symptom].filter(Boolean).join(" ")));
  if (info.address || info.area) body.push(flexRow("地址", fixflowDisplayAddress(info)));
  if (info.preferredTime) body.push(flexRow("方便時間", info.preferredTime));
  if (info.phone) {
    body.push({ type: "text", text: `📞 ${info.phone}`, size: "xl", weight: "bold", color: "#1C2B33", margin: "lg" });
  }
  body.push({ type: "text", text: `💬 ${truncateText(text, 80)}`, size: "sm", color: "#5A6B76", wrap: true, margin: "md" });
  if (photoCount > 0) body.push({ type: "text", text: `📷 客戶已傳 ${photoCount} 張照片`, size: "md", color: "#2F4858", margin: "sm" });
  if (humanHandoff) body.push({ type: "text", text: "🙋 客人要求真人接手，自動追問已暫停", size: "md", weight: "bold", color: FIXFLOW_COLORS.mutedRed, wrap: true, margin: "sm" });
  if (infoConfirmed !== null && missing.length === 0) {
    body.push({ type: "text", text: infoConfirmed ? "✅ 客人已確認資訊" : "👀 客人尚未確認資訊",
      size: "md", color: infoConfirmed ? FIXFLOW_COLORS.inkGreen : "#5A6B76", margin: "sm" });
  }
  if (satisfaction) body.push({ type: "text", text: `滿意度：${FIXFLOW_SATISFACTION[satisfaction] || satisfaction}`,
    size: "md", weight: "bold", color: satisfaction === "bad" ? FIXFLOW_COLORS.mutedRed : FIXFLOW_COLORS.slate, margin: "sm" });
  body.push({ type: "text", wrap: true, size: "md", margin: "md",
    color: missing.length ? FIXFLOW_COLORS.mutedAmber : FIXFLOW_COLORS.inkGreen,
    text: missing.length ? `還缺：${missing.join("、")}` : "資料齊全，請確認後聯絡客戶。" });
  const footerButtons = [];
  const customerTel = telUri(info.phone);
  if (customerTel) {
    footerButtons.push({ type: "button", style: "primary", height: "md", color: FIXFLOW_COLORS.navy,
      action: { type: "uri", label: "📞 一鍵撥號", uri: customerTel } });
  }
  const navQuery = fixflowFullAddress(info) || [info.company || info.contactName, fixflowDisplayAddress(info)].filter(Boolean).join(" ");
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


// 完工回報卡（2026-12-28 使用者定）：老闆點已完成推播客人 1 則，
// 附滿意度評分按鈕（postback 不扣額度）與打給店家。
export function fixflowCompletionCard({ leadId, category = "", info = {}, shopPhone = "" }) {
  const cond = [info.doorType, info.symptom].filter(Boolean).join(" ");
  const body = [
    { type: "text", text: `${category || "服務"}已完成，謝謝你的耐心等待 🙏`, size: "lg", weight: "bold", color: FIXFLOW_COLORS.slate, wrap: true },
  ];
  if (cond) body.push(flexRow("處理狀況", cond));
  if (info.company || info.contactName) body.push(flexRow(info.company ? "公司/門市" : "聯絡人", info.company || info.contactName));
  body.push({ type: "text", wrap: true, size: "md", color: "#5A6B76", margin: "lg",
    text: fixflowFeature("completionReport").text || `${SHOP_CONFIG.productName}用起來有任何問題，直接傳訊息或打給店家，我們再幫你看。` });
  const footerButtons = [];
  if (fixflowFeatureOn("satisfaction")) {
    body.push({ type: "text", text: "這次服務你覺得如何？點一下就好 👇",
      wrap: true, size: "md", weight: "bold", color: FIXFLOW_COLORS.slate, margin: "lg" });
    footerButtons.push({ type: "box", layout: "horizontal", spacing: "sm", contents:
      Object.entries(FIXFLOW_SATISFACTION).map(([value, label]) => ({
        type: "button", style: value === "good" ? "primary" : "secondary", height: "md", flex: 1,
        ...(value === "good" ? { color: FIXFLOW_COLORS.inkGreen } : {}),
        action: { type: "postback", label, data: `action=fixflow_rate&id=${encodeURIComponent(leadId)}&value=${value}`, displayText: label },
      })) });
  }
  const shopTel = telUri(shopPhone);
  if (shopTel) {
    footerButtons.push({ type: "button", style: "secondary", height: "md",
      action: { type: "uri", label: "📞 打給店家", uri: shopTel } });
  }
  return {
    type: "flex",
    altText: truncateText(`✅ 完工回報（案件編號 ${leadId}）：${category || "服務"}已完成，謝謝你的耐心等待。${SHOP_CONFIG.productName}有任何問題直接傳訊息或打給店家。`, 400),
    contents: {
      type: "bubble", size: "mega",
      header: { type: "box", layout: "vertical", backgroundColor: FIXFLOW_COLORS.inkGreen, paddingAll: "16px", contents: [
        { type: "text", text: "✅ 完工回報", size: "md", color: "#FFFFFF" },
        { type: "text", text: leadId, size: "xxl", weight: "bold", color: "#FFFFFF", margin: "sm" },
      ]},
      body: { type: "box", layout: "vertical", paddingAll: "16px", contents: body },
      ...(footerButtons.length
        ? { footer: { type: "box", layout: "vertical", spacing: "sm", paddingAll: "12px", contents: footerButtons } }
        : {}),
    },
  };
}

// 保養提醒卡：完工後依設定天數推播 1 則，一鍵登記保養或拒絕不再提醒
export function fixflowMaintenanceCard({ leadId, info = {}, days = 180 }) {
  const name = info.company || info.contactName || "";
  const text = fixflowFeature("maintenanceReminder").text || `🧰 保養提醒：${name ? name + "，" : ""}上次${SHOP_CONFIG.productName}處理到現在約 ${days} 天了，建議安排定期保養，先檢查一次，比較不會突然出狀況。要我幫你登記保養嗎？`;
  return {
    type: "flex",
    altText: truncateText(text, 400),
    contents: {
      type: "bubble", size: "mega",
      header: { type: "box", layout: "vertical", backgroundColor: FIXFLOW_COLORS.navy, paddingAll: "16px", contents: [
        { type: "text", text: "🧰 保養提醒", size: "xxl", weight: "bold", color: "#FFFFFF" },
        { type: "text", text: `上次案件 ${leadId}`, size: "md", color: "#FFFFFF", margin: "sm" },
      ]},
      body: { type: "box", layout: "vertical", paddingAll: "16px", contents: [
        { type: "text", text, size: "lg", wrap: true, color: "#1C2B33" },
      ]},
      footer: { type: "box", layout: "vertical", spacing: "sm", paddingAll: "12px", contents: [
        { type: "button", style: "primary", height: "md", color: FIXFLOW_COLORS.inkGreen,
          action: { type: "postback", label: "🧰 登記保養", data: `action=fixflow_maintain_book&id=${encodeURIComponent(leadId)}`, displayText: "🧰 登記保養" } },
        { type: "button", style: "secondary", height: "md",
          action: { type: "postback", label: "不用提醒我", data: `action=fixflow_maintain_optout&id=${encodeURIComponent(leadId)}`, displayText: "不用提醒我" } },
      ]},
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
  try { return new RegExp(SHOP_CONFIG.troubleshoot.triggerPattern).test(String(text || "").trim()); } catch { return String(text || "").trim() === "簡易排除"; }
}
export function fixflowTroubleshootText() {
  const lines = ["🔧 簡易排除：先自己檢查看看，多數小狀況這樣就好。"];
  for (const [title, body] of SHOP_CONFIG.troubleshoot.sections) lines.push(`${title}：${body}`);
  lines.push(SHOP_CONFIG.troubleshoot.safety);
  lines.push(`試完還是不行，點「${SHOP_CONFIG.troubleshoot.registerLabel}」我幫你建案件。`);
  return lines.join("\n");
}
export function fixflowTroubleshootCard(shopPhone = "") {
  const body = [
    { type: "text", text: SHOP_CONFIG.troubleshoot.intro, size: "md", color: "#5A6B76", wrap: true },
  ];
  for (const [title, text] of SHOP_CONFIG.troubleshoot.sections) {
    body.push({ type: "text", text: title, size: "lg", weight: "bold", color: FIXFLOW_COLORS.slate, margin: "lg" });
    body.push({ type: "text", text, size: "md", color: "#1C2B33", wrap: true, margin: "sm" });
  }
  body.push({ type: "text", wrap: true, size: "md", weight: "bold", color: FIXFLOW_COLORS.mutedRed, margin: "lg",
    text: SHOP_CONFIG.troubleshoot.safety });
  const footerButtons = [
    { type: "button", style: "primary", height: "md", color: FIXFLOW_COLORS.inkGreen,
      action: { type: "message", label: SHOP_CONFIG.troubleshoot.registerLabel, text: SHOP_CONFIG.troubleshoot.registerText } },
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
      header: { type: "box", layout: "vertical", backgroundColor: FIXFLOW_COLORS.navy, paddingAll: "16px", contents: [
        { type: "text", text: SHOP_CONFIG.troubleshoot.title, size: "xxl", weight: "bold", color: "#FFFFFF" },
        { type: "text", text: SHOP_CONFIG.troubleshoot.subtitle, size: "md", color: "#FFFFFF", margin: "sm" },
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
  "iVBORw0KGgoAAAANSUhEUgAABDgAAAYECAMAAAA/6UpCAAABgFBMVEX////+/v79/f38/f37+/v8+vr5+fn4+fn69/b2+Pj09vb0",
  "9fXy8/Ty8vLu8vXt8vHy8PDs7u7u7O305uXp6+zn6enk6Ojj5efg4+Tq4N/u2NXb3uDZ293V293V2NnS1dfN1dbd0dDLz9LGz9HH",
  "y83YyMfDx8rCx8rTw8HgtrK5yMi5wcO5vcCzu76yuLuutLersraes7PdqanHp5ymrbGjqa2fp6yco6aSqKmZoKOVn6bOmJCTm5+N",
  "maCLk5fPiIjJeHiOj4+9el13mZZ4jpKDi5CAiI1vio17hox4gYZ1f4VlgYVxe4BseYFqdHlncXZjdH5jbnNhbHFNcXOsa2xaa3ZW",
  "a3k1a2Yua166Y1W9W1uoWyq5UVFeaW9ZZGpSZHBTXmRRXGJKW2ZKVl1HVFpEUFdATVQ4U2E6SlQ7SE8vSFovSFgrY10mYFq0Q0Ox",
  "PT2wOjo4Rk02Q0oyQEcrQVAqPEcqOkMfOk0pNz8nNT0kMzohMDggLjYfLTUdLDQcKzP4Q2XcAAD9IElEQVR42uy961caS/b/X1y+",
  "OooZZQ0In0HFIY6sCd7ODGr0IPNbc4JR4y3JSs6ZNUsiQXGZzDxQsjiCYP/rv66qvlTfgObiBd/vBwk0TXfTsl/s2nvXLvI7BEGQ",
  "SxHcAgiCAA4IggAOCIIADgiCAA4IggAOCIIggAOCIIADgiCAA4IggAOCIIADgiAI4IAgCOCAIAjggCAI4IAgCOCAIAgCOCAIAjgg",
  "CAI4IAgCOCAIAjggCAI4IAiCAA4IggAOCIIADgiCAA4IggAOCIIggAOCIIADgiCAA4IggAOCIIADgiAI4IAgCOCAIAjggCAI4IAg",
  "COCAIAgCOCAIAjggCAI4IAgCOCAIAjggCAI4IAiCAA4IggAOCIIADgiCAA4IggAOCIIggAOCIIADgiCAA4IggAOCIICjDa2k3lw0",
  "efki8fr4+/1/sh/fmb7ZvPTtgotf1YXhWef6HNq8wBcKAjja1FcPIWR687PT61vyy55Y+u39WtUXosjmtMvKS5vs8tUd33R5xhgh",
  "3lfH+EpBAEdbSiqG9+Kt/eth1TK/DDQ4svwo4S24HRDA0YaHrhresL3FHKuvTw+Ex/Hlh8OALKAe5y2+VRDA0TKUMK0azFpzh6Q9",
  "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",
  "A4IADoADgiCAA4IggAOCIIADgiCAA4IggAPggCAI4IAgCOCAIAjggCAI4IAgCOAAOCAIAjggCAI4IAgCOCAIAjggCAI4AA4IAjgA",
  "DgiCAA4IggAOCIIADgiCAA6AA4IAjv7gADkgCNwAOCAIAjggCAI4IAg6FeAAOSAI3AA4IAgCOCAIOo7gADkgCNwAOCAIWgI4QA4I",
  "AjcADgiClgAOkAOCwI3+4AA5IAjcADggCFoCOEAOCAI3+oMD5IAgcKM/OEAOCAI3+oMD5IAgcKM/OEAOCAI3+oMD5IAgcKM/OEAO",
  "CFp5bkwBDqADglYcG9OBA+SAoNXmxnTgADogaJWxMTU4gA4IWl1szAAOsAOCVpQaM4ID8ICgFYTGPMABQdAKCuCAIAjggCAI4IAg",
  "COCAIAjggCAI4IAgCAI4IAgCOCAIAjggCAI4IAgCOCAIggAOCIIADgiCAA4IggAOCIIADgiCIIADgiCAA4IggAOCIIADgiCAA4Ig",
  "gAOCIAjggCAI4IAgCOCAIAjggCAI4IAgCAI4IAgCOCAIAjggCAI4IAgCOCAIggAOCIIADgiCjkb/H6km8AzhD5ehAAAAAElFTkSu",
  "QmCC",
].join("");
export function fixflowTroubleshootMessages(origin, shopPhone = "") {
  const imgIndustry = SHOP_CONFIG.troubleshoot && SHOP_CONFIG.troubleshoot.imageIndustry;
  if (!imgIndustry || imgIndustry !== SHOP_CONFIG.industry) return [fixflowTroubleshootCard(shopPhone)];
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

export async function lineApi(fetchImpl, env, url, payload, opts = {}) {
  const timeoutMs = Number(env.LINE_API_TIMEOUT_MS) || LINE_API_TIMEOUT_MS;
  let timer;
  try {
    const fetchPromise = Promise.resolve(fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`,
        ...(opts.retryKey ? { "X-Line-Retry-Key": opts.retryKey } : {}) },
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
  const retryKey = crypto.randomUUID();
  let result = await lineApi(fetchImpl, env, LINE_PUSH_URL, { to, messages }, { retryKey });
  let attempts = 1;
  // Flex 格式被拒（400）退純文字重送，不讓通知消失
  if (!result.ok && result.status === 400 && fallbackText && messages[0] && messages[0].type === "flex") {
    result = await lineApi(fetchImpl, env, LINE_PUSH_URL, { to, messages: [{ type: "text", text: fallbackText }] }, { retryKey: crypto.randomUUID() });
    attempts = 2;
    return { ...result, attempts };
  }
  // 5xx/網路/逾時重試一次；4xx 是請求本身問題，重試無用
  if (!result.ok && (result.status === 0 || result.status >= 500)) {
    result = await lineApi(fetchImpl, env, LINE_PUSH_URL, { to, messages }, { retryKey });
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
export async function deliverFixflow(fetchImpl, env, { recordKey, record, replyToken = null, shopPhone = "", redeliver = false, ownerId = undefined, sheetUrl = undefined, ownerTargets = undefined, ownerConfig = undefined }) {
  const deliverStartedAt = Date.now();
  const ff = record.fixflow || {};
  const info = {
    company: ff.company || "", contactName: ff.contactName || "", area: ff.area || "", address: ff.address || "", phone: ff.phone || "",
    preferredTime: ff.preferredTime || "", doorType: ff.doorType || "", symptom: ff.symptom || "",
  };
  const missing = Array.isArray(ff.missing) ? ff.missing : fixflowMissing(info, ff.category || "");
  const text = (ff.allMessages && ff.allMessages[ff.allMessages.length - 1]) || record.text || "";
  const safety = ff.safety || (ff.emergency
    ? (FIXFLOW_EMERGENCY[Object.keys(FIXFLOW_EMERGENCY).find((k) => text.includes(k))] || "")
    : "");
  // 回覆模式：新案文字開場＋卡一次、補充未齊短文字、齊全訂單成立卡
  const replyMode = ff.replyMode || (ff.isNew ? "new-card" : "supplement-text");
  const contactNotice = fixflowContactNotice();
  const replyText = fixflowReply({
    leadId: ff.leadId, isNew: ff.isNew, missing, emergency: ff.emergency, safety,
    category: ff.category, info, received: ff.received || [], replyMode, contactNotice,
  });
  const shouldNotifyOwner = (ff.notifyOwner !== undefined
    ? Boolean(ff.notifyOwner)
    : (ff.isNew || ff.emergency || missing.length === 0)) && !ff.ownerNotified;
  let replyResult = { ok: false, status: 0, error: "not-attempted", attempts: 0 };
  let ownerResult = { ok: false, status: 0, error: ff.ownerNotified ? "already-notified" : "not-notified", attempts: 0 };
  let fallbackResult = { ok: false, status: 0, error: "not-needed", attempts: 0 };
  let thrown = "";
  const deliveredOwnerTos = new Set(ff.ownerDeliveredTargets || []);
  let failedOwnerTargetsOuter = [];
  try {
    const customerCard = fixflowCustomerCard({
      leadId: ff.leadId, isNew: ff.isNew, category: ff.category, urgency: ff.urgency,
      emergency: ff.emergency, safety, info, missing, shopPhone,
      infoConfirmed: Boolean(ff.infoConfirmed), contactNotice,
    });
    customerCard.quickReply = fixflowQuickReply(missing, ff.leadId);
    const ownerText = fixflowOwnerText({
      leadId: ff.leadId, isNew: ff.isNew, category: ff.category, urgency: ff.urgency,
      emergency: ff.emergency, info, missing, text,
    });
    const customerPromise = (async () => {
      if (ff.replyDelivered) return { ok: true, status: 200, error: "already-delivered", attempts: 0 };
      if (replyMode === "supplement-text") {
        // 補充未齊：只回短文字＋情境按鈕，不重複整張卡洗版
        if (!redeliver && replyToken) {
          const r = await sendReplyDetailed(fetchImpl, env, replyToken, replyText, fixflowQuickReply(missing, ff.leadId));
          if (r.ok) return r;
          fallbackResult = await sendPushDetailed(fetchImpl, env, record.userId, replyText, fixflowQuickReply(missing, ff.leadId));
          return r;
        }
        return sendPushDetailed(fetchImpl, env, record.userId, replyText, fixflowQuickReply(missing, ff.leadId));
      }
      if (!redeliver && replyToken) {
        // 新案：人性化文字開場＋案件卡同一則 reply；訂單成立只回確認卡
        const messages = replyMode === "new-card"
          ? [{ type: "text", text: replyText }, customerCard]
          : [customerCard];
        const r = await sendReplyMessagesDetailed(fetchImpl, env, replyToken, messages, replyText);
        if (r.ok) return r;
        fallbackResult = await sendPushDetailed(fetchImpl, env, record.userId, replyText, fixflowQuickReply(missing, ff.leadId));
        return r;
      }
      // 補送：replyToken 已過期，直接 push 卡片（Flex 被拒退純文字）
      return sendPushMessagesDetailed(fetchImpl, env, record.userId, [customerCard], replyText);
    })();
    let failedOwnerTargets = [];
    const pushOwnerCard = async (targets, surl) => {
      const ownerCard = fixflowOwnerCard({
        leadId: ff.leadId, isNew: ff.isNew, category: ff.category, urgency: ff.urgency,
        emergency: ff.emergency, info, missing, text, photoCount: ff.photoCount || 0,
        sheetUrl: surl || "", titleOverride: ff.ownerTitleOverride || "",
        infoConfirmed: ff.infoConfirmed !== undefined ? Boolean(ff.infoConfirmed) : null,
        humanHandoff: Boolean(ff.humanHandoff), satisfaction: ff.satisfaction || "",
      });
      const results = await Promise.all(targets.map(async (t) => ({
        target: t, result: await sendPushMessagesDetailed(fetchImpl, env, t.to, [ownerCard], ownerText),
      })));
      failedOwnerTargets = results.filter((x) => !x.result.ok).map((x) => x.target);
      failedOwnerTargetsOuter = failedOwnerTargets;
      for (const x of results) if (x.result.ok) deliveredOwnerTos.add(x.target.to);
      const attempts = results.reduce((n, x) => n + (x.result.attempts || 0), 0);
      const firstBad = results.find((x) => !x.result.ok);
      return firstBad
        ? { ok: false, status: firstBad.result.status, error: firstBad.result.error, attempts }
        : { ok: true, status: 200, error: "", attempts };
    };
    const ownerPromise = (async () => {
      if (!shouldNotifyOwner) return ownerResult;
      const stage = ff.isNew ? "new" : ff.emergency ? "emergency" : "complete";
      const targets = ownerTargets !== undefined ? ownerTargets
        : resolveOwnerTargets({ ...(ownerConfig || await loadOwnerConfig(env)), stage });
      const surl = sheetUrl !== undefined ? sheetUrl
        : (await env.QUEUE.get(FIXFLOW_CASES_URL_KEY).catch(() => null)) || await env.QUEUE.get(FIXFLOW_SHEET_URL_KEY).catch(() => null);
      if (!targets.length) return { ok: false, status: 0, error: "no-owner-set", attempts: 0 };
      // 部分成功只補失敗目標（事故：redeliver 重推已成功目標重複扣額度）
      const pending = targets.filter((t) => !deliveredOwnerTos.has(t.to));
      if (!pending.length) return { ok: true, status: 200, error: "already-delivered-targets", attempts: 0 };
      return pushOwnerCard(pending, surl);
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
        retryJobs.push((replyMode === "supplement-text"
          ? sendPushDetailed(fetchImpl, env, record.userId, replyText, fixflowQuickReply(missing, ff.leadId))
          : sendPushMessagesDetailed(fetchImpl, env, record.userId, [customerCard], replyText))
          .then((r) => { fallbackResult = { ...r, attempts: (fallbackResult.attempts || 0) + r.attempts }; }));
      }
      if (shouldNotifyOwner && !ownerOkNow) {
        retryJobs.push((async () => {
          const stage = ff.isNew ? "new" : ff.emergency ? "emergency" : "complete";
          const targets = failedOwnerTargets.length ? failedOwnerTargets
            : (ownerTargets !== undefined ? ownerTargets
              : resolveOwnerTargets({ ...(ownerConfig || await loadOwnerConfig(env)), stage }));
          if (!targets.length) return;
          const surl = sheetUrl !== undefined ? sheetUrl : (await env.QUEUE.get(FIXFLOW_CASES_URL_KEY).catch(() => null)) || await env.QUEUE.get(FIXFLOW_SHEET_URL_KEY).catch(() => null);
          const r = await pushOwnerCard(targets, surl);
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
        ownerDeliveredTargets: [...deliveredOwnerTos],
        ownerFailedTargets: failedOwnerTargetsOuter.map((t) => t.to),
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
  if (info.company || info.contactName) bits.push(info.company || info.contactName);
  if (info.address || info.area) bits.push(fixflowDisplayAddress(info));
  if (info.phone) bits.push(`電話 ${info.phone}`);
  if (info.preferredTime) bits.push(`方便時間 ${info.preferredTime}`);
  if ((c.photoCount || 0) > 0) bits.push(`照片 ${c.photoCount} 張`);
  if (c.humanHandoff) bits.push("🙋真人接手");
  if (c.infoConfirmed) bits.push("資訊已確認");
  if (c.satisfaction) bits.push(`滿意度 ${FIXFLOW_SATISFACTION[c.satisfaction] || c.satisfaction}`);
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
  // 舊快照（messages 較短）不覆寫新資訊，只 OR 旗標/推進狀態（不復活）
  const stale = Boolean(prev.messages && ff.allMessages && ff.allMessages.length < prev.messages.length);
  const info = { ...(prev.info || {}) };
  for (const k of ["company", "contactName", "area", "address", "phone", "preferredTime", "doorType", "symptom"]) {
    const v = ff[k] !== undefined ? ff[k] : (ff.info && ff.info[k]);
    if (v && (!stale || !info[k])) info[k] = v;
  }
  const category = stale && prev.category ? prev.category
    : (ff.emergency ? (ff.category || prev.category) : (ff.category || prev.category || SHOP_CONFIG.defaultCategory));
  const recomputedMissing = fixflowMissing(info, category);
  // missing 只進不退：取 prev/ff/重算中最完整者（舊同步不把齊全洗回缺項）
  const missing = [prev.missing, ff.missing, recomputedMissing]
    .filter(Array.isArray)
    .sort((a, b) => a.length - b.length)[0] || recomputedMissing;
  const status = fixflowAdvanceStatus(prev.status, ff.status || prev.status || "待處理");
  const messages = mergeMessageLists(prev.messages, ff.allMessages);
  const history = Array.isArray(prev.history) ? [...prev.history] : [];
  const eventLabel = ff.eventLabel
    || (record.type === "fixflow_photo" ? `客戶傳照片（共 ${ff.photoCount || 0} 張）`
    : record.type === "fixflow_status" ? `狀態改為${status}`
    : ff.isNew ? "新案件登記" : "客戶補充資料");
  const lastHist = history[history.length - 1];
  if (!lastHist || lastHist.label !== eventLabel || now - (lastHist.at || 0) > 60000) {
    history.push({ at: record.timestamp || now, label: eventLabel });
  }
  const merged = {
    ...prev,
    leadId,
    customerUserId: prev.customerUserId || ff.customerUserId
      || (record.type !== "fixflow_status" ? record.userId : null) || null,
    status,
    category,
    urgency: (ff.urgency === "high" || prev.urgency === "high") ? "high" : (ff.urgency || prev.urgency || "medium"),
    emergency: Boolean(ff.emergency || prev.emergency),
    info,
    missing,
    messages,
    photoCount: Math.max(ff.photoCount || 0, prev.photoCount || 0),
    createdAt: prev.createdAt || ff.createdAt || record.timestamp || now,
    updatedAt: Math.max(now, prev.updatedAt || 0),
    completeAt: missing.length === 0
      ? (prev.completeAt || record.timestamp || now)
      : (prev.completeAt || null),
    remindCount: Math.max(prev.remindCount || 0, ff.remindCount || 0),
    lastRemindAt: prev.lastRemindAt || null,
    remindFailures: prev.remindFailures || 0,
    emailedStages: prev.emailedStages || [],
    history: history.slice(-30),
    // 旗標 OR 合併（不復活也不被舊紀錄清掉）；真人旗標在已聯絡後清掉
    infoConfirmed: Boolean(prev.infoConfirmed || ff.infoConfirmed),
    maintenanceOptOut: Boolean(prev.maintenanceOptOut || ff.maintenanceOptOut),
    photoOwnerNotified: Boolean(prev.photoOwnerNotified || ff.photoOwnerNotified),
    humanHandoff: status === "待處理"
      ? Boolean(prev.humanHandoff || ff.humanHandoff) && ff.humanHandoff !== false
      : false,
  };
  for (const k of ["humanRequestedAt", "confirmedAt", "correctionAt", "satisfaction",
    "satisfactionAt", "completionNotifiedAt", "contactedAt", "doneAt",
    "maintenanceDueAt", "maintenanceRemindedAt", "maintenanceBookedLeadId",
    "cancelledAt", "humanCooldownAt"]) {
    if (ff[k] !== undefined && ff[k] !== null && ff[k] !== "") merged[k] = ff[k];
    else if (prev[k] !== undefined) merged[k] = prev[k];
  }
  // awaitingCorrection：有較新的確認時間就清掉，否則 OR
  const confAt = Math.max(prev.confirmedAt || 0, ff.confirmedAt || 0);
  const corrAt = Math.max(prev.correctionAt || 0, ff.correctionAt || 0);
  merged.awaitingCorrection = Boolean(prev.awaitingCorrection || ff.awaitingCorrection)
    && !(confAt > 0 && confAt >= corrAt && merged.infoConfirmed && ff.awaitingCorrection === false);
  if (ff.awaitingCorrection === true && corrAt >= confAt) {
    merged.awaitingCorrection = true;
    if (!stale) merged.infoConfirmed = false; // 客人明說要修改，確認失效
  }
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
  const listedNames = await listKvKeys(env, { prefix: "fixflow:case:" }).catch(() => []);
  for (const name of listedNames) {
    if (!name.startsWith("fixflow:case:")) continue;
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
        try {
          const c = JSON.parse(r.data);
          // D1 舊值不蓋 KV 新值：狀態/旗標/messages 合併（事故：已完成被 D1 洗回）
          if (c.leadId) byId.set(c.leadId, byId.has(c.leadId) ? mergeFixflowCasePair(byId.get(c.leadId), c) : c);
        } catch { /* 跳過 */ }
      }
    } catch { /* D1 掛了用 KV */ }
  }
  return [...byId.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

// 清除 FixFlow 測試案件記錄（2026-12-28 使用者確認）：只刪案件/佇列/診斷/
// 序號等記錄狀態，保留老闆綁定、店家電話、案件表/官網連結、案件頁 token、
// 圖文選單 id 與一般管家佇列。未知 fixflow:* key 一律保留並回報，避免誤刪設定。
export const FIXFLOW_PRESERVED_KEYS = [
  FIXFLOW_OWNER_KEY, FIXFLOW_OWNER_GROUP_KEY, FIXFLOW_OWNER_MODE_KEY,
  FIXFLOW_SHOP_PHONE_KEY,
  FIXFLOW_SHEET_URL_KEY,
  FIXFLOW_WEBSITE_URL_KEY,
  FIXFLOW_CASES_URL_KEY,
  FIXFLOW_CASES_TOKEN_KEY, FIXFLOW_SHOP_CONFIG_KEY,
  "fixflow:richMenuId", FIXFLOW_PAUSED_KEY,
];

const FIXFLOW_RECORD_KEY_PREFIXES = [
  "fixflow:case:",
  "fixflow:maintain:",
  "fixflow:open:",
  "fixflow:last:",
  "fixflow:pending-photos:",
  "fixflow:seen:",
  "fixflow:seq:",
  "fixflow:daily:",
  "fixflow:pending-location:",
  "fixflow:human:",
  "fixflow:maintain-optout:",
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
    kvMaintenance: 0,
    kvOpen: 0,
    kvLast: 0,
    kvPendingPhotos: 0,
    kvSeen: 0,
    kvSeq: 0,
    kvDaily: 0,
    kvOtherRecords: 0,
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
    ["fixflow:maintain:", "kvMaintenance"],
    ["fixflow:open:", "kvOpen"],
    ["fixflow:last:", "kvLast"],
    ["fixflow:pending-photos:", "kvPendingPhotos"],
    ["fixflow:seen:", "kvSeen"],
    ["fixflow:seq:", "kvSeq"],
    ["fixflow:daily:", "kvDaily"],
    ["fixflow:pending-location:", "kvOtherRecords"],
    ["fixflow:human:", "kvOtherRecords"],
    ["fixflow:maintain-optout:", "kvOtherRecords"],
  ];
  for (const name of beforeNames) {
    if (preserved.has(name)) continue;
    if (name === FIXFLOW_DIAG_KEY || name === "fixflow:ownerBindCode" || name === "fixflow:ownerBindCodeAttempts") {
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
// Detailed 版回錯誤類型（不含 key）供 /fixflow/ai-test 診斷驗證。
export async function aiPolishSummaryDetailed(fetchImpl, env, caseInfo) {
  const key = env.FIXFLOW_AI_API_KEY;
  if (!key) return { ok: false, errorType: "not_configured", httpStatus: null, model: null };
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
    if (!res || !res.ok) {
      const status = res ? res.status : null;
      const errorType = status === 401 || status === 403 ? "auth_rejected"
        : status === 404 ? "model_or_endpoint_not_found"
        : status === 429 ? "rate_limited"
        : status >= 500 ? "provider_server_error" : "http_error";
      return { ok: false, errorType, httpStatus: status, model };
    }
    const body = await res.json().catch(() => null);
    const text = body && body.choices && body.choices[0] && body.choices[0].message
      ? body.choices[0].message.content : "";
    const m = String(text || "").match(/\{[\s\S]*\}/);
    if (!m) return { ok: false, errorType: "unparsable_response", httpStatus: res.status, model };
    const parsed = JSON.parse(m[0]);
    if (!parsed.summary) return { ok: false, errorType: "empty_summary", httpStatus: res.status, model };
    const allowed = new Set([
      ...(SHOP_CONFIG.categories || []).map((c) => c.name),
      SHOP_CONFIG.defaultCategory, SHOP_CONFIG.maintenanceCategory,
      SHOP_CONFIG.emergency && SHOP_CONFIG.emergency.category,
    ].filter(Boolean));
    return { ok: true, summary: String(parsed.summary).slice(0, 300),
      category: allowed.has(parsed.category) ? parsed.category : null,
      httpStatus: res.status, model };
  } catch (e) {
    const errorType = e && e.message === "ai timeout" ? "timeout" : "network_or_parse_error";
    return { ok: false, errorType, httpStatus: null, model };
  } finally {
    clearTimeout(timer);
  }
}

export async function aiPolishSummary(fetchImpl, env, caseInfo) {
  const r = await aiPolishSummaryDetailed(fetchImpl, env, caseInfo);
  return r.ok ? { summary: r.summary, category: r.category } : null;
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
function fixflowSyncHash(record) {
  const ff = { ...(record.fixflow || {}) };
  for (const k of ["delivery", "replyDelivered", "ownerNotified", "ownerDeliveredTargets",
    "ownerFailedTargets", "redeliverAttempts", "lastRedeliverAt", "syncedAt", "syncHash"]) delete ff[k];
  const text = JSON.stringify({ type: record.type, userId: record.userId, ff });
  let h = 0;
  for (let i = 0; i < text.length; i++) h = ((h << 5) - h + text.charCodeAt(i)) | 0;
  return String(h);
}
export async function syncFixflowRecord(env, fetchImpl, key, record, now = Date.now(), opts = {}) {
  if (!record || !["fixflow", "fixflow_photo", "fixflow_status"].includes(record.type)) {
    return { synced: false, acked: false };
  }
  const leadId = record.fixflow && record.fixflow.leadId;
  if (!leadId) return { synced: false, acked: false };
  // 已處理標記（事故：cron 每輪重跑 AI 摘要燒額度）：內容未變直接跳過，
  // 只在投遞完成時 ack。
  const syncHash = fixflowSyncHash(record);
  if (record.fixflow.syncHash === syncHash && record.fixflow.syncedAt) {
    const deliveryDone = opts.ack !== false && (record.type !== "fixflow"
      || record.fixflow.delivery === "delivered");
    let acked = false;
    if (deliveryDone && key) { await env.QUEUE.delete(key).catch(() => {}); acked = true; }
    return { synced: true, acked, leadId, skipped: "already-synced" };
  }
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
  // 寫已處理標記回佇列紀錄（未 ack 時下一輪不重跑 AI/寄信）
  if (key) {
    const currentRaw = await env.QUEUE.get(key).catch(() => null);
    if (currentRaw != null) {
      let current = record;
      try { current = JSON.parse(currentRaw); } catch { /* 用原紀錄 */ }
      await env.QUEUE.put(key, JSON.stringify({
        ...current, fixflow: { ...(current.fixflow || {}), syncedAt: now, syncHash },
      }), { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {});
    }
  }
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
  const listed = listedKeys || (await listKvKeys(env).catch(() => [])).map((name) => ({ name }));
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

// 案件統整頁（老闆用，token 連結授權）：頂部統計、狀態/分類/日期篩選、
// 搜尋、卡片/表格切換、逾期紅字、CSV 匯出、頁內改狀態/撥號/導航。
export function fixflowCaseOverdue(c, now = Date.now()) {
  if (!c || c.status !== "待處理") return false;
  const base = c.emergency ? (c.createdAt || 0) : (c.completeAt || c.createdAt || 0);
  const cfg = fixflowReminderConfig();
  const limit = c.emergency ? cfg.emergencyMs : cfg.afterMs;
  return base > 0 && now - base > limit;
}
export function fixflowFilterCases(cases, { status = "", category = "", range = "", q = "", now = Date.now() } = {}) {
  const tp = new Date(now + 8 * 3600e3);
  const dayStart = Date.UTC(tp.getUTCFullYear(), tp.getUTCMonth(), tp.getUTCDate()) - 8 * 3600e3;
  const from = range === "today" ? dayStart
    : range === "week" ? dayStart - 6 * 86400e3
    : range === "month" ? dayStart - 29 * 86400e3 : 0;
  return cases.filter((c) => {
    if (status && c.status !== status) return false;
    if (category && c.category !== category) return false;
    if (from && (c.createdAt || 0) < from) return false;
    if (q) {
      const i = c.info || {};
      const hay = [c.leadId, c.category, c.summary, i.company, i.contactName, i.phone,
        i.area, i.address, i.symptom].join(" ");
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}
export function fixflowCasesCsv(cases) {
  const esc = (v) => { let t = String(v ?? ""); if (/^[=+\-@\t\r]/.test(t)) t = "'" + t; return `"${t.replace(/"/g, '""')}"`; };
  const rows = [["案件編號", "時間", "分類", "急迫度", "姓名/公司", "電話", "地址", "故障/需求", "方便時間", "狀態", "照片張數", "資訊確認", "滿意度", "真人接手", "摘要"]];
  for (const c of cases) {
    const i = c.info || {};
    rows.push([c.leadId, taipeiTimeText(c.createdAt), c.category || "",
      c.emergency ? "緊急" : c.urgency === "high" ? "高" : "中",
      i.company || i.contactName || "", i.phone || "", fixflowDisplayAddress(i),
      [i.doorType, i.symptom].filter(Boolean).join(" "), i.preferredTime || "",
      c.status || "待處理", c.photoCount || 0,
      c.infoConfirmed ? "已確認" : "", c.satisfaction ? (FIXFLOW_SATISFACTION[c.satisfaction] || c.satisfaction) : "",
      c.humanHandoff ? "是" : "", c.summary || fixflowRuleSummary(c)]);
  }
  return "﻿" + rows.map((r) => r.map(esc).join(",")).join("\r\n");
}
export function fixflowCasesPage(cases, { status = "", category = "", range = "", q = "", view = "", token = "", now = Date.now() } = {}) {
  const filtered = fixflowFilterCases(cases, { status, category, range, q, now });
  const tp = new Date(now + 8 * 3600e3);
  const dayStart = Date.UTC(tp.getUTCFullYear(), tp.getUTCMonth(), tp.getUTCDate()) - 8 * 3600e3;
  const stats = [
    ["今日新案", cases.filter((c) => (c.createdAt || 0) >= dayStart).length, "#1F3A4D"],
    ["待處理", cases.filter((c) => c.status === "待處理").length, "#A85B2A"],
    ["已聯絡", cases.filter((c) => c.status === "已聯絡").length, "#2F4858"],
    ["已完成", cases.filter((c) => c.status === "已完成").length, "#2E6B5E"],
    ["緊急", cases.filter((c) => c.emergency).length, "#B03A3A"],
  ];
  const qs = (extra) => {
    const params = new URLSearchParams({ key: token });
    for (const [k, v] of Object.entries({ status, category, range, q, view, ...extra })) {
      if (v) params.set(k, v);
    }
    return `/fixflow/cases?${params.toString()}`;
  };
  const chip = (label, key, value) =>
    `<a class="chip${({ status, category, range, view })[key] === value ? " on" : ""}" href="${escapeHtml(qs({ [key]: value }))}">${label}</a>`;
  const categories = [...new Set(cases.map((c) => c.category).filter(Boolean))];
  const statusColor = { "待處理": "#A85B2A", "已聯絡": "#2F4858", "已完成": "#2E6B5E", "已關閉": "#8A99A3", "已取消": "#8A99A3" };
  const statusForm = (c) => (c.status === "已完成" && c.completionNotifiedAt) || c.status === "已關閉" || c.status === "已取消" ? "" :
    `<form class="stform" method="post" action="/fixflow/cases/status?key=${encodeURIComponent(token)}">
      <input type="hidden" name="leadId" value="${escapeHtml(c.leadId)}">
      ${c.status === "待處理" ? `<button name="status" value="已聯絡">✅ 已聯絡</button>` : ""}
      <button name="status" value="已完成" class="done">✔ 已完成</button></form>`;
  const nav = (i) => {
    const addr = fixflowDisplayAddress(i);
    return addr ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(addr)}` : "";
  };
  const cards = filtered.map((c) => {
    const i = c.info || {}; const tel = telUri(i.phone); const overdue = fixflowCaseOverdue(c, now);
    const hist = (c.history || []).slice(-5).map((h) =>
      `<div class="hist">${escapeHtml(taipeiTimeText(h.at))}　${escapeHtml(h.label)}</div>`).join("");
    return `<section class="card${overdue ? " overdue" : ""}">
      <div class="row"><span class="lead">${escapeHtml(c.leadId)}</span>
      <span class="badge" style="background:${statusColor[c.status] || "#666"}">${escapeHtml(c.status || "待處理")}</span></div>
      <div class="cat">${escapeHtml(c.category || "")}${c.emergency ? "　🚨緊急" : c.urgency === "high" ? "　🔴急" : ""}　<span class="time">${escapeHtml(taipeiTimeText(c.createdAt))}</span></div>
      ${overdue ? `<div class="over">⏰ 逾期未聯絡，請盡快處理</div>` : ""}
      <p class="summary">${escapeHtml(c.summary || fixflowRuleSummary(c))}</p>
      ${(i.company || i.contactName) ? `<div class="line">👤 ${escapeHtml(i.company || i.contactName)}</div>` : ""}
      ${(i.address || i.area) ? `<div class="line">📍 <a href="${escapeHtml(nav(i))}" target="_blank" rel="noopener">${escapeHtml(fixflowDisplayAddress(i))}（導航）</a></div>` : ""}
      ${i.preferredTime ? `<div class="line">🕐 ${escapeHtml(i.preferredTime)}</div>` : ""}
      ${(c.photoCount || 0) > 0 ? `<div class="line">📷 照片 ${c.photoCount} 張（在 LINE 對話裡）</div>` : ""}
      ${c.humanHandoff ? `<div class="over">🙋 客人要求真人接手</div>` : ""}
      ${c.infoConfirmed ? `<div class="line">✅ 資訊已確認</div>` : ""}
      ${c.satisfaction ? `<div class="line">滿意度：${escapeHtml(FIXFLOW_SATISFACTION[c.satisfaction] || c.satisfaction)}</div>` : ""}
      ${tel ? `<a class="call" href="${tel}">📞 ${escapeHtml(i.phone)}</a>` : ""}
      ${statusForm(c)}
      ${hist ? `<details><summary>歷程</summary>${hist}</details>` : ""}
    </section>`;
  }).join("");
  const rows = filtered.map((c) => {
    const i = c.info || {}; const tel = telUri(i.phone); const overdue = fixflowCaseOverdue(c, now);
    return `<tr class="${overdue ? "overdue" : ""}">
      <td class="lead2">${escapeHtml(c.leadId)}<br><span class="time">${escapeHtml(taipeiTimeText(c.createdAt))}</span></td>
      <td>${escapeHtml(c.category || "")}${c.emergency ? "<br>🚨緊急" : ""}</td>
      <td>${escapeHtml(i.company || i.contactName || "")}</td>
      <td>${tel ? `<a href="${tel}">${escapeHtml(i.phone)}</a>` : ""}</td>
      <td>${(i.address || i.area) ? `<a href="${escapeHtml(nav(i))}" target="_blank" rel="noopener">${escapeHtml(fixflowDisplayAddress(i))}</a>` : ""}</td>
      <td>${escapeHtml([i.doorType, i.symptom].filter(Boolean).join(" "))}${c.humanHandoff ? "<br>🙋真人接手" : ""}${c.infoConfirmed ? "<br>✅資訊已確認" : ""}${c.satisfaction ? `<br>滿意度 ${escapeHtml(FIXFLOW_SATISFACTION[c.satisfaction] || c.satisfaction)}` : ""}</td>
      <td><span class="badge" style="background:${statusColor[c.status] || "#666"}">${escapeHtml(c.status || "待處理")}</span>
      ${overdue ? `<div class="over">⏰逾期</div>` : ""}${statusForm(c)}</td></tr>`;
  }).join("");
  const csvHref = qs({}).replace("/fixflow/cases?", "/fixflow/cases.csv?");
  return `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>FixFlow 案件統整</title><style>
*{box-sizing:border-box}body{margin:0;font-family:-apple-system,"PingFang TC","Microsoft JhengHei",sans-serif;background:#F5F7FA;color:#1C2B36}
header{background:#1F3A4D;color:#fff;padding:18px 16px}h1{margin:0;font-size:28px}
.sub{font-size:16px;opacity:.92;margin-top:4px}
.stats{display:grid;grid-template-columns:repeat(5,1fr);gap:10px;padding:14px 16px 0}
.stat{background:#fff;border-radius:14px;padding:12px 6px;text-align:center;box-shadow:0 2px 8px rgba(0,0,0,.05)}
.stat b{display:block;font-size:30px}.stat span{font-size:15px;color:#5A6B78;font-weight:700}
.bar{padding:12px 16px 0;display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.bar .lbl{font-size:16px;font-weight:800;color:#5A6B78}
.chip{font-size:17px;font-weight:700;padding:9px 16px;border-radius:999px;background:#fff;color:#333;text-decoration:none;border:2px solid #DCE3EA}
.chip.on{background:#2E6B5E;color:#fff;border-color:#2E6B5E}
form.search{padding:12px 16px;display:flex;gap:10px}
input{flex:1;font-size:19px;padding:13px;border:2px solid #DCE3EA;border-radius:14px;min-width:0}
button{font-size:18px;font-weight:700;padding:12px 20px;border:0;border-radius:14px;background:#1F3A4D;color:#fff;cursor:pointer}
.csv{background:#2E6B5E;color:#fff;font-weight:800;font-size:18px;padding:13px 20px;border-radius:14px;text-decoration:none;white-space:nowrap}
main{padding:4px 16px 32px}
.cards{display:grid;gap:14px}
.card{background:#fff;border-radius:18px;padding:18px;box-shadow:0 2px 10px rgba(0,0,0,.06)}
.card.overdue{border:3px solid #B03A3A}
.row{display:flex;justify-content:space-between;align-items:center;gap:10px}
.lead{font-size:24px;font-weight:800;word-break:break-all}
.badge{color:#fff;font-size:16px;font-weight:700;padding:6px 14px;border-radius:999px;white-space:nowrap}
.cat{font-size:19px;font-weight:700;margin-top:8px}.time{color:#7A8A96;font-weight:400;font-size:15px}
.summary{font-size:18px;line-height:1.55;margin:10px 0}
.line{font-size:18px;margin-top:6px}.line a{color:#1F3A4D}
.over{color:#B03A3A;font-weight:800;font-size:18px;margin-top:8px}
.call{display:block;margin-top:14px;background:#2E6B5E;color:#fff;text-align:center;font-size:22px;font-weight:800;padding:15px;border-radius:14px;text-decoration:none}
.stform{display:flex;gap:10px;margin-top:10px}.stform button{flex:1;background:#2F4858;padding:13px}
.stform button.done{background:#E7EEF2;color:#1F3A4D}
details{margin-top:12px;font-size:16px;color:#555}summary{font-size:17px;font-weight:700;cursor:pointer}
.hist{margin-top:6px}.empty{font-size:20px;text-align:center;color:#777;padding:40px 0}
.tblwrap{overflow-x:auto;background:#fff;border-radius:16px;box-shadow:0 2px 10px rgba(0,0,0,.06)}
table{border-collapse:collapse;width:100%;min-width:900px;font-size:17px}
th{background:#1F3A4D;color:#fff;text-align:left;padding:13px}
td{padding:13px;border-top:1px solid #E7EEF2;vertical-align:top}
tr.overdue td{background:#FDF0F0}.lead2{font-weight:800}
td a{color:#1F3A4D;font-weight:700}
td .stform{flex-direction:column}td .stform button{padding:9px;font-size:16px}
@media(max-width:640px){.stats{grid-template-columns:repeat(3,1fr)}}
</style></head><body>
<header><h1>📋 FixFlow 案件統整</h1><div class="sub">顯示 ${filtered.length} 件（全部 ${cases.length} 件）</div></header>
<section class="stats">${stats.map(([l, n, col]) => `<div class="stat"><b style="color:${col}">${n}</b><span>${l}</span></div>`).join("")}</section>
<nav class="bar"><span class="lbl">狀態</span>${chip("全部", "status", "")}${chip("待處理", "status", "待處理")}${chip("已聯絡", "status", "已聯絡")}${chip("已完成", "status", "已完成")}</nav>
<nav class="bar"><span class="lbl">分類</span>${chip("全部", "category", "")}${categories.map((c) => chip(escapeHtml(c), "category", c)).join("")}</nav>
<nav class="bar"><span class="lbl">日期</span>${chip("全部", "range", "")}${chip("今天", "range", "today")}${chip("本週", "range", "week")}${chip("本月", "range", "month")}
<span class="lbl">檢視</span>${chip("卡片", "view", "card")}${chip("表格", "view", "table")}</nav>
<form class="search" method="get" action="/fixflow/cases">
<input type="hidden" name="key" value="${escapeHtml(token)}">
${status ? `<input type="hidden" name="status" value="${escapeHtml(status)}">` : ""}
${category ? `<input type="hidden" name="category" value="${escapeHtml(category)}">` : ""}
${range ? `<input type="hidden" name="range" value="${escapeHtml(range)}">` : ""}
${view ? `<input type="hidden" name="view" value="${escapeHtml(view)}">` : ""}
<input name="q" value="${escapeHtml(q)}" placeholder="搜尋電話 / 公司 / 姓名 / 編號 / 地址">
<button type="submit">搜尋</button><a class="csv" href="${escapeHtml(csvHref)}">⬇ CSV</a></form>
<main>${filtered.length
    ? (view === "table"
      ? `<div class="tblwrap"><table><thead><tr><th>編號/時間</th><th>分類</th><th>姓名/公司</th><th>電話</th><th>地址</th><th>故障/需求</th><th>狀態</th></tr></thead><tbody>${rows}</tbody></table></div>`
      : `<div class="cards">${cards}</div>`)
    : '<div class="empty">沒有符合的案件</div>'}</main>
</body></html>`;
}

// ---------- FixFlow 逾時提醒＋每日彙總（cron 每 5 分鐘） ----------
// 純腳本掃 KV 案件索引，不喚醒 AI。KV 成本：list 288/日（免費 1,000/日，
// 加上 poller full 自我修復約 288/日仍在額度內），案件 get 只在有索引時。
export function fixflowInContactHours(now = Date.now()) {
  const cfg = fixflowFeature("contactHours");
  if (cfg.enabled === false) return true;
  const openHour = Number.isFinite(cfg.openHour) ? cfg.openHour : 9;
  const closeHour = Number.isFinite(cfg.closeHour) ? cfg.closeHour : 18;
  const closed = Array.isArray(cfg.closedWeekdays) ? cfg.closedWeekdays : [0];
  const tp = new Date(now + 8 * 3600e3);
  return !closed.includes(tp.getUTCDay()) && tp.getUTCHours() >= openHour && tp.getUTCHours() < closeHour;
}
export async function handleScheduled(env, fetchImpl = fetch, now = Date.now(), opts = {}) {
  const result = { checked: 0, reminded: [], dailySent: false, unhandled: 0, dryRun: Boolean(opts.dryRun),
    maintenanceReminded: [], maintenanceDue: [], paused: false };
  // FF 暫停：cron 整段不跑——不推逾時/彙總/保養、不掃案件，連 KV list 都省
  // （288 次/日）。佇列 FF 紀錄不 ack、不刪，恢復後 cron 再同步。
  if (await fixflowPaused(env)) { result.paused = true; return result; }
  // 後台獨立化：cron 先把佇列 FixFlow 紀錄同步進案件紀錄並 ack（不靠 Muse），
  // 再掃案件索引做逾時提醒/每日彙總。一次 list 全用，省 KV list 額度。
  const allNames = await listKvKeys(env).catch(() => []);
  const allListed = { keys: allNames.map((name) => ({ name })) };
  if (!opts.dryRun) {
    result.sync = await syncFixflowQueue(env, fetchImpl, now, allListed.keys)
      .catch(() => ({ synced: 0, acked: 0 }));
  }
  const [ownerConfig, sheetUrlRaw, casesUrlRaw] = await Promise.all([
    loadOwnerConfig(env),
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

  // 保養提醒（2026-12-28 使用者定）：完工後依設定天數推播客人 1 則，
  // fixflow:maintain:<leadId> 索引去重；客人拒絕後不再提醒；
  // 只在營業時間推（forceMaintenance 可略過，給驗證用）。
  if (fixflowFeatureOn("maintenanceReminder")) {
    const inHours = fixflowInContactHours(now);
    for (const { name } of allListed.keys || []) {
      if (!name.startsWith("fixflow:maintain:")) continue;
      const raw = await env.QUEUE.get(name).catch(() => null);
      if (!raw) continue;
      let m; try { m = JSON.parse(raw); } catch { continue; }
      if (!m || !m.leadId || !m.customerUserId || m.optOut || m.remindedAt || m.bookedLeadId) continue;
      // 全域拒絕（per-user）：之後所有案件都不再排/推保養
      const globalOptOut = await env.QUEUE.get(`fixflow:maintain-optout:${m.customerUserId}`).catch(() => null);
      if (globalOptOut) continue;
      if ((m.failures || 0) >= 3) continue;
      if ((m.dueAt || 0) > now) continue;
      result.maintenanceDue.push(m.leadId);
      if (opts.dryRun || (!inHours && !opts.forceMaintenance)) continue;
      const days = Number(fixflowFeature("maintenanceReminder").days) || 180;
      const card = fixflowMaintenanceCard({ leadId: m.leadId, info: m.info || {}, days });
      const pushResult = await sendPushMessagesDetailed(fetchImpl, env, m.customerUserId, [card], card.altText);
      const updated = pushResult.ok
        ? { ...m, remindedAt: now }
        : { ...m, failures: (m.failures || 0) + 1 };
      await env.QUEUE.put(name, JSON.stringify(updated), {
        expirationTtl: (days + 90) * 86400,
      }).catch(() => {});
      if (pushResult.ok) result.maintenanceReminded.push(m.leadId);
      await appendDiag(env, {
        ts: new Date(now).toISOString(), leadId: m.leadId, maintenanceReminder: true,
        customerPush: { ok: pushResult.ok, status: pushResult.status, error: pushResult.error, attempts: pushResult.attempts },
      });
    }
  }
  if (!resolveOwnerTargets({ ...ownerConfig, stage: "reminder" }).length) return result;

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
    const allTargets = resolveOwnerTargets({ ...ownerConfig, stage: "reminder" });
    const prevDelivered = (caseInfo.remindDelivered && caseInfo.remindDelivered.nth === nth)
      ? (caseInfo.remindDelivered.targets || []) : [];
    const pendingTargets = allTargets.filter((t) => !prevDelivered.includes(t.to));
    const pushPairs = await Promise.all(pendingTargets.map(async (t) => ({
      target: t, result: await sendPushMessagesDetailed(fetchImpl, env, t.to, [card], altText),
    })));
    const pushResults = pushPairs.map((x) => x.result);
    const deliveredNow = [...prevDelivered, ...pushPairs.filter((x) => x.result.ok).map((x) => x.target.to)];
    const allDelivered = allTargets.every((t) => deliveredNow.includes(t.to));
    const pushResult = allDelivered
      ? { ok: true, status: 200, error: "", attempts: pushResults.reduce((n, r) => n + (r.attempts || 0), 0) }
      : { ...(pushResults.find((r) => !r.ok) || {}), attempts: pushResults.reduce((n, r) => n + (r.attempts || 0), 0) };
    const updated = pushResult.ok
      ? { ...caseInfo, remindCount: nth, lastRemindAt: now, remindFailures: 0, remindDelivered: null }
      : { ...caseInfo, remindFailures: (caseInfo.remindFailures || 0) + 1,
          remindDelivered: { nth, targets: deliveredNow } };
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
  const inWindow = tp.hour === FIXFLOW_MODULE.dailySummaryHourTaipei;
  if ((inWindow || opts.forceDaily) && !opts.dryRun) {
    const dailyKey = `fixflow:daily:${tp.stamp}`;
    let dailyState = null;
    if (!opts.forceDaily) {
      const raw = await env.QUEUE.get(dailyKey).catch(() => null);
      if (raw) { try { dailyState = JSON.parse(raw); } catch { dailyState = { done: true }; } }
    }
    if (!dailyState || !dailyState.done) {
      if (unhandled.length > 0) {
        const text = fixflowDailySummaryText(unhandled, sheetUrl || "");
        const allTargets = resolveOwnerTargets({ ...ownerConfig, stage: "daily" });
        const prevDelivered = (dailyState && dailyState.sentTargets) || [];
        const pendingTargets = allTargets.filter((t) => !prevDelivered.includes(t.to));
        const dailyPairs = await Promise.all(pendingTargets.map(async (t) => ({
          target: t, result: await sendPushDetailed(fetchImpl, env, t.to, text),
        })));
        const dailyResults = dailyPairs.map((x) => x.result);
        const sentTargets = [...prevDelivered, ...dailyPairs.filter((x) => x.result.ok).map((x) => x.target.to)];
        const allDelivered = allTargets.every((t) => sentTargets.includes(t.to));
        const pushResult = allDelivered
          ? { ok: true, status: 200, error: "", attempts: dailyResults.reduce((n, r) => n + (r.attempts || 0), 0) }
          : { ...(dailyResults.find((r) => !r.ok) || {}), attempts: dailyResults.reduce((n, r) => n + (r.attempts || 0), 0) };
        result.dailySent = pushResult.ok;
        // 部分失敗只記已送目標，下一輪只補失敗的（不刪去重重推全部）
        await env.QUEUE.put(dailyKey, JSON.stringify({
          done: allDelivered, sentTargets, at: now,
        }), { expirationTtl: 2 * QUEUE_TTL_SECONDS }).catch(() => {});
        await appendDiag(env, {
          ts: new Date(now).toISOString(), dailySummary: unhandled.length,
          ownerPush: { ok: pushResult.ok, status: pushResult.status, error: pushResult.error, attempts: pushResult.attempts },
        });
      } else {
        await env.QUEUE.put(dailyKey, JSON.stringify({ done: true, sentTargets: [], at: now }),
          { expirationTtl: 2 * QUEUE_TTL_SECONDS }).catch(() => {});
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
  const phone = shopPhone || SHOP_CONFIG.shop.phone || "";
  const website = validWebsiteUrl(websiteUrl) || validWebsiteUrl(SHOP_CONFIG.shop.websiteProductUrl) || "";
  const actions = (SHOP_CONFIG.menu.cells || []).slice(0, 6).map((cell) => {
    if (cell.action === "website") {
      // 未設定官網：不連示範站，改訊息提示（交付把關）
      return website ? { type: "uri", label: cell.label, uri: website }
        : { type: "message", label: cell.label, text: "公司介紹" };
    }
    if (cell.action === "phone") {
      const uri = telUri(phone);
      return uri ? { type: "uri", label: cell.label, uri }
        : { type: "message", label: cell.label, text: "聯絡店家" };
    }
    if (cell.action === "troubleshoot") {
      return { type: "postback", label: cell.label, data: "action=fixflow_troubleshoot", displayText: cell.label };
    }
    return { type: "message", label: cell.label, text: cell.text || cell.label };
  });
  return {
    size: { width: 2500, height: 1686 },
    selected: true,
    name: SHOP_CONFIG.menu.name,
    chatBarText: SHOP_CONFIG.menu.chatBarText,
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
  "功能": "我可以幫你：\n・提醒：打「明天早上8點提醒我出門」\n・查詢：打「查清單」看交代過的事\n・取消：打「取消剛才的提醒」\n・傳照片/位置給我也可以，我會記下來處理\n・說明：打「說明」看用法\n其他事直接打字交代就好，我會記下來處理。",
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
  if (!["done", "snooze", "fixflow_contacted", "fixflow_done", "fixflow_photo", "fixflow_troubleshoot",
    "fixflow_confirm_ok", "fixflow_confirm_edit", "fixflow_rate",
    "fixflow_maintain_book", "fixflow_maintain_optout"].includes(action)) return null;
  const value = (params.get("value") || "").slice(0, 16);
  return { action, id: (params.get("id") || "").slice(0, 64), ...(value ? { value } : {}) };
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

async function sendReplyMessagesDetailed(fetchImpl, env, replyToken, messages, fallbackText) {
  if (!replyToken || !env.LINE_CHANNEL_ACCESS_TOKEN) {
    return { ok: false, status: 0, error: "no replyToken/token", attempts: 0 };
  }
  const first = await lineApi(fetchImpl, env, LINE_REPLY_URL, { replyToken, messages });
  if (first.ok) return { ...first, attempts: 1 };
  if (first.status === 400 && /quick|flex/i.test(first.error || "") && !/reply token/i.test(first.error || "") && fallbackText) {
    const second = await lineApi(fetchImpl, env, LINE_REPLY_URL, {
      replyToken, messages: [{ type: "text", text: fallbackText }],
    });
    return { ...second, attempts: 2 };
  }
  return { ...first, attempts: 1 };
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

// ---------- 助理回覆六項：狀態更新/完工推播/保養排程 ----------
// 同步更新案件索引＋open/last 旗標（確認/評分/真人/完工共用），回更新後案件
export async function updateFixflowCaseFlags(env, leadId, patch, customerUserId = null) {
  let caseInfo = null;
  try { caseInfo = JSON.parse((await env.QUEUE.get(`fixflow:case:${leadId}`)) || "null"); } catch { caseInfo = null; }
  const uid = customerUserId || (caseInfo && caseInfo.customerUserId) || null;
  if (caseInfo) {
    const safePatch = { ...patch };
    if (safePatch.status
        && fixflowStatusRank(safePatch.status) < fixflowStatusRank(caseInfo.status)) {
      delete safePatch.status;
    }
    caseInfo = { ...caseInfo, ...safePatch, updatedAt: Date.now() };
    await env.QUEUE.put(`fixflow:case:${leadId}`, JSON.stringify(caseInfo), {
      expirationTtl: FIXFLOW_RECORD_TTL_SECONDS,
    }).catch(() => {});
  }
  if (uid) {
    for (const k of [`fixflow:open:${uid}`, `fixflow:last:${uid}`]) {
      let o = null;
      try { o = JSON.parse((await env.QUEUE.get(k)) || "null"); } catch { o = null; }
      if (o && o.leadId === leadId) {
        await env.QUEUE.put(k, JSON.stringify({ ...o, ...patch }), {
          expirationTtl: QUEUE_TTL_SECONDS,
        }).catch(() => {});
      }
    }
  }
  return caseInfo;
}

// 完工推播客人 1 則（扣額度）；已推過不重推。回 push 結果
export async function pushFixflowCompletion(fetchImpl, env, caseInfo, shopPhone = "") {
  if (!fixflowFeatureOn("completionReport")) return { ok: false, status: 0, error: "feature-off", attempts: 0 };
  if (!caseInfo || !caseInfo.customerUserId) return { ok: false, status: 0, error: "no-customer", attempts: 0 };
  if (caseInfo.completionNotifiedAt) return { ok: true, status: 200, error: "already-notified", attempts: 0 };
  const card = fixflowCompletionCard({
    leadId: caseInfo.leadId, category: caseInfo.category || "",
    info: caseInfo.info || {}, shopPhone,
  });
  const result = await sendPushMessagesDetailed(fetchImpl, env, caseInfo.customerUserId, [card], card.altText);
  await appendDiag(env, {
    ts: new Date().toISOString(), leadId: caseInfo.leadId, completionReport: true,
    customerPush: { ok: result.ok, status: result.status, error: result.error, attempts: result.attempts },
  });
  return result;
}

// 完工後排保養提醒索引（cron 掃 fixflow:maintain:，TTL 蓋過提醒天數）
export async function scheduleFixflowMaintenance(env, caseInfo, doneAt = Date.now()) {
  if (!fixflowFeatureOn("maintenanceReminder")) return null;
  if (!caseInfo || !caseInfo.leadId || !caseInfo.customerUserId) return null;
  if (caseInfo.maintenanceOptOut) return null;
  const globalOptOut = await env.QUEUE.get(
    `fixflow:maintain-optout:${caseInfo.customerUserId}`).catch(() => null);
  if (globalOptOut) return null;
  const days = Number(fixflowFeature("maintenanceReminder").days) || 180;
  const record = {
    leadId: caseInfo.leadId, customerUserId: caseInfo.customerUserId,
    info: caseInfo.info || {}, category: caseInfo.category || "",
    doneAt, dueAt: doneAt + days * 86400e3,
    optOut: false, remindedAt: null, failures: 0,
  };
  await env.QUEUE.put(`fixflow:maintain:${caseInfo.leadId}`, JSON.stringify(record), {
    expirationTtl: (days + 90) * 86400,
  }).catch(() => {});
  return record;
}

// 綁定碼驗證：錯誤 5 次作廢（事故：6 位數碼可無限猜）
export async function verifyOwnerBindCode(env, code) {
  const stored = await env.QUEUE.get(FIXFLOW_OWNER_BIND_CODE_KEY).catch(() => null);
  if (!stored) return false;
  if (code && timingSafeEqual(String(code), stored)) {
    await Promise.all([
      env.QUEUE.delete(FIXFLOW_OWNER_BIND_CODE_KEY).catch(() => {}),
      env.QUEUE.delete("fixflow:ownerBindCodeAttempts").catch(() => {}),
    ]);
    return true;
  }
  const attempts = (parseInt((await env.QUEUE.get("fixflow:ownerBindCodeAttempts")
    .catch(() => null)) || "0", 10) || 0) + 1;
  if (attempts >= 5) {
    await Promise.all([
      env.QUEUE.delete(FIXFLOW_OWNER_BIND_CODE_KEY).catch(() => {}),
      env.QUEUE.delete("fixflow:ownerBindCodeAttempts").catch(() => {}),
    ]);
  } else {
    await env.QUEUE.put("fixflow:ownerBindCodeAttempts", String(attempts),
      { expirationTtl: 600 }).catch(() => {});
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
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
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
  await loadShopConfig(env, path === "/fixflow/status" || path === "/fixflow/shop-config").catch(() => {});

  if (path === "/health" && request.method === "GET") {
    return jsonResponse({ ok: true, fixflow: FIXFLOW_MODULE.version,
      fixflowPaused: await fixflowPaused(env) });
  }

  // FF 模組暫停/恢復（Bearer，可逆）：旗標先落地生效，圖文選單預設跟著
  // 取消/重掛（只取消預設、不刪選單本身，id 留在 fixflow:richMenuId）。
  // 選單 API 失敗回報 richMenu.ok=false，旗標仍生效，不假裝全成功。
  if (path === "/fixflow/pause" && (request.method === "GET" || request.method === "POST")) {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    if (request.method === "GET") {
      return jsonResponse({ ok: true, paused: await fixflowPaused(env) });
    }
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: "invalid json" }, 400); }
    if (typeof body.paused !== "boolean") {
      return jsonResponse({ error: "paused boolean is required" }, 400);
    }
    if (body.paused) await env.QUEUE.put(FIXFLOW_PAUSED_KEY, "1");
    else await env.QUEUE.delete(FIXFLOW_PAUSED_KEY);
    const auth = { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` };
    let richMenu = { ok: true, action: body.paused ? "unset-default" : "set-default" };
    if (body.paused) {
      const res = await fetchImpl("https://api.line.me/v2/bot/user/all/richmenu", {
        method: "DELETE", headers: auth,
      }).catch(() => null);
      richMenu = { ...richMenu, ok: Boolean(res && res.ok), status: res ? res.status : 0 };
    } else {
      const storedId = await env.QUEUE.get("fixflow:richMenuId").catch(() => null);
      if (!storedId) {
        richMenu = { ...richMenu, ok: false, status: 0, error: "no stored richMenuId" };
      } else {
        const res = await fetchImpl(`https://api.line.me/v2/bot/user/all/richmenu/${storedId}`, {
          method: "POST", headers: auth,
        }).catch(() => null);
        richMenu = { ...richMenu, ok: Boolean(res && res.ok), status: res ? res.status : 0,
          richMenuId: storedId };
      }
    }
    return jsonResponse({ ok: true, paused: body.paused, richMenu });
  }

  // 管家狀態（Bearer）：pending 旗標年齡＋FF 暫停狀態，巡檢不用 list KV。
  if (path === "/butler/status" && request.method === "GET") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    const [pendingRaw, paused] = await Promise.all([
      env.QUEUE.get(PENDING_KEY).catch(() => null), fixflowPaused(env),
    ]);
    const pendingTs = parseInt(pendingRaw || "", 10);
    return jsonResponse({ ok: true, version: FIXFLOW_MODULE.version, fixflowPaused: paused,
      queuePending: Boolean(pendingRaw),
      queuePendingAgeSeconds: pendingTs > 0 ? Math.max(0, Math.round((Date.now() - pendingTs) / 1000)) : null,
      keywords: Object.keys(KEYWORD_REPLIES) });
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

  // 老闆自助綁定碼：交付時產生 6 位數碼（10 分鐘有效、只能用一次），
  // 老闆用自己 LINE 傳「綁定老闆 123456」完成綁定，不用人工查 userId。
  // 沒碼不能綁，避免任何客人把通知劫去自己手機。
  if (path === "/fixflow/owner-bind-code" && request.method === "POST") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    const bytes = new Uint8Array(4);
    let n;
    do { crypto.getRandomValues(bytes); n = new DataView(bytes.buffer).getUint32(0); }
    while (n >= 4294000000); // rejection sampling 避免 modulo bias
    const code = String(100000 + (n % 900000));
    await Promise.all([
      env.QUEUE.put(FIXFLOW_OWNER_BIND_CODE_KEY, code, { expirationTtl: 600 }),
      env.QUEUE.delete("fixflow:ownerBindCodeAttempts").catch(() => {}),
    ]);
    return jsonResponse({ ok: true, code, expiresInSeconds: 600,
      instruction: "請老闆用自己的 LINE 傳：綁定老闆 " + code });
  }

  // 行業設定檔（Bearer）：GET 看目前設定與警告；POST 覆蓋設定存 KV
  // （換行業只改設定不改邏輯；秘密欄位自動剔除，電話/官網未設定不顯示示範值）。
  if (path === "/fixflow/shop-config" && (request.method === "GET" || request.method === "POST")) {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    if (request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return jsonResponse({ error: "invalid json" }, 400); }
      const cfg = body && body.config ? body.config : body;
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return jsonResponse({ error: "config object is required" }, 400);
      await env.QUEUE.put(FIXFLOW_SHOP_CONFIG_KEY, JSON.stringify(stripShopSecrets(cfg)));
      shopConfigLoadedAt = 0;
      await loadShopConfig(env, true);
    }
    return jsonResponse({ ok: true, config: SHOP_CONFIG, warnings: shopConfigWarnings() });
  }

  // 模組狀態總覽（Bearer）：交付驗收與日常巡檢一支看完，不含秘密值。
  if (path === "/fixflow/status" && request.method === "GET") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    const [ownerCfg, shopPhone, website, casesUrl, sheetUrl, cases, diagRaw] = await Promise.all([
      loadOwnerConfig(env),
      env.QUEUE.get(FIXFLOW_SHOP_PHONE_KEY).catch(() => null),
      env.QUEUE.get(FIXFLOW_WEBSITE_URL_KEY).catch(() => null),
      env.QUEUE.get(FIXFLOW_CASES_URL_KEY).catch(() => null),
      env.QUEUE.get(FIXFLOW_SHEET_URL_KEY).catch(() => null),
      loadFixflowCases(env).catch(() => []),
      env.QUEUE.get("fixflow:diag").catch(() => null),
    ]);
    const byStatus = {};
    for (const c of cases) byStatus[c.status || "待處理"] = (byStatus[c.status || "待處理"] || 0) + 1;
    let lastDiag = null;
    try { const d = JSON.parse(diagRaw || "[]"); lastDiag = Array.isArray(d) && d.length ? d[d.length - 1] : null; } catch {}
    return jsonResponse({ ok: true, module: FIXFLOW_MODULE, paused: await fixflowPaused(env),
      ownerBound: Boolean(ownerCfg.ownerId), groupBound: Boolean(ownerCfg.groupId),
      notifyMode: ownerCfg.mode || (ownerCfg.groupId ? "mixed" : "personal"),
      shopPhoneSet: Boolean(shopPhone || SHOP_CONFIG.shop.phone), websiteSet: Boolean(website || SHOP_CONFIG.shop.websiteProductUrl),
      shopName: SHOP_CONFIG.shop.name || "", industry: SHOP_CONFIG.industry,
      configWarnings: shopConfigWarnings(),
      casesPageSet: Boolean(casesUrl), sheetMirrorSet: Boolean(sheetUrl),
      storage: env.DB ? "d1-or-kv" : "kv",
      features: Object.fromEntries(Object.keys(SHOP_CONFIG.features || {})
        .map((k) => [k, fixflowFeatureOn(k)])),
      aiConfigured: Boolean(env.FIXFLOW_AI_API_KEY),
      emailConfigured: Boolean(env.RESEND_API_KEY && env.FIXFLOW_NOTIFY_EMAIL && env.FIXFLOW_EMAIL_FROM),
      casesTotal: cases.length, casesByStatus: byStatus, lastDelivery: lastDiag });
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

  // 老闆群組接收設定：模式 personal/group/both、解綁（綁定走群組指令）
  if (path === "/fixflow/owner-group" && (request.method === "POST" || request.method === "GET")) {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    if (request.method === "GET") {
      const [groupId, mode] = await Promise.all([
        env.QUEUE.get(FIXFLOW_OWNER_GROUP_KEY).catch(() => null),
        env.QUEUE.get(FIXFLOW_OWNER_MODE_KEY).catch(() => null),
      ]);
      return jsonResponse({ ok: true, bound: Boolean(groupId),
        mode: mode || (groupId ? "mixed" : "personal") });
    }
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: "invalid json" }, 400); }
    if (body.clear) {
      await env.QUEUE.delete(FIXFLOW_OWNER_GROUP_KEY);
      return jsonResponse({ ok: true, bound: false });
    }
    if (body.mode !== undefined) {
      if (!["personal", "group", "both", "mixed"].includes(body.mode)) {
        return jsonResponse({ error: "mode must be personal|group|both|mixed" }, 400);
      }
      await env.QUEUE.put(FIXFLOW_OWNER_MODE_KEY, body.mode);
    }
    if (body.groupId) await env.QUEUE.put(FIXFLOW_OWNER_GROUP_KEY, String(body.groupId).slice(0, 64));
    const [groupId, mode] = await Promise.all([
      env.QUEUE.get(FIXFLOW_OWNER_GROUP_KEY).catch(() => null),
      env.QUEUE.get(FIXFLOW_OWNER_MODE_KEY).catch(() => null),
    ]);
    return jsonResponse({ ok: true, bound: Boolean(groupId), mode: mode || (groupId ? "mixed" : "personal") });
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
      websiteUrl: validWebsiteUrl(await env.QUEUE.get(FIXFLOW_WEBSITE_URL_KEY).catch(() => null)),
    });
  }
  if (path === "/fixflow/richmenu" && request.method === "POST") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: "invalid json" }, 400); }
    if (!body.imageBase64) return jsonResponse({ error: "imageBase64 is required" }, 400);
    const shopPhone = (await env.QUEUE.get(FIXFLOW_SHOP_PHONE_KEY).catch(() => null)) || SHOP_CONFIG.shop.phone || "";
    // 公司介紹連結：body.websiteUrl 可同時設定並存 KV，沒給讀 KV、再沒給用示範官網
    let websiteUrl = validWebsiteUrl(body.websiteUrl);
    if (websiteUrl) await env.QUEUE.put(FIXFLOW_WEBSITE_URL_KEY, websiteUrl).catch(() => {});
    else websiteUrl = validWebsiteUrl(await env.QUEUE.get(FIXFLOW_WEBSITE_URL_KEY).catch(() => null));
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
      forceMaintenance: Boolean(body.forceMaintenance),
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
    const merged = existing
      ? { ...mergeFixflowCasePair(existing, { ...body.case, updatedAt: Date.now() }),
          remindCount: Math.max(existing.remindCount || 0, body.case.remindCount || 0),
          lastRemindAt: existing.lastRemindAt || body.case.lastRemindAt || null }
      : { ...body.case,
          remindCount: body.case.remindCount || 0,
          lastRemindAt: body.case.lastRemindAt || null };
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
      const closedStatus = ["已聯絡", "已完成", "已取消"].includes(open.status) ? open.status : "已關閉";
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
    if (await fixflowPaused(env)) return jsonResponse({ ok: true, skipped: "fixflow-paused" });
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
    const shopPhone = (await env.QUEUE.get(FIXFLOW_SHOP_PHONE_KEY).catch(() => null)) || SHOP_CONFIG.shop.phone || "";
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
      category: url.searchParams.get("category") || "",
      range: url.searchParams.get("range") || "",
      view: url.searchParams.get("view") || "",
      q: (url.searchParams.get("q") || "").slice(0, 60),
      token: key,
    });
    return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" } });
  }
  // 案件統整 CSV 匯出（token 授權同案件頁，UTF-8 BOM Excel 不亂碼）
  if (path === "/fixflow/cases.csv" && request.method === "GET") {
    const key = url.searchParams.get("key") || "";
    const stored = await env.QUEUE.get(FIXFLOW_CASES_TOKEN_KEY).catch(() => null);
    if (!stored || !timingSafeEqual(key, stored)) {
      return new Response("連結無效", { status: 401 });
    }
    const cases = fixflowFilterCases(await loadFixflowCases(env), {
      status: url.searchParams.get("status") || "",
      category: url.searchParams.get("category") || "",
      range: url.searchParams.get("range") || "",
      q: (url.searchParams.get("q") || "").slice(0, 60),
    });
    return new Response(fixflowCasesCsv(cases), { headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="fixflow-cases.csv"',
      "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow", "X-Content-Type-Options": "nosniff",
    } });
  }
  // 案件統整頁內改狀態（token 授權；只准已聯絡/已完成，同步 D1+KV+open/last）
  if (path === "/fixflow/cases/status" && request.method === "POST") {
    const key = url.searchParams.get("key") || "";
    const stored = await env.QUEUE.get(FIXFLOW_CASES_TOKEN_KEY).catch(() => null);
    if (!stored || !timingSafeEqual(key, stored)) return new Response("連結無效", { status: 401 });
    const form = await request.formData().catch(() => null);
    const leadId = form ? String(form.get("leadId") || "") : "";
    const newStatus = form ? String(form.get("status") || "") : "";
    if (!leadId || !["已聯絡", "已完成"].includes(newStatus)) {
      return new Response("參數錯誤", { status: 400 });
    }
    const cases = await loadFixflowCases(env);
    const target = cases.find((c) => c.leadId === leadId);
    if (!target) return new Response("找不到案件", { status: 404 });
    const wasDone = target.status === "已完成";
    if (fixflowStatusRank(newStatus) < fixflowStatusRank(target.status)) {
      return new Response("狀態不能降級", { status: 409,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
    }
    target.status = newStatus;
    target.humanHandoff = false; // 真人已接手/結案，恢復自動流程
    target.updatedAt = Date.now();
    if (newStatus === "已完成") target.doneAt = target.updatedAt;
    else target.contactedAt = target.updatedAt;
    target.history = [...(target.history || []),
      { at: target.updatedAt, label: `案件統整頁標記${newStatus}` }].slice(-30);
    await storeFixflowCase(env, target);
    if (newStatus === "已完成" && (!wasDone || !target.completionNotifiedAt)) {
      const shopPhone = (await env.QUEUE.get(FIXFLOW_SHOP_PHONE_KEY).catch(() => null)) || SHOP_CONFIG.shop.phone || "";
      const pushResult = await pushFixflowCompletion(fetchImpl, env, target, shopPhone);
      const patch = { humanHandoff: false,
        ...(pushResult.ok ? { completionNotifiedAt: Date.now() } : {}) };
      await updateFixflowCaseFlags(env, leadId, patch, target.customerUserId);
      await scheduleFixflowMaintenance(env, target, target.doneAt);
    }
    if (target.customerUserId) {
      for (const k of [`fixflow:open:${target.customerUserId}`, `fixflow:last:${target.customerUserId}`]) {
        const raw = await env.QUEUE.get(k).catch(() => null);
        let o = null; try { o = JSON.parse(raw || "null"); } catch {}
        if (o && o.leadId === leadId) {
          o.status = newStatus;
          o.humanHandoff = false;
          await env.QUEUE.put(k, JSON.stringify(o), { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {});
        }
      }
    }
    return new Response(null, { status: 303,
      headers: { Location: `/fixflow/cases?key=${encodeURIComponent(key)}` } });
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
    if (await fixflowPaused(env)) {
      const cases = await loadFixflowCases(env).catch(() => []);
      return jsonResponse({ ok: true, paused: true, synced: 0, acked: 0, cases: cases.length });
    }
    const result = await syncFixflowQueue(env, fetchImpl);
    const cases = await loadFixflowCases(env);
    return jsonResponse({ ok: true, ...result, cases: cases.length,
      storage: env.DB ? "d1-or-kv" : "kv",
      aiConfigured: Boolean(env.FIXFLOW_AI_API_KEY),
      emailConfigured: Boolean(env.RESEND_API_KEY && env.FIXFLOW_NOTIFY_EMAIL && env.FIXFLOW_EMAIL_FROM) });
  }

  // AI 摘要診斷（Bearer）：合成案件跑一次 AI 潤飾，不存案、不推播；
  // 回 summarySource 與錯誤類型（不含 key），供填 key 後驗證啟用。
  if (path === "/fixflow/ai-test" && request.method === "POST") {
    if (!isAuthorized(request, env)) return jsonResponse({ error: "unauthorized" }, 401);
    const synthetic = mergeFixflowCaseRecord(null, {
      type: "fixflow", timestamp: Date.now(),
      fixflow: {
        leadId: "FF-AI-TEST", isNew: true, category: "自動門維修", urgency: "high",
        emergency: false, company: "範例門市", area: "台中市北屯區",
        address: "台中市北屯區範例路100號", phone: "0912345678",
        preferredTime: "明天下午", doorType: "自動門", symptom: "門卡住無法開啟",
        missing: [], status: "待處理", photoCount: 1,
        allMessages: ["自動門卡住，門不開", "範例門市 台中市北屯區範例路100號 0912-345-678 明天下午方便"],
      },
    });
    const r = await aiPolishSummaryDetailed(fetchImpl, env, synthetic);
    return jsonResponse({
      ok: r.ok, aiConfigured: Boolean(env.FIXFLOW_AI_API_KEY),
      summarySource: r.ok ? "ai" : "rule",
      summary: r.ok ? r.summary : synthetic.summary,
      category: r.ok ? r.category : synthetic.category,
      errorType: r.ok ? null : r.errorType,
      httpStatus: r.httpStatus, model: r.model,
    });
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
    const ffPaused = await fixflowPaused(env);
    let accepted = 0;
    for (const event of events) {
      // 加好友歡迎：人性化開場＋選單引導（reply 不扣額度）
      if (event && event.type === "follow" && event.source && event.source.type === "user") {
        await sendReply(fetchImpl, env, event.replyToken,
          ffPaused
            ? "你好，我是大拇哥管家 👋 直接打字交代就好，例如「明天早上8點提醒我出門」「查清單」。打「功能」看我能做什麼。"
            : SHOP_CONFIG.welcomeText,
          ffPaused ? true : fixflowQuickReply([]));
        accepted++;
        continue;
      }
      // 老闆自助綁定：傳「綁定老闆 6位數碼」（碼由交付端產生，10 分鐘一次有效）
      if (event && event.type === "message" && event.message && event.message.type === "text"
          && event.source && event.source.type === "user" && event.source.userId
          && !ffPaused && /^綁定老闆\s*\d{6}$/.test(String(event.message.text || "").trim())) {
        const code = String(event.message.text).trim().slice(-6);
        const oldOwner = await env.QUEUE.get(FIXFLOW_OWNER_KEY).catch(() => null);
        if (await verifyOwnerBindCode(env, code)) {
          await env.QUEUE.put(FIXFLOW_OWNER_KEY, event.source.userId);
          await sendReply(fetchImpl, env, event.replyToken,
            "✅ 老闆綁定完成。之後新案件、資料齊全、逾時提醒都會推到你這支手機，點通知卡就能一鍵撥號、導航、標已聯絡。");
          if (oldOwner && oldOwner !== event.source.userId) {
            scheduleBackground(sendPush(fetchImpl, env, oldOwner,
              "⚠️【FixFlow】老闆通知綁定已被新的 LINE 帳號接手，之後案件通知不會再推到這支手機。如果不是你操作的，請立刻聯絡設定人員。"));
          }
        } else {
          await sendReply(fetchImpl, env, event.replyToken,
            "綁定碼不對或已過期，請跟設定人員拿新的綁定碼再傳一次。");
        }
        accepted++;
        continue;
      }
      // 影片/語音：引導傳照片或文字說明，不進管家佇列無聲消失
      if (event && event.type === "message" && event.message
          && ["video", "audio", "file"].includes(event.message.type)
          && !ffPaused && event.source && event.source.type === "user" && event.source.userId) {
        await sendReply(fetchImpl, env, event.replyToken,
          `收到${event.message.type === "audio" ? "語音" : event.message.type === "video" ? "影片" : "檔案"}了，不過我這邊看不到內容 🙏 麻煩改傳照片，或直接打字描述${SHOP_CONFIG.productName}的狀況（例如「門卡住、感應不到」），我馬上幫你登記。`,
          fixflowQuickReply([]));
        accepted++;
        continue;
      }
      // 位置訊息：併案補齊寫索引/completeAt/通知老闆；無案存 pending 開案附上
      if (event && event.type === "message" && event.message && event.message.type === "location"
          && !ffPaused && event.source && event.source.type === "user" && event.source.userId) {
        const locUserId = event.source.userId;
        const [openRaw, lastRaw] = await Promise.all([
          env.QUEUE.get(`fixflow:open:${locUserId}`).catch(() => null),
          env.QUEUE.get(`fixflow:last:${locUserId}`).catch(() => null),
        ]);
        const parseLoc = (raw) => { try { return JSON.parse(raw || "null"); } catch { return null; } };
        const open = parseLoc(openRaw);
        const last = parseLoc(lastRaw);
        const target = (open && open.leadId) ? open : null;
        const addr = String(event.message.address || event.message.title || "").trim();
        if (target && addr) {
          const prevInfo = { ...(target.info || {}) };
          const prevMissing = fixflowMissing(prevInfo, target.category || "");
          target.info = { ...prevInfo };
          const ext = extractFixflowInfo(addr);
          if (ext.address) target.info.address = ext.address;
          if (ext.area) target.info.area = ext.area;
          if (!ext.address) target.info.address = addr.slice(0, 80);
          target.messages = [...(target.messages || []), `位置：${addr}`].slice(-30);
          const missing = fixflowMissing(target.info, target.category || "");
          const becameComplete = prevMissing.length > 0 && missing.length === 0;
          if (becameComplete && !target.completeAt) target.completeAt = event.timestamp || Date.now();
          await Promise.all([
            env.QUEUE.put(`fixflow:open:${locUserId}`, JSON.stringify(target),
              { expirationTtl: QUEUE_TTL_SECONDS }),
            env.QUEUE.put(`fixflow:last:${locUserId}`, JSON.stringify(target),
              { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {}),
            (async () => {
              let existing = null;
              try { existing = JSON.parse((await env.QUEUE.get(`fixflow:case:${target.leadId}`)) || "null"); } catch { existing = null; }
              const mergedCase = mergeFixflowCaseRecord(existing, {
                type: "fixflow_status", userId: locUserId, timestamp: event.timestamp || Date.now(),
                fixflow: { leadId: target.leadId, status: target.status || "待處理",
                  customerUserId: locUserId, category: target.category,
                  urgency: target.urgency, emergency: target.emergency,
                  ...target.info, missing, allMessages: target.messages,
                  createdAt: target.createdAt, eventLabel: "客戶傳位置補地址" },
              });
              if (mergedCase) {
                if (becameComplete && !mergedCase.completeAt) mergedCase.completeAt = target.completeAt;
                await storeFixflowCase(env, mergedCase);
              }
            })().catch(() => {}),
          ]);
          await sendReply(fetchImpl, env, event.replyToken,
            missing.length
              ? `好，位置收到了（${addr}）。還差${fixflowMissingShort(missing).join("、")}，直接回我就行。`
              : `好，位置收到了（${addr}），資料齊了，${fixflowContactNotice()}。`,
            fixflowQuickReply(missing, target.leadId));
          if (becameComplete) {
            scheduleBackground((async () => {
              const ownerConfig = await loadOwnerConfig(env);
              const targets = resolveOwnerTargets({ ...ownerConfig, stage: "complete" });
              const sheetUrl = (await env.QUEUE.get(FIXFLOW_CASES_URL_KEY).catch(() => null))
                || (await env.QUEUE.get(FIXFLOW_SHEET_URL_KEY).catch(() => null)) || "";
              const altText = `✅【FixFlow 資料齊全】案件 ${target.leadId} 客人傳位置補齊地址（${addr}），資料齊全請聯絡客戶。`;
              const card = fixflowOwnerCard({
                leadId: target.leadId, isNew: false, category: target.category || SHOP_CONFIG.defaultCategory,
                urgency: target.urgency || "medium", emergency: Boolean(target.emergency),
                info: target.info, missing: [], text: altText, sheetUrl,
                titleOverride: "✅ 資料齊全", altTextOverride: altText,
              });
              await Promise.all(targets.map((t) =>
                sendPushMessagesDetailed(fetchImpl, env, t.to, [card], altText)));
            })());
          }
        } else if (addr) {
          await env.QUEUE.put(`fixflow:pending-location:${locUserId}`, JSON.stringify({
            address: addr, info: extractFixflowInfo(addr), at: event.timestamp || Date.now(),
          }), { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {});
          await sendReply(fetchImpl, env, event.replyToken,
            `位置收到了（${addr}），先幫你留著。先跟我說${SHOP_CONFIG.productName}是什麼狀況，或點下方選單登記，我會把位置附到案件上。`,
            fixflowQuickReply([]));
        } else {
          await sendReply(fetchImpl, env, event.replyToken,
            "位置收到了。麻煩再打字補一下地址或描述狀況，我幫你登記。",
            fixflowQuickReply([]));
        }
        accepted++;
        continue;
      }
      // Flex 按鈕 postback：不耗推播；動作進佇列由 AI 處理，reply 秒回確認（不耗額度）
      if (event && event.type === "postback") {
        const parsed = parsePostback(event.postback && event.postback.data);
        if (!parsed) continue; // 非自家格式丟棄
        if (ffPaused && parsed.action.startsWith("fixflow_")) {
          // FF 暫停：舊卡片/選單按鈕不處理、不建案，引導回管家
          await sendReply(fetchImpl, env, event.replyToken,
            "這個功能目前暫停中 🙏 有事直接打字交代我，或打「功能」看我能做什麼。", true);
          accepted++;
          continue;
        }
        const pbSource = event.source || {};
        if (parsed.action === "fixflow_troubleshoot") {
          // 簡易排除：回基礎判斷卡，不建案、不進佇列
          const shopPhone = (await env.QUEUE.get(FIXFLOW_SHOP_PHONE_KEY).catch(() => null)) || SHOP_CONFIG.shop.phone || "";
          await sendTroubleshootReply(fetchImpl, env, event.replyToken, url.origin, shopPhone);
          accepted++;
          continue;
        }
        if (parsed.action === "fixflow_photo") {
          // 客戶點「傳照片」：引導直接傳圖，不進佇列
          await sendReply(fetchImpl, env, event.replyToken,
            `好，直接把${SHOP_CONFIG.productName}的照片傳給我就行，我會附到案件 ${parsed.id || ""}，師傅先看照片好判斷。`,
            fixflowQuickReply([]));
          accepted++;
          continue;
        }
        // postback 驗身分（事故：任何人可點已完成/評分/確認改別人案件；
        // 不存在案件建幽靈案推播）。features 關閉時對應 postback 不生效。
        const pbFeatureMap = {
          fixflow_confirm_ok: "infoConfirm", fixflow_confirm_edit: "infoConfirm",
          fixflow_rate: "satisfaction",
          fixflow_maintain_book: "maintenanceReminder",
          fixflow_maintain_optout: "maintenanceReminder",
        };
        if (pbFeatureMap[parsed.action] && !fixflowFeatureOn(pbFeatureMap[parsed.action])) {
          await sendReply(fetchImpl, env, event.replyToken, "這個功能目前沒有開啟，有需要直接傳訊息給我就行 🙏");
          accepted++;
          continue;
        }
        let pbCase = null;
        let pbMaintain = null;
        if (parsed.id) {
          try { pbCase = JSON.parse((await env.QUEUE.get(`fixflow:case:${parsed.id}`)) || "null"); } catch { pbCase = null; }
          try { pbMaintain = JSON.parse((await env.QUEUE.get(`fixflow:maintain:${parsed.id}`)) || "null"); } catch { pbMaintain = null; }
          if (!pbCase && pbSource.userId) {
            for (const k of [`fixflow:open:${pbSource.userId}`, `fixflow:last:${pbSource.userId}`]) {
              let o = null;
              try { o = JSON.parse((await env.QUEUE.get(k)) || "null"); } catch { o = null; }
              if (o && o.leadId === parsed.id) {
                pbCase = { leadId: o.leadId, customerUserId: pbSource.userId,
                  status: o.status || "待處理", info: o.info || {}, category: o.category,
                  missing: fixflowMissing(o.info || {}, o.category || "") };
                break;
              }
            }
          }
        }
        const ownerActions = ["fixflow_contacted", "fixflow_done"];
        const customerActions = ["fixflow_confirm_ok", "fixflow_confirm_edit", "fixflow_rate",
          "fixflow_maintain_book", "fixflow_maintain_optout"];
        if (ownerActions.includes(parsed.action) || customerActions.includes(parsed.action)) {
          if (!pbCase && !pbMaintain) {
            await sendReply(fetchImpl, env, event.replyToken,
              "找不到這件案件，可能已經結案或連結過期了。有需要直接傳訊息給我，我再幫你看 🙏");
            accepted++;
            continue;
          }
          if (ownerActions.includes(parsed.action)) {
            const ownerCfgPb = await loadOwnerConfig(env);
            const isOwnerPb = Boolean(ownerCfgPb.ownerId && pbSource.userId === ownerCfgPb.ownerId);
            const isBoundGroupPb = Boolean(ownerCfgPb.groupId && pbSource.type === "group"
              && pbSource.groupId === ownerCfgPb.groupId);
            if (!isOwnerPb && !isBoundGroupPb) {
              await sendReply(fetchImpl, env, event.replyToken,
                "這個按鈕只有店家老闆或綁定的老闆群組能操作，沒有變更案件狀態。");
              accepted++;
              continue;
            }
          } else {
            const recordCustomer = (pbCase && pbCase.customerUserId)
              || (pbMaintain && pbMaintain.customerUserId) || null;
            if (!recordCustomer || pbSource.userId !== recordCustomer) {
              await sendReply(fetchImpl, env, event.replyToken,
                "這個按鈕只能由案件本人操作，沒有變更任何資料。有問題直接傳訊息給我就行 🙏");
              accepted++;
              continue;
            }
          }
        }
        // 確認資訊：正確標記已確認；要修改引導補正（下一則補充併案重出成立卡）
        if (parsed.action === "fixflow_confirm_ok" || parsed.action === "fixflow_confirm_edit") {
          const leadId = parsed.id;
          const ok = parsed.action === "fixflow_confirm_ok";
          if (ok) {
            const missingNow = fixflowMissing((pbCase && pbCase.info) || {}, (pbCase && pbCase.category) || "");
            if (missingNow.length) {
              await sendReply(fetchImpl, env, event.replyToken,
                `還差${fixflowMissingShort(missingNow).join("、")}，補齊了我再請你確認，先不標記已確認喔。直接回訊息補給我就行。`,
                fixflowQuickReply(missingNow, leadId));
              accepted++;
              continue;
            }
          }
          const patch = ok
            ? { infoConfirmed: true, confirmedAt: event.timestamp || Date.now(), awaitingCorrection: false }
            : { infoConfirmed: false, awaitingCorrection: true, correctionAt: event.timestamp || Date.now() };
          const caseInfo = await updateFixflowCaseFlags(env, leadId, patch, pbSource.userId || null);
          const key = `${event.timestamp || Date.now()}-pb-fixflow-${ok ? "confirm-ok" : "confirm-edit"}-${leadId || "noid"}`;
          await env.QUEUE.put(key, JSON.stringify({
            type: "fixflow_status",
            text: `【FixFlow ${ok ? "資訊已確認" : "客人要修改資訊"} ${leadId}】`,
            userId: pbSource.userId || null, sourceType: pbSource.type || null,
            replyToken: event.replyToken || null, timestamp: event.timestamp || null, messageId: null,
            fixflow: { leadId, status: (caseInfo && caseInfo.status) || "待處理",
              customerUserId: pbSource.userId || null, ...patch,
              eventLabel: ok ? "客人確認資訊正確" : "客人表示資訊要修改" },
          }), { expirationTtl: QUEUE_TTL_SECONDS });
          accepted++;
          await sendReply(fetchImpl, env, event.replyToken, ok
            ? `✅ 謝謝確認，資訊正確。${fixflowContactNotice()}，有照片也可以直接傳給我。`
            : "好，哪裡要改直接傳給我就行，例如「電話改 0912-345-678」或「地址是太原路三段100號」，我馬上幫你更正。");
          scheduleBackground((async () => {
            const raw = await env.QUEUE.get(key).catch(() => null);
            if (raw) { try { await syncFixflowRecord(env, fetchImpl, key, JSON.parse(raw), Date.now(), { ack: false }); } catch { /* cron 再同步 */ } }
          })());
          continue;
        }
        // 滿意度評分：記錄到案件；不滿意立刻通知老闆個人（1 則）
        if (parsed.action === "fixflow_rate") {
          const leadId = parsed.id;
          const value = ["good", "ok", "bad"].includes(parsed.value) ? parsed.value : "";
          const existing = pbCase;
          accepted++;
          if (!value) {
            await sendReply(fetchImpl, env, event.replyToken, "謝謝你的回覆 🙏");
            continue;
          }
          if (existing && existing.satisfaction) {
            await sendReply(fetchImpl, env, event.replyToken,
              `謝謝，已經收到你的評分（${FIXFLOW_SATISFACTION[existing.satisfaction] || existing.satisfaction}）了 🙏`);
            continue;
          }
          const patch = { satisfaction: value, satisfactionAt: event.timestamp || Date.now() };
          const caseInfo = await updateFixflowCaseFlags(env, leadId, patch, pbSource.userId || null)
            || { ...(existing || {}), leadId, ...patch };
          const key = `${event.timestamp || Date.now()}-pb-fixflow-rate-${leadId || "noid"}`;
          await env.QUEUE.put(key, JSON.stringify({
            type: "fixflow_status",
            text: `【FixFlow 滿意度 ${leadId}】客人評分：${FIXFLOW_SATISFACTION[value]}`,
            userId: pbSource.userId || null, sourceType: pbSource.type || null,
            replyToken: event.replyToken || null, timestamp: event.timestamp || null, messageId: null,
            fixflow: { leadId, status: caseInfo.status || "已完成",
              customerUserId: pbSource.userId || null, ...patch,
              eventLabel: `客人滿意度評分：${FIXFLOW_SATISFACTION[value]}` },
          }), { expirationTtl: QUEUE_TTL_SECONDS });
          const replyText = value === "bad"
            ? "很抱歉這次沒做好 🙏 我已經通知店家老闆，他會親自跟你聯絡了解狀況。"
            : `謝謝你的評分 🙏 之後${SHOP_CONFIG.productName}有任何狀況，直接傳訊息給我就行。`;
          const jobs = [sendReply(fetchImpl, env, event.replyToken, replyText)];
          if (value === "bad") {
            jobs.push((async () => {
              const ownerCfg = await loadOwnerConfig(env);
              const targets = ownerCfg.ownerId
                ? [{ to: ownerCfg.ownerId, kind: "personal" }]
                : resolveOwnerTargets({ ...ownerCfg, stage: "complete" });
              const info = caseInfo.info || {};
              const altText = `😞【FixFlow 不滿意】案件 ${leadId} 客人評分不滿意`
                + `${info.company || info.contactName ? `（${info.company || info.contactName}）` : ""}`
                + `${info.phone ? `，電話 ${info.phone}` : ""}，請盡快親自聯絡客人了解狀況。`;
              const card = fixflowOwnerCard({
                leadId, isNew: false, category: caseInfo.category || SHOP_CONFIG.defaultCategory,
                urgency: "high", emergency: false, info, missing: [],
                text: altText, titleOverride: "😞 客人評分不滿意", altTextOverride: altText,
                satisfaction: value,
                sheetUrl: (await env.QUEUE.get(FIXFLOW_CASES_URL_KEY).catch(() => null))
                  || (await env.QUEUE.get(FIXFLOW_SHEET_URL_KEY).catch(() => null)) || "",
              });
              await Promise.all(targets.map((t) =>
                sendPushMessagesDetailed(fetchImpl, env, t.to, [card], altText)));
            })());
          }
          await Promise.all(jobs);
          scheduleBackground((async () => {
            const raw = await env.QUEUE.get(key).catch(() => null);
            if (raw) { try { await syncFixflowRecord(env, fetchImpl, key, JSON.parse(raw), Date.now(), { ack: false }); } catch { /* cron 再同步 */ } }
          })());
          continue;
        }
        // 保養提醒：拒絕不再提醒；一鍵登記保養新案（帶舊案資料，只追問時間）
        if (parsed.action === "fixflow_maintain_optout" || parsed.action === "fixflow_maintain_book") {
          const leadId = parsed.id;
          const maintainKey = `fixflow:maintain:${leadId}`;
          let m = null;
          try { m = JSON.parse((await env.QUEUE.get(maintainKey)) || "null"); } catch { m = null; }
          accepted++;
          if (parsed.action === "fixflow_maintain_optout") {
            if (pbSource.userId) {
              await env.QUEUE.put(`fixflow:maintain-optout:${pbSource.userId}`,
                String(event.timestamp || Date.now())).catch(() => {});
            }
            if (m) await env.QUEUE.put(maintainKey, JSON.stringify({ ...m, optOut: true }), {
              expirationTtl: (Number(fixflowFeature("maintenanceReminder").days) || 180) + 90 > 0
                ? ((Number(fixflowFeature("maintenanceReminder").days) || 180) + 90) * 86400 : QUEUE_TTL_SECONDS,
            }).catch(() => {});
            await updateFixflowCaseFlags(env, leadId, { maintenanceOptOut: true }, pbSource.userId || null);
            await sendReply(fetchImpl, env, event.replyToken,
              `好，之後不再傳保養提醒。${SHOP_CONFIG.productName}有狀況隨時傳訊息給我就行 🙏`);
            continue;
          }
          if (m && m.bookedLeadId) {
            await sendReply(fetchImpl, env, event.replyToken,
              `已經幫你登記保養了（案件編號 ${m.bookedLeadId}），不用重複點。補方便聯絡的時間給我就行 🙏`);
            continue;
          }
          // 登記保養：舊案資料帶入新案，只缺方便時間
          let oldCase = pbCase;
          const baseInfo = (m && m.info) || (oldCase && oldCase.info) || {};
          const stamp = taipeiDateStamp(event.timestamp);
          const seqKey = `fixflow:seq:${stamp}`;
          const seq = (parseInt((await env.QUEUE.get(seqKey).catch(() => null)) || "0", 10) || 0) + 1;
          await env.QUEUE.put(seqKey, String(seq), { expirationTtl: 2 * QUEUE_TTL_SECONDS });
          const newLeadId = fixflowLeadId(stamp, seq);
          const info = { ...baseInfo, preferredTime: "", symptom: "定期保養" };
          const category = SHOP_CONFIG.maintenanceCategory || "保養維護";
          const missing = fixflowMissing(info, category);
          const createdAt = event.timestamp || Date.now();
          const record = {
            type: "fixflow",
            text: `【FixFlow新案件 ${newLeadId}】保養提醒一鍵登記（原案件 ${leadId}）`,
            userId: pbSource.userId || null, sourceType: "user",
            replyToken: event.replyToken || null, timestamp: createdAt, messageId: null,
            fixflow: {
              leadId: newLeadId, isNew: true, category, urgency: "medium", emergency: false,
              safety: "", area: info.area || "", address: info.address || "", phone: info.phone || "",
              preferredTime: "", doorType: info.doorType || "", symptom: info.symptom,
              company: info.company || "", contactName: info.contactName || "",
              missing, allMessages: ["保養提醒一鍵登記保養"], createdAt,
              photos: [], photoCount: 0, replyMode: "new-card", received: [],
              notifyOwner: true, status: "待處理",
              ownerNotified: false, replyDelivered: false, delivery: "pending",
            },
          };
          const recordKey = `${createdAt}-pb-fixflow-maintain-${newLeadId}`;
          await env.QUEUE.put(recordKey, JSON.stringify(record), { expirationTtl: QUEUE_TTL_SECONDS });
          await env.QUEUE.put(maintainKey, JSON.stringify({
            ...(m || { leadId, customerUserId: pbSource.userId, info: baseInfo }), bookedLeadId: newLeadId,
          }), {
            expirationTtl: ((Number(fixflowFeature("maintenanceReminder").days) || 180) + 90) * 86400,
          }).catch(() => {});
          const shopPhone = (await env.QUEUE.get(FIXFLOW_SHOP_PHONE_KEY).catch(() => null)) || SHOP_CONFIG.shop.phone || "";
          const ownerConfig = await loadOwnerConfig(env);
          const sheetUrl = await env.QUEUE.get(FIXFLOW_SHEET_URL_KEY).catch(() => null);
          const openState = {
            leadId: newLeadId, createdAt, info, messages: record.fixflow.allMessages, photos: [],
            category, urgency: "medium", emergency: false, status: "待處理",
            completeAt: missing.length === 0 ? createdAt : null, photoOwnerNotified: false,
          };
          scheduleBackground(Promise.all([
            deliverFixflow(fetchImpl, env, { recordKey, record, replyToken: event.replyToken, shopPhone, ownerConfig, sheetUrl }),
            (async () => {
              await markPending(env);
              if (pbSource.userId) {
                await Promise.all([
                  env.QUEUE.put(`fixflow:open:${pbSource.userId}`, JSON.stringify(openState), { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {}),
                  env.QUEUE.put(`fixflow:last:${pbSource.userId}`, JSON.stringify(openState), { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {}),
                ]);
              }
              await env.QUEUE.put(`fixflow:case:${newLeadId}`, JSON.stringify({
                leadId: newLeadId, customerUserId: pbSource.userId || null, status: "待處理",
                createdAt, info, category, urgency: "medium", emergency: false, missing,
                photoCount: 0, completeAt: openState.completeAt,
              }), { expirationTtl: FIXFLOW_CASE_TTL_SECONDS }).catch(() => {});
            })(),
          ]).then(async () => {
            const raw = await env.QUEUE.get(recordKey).catch(() => null);
            if (raw) { try { await syncFixflowRecord(env, fetchImpl, recordKey, JSON.parse(raw), Date.now(), { ack: false }); } catch { /* cron 再同步 */ } }
          }));
          continue;
        }
        if (parsed.action === "fixflow_contacted" || parsed.action === "fixflow_done") {
          // 老闆點「已聯絡」/「已完成」：更新案件狀態＋進佇列讓背景 Sheet 同步；
          // 兩種狀態都不再逾時提醒、不進每日彙總
          const leadId = parsed.id;
          const newStatus = parsed.action === "fixflow_done" ? "已完成" : "已聯絡";
          let customerUserId = null;
          let doneCaseInfo = null;
          let wasDone = false;
          // 狀態降級禁止（事故：已完成後點已聯絡洗回狀態重啟提醒）
          if (pbCase && fixflowStatusRank(newStatus) < fixflowStatusRank(pbCase.status)) {
            await sendReply(fetchImpl, env, event.replyToken,
              `案件 ${leadId} 目前是「${pbCase.status}」，不能改回「${newStatus}」，狀態沒有變更。`);
            accepted++;
            continue;
          }
          try {
            const caseRaw = await env.QUEUE.get(`fixflow:case:${leadId}`);
            const caseInfo = JSON.parse(caseRaw || "null");
            if (caseInfo) {
              customerUserId = caseInfo.customerUserId || null;
              wasDone = caseInfo.status === "已完成";
              caseInfo.status = newStatus;
              caseInfo.humanHandoff = false; // 真人已接手/結案，恢復自動流程
              if (newStatus === "已完成") caseInfo.doneAt = caseInfo.doneAt || event.timestamp || Date.now();
              else caseInfo.contactedAt = caseInfo.contactedAt || event.timestamp || Date.now();
              doneCaseInfo = caseInfo;
              await env.QUEUE.put(`fixflow:case:${leadId}`, JSON.stringify(caseInfo), {
                expirationTtl: FIXFLOW_CASE_TTL_SECONDS,
              });
              if (customerUserId) {
                const openRaw = await env.QUEUE.get(`fixflow:open:${customerUserId}`);
                const open = JSON.parse(openRaw || "null");
                if (open && open.leadId === leadId) {
                  open.status = newStatus;
                  open.humanHandoff = false;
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
          // 群組點選顯示誰點的：查群組成員顯示名，查不到退「群組成員」
          let actorName = "";
          if (pbSource.type === "group" && pbSource.groupId && pbSource.userId) {
            try {
              const profRes = await fetchImpl(
                `https://api.line.me/v2/bot/group/${encodeURIComponent(pbSource.groupId)}/member/${encodeURIComponent(pbSource.userId)}`,
                { headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` } });
              if (profRes && profRes.ok) {
                const prof = await profRes.json().catch(() => null);
                actorName = (prof && prof.displayName) || "";
              }
            } catch { /* 查不到不擋狀態更新 */ }
            if (!actorName) actorName = "群組成員";
          }
          const key = `${event.timestamp || Date.now()}-pb-fixflow-${newStatus === "已完成" ? "done" : "contacted"}-${leadId || "noid"}`;
          await env.QUEUE.put(key, JSON.stringify({
            type: "fixflow_status",
            text: `【FixFlow ${newStatus} ${leadId}】${actorName ? actorName + " " : "老闆"}已點「${newStatus}」，請更新案件狀態為${newStatus}。`,
            userId: pbSource.userId || null,
            sourceType: pbSource.type || null,
            replyToken: event.replyToken || null,
            timestamp: event.timestamp || null,
            messageId: null,
            fixflow: { leadId, status: newStatus, customerUserId, actorName, actorUserId: pbSource.userId || null,
              humanHandoff: false,
              ...(newStatus === "已完成" ? { doneAt: event.timestamp || Date.now() } : { contactedAt: event.timestamp || Date.now() }) },
          }), { expirationTtl: QUEUE_TTL_SECONDS });
          accepted++;
          if (customerUserId) {
            await env.QUEUE.delete(`fixflow:human:${customerUserId}`).catch(() => {});
          }
          // 完工推播失敗可重試（事故：推播失敗後再點已完成被 wasDone 擋掉，
          // 回覆還謊稱已傳）：先推播再依結果誠實回覆老闆。
          let completionNote = "";
          if (newStatus === "已完成" && doneCaseInfo) {
            if (doneCaseInfo.completionNotifiedAt) {
              completionNote = "完工回報先前已傳給客人，不重複傳。";
            } else if (!fixflowFeatureOn("completionReport")) {
              completionNote = "";
            } else {
              const shopPhone = (await env.QUEUE.get(FIXFLOW_SHOP_PHONE_KEY).catch(() => null)) || SHOP_CONFIG.shop.phone || "";
              const pushResult = await pushFixflowCompletion(fetchImpl, env, doneCaseInfo, shopPhone);
              if (pushResult.ok) {
                await updateFixflowCaseFlags(env, leadId,
                  { completionNotifiedAt: Date.now() }, customerUserId);
                completionNote = "完工回報已傳給客人。";
              } else {
                completionNote = "⚠️ 完工回報傳送失敗，請再點一次「已完成」補推給客人。";
              }
            }
            if (!wasDone) {
              await scheduleFixflowMaintenance(env, doneCaseInfo, doneCaseInfo.doneAt || Date.now());
            }
          }
          await sendReply(fetchImpl, env, event.replyToken, `${newStatus === "已完成" ? "✔" : "✅"} 已標記案件 ${leadId}「${newStatus}」${actorName ? `（${actorName}）` : ""}，案件表會同步更新，不會再提醒。${completionNote}`);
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
          && !ffPaused && event.source && event.source.type === "user" && event.source.userId) {
        const imgUserId = event.source.userId;
        const openKey = `fixflow:open:${imgUserId}`;
        const lastKey = `fixflow:last:${imgUserId}`;
        const pendingPhotosKey = `fixflow:pending-photos:${imgUserId}`;
        const dedupId = event.webhookEventId || event.message.id;
        const seenKey = dedupId ? `fixflow:seen:${dedupId}` : null;
        const [openRaw, lastRaw, pendingRaw, seenRaw, ownerTargets, sheetUrl] = await Promise.all([
          env.QUEUE.get(openKey).catch(() => null),
          env.QUEUE.get(lastKey).catch(() => null),
          env.QUEUE.get(pendingPhotosKey).catch(() => null),
          seenKey ? env.QUEUE.get(seenKey).catch(() => null) : Promise.resolve(null),
          loadOwnerTargets(env, "photo"),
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
            humanHandoff: Boolean(target.humanHandoff),
            createdAt: target.createdAt || null,
          },
        };
        // 佇列先寫再投遞：照片紀錄不因 LINE API 卡住消失，背景 Sheet 同步張數
        await env.QUEUE.put(queueKey(event), JSON.stringify(record), { expirationTtl: QUEUE_TTL_SECONDS });
        await markPending(env);
        // 老闆通知額度原則：案件還在進行中補照片只走背景同步（老闆已收過
        // 新案/齊全通知）；已聯絡/已關閉後補照片代表客戶有新資訊，推一則
        // 提醒，每案只推第一次，之後照片只同步 Sheet，避免連傳洗版扣額度。
        const settled = ["已聯絡", "已完成", "已關閉", "已取消"].includes(target.status) || !open;
        const humanPeriod = Boolean(target.humanHandoff && (target.status || "待處理") === "待處理");
        const shouldNotifyOwner = (settled || humanPeriod) && !target.photoOwnerNotified && ownerTargets.length > 0;
        const replyText = humanPeriod
          ? `📷 照片收到了，已附到案件 ${target.leadId}（第 ${photos.length} 張）。已經通知店家真人接手，他會直接跟你聯絡 🙏`
          : `📷 照片收到了，已附到案件 ${target.leadId}（第 ${photos.length} 張），師傅會先看照片判斷。`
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
            ? Promise.all(ownerTargets.map((t) => sendPushMessagesDetailed(fetchImpl, env, t.to, [ownerPhotoCard], ownerPhotoText)))
              .then((rs) => rs.every((r) => r.ok)
                ? { ok: true, status: 200, error: "", attempts: rs.reduce((n, r) => n + (r.attempts || 0), 0) }
                : { ...(rs.find((r) => !r.ok) || {}), attempts: rs.reduce((n, r) => n + (r.attempts || 0), 0) })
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
      // 老闆群組綁定/解綁/模式：需授權（事故：任何群組 @OA 就能劫走通知）
      // 操作者=已綁老闆本人，或綁定時附老闆綁定碼「綁定老闆群組 123456」。
      if (event && event.type === "message" && event.message && event.message.type === "text"
          && event.source && event.source.type === "group" && event.source.groupId
          && shouldAccept(event)) {
        const cmdText = String(event.message.text || "");
        const modeMatch = cmdText.match(/老闆通知模式\s*(個人|群組|兩者|最省)/);
        if (!ffPaused && (/綁定老闆群組/.test(cmdText) || /解綁老闆群組/.test(cmdText) || modeMatch)) {
          const ownerId = await env.QUEUE.get(FIXFLOW_OWNER_KEY).catch(() => null);
          const isOwner = Boolean(ownerId && event.source.userId === ownerId);
          const deny = async () => {
            await sendReply(fetchImpl, env, event.replyToken,
              "這個指令只有已綁定的老闆本人能操作，沒有變更任何設定。綁定群組請老闆本人在群組 @我傳「綁定老闆群組」，或附綁定碼傳「綁定老闆群組 123456」。");
          };
          if (/解綁老闆群組/.test(cmdText)) {
            if (!isOwner) await deny();
            else {
              const bound = await env.QUEUE.get(FIXFLOW_OWNER_GROUP_KEY).catch(() => null);
              if (bound === event.source.groupId) await env.QUEUE.delete(FIXFLOW_OWNER_GROUP_KEY);
              await sendReply(fetchImpl, env, event.replyToken,
                bound === event.source.groupId
                  ? "好，老闆群組已解綁，之後案件通知改推老闆個人 LINE。"
                  : "這個群組本來就不是綁定的老闆群組，沒有變更。");
            }
          } else if (/綁定老闆群組/.test(cmdText)) {
            const codeMatch = cmdText.match(/綁定老闆群組\s*(\d{6})/);
            const authorized = isOwner || (codeMatch
              ? await verifyOwnerBindCode(env, codeMatch[1]) : false);
            if (!authorized) await deny();
            else {
              await env.QUEUE.put(FIXFLOW_OWNER_GROUP_KEY, event.source.groupId);
              const curMode = await env.QUEUE.get(FIXFLOW_OWNER_MODE_KEY).catch(() => null);
              await sendReply(fetchImpl, env, event.replyToken,
                `✅ 老闆群組綁定好了。預設最省推法：新案件和緊急推到這個群組，大家第一時間看得到；資料齊全、逾時提醒、每日彙總只推老闆個人，省 LINE 額度。點卡片「已聯絡」就會停追。\n目前模式：${curMode === "both" ? "兩者全推" : curMode === "personal" ? "只推個人" : curMode === "group" ? "群組全推" : "最省混合"}。要改模式請老闆本人在群組 @我傳「老闆通知模式 群組」或「老闆通知模式 個人」。`);
            }
          } else if (modeMatch) {
            if (!isOwner) await deny();
            else {
              const bound = await env.QUEUE.get(FIXFLOW_OWNER_GROUP_KEY).catch(() => null);
              if (bound !== event.source.groupId) {
                await sendReply(fetchImpl, env, event.replyToken, "這個群組還沒綁定，先 @我傳「綁定老闆群組」。");
              } else {
                const mode = modeMatch[1] === "個人" ? "personal" : modeMatch[1] === "兩者" ? "both" : modeMatch[1] === "最省" ? "mixed" : "group";
                await env.QUEUE.put(FIXFLOW_OWNER_MODE_KEY, mode);
                await sendReply(fetchImpl, env, event.replyToken,
                  `好，老闆通知模式改成「${modeMatch[1]}」了。${mode === "both" ? "提醒一下：群組推播以成員數計 LINE 額度，兩者都推額度用最快。" : ""}`);
              }
            }
          }
          accepted++;
          continue;
        }
      }
      // 管家非文字訊息（FF 暫停時）：1:1 照片/位置/影片/語音/檔案/貼圖
      // 進一般佇列不無聲消失，agent 看得到類型與位置文字再處理。
      if (ffPaused && event && event.type === "message" && event.message
          && event.message.type !== "text"
          && event.source && event.source.type === "user" && event.source.userId) {
        const label = { image: "照片", location: "位置", video: "影片",
          audio: "語音", file: "檔案", sticker: "貼圖" }[event.message.type] || event.message.type;
        const locText = event.message.type === "location"
          ? `：${event.message.title || ""} ${event.message.address || ""}`.trimEnd() : "";
        const record = { ...toQueueRecord({ ...event, message: { ...event.message, text: `【${label}】${locText}` } }),
          type: "butler_media", mediaType: event.message.type,
          latitude: event.message.latitude ?? null, longitude: event.message.longitude ?? null,
          fileName: event.message.fileName || null };
        await Promise.all([
          env.QUEUE.put(queueKey(event), JSON.stringify(record), { expirationTtl: QUEUE_TTL_SECONDS }),
          markPending(env),
        ]);
        accepted++;
        await sendReply(fetchImpl, env, event.replyToken, `收到${label}了，我先記下來`, true);
        continue;
      }
      if (!shouldAccept(event)) continue; // 沒 @ 的群組訊息：丟棄、不儲存
      // 簡易排除打字也通：回基礎判斷卡，不併未結案件、不建案
      if (!ffPaused && event.message && isTroubleshootText(event.message.text)) {
        const shopPhone = (await env.QUEUE.get(FIXFLOW_SHOP_PHONE_KEY).catch(() => null)) || SHOP_CONFIG.shop.phone || "";
        await sendTroubleshootReply(fetchImpl, env, event.replyToken, url.origin, shopPhone);
        accepted++;
        continue;
      }
      // FixFlow 示範版：只處理 1:1；維修關鍵字或未結案件的補充訊息走接單流程
      const src = event.source || {};
      if (!ffPaused && src.type === "user" && src.userId && !keywordReply(event.message.text)) {
        const text = event.message.text;
        const openKey = `fixflow:open:${src.userId}`;
        const text0 = text;
        let info = extractFixflowInfo(text0);
        let wantsNew = /新案件|另外登記|另外一扇|另一道門|再一扇|第二扇/.test(text0);
        const dedupId = event.webhookEventId || event.message.id;
        const seenKey = dedupId ? `fixflow:seen:${dedupId}` : null;
        const stamp = taipeiDateStamp(event.timestamp);
        const seqKey = `fixflow:seq:${stamp}`;
        // KV 讀取平行化：reply token 有時效，秒回前少做循序 KV 操作
        const pendingPhotosKey = `fixflow:pending-photos:${src.userId}`;
        const lastKey = `fixflow:last:${src.userId}`;
        const pendingLocationKey = `fixflow:pending-location:${src.userId}`;
        const [openRaw, lastRaw, seenRaw, seqRaw, shopPhoneRaw, pendingPhotosRaw, ownerTargetsRaw, sheetUrlRaw, pendingLocationRaw] = await Promise.all([
          env.QUEUE.get(openKey).catch(() => null),
          env.QUEUE.get(lastKey).catch(() => null),
          seenKey ? env.QUEUE.get(seenKey).catch(() => null) : Promise.resolve(null),
          env.QUEUE.get(seqKey).catch(() => null),
          env.QUEUE.get(FIXFLOW_SHOP_PHONE_KEY).catch(() => null),
          env.QUEUE.get(pendingPhotosKey).catch(() => null),
          loadOwnerConfig(env),
          env.QUEUE.get(FIXFLOW_SHEET_URL_KEY).catch(() => null),
          env.QUEUE.get(pendingLocationKey).catch(() => null),
        ]);
        const shopPhone = shopPhoneRaw || SHOP_CONFIG.shop.phone || "";
        const parseCase = (raw) => { try { return JSON.parse(raw || "null"); } catch { return null; } };
        let open = parseCase(openRaw);
        const last = parseCase(lastRaw);
        // 路由原則（2026-12-28 使用者定）：有未結案件時所有 1:1 優先併案，
        // 只有明確管家指令才回管家；open 遺失時，強補充訊息（電話/區域/
        // 公司/時間）從佇列最近案件或最近案件找回併案，不掉回管家
        // （FF-006 補資料只回「收到，我先記下來」教訓）。
        const strongSupplement = isSupplementText(text0, info)
          && Boolean(info.phone || info.area || info.address || info.company || info.contactName || info.preferredTime);
        if (!open && !wantsNew && strongSupplement && !isButlerCommand(text0)) {
          open = await findRecentFixflowCase(env, src.userId)
            || (last && last.leadId ? last : null);
        }
        // 選單 fallback（事故：未設官網/電話點公司介紹/聯絡被併案或進管家佇列）
        if (/^(公司介紹|聯絡店家)$/.test(text0.trim()) && seenRaw !== "1") {
          const website = validWebsiteUrl(await env.QUEUE.get(FIXFLOW_WEBSITE_URL_KEY).catch(() => null))
            || validWebsiteUrl(SHOP_CONFIG.shop.websiteProductUrl);
          const shop = SHOP_CONFIG.shop || {};
          const lines = [];
          if (text0.trim() === "公司介紹") {
            lines.push(shop.name ? `這裡是${shop.name}，提供${SHOP_CONFIG.industry}服務。`
              : `這裡提供${SHOP_CONFIG.industry}服務，登記後店家會跟你聯絡。`);
            if (shop.serviceArea) lines.push(`服務地區：${shop.serviceArea}`);
            if (shop.businessHours) lines.push(`營業時間：${shop.businessHours}`);
            lines.push(website ? `公司介紹：${website}` : "官網還沒設定，有問題直接傳訊息給我，或點下方選單登記，我幫你轉給店家。");
          } else {
            lines.push(shopPhone ? `店家電話：${shopPhone}，直接打過去就行。`
              : "店家電話還沒設定，直接傳訊息給我，我幫你登記並通知店家聯絡你。");
            if (shop.businessHours) lines.push(`營業時間：${shop.businessHours}`);
            if (website) lines.push(`公司介紹：${website}`);
          }
          await sendReply(fetchImpl, env, event.replyToken, lines.join("\n"), fixflowQuickReply([]));
          if (seenKey) scheduleBackground(env.QUEUE.put(seenKey, "1", { expirationTtl: QUEUE_TTL_SECONDS }));
          accepted++;
          continue;
        }
        // 取消意圖（事故：「取消這件/不用了」被併案追問、提醒不停）
        if (isCancelCaseText(text0) && !isButlerCommand(text0) && seenRaw !== "1") {
          const active = open && (open.status || "待處理") === "待處理" ? open
            : (last && (last.status || "待處理") === "待處理" ? last : null);
          if (seenKey) scheduleBackground(env.QUEUE.put(seenKey, "1", { expirationTtl: QUEUE_TTL_SECONDS }));
          accepted++;
          if (!active) {
            await sendReply(fetchImpl, env, event.replyToken,
              "好，沒問題。目前沒有進行中的案件，之後有需要再傳訊息給我就行 🙏", fixflowQuickReply([]));
            continue;
          }
          const cancelled = { ...active, status: "已取消", humanHandoff: false,
            cancelledAt: event.timestamp || Date.now(),
            messages: [...(active.messages || []), text0].slice(-30) };
          const cancelKey = `${event.timestamp || Date.now()}-fixflow-cancel-${active.leadId}`;
          await Promise.all([
            env.QUEUE.put(openKey, JSON.stringify(cancelled), { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {}),
            env.QUEUE.put(lastKey, JSON.stringify(cancelled), { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {}),
            updateFixflowCaseFlags(env, active.leadId,
              { status: "已取消", humanHandoff: false, cancelledAt: cancelled.cancelledAt }, src.userId),
            env.QUEUE.put(cancelKey, JSON.stringify({
              type: "fixflow_status", text: `【FixFlow 客人取消 ${active.leadId}】${text0}`,
              userId: src.userId, sourceType: "user", replyToken: event.replyToken || null,
              timestamp: event.timestamp || null, messageId: event.message.id || null,
              fixflow: { leadId: active.leadId, status: "已取消", customerUserId: src.userId,
                humanHandoff: false, cancelledAt: cancelled.cancelledAt,
                allMessages: cancelled.messages, eventLabel: "客人取消案件" },
            }), { expirationTtl: QUEUE_TTL_SECONDS }),
          ]);
          await sendReply(fetchImpl, env, event.replyToken,
            `好，案件 ${active.leadId} 已取消，不會再提醒店家聯絡。之後有需要再傳訊息給我就行 🙏`,
            fixflowQuickReply([]));
          scheduleBackground((async () => {
            const ownerCfg = ownerTargetsRaw;
            const targets = ownerCfg.ownerId
              ? [{ to: ownerCfg.ownerId, kind: "personal" }]
              : resolveOwnerTargets({ ...ownerCfg, stage: "complete" });
            const altText = `🚫【FixFlow 客人取消】案件 ${active.leadId} 客人表示取消（${text0}），請不用再聯絡，提醒已停止。`;
            const card = fixflowOwnerCard({
              leadId: active.leadId, isNew: false, category: active.category || SHOP_CONFIG.defaultCategory,
              urgency: active.urgency || "medium", emergency: false, info: active.info || {},
              missing: [], text: altText, titleOverride: "🚫 客人取消案件", altTextOverride: altText,
              sheetUrl: sheetUrlRaw || "",
            });
            await Promise.all(targets.map((t) =>
              sendPushMessagesDetailed(fetchImpl, env, t.to, [card], altText)));
            const raw = await env.QUEUE.get(cancelKey).catch(() => null);
            if (raw) { try { await syncFixflowRecord(env, fetchImpl, cancelKey, JSON.parse(raw), Date.now(), { ack: false }); } catch { /* cron */ } }
          })());
          continue;
        }
        // 找真人（2026-12-28 使用者定）：回覆通知店家真人接手＋推播老闆個人
        // 1 則＋暫停自動追問；老闆點已聯絡/已完成後恢復。重複喊不重推。
        if (isHumanHandoffText(text0) && !isButlerCommand(text0) && seenRaw !== "1") {
          accepted++;
          if (seenKey) scheduleBackground(env.QUEUE.put(seenKey, "1", { expirationTtl: QUEUE_TTL_SECONDS }));
          if (open && open.humanHandoff && (open.status || "待處理") === "待處理") {
            await sendReply(fetchImpl, env, event.replyToken,
              "已經通知店家真人接手了，他會直接跟你聯絡，先不用再補資料 🙏");
            continue;
          }
          // 無案/已完成案找真人防重複推播（per-user 冷卻 30 分鐘）
          const humanFlagRaw = await env.QUEUE.get(`fixflow:human:${src.userId}`).catch(() => null);
          let humanFlag = null;
          try { humanFlag = JSON.parse(humanFlagRaw || "null"); } catch { humanFlag = null; }
          const humanNow = event.timestamp || Date.now();
          if (humanFlag && humanNow - (humanFlag.at || 0) < 30 * 60 * 1000) {
            await sendReply(fetchImpl, env, event.replyToken,
              "已經通知店家真人接手了，他會直接跟你聯絡，先不用重複傳 🙏");
            continue;
          }
          await env.QUEUE.put(`fixflow:human:${src.userId}`, JSON.stringify({
            at: humanNow, leadId: open ? open.leadId : null,
          }), { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {});
          const activeOpen = open && (open.status || "待處理") === "待處理" ? open : null;
          const leadId = open ? open.leadId : null;
          const patch = { humanHandoff: true, humanRequestedAt: humanNow, photoOwnerNotified: false };
          if (activeOpen && leadId) {
            open = { ...open, ...patch, messages: [...(open.messages || []), text0].slice(-30) };
            await Promise.all([
              env.QUEUE.put(openKey, JSON.stringify(open), { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {}),
              env.QUEUE.put(lastKey, JSON.stringify(open), { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {}),
              updateFixflowCaseFlags(env, leadId, patch, src.userId),
            ]);
            const key = `${event.timestamp || Date.now()}-fixflow-human-${leadId}`;
            await env.QUEUE.put(key, JSON.stringify({
              type: "fixflow_status",
              text: `【FixFlow 客人找真人 ${leadId}】${text0}`,
              userId: src.userId, sourceType: "user",
              replyToken: event.replyToken || null, timestamp: event.timestamp || null,
              messageId: event.message.id || null,
              fixflow: { leadId, status: open.status || "待處理", customerUserId: src.userId,
                ...patch, allMessages: open.messages, eventLabel: "客人要求真人接手" },
            }), { expirationTtl: QUEUE_TTL_SECONDS });
            scheduleBackground((async () => {
              const raw = await env.QUEUE.get(key).catch(() => null);
              if (raw) { try { await syncFixflowRecord(env, fetchImpl, key, JSON.parse(raw), Date.now(), { ack: false }); } catch { /* cron 再同步 */ } }
            })());
          }
          const emergencyNow = classifyFixflow(text0).emergency;
          const replyText = "好，我通知店家真人接手 🙋 他會直接跟你聯絡，這邊先不追問資料了。"
            + (emergencyNow ? `狀況緊急的話${(SHOP_CONFIG.emergency && SHOP_CONFIG.emergency.genericSafety) || "先注意安全，有人受傷打 119。"}` : "");
          const ownerCfg = ownerTargetsRaw;
          const targets = ownerCfg.ownerId
            ? [{ to: ownerCfg.ownerId, kind: "personal" }]
            : resolveOwnerTargets({ ...ownerCfg, stage: "complete" });
          const humanInfo = (open && open.info) || info;
          const missingNow = open ? fixflowMissing(humanInfo, open.category || "") : [];
          const altText = `🙋【FixFlow 客人找真人】${leadId ? `案件 ${leadId}` : "尚未登記案件"}`
            + `${humanInfo.company || humanInfo.contactName ? `（${humanInfo.company || humanInfo.contactName}）` : ""}`
            + `${humanInfo.phone ? `，電話 ${humanInfo.phone}` : ""}，客人要求真人接手，自動追問已暫停，請盡快聯絡。`;
          const card = fixflowOwnerCard({
            leadId: leadId || "未登記", isNew: false,
            category: (open && open.category) || SHOP_CONFIG.defaultCategory,
            urgency: "high", emergency: emergencyNow, info: humanInfo, missing: missingNow,
            text: altText, titleOverride: "🙋 客人找真人", altTextOverride: altText,
            humanHandoff: true,
            sheetUrl: sheetUrlRaw || "",
          });
          await Promise.all([
            sendReply(fetchImpl, env, event.replyToken, replyText),
            targets.length
              ? Promise.all(targets.map((t) => sendPushMessagesDetailed(fetchImpl, env, t.to, [card], altText)))
              : Promise.resolve(),
          ]);
          continue;
        }
        // 真人接手期間：只短回已通知、不追問缺項（緊急/管家指令除外）；
        // 客人補的資訊默默併入案件，老闆看統整表就好
        if (open && open.humanHandoff && (open.status || "待處理") === "待處理"
            && !isButlerCommand(text0) && !classifyFixflow(text0).emergency && seenRaw !== "1") {
          accepted++;
          if (seenKey) scheduleBackground(env.QUEUE.put(seenKey, "1", { expirationTtl: QUEUE_TTL_SECONDS }));
          const mergedInfo = {
            phone: info.phone || open.info?.phone || "",
            area: info.area || open.info?.area || "",
            address: info.address || open.info?.address || "",
            preferredTime: info.preferredTime || open.info?.preferredTime || "",
            doorType: info.doorType || open.info?.doorType || "",
            symptom: info.symptom || open.info?.symptom || "",
            company: info.company || open.info?.company || "",
            contactName: info.contactName || open.info?.contactName || "",
          };
          open = { ...open, info: mergedInfo, messages: [...(open.messages || []), text0].slice(-30) };
          await Promise.all([
            env.QUEUE.put(openKey, JSON.stringify(open), { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {}),
            env.QUEUE.put(lastKey, JSON.stringify(open), { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {}),
          ]);
          const key = `${event.timestamp || Date.now()}-fixflow-human-note-${open.leadId}`;
          await env.QUEUE.put(key, JSON.stringify({
            type: "fixflow_status",
            text: `【FixFlow 真人接手補充 ${open.leadId}】${text0}`,
            userId: src.userId, sourceType: "user",
            replyToken: event.replyToken || null, timestamp: event.timestamp || null,
            messageId: event.message.id || null,
            fixflow: { leadId: open.leadId, status: open.status || "待處理",
              customerUserId: src.userId, humanHandoff: true,
              ...mergedInfo, missing: fixflowMissing(mergedInfo, open.category || ""),
              allMessages: open.messages, eventLabel: "真人接手期間客人補充" },
          }), { expirationTtl: QUEUE_TTL_SECONDS });
          scheduleBackground((async () => {
            const raw = await env.QUEUE.get(key).catch(() => null);
            if (raw) { try { await syncFixflowRecord(env, fetchImpl, key, JSON.parse(raw), Date.now(), { ack: false }); } catch { /* cron 再同步 */ } }
          })());
          await sendReply(fetchImpl, env, event.replyToken,
            "收到，我記下來了。已經通知店家真人接手，他會直接跟你聯絡 🙏");
          continue;
        }
        // 禮貌短句：友善短回，不回卡、不改案件（截圖「謝謝」回整張卡教訓）
        if (isPoliteText(text0) && seenRaw !== "1"
            && (!open || (open.status || "待處理") === "待處理"
              || ["已聯絡", "已完成", "已關閉", "已取消"].includes(open.status))) {
          if (!open || (open.status || "待處理") !== "待處理") {
            await sendReply(fetchImpl, env, event.replyToken,
              `不客氣 🙏 之後${SHOP_CONFIG.productName}有狀況，直接傳訊息或點下方選單登記就行。`,
              fixflowQuickReply([]));
            if (seenKey) scheduleBackground(env.QUEUE.put(seenKey, "1", { expirationTtl: QUEUE_TTL_SECONDS }));
            accepted++;
            continue;
          }
          const openMissing = fixflowMissing(open.info || {}, open.category || "");
          await sendReply(fetchImpl, env, event.replyToken,
            openMissing.length
              ? `不客氣。再麻煩你補${fixflowMissingShort(openMissing).join("、")}，我就幫你把訂單成立。`
              : "不客氣，店家確認後會跟你聯絡。有照片也可以直接傳給我，我幫你附上。",
            fixflowQuickReply(openMissing, open.leadId));
          if (seenKey) scheduleBackground(env.QUEUE.put(seenKey, "1", { expirationTtl: QUEUE_TTL_SECONDS }));
          accepted++;
          continue;
        }
        // 新意圖衝突：未結案件中傳不同分類需求，不直接改舊案分類。
        // 舊案資料已齊全→直接開新案；未齊全→文字確認另外登記或併入。
        const incomingCls = classifyFixflow(text0);
        // 已完成/已聯絡/已關閉後傳新故障關鍵字開新案（事故：併回舊案老闆沒收到新通知）
        const settledStatus = open && ["已聯絡", "已完成", "已關閉", "已取消"].includes(open.status);
        const faultSignal = Boolean(info.symptom
          || /維修|修理|壞了|不開|不關|卡住|異音|感應不到|沒反應|很慢|緊急/.test(text0));
        if (settledStatus && !wantsNew && isFixflowText(text0) && faultSignal
            && !isButlerCommand(text0)) {
          wantsNew = true;
        }
        const intentSignal = /新機安裝|估價|詢價|保養|安裝/.test(text0)
          || Boolean(info.symptom) || /維修|修理/.test(text0);
        const intentConflict = Boolean(open && !wantsNew && isFixflowText(text0)
          && (open.status || "待處理") === "待處理"
          && !incomingCls.emergency && open.category
          && incomingCls.category !== open.category
          && !(open.category === "緊急")
          && intentSignal);
        if (intentConflict && seenRaw !== "1") {
          const openMissing = fixflowMissing(open.info || {}, open.category || "");
          if (openMissing.length === 0) {
            wantsNew = true; // 舊案已成立，新需求另外開案
          } else {
            // 記住原意圖訊息（事故：點併入這件後原需求消失）
            open = { ...open, pendingIntent: { text: text0, category: incomingCls.category,
              at: event.timestamp || Date.now() } };
            await Promise.all([
              env.QUEUE.put(openKey, JSON.stringify(open), { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {}),
              env.QUEUE.put(lastKey, JSON.stringify(open), { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {}),
            ]);
            await sendReply(fetchImpl, env, event.replyToken,
              `這是要另外登記${incomingCls.category}嗎？上一件${open.category}還差${fixflowMissingShort(openMissing).join("、")}，我先不混在一起，你點下面選一下。`,
              { items: quickItems([
                [`另外登記${incomingCls.category}`, `另外登記${incomingCls.category}`],
                ["併入這件", "併入這件"],
              ]) });
            if (seenKey) scheduleBackground(env.QUEUE.put(seenKey, "1", { expirationTtl: QUEUE_TTL_SECONDS }));
            accepted++;
            continue;
          }
        }
        const mergeChoice = Boolean(open && /^併入這件/.test(text0.trim()));
        const pendingIntentText = open && open.pendingIntent ? open.pendingIntent.text : "";
        if (pendingIntentText && (mergeChoice || wantsNew)) {
          const pendingInfo = extractFixflowInfo(pendingIntentText);
          const mergedPending = { ...pendingInfo };
          for (const [k, v] of Object.entries(info)) if (v) mergedPending[k] = v;
          info = mergedPending;
        }
        const routeFixflow = !isButlerCommand(text0)
          && (isFixflowText(text0) || mergeChoice || (open && !wantsNew)
            || (wantsNew && Boolean(open || pendingIntentText)));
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
            leadId = fixflowLeadId(stamp, seq);
            mergedInfo = { ...info };
            // 另外登記/結案後新故障帶舊案聯絡資料（不帶舊時間/舊症狀）
            if (wantsNew && open && open.info) {
              for (const k of ["company", "contactName", "phone", "area", "address", "doorType"]) {
                if (!mergedInfo[k] && open.info[k]) mergedInfo[k] = open.info[k];
              }
            }
            allMessages = pendingIntentText && pendingIntentText !== text0
              ? [pendingIntentText, text0] : [text0];
            // 無案先傳的位置附上新案
            let pendingLoc = null;
            try { pendingLoc = JSON.parse(pendingLocationRaw || "null"); } catch { pendingLoc = null; }
            if (pendingLoc && pendingLoc.address) {
              const locInfo = pendingLoc.info || extractFixflowInfo(pendingLoc.address);
              if (!mergedInfo.address && locInfo.address) mergedInfo.address = locInfo.address;
              if (!mergedInfo.address) mergedInfo.address = String(pendingLoc.address).slice(0, 80);
              if (!mergedInfo.area && locInfo.area) mergedInfo.area = locInfo.area;
              allMessages = [...allMessages, `位置：${pendingLoc.address}`];
            }
            createdAt = event.timestamp || Date.now();
          } else {
            leadId = open.leadId;
            mergedInfo = {
              phone: info.phone || open.info?.phone || "",
              area: info.area || open.info?.area || "",
              address: info.address || open.info?.address || "",
              preferredTime: info.preferredTime || open.info?.preferredTime || "",
              doorType: info.doorType || open.info?.doorType || "",
              symptom: info.symptom || open.info?.symptom || "",
              company: info.company || open.info?.company || "",
              contactName: info.contactName || open.info?.contactName || "",
            };
            allMessages = mergeChoice && pendingIntentText
              ? [...(open.messages || []), pendingIntentText, text0]
              : [...(open.messages || []), text0];
            createdAt = open.createdAt || event.timestamp || Date.now();
          }
          // 分類以開案為準，補充訊息不改分類（新意圖已在上方攔截確認）；
          // 緊急詞出現才升級緊急，急迫度取較高者
          let freshCls = classifyFixflow(pendingIntentText && wantsNew ? pendingIntentText : text0);
          if (mergeChoice && pendingIntentText) {
            // 併入不改分類，但症狀/急迫度吸收原意圖
            const pCls = classifyFixflow(pendingIntentText);
            freshCls = { ...freshCls, urgency: pCls.urgency === "high" ? "high" : freshCls.urgency };
          }
          const prevMissing = isNew ? null : fixflowMissing(open.info || {}, open.category || "");
          const cls = isNew ? freshCls : {
            category: freshCls.emergency ? "緊急" : (open.category || freshCls.category),
            urgency: (freshCls.urgency === "high" || open.urgency === "high") ? "high" : (open.urgency || freshCls.urgency),
            emergency: Boolean(open.emergency || freshCls.emergency),
            safety: freshCls.safety || open.safety || "",
          };
          const missing = fixflowMissing(mergedInfo, cls.category);
          const received = isNew ? [] : fixflowReceivedLabels(open.info || {}, mergedInfo);
          const becameComplete = !isNew && prevMissing && prevMissing.length > 0 && missing.length === 0;
          // 確認資訊後要修改：補正訊息併案後重出訂單成立卡再確認一次，
          // 並通知老闆資訊已修改（1 則）
          const infoChanged = !isNew && ["company", "contactName", "area", "address",
            "phone", "preferredTime", "doorType", "symptom"].some(
            (k) => mergedInfo[k] && mergedInfo[k] !== ((open.info || {})[k] || ""));
          const corrected = Boolean(!isNew && open.awaitingCorrection && missing.length === 0 && infoChanged);
          const replyMode = isNew ? "new-card" : (becameComplete || corrected) ? "complete-card" : "supplement-text";
          const notifyOwner = Boolean(isNew || becameComplete || corrected || (freshCls.emergency && !(open && open.emergency)));
          // 佇列先寫（2026-12-28 15:10 教訓）：LINE API 卡住/handler 中斷時
          // 案件不能整筆消失；agent 背景同步看得到，delivery 狀態事後補記 diag。
          const record = {
            ...toQueueRecord(event),
            type: "fixflow",
            text: `【FixFlow${isNew ? "新案件" : "補充"} ${leadId}】${text0}`,
            fixflow: {
              leadId, isNew, category: cls.category, urgency: cls.urgency,
              emergency: cls.emergency, safety: cls.safety, area: mergedInfo.area, address: mergedInfo.address || "",
              phone: mergedInfo.phone, preferredTime: mergedInfo.preferredTime, doorType: mergedInfo.doorType,
              symptom: mergedInfo.symptom, company: mergedInfo.company, contactName: mergedInfo.contactName || "",
              missing, allMessages, createdAt, photos, photoCount: photos.length,
              replyMode, received, notifyOwner,
              infoConfirmed: corrected ? false : Boolean(!isNew && open.infoConfirmed),
              awaitingCorrection: Boolean(!isNew && open.awaitingCorrection && !corrected),
              humanHandoff: Boolean(!isNew && open.humanHandoff),
              ...(corrected ? { ownerTitleOverride: "✏️ 資訊已修改", eventLabel: "客人修改資訊" } : {}),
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
            ownerConfig: ownerTargetsRaw, sheetUrl: sheetUrlRaw,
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
            infoConfirmed: record.fixflow.infoConfirmed,
            awaitingCorrection: record.fixflow.awaitingCorrection,
            humanHandoff: record.fixflow.humanHandoff,
            pendingIntent: (isNew || mergeChoice) ? null : (open && open.pendingIntent) || null,
          };
          await Promise.all([
            env.QUEUE.put(openKey, JSON.stringify(openState), { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {}),
            env.QUEUE.put(`fixflow:last:${src.userId}`, JSON.stringify(openState), { expirationTtl: QUEUE_TTL_SECONDS }).catch(() => {}),
            isNew && pendingPhotos.length
              ? env.QUEUE.delete(pendingPhotosKey).catch(() => {})
              : Promise.resolve(),
            isNew && pendingLocationRaw
              ? env.QUEUE.delete(pendingLocationKey).catch(() => {})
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
                infoConfirmed: record.fixflow.infoConfirmed,
                awaitingCorrection: record.fixflow.awaitingCorrection,
                humanHandoff: record.fixflow.humanHandoff,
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
      // 佇列寫入與 pending 旗標平行（少一趟 KV 往返，poller 更早醒）
      await Promise.all([
        env.QUEUE.put(key, JSON.stringify(toQueueRecord(event)), {
          expirationTtl: QUEUE_TTL_SECONDS,
        }),
        markPending(env),
      ]);
      accepted++;
      // 秒回（reply 不扣額度）＋快速回覆按鈕；失敗不影響已存佇列
      await sendReply(fetchImpl, env, event.replyToken, ACK_TEXT, true);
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
    const listedNames = await listKvKeys(env);
    const messages = [];
    for (const name of listedNames) {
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
        "X-Line-Retry-Key": crypto.randomUUID(),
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
    ctx.waitUntil(loadShopConfig(env).catch(() => {}).then(() => handleScheduled(env, fetch, Date.now())).catch(() => {}));
  },
};
