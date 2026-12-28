# Trosa 架构变更日志（唯一）

> 地位：本文件是**架构变化、重要功能变化、删除功能、权限变化**的唯一解释性记录。
> 每条必须包含：日期 / 修改内容 / 为什么修改 / 影响范围 / 是否需要迁移 / 当前状态。
>
> 与根目录 `CHANGELOG.md` 的分工：
> - 根 `CHANGELOG.md` = **产品变更日志**（用户可感知变化 + 验证结果），保持继续使用。
> - 本文件 = **架构变更日志**（为什么这样分层、边界、冻结、权限、迁移）。
> - 两者不重复记录同一细节，互相引用；**禁止新增第三套 changelog**，禁止删除历史记录。
>
> 历史说明：2026-09-12 之前的架构决策散落在根 `CHANGELOG.md`（2152行）、
> `report-source.md`（归档）与切库清单中，本文件自审计基线日起收敛，
> 此前事项只收录仍有效的架构结论，不复刻全部产品流水。

## 日期：2026-12-28（本地待部署）

修改内容：新增团队记忆第二步，迁移 `0154_team_memory.sql` 新增 `trosa.customer_traits`（按账户 `account_id` 共享的客户特点，含主题、状态、来源、证据、有效期与替代关系；同账户同主题仅一条 `active`）、`trosa.member_habits`（按成员私有、可限定任务/客户的写作习惯，支持明确与观察两种强度）、`trosa.memory_suppressions`（删除后按来源抑制重放）和 `trosa.memory_run_usage`（按 `run_id` 记录注入/声明/校验；保留原 `memory_usage` 外键与历史）。新增 `team_memory.py` 与 `team_memory_dialogue.py`：客户对话自然语言提取特点/习惯/本轮要求、纠正、删除、撤销、重复改稿观察弱偏好；新增 `/api/team-memory/*` 与 Sela 客户线程 `memory-block`/`memory-usage`/`memory-feedback` 路由，服务身份由服务端映射，无人值守运行不带个人习惯；界面新增对话「已记住」轻提示、客户资料「客户特点」（来源/原话/纠正/删除）、设置「写作习惯」、回复「依据」面板；开发者文档 `docs/team-memory.md` 记录验收证据、迁移与回滚说明，浏览器验收脚本与证据在 `tools/repro_*team_memory*` 与 `docs/repro/team-memory/after/`。

为什么修改：落实 `~/Workspace/资料/Trosa与sela无感记忆架构.md`，让客户说过的事下次生成自动用、个人纠正一次后长期遵守、新同事接手客户继承业务知识但不继承个人偏好，并能查来源、改错、立即删除与撤销，守住个人隐私和业务确认边界。

影响范围：新增表与索引、`app.py` 新路由、`db.py` SQLite 建表、`inbox_dialogue.py` 透传 hints、前端记忆界面；不改现有客户/沟通/待办/任务写入路径，不改 Sela 发信边界，不自动生效公司口径草案。Sela 侧由独立分支接入，含红区 `tools/trosa_client.py`。

是否需要迁移：是，新增前向迁移 `0154_team_memory.sql`；生产尚未应用。上线先 Trosa 后 Sela。

当前状态：本地 SQLite 20 项、PostgreSQL 隔离库新增 1 项 + 既有 109 项、真实 Chromium 15/15、Sela 真实调用 31/31 与单元测试 114+150 项通过；独立红区审查与用户发布同意待完成。

## 日期：2026-12-26（本地待部署）

修改内容：设置页「业务记忆」新增管理员「生成迁移草案」入口，调用 `POST /api/memories/import-drafts`。服务端只读解析 Sela 的 `docs/business-knowledge.md` 与 `sela_market_lines.py`（按 `SELA_ROOT`、`/opt/sela`、相邻 `Sela` 目录探测），用 `tools/migrate_company_memories.build_drafts` 生成 24 条草案，逐条经现有 `company_memories.create_memory` 写入为 `draft`（`source=migration`、`migration_batch=migration-2026-12-26`），同 `topic_key+kind` 已存在则跳过；整批写入记一条 `IMPORT_DRAFTS` 操作日志和一条可一次撤销的撤销记录，重复调用幂等。

为什么修改：业务记忆第一步只上线了代码，迁移脚本按设计拒绝写生产，正式库没有 24 条草案；需要管理员在正式环境通过现有授权写入路径生成草案，再在设置页逐条确认生效。

影响范围：`app.py` 新增管理员写入接口、`tools/migrate_company_memories.py` 增加 Sela 目录探测、设置页按钮与提示；不改 Sela 仓库，不改表结构，不自动生效草案。

是否需要迁移：否，沿用 `0151_company_memories.sql`。

当前状态：本地 SQLite 与隔离 PostgreSQL 测试、真实本地服务 HTTP 与 Chromium 验证通过；独立红区审查与用户发布同意待完成。

## 日期：2026-12-26（本地待部署）

修改内容：新增公司级业务记忆第一步。迁移 `0151_company_memories.sql` 新增 `trosa.company_memories`（`topic_key`、`kind`、`status`、`effective_from/to`、`supersedes_id`、`structured`、`source_refs`、`confirmed_by/at` 等；`rule`/`price` 同主题只能一条 `active` 的部分唯一索引）、`trosa.memory_sources`、`trosa.memory_usage`。新增只读 `GET /api/integrations/sela/memories`（Sela 服务凭据专用，按 `for`/`task`/`member`/市场/触发条件筛选，只返回当前生效条目：`active`，或已被取代但仍在生效期内的旧版本）；新增 `/api/memories` 读写接口与设置页「业务记忆」界面（管理员新建/编辑/停用/生效/批量生效，复用 `undo_actions`/`operation_logs`，其他成员只读）；新增 `tools/migrate_company_memories.py` 从 Sela 的 `docs/business-knowledge.md` 与 `sela_market_lines.py` 的 `_COMMON` 生成 24 条草案（0.15 USD 颜色加价按用户拍板合并为一条 `price` 记忆；三菱原料为一条公司级 `strategy` 记忆）。

为什么修改：价格口径、硬规则和策略目前散在 Sela 文档、代码和提示词里，存在重复和不同步；需要一层带作用域、来源、生效日期和状态的业务记忆，由人确认、可审计、可撤销，并让 Sela 按条件只读当前生效条目。

影响范围：新增 PostgreSQL 表与契约、Sela 只读集成路由、设置页业务记忆界面、迁移脚本与测试；不改现有客户/沟通/待办/Inbox 数据与写入路径，不改 Sela 仓库，不删除或修改 `business-knowledge.md`。第一步不含个人习惯（`member_memories`）、判例自动记录、模型提议和 `inbox_customer_memories`。

是否需要迁移：是，新增前向迁移 `0151_company_memories.sql`；生产尚未应用。

当前状态：本地 SQLite 与隔离 PostgreSQL 测试通过，真实 Chromium 界面新建/停用/批量生效已验证；独立红区审查与用户发布同意待完成。

## 日期：2026-12-10（本地待部署）

修改内容：Sela 发送屏障/创建竞态路径返回的跨负责人候选列表，改为复用主路径同一个过滤函数 `_sela_cross_owner_conflicts`（新增 `_sela_race_conflict_candidates`），不再把调用者自己的 account 当作冲突对象。Sela 端取候选时跳过本人 account，优先取已解析出负责人的外人项，列表里只有本人 account 时不编造外人。同时更新 `SYSTEM_STATE.md` 已知问题第 2 条。

为什么修改：两个业务员持有同一家公司时，旧竞态路径会把本人 account 排在候选里，Sela 取第一项后，冲突记录写成“本人是外部负责人”，真正持有人未被记录。

影响范围：仅 Sela 冲突记录内容和 Trosa 竞态拒绝的候选列表；是否放行或拦截的判断未改动。

是否需要迁移：否，不涉及数据库结构和生产数据。

当前状态：本地测试通过；独立红区审查已完成（可上线，无阻断问题）；用户已同意发布。

## 日期：2026-11-30（本地待部署）

修改内容：客户详情新增仅 hamid 可见的固定 Inbox AI 对话入口。聊天仍使用 `inbox_threads/inbox_messages`，新增客户长期记忆、滚动摘要、待确认建议和审计表；`customer:<legacy_customer_id>` 由数据库永久唯一约束。Sela 客户 thread 使用绑定 thread/customer 的受限运行令牌，Trosa 对关闭、事实写入、不可逆动作和直接 CRM 写再次拒绝。新增实时客户上下文、公开搜索、建议确认、记忆管理和附件作用域接口。

为什么修改：客户跟进需要带着完整、最新的事实继续对话，但不能让 AI 自行发信、改档案或创建待办，也不能产生第二份客户事实源。固定 thread 与确认式写入让对话可长期复用，同时保留人的最终判断。

影响范围：客户详情与 Inbox 对话 UI、Sela Inbox 运行器和本地能力守卫、Trosa Sela 服务白名单与客户 thread 写入口、PostgreSQL schema 契约、附件读取。普通 Inbox 对话和 prospect 开发路径保持原行为。

是否需要迁移：是，新增前向迁移 `0142_customer_ai_inbox.sql`；生产尚未应用。

当前状态：Trosa 单元/路由/契约测试、隔离 PostgreSQL 96 项、真实 Chromium before 20/after 0 已通过；Sela 全量 1749 项通过（1 跳过）。独立红区审查与用户发布同意待完成。

## 日期：2026-11-14（本地待部署）

修改内容：新增只对 Sela 服务身份开放的组织级公司归属只读查询；查询写入脱敏的审计记录并限制频率、不缓存。新增迁移 0136、0137：Sela prospect 新建和更新前返回全组织身份/负责人核验，账户写入触发器兜住并发跨负责人创建，并增加发送屏障；新增维护者只读 `company-ownership` 查询与审计说明。

为什么修改：单负责人视角无法确认其他负责人是否已持有同一家公司；仅在创建前检查仍会留下并发窗口，且已有 Sela prospect 可能在转移负责人后继续被更新。

影响范围：Sela 专用 GET 集成路由、PostgreSQL 审计表、Sela prospect 写入和账户创建竞态边界、维护者只读通道。普通人工 CRM 仍允许同一规范公司由不同负责人分别持有账户；返回不含联系人邮箱、备注、沟通正文或金额。

是否需要迁移：是。迁移文件已加入本地工作树，尚未应用；生产数据、服务、定时器和安全暂停均未触碰。

当前状态：迁移重编号后的隔离 PostgreSQL 演练 87 项通过，包含真实数据库写入和并发相关测试；上线验收待执行。

补充覆盖范围：负责人清单包含组织内全部身份（包括停用身份），并独立核对身份总数及全组织账户的负责人和公司引用；无法证明完整时拒绝查询。响应新增 `coverage`：`basis=all_org_identities_and_accounts_v1`、`organization_identity_count` 和 `unresolved_account_count=0`。本次 Sela 整改已校验该完整性证明。

## 日期：2026-09-28（清理旧 Agent/Gateway 认知残留）

修改内容：删除 `AGENT_API_CAPABILITY_AUDIT.md`；把 `README.md`、`PRODUCT_DIRECTION.md`、`POSTGRESQL_PRODUCTION_CUTOVER.md`、`Trade OS 系统设计说明.md`、`docs/SYSTEM_STATE.md`、`TROSA_MAINTENANCE.md` 中“Sela 经 Trosa Gateway 写回”“上层 Agent 经 `/api/gateway/*`”等过时表述，改为当前正式面：Sela 受限集成 `/api/integrations/sela/*` + 普通业务只读 API（`/api/customers`、`/api/customers/<id>/timeline|tasks|follow_history|contacts`、`/api/inbox`、`/api/reminders/today`、`/api/reminders/upcoming`、`/api/follow-history`，其中 `flow=customer` 表示客户侧真实沟通）。

为什么修改：旧 Gateway 能力审计文档与 pi-mcp 残留会让新 Agent 误判正式读取路径，重复研究已退役入口。

影响范围：文档与认知；`/api/gateway/*` 代码保留可用，不删除。无数据库变化。

是否需要迁移：否。

当前状态：已生效。

## 日期：2026-09-12（PostgreSQL 正式运行契约收敛）

修改内容：为 `db.py`、`serve.py`、`app.py` 和部署入口建立并强制
`trosa-postgresql-v1`；正式运行要求 PostgreSQL DSN，正式 ping 暴露 backend/contract
健康字段；Sela Gateway 只接受正式 PostgreSQL 健康响应；更新 Mac/Windows 入口、发布健康门、
PostgreSQL 演练和当前架构文档。

为什么修改：历史入口和切库文档允许新开发者误把 SQLite 当作正式业务内核，存在启动第二个
writer、把 Sela 当本地业务账本或在旧服务上继续开发的风险。需要让唯一正式业务路径由代码
在初始化前拒绝错误配置，并让 Sela 只承担 Agent 执行与可靠性职责。

影响范围：正式启动、健康检查、远端发布检查、隔离开发入口和文档；SQLite 仍保留为显式
隔离开发/历史演练/批准恢复材料，不参与正式运行。未新增业务表、未执行正式数据迁移、未
修改 ECS 数据。

是否需要迁移：不需要新的数据迁移；若发布到 ECS，发布门会按当前迁移 ledger/schema contract
和备份规则执行既有 PostgreSQL 校验。

当前状态：已完成正式发布。Trosa 160 项 Python 回归（1 项按环境跳过）、Sela 15 项回归、
Python/JavaScript 静态检查、浏览器扩展回归和隔离 PostgreSQL 17 演练通过；运行代码 release
为 `auto-20260912085022-9d7d87b`（包含功能收敛 commit `7535b79`），公网四字段健康门通过，生产 `verify_schema` 确认
0001–0029 全部通过，Sela readiness 已恢复。

---

## 日期：2026-09-12

修改内容：建立 `docs/SYSTEM_STATE.md` 作为系统当前状态唯一事实入口；建立本文件作为唯一架构变更日志；冻结文档职责表。

为什么修改：根目录 18 个 md 口径分裂（切库文档仍称 SQLite 为活动生产路径、设计标准仍称 SQLite 为唯一事实源），新人无法判断以谁为准；需要单一事实来源。

影响范围：全部后续架构/功能/权限修改的流程约束；不改业务代码与数据。

是否需要迁移：否（纯文档新增）。

当前状态：已生效。争议以 `docs/SYSTEM_STATE.md` 为准。

---

## 日期：2026-09-03（历史架构结论收录）

修改内容：正式业务写入源切换为 ECS 本机 PostgreSQL；SQLite 退为隔离开发/导入演练/明确批准回滚边界。

为什么修改：单机多用户需要真正的事务、外键/唯一约束与统一组织作用域；SQLite 多库分片无法承载。

影响范围：全部读写路径、备份恢复（PG dump+附件bundle）、发布检查。

是否需要迁移：是（已执行：SQLite 快照 → PG 导入 → dump/restore-check；回滚材料保留）。

当前状态：已完成（`POSTGRESQL_FINAL_CUTOVER_CHECKLIST.md` 为历史证据）。注意 `POSTGRESQL_PRODUCTION_CUTOVER.md` 仍保留切换前口径，已判定归档，不再作为现行文档。

---

## 日期：2026-09（历史架构结论收录，迁移 0019）

修改内容：删除网站监控、客户 AI 研究/推荐的兼容视图；基表保留供审计；正式运行面冻结上述模块。

为什么修改：推理型内容占据核心页面、制造无依据行动；前台工作负担过重。

影响范围：前端入口、Inbox 信号来源、兼容查询；历史数据保留可查。

是否需要迁移：否（前向迁移删除视图，不删基表；应用代码已搜不到运行路径引用）。

当前状态：已生效。不得恢复，除非用户明确要求。

---

## 日期：2026-09（历史架构结论收录，trosa_domain 边界）

修改内容：确立 `trosa_domain.py` 为 Interaction/Task 唯一业务写入通道；Today 与 Customer 共用同一排序；退役 outreach 调度行永不能转为待办（SQL 强制）。

为什么修改：此前同一事实多入口写入、同一事项两页排序不同、历史自动开发节点污染 Today。

影响范围：`app.py`、`gmail_sync.py`、Gateway/Agent 写入、Today/Customer/Inbox/Search 显示。

是否需要迁移：否（规则收敛，不改历史行；历史 outreach 行保留可查）。

当前状态：已生效。新增写入路径必须复用该通道，禁止第二条业务路径。

---

## 日期：2026-09（历史架构结论收录，Agent/Gateway 边界）

修改内容：上层 Agent 只经 `/api/agent/*`（登录会话原子读取+确认式提案）与 `/api/gateway/*`（个人 token+scope+幂等写入）访问；Sela 只经受限集成接口同步已确认外联；三方均不直连数据库。

为什么修改：防止 Agent 绕过身份匹配、幂等与人工确认，直接改写业务事实。

影响范围：Sela 同步、浏览器扩展、外部 Agent 集成。

是否需要迁移：否。

当前状态：已生效。边界见 `docs/SYSTEM_STATE.md §6`；旧 `AGENT_API_CAPABILITY_AUDIT.md` 已于 2026-09-28 删除（内容过时且会误导外部 Agent 读取路径）。

---

## （新条目模板——复制使用）

## 日期：YYYY-MM-DD

修改内容：

为什么修改：

影响范围：

是否需要迁移：

当前状态：
