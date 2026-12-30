# LINE 私人管家 Worker

> **現況快照（2026-12-30，FF 模組暫停、管家繼續；原 2026-12-28 晚，以 `GET /health` 回傳為準）**：版號 `module-paused-butler-2026-12-30`（FF 暫停旗標 fixflow:paused：不建案/不追問/不推播/cron 不跑/圖文選單取消預設，案件設定綁定全保留；管家繼續，非文字訊息進佇列）；單元測試 102/102、UI sweep 305 PASS。FixFlow 六格選單（維修／新機安裝／公司介紹／簡易排除／緊急／聯絡）、專業沉穩配色、助理回覆六項已上；AI 摘要 key 已填啟用、Email 未填未啟用；老闆群組未綁、待開「允許加入群組」實測（群組綁定需老闆身分或綁定碼，修復批新增）；示範案件 0 件；目標店家未接觸、定價未拍板。額度統一口徑：個人上限 6 則/案（新案 1＋資料齊全 1＋逾時提醒最多 2＋完工 1＋保養 1；找真人／不滿意／資訊修改各另計 1 則，每日彙總另計、每天最多 1 次）；最省混合群組 3 人上限 8 則/案（新案推群組 3＋齊全 1＋提醒 2＋完工 1＋保養 1，另計同上）；平均數為推估（接單階段、未含完工／保養與另計三項）。
>
> **以下「私人管家」前段為歷史紀錄**（2026-12-19 起的管家佇列設計），FixFlow 現行行為以本文後段 FixFlow 各節與模組手冊為準；歷史段落與後段衝突時以後段為準。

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
分類：自動門維修/新機安裝/保養維護/產品詢價/緊急：
Worker 秒回確認＋追問門的種類/狀況/公司或門市名稱/地點/聯絡電話/方便聯絡時間
（reply 不扣額度，不報價、不承諾到場時間；
夾到人/門掉下來/門失控/冒煙/漏電加安全提醒並標緊急），
案件存 KV `fixflow:open:<userId>`（TTL 24h），補充訊息併同一案，
`fixflow:seen:<eventId>` 去重，案件編號 `FF-YYYYMMDD-NNN`。
佇列紀錄 `type:"fixflow"` 含分類/急迫度/已擷取資訊/缺項，由 hook agent
寫入 Google Sheet「FixFlow_AI_CRM」、Email 通知店家、每案 push 一次確認。
`POST /fixflow/close`（Bearer）關閉未結案件。群組訊息不走接單。

介面（2026-12-28）：客戶秒回改 Flex 案件卡片（編號大字/缺項清單/打給店家/傳照片）
＋情境快速按鈕（門不開/感應不到/新機安裝/保養/緊急，追問中依缺項動態給）；
老闆通知改 Flex 卡片（一鍵撥號全寬一排、導航＋📋 案件表並排一排、已聯絡一排，postback 更新狀態進佇列同步 Sheet；補照片通知同為老闆卡）；案件表連結存 KV `fixflow:sheetUrl` 不寫死 repo，`POST /fixflow/sheet {url}`（Bearer、只收 https）設定，沒設定不顯示按鈕，客戶卡絕不放案件表連結（隱私）；
傳照片任何狀態都秒回確認：有未結或最近案件（已聯絡/已關閉，存
`fixflow:last:<userId>`）直接附案、進佇列同步 Sheet 照片張數，已聯絡/已關閉後
補照片每案推老闆提醒一次；完全沒案件先留著照片並引導描述狀況，開案自動附上；
重送去重仍回確認，群組圖片維持非 @ 丟棄。Flex 被拒退純文字。店家電話未設定不顯示示範值，`POST /fixflow/shop {phone}` 設定。

防漏接（2026-12-28）：案件索引 `fixflow:case:<leadId>` 存完整狀態（TTL 180 天，
待處理→已聯絡→已完成，老闆卡兩顆 postback 按鈕更新並進佇列同步 Sheet）。
Worker cron 每 5 分鐘（wrangler.toml `[triggers]`）純腳本掃索引、不喚醒 AI：
資料齊全 30 分鐘未點「已聯絡」推「⏰ 還沒聯絡」老闆卡（緊急案建案 10 分鐘），
每案最多 2 次（第二次隔 2 小時），已聯絡/已完成/已關閉不提醒；
早上 9 點（Asia/Taipei）推「📋 今天有 N 件未處理」彙總，無未處理不推、每日去重。
推播額度上限（統一口徑）：個人上限 6 則/案（新案 1＋資料齊全 1＋逾時提醒最多 2＋完工 1＋保養 1；找真人／不滿意／資訊修改各另計 1 則，每日彙總另計、每天最多 1 次）；最省混合群組 3 人上限 8 則/案（新案推群組 3＋齊全 1＋提醒 2＋完工 1＋保養 1，另計同上）；確認/評分 reply 不扣額度，平均數為推估（接單階段、未含完工／保養與另計三項）。
手動驗證 `POST /fixflow/remind-check {offsetMinutes, forceDaily, dryRun}`（Bearer），
client 指令 `remind-check [offsetMinutes] [force-daily|dry-run]`；
`POST /fixflow/case {case}`（Bearer）補登舊案件索引。
OA 回應設定維持：聊天關、Webhook 開、自動回應關、歡迎訊息關（手動聊天模式會擋機器人回覆）。

介面偵錯（2026-12-28 使用者要求）：`node test/ui-sweep.mjs` 可重跑偵測——
逐張卡片（客戶/資料齊全/老闆/補照片/逾時提醒/提醒/清單）＋情境按鈕跑長公司名、
長地點、沒電話、緊急等邊界，檢查 altText ≤400、標籤 ≤20 字、URI/postback 合法、
客戶卡無案件表連結。本輪修：長文字截斷加省略號不無聲吃字、altText 上限 400、
分類/說明字級放大、只缺聯絡資訊時情境按鈕改傳照片＋時間（不給新案入口誤導重開案）。

圖文選單（2026-12-28 使用者定版）：六格
維修/新機安裝/公司介紹/簡易排除/緊急/聯絡（2500x1686，專業沉穩配色：深藍灰/墨綠/灰階，緊急沉穩紅格）。
詢價＋估價合併「新機安裝」一格（新裝/安裝/估價分類新機安裝，追問需求/
門市/地點/電話/時間；純產品詢價仍分產品詢價）；維修/新機安裝/緊急送訊息
開案件（分類經測試驗證）。公司介紹直接開官網產品介紹頁
（`POST /fixflow/website {url}` 存 KV `fixflow:websiteUrl` 可換店家產品頁，
只收 https，沒設定改訊息提示不連示範官網；換連結後重跑
setup 腳本更新預設選單，舊選單自動清理）。簡易排除 postback 回附圖回覆：步驟圖（1080x1540，
`../rich-menu/make-troubleshoot.py` 產生、128 色內嵌 base64，Worker 公開供圖
`GET /fixflow/troubleshoot.png`，不用圖床不會過期）＋基礎判斷文字卡
（感應不到/門卡住異音/門不關/遙控沒反應/停電五種狀況＋安全提醒，
「還是不行，登記維修」一鍵開維修案件；打字「簡易排除」也通，不建案不併案；
圖被拒自動退回只送文字卡）。
聯絡格：店家電話未設定時不顯示撥號、不撥示範號碼（改訊息提示），設定後才撥店家號碼。保養/詢價/估價不在選單格，關鍵字仍可建案不消失。圖片由 `../rich-menu/make-rich-menu.py` 產生，
`../rich-menu/setup-fixflow-rich-menu.py` 把圖片傳給 Worker
`POST /fixflow/richmenu`（Bearer），Worker 用既有 LINE token 建選單→上傳→設預設；
`GET /fixflow/richmenu` 查目前預設。選單常駐下方與快速回覆共存；
示範期與管家共用同一 OA，管家使用時選單也在，正式交付店家 OA 即為店家選單。

## 後台獨立化（2026-12-28 使用者拍板先做）

背景整理不再靠 Muse hook：Worker 自己同步案件紀錄、產生摘要、
（有設定才）寄通知信，cron 每 5 分鐘同步佇列並 ack；投遞後也即時同步
紀錄（ack 留給 cron，投遞未完成不 ack、留給 redeliver 補送）。
本機 poller 已改為 FixFlow 紀錄不喚醒 agent（只做 redeliver 監控），
一般管家訊息維持原 hook。Google Sheet 降為選配鏡像，不再是必要路徑。

- **案件紀錄**：D1 binding `DB`（wrangler.toml 不寫 database_id，部署時
  automatic provisioning 自動建立；免費額度 5GB、每日讀 500 萬列/寫 10 萬列）。
  沒 D1 或 D1 失敗自動退 KV `fixflow:case:<leadId>`（完整欄位＋狀態歷程，
  TTL 180 天）。`POST /fixflow/sync`（Bearer）手動同步並回儲存層與設定狀態。
- **案件查詢頁**：`GET /fixflow/cases?key=<token>`，手機版明亮大字、
  狀態篩選（待處理/已聯絡/已完成）、搜尋電話/公司/編號、點電話撥號。
  `POST /fixflow/cases-token`（Bearer）產生/輪替 token；
  `POST /fixflow/cases-url {url}` 把完整連結存 KV，老闆卡「📋 案件表」
  優先連這頁（沒設定才用舊 Sheet 連結）。客戶卡絕不放此連結。
- **摘要**：規則版組句（分類/狀況/公司/地點/電話/缺項/狀態），不靠 key
  也完整。選配 AI：在 Cloudflare 後台 Variables and Secrets 填
  `FIXFLOW_AI_API_KEY`（secret；示範帳號已填、已啟用）後，背景用 OpenAI 相容 API 潤飾摘要＋
  核對分類，失敗退規則版。預設 Gemini 3.5 Flash-Lite
  （`gemini-3.5-flash-lite`，免費額度約 500 次/日、15 次/分；舊 2.5 版
  僅約 20 次/日。Google 不保證額度，以 AI Studio 專案頁為準）
  （`FIXFLOW_AI_MODEL`、`FIXFLOW_AI_BASE_URL` 可改，換 OpenAI 相容服務不用改程式）。
- **通知信**：選配 Resend（示範帳號未填、未啟用），填齊 `RESEND_API_KEY`（secret）＋
  `FIXFLOW_NOTIFY_EMAIL`＋`FIXFLOW_EMAIL_FROM` 才寄新案/齊全/緊急通知，
  每案每階段只寄一次；沒設定不寄也不卡（老闆 LINE 推播是主通知）。

### 每家店交付設定清單（模組手冊雛形）

1. 店家 LINE 官方帳號開 Messaging API；Webhook 指到
   `https://<worker 網址>/webhook`；回應設定：聊天關、Webhook 開、
   自動回應關、歡迎訊息關。
2. Cloudflare Worker secrets：`LINE_CHANNEL_SECRET`、
   `LINE_CHANNEL_ACCESS_TOKEN`、`QUEUE_TOKEN`（後台填，不經聊天）。
3. 店家設定：`POST /fixflow/shop {phone}` 店家電話；
   `POST /fixflow/owner {userId}` 老闆 LINE 綁定（通知推給誰）；
   圖文選單換店家圖與項目（`POST /fixflow/richmenu`）、公司介紹官網連結
   （`POST /fixflow/website {url}`，換後重跑 rich-menu setup）。
4. 案件頁：`POST /fixflow/cases-token` 產生 token →
   `POST /fixflow/cases-url` 存完整連結，老闆卡按鈕自動連案件頁。
5. 選配：`FIXFLOW_AI_API_KEY`（AI 摘要）、Resend 三設定（通知信）、
   Google Sheet 連結（`POST /fixflow/sheet`，鏡像用）。
6. 驗證：`/health` 新版、傳測試新案秒回＋老闆卡、點案件表開查詢頁、
   `POST /fixflow/sync` 回 synced/acked 與設定狀態。

### 清除測試案件記錄

`POST /fixflow/purge-records`（Bearer，body 必須帶
`{"confirm":"DELETE_FIXFLOW_RECORDS"}`）清除 D1 案件、KV 案件索引/
open/last/pending-photos/seen/seq/daily/diag 與佇列 FixFlow 紀錄，
案件序號歸零。保留老闆綁定、店家電話、案件表/官網連結、案件頁
token/連結、圖文選單與一般管家佇列；未知 `fixflow:*` key 保留並回報。
本機 client：`python3 ../line_butler_client.py purge-fixflow-records`。


### 人性化回覆＋專業配色（2026-12-28 使用者定）

客戶卡片只在新案與資料齊全「✅ 訂單成立」出現兩次；補充未齊只回短文字
（確認收到什麼＋還缺什麼，附情境按鈕），不重複整張卡洗版。新案先人性化
文字開場再接案件卡。禮貌短句（謝謝/好/OK）友善短回不回卡。姓名可作聯絡人
（住宅不用公司名），合併訊息抓姓名/電話/完整地址。未結案件傳不同分類需求
先確認另外登記或併入，不直接改舊案分類；舊案已成立則新需求另外開案。
配色：深藍灰表頭、墨綠成立/主按鈕、灰階文字、緊急沉穩紅；簡易排除卡與
步驟圖、圖文選單同步沉穩化，不用紫色/亮橘/亮綠。

### 老闆群組接收（2026-12-28 使用者拍板）

老闆建群組（老闆＋師傅）邀 OA 加入（OA 後台先開「允許加入群組」；示範帳號目前未綁、待開後實測，未綁只推個人），
群組綁定需授權（修復批新增）：已綁定老闆本人在群組 @OA 傳「綁定老闆群組」，或依指示附綁定碼；非老闆身分且無碼不綁。「解綁老闆群組」解除。
預設最省混合：新案/緊急推群組（多人第一時間看到），資料齊全/逾時提醒/
每日彙總/照片提醒只推老闆個人（群組 3 人上限 8 則/案：新案 3＋齊全 1＋提醒最多 2＋完工 1＋保養 1，找真人／不滿意／資訊修改各另計 1 則；LINE 群組 push 以成員數計額度）。
模式可切：群組 @OA 傳「老闆通知模式 個人/群組/兩者/最省」，或
`POST /fixflow/owner-group {mode}`（personal/group/both/mixed）。
群組內點「已聯絡/已完成」照常運作、回覆群組並顯示點選者（查得到顯示名時），
狀態同步案件頁；群組一般聊天不建案，仍須 @OA。

### 完整模組化（2026-12-28 全面檢視）

- 模組設定集中 `FIXFLOW_MODULE`（版號/行業/提醒參數）；每家店可換值存 KV
  （電話/官網/老闆/群組/案件表），換行業改關鍵字/分類/簡易排除/選單圖。
  完整手冊：`~/workspace/your_files/fixflow-share/FixFlow模組手冊.md`
  （組成圖、每家店設定、換行業、多店缺口、額度成本、驗收清單）。
- 老闆自助綁定：`POST /fixflow/owner-bind-code`（Bearer，client
  `fixflow-owner-bind-code`）產生 6 位數碼，10 分鐘一次有效；老闆傳
  「綁定老闆 碼」完成綁定，沒碼不能綁防劫通知。
- 模組狀態總覽：`GET /fixflow/status`（Bearer，client `fixflow-status`）
  回綁定/模式/設定是否齊/案件數/最近投遞，不含秘密值，交付驗收先跑這支。
- AI 摘要診斷：`POST /fixflow/ai-test`（Bearer，client `fixflow-ai-test`）
  合成案件跑一次 AI 潤飾，不存案不推播；回 summarySource 與錯誤類型
  （auth_rejected/model_or_endpoint_not_found/rate_limited/timeout 等，不含 key），
  填 `FIXFLOW_AI_API_KEY` 後驗證啟用先跑這支。
- 加好友歡迎訊息＋選單引導；位置訊息可當地址併案。
- 案件頁安全標頭：no-store、no-referrer、noindex、nosniff。
- 多店先維持一店一 Worker 隔離。

### SHOP_CONFIG 行業設定檔（2026-12-28 抽出）

關鍵字、分類規則、症狀/產品詞、追問欄位、情境按鈕、圖文選單文字、
簡易排除內容、歡迎詞、提醒參數、店家資訊（店名/電話/官網產品頁/
服務區/營業時間）集中在 `worker.js` 的 `DEFAULT_SHOP_CONFIG`（自動門範本）。
換行業只改設定不改邏輯，三種覆蓋方式擇一：

1. 部署後 `POST /fixflow/shop-config`（Bearer，client
   `set-fixflow-shop-config <config.json>`）存 KV，立即生效（60 秒快取）；
   `GET /fixflow/shop-config` 查目前設定與警告。秘密欄位自動剔除。
2. Cloudflare 環境變數 `FIXFLOW_SHOP_CONFIG_JSON`（JSON 字串）。
3. 直接改 `DEFAULT_SHOP_CONFIG` 後重新部署（新行業範本）。

店家電話/官網**未設定不顯示示範值**：打給店家按鈕隱藏、選單聯絡/公司介紹
改訊息提示，`GET /fixflow/status` 的 `configWarnings` 列未設定項，
交付驗收必須清空警告（或明確接受）。既有 KV 電話/官網設定優先於設定檔。
簡易排除步驟圖為自動門版（`troubleshoot.imageIndustry`），換行業需重產圖。
交付包（設定清單/部署/綁定/驗收/店家手冊/FAQ/換行業範本）：
`~/workspace/your_files/fixflow-share/交付包/`。


### 助理回覆六項（2026-12-28 使用者拍板全加，SHOP_CONFIG.features 開關）

1. **找真人**：客人打「找真人/真人客服/跟老闆講/客服人員」等→回覆通知店家真人接手＋推播老闆個人 1 則＋暫停自動追問（補充只短回已通知、資訊默默併案）；老闆點已聯絡/已完成恢復。重複喊不重推。
2. **完工回報**：老闆點已完成（卡片或統整頁）→推播客人完工卡 1 則/件（重複點不重推），附打給店家。
3. **滿意度**：完工卡附很滿意/普通/不滿意評分，記錄到案件統整表/CSV；不滿意立刻通知老闆個人 1 則。
4. **提醒保養**：完工後依 `features.maintenanceReminder.days`（預設 180 天）cron 營業時間推播客人 1 則，一鍵登記保養新案（帶舊案資料只追問時間）或拒絕不再提醒；索引 `fixflow:maintain:<leadId>` 去重。
5. **確認資訊**：訂單成立卡附「資訊正確/要修改」；正確標記已確認（老闆卡/統整表顯示），要修改引導補正、補正後重出成立卡並通知老闆資訊已修改 1 則。
6. **下一個營業日聯絡提示**：`features.contactHours`（預設週一至週六 09:00–18:00、週日休）非營業時間成立回覆講明下一個營業日早上 9:00 後聯絡、緊急打電話；營業時間內「盡快聯絡」。`shop.businessHours` 為顯示文字、`contactHours` 為判斷時段，兩者須對齊。


## FF 模組暫停/恢復（2026-12-30）
- 暫停：`python3 line_butler_client.py fixflow-pause`（或 `fixflow-pause on`）→ POST /fixflow/pause {paused:true}，KV 旗標 fixflow:paused="1"，並 DELETE 預設圖文選單（選單本身與 fixflow:richMenuId 保留）。
- 暫停期間：FF 關鍵字/照片/位置/綁定碼/群組綁定指令/postback 全不觸發接單，一般訊息與非文字訊息（照片/位置/影片/語音/檔案/貼圖）進管家佇列；cron 不推逾時/彙總/保養且不 list KV（省 288 次/日）；redeliver/sync 回 skipped/paused。案件、設定、老闆綁定、token 全保留不刪。
- 恢復：`python3 line_butler_client.py fixflow-resume` → 旗標清除、stored richMenuId 重掛預設選單，FF 立即恢復建案。
- 查詢：GET /health（fixflowPaused）、GET /fixflow/status（paused）、GET /butler/status（管家佇列 pending 年齡）。
