// boot-check.js 的行为测试：node test/boot-check.test.mjs
//
// boot-check.js 是 <head> 里同步执行的 classic 脚本，负责在老内核上把 body
// 换成「浏览器版本过低」提示。这里用 node:vm 在最小沙箱里跑真实源码：
//   - 现代 Chromium（Chrome/124）+ 能力齐全 → 不动 body；
//   - Chrome/80 / Firefox<88 / Safari<14 → 替换 body 并列出缺失项；
//   - 缺 fetch / AbortController / indexedDB / CSS.supports → 替换 body；
//   - 页面还在 loading → 等 DOMContentLoaded 再替换。
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const SOURCE = readFileSync(new URL('../web/boot-check.js', import.meta.url), 'utf8')

const MODERN_CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const LEGACY_CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/80.0.3987.162 Safari/537.36'
const LEGACY_FIREFOX_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:87.0) Gecko/20100101 Firefox/87.0'
const MODERN_FIREFOX_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0'
const LEGACY_SAFARI_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.1.2 Safari/605.1.15'
const MODERN_SAFARI_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15'

/**
 * 在最小沙箱里执行 boot-check.js。
 *
 * @param {object} [options]
 * @param {string} [options.userAgent] 导航器 UA
 * @param {'loading'|'complete'} [options.readyState] document.readyState
 * @param {Array<'fetch'|'abortController'|'indexedDB'|'CSS'>} [options.missing] 故意缺失的能力
 * @param {(feature: string, value: string) => boolean} [options.cssSupports] CSS.supports 桩
 * @returns {{body: {innerHTML: string}, fireDomContentLoaded: () => void}}
 */
function runBootCheck(options = {}) {
  const {
    userAgent = MODERN_CHROME_UA,
    readyState = 'complete',
    missing = [],
    cssSupports = () => true,
  } = options

  const listeners = {}
  const body = { innerHTML: '' }
  const document = {
    readyState,
    body,
    addEventListener(type, handler) {
      ;(listeners[type] ??= []).push(handler)
    },
  }

  // boot-check.js 读的是 window.*（不是裸全局），所以能力都挂在 window 上；
  // navigator 同时挂 window 与全局，兼容两种写法。
  const navigator = { userAgent }
  const window = { navigator }
  if (!missing.includes('fetch')) window.fetch = () => Promise.resolve()
  if (!missing.includes('abortController')) window.AbortController = function AbortController() {}
  if (!missing.includes('indexedDB')) window.indexedDB = {}
  if (!missing.includes('CSS')) window.CSS = { supports: cssSupports }

  vm.runInNewContext(SOURCE, { window, navigator, document }, { filename: 'boot-check.js' })

  return {
    body,
    fireDomContentLoaded() {
      for (const handler of listeners.DOMContentLoaded ?? []) handler()
    },
  }
}

// ── 版本与能力都满足 ────────────────────────────────────

test('Chrome/124 + 能力齐全：不替换 body', () => {
  const result = runBootCheck()
  assert.equal(result.body.innerHTML, '')
})

test('Firefox >= 88 / Safari >= 14 + 能力齐全：不替换 body', () => {
  assert.equal(runBootCheck({ userAgent: MODERN_FIREFOX_UA }).body.innerHTML, '')
  assert.equal(runBootCheck({ userAgent: MODERN_SAFARI_UA }).body.innerHTML, '')
})

// ── 老内核 ──────────────────────────────────────────────

test('Chrome/80：替换 body，提示「浏览器版本过低」与 Chrome 88', () => {
  const result = runBootCheck({ userAgent: LEGACY_CHROME_UA })
  assert.notEqual(result.body.innerHTML, '')
  assert.ok(result.body.innerHTML.includes('浏览器版本过低'))
  assert.ok(result.body.innerHTML.includes('Chrome 88'))
  assert.ok(result.body.innerHTML.includes('内核版本过低'))
  assert.ok(result.body.innerHTML.includes(LEGACY_CHROME_UA), '提示页应带 UA 便于排查')
})

test('Firefox/87 替换 body；Firefox/128 不替换', () => {
  const legacy = runBootCheck({ userAgent: LEGACY_FIREFOX_UA })
  assert.ok(legacy.body.innerHTML.includes('浏览器版本过低'))
  assert.ok(legacy.body.innerHTML.includes('内核版本过低'))
  assert.equal(runBootCheck({ userAgent: MODERN_FIREFOX_UA }).body.innerHTML, '')
})

test('Safari/13 替换 body；Safari/17 不替换', () => {
  const legacy = runBootCheck({ userAgent: LEGACY_SAFARI_UA })
  assert.ok(legacy.body.innerHTML.includes('浏览器版本过低'))
  assert.equal(runBootCheck({ userAgent: MODERN_SAFARI_UA }).body.innerHTML, '')
})

// ── 能力探测 ────────────────────────────────────────────

test('缺 window.fetch：替换 body 并列出「fetch / AbortController」', () => {
  const result = runBootCheck({ missing: ['fetch'] })
  assert.notEqual(result.body.innerHTML, '')
  assert.ok(result.body.innerHTML.includes('浏览器版本过低'))
  assert.ok(result.body.innerHTML.includes('fetch / AbortController'))
})

test('缺 window.AbortController：替换 body 并列出「fetch / AbortController」', () => {
  const result = runBootCheck({ missing: ['abortController'] })
  assert.notEqual(result.body.innerHTML, '')
  assert.ok(result.body.innerHTML.includes('fetch / AbortController'))
})

test('缺 window.indexedDB：替换 body 并列出「IndexedDB（文件库）」', () => {
  const result = runBootCheck({ missing: ['indexedDB'] })
  assert.notEqual(result.body.innerHTML, '')
  assert.ok(result.body.innerHTML.includes('浏览器版本过低'))
  assert.ok(result.body.innerHTML.includes('IndexedDB（文件库）'))
})

test('CSS.supports 返回 false：替换 body 并列出「CSS aspect-ratio」', () => {
  const result = runBootCheck({ cssSupports: () => false })
  assert.notEqual(result.body.innerHTML, '')
  assert.ok(result.body.innerHTML.includes('CSS aspect-ratio'))
})

test('没有 window.CSS.supports：替换 body 并列出「CSS.supports」', () => {
  const result = runBootCheck({ missing: ['CSS'] })
  assert.notEqual(result.body.innerHTML, '')
  assert.ok(result.body.innerHTML.includes('CSS.supports'))
})

test('多个问题同时存在：全部列出，中文顿号分隔', () => {
  const result = runBootCheck({
    userAgent: LEGACY_CHROME_UA,
    missing: ['fetch', 'indexedDB'],
    cssSupports: () => false,
  })
  assert.ok(result.body.innerHTML.includes('内核版本过低（Chrome 88+）'))
  assert.ok(result.body.innerHTML.includes('CSS aspect-ratio'))
  assert.ok(result.body.innerHTML.includes('fetch / AbortController'))
  assert.ok(result.body.innerHTML.includes('IndexedDB（文件库）'))
  assert.ok(result.body.innerHTML.includes('、'), '多个问题用「、」连接')
})

// ── 执行时机 ────────────────────────────────────────────

test('readyState=loading：先不替换，DOMContentLoaded 之后才替换', () => {
  const result = runBootCheck({ userAgent: LEGACY_CHROME_UA, readyState: 'loading' })
  assert.equal(result.body.innerHTML, '', 'loading 阶段不能碰 body')
  result.fireDomContentLoaded()
  assert.ok(result.body.innerHTML.includes('浏览器版本过低'))
})

test('readyState=complete：立即替换（不依赖 DOMContentLoaded）', () => {
  const result = runBootCheck({ userAgent: LEGACY_CHROME_UA, readyState: 'complete' })
  assert.ok(result.body.innerHTML.includes('浏览器版本过低'))
})

// ── 源码约束（classic / 零 eval）─────────────────────────

/** 去掉「整行注释」（行首是 //、*、/*）：注释解释「不用 new Function」不算使用。 */
function stripCommentLines(source) {
  return source
    .split('\n')
    .filter((line) => {
      const trimmed = line.trimStart()
      return !(trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*'))
    })
    .join('\n')
}

test('源码零 eval：无 eval( / new Function( / document.write(', () => {
  const source = stripCommentLines(SOURCE)
  assert.equal(/\beval\s*\(/.test(source), false)
  assert.equal(/new\s+Function\s*\(/.test(source), false)
  assert.equal(/document\.write\s*\(/.test(source), false)
})

test('源码是 ES5 classic 脚本：无 =>/模板串/let/const/async/class，且无 import/export', () => {
  const source = stripCommentLines(SOURCE)
  const banned = [
    ['箭头函数 =>', /=>/],
    ['模板字符串 `', /`/],
    ['let 声明', /\blet\s+[A-Za-z_$]/],
    ['const 声明', /\bconst\s+/],
    ['async', /\basync\b/],
    ['class 声明', /\bclass\s+[A-Za-z_$]/],
    ['import/export', /\b(?:import|export)\b/],
  ]
  for (const [label, pattern] of banned) {
    assert.equal(source.match(pattern), null, `boot-check.js 含 ES6 语法「${label}」`)
  }
  assert.match(source, /\bvar\b/, '应使用 var 声明')
  assert.match(source, /\bfunction\b/, '应使用 function 声明')
})
