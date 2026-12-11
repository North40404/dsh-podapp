// Markdown 渲染器与截断规则的单元测试：node --test test/markdown.test.mjs
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  SUMMARY_LIMIT,
  charLength,
  escapeHtml,
  exceedsLimit,
  renderMarkdown,
  sliceChars,
} from '../web/build/render/markdown.js'

// ── 安全：转义 ─────────────────────────────────────────────

test('escapeHtml：标签、引号、控制字符', () => {
  assert.equal(escapeHtml('<script>alert(1)</script>'), '&lt;script&gt;alert(1)&lt;/script&gt;')
  assert.equal(escapeHtml(`a"b'c&d`), 'a&quot;b&#39;c&amp;d')
  assert.equal(escapeHtml('x\u0000y'), 'xy')
})

test('renderMarkdown：原始 HTML 一律当文本', () => {
  const html = renderMarkdown('hi <img src=x onerror=alert(1)>')
  assert.ok(!html.includes('<img'), '不能输出 img 标签')
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'), '整段按文本转义显示')
})

// ── 字符计数 / 截断 ────────────────────────────────────────

test('charLength：中文 / emoji / 混合按 code point 数', () => {
  assert.equal(charLength('你好'), 2)
  assert.equal(charLength('👍'), 1)
  assert.equal(charLength('👍a你'), 3)
  assert.equal(charLength(''), 0)
})

test('exceedsLimit：边界 199/200/201 与 emoji', () => {
  assert.equal(SUMMARY_LIMIT, 200)
  assert.equal(exceedsLimit('a'.repeat(199)), false)
  assert.equal(exceedsLimit('a'.repeat(200)), false)
  assert.equal(exceedsLimit('a'.repeat(201)), true)
  assert.equal(exceedsLimit('👍'.repeat(200)), false)
  assert.equal(exceedsLimit('👍'.repeat(201)), true)
  assert.equal(exceedsLimit('a'.repeat(5), 0), false)
})

test('sliceChars：不切出半个 emoji', () => {
  assert.equal(sliceChars('👍👍👍', 2), '👍👍')
  assert.equal(sliceChars('ab你cd', 3), 'ab你')
  assert.equal(sliceChars('abc', 0), '')
  assert.equal(sliceChars('abc', 10), 'abc')
})

// ── 块级语法 ───────────────────────────────────────────────

test('空输入返回空串', () => {
  assert.equal(renderMarkdown(''), '')
  assert.equal(renderMarkdown('   \n  '), '')
})

test('标题 / 段落 / 分割线', () => {
  const html = renderMarkdown('# 标题\n\n正文一行\n第二行\n\n---')
  assert.ok(html.includes('<h1>标题</h1>'))
  assert.ok(html.includes('<p>正文一行<br>第二行</p>'))
  assert.ok(html.includes('<hr>'))
})

test('引用块', () => {
  const html = renderMarkdown('> 引用内容\n> 第二行')
  assert.ok(html.includes('<blockquote>'))
  assert.ok(html.includes('引用内容'))
  assert.ok(html.includes('第二行'))
})

test('无序 / 有序列表', () => {
  const ul = renderMarkdown('- a\n- b')
  assert.equal(ul, '<ul><li>a</li><li>b</li></ul>')
  const ol = renderMarkdown('1. x\n2. y')
  assert.equal(ol, '<ol><li>x</li><li>y</li></ol>')
})

test('嵌套列表', () => {
  const html = renderMarkdown('- a\n  - a1\n  - a2\n- b')
  assert.ok(html.includes('<ul><li>a<ul><li>a1</li><li>a2</li></ul></li><li>b</li></ul>'))
})

// ── 行内语法 ───────────────────────────────────────────────

test('粗体 / 斜体 / 删除线 / 行内代码', () => {
  assert.equal(renderMarkdown('**粗**'), '<p><strong>粗</strong></p>')
  assert.equal(renderMarkdown('*斜*'), '<p><em>斜</em></p>')
  assert.equal(renderMarkdown('~~删~~'), '<p><del>删</del></p>')
  assert.equal(renderMarkdown('`code`'), '<p><code class="md-inline-code">code</code></p>')
})

test('行内代码里的 HTML 也被转义', () => {
  assert.ok(renderMarkdown('`<b>`').includes('&lt;b&gt;'))
})

test('链接：允许 http/https/mailto，拒绝 javascript/data', () => {
  const ok = renderMarkdown('[文档](https://example.com/a)')
  assert.ok(ok.includes('<a href="https://example.com/a" rel="noreferrer">文档</a>'))
  const mail = renderMarkdown('[信](mailto:a@b.c)')
  assert.ok(mail.includes('href="mailto:a@b.c"'))
  const bad = renderMarkdown('[点我](javascript:alert(1))')
  assert.ok(!bad.includes('<a '), 'javascript: 不能变成链接')
  assert.ok(bad.includes('javascript:alert(1)'))
  const data = renderMarkdown('[x](data:text/html,<b>)')
  assert.ok(!data.includes('<a '))
})

test('裸链接自动识别', () => {
  const html = renderMarkdown('看 https://example.com/x 这里')
  assert.ok(html.includes('<a href="https://example.com/x" rel="noreferrer">https://example.com/x</a>'))
})

// ── 代码围栏 ───────────────────────────────────────────────

test('围栏代码块：语言与转义', () => {
  const html = renderMarkdown('```js\nconst a = "<b>"\n```')
  assert.ok(html.includes('<pre class="md-code" data-lang="js">'))
  assert.ok(html.includes('const a = &quot;&lt;b&gt;&quot;'))
})

test('未闭合围栏：到结尾都算代码（切分损坏容错）', () => {
  const html = renderMarkdown('前文\n```js\nconst a = 1')
  assert.ok(html.includes('<pre class="md-code" data-lang="js">'))
  assert.ok(html.includes('const a = 1'))
})

// ── 表格 ───────────────────────────────────────────────────

test('GFM 表格：表头、对齐、单元格行内格式', () => {
  const html = renderMarkdown('| 名称 | 值 |\n|:--|--:|\n| **粗** | 2 |\n| 三 | 4 |')
  assert.ok(html.includes('<div class="md-table-wrap"><table>'))
  assert.ok(html.includes('<th class="md-align-left">名称</th>'))
  assert.ok(html.includes('<th class="md-align-right">值</th>'))
  assert.ok(html.includes('<td class="md-align-left"><strong>粗</strong></td>'))
  assert.ok(html.includes('<td class="md-align-right">4</td>'))
})

test('只有表头没有分隔行：不当表格', () => {
  const html = renderMarkdown('| 名称 | 值 |\n| 1 | 2 |')
  assert.ok(!html.includes('<table>'))
  assert.ok(html.includes('| 名称 | 值 |'))
})

// ── 公式占位 ───────────────────────────────────────────────

test('行内公式：$...$ 生成 md-math 占位', () => {
  const html = renderMarkdown('质能方程 $E=mc^2$ 结束')
  assert.ok(html.includes('class="md-math" data-display="0" data-latex="E=mc^2"'))
  assert.ok(!html.includes('$E=mc^2$'))
})

test('块级公式：$$...$$ 生成 display 占位', () => {
  const html = renderMarkdown('$$\n\\int_0^1 x^2 dx\n$$')
  assert.ok(html.includes('data-display="1"'))
  assert.ok(html.includes('data-latex="\\int_0^1 x^2 dx"'))
})

test('价格不被当成公式，\\$ 转义成字面 $', () => {
  const price = renderMarkdown('价格是 $5 不贵')
  assert.ok(!price.includes('md-math'))
  assert.ok(price.includes('$5'))
  const esc = renderMarkdown('价格 \\$5')
  assert.ok(!esc.includes('md-math'))
  assert.ok(esc.includes('$5'))
})

test('代码里的 $ 不解析；未闭合 $$ 不吞内容', () => {
  assert.ok(renderMarkdown('`$a$`').includes('<code class="md-inline-code">$a$</code>'))
  const fence = renderMarkdown('```\n$x$\n```')
  assert.ok(!fence.includes('md-math'))
  const unclosed = renderMarkdown('$$\n没有闭合')
  assert.ok(unclosed.includes('没有闭合'))
})

test('表格单元格里的公式与粗体', () => {
  const html = renderMarkdown('| 公式 | 说明 |\n|--|--|\n| $a+b$ | **粗** |')
  assert.ok(html.includes('md-math'))
  assert.ok(html.includes('<strong>粗</strong>'))
})

test('渲染幂等：同输入两次结果一致', () => {
  const source = '# t\n\n- a\n- **b**\n\n|x|y|\n|--|--|\n|1|2|'
  assert.equal(renderMarkdown(source), renderMarkdown(source))
})
