# 「这次涉及」是系统内部标签，界面上不出现

沟通记录上由系统自己判断这次是否涉及**报价 / 寄样 / PI**，与沟通方式（WhatsApp、邮件…）分开存。
这个标记只给跟进规则和后续计算用，**不对人显示**：没有勾选框、没有时间线小字、没有要填的东西。

- 脚本：`tools/repro_deal_events.cjs`（真实 Chromium，`browser-extension` 锁定的版本）
- 运行：`node tools/repro_deal_events.cjs --url http://127.0.0.1:18291 --label after --out docs/repro/deal-events/after`
- 结果：`after/report.json`，11 项检查全部通过；截图见同目录。

## 验证到的行为

| 行为 | 怎么确认 |
| --- | --- |
| 客户页记录表单里没有这类控件或措辞 | 读表单可见文字 + 查复选框，均为空 |
| 表单里没有报价 / 寄样 / PI 的勾选框 | 复选框计数为 0 |
| 不勾任何东西直接保存，系统自己识别出寄样 + 报价 | 保存后读记录 `deal_events=["quote","sample"]` |
| 没提到 PI 就不标 PI | 同上 |
| 沟通方式不被标记改写 | `activity_type` 仍是 WhatsApp |
| 普通寒暄保存后不带任何标记 | `deal_events=[]` |
| 1440 / 1024 / 375 px 下页面（含时间线）都不显示这些标签词 | 逐宽度读整页文字 |
| 完成跟进弹窗同样不显示、保存后同样自动标记 | 打开弹窗读文字 → 保存 → 读记录 |

## 实现要点

- 标记写在 `trosa.timeline_events.payload.deal_events`（数组），SQLite 开发库对应新列 `follow_up_logs.deal_events`。不改 `activity_type`，不动历史记录（旧记录读出来是空数组）。
- 识别规则只有一份：`trosa_domain.detect_deal_events`。跟进候选引擎和记录写入口都用它，前端不再参与。
- 写入口 `record_external_interaction`：调用方传了标记就照传的存，没传就服务端按正文自动识别。Sela、浏览器插件、Gmail 同步不需要改，保存即自动带标记。
- 编辑记录只在请求里带 `deal_events` 时才改标记，不带就保留原值（给以后需要纠正的内部工具留口子）。
- 前端（`app.js` / `index.html` / `visual-v5.css`）与基线一致，没有新增界面元素；测试里有一条断言守着「前端不出现这个字段」。

## 边界

- 只在本机 127.0.0.1 + 临时 SQLite 库上验证，没有连正式库、没有连腾讯云。
- 识别是规则匹配（沿用现有报价 / 样例 / PI 规则，含否定保护，例如「询问是否需要报价」不算）。判断不了的就不标，不影响记录保存。
- 定金 / 出货 / 尾款不在本次范围。
