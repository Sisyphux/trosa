# UI 审计修复：真实浏览器证据（2026-11-30）

对照 [`docs/2026-11-30-ui-ux-audit.md`](../../2026-11-30-ui-ux-audit.md) 的修复项。使用隔离本地服务和临时 SQLite（`tools/repro_dev_server.py` + `tools/repro_seed_ui_audit.py`），没有连接正式库。

## 结论

| 运行 | 命令 | 退出码 | 通过项 |
|---|---|---|---|
| 修复前（`git archive HEAD`） | `node tools/repro_ui_audit_fix.cjs --url http://127.0.0.1:18232 --label before --out docs/repro/ui-audit-fix/before` | **20**（缺陷存在） | 5/18 |
| 修复后（本分支） | `node tools/repro_ui_audit_fix.cjs --url http://127.0.0.1:18191 --label after --out docs/repro/ui-audit-fix/after` | **0**（全部通过） | 18/18 |

修复前失败项与审计一致：设置导航不滚动且不高亮、上传/沟通方向没有程序化名称、日期显示 `11/30/2026`、两个实心“保存设置”、点击目标 33×19 / 34×34、报过价 4.04:1、`等级 · 角色` 仍在资料里、页面没有 h1、Inbox 卡片标题是“待回复消息 N”、键位说明占页面、手机空状态只有一行。

## 根因与修复点

- **设置导航**：按钮的 `data-settings-target`（`personal` 等）与分区元素 id（`settings-section-personal`、`aiIntegrationSettingsCard`）不一致，`scrollToSettingsSection` 用 `getElementById(id)` 必然取不到；滚动高亮又拿元素 id 去比 target。改为统一按 `data-settings-section` 查找；高亮按同一键比较，并给程序化滚动加 1.4 秒锁，避免滚动过程把刚点的项改掉。隐藏分区（非管理员的团队成员）不再留死入口。
- **表单名称**：记录沟通里的文件输入、沟通方向、加入周报补 `aria-label`；添加客户、客户资料、联系人、批量邮箱等静态标签补 `for`；可编辑区域补 `aria-label`。
- **点击目标**：只加 `min-width/min-height` 与居中，不改字号和间距；桌面 36px，`pointer: coarse` 44px。
- **保存设置**：删除底部重复的实心按钮，保留卡片顶部一个。
- **日期**：原生 `input[type=date]` 按浏览器界面语言显示，`lang` 无效。给每个日期输入盖一层“2026年11月30日”中文文字，聚焦编辑时让出原生控件；值仍是 ISO，读写不变。
- **对比度**：`报过价` 文字 `#8a6a35 → #7a5c2b`（同色系，4.04:1 → 4.99:1），底色不变。
- **手机 Inbox 空状态**：窄屏使用带插画、说明和一个“去看今天要跟进的客户”动作的空状态；桌面侧栏保持紧凑文字。
- **标题层级**：每个页面加当前页 `h1`（视觉不变，`sr-only`）；两个 Inbox 的 h1 分别是“Inbox 对话”“Inbox 其他事项”。
- **退役概念**：客户资料视图不再渲染“等级 · 角色”行；等级数据仍保留，编辑表单和历史字段未动。
- **Inbox 卡片**：标题改为“客户名 · 待判断事项”，去掉队列标签和末尾计数；键位说明收进列表/空白面板的 `title`，页面不再显示整行键位。
- **系统性债务**：`--dl-focus`、`--dl-gold-ink` 不再使用第二套红色（改为墨色/`ink-3`）；`2147483000/2147483200` 收回到 30/10001；删除退役 Newpool 标记、`#pageActionSwitcher` 死绑定和已无入口的等级快捷编辑函数；`growDialogueReply` 每次击键只读一次 `scrollHeight`。
- **样式收敛未做**：6 个样式表合并成单一 Swiss 源文件需要从计算样式逐页重建并逐像素比对，风险高于本轮可验证范围；保留旧层不动，避免“看起来改了、实际层叠变了”。这一项单独说明，未硬改。

## 证据

`before/` 与 `after/` 各有 `report.json` 和 1440×900 / 390×844 截图：今天、Inbox 两个标签、客户列表、客户工作区、资料、设置、记录沟通、手机空状态、加载失败。

## 复现

```bash
.venv/bin/python tools/repro_dev_server.py --app-root . --port 18191 --db-dir /tmp/trosa-ui-audit/db
.venv/bin/python tools/repro_seed_ui_audit.py --db-dir /tmp/trosa-ui-audit/db
node tools/repro_ui_audit_fix.cjs --url http://127.0.0.1:18191 --label after --out docs/repro/ui-audit-fix/after
```
