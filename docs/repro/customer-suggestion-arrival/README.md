# 客户对话确认卡晚到时不出现

**现象**（2026-12-28 用户截图）：sela 写了一条「我提一条长期记忆的卡片给你确认」的回复，但卡片一直没有出现在回复下面，直到手动切换对话或刷新页面才看到。

**根因**：sela 一条回复分两次调用写——先 `thread_post` 写正文，再 `suggest` 建卡片（两次之间约 1–3 秒）。页面这边的轮询只覆盖「等助手回话」这一段时间：正文一到，线程回到「等你」，轮询刷一次就停。这次刷新取到的卡片还是空的；之后不再有人取，卡片就留在服务端看不见。卡片本身、确认和存档都正常（`docs/repro/customer-ai/` 已覆盖）。

**修复**：正文出现后（`dialogueProgressLeave` 的刷新完成时）留 20 秒补查窗口，每 1 秒取一次该对话的卡片；取到新的就重绘，取到（或窗口结束）就停。刷新自己的重绘会停掉所有轮询，所以补查必须在刷新完成之后才开始。

## 复现（真实浏览器）

```bash
# 隔离服务（SQLite，事务内只写临时库）
.venv/bin/python tools/repro_dev_server.py --app-root . --port 18198 --db-dir <临时目录>/db
node tools/repro_customer_suggestion_arrival.cjs --url http://127.0.0.1:18198 --label before --out docs/repro/customer-suggestion-arrival/before
node tools/repro_customer_suggestion_arrival.cjs --url http://127.0.0.1:18198 --label after --out docs/repro/customer-suggestion-arrival/after
```

脚本按真实时序走：页面打开客户对话并等助手回话 → 写入 AI 回复 → 等页面自己显示这条回复 → 800ms 后建立两张卡（记忆 + 待办）→ 不再动页面，9 秒后检查卡片是否自己出现。`CARD_DELAY` 可调卡片延迟。

- 修复前：`cards-appear-without-manual-refresh` 失败（`cards: 0`），延迟 800ms / 2500ms 都一样。
- 修复后：6/6 通过；卡片延迟 2500ms、3000ms 也通过。
- 两种版本都检查「正在写的回信还在框里」：卡片到达时的重绘不会冲掉输入。
- 两种版本下「手动刷新后卡片可见」都通过，说明数据链路没问题，问题只在时序。

截图：`before/01-after-ai-reply.png`（回复有、卡片没有）、`after/01-after-ai-reply.png`（卡片自己出现）。
