# 新对话（和助手说）：显示 WorkBuddy 模型栏，去掉内部文案

## 结论

隔离 Trosa 开发服务 + 合成 WorkBuddy 网关，在真实 Chromium 中打开 Inbox 新对话、切换模型、发出记录并写入一条助手回复；**9 项检查通过**，退出码 0。

修复前同一个脚本退出 20：新对话标题是「和 Scout 说」、输入框带编造的客户例子、上方读数栏没有 WorkBuddy 账号和模型选择。

## 根因

- `dialogueNeedsWorkbuddy()` 只在固定客户对话上返回 true；新对话（`dialogueNoteMode`）和 `note:` 线程既没有加载 `/api/workbuddy/status`，上方读数栏的 `renderDialogueWorkbuddySlot()` 也明确跳过新对话。
- Sela 的 Inbox 运行器只对客户作用域调用模型线路接口，`note:` 线程一直走默认线路。
- 新对话页、对话消息署名、入口按钮和默认线程标题里保留了内部代号 Scout；输入框占位写了一句具体客户例子。

## 修复点

- 前端把新对话和 `note:` 线程纳入 WorkBuddy：打开新对话时读取账号状态，读数栏显示账号、积分和模型下拉；未登录时只显示「登录 WorkBuddy」并收起输入框；切换模型后新对话和发出的 `note:` 线程都保持同一模型栏。
- Sela 运行器对 `note:` 线程也读取线程所属成员的 WorkBuddy 模型线路；成员不能代发邮件时去掉 `outreach_now` 等发信能力并写明限制（Hamid 保留发送权限）。
- 新对话文案改成「和助手说」和业务语言，输入框占位清空；消息署名、按钮提示、发送提示、默认线程标题和客户归档提示里的 Scout 都换成用户能懂的「助手」/「自动开发」。

## 证据

- `before/report.json`：修复前退出 20，标题/占位/模型栏三项失败。
- `after/report.json`：修复后退出 0，9 项全部通过。
- `after/01-note-mode-model-bar.png`：新对话上方显示 WorkBuddy · Hamid WB、积分和模型选择，标题「和助手说」。
- `after/02-note-thread-assistant-reply.png`：发出后的 `note:` 线程仍显示模型栏，助手署名「助手」。

## 运行方式

```bash
# 隔离服务（db-dir 为临时目录）
python3 tools/repro_dev_server.py --app-root . --port 18197 --db-dir /tmp/trosa-note-db
node tools/repro_inbox_note.cjs --url http://127.0.0.1:18197 --db-dir /tmp/trosa-note-db \
  --label after --out docs/repro/inbox-note-workbuddy/after
```

脚本会往 `--db-dir` 写入合成 WorkBuddy 网关配置和 hamid 的已绑定状态，不连接正式服务器或正式数据。
