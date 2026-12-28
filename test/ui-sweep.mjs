// FixFlow LINE 介面全站偵測（可重跑）：node test/ui-sweep.mjs
// 逐張卡片跑邊界情境，檢查 LINE Flex 規格與可用性：
// altText ≤400、按鈕/快速回覆標籤 ≤20 字、URI scheme、postback 可解析、
// 無 undefined/NaN、長文字截斷不爆版、客戶卡不含案件表連結。
// 有問題 exit 1 並列出；全過印 PASS 數。改卡片後重跑防回歸。
import {
  fixflowCustomerCard, fixflowOwnerCard, fixflowQuickReply,
  fixflowDailySummaryText, parsePostback, reminderCard, listCard, QUICK_REPLY,
} from "../worker.js";

let pass = 0;
const failures = [];
function check(name, cond, detail = "") {
  if (cond) { pass++; } else { failures.push(`${name}${detail ? ` — ${detail}` : ""}`); }
}

function collectButtons(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (node.type === "button" && node.action) out.push(node);
  for (const v of Object.values(node)) {
    if (Array.isArray(v)) v.forEach((x) => collectButtons(x, out));
    else if (v && typeof v === "object") collectButtons(v, out);
  }
  return out;
}
function collectTexts(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (node.type === "text" && typeof node.text === "string") out.push(node.text);
  for (const v of Object.values(node)) {
    if (Array.isArray(v)) v.forEach((x) => collectTexts(x, out));
    else if (v && typeof v === "object") collectTexts(v, out);
  }
  return out;
}

function auditCard(name, card, { forbidSheet = false } = {}) {
  const json = JSON.stringify(card);
  check(`${name}: altText ≤400`, (card.altText || "").length <= 400, `len=${(card.altText || "").length}`);
  check(`${name}: altText 非空`, Boolean(card.altText));
  check(`${name}: 無 undefined/NaN`, !/undefined|NaN/.test(json));
  check(`${name}: payload <30KB`, json.length < 30000, `len=${json.length}`);
  if (forbidSheet) check(`${name}: 不含案件表連結`, !json.includes("spreadsheets"));
  for (const btn of collectButtons(card.contents)) {
    const a = btn.action;
    check(`${name}: 按鈕標籤「${a.label}」≤20字`, [...String(a.label)].length <= 20);
    if (a.type === "uri") check(`${name}: URI scheme 合法 ${a.label}`, /^(tel:|https:\/\/)/.test(a.uri), a.uri);
    if (a.type === "postback") check(`${name}: postback 可解析 ${a.label}`, Boolean(parsePostback(a.data)), a.data);
  }
  for (const t of collectTexts(card.contents)) {
    check(`${name}: 文字節點 ≤120字`, [...t].length <= 120, t.slice(0, 40));
  }
}

const longInfo = {
  company: "台中市北屯區超級長的連鎖便利商店股份有限公司泰山門市分公司".repeat(2),
  area: "台中市北屯區水景里景賢路二百一十五號旁邊的大樓一樓店面",
  phone: "0912345678", preferredTime: "明天下午三點半之後都可以",
  doorType: "自動門", symptom: "感應不到人門完全不開還一直發出異音",
};
const emptyInfo = { company: "", area: "", phone: "", preferredTime: "", doorType: "", symptom: "" };
const sheetUrl = "https://docs.google.com/spreadsheets/d/TESTSHEET/edit";
const allMissing = ["門的種類（自動門/玻璃門/鐵捲門）", "門的狀況（不開/不關/卡住/異音）",
  "公司/門市或聯絡人姓名", "地址（縣市區＋路名門牌）", "聯絡電話", "方便聯絡的時間"];

// 客戶案件卡：新案全缺 / 資料齊全 / 長資料 / 緊急
auditCard("客戶卡-新案全缺", fixflowCustomerCard({
  leadId: "FF-20261228-001", isNew: true, category: "自動門維修", urgency: "high",
  emergency: false, safety: "", info: emptyInfo, missing: allMissing, shopPhone: "04-2291-1234",
}), { forbidSheet: true });
auditCard("客戶卡-資料齊全長資料", fixflowCustomerCard({
  leadId: "FF-20261228-002", isNew: false, category: "自動門維修", urgency: "high",
  emergency: false, safety: "", info: longInfo, missing: [], shopPhone: "04-2291-1234",
}), { forbidSheet: true });
auditCard("客戶卡-緊急", fixflowCustomerCard({
  leadId: "FF-20261228-003", isNew: true, category: "緊急", urgency: "high",
  emergency: true, safety: "先切掉門的電源、不要硬拉門片；有人受傷先打 119，並讓傷者離開門的作動範圍。",
  info: longInfo, missing: ["聯絡電話"], shopPhone: "04-2291-1234",
}), { forbidSheet: true });
auditCard("客戶卡-無店家電話", fixflowCustomerCard({
  leadId: "FF-20261228-004", isNew: true, category: "產品詢價", urgency: "medium",
  emergency: false, safety: "", info: emptyInfo, missing: allMissing, shopPhone: "",
}), { forbidSheet: true });

// 老闆通知卡：新案 / 資料齊全 / 沒電話 / 補照片 / 逾時提醒 / 長訊息
auditCard("老闆卡-新案", fixflowOwnerCard({
  leadId: "FF-20261228-001", isNew: true, category: "自動門維修", urgency: "high",
  emergency: false, info: { ...emptyInfo, doorType: "自動門", symptom: "門卡住" },
  missing: allMissing.slice(2), text: "新案件，自動門門卡住", sheetUrl,
}));
auditCard("老闆卡-資料齊全長資料", fixflowOwnerCard({
  leadId: "FF-20261228-002", isNew: false, category: "自動門維修", urgency: "high",
  emergency: false, info: longInfo, missing: [], text: "x".repeat(500), sheetUrl,
}));
const noPhoneCard = fixflowOwnerCard({
  leadId: "FF-20261228-005", isNew: true, category: "保養維護", urgency: "medium",
  emergency: false, info: emptyInfo, missing: allMissing, text: "自動門保養", sheetUrl: "",
});
auditCard("老闆卡-沒電話沒案件表", noPhoneCard);
check("老闆卡-沒電話不顯示撥號", !JSON.stringify(noPhoneCard).includes("一鍵撥號"));
check("老闆卡-沒設定不顯示案件表", !JSON.stringify(noPhoneCard).includes("案件表"));
auditCard("老闆卡-補照片", fixflowOwnerCard({
  leadId: "FF-20261228-006", isNew: false, category: "自動門維修", urgency: "high",
  emergency: false, info: longInfo, missing: [], text: "📷 客戶補傳照片",
  photoCount: 3, sheetUrl, titleOverride: "📷 客戶補照片", altTextOverride: "📷【FixFlow 補照片】FF-20261228-006",
}));
auditCard("老闆卡-逾時提醒", fixflowOwnerCard({
  leadId: "FF-20261228-007", isNew: false, category: "緊急", urgency: "high",
  emergency: true, info: longInfo, missing: [], text: "⏰ 還沒聯絡",
  sheetUrl, titleOverride: "⏰ 還沒聯絡（第 2 次提醒）",
  altTextOverride: `⏰【FixFlow 還沒聯絡】案件 FF-20261228-007 ${longInfo.company} 電話 ${longInfo.phone}`,
}));

// 情境按鈕：各缺項情境標籤長度與數量
for (const [name, missing] of [
  ["全缺", allMissing], ["缺門種", ["門的種類（自動門/玻璃門/鐵捲門）"]],
  ["缺狀況", ["門的狀況（不開/不關/卡住/異音）"]], ["缺時間", ["方便聯絡的時間"]],
  ["缺聯絡資訊", ["公司/門市或聯絡人姓名", "地址（縣市區＋路名門牌）", "聯絡電話"]], ["齊全", []],
]) {
  const qr = fixflowQuickReply(missing);
  check(`情境按鈕-${name}: 1–13 顆`, qr.items.length >= 1 && qr.items.length <= 13, `n=${qr.items.length}`);
  for (const item of qr.items) {
    check(`情境按鈕-${name}: 標籤「${item.action.label}」≤20字`, [...item.action.label].length <= 20);
    if (item.action.type === "postback") {
      check(`情境按鈕-${name}: postback 可解析`, Boolean(parsePostback(item.action.data)));
    }
  }
}
for (const item of QUICK_REPLY.items) {
  check(`管家按鈕: 標籤「${item.action.label}」≤20字`, [...item.action.label].length <= 20);
}

// 每日彙總：15 件未處理（含長公司名）截斷與長度
const many = Array.from({ length: 15 }, (_, i) => ({
  leadId: `FF-20261228-${String(i + 1).padStart(3, "0")}`, status: "待處理",
  createdAt: i, emergency: i === 0, missing: i % 3 ? [] : ["聯絡電話"],
  info: { ...longInfo },
}));
const summary = fixflowDailySummaryText(many, sheetUrl);
check("每日彙總: 含總數與截斷提示", summary.includes("15 件未處理") && summary.includes("還有 5 件"));
check("每日彙總: 長度合理 <2000", summary.length < 2000, `len=${summary.length}`);
check("每日彙總: 無 undefined", !summary.includes("undefined"));

// 管家卡片
auditCard("提醒卡", reminderCard({ title: "出門", detail: "帶鑰匙".repeat(50), id: "r1" }));
auditCard("清單卡", listCard());

console.log(`UI sweep: ${pass} PASS, ${failures.length} FAIL`);
for (const f of failures) console.log(`  FAIL ${f}`);
process.exit(failures.length ? 1 : 0);
