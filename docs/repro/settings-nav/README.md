# 设置页导航高亮与滚动跟随：真实浏览器证据（2026-12-18）

对照 [`docs/2026-11-30-ui-ux-audit.md`](../../2026-11-30-ui-ux-audit.md) 的 S2。使用隔离本地服务（`tools/repro_dev_server.py`）和临时 SQLite，没有连接正式库或正式数据。

## 结论

| 运行 | 命令 | 退出码 | 通过项 |
|---|---|---|---|
| 修复前（`git archive HEAD`） | `node tools/repro_settings_nav.cjs --url http://127.0.0.1:18240 --label before --out docs/repro/settings-nav/before` | **20**（缺陷存在） | 4/8 |
| 修复后（本分支） | `node tools/repro_settings_nav.cjs --url http://127.0.0.1:18241 --label after --out docs/repro/settings-nav/after` | **0**（全部通过） | 8/8 |

修复前通过的是「9 个入口都在」「逐个点击都能滚到分区并高亮」「手动滚到各分区高亮跟着走」「重新打开模块恢复入口」；说明 11-30 的审计修复已经让点击跳转能用。失败项与修复后通过的项：

- **普通成员高亮跑到隐藏项**：`pickActive` 遍历的是初始化时取到的全部 9 个分区（含 `display:none` 的团队成员卡片），隐藏卡片的 `getBoundingClientRect().top` 是 0，始终满足 `top - 200 <= 0`，于是普通成员（如 amy）在页首、点完「账户与界面」再滚动 1px 后，高亮落到隐藏的「团队成员」按钮上，左侧看不到任何高亮。修复后只统计可见分区，高亮始终落在可见入口。
- **到底部的三个分区高亮被改写**：服务器 / 系统健康 / 系统信息都在页面底部停住，旧代码在到底时一律高亮最后一个「系统信息」；点击「服务器」或「系统健康」只靠 1.4 秒锁维持，锁过期后任何滚动事件都把它改成「系统信息」。修复后按每个分区停靠后应到的滚动位置计算，同一位置取排在前面的分区；点击到底的三个入口各自记住被点项，且只在页面仍停在目标位置时生效。
- **关闭模块后留下死入口**：在「账户与界面」关掉「导入 Excel」并保存，卡片隐藏了但左侧「导入与恢复」入口还在，点了没反应。修复后保存偏好时同步刷新导航，入口随卡片隐藏，重新打开模块后恢复。
- **减少动效时仍做平滑滚动**：系统开启“减少动效”时点击「系统信息」，60ms 后只滚到 44px，说明仍在动画。修复后直接跳到目标。

## 根因与修复点

- `app/static/app.js` 设置导航段：
  - 新增 `isSettingsSectionVisible` / `visibleSettingsSections`：隐藏属性、`display:none`、`module-hidden` 的分区不计入高亮与入口显示。
  - 新增 `settingsSectionParkOffset`：从计算样式读 `scroll-padding-top`（现为 72px）+ 卡片 `scroll-margin-top`（现为 96px）作为停靠偏移，不再写死 200px 的经验阈值。
  - `settingsSectionScrollTarget`：每个分区停靠后应到的 `scrollY`（`min(max(top - 偏移, 0), 最大滚动)`）。
  - `pickActiveSettingsSection`：当前分区 = 停靠位置已被页面到达的最后一个可见分区；同为到底的分区取排在前面的；点击到底分区时用 `_settingsPinnedSection` / `_settingsPinnedArrived` 记住被点项，只在页面仍停在目标位置时优先显示它。
  - `scrollToSettingsSection`：忽略隐藏分区；把 `_motionReduced` 也纳入减少动效判断。
  - `applyUserPreferences`：应用偏好后调用 `initSettingsSectionNav()`，让可选模块的开关同步到左侧入口。
- 不改接口、数据、设置项、布局和导航项；`app/static/index.html` 与样式表未动。

## 证据

`before/report.json`、`after/report.json` 记录每项检查的期望值和实际测量；截图：

- `01-desktop-ai.png`：1440×900 管理员点「AI 接口」，AI 卡片停在顶部留白下方，左侧该项高亮。
- `02-desktop-bottom-health.png`：页面到底后点「系统健康」，高亮在「系统健康」而不是「系统信息」。
- `03-member-personal.png`：普通成员点「账户与界面」后再滚动，高亮落在可见入口，不出现隐藏的「团队成员」。
