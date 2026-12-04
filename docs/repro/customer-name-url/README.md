# 客户详情的地址用客户名，不再用数字

- 日期：2026-12-04
- 修复前基线：`git archive HEAD`（HEAD 为批次一发布后的提交；只导出到临时目录运行，不改动工作区）
- 浏览器：Chromium（Playwright 1.63.0，由 `browser-extension/package-lock.json` 锁定）
- 复现脚本：[`tools/repro_customer_name_url.cjs`](../../../tools/repro_customer_name_url.cjs)；运行方法见 [`docs/REAL_BROWSER_REPRO.md`](../../REAL_BROWSER_REPRO.md)

## 结论

| 运行 | 结果 | 退出码 |
| --- | --- | --- |
| `before/`（修复前） | 0 / 4 项通过，缺陷复现 | 20 |
| `after/`（修复后） | 4 / 4 项通过 | 0 |

## 现象

客户详情的地址只有 `/customers/24` 这一种写法。

1. **地址看不出是谁。** 打开客户详情后，地址栏和收藏里只有数字，把链接发给同事无法判断打开的是哪个客户。
2. **名字地址打不开。** 直接访问 `/customers/地址化重现客户` 返回 HTTP 404，没有页面外壳（修复前实测）。
3. **名字不存在时是错误页。** 客户改名或归档后，旧的名字链接只能看到服务器的 404 页面。

## 根因

- 服务端只为 `/customers/<数字>` 返回页面外壳，`_is_app_shell_path` 也只认数字段，其余客户地址落到 404。
- 前端路由 `APP_CUSTOMER_PATH` 只匹配数字，打开客户后地址固定写 `/customers/<id>`，没有按名字改写。

## 修复

- [`app.py`](../../../app.py)：`/customers/<客户名>` 与 `/customers/<数字>` 一样返回同一个页面外壳，并同样 `Cache-Control: no-store`；只有一层路径段才算客户地址。
- [`app/static/app.js`](../../../app/static/app.js)：
  - 地址里的名字用 `decodeURIComponent` 还原，数字仍按 id 解析，旧链接照常可用；
  - 打开客户后地址自动改写成客户名（`replaceAppRoute`），改名保存后地址跟着改；
  - 名字通过 `/api/customers?search=` 精确匹配出 id，纯数字或以数字结尾的名字在地址末尾带 `-<id>`；
  - 名字不存在或客户已归档时提示「客户不存在或已归档」并回到 `/customers`，不显示错误页；
  - 记住的客户工作区外壳已带名字时，打开瞬间就用名字地址，不用先闪一下数字。
- [`tests/test_app_shell_addresses.py`](../../../tests/test_app_shell_addresses.py)：服务端对名字地址、数字地址都返回 `no-store` 外壳，多段路径不算客户地址。

没有改接口、数据、迁移或登录语义。

## 检查项

| 检查 | 修复前 | 修复后 |
| --- | --- | --- |
| 打开 `/customers/<id>` 后，地址变成客户名 | 失败：地址仍是 `/customers/1` | 通过 |
| 刷新客户名地址，仍打开同一个客户 | 失败：仍是数字地址 | 通过 |
| 直接打开 `/customers/<客户名>`，打开的是这个客户 | 失败：返回 404 | 通过 |
| 打开不存在的客户名，提示后回到客户列表 | 失败：返回 404 | 通过 |

## 证据文件

`before/` 和 `after/` 各有一份 `report.json`（逐项结果、页面错误）和截图：

| 文件 | 内容 |
| --- | --- |
| `01-customer-address-is-name.png` | 打开客户后地址是客户名 |
| `02-customer-name-after-refresh.png` | 刷新客户名地址后仍是同一个客户 |
| `03-customer-name-link.png` | 直接打开客户名链接 |
| `04-missing-customer-name.png` | 不存在的名字：提示后回到客户列表 |
| `99-*.png`（before） | 修复前的失败现场：数字地址与 404 页面 |
