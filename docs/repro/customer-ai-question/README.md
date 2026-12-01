# 客户对话里的追问被旧的跟进规则抢先答成“找不到客户”

## 现象

hamid 在客户详情点气泡进入该客户的固定对话，问「这个客户有什么最新的进展，有什么可以跟进的点吗」。
页面立刻回「没有找到「这个客户有什么最新的进展，有什么」这位客户。换个名字、拼音或者邮箱再试试？」，
对话被改回“等你回答”，客户助手（sela）没有机会回答。

## 根因

Inbox 的人工回复接口（`/api/inbox/threads/<id>/reply`）在写入消息后，无条件调用
`app.py` 的 `_ask_customer_answer`。这是 11 月 8 日加的旧规则助手，只认识
「是不是该跟进了」这类问句，把句子截到「跟进」两个字前面当客户名去查，查不到就回
`ask_customer.not_found()`，并把对话置为 `awaiting='human'`。

客户固定对话（`customer:<id>`）是后来（11 月 30 日）做的，走同一个回复接口，
所以追问只要带「跟进 / 最近 / 吗」这类词，就会先被旧规则吃掉，客户受限助手再也接不到。
原来的浏览器验收脚本发的是陈述句，不触发旧规则，所以测试一直是通过的。

## 修复

`_ask_customer_answer` 遇到 `customer:` 线程直接返回，把追问留给客户受限助手。
普通「和 sela 说」对话里的追问行为不变。

## 证据

- `before/report.json`：修复前退出码 20，两条检查失败（旧规则回复了“没有找到”，awaiting=human）。
- `after/report.json`：修复后退出码 0，追问留在对话里，awaiting=sela，等客户助手回答。
- `01-question-in-customer-dialogue.png`：修复后在客户固定对话里发出的追问。
- 回归测试：`tests/test_ask_customer.py::test_customer_dialogue_question_goes_to_the_customer_assistant`。
