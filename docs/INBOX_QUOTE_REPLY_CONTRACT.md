# Inbox 回复请求的 `quote` 字段（向前兼容的附加字段）

`POST /api/inbox/threads/{id}/reply` 与 `/resume` 请求体新增可选字段 `quote`，用于「引用回复」：
人在一条消息里选中一句话再回答时，把这段原话随回复一起送给助手，助手就知道人答的是哪一句。

```json
{
  "text": "那就压在这几天前回，先给个大概价。",
  "seen_revision": 2,
  "quote": {
    "text": "12 月 25-27 和 1 月 1 日关门，1 月 4 日才重开",
    "author": "助手",
    "message_id": "9f58bd03-8cdb-4f44-9185-c4fabe15a56c"
  }
}
```

- `quote` 可以是一段，也可以是好几段的数组（最多 8 段）；前端选了两段以上就发数组：

  ```json
  "quote": [
    {"text": "这几句报价先压着", "author": "助手"},
    {"text": "北美的先不用管。", "author": "你说"}
  ]
  ```

- 每一段 `quote.text` 必填，1–500 字；`author` 可选，1–40 字（界面给的出处：「助手」「你说」「系统」）；
  `message_id` 可选，必须是 UUID，指向被引用的那条消息。
- 一段时 `hints.quote` 存对象（与上一版一致，老读取方不用改），多段时存数组；前端两种都认。
- 服务端校验后把 `quote` 存进这条人事消息的 `hints.quote`，其余沿用 `message.hints`
  「其他注解保持自由格式」的约定，不改表结构、不改必填字段。
- 老客户端不发这个字段，行为完全不变；不认这个字段的一侧读到多余字段也应忽略。
- 每段摘录最长 500 字、出处最长 40 字；空数组、超过 8 段、任一段 `message_id` 非法或任一段为空都返回
  `invalid_request`，整条回复不落盘。

## 与冻结合同的关系

- 这个字段是 Trosa 接受的**额外来字段**：只有 Trosa 的对话页会发，sela 从不发送；
  旧客户端不发时行为完全不变。
- 上游合同（`tests/fixtures/inbox_contract/schemas/`，sela 的逐字副本）**不为此改动**：
  `threads-reply-request.schema.json` 的 `additionalProperties: false` 仍表示「合同内的请求
  形状」，而 `message.schema.json` 的 `hints` 本来就允许自由注解，所以 `hints.quote`
  存下来不违反合同，回包校验也不需要新字段。
- 如果以后要把 `quote` 升为正式合同字段，按副本 README 的同步规则先改 sela 源再同步副本。

Trosa 侧实现（`inbox_dialogue.reply_human` / `resume_thread`）与真实浏览器证据
（`docs/repro/inbox-quote-reply/`、多段引用见 `docs/repro/inbox-multi-quote/`）都已在 Trosa 仓库。Sela 侧只需确认它按整条对话读取，
`hints.quote` 已经随 thread JSON 到达 agent；不要求 sela 做任何特殊处理。
