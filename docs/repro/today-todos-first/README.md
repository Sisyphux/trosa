# 今天页待办先到先显示

## 结论

修复前：今天页已经拿到 `/api/reminders/today` 的待办数据，但只要统计、未来 14 天、日志或周报任一请求还没回来，页面就停在「正在加载今日跟进…」，看不到待办。复现脚本退出码 `20`。

修复后：待办接口一返回就渲染待办行，不等其他面板；其他请求慢或失败都不影响待办显示，失败仍显示为错误块而不是空日。同一脚本退出码 `0`。

## 根因

`app/static/app.js` 的 `loadDashboard()` 原来是：

```js
var requests = await Promise.allSettled([
  api('/api/stats'),
  Promise.allSettled([api('/api/reminders/today'), api('/api/reminders/upcoming')]),
  api('/api/logs?limit=8'),
  api('/api/my-weekly-logs')
]);
```

所有请求都 settle 之后才开始 `renderTodayTasks(...)`，所以任一慢请求都会阻塞待办展示。

## 修复点

只改 `app/static/app.js` 的 `loadDashboard()`（`app/static/app.js:6395` 起）：

- 五个请求分别挂 `.then(成功, 失败)`，各自返回后立刻画自己那块；`loadDashboard()` 最后仍 `await Promise.allSettled([...])`，调用方行为不变。
- 待办成功（`app/static/app.js:6466`）立即 `renderTodayTasks()`；失败时仍按原逻辑区分“刷新失败保留旧数据”和“首次失败显示错误块”，不显示成空日。
- 统计、日志、周报（`app/static/app.js:6441`、`6505`、`6514`）各自独立更新；原来的 `loadToken` 防旧响应覆盖检查保留到每个请求回调里。
- 未来 14 天仍与待办一起决定日程区（`renderTodayScheduleIfReady`），但不再阻塞待办；空日的「下一件」文案在未来 14 天返回后再刷新一次。
- 待办自己失败时，后到的统计失败不会覆盖待办错误说明。

## 真实浏览器复现与证据

脚本：`tools/repro_today_todos_first.cjs`

隔离服务（`tools/repro_dev_server.py`，只监听 `127.0.0.1:18193`，临时 SQLite 库）：

```bash
# 修复前：用 git archive HEAD 导出干净副本作为 --app-root
node tools/repro_today_todos_first.cjs --url http://127.0.0.1:18193 --label before --out docs/repro/today-todos-first/before
# 修复后：在任务 worktree 作为 --app-root 的服务上跑同一脚本
node tools/repro_today_todos_first.cjs --url http://127.0.0.1:18193 --label after --out docs/repro/today-todos-first/after
```

结果：

| 运行 | 结果 | 退出码 |
|---|---|---|
| 修复前（干净 HEAD 副本） | 6/7 项通过，`todo-visible-while-others-pending` 失败：待办接口返回后仍停留「正在加载今日跟进…」 | `20` |
| 修复后（worktree） | 7/7 项通过 | `0` |

检查项：

- 统计 / 未来 14 天 / 日志 / 周报四个请求挂起时，待办接口返回后待办行已显示。
- 四个请求返回后待办仍在，未来 14 天正常渲染。
- 四个请求返回 403 时待办照常显示，统计与未来 14 天各显示错误块。
- 待办自己返回 403 时显示错误块，不显示成「今天已经处理完了」。

截图（每个场景 4 张）：

- `before/01-todo-while-others-pending.png`：修复前仍停在「正在加载今天… / 正在加载今日跟进…」。
- `after/01-todo-while-others-pending.png`：修复后待办行与右侧客户卡片已显示，其他请求仍挂起。
- `02-after-slow-panels-return.png`：其他请求返回后的正常页面。
- `03-todo-visible-when-others-fail.png`：其他请求失败时待办仍显示、错误块出现。
- `04-todo-failure-not-empty.png`：待办自己失败时的错误块。

## 自动化测试

- 新增 jsdom 回归：`tests/support/today_todos_first_check.cjs`，接入 `tests/test_risk_regressions.py` 的 `TodayTodosFirstRegressionTest`；该用例在修复前的干净副本上会失败（待办未立即渲染），修复后通过。
- 已运行：
  - `node --check app/static/app.js`
  - `node tests/support/today_todos_first_check.cjs`
  - `.venv/bin/python -m unittest tests.test_risk_regressions.TodayTodosFirstRegressionTest tests.test_risk_regressions.CustomerContextRaceRegressionTest.test_customer_context_race_flow_in_a_real_dom tests.test_risk_regressions.LoadFailureStateRegressionTest -v`（3 项通过）
