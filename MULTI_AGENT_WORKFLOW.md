# Trosa 多 Agent 并行开发流程

> 唯一正式说明。任何 Agent / 开发会话在改动代码前先读这一页。
> 命令实现：`deploy/cloud/agent-worktree.sh`；发布实现：`deploy/cloud/release-commit.sh`。

## 0. 日常流程（只记这一段）

```bash
# 1 开工：一条命令建好隔离区（有在途改动改用 adopt）
deploy/cloud/agent-worktree.sh start --task <id> --owner claude --goal "一句话目标" --scope "改哪些文件/模块"
cd ~/Workspace/trosa-worktrees/<id>
# 2 改代码、commit（提交说明写一句白话即可）
# 3 验证：先同步最新 main，再跑门禁（默认按改动范围分档）
deploy/cloud/agent-worktree.sh sync --task <id>
deploy/cloud/agent-worktree.sh test --task <id>
# 4 上线（推送 GitHub 并部署服务器）
#    非红区：测试过了直接发；红区：先给用户白话摘要，拿到同意后带上他的原话
deploy/cloud/agent-worktree.sh publish --task <id>
deploy/cloud/agent-worktree.sh publish --task <id> --user-consent "用户当时说的原话"
# 5 收尾
deploy/cloud/agent-worktree.sh remove --task <id> --delete-branch   # 单个
deploy/cloud/agent-worktree.sh prune --yes --delete-branch          # 所有已发布任务
```

- 只改文档、规则文件的小改动，可以直接在主工作区提交，不需要建任务。
- 红区清单只有一份：`REVIEW.md` 里的 ```redzone 代码块。`publish` 和
  `release-commit.sh` 都读它，命中即 T2；脚本读不到清单时按红区处理（fail closed）。
- 红区按 `REVIEW.md` 执行限时独立审查；正式发布会校验实际基线及候选的审查证据。
- 红区上线前给用户一段白话摘要：影响谁、怎么发现问题、怎么撤销，用户同意后再发布，
  并把他的原话传给 `--user-consent`——原话、时间和命中的文件一起写进发布证据。
  非红区不用问。
- 完成 = `status=landed`（已发布且健康）。门禁绿只是“开发完成”，以真实页面表现为准。
- 三套说法是同一件事：**小改 / 普通 / 红区** = 发布分级 **T0 / T1 / T2**。开发门禁只看有没有
  碰到运行时代码：只改 docs/design/tests 与 `*.md` 走 `fast`，其余走 `full`（红区永远 `full`）。
- 角色拆分（`TRADE_OS_AGENT_ROLE`）和会话租约都默认关闭，不用设；`guard` 仍在，
  用来挡住“在主工作区直接开工”的误操作（pre-commit 钩子会调用它）。

## 1. 目录边界

| 目录 | 用途 |
|---|---|
| 主工作区 `~/Workspace/Trosa` | 集成、验收、发布；业务代码改动放到任务隔离区 |
| 任务隔离区 `~/Workspace/trosa-worktrees/<id>` | 本任务改代码、跑测试、commit（分支 `agent/<id>`） |
| 发布候选 | 临时 release worktree，由 `release-commit.sh` 自动创建与回收 |

原则：**一个任务 = 一个 worktree = 一个 `agent/<id>` 分支**。发布只认 commit，不读任何人的工作区。
发布配置 `workbench.env` 在 `~/.config/trosa/`（仓库外，权限 0600），由 `deploy/cloud/release-env.sh` 统一解析，
开发 worktree 不携带它。

## 2. 开新任务

`start` 要求主工作区干净；有在途改动时会拒绝并提示改用 `adopt`（搬运在途改动并保留 stash 备份）。
`status` 看当前环境，`preflight` 看主工作区是否干净、迁移编号是否冲突。

任务清单保存在共享 git 目录 `trosa-tasks/<id>.json`（负责人 / 目标 / 修改范围 / 预留迁移号 / 状态），
不进入版本库、不参与发布。

迁移编号是**懒预留**的：`start`/`create` 默认不取号，只有确实要新增 `migrations/`
文件时才运行 `deploy/cloud/agent-worktree.sh reserve-migration --task <id>`（幂等，
已预留则原样返回）。需要建区即取号可给 `create` 加 `--reserve-migration`。

## 3. 主工作区出现无法归属的在途改动时

不要继续在主工作区开发，也不要随手 commit。用 `adopt` 整体搬进隔离区：

```bash
deploy/cloud/agent-worktree.sh adopt --task <id> --owner <name> --goal "..." --scope "..."
```

`adopt` 会把改动保存为 stash 备份（保留、不删除）、应用到新的隔离区，主工作区恢复干净。
在隔离区确认无误后再 `git stash drop`。任何一步失败都不会丢失原始改动。

## 4. 提交、验证、同步

```bash
deploy/cloud/agent-worktree.sh sync --task <id>    # 消解迁移编号碰撞 + 变基到最新 origin/main
deploy/cloud/agent-worktree.sh test --task <id>    # 跑门禁并记录证据
```

- commit message 写一句白话即可，不要求前缀；一次 commit 只承载一个任务的改动。
- **先同步、后门禁**：`sync` 只在 HEAD 真的变了（变基或迁移改名）时才让旧证据失效；
  已经在最新基线上时什么样都不动，不会陷入 sync → test → sync → test。
- `test` 默认按改动范围分档：只改 docs/design/tests/tools/文档走快档（语法 + 单元测试子集），
  改到运行时代码走完整档；`--full` 可强制完整档。快档不写完整证据、不登记可复用树，
  发布前的完整门禁照跑，**所以开发过程中不必反复跑 `--full`**。
- **完成证据**：`test` 与 `publish` 把 tree commit、门禁结果和发布 release 写进共享文件
  `trosa-tasks/<id>.verify.log`，并更新任务清单；用 `evidence --task <id>` 查看。
  Chromium 验收的瞬时失败记入 `trosa-tasks/.flake-events.log`，用 `flakes` 汇总。
- **完成定义**：`status=landed`（已发布且健康）。`gate --task <id>` 可只读检查任务是否
  ready（证据对应当前 HEAD 且已包含最新 main）。
- **回收**：`remove --task <id>` 有多道护栏——有进程占用时默认拒绝（打印 pid / 命令行，
  绝不自动杀进程；缺 `lsof` 时 fail closed），列出将被删除的 gitignore 内容，交互环境
  要求确认、非交互必须 `--yes`，默认要求 worktree 干净（`--force` 才丢弃改动），删前把
  清单与证据备份到 `trosa-tasks/removed/`。默认保留分支；`--delete-branch` 只删除已发布
  或在 `main` 上能找到等价补丁的分支，否则拒绝并列出独有提交。
  `prune` 把所有 `status=landed`、干净、没被占用的隔离区一次回收，默认只列清单。

## 5. 合并与发布

发布只接受 commit / 分支，从不读取调用者的工作区：

```bash
deploy/cloud/agent-worktree.sh publish --task <id>            # 推荐
deploy/cloud/auto-publish.sh --commit <sha> [--commit <sha> ...]
deploy/cloud/auto-publish.sh --dry-run --commit <sha>         # 只构建候选 + 本地门禁，不推送不发布
```

- 发布候选在临时 release worktree 中 `cherry-pick -x`，release commit 内保留原始 commit SHA。
  以已包含在 `origin/main` 的 commit 重复发布是幂等的（跳过并报告）。
- **发布机制必须来自最新 main**：`publish` / `auto-publish` / `release-commit` 先检查自己的
  发布基础设施（`deploy/cloud/`、`tools/release_baseline.py`、`tools/release_tier.py`、
  `REVIEW.md`）是否与 `origin/main` 一致；落后或有差异就自动改从 `origin/main` 的干净
  worktree 重新执行；读不到 `origin/main` 则拒绝（fail closed）。
- **红区**：`publish` 按 `REVIEW.md` 的红区清单算出 T0/T1/T2，T2 不带 `--user-consent`
  直接拒绝；`release-commit.sh` 再算一次（发布机制与候选各读一份清单，任一为 T2 就拦），
  所以直接 `--branch` 也绕不过去。
- **发布只接受真正 ready 的任务**：`publish` 先校验任务区干净、门禁证据对应当前 HEAD、
  HEAD 已包含最新 `origin/main`，任一不满足即拒绝并要求 `sync` + `test`。
  `release-commit.sh --branch agent/<id>` 走同一判定（`--dry-run` 除外）。
- **发布链路失败不等于门禁失败**：只有发布前门禁（`release-test.sh`）没过时，
  `publish` 才把任务记成 `verify_result=failed`；网络（fetch/SSH 抖动）、红区冲突、
  发布锁这类发布链路本身的失败只记 `last_publish_result=failed`，已通过的
  `verify_result=ok` 保留，修好网络后直接重试 `publish` 即可，不用重跑全量门禁。
  `publish` 一次只拉一次 `origin/<main>`（有界重试 3 次、间隔 2 秒，仍失败则 fail closed），
  结果会传给 `release-commit.sh` 复用。
- 两个任务改同一文件：各自在隔离区提交；先发布者先进 `origin/main`，后发布者 `sync`、
  解决冲突后再发布。冲突发生在发布候选里，不污染任何人的工作区。
- 本地 `main` 是否移动不影响发布（基线始终是 `origin/main`）。发布后按需
  `git fetch origin && git merge --ff-only origin/main`。
- **并发发布安全**：共享 git 目录里的可移植锁把发布串行化（崩溃可回收），推送用
  `--force-with-lease` 固定基线，基线上移时后到者被拒绝；服务器侧 runner 也串行执行。
- **production 基线门**：服务器在切换流量前证明候选 commit 仍包含当前 production commit；
  若期间已有别的任务上线，发布会被明确 `refused`，production 不变。此时 `sync` 到最新
  `main`、解决冲突、重新 `publish`。

## 6. 门禁怎么跑

一次完整门禁只有一份实现 `deploy/cloud/release-test.sh`，开发区、候选与正式发布共用。

- 快速检查（Python/JS 语法、`tools/check_migrations.py`）先跑，失败即停。
- 之后三条互不依赖的分支并行：A 隔离 SQLite 的 Python 回归；B 真实 PostgreSQL rehearsal
  → Chromium 页面验收 → Inbox 专项；C 浏览器扩展回归。任一支失败整道门禁红。
- 只有 Chromium 步骤允许失败重跑一次，重跑事件必须落进 flake 台账；重跑仍失败即红，
  绝不用重跑把失败静默算通过。
- 复用结论按对象身份：只有候选树（`tree`）、门禁实现（`gate_impl`）、外部输入
  （`external`）、基线（`base`）四项全部一致，且这棵树确实被完整门禁验收过，才跳过全量，
  但仍跑一次快速检查并打印 `gate reused for tree=<hash>`。任何一项无法计算一律 fail closed。
  验收时工作树不干净则只标记 `reusable_tree=0`，不产生可复用证据。

## 7. 迁移（数据库结构）并行规则

- **唯一事实源是 `migrations/` 目录**：运行时（`db.py`）与演练工具都按文件名排序自动发现。
- 编号**懒预留**且并发安全：`agent-worktree.sh` 与 `tools/reconcile_migrations.py` 共用
  共享预留锁（`trosa-tasks/.reserve.lock`）和持久计数（`trosa-tasks/.migration-counter`），
  编号单调递增、从不回收。
- 每次发布前由 `tools/check_migrations.py`（已接入快速门禁）校验文件名合法、编号唯一；
  空档只作警告。
- 两个任务抢到同一编号时：保留先发布者的编号，后发布者 `git mv` 到下一个空号，不要复制
  对方的 DDL。跨任务冲突用 `preflight` 直接看。
- **自动消解**：`sync` 与 `publish` 调用 `tools/reconcile_migrations.py`，把本任务新增且与
  最新 main / 其它 worktree / 他人预留冲突的迁移改名到下一个空号并提交；无冲突时不动文件。
- **改号边界（fail closed）**：只处理“当前任务相对 merge-base 新增”的文件；已进 main 的
  迁移不动；记录在 applied ledger（`trosa-tasks/.applied-migrations`）里的迁移一旦命中即拒绝
  改号；读不到目标引用的 `migrations/` 也直接失败，给明确原因让人工写前向迁移。
- 迁移 **forward-only**：已应用的迁移文件不可再改内容（SHA-256 变了运行时会拒绝启动）。

## 8. 可追溯性

- 每个 release 有唯一 `release-id` 与 commit SHA（`deploy/cloud/trosa-release status --json`）。
- release commit 内含 `(cherry picked from commit <原始 sha>)`。
- 任务清单记录 owner / goal / scope / status / publish_tier / user_consent（红区放行原话）。
- 完成证据 `trosa-tasks/<id>.verify.log` 记录被验证的 commit 与结果。

## 9. 常见问题

- **“我是不是走错目录了？”** → 任意工作树里运行 `status`。
- **主工作区又有脏文件？** → `preflight` 列出，`adopt` 搬走。
- **发布冲突了？** → `release-commit.sh` 会 abort 且不动 `origin/main`；在隔离区 `sync` 后重试。
- **门禁绿了但没人说已修复？** → 只有 `status=landed` 才算完成；`evidence --task <id>` 核对。
- **隔离区堆积？** → `list` 查看，`prune --yes --delete-branch` 一次回收所有已发布任务。
