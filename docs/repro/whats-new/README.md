# 新功能公告与教程真实浏览器验收

验证登录后的未读自动弹窗、四种关闭路径写入已读、设置页重新打开教程、动作按钮跳转客户页和 375px 窄屏布局。

## 运行

```bash
.venv/bin/python tools/repro_dev_server.py --app-root . --port 18193 --db-dir <临时目录>/db-whats-new
node tools/repro_whats_new.cjs --url http://127.0.0.1:18193 --label after --out docs/repro/whats-new/after
```

脚本使用 `browser-extension` 锁定的 Chromium 和隔离的临时 SQLite 数据库；运行前已读记录为空。

## 结果

`after/report.json` 中 15 项检查全部通过，`pageErrors` 和 `consoleErrors` 为空，退出码 0。截图：

- `01-auto-modal.png`：登录进入 /today 后自动弹出公告，展示标题、日期、5 条更新内容、4 步教程和两个底部按钮。
- `02-after-reload.png`：点「知道了」并刷新后不再弹出。
- `03-settings-history.png`：设置页「日常」分区 →「新功能与教程」，列出历史更新。
- `04-reopened-tutorial.png`：点击历史记录重新打开教程弹窗。
- `05-action-customers.png`：点次按钮「去客户页试试」跳到客户页。
- `06-mobile-375.png`：375px 宽度下弹窗不溢出。
