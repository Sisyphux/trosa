# 前端 TypeScript 静态检查（app.js）

`app/static/app*.js` 仍是浏览器直接加载的原生脚本（按 `index.html` 里的顺序加载），**没有构建步骤**：`tsc` 只做
`--allowJs --checkJs --noEmit` 静态检查，不产出、不替换任何运行时文件。

## 怎么跑

```bash
npm run typecheck                  # 仓库根目录；使用 browser-extension 里安装的 typescript
(cd browser-extension && npm run typecheck)
(cd browser-extension && npm test) # 已包含 typecheck
```

完整门禁（`deploy/cloud/release-test.sh`）的浏览器扩展分支会执行
`browser-extension` 的 `npm test`，因此类型检查失败会直接挡住发布。
`typescript` 固定在 `browser-extension/package.json` 的 devDependencies，
复用现有 `browser-extension/node_modules` 的安装与隔离区 symlink。

## 配置

- `tsconfig.json`：`allowJs` + `checkJs` + `noEmit`，`strict: false`（历史代码
  逐步收紧），已开启 `noImplicitThis`、`noImplicitReturns`、
  `noFallthroughCasesInSwitch`、`alwaysStrict`。
- `app/static/app-globals.d.ts`：
  - `hand-icons.js` 提供的全局函数/常量；
  - `app.js` 挂在 `window` 上的扩展属性；
  - 旧 DOM 访问 shim：`app.js` 大量把 `getElementById/querySelector` 的结果
    当表单控件或带 expando 的容器使用，DOM lib 的 `Element/HTMLElement` 没有
    `value/checked/style/...`。shim 只补齐现有代码实际用到的成员，新代码仍应
    在 JSDoc 里写具体元素类型（`HTMLInputElement` 等）。
- 每个 `app/static/app*.js` 顶部都有 `// @ts-check`，核心工具函数带 JSDoc 参数/返回类型。
- 新增前端脚本时：在 `index.html` 按加载顺序加 `<script>`，并同步 `tests/app_js_source.py` 与 `tests/support/app_scripts.cjs` 的文件列表。

## 新增代码

- 新函数尽量写 `@param` / `@returns`；对象结构复杂时用 `@typedef`。
- 不要为了过检查往 shim 里加新成员；优先在调用点用具体元素类型或
  `instanceof` 收窄。
- 后续收紧方向：`strictNullChecks`、`noImplicitAny`。历史代码目前仍依赖
  非严格模式，按模块补 JSDoc 后再逐项开启。
