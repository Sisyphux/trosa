# 账号选中的点阵字母按账号首字母显示

场景脚本：[`tools/repro_login_initials.cjs`](../../../tools/repro_login_initials.cjs)，
按 [`docs/REAL_BROWSER_REPRO.md`](../../REAL_BROWSER_REPRO.md) 在 `browser-extension`
锁定的 Chromium 里跑真实页面。`/api/auth/users` 用 `page.route` 改为正式环境的账号
（Amy / Emma / Hamid / Kelley，另加一个同首字母的 Erin 验证共用字母），不写服务器数据。

```bash
# 修复前（git archive 导出的干净副本做基线，端口 18189）
node tools/repro_login_initials.cjs --url http://127.0.0.1:18189 --label before \
  --out docs/repro/login-initials/before

# 修复后（当前工作区，端口 18190）
node tools/repro_login_initials.cjs --url http://127.0.0.1:18190 --label after \
  --out docs/repro/login-initials/after
```

结果：修复前退出码 **20**（14 项里 3 项通过），修复后退出码 **0**（14 项全过）。

## 结论表

| 检查 | 期望 | 修复前 | 修复后 |
|---|---|---|---|
| Amy 悬停 | 点阵显示 A，橙点在最后一笔 | ✅ A（橙点在左上 `5,0`） | ✅ A（橙点右下 `8,8`） |
| Emma 悬停 | 显示 E | ❌ 显示 H（`02-hover-emma.png`） | ✅ 显示 E |
| Erin 悬停 | 显示 E | ❌ 显示 K | ✅ 显示 E，与 Emma 同一画面 |
| Hamid 悬停 | 显示 H | ❌ 显示通用 swoosh 标记 | ✅ 显示 H |
| Kelley 悬停 | 显示 K | ❌ 显示通用 swoosh 标记 | ✅ 显示 K |
| 同首字母切换（Emma→Erin） | 共用 E，不重新播放动画 | ❌ 触发 H→K 变形 | ✅ 画面和动画起点都不变 |
| 橙点位置 | 落在该字母最后一笔 | ❌ 按行号写在 `[5,0]` / `[8,4]` / `[4,4]` / `[8,1]` | ✅ 按字形最低一行的最右点 |
| 进入后按 Esc 返回 | 点阵回到该账号首字母 | ✅（回到同一个错字） | ✅ 回到正确字母 |

## 根因

`app/static/app-auth.js` 的 `LOGIN_GLYPHS` 是 4 个按行号写死的 9×9 点阵（A / H / K /
通用 swoosh），账号按名字排序后用 `entryUserFields().indexOf(field)` 取行号当字形索引，
`LOGIN_GLYPH_ACTIVE` 的橙点坐标也按行号写死。正式环境排序后 Amy 在第 1 行碰巧对，
Emma（第 2 行）显示 H，Hamid（第 3 行）显示 K，Kelley（第 4 行）落到兜底标记。

## 修复点

- `app/static/app-auth.js`：删除按行号的 `LOGIN_GLYPHS` / `LOGIN_GLYPH_ACTIVE`，改为
  `LOGIN_GLYPH_STROKES`（A–Z 的矢量笔画）在首次使用时光栅化成 9×9 点阵并缓存；
  `loginGlyphForUser()` 取账号名（`name || label || id`）的首字符转大写查表，非 A–Z
  首字符（中文、数字等）回落到通用标记。橙点坐标 `active` 从字形最低一行的最右点算出。
  `entrySelect` / `entryOpen` / `entryClose` 传字形对象而不是行号；同一字母复用缓存对象，
  鼠标在共用首字母的账号间移动不会重新触发变形。确认登录成功的对勾仍用通用标记。

## 证据

- `before/report.json`、`after/report.json`：逐项检查结果与画面识别分数
- `before/01-hover-amy.png` … `05-hover-kelley.png`、`after/…`：五个账号悬停时的真实页面截图
