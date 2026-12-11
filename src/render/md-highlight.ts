// @ts-nocheck —— TS 迁移 P1 临时标记：本文件只做搬移，P2–P4 分阶段补类型后移除
// 代码块高亮：把 markdown.mjs 输出的 <pre class="md-code" data-lang="js"><code>…
// 在懒加载 Prism 之后替换成高亮结果。
//
// 约定：
//   · 只有出现「已知语言」的代码块时才注入 vendor/prism 的 script + link（各一次，Promise 缓存）；
//   · 语言先经 normalizeLang 归一；未知/空语言保持纯文本，绝不强行猜；
//   · 成功标 data-md-code="done"、失败标 "error"，都只动代码块，失败不抛；
//   · 模块顶层不访问 document/window（Node 下 import 安全）。
//
// 为什么选 Prism 而不是 highlight.js：agent 的围栏基本都带语言，按围栏语言只跑一种语法，
// 低端 WebView 上比 hljs 的自动识别（每块试几十种语法）便宜得多。

const PRISM_JS = assetUrl('./vendor/prism/prism.bundle.js')
const PRISM_CSS = assetUrl('./vendor/prism/prism-light.css')

/**
 * 资源 URL 基于页面文档解析：构建产物在 web/build/ 下，比源码深一层，
 * 用 import.meta.url 会算到 web/build/vendor（不存在）。
 * 非浏览器环境（单测）没有 document.baseURI，退回一个占位基址。
 */
function assetUrl(relative) {
  const base = typeof document !== 'undefined' && document.baseURI ? document.baseURI : 'http://localhost/'
  return new URL(relative, base).href
}
/**
 * 围栏语言别名 → Prism 语言名。
 * 值必须是 prism.bundle.js 里实际打包的语言（见 web/vendor/README.md）；空串表示“不处理”。
 */
export const PRISM_LANG_ALIASES = {
  js: 'javascript',
  javascript: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  ts: 'typescript',
  typescript: 'typescript',
  tsx: 'tsx',
  json: 'json',
  jsonc: 'json',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  bash: 'bash',
  ps1: 'powershell',
  powershell: 'powershell',
  py: 'python',
  python: 'python',
  java: 'java',
  kt: 'kotlin',
  kotlin: 'kotlin',
  sql: 'sql',
  yml: 'yaml',
  yaml: 'yaml',
  xml: 'markup',
  html: 'markup',
  svg: 'markup',
  markup: 'markup',
  md: 'markdown',
  markdown: 'markdown',
  diff: 'diff',
  patch: 'diff',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cxx: 'cpp',
  cc: 'cpp',
  'c++': 'cpp',
  go: 'go',
  golang: 'go',
  rust: 'rust',
  rs: 'rust',
  css: 'css',
  text: '',
  txt: '',
  plain: '',
  plaintext: '',
}

/** bundle 里实际可用的 Prism 语言（用于判断“值不值得加载 Prism”）。 */
const KNOWN_LANGS = new Set(Object.values(PRISM_LANG_ALIASES).filter(Boolean))

/** Prism 加载 Promise（成功/失败都缓存）。 */
let prismPromise = null

function hasDocument() {
  return typeof document !== 'undefined' && document !== null && typeof document.createElement === 'function'
}

/**
 * 归一化代码围栏语言。
 *
 * @param {string} raw 围栏 info 的第一个 token（如 "js"、"ts"、"yaml"）
 * @returns {string} Prism 语言名；未知/空/纯文本返回 ''
 */
export function normalizeLang(raw) {
  const key = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/^language-/, '')
  if (!key) return ''
  return Object.prototype.hasOwnProperty.call(PRISM_LANG_ALIASES, key) ? PRISM_LANG_ALIASES[key] : ''
}

function injectPrismCss() {
  return new Promise((resolve) => {
    if (!hasDocument()) {
      resolve(false)
      return
    }
    try {
      if (document.querySelector && document.querySelector('link[data-md-prism-css]')) {
        resolve(true)
        return
      }
      const link = document.createElement('link')
      link.rel = 'stylesheet'
      link.href = PRISM_CSS
      link.setAttribute('data-md-prism-css', '')
      link.onload = () => resolve(true)
      link.onerror = () => resolve(false)
      ;(document.head || document.documentElement).appendChild(link)
    } catch {
      resolve(false)
    }
  })
}

function injectPrismScript() {
  return new Promise((resolve, reject) => {
    if (!hasDocument()) {
      reject(new Error('no document'))
      return
    }
    const win = typeof window !== 'undefined' ? window : null
    if (win && win.Prism && typeof win.Prism.highlightElement === 'function') {
      resolve(win.Prism)
      return
    }
    try {
      const existing = document.querySelector && document.querySelector('script[data-md-lib="prism"]')
      if (existing) {
        existing.addEventListener('load', () => resolve(win?.Prism ?? null))
        existing.addEventListener('error', () => reject(new Error('Prism 加载失败')))
        return
      }
      const script = document.createElement('script')
      script.src = PRISM_JS
      script.async = true
      script.setAttribute('data-md-lib', 'prism')
      script.onload = () => resolve((typeof window !== 'undefined' ? window.Prism : null) ?? null)
      script.onerror = () => reject(new Error('Prism 加载失败'))
      // 手动模式：避免 Prism 加载后自己 rAF 扫全页高亮（我们只要自己的代码块）
      try {
        if (win) {
          if (!win.Prism) win.Prism = {}
          win.Prism.manual = true
        }
      } catch {
        // 忽略只读 window
      }
      ;(document.head || document.documentElement).appendChild(script)
    } catch (error) {
      reject(error)
    }
  })
}

function loadPrism() {
  if (prismPromise) return prismPromise
  prismPromise = Promise.all([injectPrismScript(), injectPrismCss()]).then(([prism]) => {
    if (!prism || typeof prism.highlightElement !== 'function') throw new Error('Prism 未就绪')
    return prism
  })
  return prismPromise
}

function mark(pre, state) {
  try {
    pre.setAttribute('data-md-code', state)
  } catch {
    // 忽略只读环境
  }
}

/** 收集 root 内待高亮的代码块（语言未知的也会返回，交给调用方计数/跳过）。 */
function collectCodeTargets(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return []
  let pres
  try {
    pres = root.querySelectorAll('pre.md-code[data-lang]')
  } catch {
    return []
  }
  const out = []
  for (const pre of Array.from(pres ?? [])) {
    if (!pre || typeof pre.getAttribute !== 'function') continue
    if (pre.getAttribute('data-md-code')) continue
    const lang = normalizeLang(pre.getAttribute('data-lang'))
    let code = null
    try {
      code = pre.querySelector ? pre.querySelector('code') : null
    } catch {
      code = null
    }
    if (!code && pre.firstElementChild) code = pre.firstElementChild
    out.push({ pre, code, lang })
  }
  return out
}

/** Prism.highlightElement 从 class 里识别语言：补一个 language-<lang>。 */
function ensureLanguageClass(code, lang) {
  try {
    if (code.classList && typeof code.classList.add === 'function') {
      code.classList.add(`language-${lang}`)
      return
    }
  } catch {
    // 退化到字符串拼接
  }
  try {
    const current = String(code.className ?? '')
    if (!current.includes(`language-${lang}`)) code.className = `${current} language-${lang}`.trim()
  } catch {
    // 只读环境忽略
  }
}

/**
 * 水合 root 内的代码块（懒加载 Prism + 按围栏语言高亮）。
 *
 * 无目标 / 非浏览器 / 语言全部不可用时直接返回，不注入资源、不抛异常。
 *
 * @param {ParentNode|null} root
 * @returns {Promise<{rendered: number, skipped: number, failed: number}>}
 */
export async function hydrateCode(root) {
  const stats = { rendered: 0, skipped: 0, failed: 0 }
  const targets = collectCodeTargets(root)
  if (targets.length === 0) return stats

  const runnable = []
  for (const target of targets) {
    if (target.lang && KNOWN_LANGS.has(target.lang) && target.code) runnable.push(target)
    else stats.skipped += 1
  }
  if (runnable.length === 0 || !hasDocument()) return stats

  let prism = null
  try {
    prism = await loadPrism()
  } catch {
    prism = null
  }
  if (!prism || typeof prism.highlightElement !== 'function' || !prism.languages) {
    for (const target of runnable) mark(target.pre, 'error')
    stats.failed = runnable.length
    return stats
  }

  for (const target of runnable) {
    const language = prism.languages[target.lang]
    if (!language) {
      stats.skipped += 1
      continue
    }
    try {
      // 先标 done 再高亮：即使高亮过程抛错也不会被下一次扫描重复处理
      mark(target.pre, 'done')
      ensureLanguageClass(target.code, target.lang)
      prism.highlightElement(target.code)
      // WebView 里高亮后偶尔会把 pre 的横向滚动位置定在末尾（表现为代码左边被裁掉），
      // 刚渲染完用户还没滚动，显式归零最稳。
      try {
        if (target.pre && typeof target.pre.scrollLeft === 'number') target.pre.scrollLeft = 0
      } catch {
        // 忽略只读环境
      }
      stats.rendered += 1
    } catch {
      mark(target.pre, 'error')
      stats.failed += 1
    }
  }
  return stats
}
