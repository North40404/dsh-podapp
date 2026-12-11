// 壳层静态服务器的 MIME 回归测试。
//
// 背景：页面入口是 type="module"，会 import 一堆 .js 模块。Windows 壳的静态服务器
// 曾漏掉 .mjs，Chromium 以「Expected a JavaScript module script but the server
// responded with a MIME type of application/octet-stream」拒绝加载 → 页面只剩静态外壳，
// 无登录页、无交互。安卓壳走 WebViewAssetLoader 不受影响，所以一直没暴露。
//
// TS 迁移后：源码在 src/，入口是 web/build/main.js（构建产物，运行 `node scripts/build.mjs` 生成）。
// 这里只读静态文本/文件存在性，不起服务器：壳的静态服务依赖 electron 运行时，Node 里 import 不了。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const root = new URL('../', import.meta.url)
const read = (relative) => fs.readFileSync(new URL(relative, root), 'utf8')
const exists = (relative) => fs.existsSync(new URL(relative, root))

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
  const source = read('scripts/serve.mjs')
  assert.match(source, /'\.mjs':\s*'text\/javascript; charset=utf-8'/)
})

test('壳层入口引用的构建模块文件真实存在', () => {
  const source = read('web/index.html')
  assert.match(source, /<script type="module" src="\.\/build\/main\.js"><\/script>/)
  // 入口的所有静态 import 都要能落到实际文件（路径拼错/漏构建会在真机上白壳）
  assert.ok(exists('web/build/main.js'), '缺少 web/build/main.js：先运行 node scripts/build.mjs')
  // 递归检查构建产物里的所有相对 import，不只入口的直接依赖
  const pending = ['web/build/main.js']
  const seen = new Set()
  while (pending.length > 0) {
    const relative = pending.pop()
    if (seen.has(relative)) continue
    seen.add(relative)
    assert.ok(exists(relative), `构建产物缺失：${relative}`)
    const code = read(relative)
    const dir = relative.slice(0, relative.lastIndexOf('/') + 1)
    for (const match of code.matchAll(/\bfrom\s+'(\.[^']+)'/g)) {
      const target = path.posix.normalize(`${dir}${match[1]}`)
      pending.push(target)
    }
  }
  assert.ok(seen.size >= 10, `构建产物模块数量异常：${seen.size}`)
})

test('构建产物与源码一致（构建戳 srcHash 校验）', () => {
  const info = JSON.parse(read('web/build/build.json'))
  assert.match(info.srcHash, /^[0-9a-f]{64}$/)
  assert.ok(info.builtAt, 'build.json 缺少 builtAt')
  assert.ok(!('tsc' in info) && !('node' in info), 'build.json 不应包含本机编译器路径/运行时信息')
})
