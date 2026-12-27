# 新功能公告与教程真实浏览器验收

验证登录后的未读自动弹窗、客户对话教学演示的 6 个阶段（每步看完点「下一步」才继续，不自动跳走；先显示对话页真实的助手进度行——墨迹图标 + 正在看你的消息 / 已处理完一步，正在想下一步 / 正在写回复 / 正在查客户记录 / 已写好回复，正在想下一步——再给出结果；圆点与步数同步）、多条未读逐条弹出且只标记当前已读、四种关闭路径写入已读、设置页重新打开教程（含邮箱核验旧演示）、动作按钮跳转对话页和 375px 窄屏布局。

## 运行

```bash
.venv/bin/python tools/repro_dev_server.py --app-root . --port 18193 --db-dir <临时目录>/db-whats-new
node tools/repro_whats_new.cjs --url http://127.0.0.1:18193 --label after --out docs/repro/whats-new/workbuddy
```

脚本使用 `browser-extension` 锁定的 Chromium 和隔离的临时 SQLite 数据库；运行前已读记录为空。

## 结果

`workbuddy/report.json` 中 27 项检查全部通过，`pageErrors` 和 `consoleErrors` 为空，退出码 0。截图：

- `01-auto-modal.png`：登录进入 /today 后自动弹出「客户对话能帮你查客户了」公告，演示停在登录阶段。
- `01a-demo-working.png`：点「下一步」进入「发官网做背调找联系人」阶段，对话页显示真实的助手进度行（墨迹图标 +「正在写回复」），「下一步」按钮在结果出来前禁用。
- `01b-demo-phase.png`：同一阶段的结果：助手回答 +「AI 建议」新联系人卡片（姓名、职位、邮箱、电话、LinkedIn）和「保存联系人 / 忽略」。
- `01c-demo-phase-2.png`：聊客户进度（问「这家最近聊到哪了」）。
- `01c-demo-phase-3.png`：在「和助手说」里问「最近有什么值得跟进的」。
- `01c-demo-phase-4.png`：建待办（说「下周三提醒我跟进样品测试结果」，给「AI 建议」创建待办卡片和「创建待办」）。
- `01c-demo-phase-5.png`：让它写一封跟进邮件草稿（邮件草稿卡片、复制正文 / 复制整封、已复制正文提示，最后一步按钮变成「再看一遍」）。
- `02-after-reload.png`：点「知道了」并刷新后不再弹出。
- `03-settings-history.png`：设置页「个人偏好」分区 →「新功能与教程」，列出两条历史更新。
- `04-reopened-tutorial.png`：点击历史记录重新打开邮箱核验教程，四档结果演示仍保留。
- `05-action-dialogue.png`：点次按钮「去对话页登录」跳到对话页。
- `06-mobile-375.png`：375px 宽度下弹窗不溢出。

`after/` 保留 2026-12-17 邮箱核验公告首次上线时的 15 项验收证据。
