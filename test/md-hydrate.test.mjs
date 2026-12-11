// P2 水合模块的单测：node test/md-hydrate.test.mjs
//
// 覆盖：
//   · normalizeLang 别名表与未知语言；
//   · collectMathTargets 的过滤（已 done/error 的跳过）；
//   · Node（无 document）下 hydrateMath / hydrateCode / hydrateRichContent 返回空统计且不抛、不标记；
//   · 用 createRequire 在 Node 里加载 vendor/katex 验证 renderToString（含 trust:false 的 \href）；
//   · 用 vm 注入最小 global 加载 vendor/prism bundle 验证高亮（Node 下 UMD 依赖 document，需绕开自动高亮）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import test from 'node:test'

import { hydrateCode, normalizeLang, PRISM_LANG_ALIASES } from '../web/build/render/md-highlight.js'
import { collectMathTargets, hydrateMath } from '../web/build/render/md-math.js'
import { hydrateRichContent } from '../web/build/render/md-hydrate.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)

// ── fake DOM（只模拟水合用到的最小接口）────────────────────

function fakeElement(attrs = {}) {
  const store = { ...attrs }
  return {
    className: '',
    firstElementChild: null,
    querySelector: null,
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(store, name) ? String(store[name]) : null
    },
    setAttribute(name, value) {
      store[name] = String(value)
    },
  }
}

function fakeRoot(children) {
  return { querySelectorAll: () => children }
}

const isNode = typeof document === 'undefined'

// ── normalizeLang ────────────────────────────────────────

test('normalizeLang：常见别名归一', () => {
  assert.equal(normalizeLang('js'), 'javascript')
  assert.equal(normalizeLang('JavaScript'), 'javascript')
  assert.equal(normalizeLang(' language-ts '), 'typescript')
  assert.equal(normalizeLang('sh'), 'bash')
  assert.equal(normalizeLang('shell'), 'bash')
  assert.equal(normalizeLang('zsh'), 'bash')
  assert.equal(normalizeLang('py'), 'python')
  assert.equal(normalizeLang('yml'), 'yaml')
  assert.equal(normalizeLang('xml'), 'markup')
  assert.equal(normalizeLang('html'), 'markup')
  assert.equal(normalizeLang('c++'), 'cpp')
  assert.equal(normalizeLang('rs'), 'rust')
})

test('normalizeLang：纯文本与未知语言返回空串', () => {
  for (const raw of ['', '   ', 'text', 'txt', 'plaintext', 'foobar', 'brainfuck', null, undefined]) {
    assert.equal(normalizeLang(raw), '', `${String(raw)} 应为空`)
  }
})

test('PRISM_LANG_ALIASES：值都在 bundle 语言清单内（或空串）', () => {
  const known = new Set([
    'javascript', 'jsx', 'typescript', 'tsx', 'json', 'bash', 'powershell', 'python',
    'java', 'kotlin', 'sql', 'yaml', 'markup', 'markdown', 'diff', 'c', 'cpp', 'go', 'rust', 'css',
  ])
  for (const [alias, lang] of Object.entries(PRISM_LANG_ALIASES)) {
    assert.ok(lang === '' || known.has(lang), `${alias} → ${lang} 不在 bundle 语言清单内`)
  }
})

// ── collectMathTargets ───────────────────────────────────

test('collectMathTargets：无 root / 非浏览器容器返回空数组', () => {
  assert.deepEqual(collectMathTargets(null), [])
  assert.deepEqual(collectMathTargets(undefined), [])
  assert.deepEqual(collectMathTargets({}), [])
})

test('collectMathTargets：跳过已水合（done/error）的节点', () => {
  const fresh = fakeElement({ 'data-latex': 'E=mc^2' })
  const done = fakeElement({ 'data-latex': 'x', 'data-md-math': 'done' })
  const failed = fakeElement({ 'data-latex': 'y', 'data-md-math': 'error' })
  const targets = collectMathTargets(fakeRoot([fresh, done, failed]))
  assert.equal(targets.length, 1)
  assert.equal(targets[0], fresh)
})

// ── Node 环境：不加载、不标记、不抛 ─────────────────────────

test('Node 环境：hydrateMath 无 document 时返回空统计且不标记', async () => {
  assert.ok(isNode, '本用例只在无 document 的环境下有意义')
  const el = fakeElement({ 'data-latex': 'E=mc^2', 'data-display': '0' })
  const stats = await hydrateMath(fakeRoot([el]))
  assert.deepEqual(stats, { rendered: 0, failed: 0 })
  assert.equal(el.getAttribute('data-md-math'), null, 'Node 下不应写入 data-md-math')
})

test('Node 环境：hydrateCode 统计 skipped，但不加载/不标记', async () => {
  const code = fakeElement()
  const pre = fakeElement({ 'data-lang': 'js' })
  pre.querySelector = () => code
  const unknownLang = fakeElement({ 'data-lang': 'foobar' })
  unknownLang.querySelector = () => fakeElement()

  const stats = await hydrateCode(fakeRoot([pre, unknownLang]))
  assert.deepEqual(stats, { rendered: 0, skipped: 1, failed: 0 })
  assert.equal(pre.getAttribute('data-md-code'), null, 'Node 下不应写入 data-md-code')
})

test('hydrateRichContent：非浏览器 / 空 root 返回零统计且不抛', async () => {
  for (const root of [null, undefined, {}]) {
    const stats = await hydrateRichContent(root)
    assert.deepEqual(stats, {
      math: { rendered: 0, failed: 0 },
      code: { rendered: 0, skipped: 0, failed: 0 },
    })
  }
})

// ── vendor 加载（Node 内验证产物可用）──────────────────────

test('vendor/katex：createRequire 可加载，renderToString 输出 katex 结构', () => {
  const katex = require('../web/vendor/katex/katex.min.js')
  assert.equal(typeof katex.renderToString, 'function')
  const html = katex.renderToString('E=mc^2', { throwOnError: false })
  assert.ok(html.includes('katex'), '输出应含 katex 类名')
  const display = katex.renderToString('a^2+b^2', { displayMode: true, throwOnError: false })
  assert.ok(display.includes('katex-display'), 'displayMode 应输出 katex-display')
})

test('vendor/katex：trust:false 下 \\href{javascript:…} 不产生可执行链接', () => {
  const katex = require('../web/vendor/katex/katex.min.js')
  let html = ''
  try {
    html = katex.renderToString('\\href{javascript:alert(1)}{点我}', {
      throwOnError: false,
      strict: 'ignore',
      trust: false,
    })
  } catch {
    // 某些版本会直接抛 ParseError——不产生输出同样安全
    return
  }
  assert.ok(!/href="javascript:/i.test(html), `不应出现 javascript: 链接：${html.slice(0, 200)}`)
})

test('vendor/prism：vm 注入最小 window 后可加载并高亮（bundle 在 Node 下依赖 document）', () => {
  const file = path.join(HERE, '..', 'web', 'vendor', 'prism', 'prism.bundle.js')
  const source = fs.readFileSync(file, 'utf8')
  // bundle 末尾在非 manual 模式会读 document.readyState；用 window.Prism.manual 跳开自动高亮。
  const sandbox = {
    window: { Prism: { manual: true } },
    module: { exports: {} },
    exports: {},
    console,
    setTimeout,
    clearTimeout,
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'prism.bundle.js' })
  const prism = sandbox.module.exports || sandbox.Prism
  assert.ok(prism && prism.languages, '应导出 Prism 对象')
  for (const lang of ['markup', 'css', 'javascript', 'typescript', 'bash', 'python', 'json', 'yaml', 'markdown', 'diff', 'go', 'rust']) {
    assert.ok(prism.languages[lang], `缺少语言 ${lang}`)
  }
  assert.equal(prism.languages.foobar, undefined)
  const html = prism.highlight('const a = 1', prism.languages.javascript, 'javascript')
  assert.ok(html.includes('token'), '高亮结果应含 token class')
})
