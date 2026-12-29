# Trosa

- 新对话先读 `~/Workspace/资料/双项目协作.md`。按用户指定范围自主开发、自审、测试、合并、发布、验收和恢复。普通改动直接做完，只在产品取舍、重大风险或必要授权时请用户决定。
- 正常推进保持安静。连续 2 分钟无进展或收到 `DELIVERY_STALLED` 时，在对话中主动告知一次卡在哪、影响和正在采取的措施，随后自行排查。状态未明先核对回执，不盲目重发。
- 禁止直连生产库、读取 workbench.env 或强推。红区上线、直接改线上数据或服务器配置须先获用户明确同意。
- 数据只走 `python3 tools/trosa_cli.py` 或授权 API；测试用隔离数据。
- 先读 `docs/AGENT_MAP.md`（任务 → 文件 → 验证 → 档位速查）；不要通读 `CHANGELOG.md` 或完整 verify 日志。
- 代码在 `deploy/cloud/agent-worktree.sh start` 隔离区改；流程见 `MULTI_AGENT_WORKFLOW.md`，红区清单在 `REVIEW.md` 的 ```redzone 块，架构见 `docs/SYSTEM_STATE.md`，数据访问见 `docs/AGENT_ACCESS.md`。
- 测试：`.venv/bin/python -m unittest tests.test_inbox_dialogue_routes`。
- 服务端交付在任务区运行 `python3 ~/Workspace/资料/delivery.py trosa plan`，审查实际差异后按协作文档执行普通 `ship` 或红区 `check`。由统一入口调用底层 `agent-worktree.sh publish`。完成须核对线上版本、健康和实际功能。
- 红区独立审查按 `REVIEW.md` 的限时流程执行，正式发布强制校验审查证据；超时或未通过不得发布。
