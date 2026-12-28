# Trosa 桌面客户端

把 Trosa（网页版 <https://app.trosa.space>）套进一个原生窗口，给团队内部在 Mac / Windows 上用：持久登录、系统通知与角标、托盘常驻、全局快捷键记录、客户独立窗口、固定客户、附件落本地。

**为什么不改网页**：网页和后端是唯一事实源，业务规则、页面、接口都在那里。桌面端只负责“把网页放进一个可靠的窗口”，不改写网页，也不做本地数据库 / 离线同步；网页更新了，桌面端自然就是新的。桌面端只在网页里注入一小段脚本（`src/inject.js`），用于拦截需要走系统浏览器的授权流程和拖拽上传。

## 本地开发

依赖：Node.js 22+（Electron 45 要求 Node 22.12+）。

```bash
cd desktop
npm install
npm start        # 打开应用（默认连 https://app.trosa.space）
npm run dev      # 同上，带 TROSA_DEBUG=1：输出日志并在“查看”菜单里放开开发者工具
npm test         # 纯逻辑单测（node:test，不需要启动 Electron）
```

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

## 打包

打包配置写在 `package.json` 的 `build` 段（electron-builder 26.x）。

```bash
cd desktop
npm run dist:mac   # macOS：dmg + zip，架构跟当前机器（arm64 机器只出 arm64），产物在 desktop/release/
npm run dist:win   # Windows：nsis x64（本机是 macOS 时能出包但没实机验收，以 CI 为准）
npm run dist       # mac + win 一起出（仅本机可跨平台时用；Windows 包以 CI 为准）
npm run pack       # 只生成免安装目录（--dir），调试用
```

要在一台机器上出双架构 Mac 包，显式加 `--arm64 --x64`（CI 就是这么跑的）：

```bash
npx electron-builder --mac dmg zip --arm64 --x64
```

产物命名：`Trosa-<version>-<os>-<arch>.<ext>`，输出到 `desktop/release/`（已在 `.gitignore` 忽略）。

打包要点：

- 图标在 `desktop/build/icons/`：`icon.png`（1024，运行时用）、`icon.icns`（Mac）、`icon.ico`（Win）、`trayTemplate.png`（Mac 状态栏模板图）。`build/**/*` 会被打进 asar，主进程运行时从 asar 内读取 `build/icons/icon.png` 和 `trayTemplate.png`。
- Mac 不签名、不公证（没有 Apple 开发者账号）：`mac.identity: "-"`（显式要求 adhoc 签名，包内会有完整 `_CodeSignature`，否则 `codesign --verify --strict` 会报 `code has no resources but signature indicates they must be present`）、`hardenedRuntime: false`、`gatekeeperAssess: false`。CI 里必须带 `CSC_IDENTITY_AUTO_DISCOVERY=false`。
- Windows 用 NSIS 安装包，发布到 GitHub Releases（`Sisyphux/trosa`），由 `electron-updater` 静默自动更新；Mac 由 `src/updater.js` 读 `latest-mac.json` 下载 zip、校验 sha256、解包替换 App。
- 自定义协议 `trosa://`（例如 `trosa://customer/12`、`trosa://page/inbox`）在 `build.protocols` 注册；打包后主进程才调用 `app.setAsDefaultProtocolClient('trosa')`，开发模式不抢协议。
- `npmRebuild: false`：没有原生模块，省 CI 时间。

## 发布流程

CI 工作流：`.github/workflows/desktop.yml`，两个 job 并行（`mac` / `win`）。

1. 改完代码、确认版本号（`desktop/package.json` 的 `version`）。
2. 打 tag 并推送：

   ```bash
   git tag v1.0.0
   git push origin v1.0.0
   ```

3. 到 GitHub 仓库 `Sisyphux/trosa` 的 **Actions** 页等 `Desktop Build` 跑完（`mac` 与 `win` 同时构建）。
4. 到 **Releases** 页下载安装包：
   - Mac：`Trosa-1.1.0-mac-arm64.dmg` / `Trosa-1.1.0-mac-x64.dmg`（另有同名 `.zip` 与 `latest-mac.json`，自动更新用）
   - Windows：`Trosa-1.1.0-win-x64.exe`（以及 `latest.yml` / `.blockmap`，自动更新用）

也可以手动触发：Actions 页选 `Desktop Build` → `Run workflow`；勾选 `dry_run` 时只构建并上传 workflow artifact，不创建/更新 Release。发布步骤只在 `v*` tag 上执行。

安装与更新说明：

- **Mac 未签名、未公证**：首次打开会被 Gatekeeper 拦。右键 App → **打开** → 再点“打开”，以后就能正常双击。如果是从网上下载、连右键打开都被拦，执行：

  ```bash
  xattr -dr com.apple.quarantine /Applications/Trosa.app
  ```

  系统若提示“已损坏，无法打开”，也是未签名导致，用上面这条命令解决即可。
- **软件内自动更新**：安装后后台按 6 小时间隔检查 GitHub Releases 的最新版本（Mac 读 `latest-mac.json`，Windows 读 `latest.yml`），有新版本静默下载并校验，下载完成后弹出“更新已就绪”提示，点“立即重启更新”马上替换并重启；不点的话，下次正常退出时自动替换、下次打开就是新版。也可以随时在菜单/托盘或设置 → 桌面端点“检查更新…”。
  - Mac 更新流程：按当前架构下载 `Trosa-<version>-mac-<arch>.zip` → 校验大小与 sha256 → `ditto` 解包 → `plutil` 核对版本与 bundle id（`space.trosa.desktop`）→ `codesign --verify --deep --strict` → 退出后用 detached 脚本把旧 App 移到隐藏备份、新 App 移到原位置、清 quarantine、失败回滚。
  - 如果 App 运行在只读位置（`/Volumes/`、App Translocation、父目录不可写），不能原地替换，会提示并打开 GitHub Releases 页手动下载 dmg。
  - Windows 走 `electron-updater`，下载完成同样支持“立即重启更新”和退出时安装。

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
