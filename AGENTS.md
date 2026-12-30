# Trosa

先看 ~/Workspace/资料/双项目协作.md。按需查 docs/AGENT_MAP.md 定位代码。业务数据只走 tools/trosa_cli.py 或授权 API，开发用隔离数据。

服务端在 deploy/cloud/agent-worktree.sh start --fetch-base 创建的任务区工作，用 ~/Workspace/资料/delivery.py trosa 提交推送并完成交付。文件和业务风险按 REVIEW.md 判断，红区独立审查未通过不得发布。桌面试用直接复用 desktop-ui。

禁止直连生产库、读取 workbench.env 或强推。红区上线、直接改线上数据或服务器配置须先获明确同意。
