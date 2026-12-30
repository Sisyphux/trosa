# Trosa 任务速查（先读这一页）

改代码前先在这里定位：**改哪里 → 跑什么 → 什么档位**。不要通读 `CHANGELOG.md`（600KB+）、
`docs/SYSTEM_STATE.md` 或完整 verify 日志；需要时只读对应小节或用 `evidence --task <id>`。

> **桌面端当前只做本机试用**，先看 [桌面开发流程](../desktop/README.md)。复用已有的 `agent/desktop-ui` 工作树，不另开桌面分支。日常提交推送到这个分支，更新本机窗口，不触发发布。

## 常见任务 → 文件 → 验证

| 任务类型 | 主要文件 | 开发期验证 | 发布档位 |
| --- | --- | --- | --- |
| 页面/交互/样式 | `app/static/app.js`、`index.html`、`*.css` | `node --check app/static/app.js` + 本地预览（见下） | T1（改到 `deploy/**` 等才 T2） |
| 后端 API / 业务编排 | `app.py`（按 `# ========== 分区 ==========` 定位）、`trosa_domain.py` | `.venv/bin/python -m unittest tests.test_<模块>` | T1；写入/幂等/身份/权限按内容算 T2 |
| 数据层 / 迁移 | `db.py`、`postgres_compat.py`、`postgres_schema_contract.py`、`migrations/` | 相关 `tests.test_*` + 完整门禁 | T2（`migrations/**` 在红区清单） |
| 公司业务记忆 | `company_memories.py` + `app.py` 记忆分区 | `tests.test_company_memories*` | T1 |
| 浏览器扩展 | `browser-extension/` | `cd browser-extension && npm test` | T1 |
| 发布/门禁脚本 | `deploy/cloud/` | `bash -n` + `tests.test_release_*` | T2（`deploy/**` 在红区清单） |
| 纯文档/规则 | `docs/`、`*.md` | 无（或 `tests.test_agent_instructions`） | T0；`AGENTS.md`/`REVIEW.md` 是 T2 |

红区清单只有一份：`REVIEW.md` 的 ```redzone 块（`tools/release_tier.py` 解析）。
内容判断的红区（即使不在清单）：`/api/integrations/sela/*`、`/api/agent/*`、身份匹配/合并、
跟进建议、备份恢复/导入导出、登录/会话/401/403。

## 门禁与发布

- 隔离区：`deploy/cloud/agent-worktree.sh start --task <id> --owner <name> --goal "..." --scope "..."`。
- 开发期：`deploy/cloud/agent-worktree.sh test --task <id>` 自动分档：
  - `fast`：只改 `docs/`、`design/`、`tests/`、`tools/` 或 `*.md` → 语法检查 + 5 个秒级测试文件。
  - `full`：改到运行时代码 → 1500+ 个 Python 用例（默认 8 路并行）+ PostgreSQL 演练 +
    Chromium 页面验收 + 扩展回归，实测约 1.5–2 分钟。
- 发布：`deploy/cloud/agent-worktree.sh publish --task <id>`；T2 必须带
  `--user-consent "<用户原话>"`，并先给用户白话摘要 + 独立审查（最多 2 轮）。
- 多个小任务可攒批：`deploy/cloud/auto-publish.sh --commit <sha> --commit <sha>` 只跑一次门禁。
- 长命令（>60 秒）用后台执行 + `waitFor`，不要用短 bash 循环轮询。

## 本地预览（改 UI 时先看效果，再跑门禁）

```bash
.venv/bin/python tools/repro_dev_server.py --app-root . --port 18190 --db-dir "$(mktemp -d)/db"
# 打开 http://127.0.0.1:18190（开发库无 PIN，账号 hamid / amy / kelley）
```

真实浏览器重现脚本：`tools/repro_<场景>.cjs`，用法和证据约定见 `docs/REAL_BROWSER_REPRO.md`。

## 关键文档（按需读）

- 架构与运行状态：`docs/SYSTEM_STATE.md`
- 红区与审查：`REVIEW.md`
- 多 Agent 流程：`MULTI_AGENT_WORKFLOW.md`
- 数据访问：`docs/AGENT_ACCESS.md`
- 真实浏览器重现：`docs/REAL_BROWSER_REPRO.md`
