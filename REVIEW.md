# REVIEW.md：Trosa 改动审查规则

给审查者（AI 或人）看。门禁（`release-test.sh`）管“能不能跑”，这里管“会不会出业务事故”。

## 失败长什么样（按严重程度）

1. **数据丢了或串了**：客户、联系人、沟通记录丢失、串到别的客户或别的成员名下；附件、备份、恢复、迁移出错且不可逆。
2. **系统替人做了决定**：无人值守的流程自动创建了客户、联系人、待办或商业承诺；跟进建议变成了逾期、堆成待办债务；身份匹配放宽到唯一精确邮箱/手机号以外。
3. **同步不幂等**：Sela 同步重复写入、退信当成客户回复、失败却当成功。
4. **说谎的界面**：加载失败、没权限、网络错误显示成“没有数据”；保存中显示“已保存”；跨成员读到了白名单以外的字段；写入没绑定登录用户。

审查时只问：这个改动会不会让上面四种之一发生？命中就是 Important。

## 红区清单（脚本解析这一段，改这里就生效）

`tools/release_tier.py` 和 `agent-worktree.sh publish` 都只读下面这个代码块：一行一个路径规则，
`**` 匹配任意层目录，`*` 匹配任意字符，`#` 开头是注释。命中任一即 T2。

```redzone
migrations/**
deploy/**
serve.py
config.py
AGENTS.md
REVIEW.md
tools/release_*.py
tools/reconcile_migrations.py
tools/check_migrations.py
tools/postgres_*.py
tools/unified_postgres_*.py
tools/merge_customer_duplicate.py
tools/*backup*
*scheduler.py
*followup_*.py
*identity_link.py
```

清单只能判断“改了哪个文件”，判断不了“改的是哪段代码”。下面这些即使不在清单里也算红区，按内容判断：

- 写入与幂等同步：`/api/integrations/sela/*`、`/api/agent/*`、Agent 令牌与权限。
- 身份匹配与客户合并：Inbox 匹配与确认。
- 跟进建议：每日任务的生成与筛选。
- 备份、恢复、导入导出、附件转移。
- 登录、会话、写请求的 401/403 处理。

## 红区怎么走

1. `publish` 自己按上面的清单判定。命中 T2 且没带 `--user-consent "<用户原话>"` 时直接拒绝，
   不跑门禁、不推送。带上之后，原话、时间、命中的文件一起写进发布证据。
2. 上线前给用户一段白话摘要：会影响哪些客户或哪类数据、怎么发现出问题、怎么撤销。不要贴代码。
3. 对发布基线及待发布提交执行独立限时审查，附真实运行验证证据。审查工具优先用线上基线里的版本，基线还没有工具时用待发布提交里的版本；正式发布脚本用同一版本校验。先把工具写进私有临时目录，再用 `python3 -I` 执行：
   `T="$(mktemp -d)"; if git cat-file -e <基线提交>:deploy/cloud/red_review.py 2>/dev/null; then git show <基线提交>:deploy/cloud/red_review.py > "$T/red_review.py"; else git show <待发布提交>:deploy/cloud/red_review.py > "$T/red_review.py"; fi; [[ -s "$T/red_review.py" ]] || { echo "审查工具为空"; exit 1; }; python3 -I "$T/red_review.py" run --repo <仓库路径> --base <基线提交> --head <待发布提交> --evidence <验证证据文件>; rm -rf "$T"`。
   审查通过时命令会输出 `审查通过 <记录路径>`；只含空白或注释的工具文件不会输出这一行。发布门禁除执行工具外，还会独立校验记录的状态、基线/候选 tree、差异文件集、工具哈希和结论。
   首轮限时 900 秒；最多两轮，第二轮加 `--round 2 --previous <首轮目标提交>`，限时 120 秒，只审首轮后的新增改动。
   证据文件包含脱敏后的测试命令、结果和必要的调用方片段。超时、覆盖不足或 Important 未解决均阻断发布；
   不得另开普通 Agent 代替，也不得自动重跑。只有首轮超时、调用失败或覆盖缺口（且没有 Important）才可在人工确认
   调整范围后以 `--restart-reason "调整说明"` 重跑首轮；Important 阻断必须修复并提交新提交后重新审查，
   不能原样重跑。审查记录绑定基线和目标的 tree 及审查工具版本，工具变更后旧记录失效。
   审查工具在仓库内 `deploy/cloud/red_review.py`，属于 `deploy/**` 红区，改它同样要审查和用户同意。
4. 常规任务先同步基线，在任务工作区用 `--base origin/main --head HEAD`，复用已有验证。
   仅在单独挑选提交导致发布内容与任务分支不同时，才用 `deploy/cloud/auto-publish.sh --dry-run --commit <任务提交>`
   输出的 `RELEASE_DRY_RUN_OK` 中的 `base` 和 `release_commit`。审查证据按基线和候选的 tree 匹配；正式发布重建候选后任一 tree 变化须重新审查。
   正式发布在用户授权检查后以 `check` 校验实际发布基线及候选的审查证据，失败即停止。
   审查通过不等于用户同意，红区上线仍须用户明确同意。

## 历史事故（审查时逐条对照，新事故修完后加一行）

- 15/30/60 天机械跟进节点：到点就生成“该跟进”，没人认领，积下约 1,190 条旧行（见 `docs/research/2026-10-产品方向深度调研.md`，已冻结，不得恢复）。
- 切换登录账号后还看到上一个账号的缓存；转移客户时附件没跟着走；备份的附件归档失败却算备份成功；写请求 401 被当成成功（a677fcfd）。
- 沟通方向误判：正文开头的 `update:`、`re:` 被当成发言人（4fdcb956）。
- Sela 的退信被记成客户回复，后来又出现误标退信需要撤销、同邮箱重复退信刷屏周报（cb677bcd、6016dd44、f75bbd4c）。
- 批量撤销被误判为冲突，护栏比到了非业务列（c98da33d）。
- Sela 排除清单只看调用者自己的客户，别的成员联系过的公司仍被开发；两个网址被拼成一个错误域名（CHANGELOG 2026-10-19）；同一家公司的第二个官网没被认出是老客户（b0c1c48a）。
- 个人联系人要用的邮箱已被登记在公司级时，公司占用没有释放（26b43483）。
- 并发会话租约：钩子没有可执行位而静默失效；pid 用了短命进程导致租约立刻过期（5b9b5cc9、4140b41f）。
- 界面问题只靠读代码就说“已修好”，真实浏览器里仍在：界面缺陷必须用真实浏览器重现脚本证明（见 `docs/REAL_BROWSER_REPRO.md`）。
- 客户 AI 对话在正式 PostgreSQL 上读不到客户上下文：记忆表 `active` 是 boolean，SQL 却写 `active=1` / `SET active=0`，SQLite 单测全绿、正式库每次都报 `boolean = integer`（2026-12-01，已补 PostgreSQL 演练和真实页面证据，见 `docs/repro/customer-ai-pg/`）。
- 流程门禁形同虚设：`publish` 上线链路里一处都没调分级脚本，红区保护只靠 AI 记得；`Sela/tools/deploy.sh` 的红区正则漏了 `reply_handoff`（2026-12-02）。修法：红区清单只留这一份机器可读的块，`publish` 和 `deploy.sh` 都在放行前读它。

## 怎么写审查结论

- 开头先给数量：「Important N 条，Nit N 条」。没问题就直接写「无需修改」。
- 每条必须有 文件:行号 和一个具体的触发场景（什么输入/状态 → 什么错误结果），不要凭名字猜。
- 分三类：Important（会命中上面四种）、Nit（最多 3 条）、Pre-existing（不是这次引入的，单列，不算作者的问题）。
- 只提 bug 和风险，不提风格、命名、重构（`app.py`、`app/static/app.js` 很大不是问题）。
- 跳过：`archive/`、`docs/research/`、`docs/repro/`、`2026展会客户/`、`data/`、`logs/`、`tmp/`、`__pycache__/`、`.venv/`、`node_modules/`。
- 同类问题只报一次并写明「全部出现位置」，作者一次改全。
