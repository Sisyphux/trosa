# Inbox 回复发出后，输入框还留着上一条文字

## 现象

在 Inbox 对话页的「答」输入框打一句话点发送，消息发出去、对话变成「处理中」后，输入框里仍然显示
刚才那一整段文字（只是变灰不可编辑）；刷新对话、切到别的对话再切回来，这段已经发出去的话还会
被当成草稿带回来。连续发第二条时，上一条又会回来。用户以为没发出去，容易重复发送或误改。

## 根因

`app/static/app.js` 的草稿逻辑：

1. `submitDialogueReply()` 成功后调用 `dialogueClearDraft(threadId)`，只清了内存里的
   `dialogueDraft` 和 `dialogueDrafts`，没有清 textarea 本身的 `value`。
2. 紧接着 `loadDialogue({quiet:true})` → `selectDialogueThread()` 一进来就执行
   `captureDialogueDraftFromInput()`：它把**还留在 textarea 里的旧文字**读回 `dialogueDraft`
   并 `dialogueStoreDraft()` 存成草稿，随后重绘输入框，旧文字就又显示出来。
3. 同一条「从输入框收回草稿」还会在助手回话后的重绘、后台刷新、切换对话时触发，所以旧文字
   会一直粘在框里，甚至变成这条对话的草稿。
4. 「和 sela 说」的 `submitDialogueNote()` 先退出 note 模式再清草稿，清的时候当前草稿键已经
   不是 `'note'`，没清到 `dialogueDraft`，发出去后文字也可能残留。

## 修复

只改 `app/static/app.js` 草稿三处：

1. `dialogueClearDraft(key)`：如果清的是当前对话（`dialogueCurrentDraftKey() === key`），
   除了清 `dialogueDraft` / `dialogueAttachments`，**同时把 `#dialogueReplyInput` 的 value
   置空**。这样发送成功后 textarea 立刻是空的，后续 `captureDialogueDraftFromInput()` 读到的
   也是空，旧文字再也回不来，也不会被存成草稿。
2. `submitDialogueNote()`：先 `dialogueClearDraft('note')`（趁还在 note 模式下，键匹配、输入框
   清空）再退出 note 模式，顺序调整。
3. 草稿功能不变：没发出去的字照旧经 `dialogueDraftChanged` / `captureDialogueDraftFromInput`
   按对话保存、切走再回来还在；发送失败（冲突、网络错误）不清草稿，输入框保留原文可重发。

## 证据

- `before/report.json`：修复前退出码 20，4/8 项通过。发送后输入框仍为原文字符串；回话刷新后、
  切走再切回后（草稿恢复出来）都是原文字符串。`before/01-after-reply.png` 能看到「已收到」
  提示旁边输入框里还留着整段回复。
- `after/report.json`：修复后退出码 0，8/8 项通过。发送后立刻为空、刷新后仍为空、连续发第二条
  为空、切回不冒出已发文字；「和 sela 说」发出后也清空。同时验证没发出去的草稿切走再回来还在，
  切到别的对话不显示这条的草稿。`after/01-after-reply.png` 输入框为空。
- 脚本：`tools/repro_inbox_reply_clear.cjs`（隔离开发服务 + 临时库 + 虚构测试对话）。
- 回归测试：`tests/support/dialogue_render_check.cjs` 增加「发送后输入框立刻清空」「归档对话
  重新打开后清空」「和 sela 说发出去清空且旧字不落进旁边对话」断言（修复前该断言失败）；
  `tools/dialogue_browser_acceptance.js` 在第一条回复发出后检查输入框为空。

## 未覆盖 / 说明

- 只验证了桌面宽度（1440×900）的隔离开发环境；未连正式服务器、未动正式数据。
