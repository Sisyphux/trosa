# 客户详情 → Inbox 客户 AI 对话

## 结论

- 修复前：`tools/repro_customer_ai.cjs` 在真实 Chromium 中打开 hamid 的客户详情，找不到对话气泡入口，退出码 **20**。
- 修复后：同一脚本从客户列表打开客户详情，点击气泡进入固定 Inbox 对话，发送消息，刷新后确认三类建议卡仍存在；确认记忆、已发送沟通和待办后再次刷新，数据仍存在。退出码 **0**。
- PostgreSQL 隔离演练：**96 项通过**，包含并发只生成一个客户 thread、建议确认只消费一次、跨用户 404、迁移与 schema 契约。另用隔离库真实 `pg_dump → 新建库 → pg_restore` 验证四张新表与数据可恢复，退出码 0。
- Sela 完整测试：**1749 项通过，1 项跳过**；客户受限运行器 28 项通过。
- 独立红区审查三轮及其后的设计验证发现的问题均已修复并补回归；最终验证无 Important，覆盖客户转移、旧备份不回退、撤销快照与令牌冲突、撤销后重试、前端竞态、普通令牌越权、附件读取、结构化失败回执和告警。

## 根因与修复

原客户详情没有进入 Inbox 的入口，也没有 `customer:<legacy_customer_id>` 的固定 thread、受限执行状态或确认卡。

修复后：

- 客户详情只对 hamid 显示一个小对话气泡，点击后复用现有 Inbox 对话页。
- 每客户永久一个 `customer:<id>` thread；空白打开，关闭后重开同一 id。
- Sela 运行器和 Trosa 服务端双重限制客户 thread，AI 不能关闭、发信或直接写 CRM。
- 建议卡默认不写入事实；记忆、已发送沟通、待办都由人编辑并确认后才落账，支持撤销。
- 长期记忆、滚动摘要、建议状态和审计落在 Trosa；原对话保留。
- 公开搜索只经 Trosa Exa，失败时降级；附件只允许当前对话和当前客户文件。

## 证据

- `before/report.json`：缺陷存在，退出码 20。
- `after/report.json`：完整流程通过，退出码 0。
- `after/01-customer-entry.png`：客户详情的小气泡入口。
- `after/02-empty-customer-dialogue.png`：空白固定对话与输入框。
- `after/03-confirmation-cards.png`：AI 回复下的确认卡。
- `after/04-memory-panel.png`：刷新后仍存在的长期记忆。
- `after/05-mobile.png`：390px 手机布局。

覆盖 1440、1280、960、768、390px，200% 缩放，键盘回车发送，长公司名，空数据，刷新持久化，以及模型/搜索失败的 API 降级测试。
