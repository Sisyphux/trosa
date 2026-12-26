# 成员客户 AI 对话：WorkBuddy 登录入口与只读草稿（真实浏览器）

## 结论

- 隔离 Trosa 开发服务 + 本地合成 WorkBuddy 网关，在真实 Chromium 中走完 amy（普通成员）和 hamid（同样使用 WorkBuddy）两条路径；**24 项检查通过**，退出码 0。
- amy 打开客户对话，对话上方读数栏的留白处只看到「登录 WorkBuddy」一个按钮，不出现模型名、免费或国内外版本字样，登录前没有输入框；点击后打开国内版授权页。
- 授权完成后上方同一位置切换为账号、积分和模型选择（不显示「重新登录」），底部才出现输入框；登录后 amy 可切换到「DeepSeek V4.1 Flash · 消耗积分」；Sela 服务按线程归属读到 amy 的 WorkBuddy 线路，且标记不能代发邮件。
- amy 的邮件草稿卡片只读，只显示「复制正文」「复制整封」，没有发送按钮；点击复制会把正文或整封草稿写入剪贴板；直接调用服务端确认草稿返回 403。
- hamid 也不再走旧线路：打开客户对话同样看到上方读数栏的「登录 WorkBuddy」入口，登录后上方显示账号/积分/模型栏、底部出现输入框；草稿卡片仍可编辑并带发送按钮。

## 证据

- `after/report.json`：24 项检查全部通过，退出码 0。
- `after/01-amy-login-gate.png`：amy 首次打开客户对话时，上方读数栏里的 WorkBuddy 登录入口。
- `after/02-amy-waiting-authorization.png`：点击登录后的等待授权状态。
- `after/03-amy-linked-composer.png`：授权完成后上方读数栏同一位置的账号、积分、模型栏，以及底部出现的输入框。
- `after/04-amy-readonly-draft-card.png`：amy 的只读草稿卡片（DeepSeek 已选中）。
- `after/05-amy-mobile.png`：390px 手机上的顶部账号/模型栏与底部输入框（无横向溢出）。
- `after/06-hamid-workbuddy-linked.png`：hamid 登录国内版 WorkBuddy 后的顶部模型栏和可编辑草稿卡片。

## 范围与限制

- 使用临时 SQLite 数据库、`127.0.0.1` 隔离服务和合成网关，不连接正式服务器或正式数据。
- 合成网关只验证登录绑定、分组/密钥、模型切换等 UI 与接口链路；真实 WorkBuddy 账号授权、真实模型回复、额度不足提示仍需成员本人登录后在线上验收。
- 复用现有运行方式：`node tools/repro_workbuddy_ui.cjs --url http://127.0.0.1:18195 --label after --out docs/repro/workbuddy-ui/after`（需先在隔离目录放置指向合成网关的 `workbuddy-gateway.json`）。
