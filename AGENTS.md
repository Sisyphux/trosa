# Trosa

先看 ~/Workspace/资料/双项目协作.md。按需查 docs/AGENT_MAP.md 定位代码。业务数据只走 tools/trosa_cli.py 或授权 API，开发用隔离数据。

服务端在统一入口 `trosa start` 创建的任务区工作，用 ~/Workspace/资料/delivery.py trosa 提交推送并完成交付，核对线上版本、健康和实际功能。文件和业务风险按 REVIEW.md 判断，红区独立审查未通过不得发布。桌面试用直接复用 desktop-ui。

## 桌面端 · 测试版

沿用当前 desktop-ui 工作树，先看 desktop/README.md。本次改动提交并推送 agent/desktop-ui。桌面入口只用「Trosa 测试版」（测试通道，和以后打包的正式版 Trosa 分开）。后端、跨仓与正式分发见 ~/Workspace/资料/双项目协作.md，正式交付遵守 REVIEW.md。

禁止直连生产库、读取 workbench.env 或强推。红区上线、直接改线上数据或服务器配置须先获明确同意。
