# 本地浏览器重现

从工具所在工作树运行（目标工作树可不同）：

```bash
node tools/repro_run.cjs --root /path/to/trosa-worktree --page inbox --user amy
```

无场景参数时打开交互预览，关闭窗口结束。`--page` 可选 `today`（默认）、`inbox`、`customers`、`settings`、`login`；`--user` 可选 `hamid`（默认）、`amy`、`kelley`。也可把 `settings_nav`、`logout`、`weekly_return` 作为首个参数运行已有重现场景。入口用目标工作树的 `.venv`、工具工作树 `browser-extension/node_modules` 的 Playwright 和 Chromium；缺依赖时先按项目原有方式安装。它启动只监听本机的开发服务，使用临时 SQLite 数据和本地测试账号，结束时清理。浏览器只访问本次服务，服务清除继承的凭据和代理配置（不提供操作系统级网络沙箱）；交互窗口正常退出只表示预览结束，自动场景退出码 0 为通过、20 为场景检查失败、21 为环境故障。

默认不保存截图或报告。自动场景需要留证时加 `--out /path/to/evidence`；截图和报告可能包含界面数据，分享前先检查。旧的 `node tools/repro_<场景>.cjs --url ... --label ... --out ...` 调用仍可用；旧脚本不会自动启动或隔离服务。

其他场景可沿用旧脚本，或迁移至共享模块 `tools/repro_shared.cjs` 后加入入口。发布门禁仍使用项目原有流程，本工具不能替代它。
