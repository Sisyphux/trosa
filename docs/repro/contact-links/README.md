# 联系人卡片：电话和 LinkedIn 可点、邮箱/电话/WhatsApp 一键复制

- 日期：2026-12-18
- 任务：`contact-links`
- 复现脚本：[`tools/repro_contact_links.cjs`](../../../tools/repro_contact_links.cjs)
- 运行方式：隔离本地服务 `tools/repro_dev_server.py --app-root . --port 18330 --db-dir <临时目录>`，再执行 `node tools/repro_contact_links.cjs --url http://127.0.0.1:18330 --label after --out docs/repro/contact-links/after`

## 结果

`after/report.json` 中 26 项检查全部通过，退出码 0，`pageErrors` 和 `consoleErrors` 为空。截图与逐项结果见 `after/`。

覆盖的真实行为：

- 电话：`+1 555 0100` 生成 `tel:+15550100`（同一标签，不带 `target`/`rel`），`(215) 672-52xx` 清洗成纯数字；`+44 (0)2476 6412xx`、两个号码、带分机号、太短、太长、带文字的电话保持纯文本。
- LinkedIn：`https://www.linkedin.com/in/alice/` 保持原链接、新标签打开并带 `rel="noopener noreferrer"`；裸域名 `linkedin.com/in/bob` 补 `https://`；普通文字和 `javascript:` 保持纯文本。
- WhatsApp 仍是新标签 `wa.me` 链接，邮箱仍是 `mailto` 链接；点 WhatsApp 主链接实际打开了新标签的 wa.me 地址。
- 邮箱、电话、WhatsApp 各有一个「复制」小按钮：实际读取剪贴板确认写入了原文，页面右上角 Toast 显示「已复制」，页面不跳走。
- 编辑表单仍是 6 个输入框，没有复制按钮或链接。
- 375px 宽下联系人卡片不横向溢出。
