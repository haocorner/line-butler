import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { verifySignature, shouldAccept, handleRequest, handleScheduled, fixflowReminderDue, taipeiParts, resolveOwnerTargets } from "../worker.js";

const SECRET = "test-channel-secret";
const QUEUE_TOKEN = "test-queue-token";

function sign(body) {
  return createHmac("sha256", SECRET).update(body).digest("base64");
}

function mockKV() {
  const store = new Map();
  return {
    store,
    async put(k, v) { store.set(k, v); },
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async delete(k) { store.delete(k); },
    listCalls: 0,
    async list() { this.listCalls++; return { keys: [...store.keys()].map((name) => ({ name })) }; },
  };
}

function mockEnv(kv) {
  return {
    QUEUE: kv,
    LINE_CHANNEL_SECRET: SECRET,
    LINE_CHANNEL_ACCESS_TOKEN: "test-access-token",
    QUEUE_TOKEN,
    FIXFLOW_RETRY_DELAY_MS: "10",
  };
}

function textEvent({ sourceType = "user", mentionees = null, id = "m1", text = "明天早上8點提醒我出門" } = {}) {
  const source = { type: sourceType, userId: "U123" };
  if (sourceType === "group") source.groupId = "G123";
  if (sourceType === "room") source.roomId = "R123";
  const message = { id, type: "text", text };
  if (mentionees) message.mention = { mentionees };
  return { type: "message", timestamp: 1797660000000, replyToken: "reply-token-1", source, message };
}

async function postWebhook(env, events, { signature } = {}) {
  const body = JSON.stringify({ destination: "Uxxx", events });
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return new Response("{}", { status: 200 });
  };
  const req = new Request("https://worker.example/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Line-Signature": signature ?? sign(body) },
    body,
  });
  const res = await handleRequest(req, env, fetchImpl);
  return { res, calls, body: await res.clone().json().catch(() => null) };
}

test("簽章：正確簽章通過、錯誤簽章拒絕", async () => {
  const body = JSON.stringify({ events: [] });
  assert.equal(await verifySignature(SECRET, body, sign(body)), true);
  assert.equal(await verifySignature(SECRET, body, sign(body + "tamper")), false);
  assert.equal(await verifySignature(SECRET, body, ""), false);
  assert.equal(await verifySignature("", body, sign(body)), false);
});

test("webhook：錯誤簽章回 401 且不存佇列", async () => {
  const kv = mockKV();
  const { res } = await postWebhook(mockEnv(kv), [textEvent()], { signature: "bad-signature" });
  assert.equal(res.status, 401);
  assert.equal(kv.store.size, 0);
});

test("mention 過濾：1:1 保留、群組 @自己保留、群組沒@丟棄、@別人丟棄", () => {
  assert.equal(shouldAccept(textEvent({ sourceType: "user" })), true);
  assert.equal(shouldAccept(textEvent({ sourceType: "group", mentionees: [{ isSelf: true }] })), true);
  assert.equal(shouldAccept(textEvent({ sourceType: "group" })), false);
  assert.equal(shouldAccept(textEvent({ sourceType: "group", mentionees: [{ isSelf: false }] })), false);
  assert.equal(shouldAccept(textEvent({ sourceType: "room", mentionees: [{ isSelf: true }] })), true);
  assert.equal(shouldAccept({ type: "follow", source: { type: "user" } }), false);
  assert.equal(shouldAccept(textEvent({ sourceType: "user" }) && { ...textEvent(), message: { id: "x", type: "image" } }), false);
});

test("webhook：接受的訊息存 KV 並秒回 reply；沒@的群組訊息不儲存", async () => {
  const kv = mockKV();
  const events = [
    textEvent({ sourceType: "group", mentionees: [{ isSelf: true }], id: "m-accept" }),
    textEvent({ sourceType: "group", id: "m-drop" }),
  ];
  const { res, calls, body } = await postWebhook(mockEnv(kv), events);
  assert.equal(res.status, 200);
  assert.equal(body.accepted, 1);
  assert.equal(kv.store.size, 2); // 訊息 + pending 旗標
  const [stored] = [...kv.store.entries()].filter(([k]) => k !== "__pending__").map(([, v]) => JSON.parse(v));
  assert.equal(stored.text, "明天早上8點提醒我出門");
  assert.equal(stored.groupId, "G123");
  assert.equal(stored.sourceType, "group");
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /api\.line\.me\/v2\/bot\/message\/reply/);
  assert.equal(JSON.parse(calls[0].opts.body).messages[0].text, "收到，我先記下來");
});

test("/queue 與 /ack：需 Bearer；ack 刪除已處理訊息", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  await postWebhook(env, [textEvent({ id: "a" }), textEvent({ id: "b" })]);
  assert.equal(kv.store.size, 3); // 2 訊息 + pending 旗標

  const noAuth = await handleRequest(new Request("https://w/queue"), env);
  assert.equal(noAuth.status, 401);

  const auth = { headers: { Authorization: `Bearer ${QUEUE_TOKEN}` } };
  const listRes = await handleRequest(new Request("https://w/queue", auth), env);
  const list = await listRes.json();
  assert.equal(list.count, 2);
  assert.equal(kv.store.size, 3); // 列出不刪除

  const ackRes = await handleRequest(
    new Request("https://w/ack", {
      method: "POST",
      headers: { ...auth.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ keys: [list.messages[0].key] }),
    }),
    env,
  );
  assert.equal((await ackRes.json()).deleted, 1);
  assert.equal(kv.store.size, 2); // 剩 1 訊息 + 旗標
});

test("/push：需 Bearer，呼叫 LINE push API 並回傳結果", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return new Response("{}", { status: 200 });
  };
  const noAuth = await handleRequest(
    new Request("https://w/push", { method: "POST", body: JSON.stringify({ to: "G1", text: "hi" }) }),
    env, fetchImpl,
  );
  assert.equal(noAuth.status, 401);
  assert.equal(calls.length, 0);

  const res = await handleRequest(
    new Request("https://w/push", {
      method: "POST",
      headers: { Authorization: `Bearer ${QUEUE_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ to: "G123", text: "時間到了" }),
    }),
    env, fetchImpl,
  );
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /api\.line\.me\/v2\/bot\/message\/push/);
  assert.equal(JSON.parse(calls[0].opts.body).to, "G123");
});

test("/health：免授權回 ok，不洩漏設定", async () => {
  const res = await handleRequest(new Request("https://w/health"), mockEnv(mockKV()));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, fixflow: "module-paused-butler-2026-12-30", fixflowPaused: false });
});

test("/queue：沒訊息時不呼叫 KV list（省免費額度）；ack 不撤旗標、旗標夠舊才撤", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  const auth = { headers: { Authorization: `Bearer ${QUEUE_TOKEN}` } };

  // 空佇列連問 5 次：只 get 旗標，list 0 次
  for (let i = 0; i < 5; i++) {
    const res = await handleRequest(new Request("https://w/queue", auth), env);
    assert.equal((await res.json()).count, 0);
  }
  assert.equal(kv.listCalls, 0);

  // 有訊息：旗標在，/queue 才 list 並回訊息（旗標本身不算訊息）
  await postWebhook(env, [textEvent({ id: "only" })]);
  const list = await (await handleRequest(new Request("https://w/queue", auth), env)).json();
  assert.equal(list.count, 1);
  assert.equal(kv.listCalls, 1);

  // ack 清空訊息但不撤旗標（防競態誤清新訊息旗標，2026-12-28）
  await handleRequest(
    new Request("https://w/ack", {
      method: "POST",
      headers: { ...auth.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ keys: [list.messages[0].key] }),
    }),
    env,
  );
  assert.equal(kv.store.size, 1); // 只剩 pending 旗標
  // 旗標夠舊後 /queue 列空撤旗標，之後又回到不 list
  kv.store.set("__pending__", String(Date.now() - 200000));
  const res = await handleRequest(new Request("https://w/queue", auth), env);
  assert.equal((await res.json()).count, 0);
  assert.equal(kv.store.size, 0);
  const before = kv.listCalls;
  const res2 = await handleRequest(new Request("https://w/queue", auth), env);
  assert.equal((await res2.json()).count, 0);
  assert.equal(kv.listCalls, before);
});

import { keywordReply, normalizeKeyword } from "../worker.js";

test("關鍵字：精確命中秒回、不進佇列、附快速回覆按鈕", async () => {
  for (const kw of ["功能", "清單", "額度", "撿漏", "補貨", "提醒", "查詢", "說明"]) {
    const kv = mockKV();
    const { res, calls, body } = await postWebhook(mockEnv(kv), [textEvent({ text: kw, id: "kw-" + kw })]);
    assert.equal(res.status, 200);
    assert.equal(body.accepted, 1);
    assert.equal(kv.store.size, 0, kw + " 不應進佇列");
    assert.equal(calls.length, 1);
    const msg = JSON.parse(calls[0].opts.body).messages[0];
    if (kw === "清單") { assert.equal(msg.type, "flex"); }
    else { assert.equal(msg.text, keywordReply(kw)); assert.equal(msg.quickReply.items.length, 4); }
  }
});

test("關鍵字：群組 @自己＋關鍵字命中；沒@的關鍵字仍丟棄", async () => {
  const kv = mockKV();
  const { calls, body } = await postWebhook(mockEnv(kv), [
    textEvent({ sourceType: "group", mentionees: [{ isSelf: true }], text: "@大拇哥管家 功能", id: "g1" }),
    textEvent({ sourceType: "group", text: "功能", id: "g2" }),
  ]);
  assert.equal(body.accepted, 1);
  assert.equal(kv.store.size, 0);
  assert.equal(calls.length, 1);
  assert.match(JSON.parse(calls[0].opts.body).messages[0].text, /提醒/);
});

test("關鍵字：未命中照舊進佇列；正規化去空白與@前綴", async () => {
  assert.equal(normalizeKeyword("  功能  "), "功能");
  assert.equal(normalizeKeyword("@大拇哥管家 額度"), "額度");
  assert.equal(keywordReply("功能介紹"), null);
  const kv = mockKV();
  const { calls, body } = await postWebhook(mockEnv(kv), [textEvent({ text: "明天提醒我", id: "n1" })]);
  assert.equal(body.accepted, 1);
  assert.ok(kv.store.size >= 1);
  assert.equal(JSON.parse(calls[0].opts.body).messages[0].text, "收到，我先記下來");
});

import { reminderCard, listCard, parsePostback } from "../worker.js";

test("Flex：提醒卡片含完成/延後 postback 按鈕與 altText fallback", () => {
  const card = reminderCard({ title: "出門", detail: "早上8點", id: "r1" });
  assert.equal(card.type, "flex");
  assert.match(card.altText, /出門/);
  const btns = card.contents.footer.contents;
  assert.equal(btns[0].action.data, "action=done&id=r1");
  assert.equal(btns[1].action.data, "action=snooze&id=r1");
  assert.equal(parsePostback("action=done&id=r1").action, "done");
  assert.equal(parsePostback("action=hack&id=r1"), null);
  assert.equal(parsePostback("garbage"), null);
  assert.equal(listCard().type, "flex");
});

test("Flex：清單關鍵字回卡片不進佇列；postback 進佇列＋reply確認；假postback丟棄", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  const r1 = await postWebhook(env, [textEvent({ text: "清單", id: "list1" })]);
  assert.equal(JSON.parse(r1.calls[0].opts.body).messages[0].type, "flex");
  const pb = { type: "postback", timestamp: 1797660001000, replyToken: "rt-pb",
    source: { type: "user", userId: "U123" }, postback: { data: "action=snooze&id=r9" } };
  const fake = { ...pb, postback: { data: "action=hack" } };
  const r2 = await postWebhook(env, [pb, fake]);
  assert.equal(r2.body.accepted, 1);
  const records = [...kv.store.entries()].filter(([k]) => k !== "__pending__").map(([, v]) => JSON.parse(v));
  assert.equal(records.length, 1);
  assert.equal(records[0].type, "postback");
  assert.match(records[0].text, /延後一天/);
  assert.match(JSON.parse(r2.calls[0].opts.body).messages[0].text, /記下了/);
});

test("/push：帶 card 送 Flex、格式錯退回純文字", async () => {
  const env = mockEnv(mockKV());
  const calls = [];
  const fetchImpl = async (url, opts) => { calls.push({ url, opts }); return new Response("{}", { status: 200 }); };
  const mk = (body) => new Request("https://w/push", { method: "POST",
    headers: { Authorization: `Bearer ${QUEUE_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(body) });
  await handleRequest(mk({ to: "U1", text: "出門", card: { title: "出門", detail: "8點", id: "r2" } }), env, fetchImpl);
  assert.equal(JSON.parse(calls[0].opts.body).messages[0].type, "flex");
  await handleRequest(mk({ to: "U1", text: "出門", card: { nope: 1 } }), env, fetchImpl);
  assert.equal(JSON.parse(calls[1].opts.body).messages[0].type, "text");
});

// ---------- FixFlow 示範版 ----------
import { isFixflowText, classifyFixflow, extractFixflowInfo } from "../worker.js";

function queueRecords(kv) {
  return [...kv.store.entries()]
    .filter(([k]) => !k.startsWith("fixflow:") && k !== "__pending__")
    .map(([, v]) => JSON.parse(v));
}

test("FixFlow 路由：自動門關鍵字命中、舊冷氣與一般訊息不命中、分類與資訊擷取", () => {
  assert.equal(isFixflowText("自動門感應不到人，門不開，想預約維修"), true);
  assert.equal(isFixflowText("維修"), true);
  assert.equal(isFixflowText("鐵捲門遙控器沒反應"), true);
  assert.equal(isFixflowText("冷氣不冷"), false);
  assert.equal(isFixflowText("廚房水管漏水"), false);
  assert.equal(isFixflowText("明天早上8點提醒我出門"), false);
  assert.equal(isFixflowText("查清單"), false);
  assert.equal(isFixflowText("出門買東西"), false);
  assert.equal(classifyFixflow("自動門感應不到").category, "自動門維修");
  assert.equal(classifyFixflow("自動門感應不到").urgency, "high");
  assert.equal(classifyFixflow("想新裝自動門估價").category, "新機安裝");
  assert.equal(classifyFixflow("想新機安裝自動門，請估價").category, "新機安裝");
  assert.equal(classifyFixflow("自動門估價").category, "新機安裝");
  assert.equal(classifyFixflow("自動門定期保養").category, "保養維護");
  assert.equal(classifyFixflow("LTN 機組詢價").category, "產品詢價");
  assert.equal(classifyFixflow("HOTRON 感應器多少錢").category, "產品詢價");
  assert.equal(isFixflowText("想詢價玻璃門"), true);
  assert.equal(classifyFixflow("自動門夾到人").emergency, true);
  const info = extractFixflowInfo("台中市西屯區，電話0912-345-678，明天下午3點方便");
  assert.equal(info.phone, "0912345678");
  assert.match(info.area, /西屯區/);
  assert.match(info.preferredTime, /明天下午3點/);
});

test("FixFlow 新案件：秒回追問缺資訊、建案進佇列、案件編號格式", async () => {
  const kv = mockKV();
  const { calls, body } = await postWebhook(mockEnv(kv), [
    textEvent({ text: "自動門感應不到人，門不開，想預約維修", id: "ff1" }),
  ]);
  assert.equal(body.accepted, 1);
  const msgs = JSON.parse(calls[0].opts.body).messages;
  assert.equal(msgs[0].type, "text");
  assert.match(msgs[0].text, /我先幫你登記/);
  const replyMsg = msgs[1];
  assert.equal(replyMsg.type, "flex");
  const reply = replyMsg.altText;
  assert.match(reply, /FF-\d{8}-001/);
  assert.match(reply, /公司\/門市名稱，或你的姓名/);
  assert.match(reply, /地址（縣市區＋路名門牌）/);
  assert.match(reply, /聯絡電話/);
  assert.match(reply, /不亂報/);
  const [rec] = queueRecords(kv);
  assert.equal(rec.type, "fixflow");
  assert.equal(rec.fixflow.isNew, true);
  assert.equal(rec.fixflow.category, "自動門維修");
  assert.deepEqual(rec.fixflow.missing, ["公司/門市或聯絡人姓名", "地址（縣市區＋路名門牌）", "聯絡電話", "方便聯絡的時間"]);
  assert.equal(rec.fixflow.doorType, "自動門");
  assert.match(rec.fixflow.symptom, /感應不到|門不開/);
});

test("FixFlow 補充併案：補區域電話時間併同一案不重複建案；管家指令不併案", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  await postWebhook(env, [textEvent({ text: "自動門門卡住", id: "ff2a" })]);
  const r2 = await postWebhook(env, [
    textEvent({ text: "泰山門市 台中市西屯區文心路三段100號 0912345678 明天下午方便", id: "ff2b" }),
  ]);
  const reply2 = JSON.parse(r2.calls[0].opts.body).messages[0].altText;
  assert.match(reply2, /訂單成立/);
  assert.match(reply2, /FF-\d{8}-001/);
  const recs = queueRecords(kv);
  assert.equal(recs.length, 2);
  assert.equal(recs[1].fixflow.leadId, recs[0].fixflow.leadId);
  assert.equal(recs[1].fixflow.isNew, false);
  assert.deepEqual(recs[1].fixflow.missing, []);
  // 未結案件期間的提醒指令仍走管家，不併案
  const r3 = await postWebhook(env, [textEvent({ text: "明天早上8點提醒我出門", id: "ff2c" })]);
  assert.equal(JSON.parse(r3.calls[0].opts.body).messages[0].text, "收到，我先記下來");
  assert.equal(queueRecords(kv)[2].type, undefined);
});

test("FixFlow 緊急：夾到人秒回安全提醒並標記緊急", async () => {
  const kv = mockKV();
  const { calls } = await postWebhook(mockEnv(kv), [
    textEvent({ text: "自動門夾到人了", id: "ff3" }),
  ]);
  const msgs = JSON.parse(calls[0].opts.body).messages;
  assert.equal(msgs[0].type, "text");
  const replyMsg = msgs[1];
  assert.equal(replyMsg.type, "flex");
  const reply = msgs[0].text + replyMsg.altText;
  assert.match(reply, /緊急/);
  assert.match(reply, /切掉門的電源/);
  assert.match(reply, /119/);
  const [rec] = queueRecords(kv);
  assert.equal(rec.fixflow.emergency, true);
  assert.equal(rec.fixflow.urgency, "high");
  assert.equal(rec.fixflow.category, "緊急");
});

test("FixFlow 去重：同一 webhookEventId 重送不重複建案不重複回覆", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  const ev = { ...textEvent({ text: "車庫門遙控器沒反應", id: "ff4" }), webhookEventId: "evt-dup-1" };
  const r1 = await postWebhook(env, [ev]);
  const r2 = await postWebhook(env, [ev]);
  assert.equal(r1.body.accepted, 1);
  assert.equal(r2.body.accepted, 0);
  assert.equal(r2.calls.length, 0);
  assert.equal(queueRecords(kv).length, 1);
});

test("FixFlow 邊界：群組維修訊息不走接單；/queue 不列內部 key；結案後開新案", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  const g = await postWebhook(env, [
    textEvent({ sourceType: "group", mentionees: [{ isSelf: true }], text: "@大拇哥管家 自動門不開", id: "ff5g" }),
  ]);
  assert.equal(JSON.parse(g.calls[0].opts.body).messages[0].text, "收到，我先記下來");
  await postWebhook(env, [textEvent({ text: "自動門不開", id: "ff5a" })]);
  const auth = { headers: { Authorization: `Bearer ${QUEUE_TOKEN}` } };
  const list = await (await handleRequest(new Request("https://w/queue", auth), env)).json();
  assert.equal(list.count, 2); // 群組訊息 + FixFlow 案件，內部 key 不列
  assert.ok(list.messages.every((m) => !m.key.startsWith("fixflow:")));
  // 結案
  const close = await handleRequest(new Request("https://w/fixflow/close", {
    method: "POST", headers: { ...auth.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ userId: "U123" }),
  }), env);
  assert.equal((await close.json()).ok, true);
  const r = await postWebhook(env, [textEvent({ text: "鐵捲門門異音", id: "ff5b" })]);
  assert.match(JSON.parse(r.calls[0].opts.body).messages[1].altText, /FF-\d{8}-002/);
});

test("FixFlow 實測情境：先傳「維修」再傳完整維修訊息，兩則都有秒回、併同一案", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  const r1 = await postWebhook(env, [textEvent({ text: "維修", id: "ff6a" })]);
  assert.match(JSON.parse(r1.calls[0].opts.body).messages[1].altText, /FF-\d{8}-001/);
  const r2 = await postWebhook(env, [
    textEvent({ text: "自動門感應不到人，門不開，想預約維修", id: "ff6b" }),
  ]);
  const reply2msg = JSON.parse(r2.calls[0].opts.body).messages[0];
  assert.equal(reply2msg.type, "text"); // 補充未齊只回文字，不重複卡片
  assert.match(reply2msg.text, /收到了/);
  assert.match(reply2msg.text, /姓名/);
  const auth = { headers: { Authorization: `Bearer ${QUEUE_TOKEN}` } };
  const list = await (await handleRequest(new Request("https://w/queue", auth), env)).json();
  assert.equal(list.count, 2);
});

test("pending 旗標競態：ack 不清旗標；新旗標列空不清、舊旗標才清", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  await postWebhook(env, [textEvent({ text: "自動門不開", id: "ff7a" })]);
  const auth = { headers: { Authorization: `Bearer ${QUEUE_TOKEN}` } };
  const list1 = await (await handleRequest(new Request("https://w/queue", auth), env)).json();
  assert.equal(list1.count, 1);
  // ack 已處理訊息後，旗標必須還在（新訊息可能正寫入、list 看不到）
  await handleRequest(new Request("https://w/ack", {
    method: "POST", headers: { ...auth.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ keys: [list1.messages[0].key] }),
  }), env);
  assert.ok(kv.store.has("__pending__"));
  // 佇列空但旗標新（<180 秒）：不清，下一輪再 list
  const list2 = await (await handleRequest(new Request("https://w/queue", auth), env)).json();
  assert.equal(list2.count, 0);
  assert.ok(kv.store.has("__pending__"));
  // 旗標夠舊：清掉，之後 /queue 直接回空不 list
  kv.store.set("__pending__", String(Date.now() - 200000));
  await handleRequest(new Request("https://w/queue", auth), env);
  assert.equal(kv.store.has("__pending__"), false);
});

test("秒回失敗重試：帶快速回覆被拒時退回純文字再送", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  const ev = textEvent({ text: "自動門感應不到人，門不開，想預約維修", id: "ff8" });
  const body = JSON.stringify({ destination: "Uxxx", events: [ev] });
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push(JSON.parse(opts.body));
    return calls.length === 1
      ? new Response(JSON.stringify({ message: "Invalid quickReply property" }), { status: 400 })
      : new Response("{}", { status: 200 });
  };
  const req = new Request("https://worker.example/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Line-Signature": sign(body) },
    body,
  });
  const res = await handleRequest(req, env, fetchImpl);
  assert.equal(res.status, 200);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].messages[1].quickReply);
  assert.equal(calls[1].messages[0].quickReply, undefined);
  assert.match(calls[1].messages[0].text, /FF-\d{8}-001/);
});

test("FixFlow 即時老闆通知：新案推、補充未齊不推、資料齊全推、一般訊息不推", async () => {
  const kv = mockKV();
  kv.store.set("fixflow:owner", "U-owner");
  const env = mockEnv(kv);
  const pushes = (calls) => calls.filter((c) => c.url.includes("/push"));
  const r1 = await postWebhook(env, [textEvent({ text: "自動門感應不到人，門不開", id: "ffo1" })]);
  assert.equal(pushes(r1.calls).length, 1);
  const ownerBody = JSON.parse(pushes(r1.calls)[0].opts.body);
  assert.equal(ownerBody.to, "U-owner");
  assert.match(ownerBody.messages[0].altText, /新案件/);
  assert.match(ownerBody.messages[0].altText, /FF-\d{8}-001/);
  assert.match(ownerBody.messages[0].altText, /還缺/);
  // 補充但未齊（只補電話）不推老闆
  const r2 = await postWebhook(env, [textEvent({ text: "0912345678", id: "ffo2" })]);
  assert.equal(pushes(r2.calls).length, 0);
  // 補齊推一次，且公司名擷取正確（不是地點）
  const r3 = await postWebhook(env, [
    textEvent({ text: "泰山門市 台中市北屯區景賢路215號 明天下午方便", id: "ffo3" }),
  ]);
  assert.equal(pushes(r3.calls).length, 1);
  assert.match(JSON.parse(pushes(r3.calls)[0].opts.body).messages[0].altText, /資料齊全/);
  assert.match(JSON.parse(pushes(r3.calls)[0].opts.body).messages[0].altText, /泰山門市/);
  const recs = queueRecords(kv);
  assert.equal(recs[2].fixflow.company, "泰山門市");
  assert.equal(recs[2].fixflow.ownerNotified, true);
  // 一般管家訊息不推老闆
  const r4 = await postWebhook(env, [textEvent({ text: "明天早上8點提醒我出門", id: "ffo4" })]);
  assert.equal(pushes(r4.calls).length, 0);
});

test("FixFlow 緊急補充也即時推老闆；/fixflow/owner 需授權", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  const noAuth = await handleRequest(new Request("https://worker.example/fixflow/owner", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ userId: "U-owner" }),
  }), env, async () => new Response("{}"));
  assert.equal(noAuth.status, 401);
  const okRes = await handleRequest(new Request("https://worker.example/fixflow/owner", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${QUEUE_TOKEN}` },
    body: JSON.stringify({ userId: "U-owner" }),
  }), env, async () => new Response("{}"));
  assert.equal(okRes.status, 200);
  assert.equal(kv.store.get("fixflow:owner"), "U-owner");
  await postWebhook(env, [textEvent({ text: "自動門門異音", id: "ffe1" })]);
  const r2 = await postWebhook(env, [textEvent({ text: "門夾到人了", id: "ffe2" })]);
  const pushes = r2.calls.filter((c) => c.url.includes("/push"));
  assert.equal(pushes.length, 1);
  assert.match(JSON.parse(pushes[0].opts.body).messages[0].altText, /緊急案件/);
});

test("FixFlow 秒回失敗：push 補送客戶確認，不無聲消失", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  const body = JSON.stringify({ destination: "Uxxx", events: [
    textEvent({ text: "自動門感應不到人，門不開，想預約維修", id: "ffr1" }),
  ]});
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    if (url.includes("/reply")) return new Response("{}", { status: 400 });
    return new Response("{}", { status: 200 });
  };
  const req = new Request("https://worker.example/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Line-Signature": sign(body) },
    body,
  });
  await handleRequest(req, env, fetchImpl);
  const pushes = calls.filter((c) => c.url.includes("/push"));
  assert.equal(pushes.length, 1);
  assert.equal(JSON.parse(pushes[0].opts.body).to, "U123");
  assert.match(JSON.parse(pushes[0].opts.body).messages[0].text, /FF-\d{8}-001/);
  assert.equal(queueRecords(kv)[0].fixflow.replyDelivered, true);
});

test("FixFlow reply token 單次使用：第二次用同一 token 回 400 時不重試、push 補送", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  const usedTokens = new Set();
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push({ url, body });
    if (url.includes("/reply")) {
      if (usedTokens.has(body.replyToken)) {
        return new Response(JSON.stringify({ message: "Invalid reply token" }), { status: 400 });
      }
      usedTokens.add(body.replyToken);
      // 模擬 token 已被消耗但這次回覆被拒（例如格式問題在消耗後才發現）
      return new Response(JSON.stringify({ message: "Invalid reply token" }), { status: 400 });
    }
    return new Response("{}", { status: 200 });
  };
  const ev = textEvent({ text: "新案件，自動門門卡住", id: "fft1" });
  const body = JSON.stringify({ destination: "Uxxx", events: [ev] });
  const req = new Request("https://worker.example/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Line-Signature": sign(body) },
    body,
  });
  const res = await handleRequest(req, env, fetchImpl);
  assert.equal(res.status, 200);
  const replies = calls.filter((c) => c.url.includes("/reply"));
  assert.equal(replies.length, 1); // token 只用一次，不做無效重試
  const pushes = calls.filter((c) => c.url.includes("/push"));
  assert.equal(pushes.length, 1); // push 補送客戶
  assert.match(pushes[0].body.messages[0].text, /FF-\d{8}-001/);
  assert.equal(queueRecords(kv).length, 1); // 案件有進佇列
  const diag = JSON.parse(kv.store.get("fixflow:diag"));
  assert.equal(diag[0].reply.status, 400);
  assert.match(diag[0].reply.error, /Invalid reply token/);
  assert.equal(diag[0].fallbackPush.ok, true);
});

test("FixFlow LINE API 卡住：逾時後 push 補送、案件仍進佇列不消失", async () => {
  const kv = mockKV();
  kv.store.set("fixflow:owner", "U-owner");
  const env = mockEnv(kv);
  env.LINE_API_TIMEOUT_MS = 50;
  const calls = [];
  const fetchImpl = (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body) });
    if (url.includes("/reply")) return new Promise(() => {}); // 永遠不回
    return Promise.resolve(new Response("{}", { status: 200 }));
  };
  const ev = textEvent({ text: "新案件，自動門門卡住", id: "fft2" });
  const body = JSON.stringify({ destination: "Uxxx", events: [ev] });
  const req = new Request("https://worker.example/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Line-Signature": sign(body) },
    body,
  });
  const started = Date.now();
  const res = await handleRequest(req, env, fetchImpl);
  assert.equal(res.status, 200);
  assert.ok(Date.now() - started < 3000, "handler 不應被卡住的 LINE API 拖死");
  assert.equal(queueRecords(kv).length, 1);
  const pushes = calls.filter((c) => c.url.includes("/push"));
  assert.equal(pushes.length, 2); // 老闆通知＋客戶補送
  const diag = JSON.parse(kv.store.get("fixflow:diag"));
  assert.match(diag[0].reply.error, /timeout/);
  assert.equal(diag[0].ownerPush.ok, true);
  assert.equal(diag[0].fallbackPush.ok, true);
});

test("/fixflow/diag：需授權，回最近投遞狀態且不含 token", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  await postWebhook(env, [textEvent({ text: "自動門門卡住", id: "ffd1" })]);
  const noAuth = await handleRequest(new Request("https://worker.example/fixflow/diag"), env);
  assert.equal(noAuth.status, 401);
  const res = await handleRequest(new Request("https://worker.example/fixflow/diag", {
    headers: { Authorization: `Bearer ${QUEUE_TOKEN}` },
  }), env);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.diag.length, 1);
  assert.equal(data.diag[0].reply.ok, true);
  assert.ok(!JSON.stringify(data).includes("reply-token"));
});

// ---------- FixFlow 介面：卡片＋情境按鈕＋老闆通知卡 ----------
import { fixflowCustomerCard, fixflowOwnerCard, fixflowQuickReply, telUri, fixflowTroubleshootCard, FIXFLOW_COLORS } from "../worker.js";

function flexTexts(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (node.type === "text" && typeof node.text === "string") out.push(node.text);
  for (const v of Object.values(node)) {
    if (Array.isArray(v)) v.forEach((x) => flexTexts(x, out));
    else if (v && typeof v === "object") flexTexts(v, out);
  }
  return out;
}
function flexButtons(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (node.type === "button") out.push(node);
  for (const v of Object.values(node)) {
    if (Array.isArray(v)) v.forEach((x) => flexButtons(x, out));
    else if (v && typeof v === "object") flexButtons(v, out);
  }
  return out;
}

test("介面：客戶卡片編號大字、缺項清單、打給店家/傳照片按鈕、altText 完整", () => {
  const card = fixflowCustomerCard({
    leadId: "FF-20261228-003", isNew: true, category: "自動門維修", urgency: "high",
    emergency: false, safety: "",
    info: { company: "", area: "台中市北屯區", phone: "", preferredTime: "", doorType: "自動門", symptom: "門卡住" },
    missing: ["公司/門市或聯絡人姓名", "聯絡電話", "方便聯絡的時間"],
    shopPhone: "04-2291-1234",
  });
  assert.equal(card.type, "flex");
  assert.match(card.altText, /FF-20261228-003/);
  assert.match(card.altText, /姓名/);
  const texts = flexTexts(card.contents);
  assert.ok(texts.includes("FF-20261228-003"));
  assert.ok(texts.some((t) => t.includes("台中市北屯區")));
  assert.ok(texts.filter((t) => t === "待補").length >= 3);
  const btns = flexButtons(card.contents);
  assert.equal(btns[0].action.uri, "tel:+886422911234");
  assert.match(btns[1].action.data, /action=fixflow_photo/);
  assert.equal(telUri("0912-345-678"), "tel:+886912345678");
  // 手機寬度：卡片內文字不放超長字串
  assert.ok(texts.every((t) => t.length <= 80));
});

test("介面：老闆通知卡一鍵撥號/導航/已聯絡；沒電話不顯示撥號鈕", () => {
  const card = fixflowOwnerCard({
    leadId: "FF-20261228-003", isNew: true, category: "自動門維修", urgency: "high",
    emergency: false,
    info: { company: "泰山門市", area: "台中市北屯區", phone: "0912345678", preferredTime: "明天下午", doorType: "自動門", symptom: "門卡住" },
    missing: [], text: "自動門門卡住", photoCount: 2,
  });
  const btns = flexButtons(card.contents);
  assert.equal(btns[0].action.uri, "tel:+886912345678");
  assert.match(btns[1].action.uri, /google\.com\/maps\/search/);
  assert.match(decodeURIComponent(btns[1].action.uri), /泰山門市/);
  assert.equal(btns[2].action.data, "action=fixflow_contacted&id=FF-20261228-003");
  assert.ok(flexTexts(card.contents).some((t) => t.includes("已傳 2 張照片")));
  const noPhone = fixflowOwnerCard({
    leadId: "FF-1", isNew: true, category: "產品詢價", urgency: "medium", emergency: false,
    info: { company: "", area: "", phone: "", preferredTime: "", doorType: "", symptom: "" },
    missing: ["聯絡電話"], text: "LTN 詢價",
  });
  assert.ok(flexButtons(noPhone.contents).every((b) => !String(b.action.uri || "").startsWith("tel:")));
});

test("介面：情境按鈕依缺項切換；FixFlow 秒回帶情境按鈕、管家維持原按鈕", async () => {
  const labels = (qr) => qr.items.map((i) => i.action.label);
  assert.ok(labels(fixflowQuickReply([])).some((l) => l.includes("緊急")));
  assert.ok(labels(fixflowQuickReply(["方便聯絡的時間"])).some((l) => l.includes("明天下午")));
  assert.ok(labels(fixflowQuickReply(["故障問題簡易說明（門卡住/感應不到/異音/遙控沒反應）"])).some((l) => l.includes("感應不到")));
  const kv = mockKV();
  const env = mockEnv(kv);
  const r1 = await postWebhook(env, [textEvent({ text: "自動門門卡住", id: "ui1" })]);
  const msg = JSON.parse(r1.calls[0].opts.body).messages[1];
  assert.equal(msg.type, "flex");
  assert.ok(msg.quickReply.items.length >= 3);
  assert.ok(msg.quickReply.items.every((i) => !["提醒", "清單", "查詢", "說明"].includes(i.action.label)));
  const r2 = await postWebhook(env, [textEvent({ text: "功能", id: "ui2" })]);
  const kwMsg = JSON.parse(r2.calls[0].opts.body).messages[0];
  assert.deepEqual(kwMsg.quickReply.items.map((i) => i.action.label), ["提醒", "清單", "查詢", "說明"]);
});

test("介面：老闆點已聯絡更新狀態進佇列；客戶點傳照片引導傳圖", async () => {
  const kv = mockKV();
  kv.store.set("fixflow:owner", "U-owner");
  const env = mockEnv(kv);
  await postWebhook(env, [textEvent({ text: "自動門門卡住 泰山門市 台中市北屯區景賢路215號 0912345678 明天下午方便", id: "ui3a" })]);
  const leadId = queueRecords(kv)[0].fixflow.leadId;
  const pb = { type: "postback", timestamp: 1797660002000, replyToken: "rt-owner",
    source: { type: "user", userId: "U-owner" },
    postback: { data: `action=fixflow_contacted&id=${leadId}` } };
  const r = await postWebhook(env, [pb]);
  assert.equal(r.body.accepted, 1);
  assert.match(JSON.parse(r.calls[0].opts.body).messages[0].text, /已聯絡/);
  const statusRec = queueRecords(kv).find((x) => x.type === "fixflow_status");
  assert.equal(statusRec.fixflow.status, "已聯絡");
  assert.equal(JSON.parse(kv.store.get(`fixflow:case:${leadId}`)).status, "已聯絡");
  assert.equal(JSON.parse(kv.store.get("fixflow:open:U123")).status, "已聯絡");
  const pbPhoto = { type: "postback", timestamp: 1797660003000, replyToken: "rt-photo",
    source: { type: "user", userId: "U123" },
    postback: { data: `action=fixflow_photo&id=${leadId}` } };
  const rp = await postWebhook(env, [pbPhoto]);
  assert.match(JSON.parse(rp.calls[0].opts.body).messages[0].text, /照片傳給我/);
});

test("照片：有未結案件直接傳附案秒回；重送去重仍回確認不重複附案", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  const img = (id) => ({ type: "message", timestamp: 1797660004000, replyToken: "rt-img-" + id,
    webhookEventId: "evt-" + id,
    source: { type: "user", userId: "U123" }, message: { id, type: "image" } });
  await postWebhook(env, [textEvent({ text: "自動門門卡住", id: "ui4a" })]);
  const r1 = await postWebhook(env, [img("img1")]);
  assert.equal(r1.body.accepted, 1);
  assert.match(JSON.parse(r1.calls[0].opts.body).messages[0].text, /照片收到了，已附到案件/);
  const photoRec = queueRecords(kv).find((x) => x.type === "fixflow_photo");
  assert.equal(photoRec.fixflow.photoCount, 1);
  assert.equal(JSON.parse(kv.store.get("fixflow:open:U123")).photos.length, 1);
  const r2 = await postWebhook(env, [img("img1")]);
  assert.equal(r2.body.accepted, 1);
  assert.match(JSON.parse(r2.calls[0].opts.body).messages[0].text, /已經收到了/);
  assert.equal(queueRecords(kv).filter((x) => x.type === "fixflow_photo").length, 1);
  assert.equal(JSON.parse(kv.store.get("fixflow:open:U123")).photos.length, 1);
});

test("照片：已聯絡後直接傳附到案件秒回＋老闆推一次；第二張不重推", async () => {
  const kv = mockKV();
  kv.store.set("fixflow:owner", "U-owner");
  const env = mockEnv(kv);
  const img = (id) => ({ type: "message", timestamp: 1797660005000, replyToken: "rt-img-" + id,
    webhookEventId: "evt-" + id,
    source: { type: "user", userId: "U123" }, message: { id, type: "image" } });
  await postWebhook(env, [textEvent({ text: "自動門門卡住 泰山門市 台中市北屯區景賢路215號 0912345678 明天下午方便", id: "ph1a" })]);
  const leadId = queueRecords(kv)[0].fixflow.leadId;
  await postWebhook(env, [{ type: "postback", timestamp: 1797660005100, replyToken: "rt-owner",
    source: { type: "user", userId: "U-owner" },
    postback: { data: `action=fixflow_contacted&id=${leadId}` } }]);
  assert.equal(JSON.parse(kv.store.get("fixflow:open:U123")).status, "已聯絡");
  // 沒先點「傳照片」按鈕、直接傳圖（FF-004 實測情境）
  const r1 = await postWebhook(env, [img("img-c1")]);
  assert.equal(r1.body.accepted, 1);
  const reply = r1.calls.find((c) => c.url.includes("/reply"));
  assert.match(JSON.parse(reply.opts.body).messages[0].text, new RegExp(`照片收到了，已附到案件 ${leadId}`));
  const ownerPushes = r1.calls.filter((c) => c.url.includes("/push")
    && JSON.parse(c.opts.body).to === "U-owner");
  assert.equal(ownerPushes.length, 1);
  const ownerMsg = JSON.parse(ownerPushes[0].opts.body).messages[0];
  assert.equal(ownerMsg.type, "flex");
  assert.match(ownerMsg.altText, /補照片/);
  const photoRec = queueRecords(kv).find((x) => x.type === "fixflow_photo");
  assert.equal(photoRec.fixflow.photoCount, 1);
  assert.equal(photoRec.fixflow.status, "已聯絡");
  const r2 = await postWebhook(env, [img("img-c2")]);
  assert.match(JSON.parse(r2.calls.find((c) => c.url.includes("/reply")).opts.body).messages[0].text, /第 2 張/);
  assert.equal(r2.calls.filter((c) => c.url.includes("/push")).length, 0);
});

test("照片：已關閉案件傳照片附到最近案件；無案件先留著開案自動附上；群組圖片丟棄", async () => {
  const kv = mockKV();
  kv.store.set("fixflow:owner", "U-owner");
  const env = mockEnv(kv);
  const img = (id, source = { type: "user", userId: "U123" }) => ({
    type: "message", timestamp: 1797660006000, replyToken: "rt-img-" + id,
    webhookEventId: "evt-" + id, source, message: { id, type: "image" } });
  // 無案件：秒回說明＋照片留著
  const r0 = await postWebhook(env, [img("img-n0")]);
  assert.equal(r0.body.accepted, 1);
  assert.match(JSON.parse(r0.calls[0].opts.body).messages[0].text, /照片收到了，先幫你留著/);
  assert.equal(JSON.parse(kv.store.get("fixflow:pending-photos:U123")).length, 1);
  // 開案自動附上先傳的照片
  await postWebhook(env, [textEvent({ text: "自動門門卡住", id: "ph2a" })]);
  const leadId = queueRecords(kv).find((x) => x.type === "fixflow").fixflow.leadId;
  assert.equal(queueRecords(kv).find((x) => x.type === "fixflow").fixflow.photoCount, 1);
  assert.equal(kv.store.has("fixflow:pending-photos:U123"), false);
  // 結案後 open 刪除、last 保留，傳照片仍附到最近案件
  const close = await handleRequest(new Request("https://w/fixflow/close", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${QUEUE_TOKEN}` },
    body: JSON.stringify({ userId: "U123" }),
  }), env, async () => new Response("{}", { status: 200 }));
  assert.equal((await close.json()).ok, true);
  assert.equal(kv.store.has("fixflow:open:U123"), false);
  assert.equal(JSON.parse(kv.store.get("fixflow:last:U123")).status, "已關閉");
  const r1 = await postWebhook(env, [img("img-closed")]);
  assert.equal(r1.body.accepted, 1);
  assert.match(JSON.parse(r1.calls.find((c) => c.url.includes("/reply")).opts.body).messages[0].text,
    new RegExp(`照片收到了，已附到案件 ${leadId}（第 2 張）`));
  assert.equal(queueRecords(kv).filter((x) => x.type === "fixflow_photo").length, 1);
  // 群組圖片（非 @）維持丟棄、不回覆
  const rg = await postWebhook(env, [img("img-group", { type: "group", groupId: "G123", userId: "U123" })]);
  assert.equal(rg.body.accepted, 0);
  assert.equal(rg.calls.length, 0);
});

test("介面：Flex 被拒退純文字（客戶 reply 與老闆 push）", async () => {
  const kv = mockKV();
  kv.store.set("fixflow:owner", "U-owner");
  const env = mockEnv(kv);
  const ev = textEvent({ text: "自動門門卡住", id: "ui5" });
  const body = JSON.stringify({ destination: "Uxxx", events: [ev] });
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const payload = JSON.parse(opts.body);
    calls.push({ url, payload });
    if (payload.messages.some((m) => m.type === "flex")) {
      return new Response(JSON.stringify({ message: "Invalid flex message" }), { status: 400 });
    }
    return new Response("{}", { status: 200 });
  };
  const req = new Request("https://worker.example/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Line-Signature": sign(body) },
    body,
  });
  const res = await handleRequest(req, env, fetchImpl);
  assert.equal(res.status, 200);
  const replies = calls.filter((c) => c.url.includes("/reply"));
  assert.equal(replies.length, 2);
  assert.equal(replies[1].payload.messages[0].type, "text");
  assert.match(replies[1].payload.messages[0].text, /FF-\d{8}-001/);
  const pushes = calls.filter((c) => c.url.includes("/push"));
  assert.equal(pushes.length, 2);
  assert.equal(pushes[1].payload.messages[0].type, "text");
  assert.match(pushes[1].payload.messages[0].text, /新案件/);
  assert.equal(queueRecords(kv)[0].fixflow.replyDelivered, true);
  assert.equal(queueRecords(kv)[0].fixflow.ownerNotified, true);
});

test("FixFlow 手動模式韌性：投遞走 waitUntil，webhook 先回 200、diag 背景必寫", async () => {
  const kv = mockKV();
  const env = { ...mockEnv(kv), FIXFLOW_RETRY_DELAY_MS: "10" };
  await kv.put("fixflow:owner", "U-owner");
  const body = JSON.stringify({ destination: "Uxxx", events: [
    textEvent({ text: "新案件，自動門門卡住", id: "ff-manual-1" }),
  ] });
  const releasers = [];
  const fetchImpl = (url, opts) => new Promise((resolve) => {
    releasers.push(() => resolve(new Response("{}", { status: 200 })));
  });
  const releaseFetch = () => { while (releasers.length) releasers.shift()(); };
  const background = [];
  const ctx = { waitUntil: (p) => background.push(p) };
  const req = new Request("https://worker.example/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Line-Signature": sign(body) },
    body,
  });
  const res = await handleRequest(req, env, fetchImpl, ctx);
  assert.equal(res.status, 200); // LINE API 卡住也不拖 webhook
  assert.equal(background.length, 1);
  // 案件已落地、投遞 pending
  assert.equal(queueRecords(kv)[0].fixflow.delivery, "pending");
  const releaseTimer = setInterval(releaseFetch, 20);
  try { await Promise.all(background); } finally { clearInterval(releaseTimer); }
  const diag = JSON.parse(kv.store.get("fixflow:diag"));
  assert.equal(diag.length, 1);
  assert.equal(diag[0].reply.ok, true);
});

test("FixFlow 補送：pending 案件 redeliver 補 push 客戶＋老闆；已送達不重送", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  await kv.put("fixflow:owner", "U-owner");
  const key = "1798443039021-m-pending";
  await kv.put(key, JSON.stringify({
    type: "fixflow", text: "【FixFlow新案件 FF-20261228-005】新案件，自動門門卡住",
    userId: "U123", sourceType: "user", timestamp: 1798443039021,
    fixflow: {
      leadId: "FF-20261228-005", isNew: true, category: "自動門維修", urgency: "high",
      emergency: false, doorType: "自動門", symptom: "門卡住", company: "", area: "",
      phone: "", preferredTime: "", missing: ["公司或門市名稱", "聯絡電話"],
      allMessages: ["新案件，自動門門卡住"], photoCount: 0,
      ownerNotified: false, replyDelivered: false, delivery: "pending",
    },
  }));
  const calls = [];
  const fetchImpl = async (url, opts) => { calls.push({ url, opts }); return new Response("{}", { status: 200 }); };
  const auth = { headers: { Authorization: `Bearer ${QUEUE_TOKEN}`, "Content-Type": "application/json" } };
  const res = await handleRequest(new Request("https://w/fixflow/redeliver", {
    method: "POST", ...auth, body: JSON.stringify({ key }),
  }), env, fetchImpl);
  const out = await res.json();
  assert.equal(out.ok, true);
  assert.equal(out.delivery, "delivered");
  assert.equal(calls.filter((c) => c.url.includes("/push")).length, 2); // 客戶＋老闆
  const rec = JSON.parse(kv.store.get(key));
  assert.equal(rec.fixflow.replyDelivered, true);
  assert.equal(rec.fixflow.ownerNotified, true);
  assert.equal(rec.fixflow.redeliverAttempts, 1);
  const diag = JSON.parse(kv.store.get("fixflow:diag"));
  assert.equal(diag[diag.length - 1].redeliver, true);
  // 再呼叫不重送
  const res2 = await handleRequest(new Request("https://w/fixflow/redeliver", {
    method: "POST", ...auth, body: JSON.stringify({ key }),
  }), env, fetchImpl);
  assert.equal((await res2.json()).skipped, "already-delivered");
  assert.equal(calls.filter((c) => c.url.includes("/push")).length, 2);
});

test("FixFlow 投遞全失敗：diag 必寫、案件標 failed 不卡 pending", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  await kv.put("fixflow:owner", "U-owner");
  const body = JSON.stringify({ destination: "Uxxx", events: [
    textEvent({ text: "新案件，自動門門卡住", id: "ff-manual-2" }),
  ] });
  const fetchImpl = async () => { throw new Error("network down"); };
  const req = new Request("https://worker.example/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Line-Signature": sign(body) },
    body,
  });
  const res = await handleRequest(req, env, fetchImpl);
  assert.equal(res.status, 200);
  const rec = queueRecords(kv)[0];
  assert.equal(rec.fixflow.delivery, "failed");
  assert.equal(rec.fixflow.replyDelivered, false);
  const diag = JSON.parse(kv.store.get("fixflow:diag"));
  assert.equal(diag.length, 1);
  assert.equal(diag[0].reply.ok, false);
});

test("路由原則：未結案件中補充資料/一般短句都併案回案件卡，管家指令才回管家", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  await kv.put("fixflow:owner", "U-owner");
  const r1 = await postWebhook(env, [textEvent({ text: "新案件，自動門門卡住", id: "rt1" })]);
  const leadId = queueRecords(kv)[0].fixflow.leadId;
  // 補充資料併案、回案件卡（不是管家 ack）
  const r2 = await postWebhook(env, [textEvent({ text: "泰山門市 台中市北屯區景賢路215號 0912-345-678 明天下午方便", id: "rt2" })]);
  const card2 = JSON.parse(r2.calls[0].opts.body).messages[0];
  assert.equal(card2.type, "flex");
  assert.match(card2.altText, new RegExp(leadId));
  assert.match(card2.altText, /訂單成立/);
  assert.equal(queueRecords(kv)[1].fixflow.leadId, leadId);
  // 一般短句也併案、不跳回管家
  const r3 = await postWebhook(env, [textEvent({ text: "好，謝謝你喔，麻煩盡快", id: "rt3" })]);
  const card3 = JSON.parse(r3.calls[0].opts.body).messages[0];
  assert.equal(card3.type, "text"); // 已成立後短句只回文字，不重複卡片
  assert.equal(queueRecords(kv)[2].fixflow.leadId, leadId);
  // 明確管家指令回管家
  const r4 = await postWebhook(env, [textEvent({ text: "查清單", id: "rt4" })]);
  assert.equal(queueRecords(kv)[3].type, undefined);
  const r5 = await postWebhook(env, [textEvent({ text: "明天早上8點提醒我出門", id: "rt5" })]);
  assert.equal(JSON.parse(r5.calls[0].opts.body).messages[0].text, "收到，我先記下來");
});

test("路由原則：open 遺失時強補充從佇列最近案件找回併案；結案後關鍵字開新案", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  await kv.put("fixflow:owner", "U-owner");
  await postWebhook(env, [textEvent({ text: "新案件，自動門門卡住", id: "rt6" })]);
  const leadId = queueRecords(kv)[0].fixflow.leadId;
  // 模擬 open/last 遺失（手動模式 handler 中斷）
  await kv.delete("fixflow:open:U123");
  await kv.delete("fixflow:last:U123");
  const r = await postWebhook(env, [textEvent({ text: "泰山門市 台中市北屯區景賢路215號 0912-345-678 明天下午方便", id: "rt7" })]);
  const card = JSON.parse(r.calls[0].opts.body).messages[0];
  assert.equal(card.type, "flex");
  assert.match(card.altText, new RegExp(leadId));
  assert.match(card.altText, /訂單成立/);
  // 結案後傳維修關鍵字開新案
  await kv.delete("fixflow:open:U123");
  const r2 = await postWebhook(env, [textEvent({ text: "自動門感應不到人", id: "rt8" })]);
  const recs = queueRecords(kv);
  const lastRec = recs[recs.length - 1];
  assert.equal(lastRec.fixflow.isNew, true);
  assert.notEqual(lastRec.fixflow.leadId, leadId);
});

test("介面：老闆卡案件表按鈕兩排版面；沒設定不顯示；客戶卡無案件表連結", async () => {
  const sheetUrl = "https://docs.google.com/spreadsheets/d/TESTSHEET/edit";
  const card = fixflowOwnerCard({
    leadId: "FF-20261228-007", isNew: true, category: "自動門維修", urgency: "high",
    emergency: false,
    info: { company: "泰山門市", area: "台中市北屯區", phone: "0912345678", preferredTime: "", doorType: "自動門", symptom: "門卡住" },
    missing: ["方便聯絡的時間"], text: "新案件，自動門門卡住", sheetUrl,
  });
  const btns = flexButtons(card.contents);
  assert.deepEqual(btns.map((b) => b.action.label),
    ["📞 一鍵撥號", "🧭 導航", "📋 案件表", "✅ 已聯絡", "✔ 已完成"]);
  assert.equal(btns[2].action.uri, sheetUrl);
  // 導航＋案件表同一排、已聯絡＋已完成同一排，撥號全寬一排
  const footer = card.contents.footer.contents;
  assert.equal(footer.length, 3);
  assert.equal(footer[1].layout, "horizontal");
  assert.equal(footer[1].contents.length, 2);
  // 沒電話：無撥號鈕，導航＋案件表仍並排、已聯絡在下
  const noPhone = fixflowOwnerCard({
    leadId: "FF-1", isNew: true, category: "自動門維修", urgency: "high", emergency: false,
    info: { company: "泰山門市", area: "台中市北屯區", phone: "", preferredTime: "", doorType: "自動門", symptom: "門卡住" },
    missing: ["聯絡電話"], text: "門卡住", sheetUrl,
  });
  assert.deepEqual(flexButtons(noPhone.contents).map((b) => b.action.label),
    ["🧭 導航", "📋 案件表", "✅ 已聯絡", "✔ 已完成"]);
  assert.equal(noPhone.contents.footer.contents.length, 2);
  // KV 沒設定/格式不對：不顯示案件表按鈕，不猜預設連結
  for (const bad of ["", "not-a-url", "http://example.com/sheet"]) {
    const c = fixflowOwnerCard({
      leadId: "FF-1", isNew: true, category: "自動門維修", urgency: "high", emergency: false,
      info: { company: "", area: "", phone: "", preferredTime: "", doorType: "", symptom: "" },
      missing: [], text: "門卡住", sheetUrl: bad,
    });
    assert.ok(flexButtons(c.contents).every((b) => !b.action.label.includes("案件表")));
  }
  // 客戶卡絕不含案件表連結（隱私）
  const customer = fixflowCustomerCard({
    leadId: "FF-20261228-007", isNew: true, category: "自動門維修", urgency: "high",
    emergency: false, safety: "",
    info: { company: "", area: "", phone: "", preferredTime: "", doorType: "自動門", symptom: "門卡住" },
    missing: ["聯絡電話"], shopPhone: "04-2291-1234",
  });
  assert.ok(!JSON.stringify(customer).includes("spreadsheets"));
  assert.ok(flexButtons(customer.contents).every((b) => !b.action.label.includes("案件表")));
});

test("案件表設定端點：授權＋https 驗證＋存 KV；老闆推播帶案件表按鈕", async () => {
  const kv = mockKV();
  kv.store.set("fixflow:owner", "U-owner");
  const env = mockEnv(kv);
  const noAuth = await handleRequest(new Request("https://worker.example/fixflow/sheet", {
    method: "POST", body: JSON.stringify({ url: "https://docs.google.com/spreadsheets/d/X/edit" }),
  }), env);
  assert.equal(noAuth.status, 401);
  const bad = await handleRequest(new Request("https://worker.example/fixflow/sheet", {
    method: "POST", headers: { Authorization: `Bearer ${QUEUE_TOKEN}` },
    body: JSON.stringify({ url: "http://example.com" }),
  }), env);
  assert.equal(bad.status, 400);
  const sheetUrl = "https://docs.google.com/spreadsheets/d/TESTSHEET/edit";
  const ok = await handleRequest(new Request("https://worker.example/fixflow/sheet", {
    method: "POST", headers: { Authorization: `Bearer ${QUEUE_TOKEN}` },
    body: JSON.stringify({ url: sheetUrl }),
  }), env);
  assert.equal(ok.status, 200);
  assert.equal(kv.store.get("fixflow:sheetUrl"), sheetUrl);
  const r = await postWebhook(env, [textEvent({ text: "新案件，自動門門卡住", id: "sheet1" })]);
  const ownerPush = r.calls.find((c) => c.url.includes("/push")
    && JSON.parse(c.opts.body).to === "U-owner");
  const ownerMsg = JSON.parse(ownerPush.opts.body).messages[0];
  assert.equal(ownerMsg.type, "flex");
  assert.ok(flexButtons(ownerMsg.contents).some(
    (b) => b.action.label === "📋 案件表" && b.action.uri === sheetUrl));
  // 客戶秒回卡不含案件表
  const replyMsg = JSON.parse(r.calls.find((c) => c.url.includes("/reply")).opts.body).messages[0];
  assert.ok(!JSON.stringify(replyMsg).includes("spreadsheets"));
});

// ---------- 逾時提醒＋每日彙總（2026-12-28） ----------
const MIN = 60 * 1000;
function seedCase(kv, overrides = {}) {
  const now = 1798443600000; // 固定基準時間
  const c = {
    leadId: "FF-20261228-100", customerUserId: "U123", status: "待處理",
    createdAt: now - 60 * MIN, completeAt: now - 31 * MIN,
    category: "自動門維修", urgency: "high", emergency: false, missing: [],
    info: { company: "泰山門市", area: "台中市北屯區", phone: "0912345678",
      preferredTime: "明天下午", doorType: "自動門", symptom: "門卡住" },
    photoCount: 0, remindCount: 0, ...overrides,
  };
  kv.store.set(`fixflow:case:${c.leadId}`, JSON.stringify(c));
  return { c, now };
}
function pushRecorder() {
  const calls = [];
  const fetchImpl = async (url, opts) => { calls.push({ url, opts }); return new Response("{}", { status: 200 }); };
  return { calls, fetchImpl };
}

test("逾時判斷：齊全30分觸發、未逾時不觸發、未齊全不提醒、已聯絡/已完成不提醒", () => {
  const now = 1798443600000;
  const base = { status: "待處理", emergency: false, createdAt: now - 90 * MIN, completeAt: now - 31 * MIN, remindCount: 0 };
  assert.equal(fixflowReminderDue(base, now), true);
  assert.equal(fixflowReminderDue({ ...base, completeAt: now - 29 * MIN }, now), false);
  assert.equal(fixflowReminderDue({ ...base, completeAt: null }, now), false);
  assert.equal(fixflowReminderDue({ ...base, status: "已聯絡" }, now), false);
  assert.equal(fixflowReminderDue({ ...base, status: "已完成" }, now), false);
  assert.equal(fixflowReminderDue({ ...base, status: "已關閉" }, now), false);
});

test("逾時判斷：緊急10分觸發、每案上限2次、第二次隔2小時", () => {
  const now = 1798443600000;
  const emg = { status: "待處理", emergency: true, createdAt: now - 11 * MIN, completeAt: null, remindCount: 0 };
  assert.equal(fixflowReminderDue(emg, now), true);
  assert.equal(fixflowReminderDue({ ...emg, createdAt: now - 9 * MIN }, now), false);
  const once = { status: "待處理", emergency: false, createdAt: now - 300 * MIN, completeAt: now - 200 * MIN, remindCount: 1, lastRemindAt: now - 60 * MIN };
  assert.equal(fixflowReminderDue(once, now), false); // 第二次要隔 2 小時
  assert.equal(fixflowReminderDue({ ...once, lastRemindAt: now - 121 * MIN }, now), true);
  assert.equal(fixflowReminderDue({ ...once, remindCount: 2, lastRemindAt: now - 500 * MIN }, now), false);
});

test("cron 提醒：逾時推老闆卡（含撥號/案件表/已聯絡/已完成）並記次數，不重複推", async () => {
  const kv = mockKV();
  kv.store.set("fixflow:owner", "U-owner");
  kv.store.set("fixflow:sheetUrl", "https://docs.google.com/spreadsheets/d/TESTSHEET/edit");
  const { now } = seedCase(kv);
  const env = mockEnv(kv);
  const { calls, fetchImpl } = pushRecorder();
  const r1 = await handleScheduled(env, fetchImpl, now);
  assert.deepEqual(r1.reminded, ["FF-20261228-100"]);
  assert.equal(calls.length, 1);
  const msg = JSON.parse(calls[0].opts.body).messages[0];
  assert.equal(msg.type, "flex");
  assert.ok(msg.altText.includes("還沒聯絡"));
  const labels = flexButtons(msg.contents).map((b) => b.action.label);
  for (const want of ["📞 一鍵撥號", "📋 案件表", "✅ 已聯絡", "✔ 已完成"]) assert.ok(labels.includes(want), want);
  assert.equal(JSON.parse(kv.store.get("fixflow:case:FF-20261228-100")).remindCount, 1);
  // 同一時間再跑不重推（第二次隔 2 小時）
  const r2 = await handleScheduled(env, fetchImpl, now + 5 * MIN);
  assert.deepEqual(r2.reminded, []);
  assert.equal(calls.length, 1);
  // 2 小時後第二次、之後上限停
  const r3 = await handleScheduled(env, fetchImpl, now + 121 * MIN);
  assert.deepEqual(r3.reminded, ["FF-20261228-100"]);
  const r4 = await handleScheduled(env, fetchImpl, now + 600 * MIN);
  assert.deepEqual(r4.reminded, []);
  assert.equal(JSON.parse(kv.store.get("fixflow:case:FF-20261228-100")).remindCount, 2);
});

test("cron 提醒：已聯絡案件不推；dryRun 只回報不推不記次數", async () => {
  const kv = mockKV();
  kv.store.set("fixflow:owner", "U-owner");
  const { now } = seedCase(kv, { status: "已聯絡" });
  seedCase(kv, { leadId: "FF-20261228-101" });
  const env = mockEnv(kv);
  const { calls, fetchImpl } = pushRecorder();
  const dry = await handleScheduled(env, fetchImpl, now, { dryRun: true });
  assert.deepEqual(dry.reminded, ["FF-20261228-101"]);
  assert.equal(calls.length, 0);
  assert.equal(JSON.parse(kv.store.get("fixflow:case:FF-20261228-101")).remindCount, 0);
  const real = await handleScheduled(env, fetchImpl, now);
  assert.deepEqual(real.reminded, ["FF-20261228-101"]);
  assert.equal(calls.length, 1);
});

test("每日彙總：台北9點推未處理清單、去重不重推、無未處理不推、非9點不推", async () => {
  const kv = mockKV();
  kv.store.set("fixflow:owner", "U-owner");
  // 台北 2026-12-29 09:05 = UTC 01:05
  const nineAmTaipei = Date.UTC(2026, 11, 29, 1, 5);
  assert.equal(taipeiParts(nineAmTaipei).hour, 9);
  seedCase(kv, { completeAt: nineAmTaipei - 10 * MIN, createdAt: nineAmTaipei - 20 * MIN });
  seedCase(kv, { leadId: "FF-20261228-102", status: "已完成", completeAt: null });
  const env = mockEnv(kv);
  const { calls, fetchImpl } = pushRecorder();
  const r = await handleScheduled(env, fetchImpl, nineAmTaipei);
  assert.equal(r.dailySent, true);
  assert.equal(r.unhandled, 1);
  const text = JSON.parse(calls[calls.length - 1].opts.body).messages[0].text;
  assert.ok(text.includes("今天有 1 件未處理") && text.includes("FF-20261228-100") && text.includes("泰山門市"));
  // 同日再跑去重
  const before = calls.length;
  const r2 = await handleScheduled(env, fetchImpl, nineAmTaipei + 5 * MIN);
  assert.equal(r2.dailySent, false);
  assert.equal(calls.length, before);
  // 無未處理不推
  const kv2 = mockKV();
  kv2.store.set("fixflow:owner", "U-owner");
  seedCase(kv2, { status: "已聯絡" });
  const rec2 = pushRecorder();
  const r3 = await handleScheduled(mockEnv(kv2), rec2.fetchImpl, nineAmTaipei);
  assert.equal(r3.dailySent, false);
  assert.equal(rec2.calls.length, 0);
  // 非 9 點（台北 15:00）不推彙總
  const kv3 = mockKV();
  kv3.store.set("fixflow:owner", "U-owner");
  seedCase(kv3, { completeAt: null });
  const rec3 = pushRecorder();
  const r4 = await handleScheduled(mockEnv(kv3), rec3.fetchImpl, Date.UTC(2026, 11, 29, 7, 0));
  assert.equal(r4.dailySent, false);
});

test("建案寫案件索引 completeAt；remind-check 端點授權＋offset 觸發提醒", async () => {
  const kv = mockKV();
  kv.store.set("fixflow:owner", "U-owner");
  const env = mockEnv(kv);
  const r = await postWebhook(env, [textEvent({
    text: "泰山門市 自動門門卡住 台中市北屯區景賢路215號 0912-345-678 明天下午方便", id: "remind1",
  })]);
  assert.equal(r.res.status, 200);
  const caseKey = [...kv.store.keys()].find((k) => k.startsWith("fixflow:case:"));
  assert.ok(caseKey, "案件索引已寫入");
  const caseInfo = JSON.parse(kv.store.get(caseKey));
  assert.equal(caseInfo.status, "待處理");
  assert.ok(caseInfo.completeAt > 0, "資料齊全有 completeAt");
  assert.equal(caseInfo.info.company, "泰山門市");
  // 未授權擋下
  const noAuth = await handleRequest(new Request("https://worker.example/fixflow/remind-check", {
    method: "POST", body: "{}",
  }), env);
  assert.equal(noAuth.status, 401);
  // offset 31 分鐘模擬逾時（不用乾等）
  const calls = [];
  const fetchImpl = async (url, opts) => { calls.push({ url, opts }); return new Response("{}", { status: 200 }); };
  const ok = await handleRequest(new Request("https://worker.example/fixflow/remind-check", {
    method: "POST", headers: { Authorization: `Bearer ${QUEUE_TOKEN}` },
    body: JSON.stringify({ offsetMinutes: 31 }),
  }), env, fetchImpl);
  const body = await ok.json();
  assert.equal(body.ok, true);
  assert.deepEqual(body.reminded, [caseInfo.leadId]);
  assert.ok(calls.some((c) => JSON.parse(c.opts.body).to === "U-owner"));
});

test("圖文選單：六格動作正確（新機安裝合併詢價估價、簡易排除、公司介紹連產品頁）、關鍵字仍建案、bounds 不重疊", async () => {
  const { fixflowRichMenu, classifyFixflow, isFixflowText, fixflowMissing,
    fixflowTroubleshootCard, isTroubleshootText, parsePostback } = await import("../worker.js");
  const menu = fixflowRichMenu("04-2291-1234");
  assert.deepEqual(menu.size, { width: 2500, height: 1686 });
  assert.equal(menu.areas.length, 6);
  assert.deepEqual(menu.areas.map((a) => a.action.label),
    ["維修", "新機安裝", "公司介紹", "簡易排除", "緊急", "聯絡"]);
  const expect = [[0, "自動門維修"], [1, "新機安裝"], [4, "緊急"]];
  for (const [i, category] of expect) {
    assert.equal(menu.areas[i].action.type, "message");
    assert.ok(isFixflowText(menu.areas[i].action.text), menu.areas[i].action.text);
    assert.equal(classifyFixflow(menu.areas[i].action.text).category, category);
  }
  assert.equal(classifyFixflow(menu.areas[4].action.text).emergency, true);
  // 公司介紹：未設定官網不連示範站（改訊息提示），設定後 URI 開產品頁
  assert.deepEqual(menu.areas[2].action,
    { type: "message", label: "公司介紹", text: "公司介紹" });
  assert.equal(fixflowRichMenu("04-2291-1234", "https://example.com/about").areas[2].action.uri,
    "https://example.com/about");
  assert.equal(fixflowRichMenu("04-2291-1234", "http://insecure.example").areas[2].action.type,
    "message");
  // 未設定電話：聯絡格改訊息提示，不撥示範號碼
  assert.deepEqual(fixflowRichMenu("").areas[5].action,
    { type: "message", label: "聯絡", text: "聯絡店家" });
  // 簡易排除：postback 回基礎判斷卡，不建案；卡片含五種狀況＋安全提醒＋登記維修鈕
  assert.deepEqual(menu.areas[3].action,
    { type: "postback", label: "簡易排除", data: "action=fixflow_troubleshoot", displayText: "簡易排除" });
  assert.deepEqual(parsePostback("action=fixflow_troubleshoot"),
    { action: "fixflow_troubleshoot", id: "" });
  assert.ok(isTroubleshootText("簡易排除"));
  assert.ok(isTroubleshootText("自動門簡易排除"));
  assert.equal(isTroubleshootText("自動門門不開"), false);
  const tsCard = fixflowTroubleshootCard("04-2291-1234");
  const tsJson = JSON.stringify(tsCard);
  for (const kw of ["感應不到人", "門卡住", "門一直不關", "遙控器沒反應", "停電時", "119", "還是不行，登記維修"]) {
    assert.ok(tsJson.includes(kw), kw);
  }
  assert.ok(tsCard.altText.length <= 400);
  // 新機安裝追問需求與聯絡資料，不問故障狀況
  const installMissing = fixflowMissing({ doorType: "自動門" }, "新機安裝");
  assert.ok(!installMissing.join("、").includes("故障問題"));
  assert.ok(installMissing.join("、").includes("聯絡人姓名"));
  // 保養/詢價/估價關鍵字仍建案不消失
  assert.ok(isFixflowText("保養"));
  assert.ok(isFixflowText("自動門保養"));
  assert.equal(classifyFixflow("自動門保養").category, "保養維護");
  assert.equal(classifyFixflow("自動門產品詢價").category, "產品詢價");
  assert.equal(menu.areas[5].action.type, "uri");
  assert.equal(menu.areas[5].action.uri, "tel:+886422911234");
  // bounds：3 欄寬度加總 2500、2 列各 843、不重疊
  assert.equal(menu.areas[0].bounds.width + menu.areas[1].bounds.width + menu.areas[2].bounds.width, 2500);
  assert.equal(menu.areas[3].bounds.y, 843);
});

test("圖文選單端點：授權＋建選單→上傳圖→設預設→查詢預設", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  await kv.put("fixflow:richMenuId", "richmenu-old-0");
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, opts });
    if (url.endsWith("/v2/bot/richmenu") && opts.method === "POST") {
      return new Response(JSON.stringify({ richMenuId: "richmenu-test-1" }), { status: 200 });
    }
    if (url.endsWith("/v2/bot/user/all/richmenu") && !opts.method) {
      return new Response(JSON.stringify({ richMenuId: "richmenu-test-1" }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  };
  const noAuth = await handleRequest(new Request("https://worker.example/fixflow/richmenu", {
    method: "POST", body: "{}",
  }), env, fetchImpl);
  assert.equal(noAuth.status, 401);
  const imgB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
  const ok = await handleRequest(new Request("https://worker.example/fixflow/richmenu", {
    method: "POST", headers: { Authorization: `Bearer ${QUEUE_TOKEN}` },
    body: JSON.stringify({ imageBase64: imgB64 }),
  }), env, fetchImpl);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), {
    ok: true, richMenuId: "richmenu-test-1",
    websiteUrl: "", deletedOldRichMenuId: "richmenu-old-0",
  });
  assert.ok(calls.some((c) => c.opts.method === "DELETE" &&
    c.url.endsWith("/v2/bot/richmenu/richmenu-old-0")), "舊選單應被清理");
  const createBody = JSON.parse(calls.find((c) =>
    c.url.endsWith("/v2/bot/richmenu") && c.opts.method === "POST").opts.body);
  assert.equal(createBody.areas[2].action.type, "message"); // 未設定官網不連示範站
  assert.ok(calls.some((c) => c.url.includes("api-data.line.me") && c.url.includes("/content")));
  assert.ok(calls.some((c) => c.url.endsWith("/v2/bot/user/all/richmenu/richmenu-test-1")));
  assert.equal(kv.store.get("fixflow:richMenuId"), "richmenu-test-1");
  const status = await handleRequest(new Request("https://worker.example/fixflow/richmenu", {
    headers: { Authorization: `Bearer ${QUEUE_TOKEN}` },
  }), env, fetchImpl);
  const statusBody = await status.json();
  assert.equal(statusBody.defaultRichMenuId, "richmenu-test-1");
  assert.equal(statusBody.websiteUrl, "");
  // 官網連結可換設定（只收 https），換後存 KV 供下次建選單使用
  const setWeb = await handleRequest(new Request("https://worker.example/fixflow/website", {
    method: "POST", headers: { Authorization: `Bearer ${QUEUE_TOKEN}` },
    body: JSON.stringify({ url: "https://example.com" }),
  }), env, fetchImpl);
  assert.equal(setWeb.status, 200);
  assert.equal(kv.store.get("fixflow:websiteUrl"), "https://example.com");
  const badWeb = await handleRequest(new Request("https://worker.example/fixflow/website", {
    method: "POST", headers: { Authorization: `Bearer ${QUEUE_TOKEN}` },
    body: JSON.stringify({ url: "http://example.com" }),
  }), env, fetchImpl);
  assert.equal(badWeb.status, 400);
});

test("FixFlow 快速投遞：狀態 KV 寫入卡住不擋投遞、waitUntil 立即註冊（FF-009）", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  await kv.put("fixflow:owner", "U-owner");
  // open/last/索引寫入永遠卡住，模擬 KV 慢寫入拖長同步段
  const origPut = kv.put.bind(kv);
  kv.put = async (k, v) => {
    if (k.startsWith("fixflow:open:") || k.startsWith("fixflow:last:") || k.startsWith("fixflow:case:")) {
      return new Promise(() => {});
    }
    return origPut(k, v);
  };
  const body = JSON.stringify({ destination: "Uxxx", events: [
    textEvent({ text: "新案件，自動門門卡住", id: "ff-fast-1" }),
  ] });
  const calls = [];
  const fetchImpl = async (url, opts) => { calls.push({ url, opts }); return new Response("{}", { status: 200 }); };
  const background = [];
  let waitUntilAtResponse = 0;
  const ctx = { waitUntil: (p) => background.push(p) };
  const req = new Request("https://worker.example/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Line-Signature": sign(body) },
    body,
  });
  const res = await Promise.race([
    handleRequest(req, env, fetchImpl, ctx),
    new Promise((_, reject) => setTimeout(() => reject(new Error("webhook 被狀態寫入拖住")), 3000)),
  ]);
  waitUntilAtResponse = background.length;
  assert.equal(res.status, 200);
  assert.ok(waitUntilAtResponse >= 1); // 回應前已註冊 waitUntil，LINE 斷線不取消投遞
  // 投遞已開始（reply 已呼叫），不等狀態寫入
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(calls.some((c) => c.url.includes("/reply")));
  assert.ok(calls.some((c) => c.url.includes("/push"))); // 老闆通知
});

test("FixFlow 第一次投遞失敗：同 waitUntil 內快速重試 push，不等 poller 補送", async () => {
  const kv = mockKV();
  const env = { ...mockEnv(kv), FIXFLOW_RETRY_DELAY_MS: "10" };
  await kv.put("fixflow:owner", "U-owner");
  const body = JSON.stringify({ destination: "Uxxx", events: [
    textEvent({ text: "新案件，自動門門卡住", id: "ff-fast-2" }),
  ] });
  let n = 0;
  const fetchImpl = async () => {
    n++;
    if (n <= 3) throw new Error("network down"); // reply+fallback+owner 第一次全失敗
    return new Response("{}", { status: 200 });
  };
  const req = new Request("https://worker.example/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Line-Signature": sign(body) },
    body,
  });
  const res = await handleRequest(req, env, fetchImpl);
  assert.equal(res.status, 200);
  const rec = queueRecords(kv)[0];
  assert.equal(rec.fixflow.delivery, "delivered"); // 快速重試救回，不標 failed 等補送
  assert.equal(rec.fixflow.replyDelivered, true);
  assert.equal(rec.fixflow.ownerNotified, true);
  const diag = JSON.parse(kv.store.get("fixflow:diag"));
  assert.equal(diag.length, 1);
  assert.equal(diag[0].redeliver, false);
  assert.ok(typeof diag[0].durationMs === "number");
});

// ---------- 後台獨立化（2026-12-28） ----------
import { syncFixflowQueue, fixflowRuleSummary, mergeFixflowCaseRecord } from "../worker.js";

function fixflowQueueRecord(over = {}) {
  return {
    type: "fixflow", text: "【FixFlow新案件 FF-20261228-900】自動門門卡住",
    userId: "U123", sourceType: "user", timestamp: 1797660000000, messageId: "m900",
    fixflow: {
      leadId: "FF-20261228-900", isNew: true, category: "自動門維修", urgency: "high",
      emergency: false, company: "泰山門市", area: "台中市北屯區", phone: "0912345678",
      preferredTime: "明天下午", doorType: "自動門", symptom: "門卡住", missing: [],
      allMessages: ["自動門門卡住", "泰山門市 台中市北屯區景賢路215號 0912-345-678 明天下午方便"],
      createdAt: 1797660000000, photos: [], photoCount: 1, status: "待處理",
      delivery: "delivered", replyDelivered: true, ownerNotified: true,
    },
    ...over,
  };
}

test("後台獨立化：規則摘要組句完整、不靠 AI", () => {
  const merged = mergeFixflowCaseRecord(null, fixflowQueueRecord(), 1797660000000);
  assert.match(merged.summary, /自動門維修（急迫度高）/);
  assert.match(merged.summary, /泰山門市/);
  assert.match(merged.summary, /資料齊全/);
  assert.equal(merged.summarySource, "rule");
  assert.equal(merged.history.length, 1);
  assert.match(fixflowRuleSummary({ ...merged, missing: ["聯絡電話"] }), /還缺：聯絡電話/);
});

test("後台獨立化：cron 同步寫案件紀錄並 ack，一般管家訊息不碰", async () => {
  const kv = mockKV();
  kv.store.set("1797660000000-m900", JSON.stringify(fixflowQueueRecord()));
  kv.store.set("1797660001000-m901", JSON.stringify({ text: "提醒我買牛奶", userId: "U123" }));
  const env = mockEnv(kv);
  const r = await syncFixflowQueue(env, async () => new Response("{}", { status: 200 }), 1797660060000);
  assert.equal(r.synced, 1);
  assert.equal(r.acked, 1);
  assert.equal(kv.store.has("1797660000000-m900"), false); // Worker 自己 ack
  assert.equal(kv.store.has("1797660001000-m901"), true); // 管家訊息留給 hook
  const saved = JSON.parse(kv.store.get("fixflow:case:FF-20261228-900"));
  assert.match(saved.summary, /泰山門市/);
  assert.equal(saved.info.phone, "0912345678");
});

test("後台獨立化：投遞未完成不 ack，留給 redeliver", async () => {
  const kv = mockKV();
  const rec = fixflowQueueRecord();
  rec.fixflow.delivery = "pending"; rec.fixflow.replyDelivered = false;
  kv.store.set("1797660000000-m900", JSON.stringify(rec));
  const r = await syncFixflowQueue(mockEnv(kv), async () => new Response("{}", { status: 200 }), 1797660060000);
  assert.equal(r.synced, 1);
  assert.equal(r.acked, 0);
  assert.equal(kv.store.has("1797660000000-m900"), true);
});

test("後台獨立化：AI key 設定槽有 key 才呼叫、失敗退規則版", async () => {
  const kv = mockKV();
  kv.store.set("1797660000000-m900", JSON.stringify(fixflowQueueRecord()));
  const env = { ...mockEnv(kv), FIXFLOW_AI_API_KEY: "test-key" };
  const aiFetch = async (url, opts) => {
    assert.match(url, /chat\/completions/);
    // 預設模型要是高免費額度的新版 Flash-Lite（約 500 次/日），不是 2.5 版
    assert.equal(JSON.parse(opts.body).model, "gemini-3.5-flash-lite");
    return new Response(JSON.stringify({
      choices: [{ message: { content: '{"summary":"泰山門市自動門卡住，資料齊全待聯絡","category":"自動門維修"}' } }],
    }), { status: 200 });
  };
  await syncFixflowQueue(env, aiFetch, 1797660060000);
  const saved = JSON.parse(kv.store.get("fixflow:case:FF-20261228-900"));
  assert.equal(saved.summarySource, "ai");
  assert.match(saved.summary, /待聯絡/);
});

test("後台獨立化：寄信設定槽齊了才寄、沒設定不卡", async () => {
  const kv = mockKV();
  kv.store.set("1797660000000-m900", JSON.stringify(fixflowQueueRecord()));
  const calls = [];
  const env = { ...mockEnv(kv), RESEND_API_KEY: "re_test",
    FIXFLOW_NOTIFY_EMAIL: "owner@example.com", FIXFLOW_EMAIL_FROM: "FixFlow <fixflow@example.com>" };
  await syncFixflowQueue(env, async (url) => {
    calls.push(url);
    return new Response("{}", { status: 200 });
  }, 1797660060000);
  assert.deepEqual(calls, ["https://api.resend.com/emails"]);
  const saved = JSON.parse(kv.store.get("fixflow:case:FF-20261228-900"));
  assert.deepEqual(saved.emailedStages, ["complete"]);
});

test("後台獨立化：案件頁 token 授權、篩選與搜尋、不公開", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  const auth = { Authorization: `Bearer ${QUEUE_TOKEN}` };
  const tokRes = await handleRequest(new Request("https://worker.example/fixflow/cases-token",
    { method: "POST", headers: auth }), env, async () => new Response("{}"));
  const { path } = await tokRes.json();
  assert.match(path, /^\/fixflow\/cases\?key=[0-9a-f]{48}$/);
  kv.store.set("1797660000000-m900", JSON.stringify(fixflowQueueRecord()));
  await syncFixflowQueue(env, async () => new Response("{}", { status: 200 }), 1797660060000);
  const noKey = await handleRequest(new Request("https://worker.example/fixflow/cases"), env,
    async () => new Response("{}"));
  assert.equal(noKey.status, 401);
  const page = await handleRequest(new Request(`https://worker.example${path}`), env,
    async () => new Response("{}"));
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /FF-20261228-900/);
  assert.match(html, /泰山門市/);
  assert.match(html, /tel:\+886912345678/);
  const filtered = await handleRequest(
    new Request(`https://worker.example${path}&status=${encodeURIComponent("已完成")}`), env,
    async () => new Response("{}"));
  assert.match(await filtered.text(), /沒有符合的案件/);
  const searched = await handleRequest(
    new Request(`https://worker.example${path}&q=0912345678`), env,
    async () => new Response("{}"));
  assert.match(await searched.text(), /FF-20261228-900/);
});

test("後台獨立化：D1 binding 存在時寫 D1，失敗退 KV", async () => {
  const kv = mockKV();
  kv.store.set("1797660000000-m900", JSON.stringify(fixflowQueueRecord()));
  const rows = [];
  const env = { ...mockEnv(kv), DB: { prepare(sql) {
    return { bind(...args) { rows.push({ sql, args }); return this; },
      async run() { return { success: true }; },
      async all() { return { results: [] }; } };
  } } };
  const r = await syncFixflowQueue(env, async () => new Response("{}", { status: 200 }), 1797660060000);
  assert.equal(r.synced, 1);
  assert.ok(rows.some((x) => /INSERT INTO fixflow_cases/.test(x.sql)));
});

test("清除測試記錄：只刪 FixFlow 案件狀態，保留設定與管家佇列", async () => {
  const kv = mockKV();
  const preserved = {
    "fixflow:owner": "U-owner",
    "fixflow:shopPhone": "04-2291-1234",
    "fixflow:sheetUrl": "https://example.com/sheet",
    "fixflow:websiteUrl": "https://example.com",
    "fixflow:casesUrl": "https://worker.example/fixflow/cases?key=test",
    "fixflow:casesToken": "test-token",
    "fixflow:richMenuId": "richmenu-test",
    "fixflow:unknown-setting": "keep-me",
  };
  for (const [k, v] of Object.entries(preserved)) kv.store.set(k, v);
  kv.store.set("fixflow:case:FF-20261228-001", JSON.stringify({ leadId: "FF-20261228-001" }));
  kv.store.set("fixflow:open:U123", JSON.stringify({ leadId: "FF-20261228-001" }));
  kv.store.set("fixflow:last:U123", JSON.stringify({ leadId: "FF-20261228-001" }));
  kv.store.set("fixflow:pending-photos:U123", "[]");
  kv.store.set("fixflow:seen:event-1", "1");
  kv.store.set("fixflow:seq:20261228", "11");
  kv.store.set("fixflow:daily:20261228", "1");
  kv.store.set("fixflow:diag", JSON.stringify([{ leadId: "FF-20261228-001" }]));
  kv.store.set("__pending__", String(Date.now()));
  kv.store.set("1000-fixflow", JSON.stringify({ type: "fixflow", fixflow: { leadId: "FF-20261228-001" } }));
  kv.store.set("1001-photo", JSON.stringify({ type: "fixflow_photo", fixflow: { leadId: "FF-20261228-001" } }));
  kv.store.set("1002-butler", JSON.stringify({ type: "message", text: "明天提醒我" }));

  const sql = [];
  const env = { ...mockEnv(kv), DB: { prepare(statement) {
    sql.push(statement);
    return {
      bind() { return this; },
      async first() { return { n: 3 }; },
      async run() { return { success: true }; },
      async all() { return { results: [] }; },
    };
  } } };
  const auth = { Authorization: `Bearer ${QUEUE_TOKEN}`, "Content-Type": "application/json" };

  const noConfirm = await handleRequest(new Request("https://worker.example/fixflow/purge-records", {
    method: "POST", headers: auth, body: JSON.stringify({}),
  }), env, async () => new Response("{}"));
  assert.equal(noConfirm.status, 400);
  assert.equal(kv.store.has("fixflow:case:FF-20261228-001"), true);

  const res = await handleRequest(new Request("https://worker.example/fixflow/purge-records", {
    method: "POST", headers: auth,
    body: JSON.stringify({ confirm: "DELETE_FIXFLOW_RECORDS" }),
  }), env, async () => new Response("{}"));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.deleted.queueRecords, 2);
  assert.equal(body.deleted.d1Cases, 3);
  assert.equal(body.deleted.kvCaseIndex, 1);
  assert.equal(body.deleted.kvSeq, 1);
  assert.equal(body.remainingCases, 0);
  assert.equal(body.remainingFixflowQueue, 0);
  assert.equal(body.remainingButlerQueue, 1);
  assert.deepEqual(body.unknownPreserved, ["fixflow:unknown-setting"]);
  assert.ok(sql.some((s) => /DELETE FROM fixflow_cases/.test(s)));
  for (const [k, v] of Object.entries(preserved)) assert.equal(kv.store.get(k), v);
  assert.equal(kv.store.has("1002-butler"), true);
  assert.equal(kv.store.has("__pending__"), true); // 管家佇列還在，旗標保留
  for (const k of [
    "fixflow:case:FF-20261228-001", "fixflow:open:U123", "fixflow:last:U123",
    "fixflow:pending-photos:U123", "fixflow:seen:event-1",
    "fixflow:seq:20261228", "fixflow:daily:20261228", "fixflow:diag",
    "1000-fixflow", "1001-photo",
  ]) assert.equal(kv.store.has(k), false, k);
});

test("緊急卡片：分類與急迫標籤不重複顯示「緊急」", () => {
  const info = { company: "範例門市", area: "台中市北屯區", phone: "0912345678",
    preferredTime: "明天下午", doorType: "自動門", symptom: "夾到人" };
  const customer = fixflowCustomerCard({ leadId: "FF-20261228-011", isNew: false,
    category: "緊急", urgency: "high", emergency: true, safety: "先切電源",
    info, missing: [], shopPhone: "04-2291-1234" });
  const owner = fixflowOwnerCard({ leadId: "FF-20261228-011", isNew: false,
    category: "緊急", urgency: "high", emergency: true,
    info, missing: [], text: "自動門夾到人" });
  for (const card of [customer, owner]) {
    const label = card.contents.body.contents[0].text;
    assert.equal(label, "🚨 緊急");
    assert.doesNotMatch(label, /緊急.*緊急/);
  }
  assert.doesNotMatch(fixflowRuleSummary({ category: "緊急", emergency: true,
    urgency: "high", info, missing: [], status: "待處理" }), /緊急（緊急）/);
});

test("簡易排除：postback 與打字都回基礎判斷卡、不建案不進佇列", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  const pb = { type: "postback", timestamp: 1797660000000, replyToken: "rt-ts",
    source: { type: "user", userId: "U123" },
    postback: { data: "action=fixflow_troubleshoot" } };
  const r1 = await postWebhook(env, [pb]);
  assert.equal(r1.res.status, 200);
  assert.equal(kv.store.size, 0);
  const replyBody = JSON.parse(r1.calls[0].opts.body);
  assert.equal(replyBody.messages[0].type, "image");
  assert.equal(replyBody.messages[0].originalContentUrl,
    "https://worker.example/fixflow/troubleshoot.png");
  assert.equal(replyBody.messages[0].previewImageUrl,
    replyBody.messages[0].originalContentUrl);
  assert.equal(replyBody.messages[1].type, "flex");
  assert.ok(JSON.stringify(replyBody).includes("簡易排除"));
  assert.ok(JSON.stringify(replyBody).includes("還是不行，登記維修"));
  const r2 = await postWebhook(env, [textEvent({ text: "簡易排除", id: "ts2" })]);
  assert.equal(r2.res.status, 200);
  assert.equal(kv.store.size, 0);
  assert.ok(JSON.stringify(JSON.parse(r2.calls[0].opts.body)).includes("感應不到人"));
});

test("簡易排除附圖：Worker 供圖端點回 PNG、圖失敗退文字卡", async () => {
  const { sendTroubleshootReply } = await import("../worker.js");
  const kv = mockKV();
  const env = mockEnv(kv);
  const imgRes = await handleRequest(
    new Request("https://worker.example/fixflow/troubleshoot.png"), env, async () => new Response("{}"));
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get("content-type"), "image/png");
  const bytes = new Uint8Array(await imgRes.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  assert.ok(bytes.length > 10000 && bytes.length < 1000000);
  // 第一次（圖＋卡）被拒 → 退回只送文字卡
  const bodies = [];
  let n = 0;
  const fetchImpl = async (url, opts) => {
    bodies.push(JSON.parse(opts.body));
    n++;
    return new Response("{}", { status: n === 1 ? 400 : 200 });
  };
  const r = await sendTroubleshootReply(fetchImpl, env, "rt-x",
    "https://worker.example", "04-2291-1234");
  assert.deepEqual(r, { ok: true, fallback: true });
  assert.equal(bodies[0].messages[0].type, "image");
  assert.equal(bodies[1].messages.length, 1);
  assert.equal(bodies[1].messages[0].type, "flex");
  assert.ok(JSON.stringify(bodies[1]).includes("還是不行，登記維修"));
});

test("人性化回覆：截圖序列卡片只出現新案與訂單成立，補充文字提醒、謝謝短回、新意圖另開案", async () => {
  const kv = mockKV();
  kv.store.set("fixflow:owner", "U-owner");
  const env = mockEnv(kv);
  const seq = [
    "簡易排除後還是不行，想登記自動門維修",
    "張柏芝 0912-123-456 台中市北屯區太原路三段100號",
    "門卡住",
    "明天上午方便",
    "謝謝",
    "想新機安裝自動門，請估價",
  ];
  const replies = [];
  let flexCount = 0;
  for (let i = 0; i < seq.length; i++) {
    const r = await postWebhook(env, [textEvent({ text: seq[i], id: "human" + i })]);
    const replyCall = r.calls.find((c) => c.url.includes("/reply"));
    const msgs = JSON.parse(replyCall.opts.body).messages;
    replies.push(msgs);
    flexCount += msgs.filter((m) => m.type === "flex").length;
  }
  // 新案文字+卡、補充兩次短文字、齊全訂單成立卡、謝謝短回、新意圖新案卡
  assert.equal(replies[0][0].type, "text");
  assert.match(replies[0][0].text, /我先幫你登記/);
  assert.equal(replies[0][1].type, "flex");
  assert.equal(replies[1].length, 1);
  assert.equal(replies[1][0].type, "text");
  assert.match(replies[1][0].text, /張柏芝.*電話.*地址.*收到了/);
  assert.match(replies[1][0].text, /故障問題簡易說明/);
  assert.equal(replies[2][0].type, "text");
  assert.match(replies[2][0].text, /門卡住收到了/);
  assert.match(replies[2][0].text, /方便聯絡的時間/);
  assert.equal(replies[3][0].type, "flex");
  assert.match(replies[3][0].altText, /訂單成立/);
  assert.equal(replies[4][0].type, "text");
  assert.match(replies[4][0].text, /不客氣/);
  assert.equal(replies[5][1].type, "flex"); // 舊案已成立，新需求另外開案
  assert.equal(flexCount, 3); // 新案卡＋訂單成立卡＋新意圖新案卡，補充不洗版
  const recs = queueRecords(kv).filter((x) => x.type === "fixflow");
  assert.equal(recs[1].fixflow.contactName, "張柏芝");
  assert.equal(recs[1].fixflow.phone, "0912123456");
  assert.equal(recs[1].fixflow.address, "台中市北屯區太原路三段100號");
  assert.deepEqual(recs[3].fixflow.missing, []);
  assert.equal(recs[3].fixflow.replyMode, "complete-card");
  assert.equal(recs[recs.length - 1].fixflow.category, "新機安裝");
  assert.equal(recs[recs.length - 1].fixflow.isNew, true);
  assert.notEqual(recs[recs.length - 1].fixflow.leadId, recs[0].fixflow.leadId);
});

test("人性化回覆：未齊全時新意圖先確認，另外登記開新案、併入不改分類", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  await postWebhook(env, [textEvent({ text: "自動門門卡住", id: "intent1" })]);
  const r = await postWebhook(env, [textEvent({ text: "想新機安裝自動門，請估價", id: "intent2" })]);
  const msg = JSON.parse(r.calls[0].opts.body).messages[0];
  assert.equal(msg.type, "text");
  assert.match(msg.text, /另外登記新機安裝嗎/);
  assert.ok(msg.quickReply.items.some((i) => i.action.label.includes("另外登記")));
  assert.equal(queueRecords(kv).filter((x) => x.type === "fixflow").length, 1); // 未確認不建案不改分類
  const r2 = await postWebhook(env, [textEvent({ text: "併入這件", id: "intent3" })]);
  assert.equal(JSON.parse(r2.calls[0].opts.body).messages[0].type, "text");
  const recs = queueRecords(kv).filter((x) => x.type === "fixflow");
  assert.equal(recs[recs.length - 1].fixflow.category, "自動門維修");
});

test("專業配色：深藍灰表頭、墨綠成立、沉穩紅緊急，簡易排除不用紫色", () => {
  const info = { company: "", contactName: "張柏芝", area: "台中市北屯區", address: "", phone: "0912123456",
    preferredTime: "明天上午", doorType: "自動門", symptom: "門卡住" };
  const newCard = fixflowCustomerCard({ leadId: "FF-1", isNew: true, category: "自動門維修",
    urgency: "high", emergency: false, safety: "", info, missing: ["方便聯絡的時間"], shopPhone: "04-2291-1234" });
  assert.equal(newCard.contents.header.backgroundColor, FIXFLOW_COLORS.navy);
  const doneCard = fixflowCustomerCard({ leadId: "FF-1", isNew: false, category: "自動門維修",
    urgency: "high", emergency: false, safety: "", info, missing: [], shopPhone: "04-2291-1234" });
  assert.equal(doneCard.contents.header.backgroundColor, FIXFLOW_COLORS.inkGreen);
  const emCard = fixflowCustomerCard({ leadId: "FF-1", isNew: true, category: "緊急",
    urgency: "high", emergency: true, safety: "切電源", info, missing: [], shopPhone: "" });
  assert.equal(emCard.contents.header.backgroundColor, FIXFLOW_COLORS.mutedRed);
  const owner = fixflowOwnerCard({ leadId: "FF-1", isNew: true, category: "自動門維修",
    urgency: "high", emergency: false, info, missing: [], text: "門卡住" });
  assert.equal(owner.contents.header.backgroundColor, FIXFLOW_COLORS.navy);
  const ts = fixflowTroubleshootCard("04-2291-1234");
  assert.equal(ts.contents.header.backgroundColor, FIXFLOW_COLORS.navy);
  assert.ok(!JSON.stringify([newCard, doneCard, owner, ts]).includes("#6A1B9A"));
  assert.ok(!JSON.stringify([newCard, doneCard, owner, ts]).includes("#06C755"));
});

test("老闆群組：綁定→推卡到群組→群組點已聯絡→模式切換→解綁", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  kv.store.set("fixflow:owner", "Uowner");
  const groupEvent = (text, id, mention = true) => ({
    type: "message", replyToken: `rt-${id}`, timestamp: 1797660000000,
    source: { type: "group", groupId: "Cgroup1", userId: "Uowner" },
    message: { type: "text", id, text,
      ...(mention ? { mention: { mentionees: [{ isSelf: true, type: "user" }] } } : {}) },
  });
  const pushTos = (calls) => calls.filter((c) => c.url.includes("/message/push"))
    .map((c) => JSON.parse(c.opts.body).to);
  // 一般群聊（沒 @）不觸發
  let r = await postWebhook(env, [groupEvent("自動門壞了", "g0", false)]);
  assert.equal(r.body.accepted, 0);
  // 綁定
  r = await postWebhook(env, [groupEvent("@大拇哥管家 綁定老闆群組", "g1")]);
  assert.equal(r.body.accepted, 1);
  assert.equal(kv.store.get("fixflow:ownerGroup"), "Cgroup1");
  assert.ok(r.calls.some((c) => c.url.includes("/message/reply")
    && c.opts.body.includes("老闆群組綁定好了")));
  // 新案件推卡到群組（預設只推群組）
  r = await postWebhook(env, [textEvent({ id: "g2", text: "自動門門不開想預約維修" })]);
  assert.deepEqual(pushTos(r.calls), ["Cgroup1"]);
  const leadId = [...kv.store.keys()].find((k) => k.startsWith("fixflow:case:")).slice(13);
  // 最省混合：資料齊全只推老闆個人
  r = await postWebhook(env, [textEvent({ id: "g2b", text: "泰山門市 台中市北屯區景賢路215號 0912-345-678 明天下午方便" })]);
  assert.deepEqual(pushTos(r.calls), ["Uowner"]);
  // 各階段目標單元斷言
  const cfg = { ownerId: "Uowner", groupId: "Cgroup1", mode: "mixed" };
  assert.deepEqual(resolveOwnerTargets({ ...cfg, stage: "new" }).map((t) => t.kind), ["group"]);
  assert.deepEqual(resolveOwnerTargets({ ...cfg, stage: "emergency" }).map((t) => t.kind), ["group"]);
  assert.deepEqual(resolveOwnerTargets({ ...cfg, stage: "complete" }).map((t) => t.kind), ["personal"]);
  assert.deepEqual(resolveOwnerTargets({ ...cfg, stage: "reminder" }).map((t) => t.kind), ["personal"]);
  assert.deepEqual(resolveOwnerTargets({ ...cfg, stage: "daily" }).map((t) => t.kind), ["personal"]);
  assert.deepEqual(resolveOwnerTargets({ ownerId: "Uowner", groupId: "Cgroup1", mode: "", stage: "new" }).map((t) => t.kind), ["group"]);
  // 群組點已聯絡
  r = await postWebhook(env, [{
    type: "postback", replyToken: "rt-g3", timestamp: 1797660000000,
    source: { type: "group", groupId: "Cgroup1", userId: "Utech" },
    postback: { data: `action=fixflow_contacted&id=${leadId}&customer=U123` },
  }]);
  assert.equal(JSON.parse(kv.store.get(`fixflow:case:${leadId}`)).status, "已聯絡");
  assert.ok(r.calls.some((c) => c.url.includes("/message/reply")
    && c.opts.body.includes("已標記案件")));
  // 模式兩者
  await postWebhook(env, [groupEvent("@大拇哥管家 老闆通知模式 兩者", "g4")]);
  assert.equal(kv.store.get("fixflow:ownerMode"), "both");
  const ev2 = textEvent({ id: "g5", text: "想新機安裝自動門，請估價" });
  ev2.source.userId = "Ucustomer2";
  r = await postWebhook(env, [ev2]);
  assert.deepEqual(pushTos(r.calls).sort(), ["Cgroup1", "Uowner"]);
  // 解綁
  await postWebhook(env, [groupEvent("@大拇哥管家 解綁老闆群組", "g6")]);
  assert.equal(kv.store.has("fixflow:ownerGroup"), false);
});

test("完整地址＋故障說明：只給區域追問地址、分開補門牌成立、只說維修追問故障", async () => {
  const kv = mockKV();
  const env = mockEnv(kv);
  kv.store.set("fixflow:owner", "Uowner");
  // 只說維修：沒有具體故障說明，不算齊，快速按鈕給常見狀況
  let r = await postWebhook(env, [textEvent({ id: "addr1", text: "維修" })]);
  let rec = queueRecords(kv).filter((x) => x.type === "fixflow").at(-1);
  assert.ok(rec.fixflow.missing.some((m) => m.includes("故障問題簡易說明")), rec.fixflow.missing.join("、"));
  let msgs = JSON.parse(r.calls[0].opts.body).messages;
  assert.match(msgs.map((m) => m.text || m.altText || "").join("\n"), /故障問題簡易說明/);
  const labels = (msgs.find((m) => m.quickReply)?.quickReply.items || []).map((i) => i.action.label);
  for (const want of ["門不開", "感應不到", "門卡住", "門異音", "遙控沒反應"]) {
    assert.ok(labels.some((l) => l.includes(want)), `缺快速按鈕 ${want}：${labels.join("/")}`);
  }
  // 補姓名電話時間＋只給區域：仍缺完整地址，文字追問地址
  r = await postWebhook(env, [textEvent({ id: "addr2", text: "門卡住 張柏芝 0912-123-456 台中市北屯區 明天上午方便" })]);
  rec = queueRecords(kv).filter((x) => x.type === "fixflow").at(-1);
  assert.deepEqual(rec.fixflow.missing, ["地址（縣市區＋路名門牌）"]);
  msgs = JSON.parse(r.calls[0].opts.body).messages;
  assert.equal(msgs[0].type, "text");
  assert.match(msgs[0].text, /地址（縣市區＋路名門牌）/);
  assert.doesNotMatch(msgs[0].text, /訂單成立/);
  // 分開補路名門牌：與區域合併成完整地址，訂單成立卡顯示地址＋故障說明
  r = await postWebhook(env, [textEvent({ id: "addr3", text: "太原路三段100號" })]);
  rec = queueRecords(kv).filter((x) => x.type === "fixflow").at(-1);
  assert.deepEqual(rec.fixflow.missing, []);
  msgs = JSON.parse(r.calls[0].opts.body).messages;
  const card = msgs.find((m) => m.type === "flex");
  assert.ok(card, "訂單成立卡");
  assert.match(card.altText, /訂單成立/);
  const cardText = JSON.stringify(card.contents);
  assert.match(cardText, /台中市北屯區太原路三段100號/);
  assert.match(cardText, /故障說明/);
  assert.match(cardText, /門卡住/);
  // 老闆齊全卡也顯示完整地址
  const pushes = r.calls.filter((c) => c.url.includes("/message/push"));
  assert.ok(pushes.some((c) => c.opts.body.includes("台中市北屯區太原路三段100號")));
});

test("老闆卡顏色區分：深藍灰＋老闆通知標示，客人成立卡墨綠；新機安裝不殘留舊故障", async () => {
  const info = { company: "泰山門市", contactName: "", area: "台中市北屯區",
    address: "台中市北屯區景賢路215號", phone: "0912345678",
    preferredTime: "明天下午", doorType: "自動門", symptom: "門卡住" };
  const customerDone = fixflowCustomerCard({ leadId: "FF-1", isNew: false, category: "自動門維修",
    urgency: "high", emergency: false, safety: "", info, missing: [], shopPhone: "04-2291-1234" });
  const ownerDone = fixflowOwnerCard({ leadId: "FF-1", isNew: false, category: "自動門維修",
    urgency: "high", emergency: false, info, missing: [], text: "門卡住" });
  assert.equal(customerDone.contents.header.backgroundColor, FIXFLOW_COLORS.inkGreen);
  assert.equal(ownerDone.contents.header.backgroundColor, FIXFLOW_COLORS.navy);
  assert.notEqual(ownerDone.contents.header.backgroundColor, customerDone.contents.header.backgroundColor);
  assert.match(JSON.stringify(ownerDone.contents.header), /老闆通知/);
  assert.match(JSON.stringify(ownerDone.contents.footer), new RegExp(FIXFLOW_COLORS.navy));
  const ownerEmergency = fixflowOwnerCard({ leadId: "FF-2", isNew: true, category: "緊急",
    urgency: "high", emergency: true, info, missing: [], text: "夾到人" });
  assert.equal(ownerEmergency.contents.header.backgroundColor, FIXFLOW_COLORS.mutedRed);
  assert.match(JSON.stringify(ownerEmergency.contents.header), /老闆通知/);
  const ownerReminder = fixflowOwnerCard({ leadId: "FF-1", isNew: false, category: "自動門維修",
    urgency: "high", emergency: false, info, missing: [], text: "門卡住",
    titleOverride: "⏰ 還沒聯絡（第 1 次提醒）" });
  assert.equal(ownerReminder.contents.header.backgroundColor, FIXFLOW_COLORS.navy);
  assert.match(JSON.stringify(ownerReminder.contents.header), /老闆通知/);
  // 分類殘留：維修案成立後傳新機安裝，另開新案不帶舊故障說明
  const kv = mockKV(); const env = mockEnv(kv);
  kv.store.set("fixflow:owner", "Uowner");
  await postWebhook(env, [textEvent({ id: "cls1",
    text: "自動門門卡住 泰山門市 台中市北屯區景賢路215號 0912345678 明天下午方便" })]);
  const r = await postWebhook(env, [textEvent({ id: "cls2", text: "想新機安裝自動門，請估價" })]);
  const rec = queueRecords(kv).filter((x) => x.type === "fixflow").at(-1);
  assert.equal(rec.fixflow.isNew, true);
  assert.equal(rec.fixflow.category, "新機安裝");
  assert.equal(rec.fixflow.symptom, "");
  const cardText = JSON.stringify(JSON.parse(r.calls[0].opts.body).messages);
  assert.doesNotMatch(cardText, /門卡住/);
});

test("模組化：老闆綁定碼、歡迎訊息、位置併案、狀態總覽、案件頁安全標頭", async () => {
  const kv = mockKV(); const env = mockEnv(kv);
  const auth = { headers: { Authorization: `Bearer ${QUEUE_TOKEN}` } };
  // 無授權不能產綁定碼/看狀態
  assert.equal((await handleRequest(new Request("https://w/fixflow/owner-bind-code", { method: "POST" }), env)).status, 401);
  assert.equal((await handleRequest(new Request("https://w/fixflow/status"), env)).status, 401);
  const codeRes = await handleRequest(new Request("https://w/fixflow/owner-bind-code", { method: "POST", ...auth }), env);
  const { code } = await codeRes.json();
  assert.match(code, /^\d{6}$/);
  // 錯碼不能綁
  await postWebhook(env, [textEvent({ id: "bind0", text: "綁定老闆 000000" })]);
  assert.equal(kv.store.get("fixflow:owner"), undefined);
  // 對碼綁定成功且碼消耗
  const bindEv = textEvent({ id: "bind1", text: `綁定老闆 ${code}` });
  bindEv.source.userId = "Uboss";
  const br = await postWebhook(env, [bindEv]);
  assert.equal(kv.store.get("fixflow:owner"), "Uboss");
  assert.equal(kv.store.get("fixflow:ownerBindCode"), undefined);
  assert.match(JSON.stringify(JSON.parse(br.calls[0].opts.body).messages), /綁定完成/);
  // 歡迎訊息
  const fr = await postWebhook(env, [{ type: "follow", timestamp: 1, replyToken: "rt",
    source: { type: "user", userId: "Unew" } }]);
  assert.match(JSON.stringify(JSON.parse(fr.calls[0].opts.body).messages), /自動門服務/);
  // 位置併案
  kv.store.set("fixflow:open:U123", JSON.stringify({ leadId: "FF-1", category: "自動門維修",
    info: { symptom: "門卡住", contactName: "張天愛", phone: "0917111222", preferredTime: "明天上午" },
    messages: [] }));
  const lr = await postWebhook(env, [{ type: "message", timestamp: 2, replyToken: "rt2",
    source: { type: "user", userId: "U123" },
    message: { id: "loc1", type: "location", title: "門市", address: "台中市北屯區景賢路215號" } }]);
  const open = JSON.parse(kv.store.get("fixflow:open:U123"));
  assert.match(open.info.address, /景賢路215號/);
  assert.match(JSON.stringify(JSON.parse(lr.calls[0].opts.body).messages), /位置收到了/);
  // 狀態總覽不含秘密
  const st = await (await handleRequest(new Request("https://w/fixflow/status", auth), env)).json();
  assert.equal(st.ownerBound, true);
  assert.equal(st.module.version, "module-paused-butler-2026-12-30");
  assert.doesNotMatch(JSON.stringify(st), new RegExp(QUEUE_TOKEN));
  // 案件頁安全標頭
  kv.store.set("fixflow:casesToken", "tok123");
  const page = await handleRequest(new Request("https://w/fixflow/cases?key=tok123"), env);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("Referrer-Policy"), "no-referrer");
  assert.match(page.headers.get("X-Robots-Tag"), /noindex/);
});

test("案件統整：統計/篩選/逾期/表格/CSV/頁內改狀態", async () => {
  const kv = mockKV(); const env = mockEnv(kv);
  kv.store.set("fixflow:casesToken", "tok123");
  const now = Date.now();
  const mk = (id, over) => ({ leadId: id, category: "自動門維修", urgency: "high",
    emergency: false, status: "待處理", createdAt: now - 3600e3, completeAt: now - 3600e3,
    summary: "門卡住", photoCount: 1, history: [],
    info: { contactName: "張天愛", phone: "0917111222",
      address: "台中市北屯區景賢路215號", symptom: "門卡住", preferredTime: "明天上午" }, ...over });
  kv.store.set("fixflow:case:FF-1", JSON.stringify(mk("FF-1", {})));
  kv.store.set("fixflow:case:FF-2", JSON.stringify(mk("FF-2",
    { category: "緊急", emergency: true, status: "已完成", createdAt: now - 86400e3 * 40 })));
  const page = await handleRequest(new Request("https://w/fixflow/cases?key=tok123"), env);
  const html = await page.text();
  assert.match(html, /今日新案/); assert.match(html, /逾期未聯絡/);
  assert.match(html, /FF-1/); assert.match(html, /導航/); assert.match(html, /CSV/);
  const tbl = await (await handleRequest(
    new Request("https://w/fixflow/cases?key=tok123&view=table&status=" + encodeURIComponent("待處理")), env)).text();
  assert.match(tbl, /<table>/); assert.doesNotMatch(tbl, /FF-2/);
  const csvRes = await handleRequest(new Request("https://w/fixflow/cases.csv?key=tok123"), env);
  const csvBytes = new Uint8Array(await csvRes.clone().arrayBuffer());
  assert.deepEqual([...csvBytes.slice(0, 3)], [0xef, 0xbb, 0xbf]); // UTF-8 BOM
  const csv = await csvRes.text();
  assert.match(csv, /案件編號/); assert.match(csv, /張天愛/);
  assert.equal((await handleRequest(new Request("https://w/fixflow/cases.csv?key=bad"), env)).status, 401);
  const form = new FormData(); form.set("leadId", "FF-1"); form.set("status", "已聯絡");
  const upd = await handleRequest(new Request("https://w/fixflow/cases/status?key=tok123",
    { method: "POST", body: form }), env);
  assert.equal(upd.status, 303);
  assert.equal(JSON.parse(kv.store.get("fixflow:case:FF-1")).status, "已聯絡");
});

test("SHOP_CONFIG：換行業只改設定、未設定電話官網不顯示示範值、端點覆蓋", async () => {
  const { configureShop, resetShopConfig, classifyFixflow, isFixflowText,
    fixflowRichMenu, fixflowTroubleshootCard, shopConfigWarnings, extractFixflowInfo } =
    await import("../worker.js");
  try {
    // 預設自動門、店家資訊留空＋警告
    resetShopConfig();
    assert.ok(shopConfigWarnings().some((w) => w.includes("shopPhone")));
    assert.equal(fixflowRichMenu("").areas[5].action.type, "message");
    // 冷氣範例設定覆蓋：關鍵字/分類/症狀/選單/簡易排除全換
    configureShop({
      industry: "冷氣", productName: "冷氣",
      shop: { name: "範例冷氣行", phone: "04-2000-0000", websiteProductUrl: "https://example.com/ac" },
      keywords: ["冷氣", "不冷", "漏水", "維修", "保養", "安裝"],
      categories: [
        { name: "冷氣安裝", patterns: ["安裝", "估價"], askNeed: true },
        { name: "保養維護", patterns: ["保養", "清洗"], askFault: true },
      ],
      defaultCategory: "冷氣維修", urgentPatterns: ["不冷", "漏水"],
      productTypes: ["分離式冷氣", "窗型冷氣"],
      symptoms: ["不冷", "漏水", "異音", "不運轉"],
      menu: { name: "冷氣選單", chatBarText: "冷氣服務", cells: [
        { label: "維修", action: "message", text: "冷氣不冷想預約維修" },
        { label: "安裝", action: "message", text: "想安裝冷氣，請估價" },
        { label: "公司介紹", action: "website" },
        { label: "簡易排除", action: "troubleshoot" },
        { label: "緊急", action: "message", text: "冷氣緊急狀況" },
        { label: "聯絡", action: "phone" } ] },
      troubleshoot: { sections: [["🌡️ 不冷", "先清濾網、確認溫度設定。"]],
        safety: "🚨 冒煙漏電先關電源，有人受傷打 119。",
        registerText: "簡易排除後還是不行，想登記冷氣維修" },
      emergency: { genericText: "緊急狀況", genericSafety: "先關電源；有人受傷打 119。" },
    });
    assert.ok(isFixflowText("冷氣不冷"));
    assert.equal(classifyFixflow("冷氣不冷").category, "冷氣維修");
    assert.equal(classifyFixflow("想安裝冷氣").category, "冷氣安裝");
    assert.equal(extractFixflowInfo("分離式冷氣漏水").symptom, "漏水");
    const menu = fixflowRichMenu();
    assert.equal(menu.chatBarText, "冷氣服務");
    assert.equal(menu.areas[2].action.uri, "https://example.com/ac");
    assert.equal(menu.areas[5].action.uri, "tel:+886420000000");
    assert.match(JSON.stringify(fixflowTroubleshootCard()), /先清濾網/);
    assert.deepEqual(shopConfigWarnings(), []);
  } finally { resetShopConfig(); }
  // 端點：POST 覆蓋存 KV、GET 回設定與警告、無授權 401
  const kv = mockKV(); const env = mockEnv(kv);
  assert.equal((await handleRequest(new Request("https://w/fixflow/shop-config"), env)).status, 401);
  const auth = { Authorization: `Bearer ${QUEUE_TOKEN}`, "Content-Type": "application/json" };
  const post = await handleRequest(new Request("https://w/fixflow/shop-config",
    { method: "POST", headers: auth, body: JSON.stringify({ shop: { name: "測試店" }, apiKey: "should-strip" }) }), env);
  assert.equal(post.status, 200);
  const body = await post.json();
  assert.equal(body.config.shop.name, "測試店");
  assert.equal(body.config.apiKey, undefined);
  assert.ok(body.warnings.some((w) => w.includes("shopPhone")));
  resetShopConfig();
});

test("AI 診斷端點：合成案件不存案、成功回 ai、401 回 auth_rejected", async () => {
  const kv = mockKV();
  const auth = { Authorization: `Bearer ${QUEUE_TOKEN}`, "Content-Type": "application/json" };
  const noAuth = await handleRequest(new Request("https://w/fixflow/ai-test", { method: "POST" }),
    mockEnv(kv), async () => new Response("{}"));
  assert.equal(noAuth.status, 401);
  const env = { ...mockEnv(kv), FIXFLOW_AI_API_KEY: "test-key" };
  const okRes = await handleRequest(new Request("https://w/fixflow/ai-test", { method: "POST", headers: auth }),
    env, async () => new Response(JSON.stringify({
      choices: [{ message: { content: '{"summary":"範例門市自動門卡住，資料齊全待聯絡","category":"自動門維修"}' } }],
    }), { status: 200 }));
  const okBody = await okRes.json();
  assert.equal(okBody.ok, true);
  assert.equal(okBody.summarySource, "ai");
  assert.match(okBody.summary, /待聯絡/);
  assert.equal(kv.store.size, 0); // 不存案
  const badRes = await handleRequest(new Request("https://w/fixflow/ai-test", { method: "POST", headers: auth }),
    env, async () => new Response("{}", { status: 401 }));
  const badBody = await badRes.json();
  assert.equal(badBody.ok, false);
  assert.equal(badBody.errorType, "auth_rejected");
  assert.equal(badBody.summarySource, "rule");
});

test("助理回覆六項：營業時間聯絡提示（營業內/下班後/週日）", async () => {
  const { fixflowContactNotice } = await import("../worker.js");
  const taipei = (y, mo, d, h) => Date.UTC(y, mo - 1, d, h - 8);
  assert.match(fixflowContactNotice(taipei(2026, 12, 28, 10)), /盡快/); // 週一上午
  assert.match(fixflowContactNotice(taipei(2026, 12, 28, 20)), /明天早上9:00後/); // 週一晚下班
  assert.match(fixflowContactNotice(taipei(2026, 12, 27, 10)), /明天早上9:00後/); // 週日休息
  assert.match(fixflowContactNotice(taipei(2026, 12, 26, 19)), /週一早上9:00後/); // 週六晚→週一
  assert.match(fixflowContactNotice(taipei(2026, 12, 28, 7)), /今天早上9:00後/); // 開店前
});

test("助理回覆六項一條龍：確認資訊/修改/找真人暫停/完工/滿意度/保養提醒", async () => {
  const kv = mockKV(); const env = mockEnv(kv);
  kv.store.set("fixflow:owner", "UOWNER");
  kv.store.set("fixflow:shopPhone", "04-2291-1234");
  kv.store.set("fixflow:casesToken", "tok123");
  const bodies = (calls) => calls.map((c) => String(c.opts.body || "")).join("\n");
  const pb = (data, userId = "U123") => ({
    type: "postback", timestamp: Date.now(), replyToken: "rt-pb",
    source: { type: "user", userId }, postback: { data },
  });
  // 1) 資料齊全新案：成立卡附確認按鈕
  let r = await postWebhook(env, [textEvent({ id: "six1",
    text: "自動門門卡住 張柏芝 0912-123-456 台中市北屯區太原路三段100號 明天上午方便" })]);
  assert.match(bodies(r.calls), /資訊正確嗎/);
  assert.match(bodies(r.calls), /fixflow_confirm_ok/);
  assert.match(bodies(r.calls), /fixflow_confirm_edit/);
  const leadId = JSON.parse(kv.store.get("fixflow:open:U123")).leadId;
  // 2) 要修改→引導補正；補正電話→重出成立卡＋老闆資訊已修改通知
  r = await postWebhook(env, [pb(`action=fixflow_confirm_edit&id=${leadId}`)]);
  assert.match(bodies(r.calls), /哪裡要改/);
  r = await postWebhook(env, [textEvent({ id: "six2", text: "電話改 0917-111-222" })]);
  assert.match(bodies(r.calls), /訂單成立/);
  assert.match(bodies(r.calls), /資訊已修改/);
  assert.match(bodies(r.calls), /0917111222/);
  // 3) 確認正確→標記已確認
  r = await postWebhook(env, [pb(`action=fixflow_confirm_ok&id=${leadId}`)]);
  assert.match(bodies(r.calls), /謝謝確認/);
  assert.equal(JSON.parse(kv.store.get(`fixflow:case:${leadId}`)).infoConfirmed, true);
  // 4) 找真人→回覆＋推老闆個人；之後補充只短回不追問
  r = await postWebhook(env, [textEvent({ id: "six3", text: "找真人" })]);
  assert.match(bodies(r.calls), /通知店家真人接手/);
  assert.ok(r.calls.some((c) => String(c.opts.body).includes('"to":"UOWNER"')
    && String(c.opts.body).includes("客人找真人")));
  assert.equal(JSON.parse(kv.store.get(`fixflow:case:${leadId}`)).humanHandoff, true);
  r = await postWebhook(env, [textEvent({ id: "six4", text: "我在門口等" })]);
  assert.match(bodies(r.calls), /已經通知店家真人接手/);
  assert.doesNotMatch(bodies(r.calls), /還差|再麻煩你補/);
  // 重複喊真人不重推老闆
  r = await postWebhook(env, [textEvent({ id: "six5", text: "真人客服" })]);
  assert.ok(!r.calls.some((c) => String(c.opts.body).includes('"to":"UOWNER"')));
  // 5) 老闆已聯絡解除暫停；已完成推完工卡＋排保養
  r = await postWebhook(env, [pb(`action=fixflow_contacted&id=${leadId}`, "UOWNER")]);
  assert.equal(JSON.parse(kv.store.get(`fixflow:case:${leadId}`)).humanHandoff, false);
  r = await postWebhook(env, [pb(`action=fixflow_done&id=${leadId}`, "UOWNER")]);
  assert.ok(r.calls.some((c) => String(c.opts.body).includes('"to":"U123"')
    && String(c.opts.body).includes("完工回報")));
  assert.match(bodies(r.calls), /fixflow_rate/);
  assert.match(bodies(r.calls), /很滿意/);
  const maintain = JSON.parse(kv.store.get(`fixflow:maintain:${leadId}`));
  assert.ok(maintain.dueAt - maintain.doneAt >= 180 * 86400e3 - 1000);
  // 重複點已完成不重推完工卡
  r = await postWebhook(env, [pb(`action=fixflow_done&id=${leadId}`, "UOWNER")]);
  assert.ok(!r.calls.some((c) => String(c.opts.body).includes("完工回報")
    && String(c.opts.body).includes('"to":"U123"')));
  // 6) 不滿意評分→記錄＋立刻通知老闆；重複評分不重推
  r = await postWebhook(env, [pb(`action=fixflow_rate&id=${leadId}&value=bad`)]);
  assert.match(bodies(r.calls), /很抱歉/);
  assert.ok(r.calls.some((c) => String(c.opts.body).includes('"to":"UOWNER"')
    && String(c.opts.body).includes("不滿意")));
  assert.equal(JSON.parse(kv.store.get(`fixflow:case:${leadId}`)).satisfaction, "bad");
  r = await postWebhook(env, [pb(`action=fixflow_rate&id=${leadId}&value=good`)]);
  assert.match(bodies(r.calls), /已經收到你的評分/);
  assert.ok(!r.calls.some((c) => String(c.opts.body).includes('"to":"UOWNER"')));
  // 統整表顯示確認與滿意度
  const html = await (await handleRequest(
    new Request("https://w/fixflow/cases?key=tok123"), env)).text();
  assert.match(html, /資訊已確認/);
  assert.match(html, /不滿意/);
  // 7) 保養到期推播一次；拒絕後標記不再提醒
  const schedCalls = [];
  const schedFetch = async (url, opts) => {
    schedCalls.push({ url, opts });
    return new Response("{}", { status: 200 });
  };
  const due = maintain.dueAt + 1000;
  const s1 = await handleScheduled(env, schedFetch, due, { forceMaintenance: true });
  assert.deepEqual(s1.maintenanceReminded, [leadId]);
  assert.ok(schedCalls.some((c) => String(c.opts.body).includes("保養提醒")));
  const s2 = await handleScheduled(env, schedFetch, due + 86400e3, { forceMaintenance: true });
  assert.deepEqual(s2.maintenanceReminded, []);
  r = await postWebhook(env, [pb(`action=fixflow_maintain_optout&id=${leadId}`)]);
  assert.match(bodies(r.calls), /不再傳保養提醒/);
  assert.equal(JSON.parse(kv.store.get(`fixflow:maintain:${leadId}`)).optOut, true);
});

test("助理回覆六項：SHOP_CONFIG 開關與保養天數可設定", async () => {
  const { configureShop, resetShopConfig, isHumanHandoffText, fixflowFeature } =
    await import("../worker.js");
  try {
    assert.equal(isHumanHandoffText("我要找真人"), true);
    assert.equal(isHumanHandoffText("真人"), true);
    assert.equal(isHumanHandoffText("自動門門卡住"), false);
    configureShop({ features: {
      humanHandoff: { enabled: false },
      maintenanceReminder: { enabled: true, days: 90 },
      contactHours: { enabled: true, openHour: 8, closeHour: 20, closedWeekdays: [] },
    } });
    assert.equal(isHumanHandoffText("找真人"), false);
    assert.equal(fixflowFeature("maintenanceReminder").days, 90);
  } finally { resetShopConfig(); }
});

test("保養提醒一鍵登記：帶舊案資料開保養新案，只追問時間", async () => {
  const kv = mockKV(); const env = mockEnv(kv);
  kv.store.set("fixflow:owner", "UOWNER");
  kv.store.set("fixflow:maintain:FF-OLD", JSON.stringify({
    leadId: "FF-OLD", customerUserId: "U123", dueAt: Date.now() - 1000,
    info: { contactName: "張柏芝", phone: "0917111222", area: "台中市北屯區",
      address: "台中市北屯區太原路三段100號", doorType: "自動門", symptom: "門卡住" },
  }));
  const r = await postWebhook(env, [{
    type: "postback", timestamp: Date.now(), replyToken: "rt",
    source: { type: "user", userId: "U123" },
    postback: { data: "action=fixflow_maintain_book&id=FF-OLD" },
  }]);
  const bodies = r.calls.map((c) => String(c.opts.body || "")).join("\n");
  assert.match(bodies, /保養維護/);
  assert.match(bodies, /方便聯絡的時間/);
  const open = JSON.parse(kv.store.get("fixflow:open:U123"));
  assert.notEqual(open.leadId, "FF-OLD");
  assert.equal(open.category, "保養維護");
  assert.equal(JSON.parse(kv.store.get("fixflow:maintain:FF-OLD")).bookedLeadId, open.leadId);
});

// ---------- finalfix 回歸（2026-12-28 事故命名：正例＋近失例） ----------
const ffBodies = (calls) => calls.map((c) => String(c.opts.body || "")).join("\n");
const ffPushTos = (calls) => calls.filter((c) => c.url.includes("/message/push"))
  .map((c) => JSON.parse(c.opts.body).to);
const ffPb = (data, userId = "U123", source = null) => ({
  type: "postback", timestamp: Date.now(), replyToken: "rt-ff",
  source: source || { type: "user", userId }, postback: { data },
});
const ffGroup = (text, userId, groupId = "Cgroup1", id = "ffg" + Math.random()) => ({
  type: "message", replyToken: "rt-ffg", timestamp: Date.now(),
  source: { type: "group", groupId, userId },
  message: { type: "text", id, text, mention: { mentionees: [{ isSelf: true, type: "user" }] } },
});
async function ffWebhook(env, events, fetchImpl) {
  const body = JSON.stringify({ destination: "Uxxx", events });
  const calls = [];
  const impl = fetchImpl || (async (url, opts) => {
    calls.push({ url, opts });
    return new Response("{}", { status: 200 });
  });
  const req = new Request("https://worker.example/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Line-Signature": sign(body) },
    body,
  });
  const res = await handleRequest(req, env, impl);
  return { res, calls, body: await res.clone().json().catch(() => null) };
}
const ffCase = (kv, leadId, over = {}) => kv.store.set(`fixflow:case:${leadId}`, JSON.stringify({
  leadId, customerUserId: "U123", status: "待處理", category: "自動門維修",
  urgency: "medium", emergency: false, createdAt: Date.now(), missing: [],
  info: { contactName: "張柏芝", phone: "0917111222", area: "台中市北屯區",
    address: "台中市北屯區太原路三段100號", preferredTime: "明天下午",
    doorType: "自動門", symptom: "門卡住" },
  messages: ["自動門門卡住"], history: [], photoCount: 0, ...over,
}));

test("事故finalfix-1 群組綁定授權：陌生人綁定/解綁/模式拒絕不覆寫，老闆與綁定碼可綁", async () => {
  const kv = mockKV(); const env = mockEnv(kv);
  kv.store.set("fixflow:owner", "Uowner");
  kv.store.set("fixflow:ownerGroup", "Corig");
  // 近失例：陌生人在別的群組綁定/解綁/改模式全拒絕
  let r = await postWebhook(env, [ffGroup("@管家 綁定老闆群組", "Ustranger", "Cevil", "s1")]);
  assert.equal(kv.store.get("fixflow:ownerGroup"), "Corig");
  assert.match(ffBodies(r.calls), /只有已綁定的老闆/);
  await postWebhook(env, [ffGroup("@管家 解綁老闆群組", "Ustranger", "Corig", "s2")]);
  assert.equal(kv.store.get("fixflow:ownerGroup"), "Corig");
  await postWebhook(env, [ffGroup("@管家 老闆通知模式 兩者", "Ustranger", "Corig", "s3")]);
  assert.equal(kv.store.get("fixflow:ownerMode"), undefined);
  // 正例：附綁定碼可綁新群組，碼消耗
  kv.store.set("fixflow:ownerBindCode", "123456");
  r = await postWebhook(env, [ffGroup("@管家 綁定老闆群組 123456", "Utech", "Cnew", "s4")]);
  assert.equal(kv.store.get("fixflow:ownerGroup"), "Cnew");
  assert.equal(kv.store.get("fixflow:ownerBindCode"), undefined);
  // 正例：老闆本人改模式/解綁
  await postWebhook(env, [ffGroup("@管家 老闆通知模式 群組", "Uowner", "Cnew", "s5")]);
  assert.equal(kv.store.get("fixflow:ownerMode"), "group");
  await postWebhook(env, [ffGroup("@管家 解綁老闆群組", "Uowner", "Cnew", "s6")]);
  assert.equal(kv.store.has("fixflow:ownerGroup"), false);
});

test("事故finalfix-2 postback驗身分：陌生人不能改狀態/評分/確認，幽靈案不建不推，開關關閉不生效", async () => {
  const { configureShop, resetShopConfig } = await import("../worker.js");
  const kv = mockKV(); const env = mockEnv(kv);
  kv.store.set("fixflow:owner", "Uowner");
  kv.store.set("fixflow:ownerGroup", "Cgroup1");
  ffCase(kv, "FF-SEC-1", { status: "已完成" });
  // 近失例：客人自己點已聯絡、陌生人評分/確認全拒絕
  let r = await postWebhook(env, [ffPb("action=fixflow_contacted&id=FF-SEC-1", "U123")]);
  assert.equal(JSON.parse(kv.store.get("fixflow:case:FF-SEC-1")).status, "已完成");
  assert.match(ffBodies(r.calls), /只有店家老闆/);
  r = await postWebhook(env, [ffPb("action=fixflow_rate&id=FF-SEC-1&value=bad", "Ustranger")]);
  assert.equal(JSON.parse(kv.store.get("fixflow:case:FF-SEC-1")).satisfaction, undefined);
  assert.equal(ffPushTos(r.calls).length, 0);
  r = await postWebhook(env, [ffPb("action=fixflow_confirm_ok&id=FF-SEC-1", "Ustranger")]);
  assert.equal(JSON.parse(kv.store.get("fixflow:case:FF-SEC-1")).infoConfirmed, undefined);
  // 幽靈案：不存在案件不建案不進佇列不推播
  const before = queueRecords(kv).length;
  r = await postWebhook(env, [ffPb("action=fixflow_done&id=FF-GHOST", "Uowner")]);
  assert.equal(kv.store.has("fixflow:case:FF-GHOST"), false);
  assert.equal(queueRecords(kv).length, before);
  assert.equal(ffPushTos(r.calls).length, 0);
  assert.match(ffBodies(r.calls), /找不到這件案件/);
  // 正例：綁定群組成員可點已聯絡（新案）
  ffCase(kv, "FF-SEC-2");
  r = await postWebhook(env, [ffPb("action=fixflow_contacted&id=FF-SEC-2", "Utech",
    { type: "group", groupId: "Cgroup1", userId: "Utech" })]);
  assert.equal(JSON.parse(kv.store.get("fixflow:case:FF-SEC-2")).status, "已聯絡");
  // features 關閉：評分不生效
  try {
    configureShop({ features: { satisfaction: { enabled: false } } });
    r = await postWebhook(env, [ffPb("action=fixflow_rate&id=FF-SEC-1&value=good", "U123")]);
    assert.equal(JSON.parse(kv.store.get("fixflow:case:FF-SEC-1")).satisfaction, undefined);
    assert.match(ffBodies(r.calls), /沒有開啟/);
  } finally { resetShopConfig(); }
});

test("事故finalfix-3 綁定碼錯誤5次作廢、成功通知舊老闆；近失例4次錯仍可綁", async () => {
  const kv = mockKV(); const env = mockEnv(kv);
  kv.store.set("fixflow:owner", "Uold");
  kv.store.set("fixflow:ownerBindCode", "654321");
  for (let i = 0; i < 4; i++) {
    const ev = textEvent({ id: "bc" + i, text: "綁定老闆 000000" });
    ev.source.userId = "Uattacker";
    await postWebhook(env, [ev]);
  }
  assert.equal(kv.store.get("fixflow:ownerBindCode"), "654321"); // 4 次未作廢
  const ev5 = textEvent({ id: "bc5", text: "綁定老闆 000000" });
  ev5.source.userId = "Uattacker";
  await postWebhook(env, [ev5]);
  assert.equal(kv.store.has("fixflow:ownerBindCode"), false); // 第 5 次作廢
  const evOk = textEvent({ id: "bc6", text: "綁定老闆 654321" });
  evOk.source.userId = "Unew";
  await postWebhook(env, [evOk]);
  assert.equal(kv.store.get("fixflow:owner"), "Uold"); // 作廢後對碼也綁不了
  // 正例：新碼綁定成功通知舊老闆
  kv.store.set("fixflow:ownerBindCode", "111222");
  const evNew = textEvent({ id: "bc7", text: "綁定老闆 111222" });
  evNew.source.userId = "Unew";
  const r = await postWebhook(env, [evNew]);
  assert.equal(kv.store.get("fixflow:owner"), "Unew");
  assert.ok(r.calls.some((c) => c.url.includes("/push")
    && JSON.parse(c.opts.body).to === "Uold" && ffBodies([c]).includes("接手")));
});

test("事故finalfix-4/5/6 CSV公式注入中和、shop-config深層剔秘密、JSON/CSP安全標頭", async () => {
  const { fixflowCasesCsv, configureShop, resetShopConfig } = await import("../worker.js");
  const csv = fixflowCasesCsv([{
    leadId: "FF-1", createdAt: Date.now(), category: "自動門維修", status: "待處理",
    info: { company: "=HYPERLINK(\"http://evil\")", phone: "+886912345678",
      address: "@SUM(1+1)", symptom: "-2+3" }, missing: [],
  }]);
  assert.match(csv, /"'=HYPERLINK/);
  assert.match(csv, /"'\+886/);
  assert.match(csv, /"'@SUM/);
  assert.match(csv, /"'-2\+3/);
  assert.doesNotMatch(csv, /"=HYPERLINK/);
  // 深層剔除：巢狀 secret/token/apiKey 不存 KV 不回傳
  const kv = mockKV(); const env = mockEnv(kv);
  const auth = { Authorization: `Bearer ${QUEUE_TOKEN}`, "Content-Type": "application/json" };
  const post = await handleRequest(new Request("https://w/fixflow/shop-config", {
    method: "POST", headers: auth,
    body: JSON.stringify({ shop: { name: "測試店", apiKey: "leak1" },
      features: { humanHandoff: { enabled: true, token: "leak2" } },
      nested: { deep: { secret: "leak3" } } }),
  }), env);
  const bodyText = await post.text();
  assert.doesNotMatch(bodyText, /leak1|leak2|leak3/);
  assert.doesNotMatch(kv.store.get("fixflow:shopConfig"), /leak1|leak2|leak3/);
  assert.equal(post.headers.get("Cache-Control"), "no-store");
  assert.equal(post.headers.get("X-Content-Type-Options"), "nosniff");
  resetShopConfig();
  // 案件頁 CSP frame-ancestors none
  kv.store.set("fixflow:casesToken", "tok123");
  const page = await handleRequest(new Request("https://w/fixflow/cases?key=tok123"), env);
  assert.match(page.headers.get("Content-Security-Policy"), /frame-ancestors 'none'/);
  const health = await handleRequest(new Request("https://w/health"), env);
  assert.equal(health.headers.get("Cache-Control"), "no-store");
  assert.equal(health.headers.get("X-Content-Type-Options"), "nosniff");
});

test("事故finalfix-7 sync合併不復活：狀態只進不退、旗標OR、messages合併去重", async () => {
  const { mergeFixflowCaseRecord } = await import("../worker.js");
  const existing = {
    leadId: "FF-M1", customerUserId: "U123", status: "已完成", category: "自動門維修",
    info: { contactName: "張柏芝", phone: "0917111222", address: "台中市北屯區太原路三段100號",
      area: "台中市北屯區", preferredTime: "明天下午", doorType: "自動門", symptom: "門卡住" },
    missing: [], messages: ["自動門門卡住", "補電話"], infoConfirmed: true,
    maintenanceOptOut: true, photoCount: 2, history: [],
  };
  const stale = mergeFixflowCaseRecord(existing, {
    type: "fixflow", timestamp: 1000, userId: "U123",
    fixflow: { leadId: "FF-M1", isNew: true, status: "待處理", category: "自動門維修",
      missing: ["聯絡電話"], allMessages: ["自動門門卡住"], photoCount: 0 },
  }, 2000);
  assert.equal(stale.status, "已完成");
  assert.equal(stale.infoConfirmed, true);
  assert.equal(stale.maintenanceOptOut, true);
  assert.deepEqual(stale.messages, ["自動門門卡住", "補電話"]);
  assert.deepEqual(stale.missing, []);
  assert.equal(stale.photoCount, 2);
  // 正例：新訊息合併進來不重複
  const fresh = mergeFixflowCaseRecord(existing, {
    type: "fixflow", timestamp: 3000, userId: "U123",
    fixflow: { leadId: "FF-M1", status: "已完成", allMessages: ["自動門門卡住", "補電話", "謝謝"] },
  }, 4000);
  assert.deepEqual(fresh.messages, ["自動門門卡住", "補電話", "謝謝"]);
});

test("事故finalfix-8/9 結案後新故障開新案通知老闆；狀態降級禁止（postback+案件頁）", async () => {
  const kv = mockKV(); const env = mockEnv(kv);
  kv.store.set("fixflow:owner", "Uowner");
  ffCase(kv, "FF-OLD-1", { status: "已完成" });
  kv.store.set("fixflow:open:U123", JSON.stringify({
    leadId: "FF-OLD-1", status: "已完成", category: "自動門維修", createdAt: Date.now(),
    info: { contactName: "張柏芝", phone: "0917111222", area: "台中市北屯區",
      address: "台中市北屯區太原路三段100號", preferredTime: "明天下午",
      doorType: "自動門", symptom: "門卡住" }, messages: ["舊案"], photos: [],
  }));
  const r = await postWebhook(env, [textEvent({ id: "newfault1", text: "自動門又感應不到了" })]);
  const recs = queueRecords(kv).filter((x) => x.type === "fixflow");
  assert.equal(recs[recs.length - 1].fixflow.isNew, true);
  assert.notEqual(recs[recs.length - 1].fixflow.leadId, "FF-OLD-1");
  assert.ok(ffPushTos(r.calls).includes("Uowner")); // 新案通知老闆
  assert.equal(JSON.parse(kv.store.get("fixflow:case:FF-OLD-1")).status, "已完成");
  // 降級：已完成點已聯絡拒絕
  const r2 = await postWebhook(env, [ffPb("action=fixflow_contacted&id=FF-OLD-1", "Uowner")]);
  assert.equal(JSON.parse(kv.store.get("fixflow:case:FF-OLD-1")).status, "已完成");
  assert.match(ffBodies(r2.calls), /不能改回/);
  // 案件頁降級 409
  kv.store.set("fixflow:casesToken", "tok123");
  const form = new FormData(); form.set("leadId", "FF-OLD-1"); form.set("status", "已聯絡");
  const upd = await handleRequest(new Request("https://w/fixflow/cases/status?key=tok123",
    { method: "POST", body: form }), env);
  assert.equal(upd.status, 409);
  assert.equal(JSON.parse(kv.store.get("fixflow:case:FF-OLD-1")).status, "已完成");
});

test("事故finalfix-10 D1/KV旗標一致：loadCases合併取較新狀態不讓D1舊值蓋KV", async () => {
  const { loadFixflowCases } = await import("../worker.js");
  const kv = mockKV();
  const base = { leadId: "FF-D1", customerUserId: "U123", category: "自動門維修",
    createdAt: 1000, info: { contactName: "張柏芝", phone: "0917111222" },
    missing: [], messages: ["a"], history: [] };
  kv.store.set("fixflow:case:FF-D1", JSON.stringify({
    ...base, status: "已完成", infoConfirmed: true, updatedAt: 5000, messages: ["a", "b"],
  }));
  const env = { ...mockEnv(kv), DB: {
    prepare: (sql) => ({
      run: async () => ({}),
      all: async () => ({ results: [{ data: JSON.stringify({
        ...base, status: "待處理", infoConfirmed: false, updatedAt: 1000, messages: ["a"],
      }) }] }),
    }),
  } };
  const cases = await loadFixflowCases(env);
  assert.equal(cases.length, 1);
  assert.equal(cases[0].status, "已完成");
  assert.equal(cases[0].infoConfirmed, true);
  assert.deepEqual(cases[0].messages, ["a", "b"]);
});

test("事故finalfix-11 位置併案補齊寫索引/completeAt/通知老闆；無案先傳位置開案附上", async () => {
  const kv = mockKV(); const env = mockEnv(kv);
  kv.store.set("fixflow:owner", "Uowner");
  await postWebhook(env, [textEvent({ id: "loc-a",
    text: "自動門門卡住 張柏芝 0917-111-222 明天下午方便" })]);
  const leadId = JSON.parse(kv.store.get("fixflow:open:U123")).leadId;
  assert.equal(JSON.parse(kv.store.get(`fixflow:case:${leadId}`)).completeAt, null);
  const r = await postWebhook(env, [{ type: "message", timestamp: Date.now(), replyToken: "rt-loc",
    source: { type: "user", userId: "U123" },
    message: { id: "loc-b", type: "location", title: "門市", address: "台中市北屯區景賢路215號" } }]);
  const caseInfo = JSON.parse(kv.store.get(`fixflow:case:${leadId}`));
  assert.match(caseInfo.info.address, /景賢路215號/);
  assert.ok(caseInfo.completeAt > 0);
  assert.deepEqual(caseInfo.missing, []);
  assert.ok(ffPushTos(r.calls).includes("Uowner")); // 補齊通知老闆
  // 無案先傳位置 → pending，開案附上
  const kv2 = mockKV(); const env2 = mockEnv(kv2);
  await postWebhook(env2, [{ type: "message", timestamp: Date.now(), replyToken: "rt-loc2",
    source: { type: "user", userId: "U999" },
    message: { id: "loc-c", type: "location", address: "台中市西屯區文心路三段100號" } }]);
  assert.ok(kv2.store.has("fixflow:pending-location:U999"));
  const ev = textEvent({ id: "loc-d", text: "自動門門卡住" });
  ev.source.userId = "U999";
  await postWebhook(env2, [ev]);
  const open2 = JSON.parse(kv2.store.get("fixflow:open:U999"));
  assert.match(open2.info.address, /文心路三段100號/);
  assert.equal(kv2.store.has("fixflow:pending-location:U999"), false);
});

test("事故finalfix-12/17 maintain_book去重驗紀錄、optout全域新案不再排", async () => {
  const kv = mockKV(); const env = mockEnv(kv);
  kv.store.set("fixflow:owner", "Uowner");
  // 幽靈保養登記不建案
  let r = await postWebhook(env, [ffPb("action=fixflow_maintain_book&id=FF-GHOST", "U123")]);
  assert.equal(queueRecords(kv).filter((x) => x.type === "fixflow").length, 0);
  assert.match(ffBodies(r.calls), /找不到這件案件/);
  kv.store.set("fixflow:maintain:FF-OLD", JSON.stringify({
    leadId: "FF-OLD", customerUserId: "U123", dueAt: Date.now() - 1000,
    info: { contactName: "張柏芝", phone: "0917111222", area: "台中市北屯區",
      address: "台中市北屯區太原路三段100號", doorType: "自動門" },
  }));
  r = await postWebhook(env, [ffPb("action=fixflow_maintain_book&id=FF-OLD", "U123")]);
  const booked = JSON.parse(kv.store.get("fixflow:maintain:FF-OLD")).bookedLeadId;
  assert.ok(booked);
  const countAfterFirst = queueRecords(kv).filter((x) => x.type === "fixflow").length;
  r = await postWebhook(env, [ffPb("action=fixflow_maintain_book&id=FF-OLD", "U123")]);
  assert.equal(queueRecords(kv).filter((x) => x.type === "fixflow").length, countAfterFirst);
  assert.match(ffBodies(r.calls), /已經幫你登記保養/);
  // optout 全域：之後新案完工不再排保養
  await postWebhook(env, [ffPb("action=fixflow_maintain_optout&id=FF-OLD", "U123")]);
  assert.ok(kv.store.has("fixflow:maintain-optout:U123"));
  const { scheduleFixflowMaintenance } = await import("../worker.js");
  const scheduled = await scheduleFixflowMaintenance(env, {
    leadId: "FF-NEW-9", customerUserId: "U123", info: {},
  });
  assert.equal(scheduled, null);
  assert.equal(kv.store.has("fixflow:maintain:FF-NEW-9"), false);
});

test("事故finalfix-13 完工推播失敗可重試：再點已完成補推、回覆誠實標示失敗", async () => {
  const kv = mockKV(); const env = mockEnv(kv);
  kv.store.set("fixflow:owner", "Uowner");
  ffCase(kv, "FF-DONE-1");
  let pushFail = true;
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    if (pushFail && url.includes("/message/push")) return new Response("err", { status: 500 });
    return new Response("{}", { status: 200 });
  };
  let r = await ffWebhook(env, [ffPb("action=fixflow_done&id=FF-DONE-1", "Uowner")], fetchImpl);
  assert.match(ffBodies(calls), /完工回報傳送失敗/);
  assert.doesNotMatch(ffBodies(calls), /完工回報已傳給客人/);
  assert.equal(JSON.parse(kv.store.get("fixflow:case:FF-DONE-1")).completionNotifiedAt, undefined);
  pushFail = false;
  calls.length = 0;
  r = await ffWebhook(env, [ffPb("action=fixflow_done&id=FF-DONE-1", "Uowner")], fetchImpl);
  assert.ok(calls.some((c) => c.url.includes("/push")
    && JSON.parse(c.opts.body).to === "U123" && ffBodies([c]).includes("完工回報")));
  assert.match(ffBodies(calls), /完工回報已傳給客人/);
  assert.ok(JSON.parse(kv.store.get("fixflow:case:FF-DONE-1")).completionNotifiedAt > 0);
  // 近失例：已通知再點不重推
  calls.length = 0;
  await ffWebhook(env, [ffPb("action=fixflow_done&id=FF-DONE-1", "Uowner")], fetchImpl);
  assert.equal(calls.filter((c) => c.url.includes("/push")).length, 0);
  assert.match(ffBodies(calls), /先前已傳/);
});

test("事故finalfix-14 找真人無案/已完成防重複推播；真人期間照片不追問並通知老闆", async () => {
  const kv = mockKV(); const env = mockEnv(kv);
  kv.store.set("fixflow:owner", "Uowner");
  let r = await postWebhook(env, [textEvent({ id: "h1", text: "找真人" })]);
  assert.equal(ffPushTos(r.calls).filter((t) => t === "Uowner").length, 1);
  r = await postWebhook(env, [textEvent({ id: "h2", text: "真人客服" })]);
  assert.equal(ffPushTos(r.calls).length, 0); // 冷卻內不重推
  assert.match(ffBodies(r.calls), /已經通知/);
  // 真人期間照片
  const kv2 = mockKV(); const env2 = mockEnv(kv2);
  kv2.store.set("fixflow:owner", "Uowner");
  await postWebhook(env2, [textEvent({ id: "h3", text: "自動門門卡住" })]);
  await postWebhook(env2, [textEvent({ id: "h4", text: "找真人" })]);
  r = await postWebhook(env2, [{ type: "message", timestamp: Date.now(), replyToken: "rt-img",
    webhookEventId: "evt-himg", source: { type: "user", userId: "U123" },
    message: { id: "himg1", type: "image" } }]);
  assert.match(ffBodies(r.calls), /真人接手/);
  assert.doesNotMatch(ffBodies(r.calls.filter((c) => c.url.includes("/reply"))), /還缺/);
  assert.ok(ffPushTos(r.calls).includes("Uowner"));
});

test("事故finalfix-15 取消意圖標記取消通知老闆停提醒；禮貌詞無案短回；影片語音引導", async () => {
  const kv = mockKV(); const env = mockEnv(kv);
  kv.store.set("fixflow:owner", "Uowner");
  await postWebhook(env, [textEvent({ id: "c1",
    text: "自動門門卡住 張柏芝 0917-111-222 台中市北屯區太原路三段100號 明天下午方便" })]);
  const leadId = JSON.parse(kv.store.get("fixflow:open:U123")).leadId;
  let r = await postWebhook(env, [textEvent({ id: "c2", text: "不用了，取消這件" })]);
  assert.equal(JSON.parse(kv.store.get(`fixflow:case:${leadId}`)).status, "已取消");
  assert.match(ffBodies(r.calls), /已取消/);
  assert.ok(r.calls.some((c) => c.url.includes("/push")
    && JSON.parse(c.opts.body).to === "Uowner" && ffBodies([c]).includes("取消")));
  const { fixflowReminderDue } = await import("../worker.js");
  assert.equal(fixflowReminderDue(
    JSON.parse(kv.store.get(`fixflow:case:${leadId}`)), Date.now() + 86400e3), false);
  // 近失例：取消提醒是管家指令不取消案件
  const kv2 = mockKV(); const env2 = mockEnv(kv2);
  await postWebhook(env2, [textEvent({ id: "c3", text: "自動門門卡住" })]);
  const lead2 = JSON.parse(kv2.store.get("fixflow:open:U123")).leadId;
  r = await postWebhook(env2, [textEvent({ id: "c4", text: "取消剛才的提醒" })]);
  assert.notEqual(JSON.parse(kv2.store.get(`fixflow:case:${lead2}`)).status, "已取消");
  // 禮貌詞無案短回不進管家佇列
  const kv3 = mockKV(); const env3 = mockEnv(kv3);
  r = await postWebhook(env3, [textEvent({ id: "c5", text: "謝謝您" })]);
  assert.match(ffBodies(r.calls), /不客氣/);
  assert.equal(queueRecords(kv3).length, 0);
  // 影片/語音引導傳照片或文字
  for (const [id, type] of [["c6", "video"], ["c7", "audio"]]) {
    r = await postWebhook(env3, [{ type: "message", timestamp: Date.now(), replyToken: "rt-" + id,
      source: { type: "user", userId: "U123" }, message: { id, type } }]);
    assert.match(ffBodies(r.calls), /改傳照片|打字描述/);
    assert.equal(queueRecords(kv3).length, 0);
  }
});

test("事故finalfix-16 確認修改需真的變更才通知老闆、名字改X可改、未齊確認不預標", async () => {
  const kv = mockKV(); const env = mockEnv(kv);
  kv.store.set("fixflow:owner", "Uowner");
  await postWebhook(env, [textEvent({ id: "cf1",
    text: "自動門門卡住 張柏芝 0917-111-222 台中市北屯區太原路三段100號 明天下午方便" })]);
  const leadId = JSON.parse(kv.store.get("fixflow:open:U123")).leadId;
  await postWebhook(env, [ffPb(`action=fixflow_confirm_edit&id=${leadId}`, "U123")]);
  // 近失例：沒給變更內容不通知老闆
  let r = await postWebhook(env, [textEvent({ id: "cf2", text: "嗯嗯" })]);
  assert.equal(ffPushTos(r.calls).filter((t) => t === "Uowner").length, 0);
  // 正例：名字改X 真的改並通知
  r = await postWebhook(env, [textEvent({ id: "cf3", text: "名字改陳小明" })]);
  assert.equal(JSON.parse(kv.store.get("fixflow:open:U123")).info.contactName, "陳小明");
  assert.ok(r.calls.some((c) => c.url.includes("/push")
    && JSON.parse(c.opts.body).to === "Uowner" && ffBodies([c]).includes("資訊已修改")));
  // 未齊按確認不預先標記
  const kv2 = mockKV(); const env2 = mockEnv(kv2);
  ffCase(kv2, "FF-CF-2", { info: { symptom: "門卡住" }, missing: ["聯絡電話"] });
  r = await postWebhook(env2, [ffPb("action=fixflow_confirm_ok&id=FF-CF-2", "U123")]);
  assert.equal(JSON.parse(kv2.store.get("fixflow:case:FF-CF-2")).infoConfirmed, undefined);
  assert.match(ffBodies(r.calls), /先不標記/);
});

test("事故finalfix-18/19 部分目標失敗只補失敗目標、push帶冪等鍵", async () => {
  const kv = mockKV(); const env = mockEnv(kv);
  kv.store.set("fixflow:owner", "Uowner");
  kv.store.set("fixflow:ownerGroup", "Cgroup1");
  kv.store.set("fixflow:ownerMode", "both");
  let groupFail = true;
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    if (groupFail && url.includes("/push") && JSON.parse(opts.body).to === "Cgroup1") {
      return new Response("err", { status: 500 });
    }
    return new Response("{}", { status: 200 });
  };
  await ffWebhook(env, [textEvent({ id: "p1", text: "自動門門卡住" })], fetchImpl);
  // push 帶 X-Line-Retry-Key UUID
  const pushCall = calls.find((c) => c.url.includes("/push"));
  assert.match(pushCall.opts.headers["X-Line-Retry-Key"],
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  const recKey = [...kv.store.keys()].find((k) => !k.startsWith("fixflow:") && k !== "__pending__");
  const rec = JSON.parse(kv.store.get(recKey));
  assert.deepEqual(rec.fixflow.ownerDeliveredTargets, ["Uowner"]);
  assert.deepEqual(rec.fixflow.ownerFailedTargets, ["Cgroup1"]);
  // redeliver 只補群組、不重推老闆個人
  groupFail = false;
  calls.length = 0;
  const auth = { Authorization: `Bearer ${QUEUE_TOKEN}`, "Content-Type": "application/json" };
  const res = await handleRequest(new Request("https://w/fixflow/redeliver", {
    method: "POST", headers: auth, body: JSON.stringify({ key: recKey }),
  }), env, fetchImpl);
  assert.equal((await res.json()).ok, true);
  assert.deepEqual(ffPushTos(calls), ["Cgroup1"]);
});

test("事故finalfix-18b 提醒/彙總部分失敗只補失敗目標", async () => {
  const kv = mockKV(); const env = mockEnv(kv);
  kv.store.set("fixflow:owner", "Uowner");
  kv.store.set("fixflow:ownerGroup", "Cgroup1");
  kv.store.set("fixflow:ownerMode", "both");
  const now = Date.now();
  ffCase(kv, "FF-RM-1", { createdAt: now - 3600e3, completeAt: now - 3600e3 });
  let groupFail = true;
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    if (groupFail && url.includes("/push") && JSON.parse(opts.body).to === "Cgroup1") {
      return new Response("err", { status: 500 });
    }
    return new Response("{}", { status: 200 });
  };
  let s = await handleScheduled(env, fetchImpl, now, {});
  assert.deepEqual(s.reminded, []);
  assert.deepEqual(JSON.parse(kv.store.get("fixflow:case:FF-RM-1")).remindDelivered.targets, ["Uowner"]);
  groupFail = false;
  calls.length = 0;
  s = await handleScheduled(env, fetchImpl, now + 1000, {});
  assert.deepEqual(s.reminded, ["FF-RM-1"]);
  assert.deepEqual(ffPushTos(calls), ["Cgroup1"]); // 只補失敗目標
});

test("事故finalfix-20/21 KV分頁、sync已處理標記不重跑AI、AI分類白名單", async () => {
  const { listKvKeys, syncFixflowRecord, aiPolishSummaryDetailed } = await import("../worker.js");
  const store = new Map([["a", "1"], ["b", "2"], ["c", "3"]]);
  const pagedKv = {
    store,
    async put(k, v) { store.set(k, v); },
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async delete(k) { store.delete(k); },
    async list(opts = {}) {
      const names = [...store.keys()].filter((n) => !opts.prefix || n.startsWith(opts.prefix));
      const start = opts.cursor ? Number(opts.cursor) : 0;
      const page = names.slice(start, start + 2);
      const complete = start + 2 >= names.length;
      return { keys: page.map((name) => ({ name })),
        list_complete: complete, cursor: complete ? undefined : String(start + 2) };
    },
  };
  assert.deepEqual(await listKvKeys({ QUEUE: pagedKv }), ["a", "b", "c"]);
  // sync 標記：第二次不呼叫 AI
  const kv = mockKV();
  let aiCalls = 0;
  const env = { ...mockEnv(kv), FIXFLOW_AI_API_KEY: "test-key" };
  const fetchImpl = async () => {
    aiCalls++;
    return new Response(JSON.stringify({ choices: [{ message: { content:
      '{"summary":"摘要","category":"不存在的分類"}' } }] }), { status: 200 });
  };
  const record = { type: "fixflow", userId: "U123", timestamp: Date.now(),
    fixflow: { leadId: "FF-SYNC-1", isNew: true, category: "自動門維修", status: "待處理",
      missing: [], allMessages: ["自動門門卡住"], delivery: "failed",
      company: "泰山門市", phone: "0917111222", address: "台中市北屯區太原路三段100號",
      area: "台中市北屯區", preferredTime: "明天下午", doorType: "自動門", symptom: "門卡住" } };
  await kv.put("k1", JSON.stringify(record));
  const r1 = await syncFixflowRecord(env, fetchImpl, "k1", record, Date.now(), { ack: false });
  assert.equal(r1.synced, true);
  assert.equal(aiCalls, 1);
  // 白名單外分類不採用
  assert.equal(JSON.parse(kv.store.get("fixflow:case:FF-SYNC-1")).category, "自動門維修");
  const marked = JSON.parse(kv.store.get("k1"));
  assert.ok(marked.fixflow.syncedAt && marked.fixflow.syncHash);
  const r2 = await syncFixflowRecord(env, fetchImpl, "k1", marked, Date.now(), { ack: false });
  assert.equal(r2.skipped, "already-synced");
  assert.equal(aiCalls, 1); // 不重跑 AI
  const ai = await aiPolishSummaryDetailed(fetchImpl, env, { messages: [], info: {}, missing: [] });
  assert.equal(ai.category, null);
});

test("事故finalfix-22 擷取：縣轄市/區+路門牌算齊、+886、只傳姓名、新症狀觸發、今天不誤判", async () => {
  const { fixflowFullAddress, fixflowMissing, isFixflowText } = await import("../worker.js");
  let info = extractFixflowInfo("台東縣台東市中正路100號");
  assert.equal(fixflowFullAddress(info), "台東縣台東市中正路100號");
  info = extractFixflowInfo("北屯區太原路三段100號");
  assert.match(fixflowFullAddress(info), /北屯區太原路三段100號/);
  // 近失例：只有路名門牌沒區不算齊、只有區不算齊
  assert.equal(fixflowFullAddress(extractFixflowInfo("太原路三段100號")), "");
  assert.equal(fixflowFullAddress(extractFixflowInfo("台中市北屯區")), "");
  assert.equal(extractFixflowInfo("電話 +886-912-345-678").phone, "0912345678");
  assert.equal(extractFixflowInfo("+886912345678").phone, "0912345678");
  assert.equal(extractFixflowInfo("張柏芝").contactName, "張柏芝");
  for (const t of ["遙控器壞了", "馬達壞了", "門很慢"]) {
    assert.equal(isFixflowText(t), true, t);
    assert.ok(extractFixflowInfo(t).symptom, t);
    assert.ok(!fixflowMissing(
      { ...extractFixflowInfo(t), contactName: "張柏芝", phone: "0917111222",
        address: "台中市北屯區太原路三段100號", area: "台中市北屯區",
        preferredTime: "明天下午" }, "自動門維修").some((m) => m.includes("故障")), t);
  }
  assert.equal(extractFixflowInfo("今天傳給你").preferredTime, "");
  assert.equal(extractFixflowInfo("今天方便").preferredTime, "");
  assert.equal(extractFixflowInfo("今天下午方便").preferredTime, "今天下午");
  assert.equal(extractFixflowInfo("明天方便").preferredTime, "");
});

test("事故finalfix-23 設定：reminders/dailySummaryHour/casePrefix/保養時段/configureShop(null)/圖行業/中性文案", async () => {
  const { configureShop, resetShopConfig, fixflowReminderDue, fixflowLeadId,
    fixflowTroubleshootMessages, fixflowCompletionCard, fixflowMaintenanceCard,
    fixflowInContactHours } = await import("../worker.js");
  try {
    configureShop({
      industry: "冷氣", productName: "冷氣", casePrefix: "AC",
      reminders: { afterMinutes: 5, emergencyMinutes: 2, max: 1, dailySummaryHour: 10 },
      features: { contactHours: { enabled: true, openHour: 10, closeHour: 20, closedWeekdays: [0] } },
    });
    const now = Date.now();
    assert.equal(fixflowReminderDue(
      { status: "待處理", completeAt: now - 6 * 60000, remindCount: 0 }, now), true);
    assert.equal(fixflowReminderDue(
      { status: "待處理", completeAt: now - 6 * 60000, remindCount: 1 }, now), false);
    assert.equal(fixflowLeadId("20261228", 3), "AC-20261228-003");
    // 保養時段看 contactHours：週一 9 點未開、11 點營業
    const taipei = (h) => Date.UTC(2026, 11, 28, h - 8);
    assert.equal(fixflowInContactHours(taipei(9)), false);
    assert.equal(fixflowInContactHours(taipei(11)), true);
    // 簡易排除圖行業不符不附圖
    const msgs = fixflowTroubleshootMessages("https://w.example");
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].type, "flex");
    // 完工/保養文案不寫死自動門
    const completion = JSON.stringify(fixflowCompletionCard(
      { leadId: "AC-1", category: "冷氣維修", info: {}, shopPhone: "" }));
    assert.doesNotMatch(completion, /門用起來|門有任何問題/);
    assert.match(completion, /冷氣用起來/);
    const maint = JSON.stringify(fixflowMaintenanceCard({ leadId: "AC-1", info: {}, days: 90 }));
    assert.doesNotMatch(maint, /感應和軌道/);
  } finally { resetShopConfig(); }
  // configureShop(null) 重置預設
  configureShop({ industry: "冷氣", casePrefix: "AC" });
  const cfg = configureShop(null);
  assert.equal(cfg.industry, "自動門");
  assert.equal(cfg.casePrefix, "FF");
  // dailySummaryHour 生效：設定 10 點，9 點不推、10 點推
  try {
    configureShop({ reminders: { dailySummaryHour: 10 } });
    const kv = mockKV(); const env = mockEnv(kv);
    kv.store.set("fixflow:owner", "Uowner");
    ffCase(kv, "FF-DS-1", { createdAt: Date.now() });
    const calls = [];
    const fetchImpl = async (url, opts) => {
      calls.push({ url, opts });
      return new Response("{}", { status: 200 });
    };
    const at9 = Date.UTC(2026, 11, 28, 1, 30); // 台北 9:30 週一
    let s = await handleScheduled(env, fetchImpl, at9, {});
    assert.equal(s.dailySent, false);
    const at10 = Date.UTC(2026, 11, 28, 2, 30); // 台北 10:30
    s = await handleScheduled(env, fetchImpl, at10, {});
    assert.equal(s.dailySent, true);
  } finally { resetShopConfig(); }
});

test("事故finalfix-24 選單fallback：未設官網/電話點公司介紹/聯絡回資訊不併案不進管家", async () => {
  const kv = mockKV(); const env = mockEnv(kv);
  await postWebhook(env, [textEvent({ id: "m1", text: "自動門門卡住" })]);
  const leadId = JSON.parse(kv.store.get("fixflow:open:U123")).leadId;
  const before = queueRecords(kv).length;
  let r = await postWebhook(env, [textEvent({ id: "m2", text: "公司介紹" })]);
  assert.match(ffBodies(r.calls), /官網還沒設定|提供自動門服務/);
  assert.equal(queueRecords(kv).length, before);
  assert.equal(JSON.parse(kv.store.get("fixflow:open:U123")).leadId, leadId);
  assert.doesNotMatch(JSON.stringify(JSON.parse(kv.store.get("fixflow:open:U123")).messages), /公司介紹/);
  r = await postWebhook(env, [textEvent({ id: "m3", text: "聯絡店家" })]);
  assert.match(ffBodies(r.calls), /店家電話還沒設定/);
  assert.equal(queueRecords(kv).length, before);
});

test("事故finalfix-25 新意圖：併入記錄原意圖、反向衝突也確認、另外登記帶舊聯絡資料", async () => {
  // 併入這件記錄原意圖訊息
  const kv = mockKV(); const env = mockEnv(kv);
  await postWebhook(env, [textEvent({ id: "i1", text: "自動門門卡住" })]);
  await postWebhook(env, [textEvent({ id: "i2", text: "想新機安裝自動門，請估價" })]);
  await postWebhook(env, [textEvent({ id: "i3", text: "併入這件" })]);
  const recs = queueRecords(kv).filter((x) => x.type === "fixflow");
  assert.ok(recs[recs.length - 1].fixflow.allMessages.some((m) => m.includes("新機安裝")));
  assert.equal(recs[recs.length - 1].fixflow.category, "自動門維修");
  // 反向衝突：安裝案傳維修也確認
  const kv2 = mockKV(); const env2 = mockEnv(kv2);
  await postWebhook(env2, [textEvent({ id: "i4", text: "想新機安裝自動門，請估價" })]);
  let r = await postWebhook(env2, [textEvent({ id: "i5", text: "舊的自動門門卡住想維修" })]);
  assert.match(ffBodies(r.calls), /另外登記自動門維修嗎/);
  assert.equal(queueRecords(kv2).filter((x) => x.type === "fixflow").length, 1);
  // 另外登記帶舊案聯絡資料（不帶舊時間）
  const kv3 = mockKV(); const env3 = mockEnv(kv3);
  kv3.store.set("fixflow:owner", "Uowner");
  await postWebhook(env3, [textEvent({ id: "i6",
    text: "自動門門卡住 張柏芝 0917-111-222 台中市北屯區太原路三段100號" })]);
  r = await postWebhook(env3, [textEvent({ id: "i7", text: "另外登記新機安裝自動門" })]);
  const recs3 = queueRecords(kv3).filter((x) => x.type === "fixflow");
  const newRec = recs3[recs3.length - 1];
  assert.equal(newRec.fixflow.isNew, true);
  assert.equal(newRec.fixflow.contactName, "張柏芝");
  assert.equal(newRec.fixflow.phone, "0917111222");
  assert.match(newRec.fixflow.address, /太原路三段100號/);
  assert.deepEqual(newRec.fixflow.missing, ["方便聯絡的時間"]);
});

test("事故finalfix-18c 每日彙總部分失敗只補失敗目標；其他近失例", async () => {
  const kv = mockKV(); const env = mockEnv(kv);
  kv.store.set("fixflow:owner", "Uowner");
  kv.store.set("fixflow:ownerGroup", "Cgroup1");
  kv.store.set("fixflow:ownerMode", "both");
  ffCase(kv, "FF-DS-9", { createdAt: Date.now() });
  let groupFail = true;
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    if (groupFail && url.includes("/push") && JSON.parse(opts.body).to === "Cgroup1") {
      return new Response("err", { status: 500 });
    }
    return new Response("{}", { status: 200 });
  };
  const at9 = Date.UTC(2026, 11, 28, 1, 30); // 台北週一 9:30
  let s = await handleScheduled(env, fetchImpl, at9, {});
  assert.equal(s.dailySent, false);
  groupFail = false;
  calls.length = 0;
  s = await handleScheduled(env, fetchImpl, at9 + 5 * 60000, {});
  assert.equal(s.dailySent, true);
  assert.deepEqual(ffPushTos(calls), ["Cgroup1"]);
  // 縣轄市近失/正例
  const { fixflowFullAddress } = await import("../worker.js");
  assert.equal(fixflowFullAddress(extractFixflowInfo("彰化縣彰化市中山路100號")),
    "彰化縣彰化市中山路100號");
  assert.equal(extractFixflowInfo("嗯嗯").contactName, "");
});

test("FF暫停：關鍵字不建案進管家佇列、follow回管家歡迎、照片進管家佇列、postback不處理", async () => {
  const kv = mockKV(); const env = mockEnv(kv);
  kv.store.set("fixflow:paused", "1");
  kv.store.set("fixflow:owner", "Uowner");
  // FF 關鍵字 -> 一般佇列，無 fixflow 紀錄/案件
  let r = await postWebhook(env, [textEvent({ id: "p1", text: "自動門感應不到人，門不開，想預約維修" })]);
  assert.equal(r.body.accepted, 1);
  let recs = queueRecords(kv);
  assert.equal(recs.length, 1);
  assert.equal(recs[0].type, undefined);
  assert.match(recs[0].text, /自動門/);
  assert.equal([...kv.store.keys()].some((k) => k.startsWith("fixflow:case:")), false);
  assert.equal(JSON.parse(r.calls[0].opts.body).messages[0].text, "收到，我先記下來");
  // 綁定碼不處理（進佇列，老闆不變）
  r = await postWebhook(env, [textEvent({ id: "p2", text: "綁定老闆 123456" })]);
  assert.equal(kv.store.get("fixflow:owner"), "Uowner");
  // follow -> 管家歡迎，非 FF 歡迎詞
  r = await postWebhook(env, [{ type: "follow", timestamp: 1797660000000,
    replyToken: "rt-f", source: { type: "user", userId: "U123" } }]);
  const followText = JSON.parse(r.calls[0].opts.body).messages[0].text;
  assert.match(followText, /大拇哥管家/);
  assert.doesNotMatch(followText, /自動門|登記/);
  // 照片 -> 管家佇列 butler_media，不附案
  r = await postWebhook(env, [{ type: "message", timestamp: 1797660001000, replyToken: "rt-i",
    source: { type: "user", userId: "U123" }, message: { id: "img1", type: "image" } }]);
  recs = queueRecords(kv);
  const media = recs.find((x) => x.type === "butler_media");
  assert.ok(media); assert.equal(media.mediaType, "image");
  assert.equal([...kv.store.keys()].some((k) => k.startsWith("fixflow:pending-photos")), false);
  // FF postback -> 暫停提示，不進佇列
  const before = queueRecords(kv).length;
  r = await postWebhook(env, [{ type: "postback", timestamp: 1797660002000, replyToken: "rt-pb",
    source: { type: "user", userId: "U123" },
    postback: { data: "action=fixflow_troubleshoot" } }]);
  assert.match(JSON.parse(r.calls[0].opts.body).messages[0].text, /暫停/);
  assert.equal(queueRecords(kv).length, before);
  // 管家關鍵字照常秒回
  r = await postWebhook(env, [textEvent({ id: "p3", text: "功能" })]);
  assert.match(JSON.parse(r.calls[0].opts.body).messages[0].text, /提醒/);
  assert.doesNotMatch(JSON.parse(r.calls[0].opts.body).messages[0].text, /自動門登記/);
});

test("FF暫停：cron不推播不list、pause端點取消/重掛選單、resume後恢復建案", async () => {
  const kv = mockKV(); const env = mockEnv(kv);
  kv.store.set("fixflow:paused", "1");
  kv.store.set("fixflow:owner", "Uowner");
  kv.store.set("fixflow:richMenuId", "richmenu-test123");
  kv.store.set("fixflow:case:FF-P-1", JSON.stringify({
    leadId: "FF-P-1", status: "待處理", createdAt: Date.now() - 3600000,
    completeAt: Date.now() - 3600000, info: { phone: "0912345678" }, missing: [],
  }));
  const calls = [];
  const fetchImpl = async (url, opts) => { calls.push({ url, opts }); return new Response("{}", { status: 200 }); };
  const listBefore = kv.listCalls;
  const s = await handleScheduled(env, fetchImpl, Date.now(), { forceDaily: true });
  assert.equal(s.paused, true);
  assert.deepEqual(s.reminded, []);
  assert.equal(s.dailySent, false);
  assert.equal(calls.length, 0); // 不推播
  assert.equal(kv.listCalls, listBefore); // 不 list KV（省額度）
  // pause 端點：已暫停再 pause -> DELETE 預設選單，旗標在、id 保留
  const auth = { Authorization: `Bearer ${QUEUE_TOKEN}`, "Content-Type": "application/json" };
  let res = await handleRequest(new Request("https://w/fixflow/pause", {
    method: "POST", headers: auth, body: JSON.stringify({ paused: true }) }), env, fetchImpl);
  let body = await res.json();
  assert.equal(body.paused, true);
  assert.equal(body.richMenu.action, "unset-default");
  assert.equal(body.richMenu.ok, true);
  assert.ok(calls.some((c) => c.opts.method === "DELETE" && /user\/all\/richmenu$/.test(c.url)));
  assert.equal(kv.store.get("fixflow:richMenuId"), "richmenu-test123");
  // health/status 帶 paused
  const health = await (await handleRequest(new Request("https://w/health"), env)).json();
  assert.equal(health.fixflowPaused, true);
  assert.equal(health.fixflow, "module-paused-butler-2026-12-30");
  const st = await (await handleRequest(new Request("https://w/fixflow/status",
    { headers: auth }), env)).json();
  assert.equal(st.paused, true);
  const bs = await (await handleRequest(new Request("https://w/butler/status",
    { headers: auth }), env)).json();
  assert.equal(bs.fixflowPaused, true);
  // resume -> 重掛 stored 選單、旗標清、FF 關鍵字恢復建案
  calls.length = 0;
  res = await handleRequest(new Request("https://w/fixflow/pause", {
    method: "POST", headers: auth, body: JSON.stringify({ paused: false }) }), env, fetchImpl);
  body = await res.json();
  assert.equal(body.paused, false);
  assert.equal(body.richMenu.action, "set-default");
  assert.ok(calls.some((c) => c.opts.method === "POST"
    && c.url.endsWith("/user/all/richmenu/richmenu-test123")));
  assert.equal(kv.store.has("fixflow:paused"), false);
  const r = await postWebhook(env, [textEvent({ id: "r1", text: "自動門門卡住，想預約維修" })]);
  const ff = queueRecords(kv).find((x) => x.type === "fixflow");
  assert.ok(ff, "resume 後應恢復建案");
  assert.match(ff.fixflow.leadId, /^FF-/);
});
