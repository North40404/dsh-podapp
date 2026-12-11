// CSP 加固的静态一致性测试：node test/csp-policy.test.mjs
//
// 只读断言，不需要浏览器。锁住四件事：
//   1) web/csp.mjs 的 CSP_POLICY 与方案 §3.2 定稿字符串逐字一致（含指令顺序）；
//   2) web/index.html 的 <meta http-equiv="Content-Security-Policy"> 与 CSP_POLICY
//      逐字一致，且紧跟 charset、位于第一个 <link>/<script> 之前——CSP meta 只对
//      其后的资源生效，位置错了等于形同虚设；
//   3) index.html 不再有内联脚本、<style>、on* 事件属性、eval 类代码；
//   4) 全站源码（src/ 的 TS、web/boot-check.js、web/vendor 的第三方库）没有 eval /
//      new Function / document.write；boot-check.js 是 ES5 classic 脚本（老内核也要能
//      解析，才轮得到它显示「浏览器版本过低」提示）。
//
// 注意：TS 迁移后源码在 src/，web/build/ 是构建产物（由 src 生成），
// 本测试扫「手写源码」，构建产物不重复扫。
import assert from 'node:assert/strict'
import test from 'node:test'
import { readdirSync, readFileSync } from 'node:fs'

import { CSP_POLICY } from '../web/build/csp/policy.js'

// 方案 §3.2 的定稿字符串：单行、指令间 "; " 分隔、无尾分号、顺序固定。
// 这里再写一遍，任何一侧改动都会让断言失败，防止「改一处漏一处」。
const FINAL_POLICY =
  "default-src 'self'; script-src 'self'; script-src-attr 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http: https:; media-src 'self' blob: data:; font-src 'self'; connect-src 'self' http: https:; frame-src 'self'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"

// 13 个 directive；§3.3 表格里 object-src / base-uri / form-action 合成一行约束。
const EXPECTED_DIRECTIVE_NAMES = [
  'default-src',
  'script-src',
  'script-src-attr',
  'style-src',
  'img-src',
  'media-src',
  'font-src',
  'connect-src',
  'frame-src',
  'worker-src',
  'object-src',
  'base-uri',
  'form-action',
]

// §3.3 每一行的约束（值按定稿顺序）。最后一行三个 directive 共用一个 'none'。
const POLICY_CONSTRAINTS = [
  { names: ['default-src'], values: ["'self'"] },
  { names: ['script-src'], values: ["'self'"] },
  { names: ['script-src-attr'], values: ["'none'"] },
  { names: ['style-src'], values: ["'self'", "'unsafe-inline'"] },
  { names: ['img-src'], values: ["'self'", 'data:', 'blob:', 'http:', 'https:'] },
  { names: ['media-src'], values: ["'self'", 'blob:', 'data:'] },
  { names: ['font-src'], values: ["'self'"] },
  { names: ['connect-src'], values: ["'self'", 'http:', 'https:'] },
  { names: ['frame-src'], values: ["'self'"] },
  { names: ['worker-src'], values: ["'none'"] },
  { names: ['object-src', 'base-uri', 'form-action'], values: ["'none'"] },
]

const WEB_DIR = new URL('../web/', import.meta.url)
const readWeb = (name) => readFileSync(new URL(name, WEB_DIR), 'utf8')
const INDEX_HTML = readWeb('index.html')

const CSP_META_PATTERN = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"\s*\/?>/gi
const CSP_META_MATCHES = [...INDEX_HTML.matchAll(CSP_META_PATTERN)]

/** 把策略拆成 directive -> 值数组。 */
function parsePolicy(policy) {
  const directives = new Map()
  for (const part of policy.split('; ')) {
    const [name, ...values] = part.split(/\s+/)
    directives.set(name, values)
  }
  return directives
}

/**
 * 去掉「整行注释」，用于「禁用 API / ES5 语法」静态扫描。
 *
 * 注释里解释「为什么不用 new Function」很常见，静态扫描不该把它当成真实使用；
 * 这里只按行首判断（//、*、/*），不碰任何代码行——压缩后的 vendor 只有一行，
 * 用逐字符状态机反而可能被字符串里的 "http://" 误导、把整行当注释吞掉。
 */
function stripCommentLines(source) {
  return source
    .split('\n')
    .filter((line) => {
      const trimmed = line.trimStart()
      return !(trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*'))
    })
    .join('\n')
}

/** 递归列出某个目录下指定扩展名的文件。 */
function listFiles(dirUrl, extensions, prefix = '') {
  const files = []
  for (const entry of readdirSync(dirUrl, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      files.push(...listFiles(new URL(`${entry.name}/`, dirUrl), extensions, relative))
      continue
    }
    const dot = entry.name.lastIndexOf('.')
    if (dot >= 0 && extensions.includes(entry.name.slice(dot).toLowerCase())) {
      files.push({ relative, url: new URL(entry.name, dirUrl) })
    }
  }
  return files
}

const SRC_DIR = new URL('../src/', import.meta.url)

/** 手写源码清单：src 下全部 .ts + web/boot-check.js + web/vendor 下的 .js / .mjs。 */
function listHandWrittenSources() {
  const fromSrc = listFiles(SRC_DIR, ['.ts']).map((file) => ({ ...file, relative: `src/${file.relative}` }))
  const fromWeb = listFiles(WEB_DIR, ['.js', '.mjs']).filter(
    (file) => file.relative === 'boot-check.js' || file.relative.startsWith('vendor/'),
  )
  return [...fromSrc, ...fromWeb]
}

// ── 策略字符串本身 ──────────────────────────────────────

test('CSP_POLICY 与方案 §3.2 定稿字符串逐字一致', () => {
  assert.equal(CSP_POLICY, FINAL_POLICY)
  assert.ok(!CSP_POLICY.includes('\n'), '策略必须是单行')
  assert.ok(!CSP_POLICY.endsWith(';'), '策略不能有尾分号')
  assert.equal(CSP_POLICY, CSP_POLICY.trim(), '策略首尾不能有空白')
  assert.equal(CSP_POLICY.split('; ').length, EXPECTED_DIRECTIVE_NAMES.length)
})

test('策略包含方案要求的全部指令，且顺序固定', () => {
  const directives = parsePolicy(CSP_POLICY)
  assert.deepEqual([...directives.keys()], EXPECTED_DIRECTIVE_NAMES)
})

test('每个指令的值与方案 §3.3 的约束一致（含 object/base/form 均为 none）', () => {
  const directives = parsePolicy(CSP_POLICY)
  for (const constraint of POLICY_CONSTRAINTS) {
    for (const name of constraint.names) {
      assert.deepEqual(directives.get(name), constraint.values, `${name} 的值不符合方案定稿`)
    }
  }
})

test("script-src 只允许 'self'，全串不含 'unsafe-eval'", () => {
  const directives = parsePolicy(CSP_POLICY)
  assert.deepEqual(directives.get('script-src'), ["'self'"])
  assert.ok(!CSP_POLICY.includes('unsafe-eval'), '本批次的目的就是消灭 unsafe-eval')
  assert.ok(!directives.get('script-src').includes("'unsafe-inline'"))
})

test("style-src 保留 'unsafe-inline'，img/connect 放行 http: 与 https:，media 放行 blob:", () => {
  const directives = parsePolicy(CSP_POLICY)
  assert.ok(directives.get('style-src').includes("'unsafe-inline'"), 'KaTeX 内联 style 属性需要')
  for (const name of ['img-src', 'connect-src']) {
    assert.ok(directives.get(name).includes('http:'), `${name} 需要放行本机/局域网 http 中继`)
    assert.ok(directives.get(name).includes('https:'), `${name} 需要放行公网 https 中继`)
  }
  assert.ok(directives.get('img-src').includes('data:'), '头像/表情 data: 需要')
  assert.ok(directives.get('media-src').includes('blob:'), '语音条 blob: 需要')
})

// ── index.html 的 meta 投递 ─────────────────────────────

test('index.html 有且仅有一个 CSP meta，content 与 CSP_POLICY 逐字相同', () => {
  assert.equal(CSP_META_MATCHES.length, 1, '只允许一个 CSP meta（单一事实来源）')
  assert.equal(CSP_META_MATCHES[0][1], CSP_POLICY)
  assert.ok(
    INDEX_HTML.includes('<meta http-equiv="Content-Security-Policy" content="'),
    'meta 必须是 http-equiv + content 的属性形式',
  )
})

test('CSP meta 在 charset 之后，且在第一个 <link> / <script> 之前', () => {
  assert.equal(CSP_META_MATCHES.length, 1)
  const metaIndex = CSP_META_MATCHES[0].index
  const charsetIndex = INDEX_HTML.search(/<meta\s+charset=/i)
  const firstLinkIndex = INDEX_HTML.search(/<link\b/i)
  const firstScriptIndex = INDEX_HTML.search(/<script\b/i)
  assert.ok(charsetIndex >= 0, 'index.html 必须有 <meta charset>')
  assert.ok(metaIndex > charsetIndex, 'CSP meta 必须紧跟 charset 之后')
  assert.ok(firstLinkIndex > metaIndex, 'CSP meta 必须在第一个 <link> 之前')
  assert.ok(firstScriptIndex > metaIndex, 'CSP meta 必须在第一个 <script> 之前')
})

test('第一个 <script> 引用 boot-check.js（内联检测脚本已外置）', () => {
  const firstScriptTag = INDEX_HTML.match(/<script\b[^>]*>/i)?.[0] ?? ''
  assert.match(firstScriptTag, /\bsrc\s*=\s*["']\.\/boot-check\.js["']/i)
  assert.ok(INDEX_HTML.includes('<script src="./boot-check.js"></script>'))
  // 入口指向 TS 构建产物（构建产物不进仓库，构建链由 scripts/build.mjs 负责）
  assert.match(INDEX_HTML, /<script\s+type="module"\s+src="\.\/build\/main\.js"><\/script>/i)
  assert.ok(readWeb('boot-check.js').length > 0, 'boot-check.js 必须存在')
})

test('index.html 无内联脚本、无 <style>、无 on* 事件属性、无 eval 类代码', () => {
  const scriptTags = [...INDEX_HTML.matchAll(/<script\b[^>]*>/gi)].map((match) => match[0])
  assert.ok(scriptTags.length >= 1)
  for (const tag of scriptTags) {
    assert.match(tag, /\bsrc\s*=/i, `每个 <script> 都必须有 src：${tag}`)
  }
  assert.equal(/<script\b[^>]*>\s*[^<\s]/i.test(INDEX_HTML), false, '不能有内联脚本正文')
  assert.equal(/<style[\s>]/i.test(INDEX_HTML), false, '不能有 <style> 标签')
  assert.equal(/\son[a-z]+\s*=/i.test(INDEX_HTML), false, '不能有 on* 内联事件属性')
  assert.equal(/new\s+Function\s*\(/.test(INDEX_HTML), false)
  assert.equal(/\beval\s*\(/.test(INDEX_HTML), false)
  assert.equal(/document\.write\s*\(/.test(INDEX_HTML), false)
})

// ── 全站源码静态扫描 ────────────────────────────────────

test('手写源码（src TS + boot-check + vendor）无 eval / new Function / document.write', () => {
  const files = listHandWrittenSources()
  const relativePaths = files.map((file) => file.relative)
  assert.ok(files.length >= 18, `手写源码文件数异常：${files.length}`)
  assert.ok(relativePaths.includes('src/main.ts'), '扫描范围必须覆盖 src/main.ts')
  assert.ok(relativePaths.includes('boot-check.js'), '扫描范围必须覆盖 boot-check.js')
  assert.ok(relativePaths.includes('vendor/katex/katex.min.js'), '扫描范围必须覆盖 vendor KaTeX')
  assert.ok(relativePaths.includes('vendor/prism/prism.bundle.js'), '扫描范围必须覆盖 vendor Prism')

  const banned = [
    ['eval(', /\beval\s*\(/],
    ['new Function(', /new\s+Function\s*\(/],
    ['document.write(', /document\.write\s*\(/],
  ]
  for (const file of files) {
    const source = stripCommentLines(readFileSync(file.url, 'utf8'))
    for (const [label, pattern] of banned) {
      const match = source.match(pattern)
      assert.equal(match, null, `${file.relative} 使用了被 CSP 禁止的 ${label}：${match?.[0] ?? ''}`)
    }
  }
})

test('boot-check.js 是 ES5 classic 脚本（无箭头函数/模板串/let/const/async/class）', () => {
  const source = stripCommentLines(readWeb('boot-check.js'))
  const banned = [
    ['箭头函数 =>', /=>/],
    ['模板字符串 `', /`/],
    ['let 声明', /\blet\s+[A-Za-z_$]/],
    ['const 声明', /\bconst\s+/],
    ['async', /\basync\b/],
    ['class 声明', /\bclass\s+[A-Za-z_$]/],
    ['import/export（必须是 classic 脚本）', /\b(?:import|export)\b/],
    ['eval(', /\beval\s*\(/],
    ['new Function(', /new\s+Function\s*\(/],
    ['document.write(', /document\.write\s*\(/],
  ]
  for (const [label, pattern] of banned) {
    const match = source.match(pattern)
    assert.equal(match, null, `boot-check.js 含 ES6/禁用语法「${label}」：${match?.[0] ?? ''}`)
  }
  assert.match(source, /\bvar\b/, 'ES5 脚本应使用 var 声明')
  assert.match(source, /\bfunction\b/)
})
