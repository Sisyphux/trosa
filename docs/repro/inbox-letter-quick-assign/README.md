# 桌面单封来信快捷归属（007）

真实 Chromium 复现与修复证据，对应 `资料/开发管理/执行任务/007-桌面单封来信快捷归属.md`。

## 结论

- **修复前**（`f4f34a1e` + 旧服务，`before/`，退出码 `20`，0/3 通过）：真实待归属来信带 `response_schema.fields`，被 `isDesktopInboxLetter` 挡在单封信件视图外，只能看到普通卡；普通卡旧「归到 A」请求不带 `complete_task_id`、也不带幂等键，旧服务自动完成了 A 的到期待办（`is_done` 0 → 1）。
- **修复后旧服务降级**（当前桌面代码 + 未声明 `explicit-v1` 的旧服务，`after-old-service/`，退出码 `0`，5/5 通过）：单封待归属来信进入信件原排版，只保留「归档 / 选客户」原入口，不显示也不触发快捷写入；即使直接调用快捷动作也只提示「当前服务未声明安全归属能力，已保留原入口」。
- **修复后新契约**（当前桌面代码 + 003 候选 `69144cae` 服务，`after/`，退出码 `0`，44/44 通过）：信件里显示「建议归到 ××」与服务端理由；一次明确点击只写一条 A 的时间线记录，请求带 `inbox_item_id`、`complete_task_id: null`、`Idempotency-Key`，A 的到期待办仍打开，无新增待办、客户或外联发信，回执可撤销并恢复来信。

## 根因

1. 服务端 `_inbox_response_schema` 对 `identity` / `reply` 问题始终返回非空 `fields`（`identity` 为 `customer_picker`）。基线 `isDesktopInboxLetter` 只要 `fields` 非空就返回 `false`，因此真实待归属来信从未进入 `renderDesktopInboxLetter` 的单封视图，任务里提到的「单封视图只给归档和选客户」实际不可达。
2. 基线普通卡的快捷确认走 `quickConfirmCapture`，`follow_history` 省略 `complete_task_id`；旧服务按旧语义自动完成最近到期的 `follow_up` 待办。`before/report.json` 的 `evidence.beforeBaseline` 记录了这条请求与 `taskDoneBefore: 0 → taskDoneAfter: 1`。

## 修复点

- `app/static/app-inbox.js`
  - `isDesktopInboxLetter`：带标准 `response_schema.fields` 时，仅当问题满足「待归属单封 + 服务端 `assign_suggested` + 有效客户与来信标识」（`desktopInboxAssignTarget`）才进入信件视图；无建议、已知客户、结构化、多证据继续走原普通卡。
  - 新增桌面快捷归属模块：探测 `GET /api/customers/<id>/tasks` 的 `task_completion_contract === 'explicit-v1'`；写入前重新拉 `/api/inbox` 校验来信仍打开、单证据、建议未变、内容未变；`follow_history` 显式带 `inbox_item_id`、`complete_task_id: null` 与 `Idempotency-Key`；校验回执 `resolved_inbox_item_id`、`completed_task === null`、`activity.customer_id`，不符时自动调用 `/api/undo/<token>`；网络/5xx/解析失败视为结果未知，先刷新核实，确认未写入才允许同键重试；丢回执时用同键重放取回原回执；重试前再次校验建议/证据，读后变多证据或建议变化时阻止写入。
  - `renderDesktopInboxLetter`：信件底部展示服务端建议与理由（缺失不编造）、区分「待归属」与已确认归属；保留「归档 / 选客户」，新增「归到 ××」；提交/核实/未知/可重试状态用 `role="status"` 文本与禁用态表达。
  - 桌面 Inbox 刷新重绘时保留当前信件的阅读位置；归档成功后清理快捷归属状态。
- `app/static/desktop-inbox.css`：建议与三个按钮的布局、禁用/焦点样式；窄窗下建议与操作换行，长公司名完整换行不横向溢出。
- `tests/support/desktop_letter_assign_check.cjs` 与 `tests/test_risk_regressions.py`：jsdom 回归（展示条件、旧服务降级、成功与撤销、双击、预检、明确失败与回执不符、未知与丢回执、重试前复核、切信旧响应、阅读位置与 Enter）。
- `tools/repro_inbox_letter_quick_assign.cjs`：本次真实浏览器复现脚本，支持 `--mode expect-quick|expect-degraded`。

## 证据

| 目录 | 运行对象 | 退出码 | 结果 |
| --- | --- | --- | --- |
| `before/` | `f4f34a1e` 前端 + 旧服务（未声明 `explicit-v1`） | `20` | 0/3：信件视图不存在；基线旧快捷写入省略 `complete_task_id` 与幂等键，并自动完成 A 的到期待办 |
| `after-old-service/` | 当前前端 + 旧服务 | `0` | 5/5：信件视图保留，只有归档/选客户；快捷动作被契约门禁挡住，零写入 |
| `after/` | 当前前端 + `69144cae` 服务（`server-new` 使用该提交 `app.py`，静态文件来自当前工作树） | `0` | 44/44：见下 |

`after/` 覆盖并通过的检查：

- 展示：待归属单封信件视图、建议客户与「依据：发件邮箱」、建议/已确认区分、快捷按钮文案、保留选客户/归档；无建议来信保持普通卡。
- 成功写入：一次点击一次 `follow_history`；`inbox_item_id`、`complete_task_id: null`、`Idempotency-Key`、`activity_content`、`source: gmail`、`follow_date`、`activity_type: email`、`direction: inbound`、`contact_id: null`；回执 `resolved_inbox_item_id`、`completed_task: null`、`undo_token`；时间线只新增一条，`source_reference = idem:<key>`、`related_task_id: null`；A 到期待办仍打开，无新增待办/客户/外联，B 不受影响；列表同步移除；撤销恢复来信与时间线且待办仍打开。
- 边界：读后变多证据时明确提示并阻止写入，刷新后回到含两条证据的完整审核卡；建议在打开后改到 B2 时阻止写入并按最新建议展示；选客户后取消零写入；改选 B 只记 B 不写 A；归档只关闭来信不写时间线；双击只写一次；切信后旧响应只写 A、不改当前 B 信件与选择；提交断网先刷新核实、提示「上次提交未写入，可重试」，重试复用同一幂等键只写一次；成功丢回执时同键重放前保持未确认，重放返回 `duplicate: true`、原 `completed_task`/`undo_token`，只留一条记录；回执不符自动撤销并提示；无权限 403（模拟）提示未写入；另一独立会话先处理时预检阻止写入；竞态 409 被拒绝且只保留对方记录；正文 Enter 只打开选客户弹窗零写入，Tab 可达三个按钮，聚焦「归到 ××」按 Enter 只写一次；390px 窄窗长公司名无横向溢出、按钮完整换行、可返回列表；改名重绘后滚动位置保持且建议文案更新。
- 最终不变量：A 到期待办 `is_done = 0`、A 仍只有 1 条待办、B 无待办、A/B 外联均 0、所有 A 快捷记录 `related_task_id` 为空、无 pageerror、无 401、B 来信始终留在待列表。

截图：`after/01-letter-suggestion.png`、`02-success-receipt-undo.png`、`03-modal-choose-b.png`、`04-multi-evidence-review.png`、`05-offline-retry.png`、`06-lost-receipt-replay-success.png`、`07-narrow-long-company.png`、`08-reading-position-preserved.png`；`after-old-service/01-old-service-degraded.png`；`before/01-before-regular-card.png`、`02-before-old-quick-write.png`。每份 `report.json` 含逐项检查、请求日志、时间线/待办/回执快照与测量值。

## 复跑

```bash
# 隔离新契约服务：从 003 候选 69144cae 导出 app.py 所在树到临时目录，
# 用当前工作树 app/static 覆盖其静态目录，再以临时 SQLite 启动：
.venv/bin/python tools/repro_dev_server.py --app-root <server-new> --port 18192 --db-dir <scratch>/db-after
node tools/repro_inbox_letter_quick_assign.cjs --url http://127.0.0.1:18192 \
  --label after --out docs/repro/inbox-letter-quick-assign/after --mode expect-quick

# 旧服务降级：当前工作树（旧 app.py + 当前 app/static）
.venv/bin/python tools/repro_dev_server.py --app-root . --port 18191 --db-dir <scratch>/db-old
node tools/repro_inbox_letter_quick_assign.cjs --url http://127.0.0.1:18191 \
  --label after-old-service --out docs/repro/inbox-letter-quick-assign/after-old-service --mode expect-degraded

# 修复前：f4f34a1e 干净导出
git archive f4f34a1e | tar -x -C <server-before>
.venv/bin/python tools/repro_dev_server.py --app-root <server-before> --port 18190 --db-dir <scratch>/db-before
node tools/repro_inbox_letter_quick_assign.cjs --url http://127.0.0.1:18190 \
  --label before --out docs/repro/inbox-letter-quick-assign/before --mode expect-quick
```

脚本退出码沿用 `docs/REAL_BROWSER_REPRO.md`：`0` 全部通过、`20` 有检查失败、`21` 基础设施故障。

## 边界与残余风险

- 只用 127.0.0.1 隔离服务、临时 SQLite 和虚构客户/邮箱；未连接生产库、未读取 `workbench.env`、未触发发信、未刷新或重启日常「Trosa 测试版」。
- 403 通过浏览器路由返回模拟响应（隔离开发服务没有按客户拒绝的成员角色）；「另一会话已处理 / 竞态」使用第二个独立 cookie 会话（同一测试账号，隔离开发库按用户隔离客户），验证的是服务端已处理与 409 行为。
- 已知客户回复、结构化事项的普通卡路径由 jsdom 回归覆盖（`render-eligibility`），真实浏览器本次重点覆盖待归属单封及多证据切换；普通卡、记录小窗、匹配/自动归属与服务端均未改。
- 服务端 `/api/inbox` 有 30 秒缓存，成功写请求会清缓存；预检与 POST 之间新证据到达的极窄竞态服务端未在事务内按证据数拒绝，仍属残余风险（本次验证了读后变多证据被预检阻止）。
- 未在正式环境或日常桌面入口刷新验证；上线需服务端先具备 `explicit-v1` 契约，再让桌面入口加载本改动。
