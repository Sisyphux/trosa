# 桌面单封来信快捷归属（007）

真实 Chromium 复现与修复证据，对应 `资料/开发管理/执行任务/007-桌面单封来信快捷归属.md`。

## 结论

- **修复前**（`f4f34a1e` 前端 + 旧服务 `b063b654`，`before/`，退出码 `20`，0/3 通过）：真实待归属来信带 `response_schema.fields`，被 `isDesktopInboxLetter` 挡在单封信件视图外，只能看到普通卡；普通卡旧「归到 A」请求不带 `complete_task_id`、也不带幂等键，旧服务自动完成了 A 的到期待办（`is_done` 0 → 1）。
- **旧服务降级**（当前前端 + 未声明任何契约的旧服务 `b063b654`，`after-old-service/`，退出码 `0`，5/5 通过）：单封待归属来信进入信件原排版，只保留「归档 / 选客户」原入口，不显示也不触发快捷写入；直接调用快捷动作也只提示「当前服务未声明安全归属能力，已保留原入口」。
- **仅 `explicit-v1` 降级**（当前前端 + `69144cae` 干净提交快照，仅声明 `task_completion_contract`、没有 `inbox_assign_contract`，`after-explicit-v1-only/`，退出码 `0`，5/5 通过）：同样只保留「归档 / 选客户」，零快捷写入；证明旧版新服务在双契约门禁下会安全降级。
- **重试态修复前复现**（`fbc775e8` 前端 + 003 新服务端 `eb1e6a7f`，`before-retry-fix/`，退出码 `20`，52/57 通过）：断网进入「上次提交未写入，可重试」后，归档与选客户按钮仍为 `disabled`，无法改选 B 或归档；服务端建议从 A 变 B 后仍停留在「重试归属 / 上次提交未写入，可重试」，旧重试状态盖住新建议。
- **双契约正常**（当前前端 + 003 新服务端提交 `eb1e6a7f` 的干净导出，`after/`，退出码 `0`，57/57 通过）：信件里显示「建议归到 ××」与服务端理由；一次明确点击只写一条 A 的时间线记录，请求带 `inbox_item_id`、`complete_task_id: null`、`inbox_assign_contract: 'single-evidence-v1'`、`Idempotency-Key`；A 的到期待办仍打开，无新增待办、客户或外联发信，回执可撤销并恢复来信；预检后并发插入同组第二证据时服务端以 409 `code: 'inbox_evidence_changed'` 拒绝、两封保持 open、无成功回执；回执异常且无法自动撤销时停在失败态，观察窗口内自动同键 POST 重放为 0，提供手动「撤销」与「刷新核实」；重试态恢复归档/选客户（改选 B 只写 B、归档零写入），建议从 A 变 B 后按钮与文案同步为 B，首个请求迟到落库时重试同键只产生一条记录。

> 说明：`after/` 使用 003 分支新提交 `eb1e6a7f`（`记录沟通支持单证据 Inbox 归属契约与事务内写保护`）的干净导出，仅覆盖当前 `app/static` 后做隔离联调；本轮未改动或占用 003 工作树。该提交尚未合并到 `main`/未部署，旧版 `69144cae` 服务会按 `after-explicit-v1-only/` 降级，快捷入口不会开放。

## 根因

1. 服务端 `_inbox_response_schema` 对 `identity` / `reply` 问题始终返回非空 `fields`（`identity` 为 `customer_picker`）。基线 `isDesktopInboxLetter` 只要 `fields` 非空就返回 `false`，因此真实待归属来信从未进入 `renderDesktopInboxLetter` 的单封视图。
2. 基线普通卡的快捷确认走 `quickConfirmCapture`，`follow_history` 省略 `complete_task_id`；旧服务按旧语义自动完成最近到期的 `follow_up` 待办。`before/report.json` 的 `evidence.beforeBaseline` 记录了这条请求与 `taskDoneBefore: 0 → taskDoneAfter: 1`。
3. 首轮 007 只探测 `task_completion_contract === 'explicit-v1'`；而服务端在写事务内会按 `question_key` 把整组 open 证据一起关闭，预检后并发到达的新证据可能被静默关闭。新契约要求服务端同时声明 `inbox_assign_contract === 'single-evidence-v1'`，并在写入时校验实际关闭的只有目标这一条，否则返回 409 `code: 'inbox_evidence_changed'`。
4. 首轮 007 的 `markDesktopInboxAssignUnknown` 无条件调用 `verifyDesktopInboxAssign`；回执不符且无 token / 撤销失败时会落到该函数，核实发现来信已不在 open 列表后又用同一幂等键 POST，重放仍不符再次触发，形成自激循环且没有手动恢复入口。

## 修复点

- `app/static/app-inbox.js`
  - **双契约门禁**：`desktopInboxAssignContractReady` 同时要求 `task_completion_contract === 'explicit-v1'` 与 `inbox_assign_contract === 'single-evidence-v1'`；渲染探测按客户缓存 15 秒，任一缺失只显示「归档 / 选客户」。点击快捷归属、以及未知/重试后点击手动恢复前，都会重新探测 `GET /api/customers/<id>/tasks`；能力消失时清除快捷状态、提示「当前服务未声明安全归属能力，已保留原入口」并降级，零写入。
  - **写入契约**：`follow_history` body 增加 `inbox_assign_contract: 'single-evidence-v1'`，并纳入发送前 fingerprint 比对；保留 `inbox_item_id`、`complete_task_id: null` 与 `Idempotency-Key`。
  - **409 `inbox_evidence_changed`**：`desktopInboxAssignFailureMessage` 优先判断 `error.code === 'inbox_evidence_changed'`（`apiOnce` 会把响应 JSON 的 `code` 复制到错误对象），按明确失败提示「这封信已有新的相关证据，未写入」并重新 `loadInbox()` 刷新为完整审核卡；不依赖正则匹配服务端文案。
  - **移除自激循环**：`markDesktopInboxAssignUnknown` 不再无条件调用核实；仅提交遇到网络/5xx/解析异常时允许自动核实一次（`autoVerifyUsed` 标记），且自动核实只发 `GET /api/inbox`，发现来信仍在只进入「重试归属」，发现来信已消失只停在失败态并提示手动「刷新核实」，绝不自动 POST 重放。
  - **回执异常停态与手动恢复**：回执不符时若有 `undo_token` 只尝试自动撤销一次；无 token 或自动撤销失败则停在 `unknown`，提示「回执异常且未能自动撤销，请勿重复提交；可手动撤销或刷新核实」，提供可点击的手动「刷新核实」（主按钮）与有 token 时的手动「撤销」（`.inbox-assign-undo-btn`）。mismatch 分支绝不自动再 POST；重放无 token 时保留已有 token 供手动撤销，手动撤销成功清除状态并刷新。
  - **丢回执手动重试**：成功写入但回执丢失时，自动核实只读；人工点「刷新核实」后才用同一幂等键重放取回原回执（`duplicate: true`）；人工重试/刷新前仍重新校验双契约与最新 Inbox 状态。
  - **重试态恢复原操作与建议同步**：`retry` 时恢复「归档」和「选客户」按钮（`unknown` 与提交/核实中仍禁用）；点击「选客户」或确认「归档」时清掉旧重试状态并重绘信件；渲染时若最新建议客户与状态中的客户不一致，清掉旧 `retry` 状态并按新建议展示，`unknown` 状态保持不变。
  - 展示与交互保持：服务端建议与理由（缺失不编造）、待归属标签、归档/选客户原入口、提交/核实/未知/重试状态 `role="status"`、阅读位置保留、Enter 仍走原入口。
- `tests/support/desktop_letter_assign_check.cjs`：16 组 jsdom 场景，新增/更新：
  - `contract-missing-degrades`：无契约、仅 `explicit-v1`、错误 `inbox_assign_contract`、403 均降级零写入；
  - `success-write-and-undo`：断言 body 带 `inbox_assign_contract: 'single-evidence-v1'`；
  - `double-click-single-write` / `unknown-and-lost-receipt`：提交中与 `unknown` 状态归档/选客户保持禁用，重试态恢复可用；
  - `retry-restores-choose-and-archive`：断网→重试态→改选 B 只写 B、不写 A；断网→重试态→归档只调用 decide、时间线零写入；选择后清掉旧重试状态；
  - `suggestion-change-clears-retry-keeps-unknown`：重试态下建议从 A 变 B 后清掉旧 retry、按钮与文案显示 B；`unknown` 状态不因建议变化丢失且仍禁用归档/选客户；
  - `late-first-request-single-record`：首个请求迟到落库后重试复用同一幂等键，只产生一条记录；
  - `contract-recheck-on-click-and-retry`：点击前/重试前能力退化为仅 `explicit-v1` 时降级零写入；
  - `evidence-changed-409`：按 `code` 精确提示并刷新为多证据完整审核卡；
  - `mismatch-stops-without-auto-replay`：mismatch 无 token 与 undo 409/404 且重放无 token 时观察窗口自动 POST 为 0，存在手动「刷新核实」/「撤销」入口，手动撤销可恢复；
  - `unknown-and-lost-receipt`：自动核实只读不自动重放，人工刷新核实后同键重放成功；重试前仍重新校验。
- `tests/test_risk_regressions.py`：`DesktopLetterAssignRegressionTest` 更新说明并新增源码守卫测试，校验双契约、`inbox_assign_contract` 字段、`code === 'inbox_evidence_changed'` 优先、手动撤销入口、`markDesktopInboxAssignUnknown` 仅限一次自动核实，以及重试态不禁用归档/选客户、建议变化清理旧 retry 与两处清除重试状态调用；同时继续执行 jsdom harness。
- `tools/repro_inbox_letter_quick_assign.cjs`：`expect-degraded` 通用检查「未同时声明双契约」；`expect-quick` 新增 `main-dual-contract`、`main-request-contract` 的 `inbox_assign_contract` 断言、丢回执自动核实零重放、人工刷新同键重放、mismatch 无 token / undo 409 零自动重放与手动恢复、并发第二证据 409 `inbox_evidence_changed`、点击前双契约复核，以及 `retry-restores-archive-and-choose`、`retry-choose-b-writes-only-b`、`retry-archive-zero-timeline`、`suggestion-change-clears-retry`、`late-first-request-single-record` 等检查。

## 证据

| 目录 | 运行对象 | 退出码 | 结果 |
| --- | --- | --- | --- |
| `before/` | `f4f34a1e` 前端 + 旧服务 `b063b654` | `20` | 0/3：信件视图不存在；基线旧快捷写入省略 `complete_task_id` 与幂等键，并自动完成 A 的到期待办 |
| `after-old-service/` | 当前前端 + 旧服务 `b063b654`（无契约） | `0` | 5/5：保留原入口；快捷动作被双契约门禁挡住，零写入 |
| `after-explicit-v1-only/` | 当前前端 + `69144cae` 干净快照（仅 `explicit-v1`） | `0` | 5/5：保留原入口；即使直接调用快捷动作也零写入 |
| `before-retry-fix/` | `fbc775e8` 前端 + 003 新服务端 `eb1e6a7f`（干净导出） | `20` | 52/57：重试态归档/选客户仍禁用，建议变 B 后仍显示旧重试态 |
| `after/` | 当前前端 + 003 新服务端 `eb1e6a7f`（干净导出，双契约与事务内单证据保护） | `0` | 57/57：见下 |

`after/` 覆盖并通过的检查：

- 展示与契约：待归属单封信件视图、建议客户与「依据：发件邮箱」、建议/已确认区分、快捷按钮文案、保留选客户/归档；`main-dual-contract` 断言服务端同时声明 `explicit-v1` 与 `single-evidence-v1`；无建议来信保持普通卡。
- 成功写入：一次点击一次 `follow_history`；`inbox_item_id`、`complete_task_id: null`、`inbox_assign_contract: 'single-evidence-v1'`、`Idempotency-Key`、`activity_content`、`source: gmail`、`follow_date`、`activity_type: email`、`direction: inbound`、`contact_id: null`；回执 `resolved_inbox_item_id`、`completed_task: null`、`undo_token`；时间线只新增一条，`source_reference = idem:<key>`、`related_task_id: null`；A 到期待办仍打开，无新增待办/客户/外联，B 不受影响；列表同步移除；撤销恢复来信与时间线且待办仍打开。
- 预检与竞态：读后变多证据时明确提示并阻止写入，刷新后回到完整审核卡；建议在打开后改到 B2 时阻止写入并按最新建议展示；另一独立会话先处理时预检阻止写入；竞态 409 被拒绝且只保留对方记录；`evidence-changed-409-concurrent` 在预检通过后、放行 `follow_history` 前经 HTTP 为同发件人插入第二封证据，服务端返回 409 `code: 'inbox_evidence_changed'`，toast 精确「这封信已有新的相关证据，未写入」，两封仍留在 open Inbox、无时间线记录、无成功回执，刷新为含两封证据的完整审核卡；`contract-recheck-on-click` 在点击前把 `/tasks` 路由成仅 `explicit-v1`，提示降级、零 POST、只留归档/选客户。
- 边界与交互：选客户后取消零写入；改选 B 只记 B 不写 A；归档只关闭来信不写时间线；双击只写一次；切信后旧响应只写 A、不改当前 B 信件与选择；提交断网自动核实只读，确认未写入提示「上次提交未写入，可重试」，重试复用同一幂等键只写一次；**重试态恢复归档/选客户**（`retry-restores-archive-and-choose`、`offline-verify-shows-retry`），`unknown` 与提交中仍禁用；**断网→重试态→改选 B 只写 B、A 零写入**（`retry-choose-b-writes-only-b`）；**断网→重试态→归档只关闭来信、时间线零写入**（`retry-archive-zero-timeline`）；**重试态下建议从 A 变 B 后清掉旧 retry，按钮与文案一致显示 B**（`suggestion-change-clears-retry`）；**首个请求迟到落库时重试同键取回原回执，只产生一条记录**（`late-first-request-single-record`）；成功丢回执自动核实只读、未人工刷新前不自动重放，人工点「刷新核实」后同键重放取回原回执（`duplicate: true`、原 `completed_task`/`undo_token`）；回执不符自动撤销并提示；`mismatch-no-token-stops` 与 `mismatch-undo-fail-stops` 在观察窗口内自动 POST 均保持 1（仅用户点击那一次，不随时间增长），无 token 时只给「刷新核实」，undo 409 时同时给「刷新核实」与手动「撤销」，手动撤销 200 恢复来信；`mismatch-no-token-manual-refresh-no-loop` 人工刷新只重放一次、重放无 token 仍停住；无权限 403（模拟）提示未写入；正文 Enter 只打开选客户弹窗零写入，Tab 可达三个按钮，聚焦「归到 ××」按 Enter 只写一次；390px 窄窗长公司名无横向溢出、按钮完整换行、可返回列表；改名重绘后滚动位置保持且建议文案更新。
- 最终不变量：A 到期待办 `is_done = 0`、A 仍只有 1 条待办、B 无待办、A/B 外联均 0、所有 A 快捷记录 `related_task_id` 为空、无 pageerror、无 401、B 来信始终留在待列表。

截图：`after/01-letter-suggestion.png`、`02-success-receipt-undo.png`、`03-modal-choose-b.png`、`04-multi-evidence-review.png`、`05-offline-retry.png`、`06-lost-receipt-replay-success.png`、`06b-mismatch-no-token-stop.png`、`06c-mismatch-undo-fail-stop.png`、`06d-evidence-changed-409.png`、`07-narrow-long-company.png`、`08-reading-position-preserved.png`、`09-retry-state-actions-enabled.png`、`10-retry-choose-b-modal.png`、`11-suggestion-change-clears-retry.png`；`before-retry-fix/09-retry-state-actions-enabled.png`、`11-suggestion-change-clears-retry.png`（旧前端重试态归档/选客户仍禁用、建议变 B 后仍显示旧重试态）；`after-old-service/01-old-service-degraded.png`、`after-explicit-v1-only/01-old-service-degraded.png`；`before/01-before-regular-card.png`、`02-before-old-quick-write.png`。每份 `report.json` 含逐项检查、请求日志、时间线/待办/回执快照与测量值。

## 复跑

```bash
# 双契约隔离服务：从 003 新服务端提交 eb1e6a7f 干净导出 app.py 所在树到临时目录，
# 用当前工作树 app/static 覆盖其静态目录，再以临时 SQLite 启动：
.venv/bin/python tools/repro_dev_server.py --app-root <server-dual> --port 18192 --db-dir <scratch>/db-after
node tools/repro_inbox_letter_quick_assign.cjs --url http://127.0.0.1:18192 \
  --label after --out docs/repro/inbox-letter-quick-assign/after --mode expect-quick

# 旧服务降级：b063b654 导出 + 当前工作树 app/static
.venv/bin/python tools/repro_dev_server.py --app-root <server-old> --port 18191 --db-dir <scratch>/db-old
node tools/repro_inbox_letter_quick_assign.cjs --url http://127.0.0.1:18191 \
  --label after-old-service --out docs/repro/inbox-letter-quick-assign/after-old-service --mode expect-degraded

# 仅 explicit-v1 降级：69144cae 干净导出 + 当前工作树 app/static
.venv/bin/python tools/repro_dev_server.py --app-root <server-explicit-only> --port 18193 --db-dir <scratch>/db-explicit
node tools/repro_inbox_letter_quick_assign.cjs --url http://127.0.0.1:18193 \
  --label after-explicit-v1-only --out docs/repro/inbox-letter-quick-assign/after-explicit-v1-only --mode expect-degraded

# 修复前：b063b654 导出 + f4f34a1e app/static
.venv/bin/python tools/repro_dev_server.py --app-root <server-before> --port 18190 --db-dir <scratch>/db-before
node tools/repro_inbox_letter_quick_assign.cjs --url http://127.0.0.1:18190 \
  --label before --out docs/repro/inbox-letter-quick-assign/before --mode expect-quick

# 重试态修复前复现：eb1e6a7f 导出 + fbc775e8 app/static
.venv/bin/python tools/repro_dev_server.py --app-root <server-rework-before> --port 18194 --db-dir <scratch>/db-rework-before
node tools/repro_inbox_letter_quick_assign.cjs --url http://127.0.0.1:18194 \
  --label before-retry-fix --out docs/repro/inbox-letter-quick-assign/before-retry-fix --mode expect-quick
```

脚本退出码沿用 `docs/REAL_BROWSER_REPRO.md`：`0` 全部通过、`20` 有检查失败、`21` 基础设施故障。

## 边界与残余风险

- 只用 127.0.0.1 隔离服务、临时 SQLite 和虚构客户/邮箱；未连接生产库、未读取 `workbench.env`、未触发发信、未刷新或重启日常「Trosa 测试版」。
- 403 通过浏览器路由返回模拟响应（隔离开发服务没有按客户拒绝的成员角色）；「另一会话已处理 / 竞态」使用第二个独立 cookie 会话；mismatch 无 token / undo 409 通过路由改写真实服务响应模拟服务端无法提供 token 或撤销失败。
- 双契约服务端逻辑使用 003 新提交 `eb1e6a7f` 的干净导出验证；该提交在 003 分支尚未合并到 `main`/未部署，本轮未触碰 003 工作树。003 服务端先上线并同时返回 `task_completion_contract: 'explicit-v1'` 与 `inbox_assign_contract: 'single-evidence-v1'` 后，007 快捷归属才会在真实环境启用；否则自动保持降级。
- 已知客户回复、结构化事项的普通卡路径由 jsdom 回归覆盖（`render-eligibility`），`unknown` 状态不因建议变化丢失由 jsdom 覆盖（`suggestion-change-clears-retry-keeps-unknown`），真实浏览器本次重点覆盖待归属单封、多证据切换、并发第二证据、回执异常与重试态恢复；普通卡、记录小窗、匹配/自动归属与服务端均未改。
- 未在正式环境、日常桌面入口或真实 Electron 壳复跑；日常入口刷新前仍是旧前端，且需要 003 新服务端同时上线。
