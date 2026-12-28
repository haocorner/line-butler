# LINE 私人管家 Worker

Cloudflare Worker 接線生：接 LINE webhook、只收 1:1 或群組 @ 自己的文字訊息、存 KV 佇列、秒回「收到，我先記下來」（reply 不扣額度）。沒 @ 的群組訊息直接丟棄不儲存。

## 端點

| 端點 | 授權 | 用途 |
|---|---|---|
| `POST /webhook` | LINE 簽章 `X-Line-Signature` | LINE 平台呼叫；驗證失敗回 401 |
| `GET /queue` | Bearer `QUEUE_TOKEN` | 列出佇列訊息（不刪除） |
| `POST /ack` | Bearer `QUEUE_TOKEN` | body `{keys:[...]}` 刪除已處理訊息 |
| `POST /push` | Bearer `QUEUE_TOKEN` | body `{to, text}` 推播（扣額度，群組人數乘算） |
| `GET /health` | 無 | 回 `{ok:true}` |

佇列訊息欄位：`key`、`text`、`userId`、`groupId`、`roomId`、`sourceType`、`replyToken`、`timestamp`、`messageId`；KV TTL 24 小時。

## 部署（不要在 Cloudflare 後台貼上程式碼）

貼上程式碼到後台編輯器先前實測不可行，部署走 **Workers Builds Git 連動**。本目錄內容可直接作為 GitHub repo 根目錄（`worker.js`、`wrangler.toml`、`README.md`、`test/`），不需 build 指令。

1. GitHub 建 repo（建議名稱 `line-butler`；公開或私人皆可，私人需授權 Cloudflare GitHub App 存取），把本目錄內容推到 repo 根目錄。
2. Cloudflare 後台 → Workers & Pages → Create → Import repository，選該 repo；Root directory 留空（repo 根目錄就是 Worker）；部署指令用預設 `npx wrangler deploy`。
3. KV 不用先建：`wrangler.toml` 的 `[[kv_namespaces]]` 只寫 `binding = "QUEUE"`、不寫 id，首次部署時 Wrangler 自動建立 namespace 並綁定（Cloudflare automatic provisioning；GitHub 連動部署時 id 只存在後台、不寫回 repo）。部署後到 Worker → Settings → Bindings 確認 `QUEUE` 已綁 KV。若自動建立失敗：後台 Storage & Databases → KV 手動建 namespace（例如 `line-butler-queue`），把 id 加回 `wrangler.toml` 的 binding 區塊再重新部署（id 不是 secret）。
4. Worker → Settings → Variables and Secrets，新增三個 **Secret**（值直接貼進後台，不要經聊天、不要寫進任何檔案）：
   - `LINE_CHANNEL_SECRET`：manager.line.biz → 設定 → Messaging API 頁的 Channel secret，直接複製貼上
   - `LINE_CHANNEL_ACCESS_TOKEN`：LINE Developers Console → channel → Messaging API 分頁最底 Channel access token (long-lived) → Issue 後複製貼上
   - `QUEUE_TOKEN`：使用者自己想一組長隨機字串（例如 32 字以上英數混合）；Cloudflare secret 與本機 `~/workspace/line-notify/.env` 用同一組，之後由主聊天引導填寫，不要把值寫進 repo 或聊天
5. 填完 secret 後重新部署（或等自動部署），開 `https://<worker 網址>/health` 應回 `{"ok":true}`；workers.dev 網址在 Worker 頁面頂部。

## LINE 後台設定

1. Messaging API 已啟用（官方帳號「大拇哥管家」@350nrqny，2026-12-19）。
2. 部署取得 workers.dev 網址後，回 manager.line.biz → 設定 → Messaging API：Webhook 網址填 `https://<worker 網址>/webhook` 並啟用 webhook（Developers Console 的 Messaging API 分頁也可填，按 Verify 應成功、開啟 Use webhook）。
3. LINE Developers Console → channel → Messaging API 分頁：Allow bot to join group chats 開啟（要進家人群組必須開）。
4. 回應設定維持 Bot 模式：**「聊天」關、Webhook 開、「自動回應訊息」關、「加入好友的歡迎訊息」關**（manager.line.biz 回應設定）。「聊天」打開＝手動聊天模式（標題顯示「此官方帳號由負責人員回覆訊息」），Messaging API 回覆會被擋/卡住，機器人秒回與推播都會失效（2026-12-28 FF-005/006 實測），不要打開。
5. 個人 LINE 已加 @350nrqny 好友，先 1:1 傳一句測試；再把官方帳號拉進家人群組，@ 它交代一句測試。

## 額度注意

- reply 秒回不扣額度；`/push` 推播扣每月 200 則免費額度，**群組以人數乘算**（5 人群組推一則算 5 則）。
- 設計原則：確認盡量用 reply，push 只留給到點提醒與重要通知。

## 測試

```sh
node --test test/worker.test.mjs
```

離線測試涵蓋簽章驗證、mention 過濾、佇列存取、ack 刪除、push 授權、health。

## FixFlow AI 示範版（2026-12-28，自動門業）

1:1 自動門訊息（自動門/感應門/玻璃門/LTN/HOTRON/感應器/機組/詢價/估價/保養/
門不開/感應不到等關鍵字，或以「維修」開頭；鐵捲門/車庫門為次要詞）走接單流程，
分類：自動門維修/新裝估價/保養維護/產品詢價/緊急：
Worker 秒回確認＋追問門的種類/狀況/公司或門市名稱/地點/聯絡電話/方便聯絡時間
（reply 不扣額度，不報價、不承諾到場時間；
夾到人/門掉下來/門失控/冒煙/漏電加安全提醒並標緊急），
案件存 KV `fixflow:open:<userId>`（TTL 24h），補充訊息併同一案，
`fixflow:seen:<eventId>` 去重，案件編號 `FF-YYYYMMDD-NNN`。
佇列紀錄 `type:"fixflow"` 含分類/急迫度/已擷取資訊/缺項，由 hook agent
寫入 Google Sheet「FixFlow_AI_CRM」、Email 通知店家、每案 push 一次確認。
`POST /fixflow/close`（Bearer）關閉未結案件。群組訊息不走接單。

介面（2026-12-28）：客戶秒回改 Flex 案件卡片（編號大字/缺項清單/打給店家/傳照片）
＋情境快速按鈕（門不開/感應不到/新裝估價/保養/緊急，追問中依缺項動態給）；
老闆通知改 Flex 卡片（一鍵撥號全寬一排、導航＋📋 案件表並排一排、已聯絡一排，postback 更新狀態進佇列同步 Sheet；補照片通知同為老闆卡）；案件表連結存 KV `fixflow:sheetUrl` 不寫死 repo，`POST /fixflow/sheet {url}`（Bearer、只收 https）設定，沒設定不顯示按鈕，客戶卡絕不放案件表連結（隱私）；
傳照片任何狀態都秒回確認：有未結或最近案件（已聯絡/已關閉，存
`fixflow:last:<userId>`）直接附案、進佇列同步 Sheet 照片張數，已聯絡/已關閉後
補照片每案推老闆提醒一次；完全沒案件先留著照片並引導描述狀況，開案自動附上；
重送去重仍回確認，群組圖片維持非 @ 丟棄。Flex 被拒退純文字。示範店家電話預設
04-2291-1234（僅示範），`POST /fixflow/shop {phone}` 可覆蓋。

防漏接（2026-12-28）：案件索引 `fixflow:case:<leadId>` 存完整狀態（TTL 30 天，
待處理→已聯絡→已完成，老闆卡兩顆 postback 按鈕更新並進佇列同步 Sheet）。
Worker cron 每 5 分鐘（wrangler.toml `[triggers]`）純腳本掃索引、不喚醒 AI：
資料齊全 30 分鐘未點「已聯絡」推「⏰ 還沒聯絡」老闆卡（緊急案建案 10 分鐘），
每案最多 2 次（第二次隔 2 小時），已聯絡/已完成/已關閉不提醒；
早上 9 點（Asia/Taipei）推「📋 今天有 N 件未處理」彙總，無未處理不推、每日去重。
推播額度上限：每案新案 1＋齊全 1＋提醒 2＝4 則，每日彙總最多 1 則/日。
手動驗證 `POST /fixflow/remind-check {offsetMinutes, forceDaily, dryRun}`（Bearer），
client 指令 `remind-check [offsetMinutes] [force-daily|dry-run]`；
`POST /fixflow/case {case}`（Bearer）補登舊案件索引。
OA 回應設定維持：聊天關、Webhook 開、自動回應關、歡迎訊息關（手動聊天模式會擋機器人回覆）。

介面偵錯（2026-12-28 使用者要求）：`node test/ui-sweep.mjs` 可重跑偵測——
逐張卡片（客戶/資料齊全/老闆/補照片/逾時提醒/提醒/清單）＋情境按鈕跑長公司名、
長地點、沒電話、緊急等邊界，檢查 altText ≤400、標籤 ≤20 字、URI/postback 合法、
客戶卡無案件表連結。本輪修：長文字截斷加省略號不無聲吃字、altText 上限 400、
分類/說明字級放大、只缺聯絡資訊時情境按鈕改傳照片＋時間（不給新案入口誤導重開案）。

圖文選單（2026-12-28 使用者核准）：六格維修/估價/保養/詢價/緊急/聯絡
（2500x1686，明亮分色、緊急紅格），前五格送訊息開案件（分類經測試驗證），
聯絡撥號示範店家。圖片由 `../rich-menu/make-rich-menu.py` 產生，
`../rich-menu/setup-fixflow-rich-menu.py` 把圖片傳給 Worker
`POST /fixflow/richmenu`（Bearer），Worker 用既有 LINE token 建選單→上傳→設預設；
`GET /fixflow/richmenu` 查目前預設。選單常駐下方與快速回覆共存；
示範期與管家共用同一 OA，管家使用時選單也在，正式交付店家 OA 即為店家選單。
