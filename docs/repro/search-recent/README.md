# 全局搜索最近访问的客户与最近搜过的词

- 日期：2026-12-18
- 任务：`search-recent`
- 验收脚本：[`tools/repro_search_recent.cjs`](../../../tools/repro_search_recent.cjs)
- 运行方式：隔离本地服务 `.venv/bin/python tools/repro_dev_server.py --app-root . --port 18192 --db-dir <临时目录>`，再执行 `node tools/repro_search_recent.cjs --url http://127.0.0.1:18192 --label after --out docs/repro/search-recent/after`

## 结果

`after/` 19 / 19 项通过，退出码 0，无 `pageerror`。截图见同目录 `01`–`09`。

覆盖的真实行为：

- 没有本地记录时打开全局搜索，输入框为空且自动聚焦，下方没有标题、占位行或预览，保持原来的初始状态。
- 从客户列表依次打开 5 位客户后，本机 `localStorage` 只存客户编号 `[5,4,3,2,1]`，不含客户名、公司名或随机后缀；记录按最近打开排序，最多 5 位。
- 空输入时列出「最近访问的客户」：最近打开的在最前，显示公司名、中文国家（法国 / 波兰 / 德国 / 美国 / 瑞典）、行业和联系人；每行高度 56px，可点击，不溢出。
- 空输入时直接回车打开最靠前的客户；方向键下移后回车打开第二位；鼠标点击列表里的客户正常打开详情（均有客户详情截图）。
- 在全局搜索里输入 `acrylic`、`signage` 回车记录搜索词；在客户页搜索框输入无匹配的 `zzznomatch` 回车也记录搜索词且不打开客户；开始输入时最近记录立即隐藏，仍显示原来的搜索结果；最近记录最多 5 个。
- 同时有客户和词时显示「最近访问的客户」「最近搜过的词」两组，词按新到旧排列；点击 `signage` 填入搜索框并在客户页执行搜索，方向键选中后回车同样执行。
- 已归档客户仍留在最近列表，点击后走原来的打开逻辑，显示「客户资料加载失败」和提示条，不新增记录。
- 切换账号到 amy 后不显示 hamid 的记录，保持空初始状态，存储只在 hamid 自己的 key 下；amy 自己搜索 `amyterm` 只写入 amy 的 key，hamid 的记录不变；切回 hamid 后列表和词都还在。

## 环境说明

- 使用 `tools/repro_dev_server.py` 启动的隔离 SQLite 开发库（每次运行都换一个全新的临时目录，客户编号从 1 开始），Chromium 由 `browser-extension` 锁定的 Playwright 1.63.0 启动。
- 浏览器控制台有 2 条 404，来自第 5 步故意归档客户后再打开它的详情请求（`/api/customers/4/summary` 和 `/timeline`），属于预期。
- 最近记录的存取与渲染、键盘操作、归档/不存在客户回退、账号隔离还有 jsdom 回归 `tests/support/global_search_recent_check.cjs`（由 `tests/test_risk_regressions.py` 的 `CustomerContextRaceRegressionTest` 运行）。
