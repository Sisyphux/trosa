# 客户固定对话恢复归档

- 日期：2026-12-15
- 修复前基线：`37cf9f77`（`git archive` 导出到临时目录运行，不改动工作区）
- 复现脚本：[`tools/repro_customer_dialogue_archive.cjs`](../../../tools/repro_customer_dialogue_archive.cjs)；运行方法见 [`docs/REAL_BROWSER_REPRO.md`](../../REAL_BROWSER_REPRO.md)

## 结果

| 运行 | 结果 | 退出码 |
| --- | --- | --- |
| `before/`（修复前） | 2 / 3 项通过，归档按钮缺失缺陷复现 | 20 |
| `after/`（修复后） | 11 / 11 项通过 | 0 |

修复前从客户详情打开的固定对话右上角只有「记忆」，没有「归档」。现在点「归档」不弹确认框，留在原对话显示「已归档」，toast 带「撤销」，列表行进「已归档」分组且该组不显示条数；点「撤销」回到「等你回复」；在对话搜索框输入公司名能找回已归档的对话；从客户详情重新打开仍是同一个 thread，状态回到等你回复。

2026-12-17 更新：归档改为直接在对话内完成、可撤销，并支持搜索已归档对话；`after/` 用新脚本重新生成，`before/` 保留旧基线证据。

## 根因

[`app/static/app.js`](../../../app/static/app.js) 的 `renderDialogueThreadHtml` 用 `closed || customerThread ? ''` 把所有 `customer:<id>` 对话的归档按钮隐藏了。服务端 `user_close` 本来就允许人关闭客户对话，只是前端没有入口。另一个边界：所有对话都归档后，对话列表没有活跃行，原来的增量刷新会把整个列表替换成一条没有分组标题的行；已改为这种情况下重建分组结构。

## 修复

- [`app/static/app.js`](../../../app/static/app.js)：客户固定对话恢复归档按钮；客户对话确认框改成“从客户详情再打开还是这一条”；对话列表没有活跃行时重建分组，保留「已归档」标题和展开入口。
- [`tests/support/dialogue_render_check.cjs`](../../../tests/support/dialogue_render_check.cjs)：补客户固定对话必须提供「归档」按钮的回归断言。
- 未改接口、写入规则、数据库和普通对话行为。
