# 客户 AI 对话在正式 PostgreSQL 上读不到上下文

## 结论

- 修复前：把同一份代码放到隔离的 PostgreSQL 演练服务（`serve_rehearsal.py`），同一份真实 Chromium 脚本 `tools/repro_customer_ai.cjs` 在确认记忆卡时失败，退出码 **20**；服务端日志的关键一行是 `psycopg.errors.UndefinedFunction: operator does not exist: boolean = integer`，完整堆栈见 `before/service-error.log`。
- 修复后：同一个脚本在同一套 PostgreSQL 演练服务上走完客户详情 → 对话气泡 → 发消息 → 三类确认卡 → 确认记忆/沟通/待办 → 刷新仍在 → 键盘发送 → 五种宽度与 200% 缩放，退出码 **0**（`after/report.json`）。
- SQLite 下的界面流程此前已经通过（见 `../customer-ai/`）；这次只差在正式库上跑同一套流程。

## 根因

`migrations/0142_customer_ai_inbox.sql` 里 `inbox_customer_memories.active` 是 PostgreSQL 的 `boolean`，查询却写成 `AND active=1`、`SET active=0`。SQLite 把 `active` 存成 0/1 整数，所以本地单测全绿；PostgreSQL 不接受 boolean 和 integer 比较，客户上下文读取和记忆写入全部报错。

原来 `list_customer_memories` 里还有一个两边都写 `' AND active=1'` 的三元表达式，本意是区分后端，实际没起作用。

## 修复

`inbox_dialogue.py` 的四处布尔条件改成绑定参数（`active=?`），传 Python `bool`：PostgreSQL 得到 boolean，SQLite 得到 0/1。涉及：

- `list_customer_memories`（`active_only` 过滤）
- `create_customer_memory`（按 `memory_key` 查当前有效记忆）
- `create_customer_memory`（覆盖旧记忆 `SET active=false`）
- `deactivate_customer_memory`（`SET active=false`）

并补了 PostgreSQL 演练：`tests/test_inbox_dialogue_postgres.py` 的 `CustomerAiStatePostgresTest` 与 `CustomerAiContextRoutePostgresTest`，覆盖记忆（读取、覆盖、修改、停用）、摘要、建议创建/确认、审计回放，以及 Sela 取上下文、确认记忆卡的真实路由。

## 证据

- `before/report.json`：PostgreSQL 演练服务上退出码 20；`before/service-error.log` 是服务端的 `boolean = integer` 报错。
- `after/report.json`：同一脚本退出码 0，17 项检查全部通过。
- 截图：`before/01..03`、`before/99-failure.png`；`after/01..05`。

## 复现方式

1. 用 `tools/postgres_rehearsal.py start/init/migrate/fixture` 起隔离库（本次用 55433 端口避开已占用的默认端口）。
2. 用 `CRM_ENV=rehearsal TROSA_REHEARSAL=1 TRADE_OS_DATA_BACKEND=postgres TRADE_OS_DATABASE_URL=…serve_rehearsal.py` 起服务。
3. `node tools/repro_customer_ai.cjs --url http://127.0.0.1:<port> --label after --out docs/repro/customer-ai-pg/after`。

`serve_rehearsal.py` 的账号选择会要求访问码，脚本改为直接调用 `/api/auth/login`（和仓库里其他 `repro_*.cjs` 一样）后刷新；账号选择界面由发布门禁的浏览器验收覆盖。

## 其它 SQL 差异的排查结论

同一轮把客户 AI 相关 SQL 按 `REVIEW.md` 列出的易错点逐项对照，并在 PostgreSQL 演练里跑到：

| 项 | 结论 |
|---|---|
| boolean 比较 | 只有 `inbox_customer_memories.active` 一处；其它客户 AI 表没有 boolean 列，已全部改成绑定参数。 |
| jsonb 参数 | 建议 `payload`、审计 `before_json/after_json` 在 PostgreSQL 用 `?::jsonb`，插入、更新、回读均通过。 |
| `ON CONFLICT` | 建议 `(thread_id, idempotency_key)` 唯一索引、摘要 `(thread_id)` 主键都存在，`DO NOTHING` / `DO UPDATE` 与索引匹配；客户对话打开用无目标 `ON CONFLICT DO NOTHING`，能命中客户主题的部分唯一索引。 |
| `FOR UPDATE` / `FOR SHARE` | 只在 PostgreSQL 分支追加；SQLite 用 `BEGIN IMMEDIATE`。并发确认只消费一次、并发打开只生成一条对话的演练通过。 |
| timestamp / uuid | 按字符串传参，PostgreSQL 隐式转换；演练里的时间字段、uuid 主键和外键读写正常。 |
| 部分唯一索引 | 记忆的 `WHERE active` 与 SQLite 的 `WHERE active = 1` 对齐，覆盖旧记忆不会撞唯一索引。 |
| `RETURNING` | 客户 AI 路径没有使用。 |
