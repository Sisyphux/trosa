# 引用回复：选中对话里的一句话，接着那句回答

## 现象

在对话页读到助手一段话，想针对其中一句回答（「这笔压在这几天前回」指的是哪句？），只能重打一遍
「你说某某那句」，或者让助手从整段里猜。消息里的字只能被浏览器复制，没有让这句话跟着回复一起
发出去的入口。修复前（`before/`）选中消息文字，界面上没有任何按钮；回复请求体也没有
`quote` 字段；发出去的消息只显示自己写的那行字。

## 修复

在已有能力上做，不加表、不改契约必填字段：

1. **选中即引用**——在消息正文里拖选/双击/键盘选字，松手后这段话就直接挂到回复框上方
   （`app-dialogue.js` 的 `dialogueQuotePick`，由 `mouseup` / `keyup` 触发）。不用再点按钮，
   鼠标拖着选字时也不会抢占焦点。
2. **引用挂在回复框上方**——这段原话以一条细竖线加出处（「助手」/「你说」/「系统」）
   的形式挂在「答」输入框上方，可「×」取消。引用随草稿按对话保存，切到别的对话不会串。
   「和 sela 说」没有历史消息，不提供引用。
3. **随回复交给助手**——发送时请求体带 `quote: {text, author?, message_id?}`；后端
   `inbox_dialogue.reply_human` / `resume_thread` 校验后存进人事消息的 `hints.quote`（契约
   中 `message.hints` 允许的自由注解），sela 读到的整条对话里就能看到人答的是哪一句。
   归档对话走 `/resume` 也一样带引用。
4. **发出去的消息保留原话**——这一条回复里，被引用的句子以小一号、带竖线的形式放在正文上方，
   让日后回看也知道当时答的是哪句。引用用掉即收起。

边界：摘录最长 500 字、出处最长 40 字，`message_id` 若有必须是 UUID，否则返回
`invalid_request`，不落盘。截断按字符（码点）算，不会把 emoji 切成半个；后端也拒绝
存不进去的半个代理字符（报 `invalid_request`，不会在写库时变成 500）。只有在真的消息
正文（`.dialogue-msg-text`）里选字才算引用，草稿卡片的输入框、AI 建议区里选字不挂引用。
确认发送草稿卡片时，挂着的引用会一起收起，不会留到之后某条无关回复上。

## 证据

- `before/report.json`：修复前退出码 **20**，5/11 项通过。`quote-appears-on-selection`、
  `reply-carries-quote`、`stored-quote-on-message`、`sent-message-shows-quote`、
  `quote-can-be-cancelled`、`quote-appears-on-touch-selection` 失败。`before/01-selection.png`
  选区在消息上，回复框上方是空的。
- `after/report.json`：修复后退出码 **0**，11/11 项通过。请求体带
  `{"text":"…","author":"助手","message_id":"…"}`，存下来的这条人消息带 `hints.quote`，
  界面显示被引用的原话，发出后引用收起，点「×」能取消。
  `after/01-selection.png` 是选中文字后回复框上方已经挂上的引用，
  `after/02-quoted-composer.png` 是填好回复时引用仍挂在输入框上方，
  `after/03-sent-with-quote.png` 是发出去的消息里保留的原话，
  `after/04-touch-selection.png` 是 390 宽手机视口下松手后挂上的引用（不横向溢出）。
- 脚本：`tools/repro_inbox_quote_reply.cjs`（隔离开发服务 + 临时库 + 虚构对话
  `Sawers：等你回复`，不碰正式数据）。

## 回归测试

- `tests/test_inbox_dialogue.py`：`reply_human` 带合法 quote 时存进 `hints.quote` 且同
  idempotency key 重放不重复；超长摘录、超长出处、非法 `message_id`、非对象、半个代理
  字符返回 `invalid_request` 且不落盘；`resume_thread` 同样保留引用。
- `tests/support/dialogue_render_check.cjs`：挂上引用后回复框上方出现引用块（出处和摘录）；
  发送请求带 `quote`；发出去的消息显示原话；发出后引用收起；取消后下一条请求不带 `quote`；
  引用跟着草稿切走再切回还在，另一条对话不显示；长摘录按字符截断不留半个 emoji。

## 未覆盖 / 说明

- jsdom 没有真实选区，挂引用的入口（松手后取选区）只在真实浏览器脚本里覆盖；jsdom 直接调
  `setDialogueQuote()` 断言引用块、请求体、草稿和清空，点「×」的完整点击路径也在真实浏览器脚本里。
- 手机上长按选字由 `touchend` 触发，脚本里用「选区 + 合成 touchend 事件」在 390×844 视口验证
  挂上引用且不横向溢出；真机上的长按手势、拖两个选字手柄没有实测。
- 只连本机隔离服务与临时 SQLite 库，未连正式服务器、未动正式数据。
