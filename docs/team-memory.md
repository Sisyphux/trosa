# 团队记忆：客户特点与个人写作习惯

实现 `~/Workspace/资料/Trosa与sela无感记忆架构.md` 的第二步：在既有公司口径
（`company_memories` / 迁移 0151）之上，增加客户共享的「客户特点」和成员私有的
「写作习惯」。本文件记录本地验证过的行为、迁移步骤和回滚方式；**正式上线未执行**。

## 存什么、谁能看

| 表（迁移 `0154_team_memory.sql`） | 归属 | 读取边界 |
|---|---|---|
| `trosa.customer_traits` | 客户账户（`account_id`）共享 | 只有自己客户列表里能看到该账户的成员可读；客户转给同事后，同一 `account_id` 的特点由新负责人继承 |
| `trosa.member_habits` | 单个成员（`legacy_user_id`）私有 | 只从服务端会话取当前成员；没有成员参数；无人值守运行（`unattended`）永不使用个人习惯 |
| `trosa.memory_suppressions` | 删除后按来源抑制 | 阻止同一来源消息/重放/摘要把已删除的记忆带回来 |
| `trosa.memory_run_usage` | 每次生成的使用记录 | 记录实际送入（injected）、模型声明（declared）、程序验证（validation）；与公司记忆旧的 `memory_usage` 分开 |

SQLite 开发库按成员分文件（`hamid.db` / `amy.db` / `kelley.db`），跨成员共享只能在
PostgreSQL 上验证，见 `tests/test_team_memory_postgres.py`。PostgreSQL 下
`customer_traits` 用真实 `account_id`，`/api/customers/<id>/transfer` 移动
`account_legacy_refs` 时不改 `account_id`，所以特点随客户走，习惯仍留在原成员名下。

## 写入与修正

- 客户对话里直接说话（「记住，客户主要做透明板，以后不要用 Following 开头」）：
  `team_memory_dialogue.py` 拆出客户特点、本人写作习惯和仅本轮的临时要求；临时要求
  不落长期习惯。人纠正（「你记错了…」/「以后别这样写」）立刻替换当前版本，旧版本
  进历史，撤销可恢复。
- 界面：对话出现轻提示「已记住 · 查看 · 撤销」；客户资料 → 编辑 → 客户特点 显示
  内容、来源、日期和原话，可「纠正」或「删除」；设置 → 写作习惯 显示「只有你自己
  能看到」并可删除/撤销；Inbox 回复的「依据」展开显示这次用了什么、从哪来、是否
  真正用到和程序检查结果。
- 删除立即生效：下一条 `memory-block` / `memory-usage` 读不到该条；同一来源重放被
  `memory_suppressions` 拦截；`POST /api/undo/<token>` 恢复。
- API（均需登录）：`GET/POST /api/team-memory/traits`、
  `GET/PATCH /api/team-memory/traits/<id>`、`POST /api/team-memory/traits/<id>/delete`、
  `GET/POST /api/team-memory/habits`、`POST /api/team-memory/habits/<id>/delete`、
  `GET /api/team-memory/usage?run_id=`、`GET /api/team-memory/overview?customer_id=`。
- Sela 服务凭据（`/api/integrations/sela/memory-block`、`memory-usage`、
  `customer-threads/<thread_id>/memory-block|memory-usage|memory-feedback`）：
  服务身份由服务端映射到成员（客户对话路由映射到 thread 当前负责人），请求不能指定
  成员；非 Hamid 的浏览器会话不能调用 Sela 内部路由。

## Sela 侧（另一仓库）

Sela 仓库的 `tools/writer_memory.py` 负责读取和校验：
`reader` → `prompt_section` / `company_section` / `rules_from_memory` / `check_body` /
`record_usage`；`tools/trosa_client.py` 增加对应客户线程与通用 memory-block/usage 方法
（红区文件）。`tools/lean_writer.py`（开发信/自动跟进）和 `tools/lean_inbox.py` /
`tools/inbox_agent_runner.py`（客户对话回复、改稿观察、公司口径）接入同一套规则：
Trosa 有生效公司口径时替换手册文件里的旧价格，接口失败或冲突时标记不可用并阻止
相关报价/承诺，不恢复旧价格文件。开发信是无人值守任务，只读客户特点，不读任何个人
习惯；回复代表本人时才带上本人的习惯。

## 本地验证结果（2026-12-28）

以下都是本地隔离数据结果，**不是正式上线**。

Trosa：

```bash
.venv/bin/python -m unittest tests.test_team_memory            # 25 tests OK
.venv/bin/python -m unittest tests.test_inbox_dialogue_routes  # 46 tests OK
.venv/bin/python tools/check_migrations.py                     # MIGRATION_CHECK_OK count=72 latest=0154_team_memory.sql
npm run typecheck                                              # OK（app*.js 全部通过）
node tests/support/settings_nav_check.cjs                       # OK（设置分区 11 个）
```

隔离 PostgreSQL（`tools/postgres_rehearsal.py start/init/migrate` 之后）：

```bash
.venv/bin/python tools/postgres_rehearsal.py test              # 109 tests OK (既有公司口径/Inbox/跟进等)
TRADE_OS_DATA_BACKEND=postgres TRADE_OS_DATABASE_URL=postgresql://luoxin@127.0.0.1:58019/trosa_rehearsal \
TROSA_REHEARSAL=1 TROSA_REHEARSAL_DATABASE_URL=$TRADE_OS_DATABASE_URL \
TROSA_REHEARSAL_PORT=58019 TROSA_REHEARSAL_DB=trosa_rehearsal \
  .venv/bin/python -m unittest tests.test_team_memory_postgres -v  # 1 test OK
```

`tests/test_team_memory_postgres.py` 验证：Hamid 记录客户特点与回复习惯 → 客户转给
Amy → Amy 在客户资料和该客户对话的 generation block 里读到同一条特点、读不到
Hamid 的习惯；Hamid 不能再读旧客户；Amy 纠正后下一次读取用新内容；删除后立即为
空；撤销后恢复。

真实浏览器（Chromium + 隔离 SQLite 开发服务，证据在
`docs/repro/team-memory/after/`）：

```bash
# 1) 造隔离数据和 WorkBuddy 绑定
.venv/bin/python tools/repro_seed_team_memory.py --app-root . --db-dir /tmp/tm-accept/db --gateway-port 19991
# 2) 起只读隔离开发服务
.venv/bin/python tools/repro_dev_server.py --app-root . --port 18197 --db-dir /tmp/tm-accept/db
# 3) 跑浏览器验收（自带假 WorkBuddy 网关，15 项检查）
node tools/repro_team_memory.cjs --url http://127.0.0.1:18197 --db-dir /tmp/tm-accept/db --label after --out docs/repro/team-memory/after
```

结果：15/15 PASS（`report.json` + 10 张截图）。覆盖：说一句「记住…」出现轻提示 →
查看来源/原话 → Sela 服务接口写入回复与使用记录 →「依据」显示内容、来源和程序检查 →
纠正并保留历史 → 删除立即消失 → 撤销删除恢复 → 设置页写作习惯隐私提示/删除/撤销 →
Amy 设置页看不到 Hamid 习惯、接口也不能越权读 → 非管理员不能签发服务令牌。
浏览器验收发现并修掉一个真实界面缺陷：客户弹窗打开时 `syncModalInert()` 把
`#toastContainer` 也设成 `inert`，导致删除后的撤销提示看得见点不到；给
`#toastContainer` 加 `data-modal-exempt` 后修复（`tests/support/modal_a11y_check.cjs`
的断言同步改为「仍可交互、非 inert」）。

### 变基到最新 main 后的前端调整（2026-12-28）

最新 main 把 `app/static/app.js` 拆成了 13 个按分区加载的经典脚本。团队记忆的界面
逻辑因此单独放进新脚本 `app/static/app-team-memory.js`（`index.html` 加载顺序加在
`app-dialogue.js` 之后），`app-customer-edit.js` 打开客户时调用 `loadCustomerTraits`，
`app-settings.js` 加载设置时调用 `loadMemberHabits`，`app-dialogue.js` 渲染「已记住」
提示与「依据」并在发送回复后补提示/刷新列表。同步更新 `tests/app_js_source.py`、
`tests/support/app_scripts.cjs` 和 `settings_nav_check`（设置分区 10→11）。
`tools/unified_postgres_import.py` 也补上了 4 张记忆表的导入（SQLite 的
`legacy:<客户id>` 归一到正式 account UUID，删除来源标记同步改写），并重新生成
`index.html` 的手绘图标，保证完整门禁覆盖新表与生成物。`test --task team-memory`
的完整门禁会重新跑 Trosa 全量、PostgreSQL 演练、Chromium 验收与浏览器扩展测试。

### 红区评审后的修复（2026-12-28）

一次独立上下文的红区评审提出 10 条，逐条核对后修复了真实缺陷并补了回归测试（Trosa
24→25 个、Sela 64→65 个）：

- 客户对话里记下的回复习惯，Inbox 上下文和回复生成现在都能读到（原来只按
  `task='reply'` 取，`task='inbox'` 看不到）；
- Sela 反馈 `action='rejected'` 原来会走成「创建/激活」分支，改成与 delete 一样只
  退役、不新建；
- 客户特点的「原话」只给写下这条的人自己看，其他同事只看到来源消息 id；
- 迁移 0154 的 `customer_traits.status` CHECK 补上 `candidate`（与 Python/SQLite
  一致，否则 PG 上空库写候选会直接失败）；
- 撤销删除时如果同主题已有更新的生效版本，返回 409「已有更新的内容，不能恢复旧版本」，
  不再覆盖同事后来的修正；习惯撤销同样检查（原来 PG 上会撞唯一索引 500）；
- 对话里说「忘掉…」现在会真的删除点名的那条记忆（只删原话完全命中的生效条目），
  并给出可撤销的「已忘掉」提示；
- 手工新建的特点删除后只抑制同一来源，隔一条新消息重新明确告知可以重新记住；
- 删除后同一来源的重放仍被抑制，删掉 A 事实不影响同一句话里的 B 事实（原测试保持通过）；
- Sela `writer_memory.record_usage` 在没有客户特点时也回报公司口径和个人习惯；
- 客户线程的 `memory-feedback` 删除习惯时校验习惯绑定的客户是否属于本线程。

Sela 真实调用验收（对同一隔离 Trosa 服务）：

```bash
python3 tools/accept_team_memory.py --url http://127.0.0.1:18197 \
  --out docs/team-memory/sela-acceptance.json     # 31/31 PASS
```

覆盖真实 Sela 模块走 HTTP：`writer_memory.reader` 拿到客户特点且无人值守不带个人
习惯；公司口径状态 `ok` 且市场线开启时提示词不含旧价格文件；`rules_from_memory` /
`check_body` 从个人习惯提取「不要以 Following 开头」并拦截坏正文、放行干净正文；
writer/reply 的 usage 写回 Trosa 后能在 `/api/team-memory/usage` 读到内容与来源；
纠正后下一次读取立即用新内容；删除立即不再返回；撤销后恢复。

Sela 单元测试（既有结果，改动后重跑）：

```bash
python3 -m unittest tests.test_writer_memory tests.test_lean_writer tests.test_market_lines tests.test_business_knowledge  # 114 OK
python3 -m unittest tests.test_inbox_agent_runner tests.test_lean_inbox tests.test_lean_rules                              # 150 OK
```

## 迁移步骤（正式环境尚未执行）

1. Trosa 先发布：`migrations/0154_team_memory.sql` 是前向迁移，会被
   `tools/unified_postgres_migration.py` 自动发现；它只新建 4 张表和索引，不改现有表
   数据。按正常发布流程备份并应用迁移（`audit.schema_migrations` 会记录 SHA-256）。
   SQLite 本地开发由 `db.init_all_dbs()` 自动建表。
2. **先 Trosa 后 Sela**：旧 Sela 不调用新接口，可继续工作；新 Sela 遇到旧的 Trosa
   会把读取失败标记为 `unavailable` 并阻止价格/承诺类动作，因此不要让新 Sela 跑在
   未迁移的 Trosa 前面。
3. 上线后在真实环境做一次小检查：设置 → 写作习惯可打开；任一有客户的成员在客户
   资料看到「客户特点」；管理员在设置 → 业务记忆确认公司口径状态（迁移草案仍需
   管理员确认才生效，不自动上线）。
4. 正式上线涉及 Trosa 红区迁移文件 `migrations/0154_team_memory.sql` 和 Sela 红区
   `tools/trosa_client.py`，按约定需独立审查和用户明确同意后才可执行。

## 回滚

- **代码回滚**：分别 revert Trosa 与 Sela 对应提交即可；旧代码不读这 4 张新表，不影响
  现有客户、沟通、待办、Inbox 和公司记忆。Sela 回滚到旧版本后，开发信/回复按原逻辑
  走手册文件与旧价格，不调用新接口。
- **数据库**：迁移只新增表，默认保留即可，无需紧急删表；如确需彻底移除，先停用
  新入口并备份，再由管理员按 `memory_run_usage` → `memory_suppressions` →
  `member_habits` → `customer_traits` 顺序手动删表（迁移账本中的 0154 记录按现有
  流程处理）。不要删除或回退既有 `company_memories`、`memory_usage`。
- **内容回滚**：纠正/删除都走撤销记录；「已记住」提示和客户特点、写作习惯的删除都能
  在提示期内或记录中撤销；管理员导入的公司记忆草案可整批撤销。
- **备份**：正式库已有部署前逻辑备份；如需从备份恢复，按现有备份恢复流程执行，
  不影响原始业务凭证。
