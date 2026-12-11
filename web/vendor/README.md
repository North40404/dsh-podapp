# web/vendor

第三方前端库（只读，不要手改）。均为本地打包，不依赖 CDN——聊天记录离线也要能渲染。

| 目录 | 版本 | 来源 | 许可证 |
|---|---|---|---|
| `katex/` | KaTeX 0.19.1 | https://www.npmjs.com/package/katex | MIT（见 `katex/LICENSE`） |
| `prism/` | Prism 1.30.0 | https://www.npmjs.com/package/prismjs | MIT（见 `prism/LICENSE`） |

## katex/

- `katex.min.js`：UMD 构建，加载后挂 `window.katex`（公式渲染，懒加载）。
- `katex.min.css` + `fonts/*.woff2`：只保留 woff2 字体（Chrome 88 / Android WebView 88 支持）。
- 公式由 `src/render/md-math.ts` 在需要时注入脚本与样式，再用 `katex.render` 渲染。

## prism/

- `prism.bundle.js`：Prism core（含 markup/css/clike/javascript）+ 选定语言，拼接成一个经典脚本，加载后挂 `window.Prism`。
- 语言：`markup`、`css`、`clike`、`javascript`、`typescript`、`jsx`、`tsx`、`json`、`bash`、`powershell`、`python`、`java`、`kotlin`、`sql`、`yaml`、`markdown`、`diff`、`c`、`cpp`、`go`、`rust`。
- `prism-light.css` / `prism-dark.css`：token 配色，基础排版（等宽、底色、滚动）在 `style.css` 的 `pre.md-code` 上。
- 代码块高亮由 `src/render/md-highlight.ts` 懒加载后调用 `Prism.highlightElement`。

## package.json

`package.json` 里的 `{"type":"commonjs"}` 是给 Node 单测用的：仓库根 `package.json` 声明了
`"type":"module"`，如果不在 vendor 目录覆盖，Node 会把 `katex.min.js` / `prism.bundle.js`
当成 ESM 解析，UMD 的 `this` 变成 undefined 而加载失败。浏览器加载不受影响。

## 重新打包

1. 从 registry 下载对应版本 tarball（`https://registry.npmjs.org/<pkg>/-/<pkg>-<version>.tgz`）；
2. KaTeX：复制 `dist/katex.min.js`、`dist/katex.min.css`、`dist/fonts/*.woff2` 和 `LICENSE`；
3. Prism：复制 `prism.js`、`components/prism-<lang>.min.js` 和 `LICENSE`，按 core → 语言依赖顺序拼接（去掉 sourceMappingURL 注释）为 `prism.bundle.js`；
4. 更新本文件里的版本号。
