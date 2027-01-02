# 桌面端与后端接口契约

本文记录 Trosa 桌面端（`agent/desktop-ui` 分支的 Electron 外壳）实际依赖的后端行为、本次为正式交付补齐的契约，以及上线前仍需桌面端或运维配合的事项。桌面端加载的就是服务端 SPA，业务逻辑只在服务端维护，没有第二套接口。

## 认证与会话

- `POST /api/auth/login` / `POST /api/auth/logout` / `GET /api/auth/me` 与网页端共用同一套 Flask 签名会话 cookie（`HttpOnly`、`SameSite=Lax`、生产 `Secure`，`SESSION_REFRESH_EACH_REQUEST` 滑动续期，默认 720 小时）。
- `GET /api/auth/me` 永远返回 200：未登录、会话失效或账号已停用时 `logged_in: false`，桌面端据此回到登录界面；其它业务接口此时返回 401 `{error: '未登录', login_required: true}`。
- 登录成功与退出登录都会清空整个会话 cookie。退出后不能残留 OAuth state 等上一账号的会话字段。
- 多设备可以同时持有各自的服务端签名 cookie；同一浏览器切换账号时请先调用 `POST /api/auth/logout` 再登录，避免沿用上一账号的 `gmail_oauth_state`。
- 服务端没有按设备维度的会话表；改 PIN 版本或轮换 `CRM_SESSION_SECRET` 会让所有设备的登录态失效，这是现有设计，桌面端按 401 处理重新登录即可。

## 记录沟通：幂等与重试

`POST /api/customers/<id>/follow_history`

- 新增支持 `Idempotency-Key` 请求头（也支持 `X-Idempotency-Key`，或请求体 `idempotency_key` / `client_request_id`）。格式须为 1–128 位 `[A-Za-z0-9._:-]`；请求头和请求体的键不一致返回 400。
- 有幂等键时按 `(customer_id, source, 'idem:<key>')` 去重。重复提交返回 200，响应带 `duplicate: true`，`id` 是原沟通记录 id，`task_id` 为 `null`、`undo_token` 为空字符串；不会新增沟通记录、不会再次自动完成下一条逾期待办、不会重复创建/合并待办、不会新增 undo 记录或操作日志。
- 没有幂等键但 `source == 'desktop_quick_capture'` 时，服务端对 10 分钟内 `customer_id / activity_content / activity_result / next_plan / direction / follow_date` 完全一致的记录做兜底去重，返回同样的 `duplicate: true` 重放响应。桌面端仍应在每次「保存记录」提交时生成新的幂等键，并在同一提交的网络重试中复用；新的一次提交使用新键。
- 首次成功响应不含 `duplicate` 字段（客户端按 falsy 判断）；重放响应带 `duplicate: true`。
- 幂等键只标识「同一次请求」：服务端不比对请求内容哈希，同一个键改了内容或 `complete_task_id` 仍返回原回执；新内容或新目标必须使用新键。
- 撤销会删除本次沟通记录（`follow_up_logs`）；撤销后用同一个幂等键再次提交会按新请求重新落库，不是重放。
- 客户端超时（桌面端当前 30 秒）短于原文摘要可能耗时（服务端预算 60 秒）；超时重试现在不会产生重复记录。

## 记录沟通：完成哪条待办（explicit-v1）

`GET /api/customers/<id>/tasks`

- 在原有 `{tasks, next_task}` 之外返回 `task_completion_contract: "explicit-v1"`，供桌面小窗等新客户端判断后端是否支持显式完成目标；旧服务没有该字段。

`POST /api/customers/<id>/follow_history`

- 请求体 `complete_task_id` 为三态：
  - 缺省（旧客户端）：保持旧行为，按客户与沟通日期自动完成最近一条到期的 `follow_up` 待办。
  - `null`（或空字符串）：仅记录沟通，不完成任何待办。
  - 正整数：只完成该 id 的待办。服务端在写入事务内校验该待办属于当前成员可见的该客户且仍为未完成的 `follow_up` 待办；不存在、已由他人完成、已改属其他客户或类型不符时返回 409 `{error, code: "task_conflict"}`，不写入沟通，也不改动其他待办。
  - 不可见客户（不存在、非当前成员或已删除）返回 404 `{error: "客户不存在"}`（无 `code`）；`complete_task_id` 非正整数（0、负数、布尔、小数、非数字）返回 400 `{error: "待办无效"}`；`null` 或空字符串按仅记录处理。
- 首次成功响应的 `completed_task` 是实际完成的待办对象或 `null`。带 `complete_task_id` 的幂等重放（`duplicate: true`）也会返回原 `completed_task` 和原可用的 `undo_token`，且不会重复记沟通或重复建/合并待办。
- 显式小窗请求（带 `complete_task_id`，包括仅记录）带日期下一步时，服务端先查已有成功回执并重放；查无回执且该客户在 `next_follow_up` 当日已有另一条未完成的 `follow_up` 待办（正在完成的目标待办除外）时，在写入事务内返回 409 `{error: "同日已有跟进「…」，未保存本次记录，请换日期", code: "task_conflict"}`，不写沟通、不合并或覆盖该同日待办、也不完成原待办。PostgreSQL 在检查前取得与 `merge_open_task` 相同的客户/日期事务级 advisory lock，避免并发写入绕过检查；旧调用（不传 `complete_task_id`）仍按原行为合并进同日待办。
- `POST /api/undo/<token>` 可撤销本次记录：恢复被完成待办、删除本次沟通及本次新建的下一步待办；仅记录模式只删除沟通。
- 重放与结果未知（桌面小窗）：
  - 网络异常、超时、5xx、408/429、2xx 但响应无法解析，或回执不符且未能撤销，都视为「结果未知」：主进程在 `saveFollow` 返回 `uncertain: true`，小窗保留草稿与待办身份，提示尚未确认而不是断言失败。
  - 内容与待办身份不变的原样重试（包括恢复草稿后）携带原幂等键先到服务端核实原请求结果；服务端重放返回原回执（`duplicate: true`、原 `completed_task`、原 `undo_token`），不会因原待办已从列表移除或下一步待办已存在而被本地预检拦截。
  - 明确的 4xx（除 408/429）、`task_conflict` 409、已回滚的回执不符说明本次未提交，本地才按原待办已变更或同日冲突报错；服务端对已提交的幂等键返回重放成功，因此 409 可区分「无原请求而他人已完成」。
  - 内容改变属于新请求、使用新幂等键；仅当显式目标待办仍打开（证明上次显式提交未落库）时才直接保存，否则保留原幂等键并提示上次结果尚未确认。
  - 结果未知的原样重试仍带原幂等键提交：已有成功回执由服务端重放返回；若首次实际未落库且同日已有其他未完成任务，服务端按上条规则拒绝并保留草稿，页面不会因跳过本地同日预检而误合并或关闭。
  - SQLite 与 PostgreSQL 都按幂等键重放；PostgreSQL 用事务级 advisory lock 串行化同键并发重试，并由 `tests.test_desktop_capture_postgres` 在隔离演练库验证。
- 旧服务兼容：新客户端遇到没有 `task_completion_contract` 的旧后端时，指定待办直接拒绝保存；仅记录只在旧后端不会自动完成任何到期待办时放行。桌面主进程仍核对响应回执，发现完成对象与所选待办不一致时会立即调用撤销并报错。
- 桌面外壳同样协商：主进程 `capture:contract` / preload `trosaCapture.contract()` 返回 `explicit-v1`；记录页只有在外壳与服务端都声明该契约时才使用新语义，否则保留草稿并提示安全退出重开「Trosa 测试版」。

## 记录沟通：单证据归属（single-evidence-v1）

`GET /api/customers/<id>/tasks`

- 在 `task_completion_contract: "explicit-v1"` 旁返回 `inbox_assign_contract: "single-evidence-v1"`，供客户端判断后端是否支持单证据归属写保护；旧服务没有该字段。

`POST /api/customers/<id>/follow_history`

- 新增可选字段 `inbox_assign_contract`。仅当值为 `'single-evidence-v1'`、请求为显式仅记录（`complete_task_id` 在请求体中且解析后为 `None`，含空字符串）且携带有效正整数 `inbox_item_id` 时，启用单证据写保护。
- 传入非空但不等于 `'single-evidence-v1'` 的值（或非字符串值）返回 400 `{error: "inbox_assign_contract 无效"}`，不写入；空字符串或纯空白视为未传。
- 启用保护时，服务端在写入事务内、提交之前保证本次实际关闭的 Inbox 证据恰好只有目标 `inbox_item_id` 一条：
  - 先做既有校验（不可见客户 404 无 `code`、非法 `inbox_item_id` 400、条目不存在或已处理 409 无 `code`、归属不符 409 无 `code`）。
  - 若同一 `question_key` 下已有另一条 open 证据（包括同步线程直接写库新增、页面预检之后才出现的证据），或关闭语句影响行数不为 1，或关闭后同组仍存在其他 open 证据，返回 409 `{error: "这封信已有新的相关证据，未写入", code: "inbox_evidence_changed"}`，并回滚整个事务：不新增沟通、不完成/创建待办、所有 Inbox 证据保持原 `open` 状态与原 `customer_id`（包括待归属 capture 的归属动作）。
  - 保护不依赖 `/api/inbox` 缓存，也不只靠关闭前 `SELECT` 计数；关闭语句只按主键关闭目标条目，PostgreSQL 与 SQLite 都在同一写事务内核对关闭前后同组证据。
  - 关闭只作用于提交时所见的那一封证据：在该次写事务最后一次核对之后、提交之前或之后才到达的新同组来信保持 `open`，由 Inbox 继续展示等待人工处理，不会被本次成功响应吞掉或标为已处理。新证据若在最后一次核对之前已提交，则按上一条返回 409 `inbox_evidence_changed` 并回滚。
  - 成功时只关闭目标证据；撤销恢复该条为 `open`（capture 同时恢复为未归属）。
- 未传 `inbox_assign_contract` 的旧客户端、普通卡 `quickConfirmCapture`、网关旧 payload 行为完全不变：带 `inbox_item_id` 时仍按 `question_key` 关闭整组证据。传了契约但不是显式仅记录（例如带正整数 `complete_task_id` 或未传 `complete_task_id`）也不启用该保护。
- 旧服务忽略未知字段且不返回 `inbox_assign_contract`；新客户端应先检查能力字段再使用。

## 撤销人工归属：身份事实与 Gmail 状态

适用于记录沟通时人工归属 capture（`POST /api/customers/<id>/follow_history` 带 `inbox_item_id`、人工 `resolution_source`）以及网关 `assign_inbox_customer`（`assign_customer_inbox_item`）产生的撤销令牌。

- `POST /api/undo/<token>` 在同一事务内处理本次人工归属写入的可复用身份事实（`identity_link_facts`）：
  - 本次新写入的事实（归属前无同标识 active 事实）撤销后置 `revoked_at`，不再参与后续确定性归属。
  - 归属前已存在的同标识事实恢复归属前的原值（客户、`origin`、`method`、`resolution`、`source_inbox_item_id`、`created_by`、`created_at`、`revoked_at`），不误撤；PostgreSQL 中若归属前该事实处于已撤回状态，撤销后恢复其原 `revoked_at`。
  - 归属之后被其他操作再次确认或修改过的事实（当前行与归属后的快照不一致）不撤回、不覆盖，保留后续操作的结果；撤销仍会处理本次动作的其他实体。归属前存在且本次未改动的事实不进入撤销实体。
- 记录沟通路径中的 `gmail_capture` 归属会调用 `attach_gmail_capture_to_activity`：SQLite 更新 `gmail_message_states`，PostgreSQL 更新 `trosa.email_message_receipts`。撤销时按归属前快照恢复该消息状态（客户、联系人、`match_status`、`activity_id`、`inbox_item_id`、`updated_at` 等）；归属前不存在回执而本次新建的 PostgreSQL 回执在撤销时删除；SQLite 归属前无状态行时归属本身未改状态，不产生恢复实体。`assign_customer_inbox_item` 只更新 Inbox 归属与身份事实，不修改 `gmail_message_states` / `email_message_receipts`，因此该路径无 Gmail 状态恢复实体。
- 撤销中途失败会回滚整个事务（沟通、待办、Inbox、身份事实、Gmail 状态与撤销令牌状态全部保持原样），可用同一令牌重试；重复撤销同一令牌返回 404 且无副作用。
- 并发与锁：同一撤销令牌并发提交两次只成功一次（PostgreSQL 对 `audit.undo_snapshots` 目标行 `SELECT … FOR UPDATE`，第二个请求在首个事务提交后读到已使用而返回 404；SQLite 在读取撤销记录前取得 `BEGIN IMMEDIATE` 写锁）。PostgreSQL 撤销在核对前对本次涉及的身份事实与 `trosa.email_message_receipts` 行按固定顺序（回执 → 身份事实 email → domain → thread）加 `FOR UPDATE` 行锁并持有到事务结束，核对与写回均基于锁定后读到的行；与再次确认归属或 Gmail 同步更新同一行并发时由行锁串行化，不产生死锁或 500——先提交的再次确认/同步保留其值，后执行的撤销看到已变化的行时按条件跳过身份事实或返回 409 阻止覆盖回执。
- 本行为不改变确定性匹配规则与表结构，旧调用兼容。

## 截图与附件上传

`POST /api/customers/<id>/files`

- 上传按 `(customer_id, sha256, category, 未删除)` 去重：内容相同的重复上传不再新增文件记录或占用磁盘，直接复用已有记录返回 `duplicate: true`；响应 `created` 按本次上传顺序排列，每项包含 `duplicate` 布尔值。
- 写入数据库失败时会清理本次已经落盘的临时文件，不再留下孤儿文件。
- `created[0].id` 仍可作为截图记录 id 使用。

## Gmail 授权与深链接回跳

- `GET /api/integrations/gmail/authorize`：
  - 未登录且带 `desktop=1`（或浏览器 `Accept` 接受 HTML）时，302 到 SPA `/?gmail=login_required`（桌面流程附带 `desktop=1`），不再把原始 401 JSON 展示给系统浏览器；纯 API 调用仍返回 401 JSON。
  - 已登录时在会话中保存 state；`desktop=1` 会一并记录在 state 中，有效期 10 分钟。
- `GET /api/integrations/gmail/oauth/callback`：
  - state 必须与当前浏览器登录会话一致，校验通过后才消费 state。
  - `desktop=1` 的流程最终 302 到 `trosa://auth-complete?gmail=<status>`，状态为 `connected` / `denied` / `failed` / `invalid_state`；普通网页流程仍 302 回 SPA `/?gmail=<status>`。
  - 浏览器在回调时已退出登录时，保留 state，302 回 SPA `/?gmail=login_required`。
  - SPA 的 `showGmailOAuthNotice` 已补充 `login_required` 文案。
- 关键边界：桌面端 Electron 的 cookie 与系统浏览器不共享。授权必须在系统浏览器里已经登录**同一个 Trosa 账号**；如果系统浏览器未登录，会看到 `login_required` 提示，登录后再点一次连接即可。授权绑定当前浏览器会话的保护不能去掉，否则会引入 OAuth 登录 CSRF。
- 桌面端建议把系统浏览器打开的授权地址改为 `/api/integrations/gmail/authorize?desktop=1`（现有 `external.js` 的 `handleCompletion` 已支持 `trosa://auth-complete`）。未改之前授权仍可完成，桌面端通过 5 秒轮询 `/api/integrations/gmail/status` 感知结果。

## 轮询与负载

- `GET /api/inbox/counts` 现在直接从 open 条目按问题分组计算计数，沿用与 `/api/inbox` 相同的 `question_key` 主条目、`question_kind` 和 `SEND_APPROVAL` 退休规则，但不再构造完整问题、客户资料和归属建议。桌面端 45 秒轮询的开销明显降低；`/api/inbox` 未命中缓存时仍走完整构建。
- `GET /api/reminders/today`、`GET /api/integrations/gmail/status` 维持轻量只读；45 秒一次的频率对服务端负载可接受。
- `GET /api/changes` 仍可用作文本 token 的变更探测（返回 `{token}`），没有实现条件 ETag/304；响应带 `Cache-Control: no-store`。桌面端目前未使用它，若后续需要比轮询更细的刷新，可按 token 变化触发 SPA 刷新。
- 后台 Gmail 同步写入不会主动清空 `_INBOX_CACHE`，最迟在 30 秒缓存过期或下一次写请求后反映到计数。

## 版本与兼容

- `/api/version` 保持公开，返回 `APP_VERSION`（`app.py`、`app/static/app*.js`、`index.html`、`swiss-d.css` 内容哈希前 12 位；重启不变，内容变才变）。
- 桌面窗口加载服务端 SPA，页面脚本和后端同版发布，不需要客户端二次发版；主进程直接调用的接口（`/api/auth/*`、`/api/reminders/today`、`/api/inbox/counts`、`/api/integrations/gmail/*`、`/api/customers/<id>/follow_history`、`/api/customers/<id>/files`）只做向后兼容的增补（新增可选请求头/字段、响应增加 `duplicate`）。
- 版本轮换仍以服务端滚动发布为准：桌面主进程不要在启动时缓存 `/api/version` 作为写入前置条件；若未来需要强版本门槛，应先加能力协商字段。

## 可观测性

- 慢请求日志（默认阈值 1000ms，`TRADE_OS_SLOW_REQUEST_LOG_MS`）新增 `client=` 字段：优先取 `X-Trosa-Client` 头（清洗为 `[A-Za-z0-9._-]` 后最多 32 位并转小写），否则按 User-Agent 中的 `TrosaDesktop` / `Electron` 识别为 `desktop`，其余记为 `web`。日志仍只记录 query 参数名，不记录值。
- 桌面端可在主进程请求附加 `X-Trosa-Client: desktop/<version>`，便于区分 Web 与桌面端的慢请求和错误。
- Gmail 授权失败写入服务端 warning 日志（只含用户名与错误类型），回调结果通过 `gmail=` 状态或深链接返回，不记录 code/token。

## 正式上线前仍需注意

1. 系统浏览器必须登录与桌面端相同的 Trosa 账号后才能完成 Gmail 授权；需要桌面端 UI 明确引导。
2. WorkBuddy 登录轮询 `_pending_logins` 为进程内存态，服务重启后需重新发起；单进程 Waitress 下正常，未来多进程部署前需改为共享存储。
3. 服务端无按设备吊销会话的能力；如需远程强制下线，需要新增会话版本或会话表（目前只支持全局改密/轮换 secret）。
4. Gmail 一个成员只有一个授权槽位，重新授权会覆盖旧 refresh token；同一 Gmail 账号目前也未限制只能被一个成员绑定，上线前按运营要求决定是否加唯一性校验。
5. `CRM_SESSION_SECRET` 同时用于会话签名和 Gmail token 加密回退密钥，轮换前需先配置独立的 `GMAIL_TOKEN_ENCRYPTION_KEY`，否则已授权 Gmail 会失效需重新连接。
6. `GET /api/changes` 不探测附件表变更，也没有真实 ETag/304；桌面端如需增量刷新列表，优先扩展探针而不是另起接口。
7. 登录限流 `_PIN_ATTEMPTS` 是进程内内存计数，重启清零；单进程部署够用，多进程前需迁移到共享存储。
8. 桌面端当前未发送 `Idempotency-Key`、Gmail 授权未带 `desktop=1`，属于桌面端可选的配合改动；服务端兜底已保证未改版桌面端重试不重复写入。
