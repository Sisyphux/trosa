# 服务重启 / 断网不再误踢登录，会话失效后能回到原地址

场景脚本：[`tools/repro_login_reconnect.cjs`](../../../tools/repro_login_reconnect.cjs)，
按 [`docs/REAL_BROWSER_REPRO.md`](../../REAL_BROWSER_REPRO.md) 在 `browser-extension`
锁定的 Chromium 里跑真实页面。服务端不动，故障用 `page.route` 模拟。

```bash
# 修复前（用 git archive 导出的干净副本做基线）
.venv/bin/python tools/repro_dev_server.py --app-root /tmp/trosa-login-baseline --port 18190 --db-dir /tmp/trosa-login-repro/db-before
node tools/repro_login_reconnect.cjs --url http://127.0.0.1:18190 --label before \
  --out docs/repro/login-reconnect/before

# 修复后（当前工作区）
.venv/bin/python tools/repro_dev_server.py --app-root . --port 18190 --db-dir /tmp/trosa-login-repro/db-after
node tools/repro_login_reconnect.cjs --url http://127.0.0.1:18190 --label after \
  --out docs/repro/login-reconnect/after
```

结果：修复前退出码 **20**（17 项里 7 项通过），修复后退出码 **0**（17 项全过）。

## 结论表

| 场景 | 期望 | 修复前 | 修复后 |
|---|---|---|---|
| 1. 启动时服务不可用（`/api/auth/me` 连续 502） | 显示「正在重连」，不出现登录页；服务回来后原地进入原地址 | ❌ 直接进登录页（`01`）；恢复后停在账号界面（`02`） | ✅ 提示条「正在重连… 重试」，服务回来后在 `/customers` 继续（`01`、`02`） |
| 1b. 恢复后的提示条 | 提示和「重试」按钮都收起 | ✅（本来就没显示） | ✅ 显示「连接已恢复」后收起，按钮不再出现 |
| 2. 会话失效（401 + `login_required`） | 提示「登录已过期」，登录后回到同一个客户地址 | ⚠️ 登录页出现，但被客户弹窗挡住、点不动（`03`、`04`），回不去 | ✅ 先关掉上一个身份的弹窗，登录页可点，登录后回到 `/customers/重连测试客户` 并重新打开客户工作区（`03`、`04`） |
| 3. 401 不带 `login_required`（Sela 凭据错误） | 只提示这次请求失败，不踢登录 | ❌ 被踢回账号界面 | ✅ 留在工作台，提示「请求失败: 需要有效的 Sela 服务凭据」 |
| 4. CSV 导出遇到 401 | 留在原页并提示，登录状态保持 | ❌ 浏览器被导航到 `/api/contacts/export.csv` 的 JSON | ✅ 停在 `/customers`，提示「导出失败：unauthorized」（`06`） |
| 5. 403（没权限） | 只提示权限问题，不踢登录 | ✅（文案是通用的「请求失败」） | ✅ 文案改为「没有权限」 |
| 6. 写入遇到 401 | 仍然抛错，不退化成「已保存」 | ✅ | ✅ 抛 `kind=auth`，并回到登录（`08`） |

## 根因

1. `checkLogin()` 只请求一次 `/api/auth/me`，任何异常（断网、502 HTML、解析失败）都落到
   `catch {}` 后 `showLogin()`。云服务器重启或 Cloudflare 502/521/522/523/524 的那几秒里
   刷新页面，用户就被判成“没登录”。
2. `apiOnce()` 对任何 401 都 `showToast + showLogin()`，不看响应体。Sela 凭据错误的 401
   没有 `login_required`，也被当成会话失效。
3. 会话在客户工作区里失效时，`showLogin()` 不关那些弹窗；`syncModalInert()` 已经把其余
   body 子元素设成 `inert`，登录页既看不到也点不到（场景 2 修复前的表现）。
4. 登录页没有“失效前地址”的记忆，客户名地址只能靠浏览器地址栏恰好没变。
5. CSV 导出用 `window.location.href = '/api/contacts/export.csv'`，401 会把浏览器导航到 JSON。

## 修复点（`app/static/app.js`、`app/static/index.html`）

- `checkLogin()`：网络错误 / 超时 / 5xx（含 521–524）/ 非 JSON 响应按“暂时不可用”处理，
  依次退避 0.8s、1.6s 重试；之后停在重连状态（提示条 + 「重试」按钮）并每 5 秒自动重试。
  正常的未登录答复（200 `logged_in:false`）和明确 401 仍然进登录页；共享周报入口、
  个人页优先顺序保持原样。
- `setConnectionStatus(state, message, retry)`：提示条里多一个「重试」按钮（复用
  `.action-status-retry` 样式，没有新浮层）；启动阶段立即显示，已经在用的人仍在 1.2 秒后
  才提示，并把这个元素从 `inert` 里放出来。
- `apiOnce()` 401 分支先读响应体：只有 `login_required === true` 才 `handleSessionExpired()`
  （提示一次、记住 `pathname + search`、回登录页）；其余 401 按普通请求失败抛出，
  `GET` 也不再返回 `null` 假装“没有数据”。写入 401 继续抛 `kind=auth`（历史事故 a677cfd9）。
  多个请求同时 401 只处理一次。
- 403 标成 `kind=permission`，只提示「没有权限」，绝不回登录页；加载失败态里不带
  `login_required` 的 401 也不再显示成「登录已过期」。
- `showLogin()` 先 `closeOverlaysForLogin()`：关掉上一个身份的弹窗，账号界面才点得到，
  也不会把上一个身份的客户资料留在屏幕上（退出登录、切换账号、会话失效都走这里）。
  应用内确认框先按“取消”结算，避免调用方一直等一个永远不会来的回答。
  取舍：会话失效时弹窗里没保存的输入会被丢弃（保留弹窗会让它继续压住账号界面，
  还能被共享周报这类未登录页面看到）；客户工作区自己的资料字段有 localStorage 草稿，
  重新打开同一个客户时会恢复。
- 登录成功（`loginUser` / `setupUserPin`）后、`showApp()` 之前用
  `restoreLoginReturnUrl()` 把地址恢复到失效前的位置；从共享周报登录仍回 `/today`。
- `exportAllContacts()` 改成 `fetch` + `blob` 下载，文件名优先取 `Content-Disposition`；
  401 / 403 / 服务异常都只提示，不导航。

## 已知取舍

会话失效时会先关掉上一个身份打开的弹窗：这是让账号界面可点、也不把上一个身份的
客户资料留在屏幕上的唯一稳妥做法（第 1 轮试过“保留弹窗”，第 2 轮审查发现弹窗会继续
压住账号界面、键盘焦点跑进看不见的弹窗，还能在未登录的共享周报上被看到）。代价是
弹窗里没保存的输入会丢弃；客户工作区自己的资料字段有 localStorage 草稿，重新打开
同一个客户会恢复。

## 截图

`before/` 与 `after/` 各 8 张，对应上面的场景；`report.json` 是每项检查的结果与说明。
存储的测试客户是 `重连测试客户`，只存在于临时 SQLite 目录里。
