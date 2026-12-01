# 客户详情 AI 对话入口图标与相邻图标不一致

## 结论

- 修复前：`tools/repro_customer_ai_entry_icon.cjs` 在真实 Chromium 中打开 hamid 的客户详情，入口图标是 11.19×11.19px、线宽 1px 的 CSS mask，相邻的邮箱和导出图标是 18×18px、线宽 1.9px 的手绘 SVG；中心线还低 2px。脚本退出码 **20**。
- 修复后：同一脚本测得入口图标 18×18px、线宽 1.9px，和相邻图标同尺寸、同基线、同颜色，退出码 **0**。

## 根因

入口按钮里的图标由 JS 注入 `uiIcon('message')`，渲染成 `span.ui-icon`：尺寸是 `1em`，而所在的 `.cw-tools` 把字号设成 `.7em`（11.2px），所以只画到约 11px；同时用的是 16px 档的 mask，线宽只有 1px。工具条里的邮箱、导出按钮用的是 `svg.hi`，固定 1.2rem（18px）、`stroke-width: 1.9`。于是同一个图标行里出现一个明显更小、更细、位置略偏的气泡。

## 修复

- `app/static/index.html`：入口按钮改用和「最近沟通」标签一致的内联手绘 SVG（`svg.hi`，`data-hand="message"`），尺寸沿用 `.cw-link-ic .hi` 的 1.2rem 规则。
- `app/static/app.js`：删掉注入 `uiIcon('message')` 的分支，按钮只负责按用户显隐。

## 证据

- `before/report.json`：缺陷存在，退出码 20，记录入口与相邻图标的实测尺寸、线宽和中心线。
- `before/01-toolbar.png`：修复前的工具条。
- `after/report.json`：修复后全部检查通过，退出码 0。
- `after/01-toolbar.png`：修复后的工具条；入口气泡与邮箱、导出图标一致。
