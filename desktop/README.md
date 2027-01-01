# Trosa 桌面端 · 本机试用

使用 ~/Workspace/trosa-worktrees/desktop-ui。桌面「Trosa 本机版」调用 desktop/打开Trosa.command，同时加载本目录的 Electron 外壳和 app/static 页面。普通安装包自带页面，版本号相同也可能是旧内容。

复用现有窗口。页面改动在确认无未保存内容后刷新，外壳改动需安全退出再从上述入口打开。核对进程来源、TROSA_LOCAL_UI 和当次日志，确认目标操作。不要强退、强刷或并行启动第二份。日常试用也提交并推送到 agent/desktop-ui，不升版、不打包、不发布。

页面在 app/static/，原生交互在 desktop/src/，快速记录窗口在 desktop/quick-capture/。业务写入验证用隔离环境。网页预览可从本工作树运行 ~/Workspace/资料/preview。

## 两个通道

正式版和测试版是两个独立 App，共用这套代码和同一个真实服务 https://app.trosa.space ，可以同时运行，登录态、窗口位置、草稿互不串。由 `src/core.js` 的 `resolveChannel` 决定，默认正式版；测试入口带 `TROSA_CHANNEL=dev`。

| | 正式版（打包的 Trosa.app） | 测试版（桌面「Trosa 本机版」） |
| --- | --- | --- |
| 启动 | 打包安装后直接打开 | desktop/打开Trosa.command，源码 Electron 壳 + 本工作树 app/static |
| 包标识 | `space.trosa.desktop` | `space.trosa.desktop.dev` |
| 数据目录 | `~/Library/Application Support/Trosa Desktop` | `~/Library/Application Support/Trosa Desktop Dev` |
| 下载 | `~/Downloads/Trosa` | `~/Downloads/Trosa Dev` |
| 图标 | `build/icons/icon.png`（浅底点阵） | `build/icons/icon-dev.png`（深底点阵） |
| 窗口/菜单名 | 操作台 | 操作台 · 测试版 |
| 记录快捷键 | ⌘⇧空格（被占用时退到 ⌘⌥⇧空格） | ⌘⌥⇧空格（把 ⌘⇧空格 留给正式版） |
| 更新 | 从发布源自动更新 | 不自动更新，直接跟本工作树源码 |
| 开机自启 | 可勾选 | 不注册（开发壳不是独立 App） |
| 协议 | `trosa://`（仅打包后注册） | 不注册 |

- 测试版也接正式服务、真实数据；写入会落到真实库，别在测试版发信或批量改业务数据，写入验证用隔离服务（`TROSA_URL`）。
- 旧数据目录 `Trosa Desktop` 是测试版一直用的登录态；切到测试通道时把它改名或复制成 `Trosa Desktop Dev` 即可保留登录，正式版以后用新的 `Trosa Desktop`。
- 打包测试通道时（以后需要的话）把 productName 设为 `Trosa Dev`、appId 用 `space.trosa.desktop.dev`、icon 用 `icon-dev.icns`，更新保持关闭，协议用独立 scheme，别和正式版抢。

## 界面

沿用 [原设计](../design/DESIGN_WORLD.md)。白底、黑字、细线，红色只作少量标记。先排内容和操作，再看样式。主导航用「今日」「Inbox」「客户」，写入入口叫「记录」。能用图标就用图标，保留悬停提示和无障碍名称。文字优先用名词、动词，能用一个词就不写句子。不要给页面补说明段落。

## 窗口里运行的是什么

- Electron 主进程 `src/main.js` 管窗口、托盘、通知和快捷键。`src/preload.js` 通过 `window.trosaDesktop` 给页面提供桌面能力。
- 安装包把同一工作树的 `app/static/` 复制到 `Resources/frontend/`。`src/local-ui.js` 在应用内提供页面和静态资源，保留站点地址。安装后改源码不会改变已装的副本。无需启动旧的 Python 代理。
- API、登录、附件默认仍走 https://app.trosa.space 。**本地界面也能写入真实业务数据**。没有离线业务库，改本地后端也不会自动生效。接口依赖见 [后端契约](../docs/DESKTOP_BACKEND_CONTRACT.md)。

## 隔离开发

Node.js 22.12+。依赖缺失或锁文件变化时在 desktop 目录执行 npm ci。

端到端验证用真正的 Electron + 隔离开发服务（不要连正式环境）：

```bash
cd desktop
CRM_INTERNAL_VIEWER_CIDRS=10.255.255.255/32 \
  ../.venv/bin/python ../tools/repro_dev_server.py --app-root .. --port 18191 --db-dir /tmp/trosa-e2e
# 另开一个终端：
TROSA_E2E_BASE=http://127.0.0.1:18191 npm run test:e2e
```

`test/e2e.js` 覆盖登录持久化、站外链接、Gmail 授权接管与会话复用、轮询与角标、客户独立窗、下载落本地与下载历史、断网重试页、记录写入时间线、快速记录草稿识别、正常/异常退出后的页面恢复、第二实例唤出窗口、页面崩溃后自动恢复；`test/e2e-desktop.js` 覆盖拖拽上传、托盘、关窗隐藏、窗口位置记忆、开机自启、全局快捷键注册、半屏窗口、`trosa://` 深链、脏数据退出确认与干净退出标记。截图和 JSON 结果落在临时目录（可用 `TROSA_E2E_DIR` 指定）。没有 Playwright 或没装 Electron 时脚本会跳过，不报错。两个脚本共用本机全局快捷键和 Electron 进程，不要并行跑。

> macOS 上 `npm install` 若卡在下载 Electron 二进制（`node_modules/electron` 一直不完整），需要让安装脚本走本机代理：
> `ELECTRON_GET_USE_PROXY=1 npm install`（同时确保 `HTTPS_PROXY` / `HTTP_PROXY` 指向本机代理端口）。

常用环境变量（本地验证用，日常开发不用设）：

| 变量 | 作用 |
| --- | --- |
| `TROSA_URL` | 覆盖服务器地址，默认 `https://app.trosa.space`；明文 `http://` 只允许 `127.0.0.1` / `localhost`，用于连隔离开发服务。 |
| `TROSA_CHANNEL` | `dev` 启用测试通道（独立数据目录、测试图标、⌘⌥⇧空格、不自动更新）；不设或其它值是正式版。 |
| `TROSA_DATA_DIR` | 覆盖本地数据目录（登录态、窗口位置、已通知记录、授权 cookie 罐），多开验证时用来隔离数据。 |
| `TROSA_DEBUG=1` | 打印 `[trosa]` 日志，并在菜单里显示“开发者工具”。 |
| `TROSA_DOWNLOAD_DIR` | 覆盖下载目录，默认 `~/Downloads/Trosa`。 |
| `TROSA_E2E=1` | 自动验证模式：不弹系统对话框、允许立即显示窗口。 |
| `TROSA_POLL_INTERVAL_MS` | 轮询间隔，默认 45000ms（最小 15000ms）。 |
| `TROSA_EXTERNAL_AUTH_BROWSER` | 授权用哪个浏览器，默认 `system`，也可指定 `chrome` / `edge` / `firefox` / `safari` 等。 |

记录小窗可通过全局快捷键 `CommandOrControl+Shift+Space` 呼出（页面在 `quick-capture/index.html`）；被其他软件占用时自动改用 `CommandOrControl+Alt+Shift+Space`，两个都占用会在页面里提示，菜单和托盘显示实际生效的快捷键。

## 原生能力

- **启动与常驻**：单实例；关窗收进托盘/菜单栏继续提醒；`窗口 → 左半屏 / 右半屏` 把当前窗口贴到所在显示器半边；客户独立窗记住各自位置并居中打开；第二实例或 `trosa://` 深链会唤出已有窗口并跳转（冷启动时先排队，等窗口就绪后再处理）。
- **开机自启**：托盘菜单里可勾选；Mac 通过 `wasOpenedAtLogin`、Windows 通过 `--hidden` 参数识别登录启动，登录启动时只驻留托盘不弹窗。
- **退出**：主窗/客户窗有未保存表单或快速记录有草稿时，退出前询问；正常退出记住当前页面并标记 clean，异常退出后下次启动回到上次页面。
- **恢复**：渲染进程崩溃自动重载（2 分钟内超过 3 次显示崩溃说明页），页面无响应弹“等待/重启”选择，断网显示重试页并自动探测恢复，系统休眠/锁屏时暂停轮询、唤醒后强制恢复并补齐刷新。
- **通知与角标**：到期待办/逾期/新 Inbox 系统通知点击跳到对应页面；Mac Dock 角标与 Windows 任务栏角标（生成 PNG 数字角标）；下载完成后通知，点击在文件夹中定位；Windows 首次收进托盘时提示一次。
- **资源**：窗口隐藏且空闲超过 2 个轮询周期后，后台轮询降频为每 4 个周期一次，仍保留提醒；本轮询有超时控制，不会因网络挂起。
- **诊断**：`logs/desktop.log` 记录关键事件/错误并自动轮转（256KB），每次退出把当次日志写入 `logs/last-run.log`。

尚未做/不在范围：全局截图快捷键和剪贴板监听（截图在记录窗内完成）、系统级“最近打开的文件”菜单（提供最近 10 条下载及打开/定位）、多显示器下客户窗跨屏拖拽后的归属显示（按窗口当前所在屏的可用区域还原）、Windows 实机验收。

## 需要时才打包

在同一份源码的 `desktop/` 下按需选一条。产物在 `desktop/release/`，不会替换已安装的 App。当前配置还列有 Intel Mac，显式限定 arm64。

```bash
# Apple 芯片 Mac 本机试用
npm run pack -- --mac --arm64 --publish never
# Windows 10 x64 试用，NSIS 安装包
npm run dist:win -- --publish never
```

Windows 包要在 Windows 10 上实际安装检查。Mac 上成功生成文件只能证明构建完成。

## 更新和以后上线

- 页面版本提示在 `app/static/app.js`，只在网页端生效（桌面外壳跳过 `/api/version` 比对），点「稍后」收起，点「更新」才重新加载。
- 应用更新在 `src/updater.js`。现有安装版仍会查 GitHub，Mac 读 latest-mac.json，Windows 用 electron-updater。检查与下载都在后台静默进行；下载好之后主窗口底部出现一条「新版 X 已就绪，重启后回到这一页」：「重启更新」立即重启替换，「退出时更新」收起提示，正常退出 App 时自动换上。菜单「检查更新…（当前 1.1.2）」常显版本，就绪后变成「重启并更新到 X…」。本地构建不会自动分发给其他电脑。
- 正式上线前，确定新的更新来源。用有未保存内容的窗口验证推迟、主动更新和重开后的版本。
- 等功能和界面定稿并明确开始上线，再统一合回 main，核对后清理多余分支，只构建 Apple 芯片 Mac 和 Windows 10 x64 两个平台，按项目要求完成发布审查和实机验收。旧 GitHub 测试发布流程不再使用。

## 已知限制

- **Windows 包需要在 Windows 机器上实机验收**：开发机是 macOS，NSIS 安装、快捷方式、`trosa://` 协议唤起、系统通知、任务栏角标和自动更新都还没有在 Windows 上实际跑过。
- Mac 未签名，向其他人分发时对方可能需要手动放行（右键→打开，或 `xattr -dr com.apple.quarantine /Applications/Trosa.app`）。
- Gmail 授权和 WorkBuddy 登录走系统浏览器，需要本机已登录网页版；桌面端把会话 cookie 抄进自己的 cookie 罐，让浏览器完成授权后通过 `trosa://auth-complete` 回到 App。
- 不提供离线模式：桌面端必须能连上服务器才能读写客户资料，断网会显示重试页。
- 记录窗支持单独保存截图。保存时先上传到该客户的文件，再写入沟通记录。若第二步失败，文件仍在，原窗口重试会复用已上传的文件。可在沟通记录中点「查看截图」。
- 打包进 asar 的图标用于运行时（窗口、通知、托盘）；Mac 状态栏模板图目前只提供 1x 的 `trayTemplate.png`，Retina 屏上会由系统放大显示。

## 目录结构

```
desktop/
├── package.json            # 依赖、脚本、electron-builder 打包配置
├── package-lock.json       # npm ci 用
├── build/icons/            # 打包与运行时图标（icon.png / icon.icns / icon.ico / trayTemplate.png）
├── quick-capture/index.html # 记录小窗页面
├── src/
│   ├── main.js             # 主进程入口：窗口、托盘、菜单、全局快捷键、IPC、单实例、深链
│   ├── preload.js          # 预加载脚本：把桌面能力收窄成 window.trosaDesktop 交给页面
│   ├── core.js             # 不依赖 Electron 的纯逻辑：服务器地址、路由解析、通知去重、请求体
│   ├── service.js          # 接口调用（只走窗口自己的 session cookie）：轮询待办 / Inbox / 登录态
│   ├── window-state.js     # 记住主窗口位置 / 大小 / 最大化，显示器变化时回收可见区域
│   ├── downloads.js        # 下载统一落到 ~/Downloads/Trosa，重名自动编号，失败清理半截文件
│   ├── notifier.js         # 主动提醒：到期待办、逾期待办、Inbox 新问题；Dock / 任务栏角标
│   ├── external.js         # 系统浏览器授权流程（Gmail / WorkBuddy）的 cookie 罐与状态管理
│   ├── pins.js             # 固定客户列表：存本地，托盘与「转到」菜单共用
│   ├── inject.js           # 注入网页的脚本：拦授权跳转、拖拽上传、客户独立窗
│   ├── updater.js          # 自动更新：Windows 走 electron-updater，Mac 下载校验解包并退出后原地替换
│   ├── quick-capture.js    # 记录小窗的窗口管理（定位、显示隐藏、失焦收起、忙闲、草稿检测）
│   ├── last-page.js        # 记录上次页面并区分干净/异常退出
│   ├── badge.js            # Windows 任务栏数字角标 PNG 生成
│   ├── diagnostics.js      # 本地诊断日志（轮转、写失败不抛）
│   └── notifier.test.js    # notifier.js 的单测（不会打进安装包）
└── test/
    ├── core.test.js        # core.js 的纯逻辑单测
    ├── service.test.js     # 接口调用的单测（假 session，不联网）
    ├── pins.test.js        # 固定客户存储的单测
    ├── last-page.test.js   # 上次页面恢复的单测
    ├── updater.test.js     # 自动更新的单测：版本比较、manifest 校验、下载校验、解包校验、替换脚本
    ├── badge.test.js       # 角标文字与 PNG 结构的单测
    ├── diagnostics.test.js # 诊断日志轮转的单测
    ├── external.test.js    # 授权 cookie 罐的单测
    ├── downloads.test.js   # 下载并发/取消/历史/打开方式的单测
    ├── e2e.js              # 端到端：主链路（Playwright + 隔离服务）
    └── e2e-desktop.js      # 端到端：拖拽 / 托盘 / 关窗 / 窗口位置 / 开机自启 / 快捷键 / 半屏 / 深链 / 脏退出
```

## 数据落在哪

- **Mac**：`~/Library/Application Support/Trosa Desktop/`
  - `window-state.json`：窗口位置 / 大小 / 最大化，以及各客户独立窗的位置（`customers`）
  - `last-page.json`：上次所在页面及是否干净退出
  - `downloads.json`：最近 10 条下载记录（名称、路径、时间）
  - `logs/desktop.log`：诊断日志（超过 256KB 轮转为 `desktop.log.1`）；`logs/last-run.log` 为上次运行日志
  - `pins.json`：固定的客户（id 与名字），托盘和「转到 → 固定客户」都用它
  - `auth/`：授权 cookie 罐等
  - Electron 的 `Cookies` / `Local Storage` 等会话数据也在这个目录下
- **Windows**：`%APPDATA%\Trosa Desktop\`（同样是窗口位置、登录会话等）
- 目录名刻意不叫 `Trosa`：服务器的部署脚本和日志一直占用 `~/Library/Application Support/Trosa` 与 `%APPDATA%\Trosa`，客户端另开一个目录，互不干扰。想换位置用 `TROSA_DATA_DIR`。
- **下载文件**：默认 `~/Downloads/Trosa/`（Windows 为 `%USERPROFILE%\Downloads\Trosa\`），可用 `TROSA_DOWNLOAD_DIR` 覆盖。
- **应用本身**：Mac 为 `/Applications/Trosa.app`；Windows 默认安装到用户目录（`perMachine: false`，可改安装目录），卸载时保留应用数据（`deleteAppDataOnUninstall: false`）。
