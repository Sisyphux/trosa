# 客户搜索回车与搜索失败状态

## 现象

1. 客户页搜索结果已经显示时，再按回车打开客户，会先把同一个搜索词重新查一遍，才打开排在最前的客户。
2. 顶部全局搜索输入时，预览查询失败后页面显示「没有找到匹配客户，回车查看完整搜索结果」，把请求失败说成了没有结果。

## 根因

1. 客户台账搜索框的 `Enter` 分支无条件调用 `searchNow()`，每次都重新请求 `/api/customers/ledger`；只有请求返回后才检查并打开第一条结果，即使当前列表已经就是这次查询的结果。
2. `loadGlobalSearchPreview` 在 `catch` 里统一调用 `renderGlobalSearchPreview([])`，复用了真实空结果的渲染分支；`api()` 对会话失效路径返回 `null` 时也同样会落到这个空结果分支。

## 修复点

- `app/static/app.js` 客户台账 `ledgerInit` 的 `Enter` 分支（约第 8445–8461 行）：
  当前 `LD.query` 与输入一致、列表处于成功态且没有正在刷新/错误提示/空列表时，直接 `ledgerOpen(LD.order[0])`，并清掉待触发的防抖定时器、同步顶部搜索框的值；查询词变化或结果尚未就绪时仍走原来的 `searchNow()`。
- `app/static/app.js` 全局搜索预览（约第 1858–1923 行）：
  新增 `renderGlobalSearchFailure(error)`，按 `loadFailureKind` 区分登录、权限、网络、解析和服务失败，显示独立错误文案并标记 `role="alert"`、`data-state="error"`、`data-state-kind`；`loadGlobalSearchPreview` 的 `catch` 改为调用它，`data === null` 按登录失效处理并按失败显示，同时给预览请求加 `silentError: true`，不再叠加通用请求失败 Toast。真实空结果继续走原来的 `renderGlobalSearchPreview([])`。
- `app/static/visual-v5.css` 第 347 行：`.global-search-error` 沿用 `.global-search-empty` 排版，只用已有错误文字色 `--dl-danger-ink`，不新增组件。
- 回归测试：
  - `tests/support/customer_search_input_check.cjs`：结果已显示时回车不重复查询、新查询仍查询一次并打开、空输入不查询。
  - `tests/support/global_search_recent_check.cjs`：预览失败显示错误态而不是「没有找到匹配客户」，真实空结果不受影响。

## 证据

场景脚本：`tools/repro_customer_search_enter.cjs`（在隔离开发库里造两家客户，模拟输入、回车、真实无结果、客户列表 500 和全局搜索预览 500）。

- 修复前（`git archive HEAD` 导出的干净副本，端口 18196）：`before/report.json` —— **6/8 通过，退出码 20**。
  - 失败项 1：`ledger-enter-no-duplicate-request`，回车后新增 1 次 `/api/customers/ledger?view=all&search=…` 查询。
  - 失败项 2：`global-preview-failure-not-empty`，预览显示「没有找到匹配客户，回车查看完整搜索结果」。
- 修复后（同一个脚本，端口 18197）：`after/report.json` —— **8/8 通过，退出码 0**。
  - 回车后新增查询 0 次，打开的是搜索排在第一位的对应客户；新查询尚未返回时按回车仍会查询一次并打开。
  - 客户列表真的搜不到时仍显示「没有找到『…』」；客户列表接口失败时显示「客户列表暂时无法加载」和重新加载按钮。
  - 全局搜索预览失败时显示「搜索暂时没有完成，请稍后重试」（错误态），确实没结果时仍显示原来的「没有找到匹配客户，回车查看完整搜索结果」。

复现命令：

```bash
.venv/bin/python tools/repro_dev_server.py --app-root . --port 18197 --db-dir <临时目录>/db-after
node tools/repro_customer_search_enter.cjs --url http://127.0.0.1:18197 --label after --out docs/repro/customer-search-enter/after
```

修复前的对比：把 `--app-root` 指向 `git archive HEAD` 导出的临时副本，`--label before`。

截图（每个目录 6 张）：

- `01-ledger-results-shown.png`：客户页搜索结果显示。
- `02-ledger-enter-opens-customer.png`：按回车打开目标客户。
- `03-ledger-real-empty.png`：真实空结果。
- `04-ledger-failure.png`：客户列表查询失败块。
- `05-global-search-failure.png`：全局搜索预览失败态。
- `06-global-search-real-empty.png`：全局搜索真实空结果。

## 验证

- `node --check app/static/app.js`
- `node tests/support/customer_search_input_check.cjs`
- `node tests/support/global_search_recent_check.cjs`
- `.venv/bin/python -m unittest -v tests.test_risk_regressions.CustomerContextRaceRegressionTest.test_customer_search_input_in_a_real_dom tests.test_risk_regressions.CustomerContextRaceRegressionTest.test_global_search_recent_customers_and_terms_in_a_real_dom tests.test_customer_ledger.CustomerLedgerContractTest`
