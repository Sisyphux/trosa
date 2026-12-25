# 今天页点沟通记录定位与关闭返回

- 日期：2026-12-25
- 修复前基线：`cb112779`（用 `git archive HEAD` 导出到临时目录运行，不改动工作区）
- 浏览器：Chromium 153.0.8010.12（Playwright 1.63.0，由 `browser-extension/package-lock.json` 锁定）
- 复现脚本：[`tools/repro_today_comm_locate.cjs`](../../../tools/repro_today_comm_locate.cjs)；运行方法见 [`docs/REAL_BROWSER_REPRO.md`](../../REAL_BROWSER_REPRO.md)

## 结论

| 运行 | 结果 | 退出码 |
| --- | --- | --- |
| `before/`（修复前） | 1 / 6 项通过，缺陷复现 | 20 |
| `after/`（修复后） | 6 / 6 项通过 | 0 |

场景：一个客户有 6 条沟通记录（最老一条超出客户详情第一页的 3 条，且详情栏需要滚动才能看到），今天页另有 14 位陪衬客户和一条到期待办。先把今天页滚到 360px，选中该客户，再点右栏「最近沟通」里最老的那条记录，然后点关闭。

- 修复前：客户详情只渲染最新 3 条，被点的那条不在里面，也没有高亮；关闭后落在客户列表页（`/customers`），今天页的选中状态虽在 DOM 里但页面不可见，滚动位置回到 0。
- 修复后：客户详情直接加载并显示第 6 条（`per_page=10` 放宽），把它滚进可见区域并高亮；关闭后回到今天页（`/today`），原客户仍选中，页面滚动仍在 360px。

## 根因

1. 今天页「最近沟通」的行只把客户编号传给 `openEditModal(customerId)`，没有带上被点的沟通记录身份；客户详情固定只读第一页 3 条，也不做定位、滚动或高亮，所以更早的记录根本不在页面上。
2. 从今天页打开客户详情时，`openEditModal` 总是切到客户页并用 `openEditModal` 里原有的 `closeCustomerRouteToList()` 关闭到 `/customers`；`switchPage` 又会把窗口滚到顶部。因此今天页的选中客户与滚动位置都没有被带回来。

## 修复点

只改前端 `app/static/app.js`，没有改接口、后端业务逻辑、样式或页面结构。

- 今天页沟通记录行（`todayFactRowHtml` / `openTodayFactRecord`）：行上带 `data-comm-key="follow-<id>"` 或 `outreach-<id>`，点击时调用 `openEditModal(customerId, { returnTo: 'dashboard', locateKey })`。
- 今天页其它打开客户的入口（客户名、右栏「查看客户」、本周记录里的客户链接）也传 `returnTo: 'dashboard'`；本周记录链接带上对应记录 key。
- `openEditModal`：
  - 从今天页打开时记下 `_customerWorkspaceReturn = { page: 'dashboard' }`，打开前保存当前滚动；不再切到客户页，今天页留在详情层下面，所以选中客户和 DOM 状态原样保留。
  - 带 `locateKey` 时，若目标记录不在客户详情第一页 3 条里，按既有 `refreshCustomerTimeline(ensureKey)` 同样节奏把页宽依次放宽到 10 / 20 / 50 直到包含目标记录。
  - 定位时强制显示「最近沟通」分区（不让上次记住的分区盖住记录），并用 `locateCustomerTimelineRecord` 找到 `data-motion-key` 对应行：点亮 `.is-lit`、在 `.cw-pbody`（或窄屏弹层）里滚到可见范围中间、把焦点放到该行。
- 关闭（`closeModal` / `closeCustomerRouteToList`）：从今天页打开时把地址换回 `/today`，清掉返回状态并把顶栏品牌文字恢复为「返回客户列表」；从今天页打开期间品牌显示「返回今天」。从客户列表或直接地址打开仍走原来的 `/customers` 返回。
- `resetUserScopedState` 清掉返回状态，避免切换账号后残留。

## 检查项

| 检查 | 修复前 | 修复后 |
| --- | --- | --- |
| 点沟通记录能打开客户详情 | 通过 | 通过 |
| 详情里已加载并显示被点的那条沟通记录（含更早一条，需在可见范围内） | 失败：只渲染 3 条，目标未渲染 | 通过：渲染 6 条，目标在可见范围（滚动条 scrollTop 56） |
| 被点的那条沟通记录有定位高亮 | 失败：目标未渲染 | 通过 |
| 关闭客户详情后回到今天页，地址回到 `/today` | 失败：当前页为客户列表，地址 `/customers` | 通过 |
| 回到今天页后仍选中原来那位客户 | 失败：今天页不可见 | 通过 |
| 回到今天页后恢复原来的滚动位置 | 失败：打开前 360px，回来后 0px | 通过：360px → 360px |

## 证据文件

`before/` 和 `after/` 各有一份 `report.json`（逐项结果、测量值、页面错误）。截图：

| 文件 | 内容 |
| --- | --- |
| `01-today-selected-scrolled.png` | 选中目标客户并把今天页滚到 360px 后的状态 |
| `02-customer-detail-1440.png` | 点最老一条记录打开的客户详情（修复前只有 3 条；修复后包含目标行并高亮） |
| `03-target-record-state.png` | 定位完成后的详情画面 |
| `04-after-close.png` | 关闭客户详情后的页面（修复前是客户列表；修复后是今天页原选中客户与滚动位置） |

## 测试与未覆盖

- `node --check app/static/app.js`、`py_compile` 通过。
- 新增 `tests/test_today_comm_locate.py`（真实 DOM 回归：`tests/support/today_comm_locate_check.cjs`）通过；相关前端测试（`FrontendArchitectureInvariantTest`、`CustomerContextRaceRegressionTest`、`TimelineLocalEchoRegressionTest`、`ModalExitRegressionTest`）通过。
- 未覆盖：真实浏览器只验证了 1440×900 桌面宽度下的点关闭按钮路径；窄屏弹层滚动和浏览器后退键返回走的是同一套返回状态与滚动容器判断，但本次没有单独跑真实浏览器场景。
