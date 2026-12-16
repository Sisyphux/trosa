# 邮箱核验面板与联系人核验结论

- 日期：2026-12-16
- 任务：`email-verify-panel`
- 复现脚本：[`tools/repro_email_verify_panel.cjs`](../../../tools/repro_email_verify_panel.cjs)
- 运行方式：隔离本地服务 `tools/repro_dev_server.py --app-root . --port 18191 --db-dir <临时目录>`，再执行 `node tools/repro_email_verify_panel.cjs --url http://127.0.0.1:18191 --label after --out docs/repro/email-verification/after`

## 结果

`after/` 25 / 25 项通过，退出码 0，无 `pageerror` 或浏览器控制台错误。截图与逐项结果见 `after/`。

覆盖的真实行为：

- 未打开客户详情时，客户页顶部命令架的邮箱核验图标可直接打开面板；客户详情工具栏也有同一图标入口，没有新增导航项。
- 粘贴含重复、逗号分号分隔、格式错误、NXDOMAIN、Null MX、免费邮箱和普通域名邮箱的文本后，去重为 7 个地址并逐块扫描；四档分组数量正确，每行显示地址、档位和一句白话理由。
- 可发送地址默认勾选；取消单个地址后，主复制按钮和分组复制数量同步变化。实际读取剪贴板验证了「复制可发送地址」、分组复制、单行地址点击复制的内容与顺序。
- CSV 下载仅作次要出口，内容 7 行数据 + 表头。
- 输入变化会清空旧结果；深度核验在本地未配置 SMTP 时按钮禁用并带原因提示。
- 联系人详情里邮箱旁先显示「未核验」；点「核验」后显示「可能可发」、理由、时间和「重新核验」；关闭重开客户后仍能读到已保存结论。
- 375px 宽下核验面板不产生水平溢出。

## 环境说明

- 本地默认未配置 SMTP 探测。为了在无 SMTP 配置的真实页面里覆盖「确定可发」分组，临时 SQLite 库预置了一条历史 SMTP accepted 的核验缓存（`verified@anthropic.com`）；深度核验接口、限次和同域名策略由 `tests/test_email_verification_panel.py` 与后端测试覆盖。
- 服务访问日志核对过：`POST /api/emails/verify-panel/scan` 等新接口只记录路径和状态码，日志中没有邮箱明文。
