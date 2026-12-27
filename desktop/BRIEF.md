# Trosa 桌面端任务提示词

把 Trosa 做成 Mac + Windows 都能装的桌面应用，团队内部使用，不上架应用商店。

## 已定的事

- 用 Electron，在 Trosa 仓库里建 `desktop/` 子项目；现有网页和后端基本不动。
- 不买 Apple Developer 账号：不签名、不公证；Mac 首次打开右键→打开，Mac 手动更新；Windows 可以自动更新。
- Gmail 授权走系统浏览器（目前只有 Hamid 用 Gmail）；WorkBuddy 登录也交给系统浏览器。
- 不做：离线本地库/同步、上架商店、重写网页或后端。

## 要做的事

1. **底座**：原生窗口、登录一次长期记住、外部链接用系统浏览器打开、下载/上传正常、断网显示重试页、记住窗口位置、单实例。
2. **桌面优势**：
   - 主动提醒：到期待办、Inbox 新问题、客户回信 → 系统通知 + Dock/任务栏角标，点通知跳到对应页面。
   - 托盘/菜单栏常驻，关窗不退出，可开机自启。
   - 全局快捷键呼出快速记录小窗：粘贴内容或截图 → 选客户 → AI 整理 → 确认保存。
   - 拖文件到窗口上传；下载的附件存到本地。
   - 客户详情可单独开窗。

## 已查实的现状（省得重查）

- 登录是服务端会话 cookie，30 天有效、活跃自动续期，本地不存 PIN；Electron 持久化 session 即可。
- 通知可先用现有接口轮询：`/api/reminders/today`、`/api/inbox/counts`；`/api/changes` 只告诉“有东西变了”，不告诉是哪条客户回信。
- 快速记录必须挂在客户下：`POST /api/customers/<id>/follow_history`；AI 整理用 `POST /api/inbox/analyze-reply`；客户搜索用 `GET /api/customers?search=`。
- 客户详情已有 URL 路由 `/customers/<id>`，通知跳转可直接用。
- Gmail 授权：`app.js` 里 `window.location.assign('/api/integrations/gmail/authorize')`，state 绑在发起会话的 cookie 上；Google 不允许嵌入窗口登录，桌面端要拦下来用系统浏览器打开。
- WorkBuddy 登录：`window.open(started.url)` + 轮询 `/api/workbuddy/login/poll`，`window.open` 交给系统浏览器，轮询留在 App 内，需实测。
- 下载走 `link.download` / 新窗口；上传是 `<input type=file>`；`beforeunload` 有未保存提示。
- 还没有 App 图标，先用占位图（1024×1024）。

## 流程

- 按 `Trosa/AGENTS.md` 在隔离工作区做：`deploy/cloud/agent-worktree.sh start --task desktop-shell --owner <name> --goal "..." --scope "desktop/**"`（已有一个空的 `trosa-worktrees/desktop-shell` 可直接用）。`desktop/**` 不在红区。
- 本地验证用 `tools/repro_dev_server.py` 起隔离开发服务，`TROSA_URL=http://127.0.0.1:<port>` 指过去。
- 顺序：底座（Mac 跑通）→ 通知 + 托盘 + 角标 → 快速记录小窗 → Windows 包实机验收。
- Windows 包需要在一台 Windows 电脑上实际装一遍验收。
