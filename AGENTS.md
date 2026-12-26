# Trosa：AI 开发与使用速读

> 所有 AI（Claude、Codex 等）共用这一份规则；`CLAUDE.md` 只是指向本文件。
> 原则：**可逆的事 AI 直接做，不可逆或红区的事先问人。**

## AI 上手地图

| 想做什么 | 用什么 |
|---|---|
| 读客户 / 沟通 / 待办 / Inbox | `python3 tools/trosa_cli.py …`（先 `whoami`），见 [`docs/AGENT_ACCESS.md`](docs/AGENT_ACCESS.md) |
| 按成员指令改业务数据 | 同上的写命令，每次写都带 `undo`（永久删除 CLI 也做不到） |
| 在聊天 AI 里读写 Trosa | MCP 服务 `tools/trosa_mcp.py`，同一个令牌 |
| 跨成员只读排查 | `python3 tools/trosa_maint_read.py` |
| 线上是否健康 / 最近报错 | `deploy/cloud/status-workbench.sh`、`logs-workbench.sh` |
| 当前架构事实 | [`docs/SYSTEM_STATE.md`](docs/SYSTEM_STATE.md) |
| 下一步做什么 | 先看用户任务与当前证据；维护入口见 [`TROSA_MAINTENANCE.md`](TROSA_MAINTENANCE.md) |
| 改代码 → 测试 → 上线 | 下面「改代码到上线」 |

## 改代码到上线（唯一流程）

完整说明见 [`MULTI_AGENT_WORKFLOW.md`](MULTI_AGENT_WORKFLOW.md)。代码任务隔离开发，纯文档规则可在主工作区提交。日常流程如下。

1. **开工**：`deploy/cloud/agent-worktree.sh start --task <id> --owner <name> --goal … --scope …`，在 `trosa-worktrees/<id>`（分支 `agent/<id>`）里改。主工作区有无法归属的在途改动时用 `adopt --task <id>`。只改文档/规则可直接在主工作区提交。
2. **提交**：一句白话说明即可，不要求前缀；每个任务只放自己的改动。
3. **验证**：`sync --task <id>` 后 `test --task <id>`。默认按改动范围分档，只改文档走快档，**不要习惯性加 `--full`**——发布时会完整跑一次。
4. **红区**（清单只有 [`REVIEW.md`](REVIEW.md) 里的 ```redzone 块）：清单命中或按内容属于写入幂等、身份合并、跟进生成、备份恢复、登录权限等红区时，须有真实运行证据，开**一个**不带背景的独立审查，**最多 2 轮**，次轮只看新增改动；给用户白话摘要（影响谁、怎么发现、怎么撤销），用户明确同意才上线。审查通过不能代替同意。
5. **上线**：非红区 `publish --task <id>` 直接发；红区 `publish --task <id> --user-consent "<用户原话>"`。只接受 commit/branch，推送 GitHub 并部署服务器，失败自动回滚。
6. **收尾**：`remove --task <id> --delete-branch`，或 `prune --yes --delete-branch` 回收所有已发布任务。

- 完成 = `status=landed`（已发布且健康），用 `evidence --task <id>` 核对；界面问题以真实浏览器表现为准，不得凭“测试通过”声称已修复。门禁绿只是“开发完成”。
- `migrations/` 是迁移的唯一事实源：新增先 `reserve-migration`；`sync`/`publish` 自动把并行冲突的编号改名。见 [`migrations/README.md`](migrations/README.md)。任务清单与证据在 `trosa-tasks/<id>.json`、`<id>.verify.log`（共享 git 目录，不进版本库）。

四人使用（可按需增加）的外贸 CRM，定位是“业务员的客户记忆和成交线索本”：系统负责记住、算出、预填，人负责判断、确认、说话。核心闭环是沟通进来 → 系统整理、人确认成记录 → 每天从事实算出跟进建议 → 人确认后才成为待办 → 到期再出现。维护入口见 [`TROSA_MAINTENANCE.md`](TROSA_MAINTENANCE.md)，产品方向见 [`PRODUCT_DIRECTION.md`](PRODUCT_DIRECTION.md)。历史研究排期不自动产生任务；先核对当前代码和证据，按用户目标推进，不扩张冻结功能。

## 运行与数据边界

- **正式服务器（腾讯云，`ssh trosa-new`）是唯一正式运行环境与唯一写入主机**：`/opt/trade-os/current`，正式数据在服务器本机 PostgreSQL，附件与回滚材料在 `/var/lib/trade-os`，经 Cloudflare Tunnel 对外。
- **正式契约 `trosa-postgresql-v1`**：唯一入口 `serve.py`，要求 `CRM_ENV=production`、`TRADE_OS_DATA_BACKEND=postgres` 和非空 `TRADE_OS_DATABASE_URL`；`/api/network/ping` 须报告 `status=ok`、`backend=postgresql`、`formal_runtime=true` 和 `runtime_contract=trosa-postgresql-v1`。缺配置在启动前失败，不得回退 SQLite。
- 本地只用于开发与隔离测试；测试用独立 `CRM_DB_PATH`。不读 `workbench.env`、不改正式数据或备份。SQLite 仅用于隔离开发、导入导出和批准过的历史恢复。
- 业务数据通过现有授权 API / service 或 `tools/trosa_cli.py` 访问。跨成员维护只读用 `tools/trosa_maint_read.py` 白名单接口；禁止直连生产库或绕过权限。UI 用于真实页面验收。
- 文件操作前先 `git status --short`；工作区里用户的未提交改动绝不覆盖、回退或格式化。

## 不能破坏的能力

- 固定核心：客户、联系人、沟通时间线、待办/Today、Inbox、Search、日历、归档恢复、导入导出与备份。未配置 AI 时这些必须完整可用，核心页面不能等 AI、网站读取或后台任务。写入、导入、附件、备份、恢复保留来源、审计与撤销；删除要有确认与可恢复快照。
- 写入绑定已认证用户；跨用户只读白名单字段。客户/联系人只允许规范化后唯一精确的邮箱或手机号自动确认，其余进候选/待审阅。
- 保存后局部更新；列表分页或按需加载。核心页面必须区分加载、空、未登录、权限、网络、服务与解析错误，不能把失败显示成“没有数据”。
- 无人值守的自动化（Sela、AI 预填、每日跟进建议、定时任务）不得自动创建客户、联系人、待办或商业承诺；跟进建议只落在建议层，不形成逾期。成员本人指令下的可撤销写入可以。
- UI 先读 `design/DESIGN_WORLD.md` 与 `design/UI_QUALITY_BASELINE.md`（现行基准 `app/static/swiss-d.css`），文案遵循 `PRODUCT_DESIGN_STANDARD.md` §13。

## Sela

Sela 负责 prospect 开发：发开信、读邮箱检测回信，检测到回信交接给 Trosa；退信由 Sela 处理。通过受限 `/api/integrations/sela/*` 同步事实，精确身份匹配 + 幂等键 + `REVIEW` 处理歧义，不直接读写数据库。它只保留执行状态（session、delivery journal、outbox、诊断、安全暂停），不维护客户/联系人/待办副本。

## 修改原则

- `app.py`、`app/static/app.js` 很大：不做一次性大重构；改到某块时可以整块搬到独立模块，行为不变、测试全绿、搬家与功能改动分开提交。
- 已冻结不再扩张：网站监控、客户 AI 研究/推荐、15/30/60 天自动开发节点、独立 Pi 前端、独立 AI 聊天窗口、大量客户状态/等级/标签。历史数据保留，不恢复。
- 验证按改动分档，小改最多语法检查，普通代码跑相关测试和语法检查，完整门禁交发布脚本每任务一次。红区另需真实运行证据与独立审查。测试使用隔离数据，涉及 PostgreSQL 的行为用隔离 PostgreSQL 验证。用户可感知的功能变动记入 `CHANGELOG.md`。
- 界面缺陷先在真实浏览器里重现再修（[`docs/REAL_BROWSER_REPRO.md`](docs/REAL_BROWSER_REPRO.md)）：修前脚本退出 20，修后退出 0，证据存 `docs/repro/<场景>/`。
