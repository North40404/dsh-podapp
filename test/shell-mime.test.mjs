// 壳层静态服务器的 MIME 回归测试。
//
// 背景：app.js 是 type="module"，import 了一堆 ./xxx.mjs。Windows 壳的静态服务器
// 曾漏掉 .mjs，Chromium 以「Expected a JavaScript module script but the server
// responded with a MIME type of application/octet-stream」拒绝加载 → 页面只剩静态外壳，
// 无登录页、无交互。安卓壳走 WebViewAssetLoader 不受影响，所以一直没暴露。
//
// 这里用源码文本断言，而不是起服务器：壳的静态服务依赖 electron 运行时，Node 里 import 不了。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const root = new URL('../', import.meta.url)
const read = (relative) => fs.readFileSync(new URL(relative, root), 'utf8')

test('Windows 壳静态服务器把 .mjs 当 JS 返回', () => {
  const source = read('shell-windows/main.js')
  assert.match(source, /'\.mjs':\s*'text\/javascript; charset=utf-8'/)
})

test('Windows 壳静态服务器把 .js 当 JS 返回', () => {
  const source = read('shell-windows/main.js')
  assert.match(source, /'\.js':\s*'text\/javascript; charset=utf-8'/)
})

test('Windows 壳静态服务器给 KaTeX 字体正确的 MIME', () => {
  const source = read('shell-windows/main.js')
  assert.match(source, /'\.woff2':\s*'font\/woff2'/)
})

test('浏览器预览服务器同样支持 .mjs', () => {
  const source = read('serve.mjs')
  assert.match(source, /'\.mjs':\s*'text\/javascript; charset=utf-8'/)
})

test('壳层入口引用的模块文件在 web/ 里真实存在', () => {
  const source = read('web/index.html')
  assert.match(source, /<script type="module" src="\.\/app\.js"><\/script>/)
  // app.js 的所有静态 import 都要能落到实际文件（.mjs 拼错/漏拷会在真机上白壳）
  const app = read('web/app.js')
  const imports = [...app.matchAll(/^import\s.*?from\s+'\.\/([^']+)'/gm)].map((match) => match[1])
  assert.ok(imports.length >= 8, `app.js 里解析到的 import 数量异常：${imports.length}`)
  for (const relative of imports) {
    assert.ok(fs.existsSync(new URL(`web/${relative}`, root)), `web/${relative} 不存在`)
  }
})
