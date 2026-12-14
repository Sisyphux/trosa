# 每页进来是空白、要下拉才见内容

- 日期：2026-12-14
- 修复前基线：`3fa5a60d`（`git archive` 导出到临时目录运行，不改动工作区）
- 复现脚本：[`tools/repro_page_first_screen.cjs`](../../../tools/repro_page_first_screen.cjs)；运行方法见 [`docs/REAL_BROWSER_REPRO.md`](../../REAL_BROWSER_REPRO.md)

## 结果

| 运行 | 结果 | 退出码 |
| --- | --- | --- |
| `before/`（修复前） | 5 / 20 项通过，缺陷复现 | 20 |
| `after/`（修复后） | 20 / 20 项通过 | 0 |

修复前开「今天」是正常的，切到 Inbox 对话、客户、日历、沟通记录、操作日志、设置、本周工作，顶栏下面一片空白，页头在 908–952px 处（1440×900 的窗口里已经掉到首屏以下），往下滚才看到内容。

## 根因

[`app/static/index.html`](../../../app/static/index.html) 少两个 `</div>` 的地方不对，多出了两个。2026-12-14 的 `53406528`（Inbox 和对话列表加载中改用「笔在写」等待）把加载占位的内层 `<div class="inbox-skeleton">` 换成了一个 `<span class="wait">`，但行尾原有的 `</div>` 没删，于是 `#inboxList` 和 `#dialogueList` 两行各多一个结束标签。

浏览器按容错规则处理：多出来的 `</div>` 提前关掉了 `#page-inbox` 之外的祖先——先是 `#page-inbox` 自己、再是 `#roomMain`。结果 `page-dialogue` 及其后的客户、日历、沟通记录、操作日志、本周工作、设置全部被踢出 `.main-content`，直接挂在 `.app-layout` 后面。`main-content` 是 `flex: 1 1 auto`，页脚 sticky 在 720px；被踢出来的页节接在 816px 之后，所以视觉上就是「进来空白，下拉才有」。

「今天」和「Inbox 其他事项」不受影响，因为它们在多出来的标签之前。

## 修复

- [`app/static/index.html`](../../../app/static/index.html)：删掉 `#inboxList` 和 `#dialogueList` 两行末尾多余的 `</div>`，等待占位本身的 `<span class="wait">` 结构不变。
- [`tests/test_risk_regressions.py`](../../../tests/test_risk_regressions.py) 新增 `ShellNestingRegressionTest`：所有页面必须在 `#roomMain` 里，`div/form/section/aside` 不得提前闭合。对修复前的 HTML 运行会报「第 293 行多了一个 `</div>`」，修复后通过。

## 影响

只改这一个页面的标签层级。接口、数据、写入规则、样式都没动。
