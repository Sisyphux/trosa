# Trosa 维护入口

> 本页用于选择维护动作。历史任务卡见 [维护计划快照](archive/docs/2026-10-TROSA_MAINTENANCE.md)，八周研究排期见 [改造落地路线](docs/research/2026-10-改造落地路线.md)。两者不自动产生当前任务。

## 目标与边界

Trosa 帮业务员恢复客户上下文、记录沟通事实并确认带动作和日期的待办。沟通可以没有下一步。跟进建议不自动成为待办。产品边界见 [PRODUCT_DIRECTION.md](PRODUCT_DIRECTION.md)，架构事实见 [SYSTEM_STATE.md](docs/SYSTEM_STATE.md)。

- 保护客户、联系人、时间线、Today、Inbox、Search、日历、归档恢复、导入导出与备份；未配置 AI 时核心功能仍须可用。
- 写入绑定登录用户，保留来源、审计与撤销。仅唯一精确邮箱或手机号可自动确认身份，其余交人工审阅。
- Sela 通过受限接口交接外联事实与回信；后台 AI 只提供草稿与候选，不自动创建客户、联系人、待办或商业承诺。
- 已冻结的网站监控、客户 AI 研究推荐、15/30/60 自动开发节点及独立 Pi 前端不恢复。历史数据保留。

## 如何选下一步

先核对用户指定的问题、当前代码与已有证据。共同沟通确认、Customer 当前工作区、Inbox/Search 上下文续接已有发布记录；不要从旧任务卡重新开始。新工作优先解决真实使用中的阻塞，涉及 Sela 时复用现有受限接口与身份去重。没有明确任务时不自行扩张功能。

## 开工与验收

1. 先读 [AGENTS.md](AGENTS.md)、[REVIEW.md](REVIEW.md) 和 [多 Agent 流程](MULTI_AGENT_WORKFLOW.md)，检查 git status。代码在任务隔离区开发，纯文档规则可在主区提交，保留他人改动。
2. 测试使用隔离数据，涉及 PostgreSQL 的行为用隔离 PostgreSQL 演练。界面缺陷按 [真实浏览器复现](docs/REAL_BROWSER_REPRO.md) 保存修前修后证据。
3. 按流程同步、分档验证和发布，全量门禁交发布脚本每任务一次。红区须独立审查、真实运行证据、白话摘要及用户明确同意。核对 `status=landed` 与发布证据后才称发布完成。
4. 正式数据与服务仅在 trosa-new；不读取 workbench.env，不直连生产库。用户可见变更记入 CHANGELOG.md，架构重要变化同步 SYSTEM_STATE.md 与 docs/CHANGELOG.md。
