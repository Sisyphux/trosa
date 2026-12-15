# 「客户回信了」对话里回复一句，被旧的催跟进规则答成“找不到客户”

## 现象

在 Sela 交接下来的「某公司：客户回信了」对话（subject `prospect:<source_id>`）底部回复
「发一下我们的目录如何很简单问一下需求就行，不要超过五十次」，页面立刻多出一条助手消息：
「没有找到「发一下我们的目录」这位客户。换个名字、拼音或者邮箱再试试？」，对话被改回「等你回答」，
Sela 没收到这句话。

## 根因

`app.py` 的 `_ask_customer_answer` 只在 `customer:` 客户固定对话上放过，其他对话在每次人工回复后
都交给旧的规则助手。`ask_customer.parse_question` 用「如何 / 最近 / 怎么样 / 跟进」等词判断是不是
在问某位客户该不该跟进，把句子截到「如何」前面当作客户名（得到「发一下我们的目录」），查不到就回
「没有找到」。所以任何带这些词、又是 60 字以内的普通回复，只要落在非 `customer:` 的对话里，
都可能被抢答。

## 修复

1. `app.py` `_ask_customer_answer`：旧规则助手只在人自己开的「和 sela 说」对话（`note:` 前缀）里回答，
   客户回信（`prospect:`）、系统通知等对话的回复直接留给 Sela。
2. `ask_customer.parse_question`：「如何 / 怎么样 / 最近」只有出现在句末或带问号时才当问句；
   「过」只有作为“过两天”这类推迟说法时才触发推迟，不再匹配句子中间的「超过」等字。
3. `inbox_dialogue.is_note_subject`：判断 `note:` 线程的小工具。

## 证据

- `before/report.json`：修复前退出码 20，3/6 项通过。回复后对话变成 `["sela","human","sela"]`，
  `awaiting=human`，页面上出现「没有找到「发一下我们的目录」这位客户」。
- `after/report.json`：修复后退出码 0，6/6 项通过。回复后 `["sela","human"]`、`awaiting=sela`、
  页面没有「没有找到」；「和 sela 说」里问「不存在的某某公司是不是该跟进了？」仍然当场回答。
- 脚本：`tools/repro_inbox_reply_not_customer.cjs`（隔离开发服务，只用虚构线程）。
- 回归测试：`tests/test_ask_customer.py::test_reply_in_sela_prospect_thread_is_not_taken_as_customer_name`、
  `test_note_thread_still_answers_followup_questions`、`ParseTest.test_notes_are_left_alone`。
