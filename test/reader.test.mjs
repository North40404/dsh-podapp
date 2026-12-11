// 阅读器纯函数单测：node test/reader.test.mjs
//
// 只测 reader.mjs（srcdoc 组装 / base64 解码 / 预算常量），不依赖 DOM。
import assert from 'node:assert/strict'
import test from 'node:test'

import { READER_MAX_BYTES, buildReaderSrcdoc, decodeBase64Utf8 } from '../web/build/render/reader.js'

const toBase64 = (text) => Buffer.from(String(text), 'utf8').toString('base64')

test('READER_MAX_BYTES = 2MB（阅读器文本渲染预算）', () => {
  assert.equal(READER_MAX_BYTES, 2 * 1024 * 1024)
})

test('buildReaderSrcdoc：完整文档结构 + 三个相对路径样式表', () => {
  const html = buildReaderSrcdoc('<p>hello</p>')
  assert.ok(html.startsWith('<!doctype html>'), '应以 doctype 开头')
  assert.ok(html.includes('<html lang="zh-CN">'))
  assert.ok(html.includes('<meta charset="utf-8">'))
  assert.ok(html.includes('<meta name="viewport"'))
  assert.ok(html.includes('<link rel="stylesheet" href="./reader.css">'))
  assert.ok(html.includes('<link rel="stylesheet" href="./vendor/katex/katex.min.css">'))
  assert.ok(html.includes('<link rel="stylesheet" href="./vendor/prism/prism-light.css">'))
  assert.ok(html.includes('<body class="reader-page">'))
  assert.ok(html.includes('<p>hello</p>'), 'bodyHtml 原样嵌入')
  assert.ok(html.endsWith('</body></html>'))
})

test('buildReaderSrcdoc：不含任何 script，也不含绝对 URL', () => {
  const html = buildReaderSrcdoc('<p>x</p>')
  assert.ok(!/<script/i.test(html), 'srcdoc 不能引入脚本')
  assert.ok(!/src\s*=/i.test(html), 'srcdoc 不能引入外部脚本/资源')
  assert.ok(!/https?:\/\//i.test(html), '样式表必须是相对路径')
})

test('buildReaderSrcdoc：bodyHtml 里的转义文本保持原样', () => {
  const body = '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>'
  const html = buildReaderSrcdoc(body)
  assert.ok(html.includes(body))
  // 只有转义文本，没有真实 script 标签
  assert.ok(!html.includes('<script>'))
})

test('buildReaderSrcdoc：空/非字符串 bodyHtml 不抛', () => {
  assert.ok(buildReaderSrcdoc('').endsWith('</body></html>'))
  assert.ok(buildReaderSrcdoc(null).includes('<body class="reader-page"></body>'))
  assert.ok(buildReaderSrcdoc(undefined).includes('<body class="reader-page">'))
})

test('decodeBase64Utf8：中文 / emoji / 混合文本', () => {
  assert.equal(decodeBase64Utf8(toBase64('你好，世界')), '你好，世界')
  assert.equal(decodeBase64Utf8(toBase64('🌊🐟')), '🌊🐟')
  assert.equal(decodeBase64Utf8(toBase64('# 标题\n\n中文 **粗体** 🌊')), '# 标题\n\n中文 **粗体** 🌊')
  assert.equal(decodeBase64Utf8('5L2g5aW9'), '你好')
})

test('decodeBase64Utf8：空串 / 空白 / 非法输入返回空串', () => {
  assert.equal(decodeBase64Utf8(''), '')
  assert.equal(decodeBase64Utf8('   '), '')
  assert.equal(decodeBase64Utf8(null), '')
  assert.equal(decodeBase64Utf8(undefined), '')
  assert.equal(decodeBase64Utf8('!!!not-base64!!!'), '')
  assert.equal(decodeBase64Utf8('abc'), '')
})
