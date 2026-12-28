# Trosa

- 可逆的事直接做，不可逆或红区的事先问人。禁止直连生产库或读 workbench.env；红区上线、直接改线上数据或服务器配置须先获用户明确同意。
- 数据只走 `python3 tools/trosa_cli.py` 或授权 API；测试用隔离数据。
- 先读 `docs/AGENT_MAP.md`（任务 → 文件 → 验证 → 档位速查）；不要通读 `CHANGELOG.md` 或完整 verify 日志。
- 代码在 `deploy/cloud/agent-worktree.sh start` 隔离区改；流程见 `MULTI_AGENT_WORKFLOW.md`，红区清单在 `REVIEW.md` 的 ```redzone 块，架构见 `docs/SYSTEM_STATE.md`，数据访问见 `docs/AGENT_ACCESS.md`。
- 测试：`.venv/bin/python -m unittest tests.test_inbox_dialogue_routes`；发布用 `deploy/cloud/agent-worktree.sh publish`。
- 红区独立审查按 `REVIEW.md` 的限时流程执行，正式发布强制校验审查证据；超时或未通过不得发布。
