# 每个页面有自己的地址，关弹窗不再整页刷新

- 日期：2026-12-04
- 修复前基线：`657aeee0`（用 `git archive` 导出到临时目录运行，不改动工作区）
- 浏览器：Chromium 153.0.8010.12（Playwright 1.63.0，由 `browser-extension/package-lock.json` 锁定）
- 复现脚本：[`tools/repro_ui_url_routing.cjs`](../../../tools/repro_ui_url_routing.cjs)；运行方法见 [`docs/REAL_BROWSER_REPRO.md`](../../REAL_BROWSER_REPRO.md)

## 结论

| 运行 | 结果 | 退出码 |
| --- | --- | --- |
| `before/`（修复前） | 1 / 7 项通过，缺陷复现 | 20 |
| `after/`（修复后） | 7 / 7 项通过 | 0 |

## 现象

三个问题来自同一处：工作台只有 `/index.html` 一个地址，页面切换只改 DOM。

1. **刷新就回今天。** 在 Inbox、周报或某个客户的工作区按刷新，都会回到今天；`/inbox`、`/weekly`、`/customers/12` 直接打开是 404（修复前实测返回 HTTP 404，没有页面外壳）。
2. **关弹窗整页刷新。** 服务部署了新版本后，页面已经知道“有新版本”，但提示要等到关闭最后一个弹窗才生效；关闭客户工作区的瞬间整页重新加载，回到今天，滚动位置和手头内容都丢了。修复前实测：关闭后 `window` 上的标记消失（页面重新加载），地址回到 `/`，也没有任何“有新版本”的提示。
3. **局域网登录后回不到自己的页面。** 在办公室网络里，即使已经登录，打开 `/inbox` 或 `/customers/12` 也会先进共享周报，地址被换成 `/weekly`。

## 根因

- **没有页面地址。** Flask 只把 `/` 和 `/index.html` 交给 `index()`，其余路径交给静态文件或 404；前端 `switchPage()` 只切 DOM，不写 `history`。所以刷新只能回到默认页，地址也无法分享或收藏。
- **版本检查直接刷新。** [`app/static/app.js`](../../../app/static/app.js) 的 `checkVersion()` 发现版本不一致时只置 `_pendingVersionRefresh`，真正执行的是 `finishClose()` 里的 `location.reload()`——它挂在“最后一个弹窗关闭”上，既不提示、也不保存草稿。
- **登录入口优先周报。** `checkLogin()` 先看 `internal_viewer`，在办公网里它的优先级高于 `logged_in`，于是任何地址都会被 `enterOverview()` 换成 `/weekly`。

## 修复

- [`app.py`](../../../app.py)：
  - `/today`、`/inbox`、`/customers`、`/customers/<id>`、`/calendar`、`/history`、`/logs`、`/weekly`、`/settings` 都返回同一个页面外壳；
  - `/index.html` 302 到 `/today`，避免绕过版本号注入；
  - 页面外壳（含客户详情地址）统一 `Cache-Control: no-store`，保证刷新拿到当前构建；
  - `APP_VERSION` 改为四个前端文件内容的哈希，构建变了版本才变，不再随服务重启变化。
- [`app/static/app.js`](../../../app/static/app.js)：
  - 地址和页面一一对应；进入页面 `pushState`，前进/后退按地址重放且不重复入栈；
  - 客户工作区有自己的地址 `/customers/<id>`，关闭回到列表地址；直接打开或刷新该地址会读取并打开同一个客户，客户不存在时提示并回列表；
  - 搜索、筛选、月份、日志分类写进查询参数，刷新后保持；
  - 每个地址的滚动位置、每个客户的当前标签、未保存的客户资料草稿按用户存在 `sessionStorage`，刷新后恢复；
  - `finishClose()` 不再刷新页面；版本不一致时只显示顶部「有新版本」轻提示，页面空闲（无弹窗、无聚焦输入、无未保存内容）60 秒后才自行刷新，有未保存内容时只提示；
  - 登录后回到登录前的地址；从共享周报登录则回到今天。
- [`app/static/style.css`](../../../app/static/style.css)：新增顶部版本提示的样式，复用现有玻璃胶囊和按钮样式。

没有改接口、数据、迁移或登录语义；`/api/*`、健康检查和只读网关未动。

## 检查项

| 检查 | 修复前 | 修复后 |
| --- | --- | --- |
| 版本不一致能被发现（后续检查的前提） | 通过 | 通过 |
| 发现新版本后关闭弹窗，页面不整页刷新 | 失败：页面重新加载 | 通过 |
| 关闭客户详情后回到客户列表地址 `/customers` | 失败：地址是 `/` | 通过 |
| 有新版本时只显示一条可刷新的轻提示 | 失败：没有提示 | 通过 |
| 打开 `/customers/<id>` 再刷新，仍打开同一个客户 | 失败：返回 404 | 通过（刷新前后都是同一个客户） |
| 直接打开 `/inbox` 再刷新，地址和页面都留在 Inbox | 失败：返回 404 | 通过 |
| 直接打开 `/weekly` 再刷新，地址和页面都留在本周工作 | 失败：返回 404 | 通过 |

## 证据文件

`before/` 和 `after/` 各有一份 `report.json`（逐项结果、页面错误）和截图：

| 文件 | 内容 |
| --- | --- |
| `01-after-close-version-notice.png` | 关闭客户工作区后，页面没有刷新，顶部显示「有新版本」提示 |
| `02-customer-deep-link-after-refresh.png` | 刷新 `/customers/<id>` 后仍是同一个客户 |
| `03-inbox-after-refresh.png` | 刷新 `/inbox` 后仍在 Inbox |
| `03-weekly-after-refresh.png` | 刷新 `/weekly` 后仍在本周工作 |
| `99-*.png`（before） | 修复前的失败现场：404 页，或关闭弹窗后回到今天 |

## 未处理的已知问题

- 控制台偶有 `InvalidStateError: Transition was aborted because of invalid state`（视图过渡被快速切换打断），修复前后都有，不影响本次检查结果，本次不改。
