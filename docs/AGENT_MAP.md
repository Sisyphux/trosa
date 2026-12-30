# Trosa 任务速查（先读这一页）

改代码前先在这里定位：**改哪里 → 跑什么 → 什么档位**。不要通读 `CHANGELOG.md`（600KB+）、
`docs/SYSTEM_STATE.md` 或完整 verify 日志；需要时只读对应小节或用 `evidence --task <id>`。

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

## 本地预览与交付

- 从工作树运行 `~/Workspace/资料/preview --page inbox --user amy`。隔离账号、页面和已有场景见 [浏览器预览](REAL_BROWSER_REPRO.md)。
- 交付按 `~/Workspace/资料/双项目协作.md`。普通开发只做相关检查，正式门禁由统一入口执行。风险判断同时看文件和实际业务。

## 关键文档（按需读）

- 架构与运行状态：`docs/SYSTEM_STATE.md`
- 红区与审查：`REVIEW.md`
- 多 Agent 流程：`MULTI_AGENT_WORKFLOW.md`
- 数据访问：`docs/AGENT_ACCESS.md`
- 真实浏览器重现：`docs/REAL_BROWSER_REPRO.md`
