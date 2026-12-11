// @ts-nocheck —— TS 迁移 P1 临时标记：本文件只做搬移，P2–P4 分阶段补类型后移除
// 公式水合：把 markdown.mjs 输出的占位节点懒加载 KaTeX 后渲染成真实公式。
//
// 占位形态（renderer 输出）：
//   <span class="md-math[ md-math-block]" data-display="0|1" data-latex="E=mc^2">E=mc^2</span>
//
// 约定：
//   · 只有真正出现公式时才注入 vendor/katex 的 script + link（各一次，Promise 缓存）；
//   · 成功标 data-md-math="done"、失败标 "error"，两种都保留 LaTeX 原文，且不再重试（幂等）；
//   · 模块顶层不访问 document/window，Node 下 import 必须安全（单测直接 import）。
//
// 为什么懒加载：首屏没有公式时不付 KaTeX 的解析/字体成本；vendor 是本地文件，离线可用。

const KATEX_JS = assetUrl('./vendor/katex/katex.min.js')
const KATEX_CSS = assetUrl('./vendor/katex/katex.min.css')

/**
 * 资源 URL 基于页面文档解析：构建产物在 web/build/ 下，比源码深一层，
 * 用 import.meta.url 会算到 web/build/vendor（不存在）。
 * 非浏览器环境（单测）没有 document.baseURI，退回一个占位基址。
 */
function assetUrl(relative) {
  const base = typeof document !== 'undefined' && document.baseURI ? document.baseURI : 'http://localhost/'
  return new URL(relative, base).href
}
/** KaTeX 加载 Promise（成功/失败都缓存，避免重复注入和重试风暴）。 */
let katexPromise = null

function hasDocument() {
  return typeof document !== 'undefined' && document !== null && typeof document.createElement === 'function'
}

/** 注入 KaTeX 样式；加载失败不算致命（公式仍可用默认字体渲染）。 */
function injectKatexCss() {
  return new Promise((resolve) => {
    if (!hasDocument()) {
      resolve(false)
      return
    }
    try {
      if (document.querySelector && document.querySelector('link[data-md-katex-css]')) {
        resolve(true)
        return
      }
      const link = document.createElement('link')
      link.rel = 'stylesheet'
      link.href = KATEX_CSS
      link.setAttribute('data-md-katex-css', '')
      link.onload = () => resolve(true)
      link.onerror = () => resolve(false)
      ;(document.head || document.documentElement).appendChild(link)
    } catch {
      resolve(false)
    }
  })
}

/** 注入 KaTeX 脚本并等它挂到 window.katex。 */
function injectKatexScript() {
  return new Promise((resolve, reject) => {
    if (!hasDocument()) {
      reject(new Error('no document'))
      return
    }
    const win = typeof window !== 'undefined' ? window : null
    if (win && win.katex && typeof win.katex.render === 'function') {
      resolve(win.katex)
      return
    }
    try {
      const existing = document.querySelector && document.querySelector('script[data-md-lib="katex"]')
      if (existing) {
        existing.addEventListener('load', () => resolve(win?.katex ?? null))
        existing.addEventListener('error', () => reject(new Error('KaTeX 加载失败')))
        return
      }
      const script = document.createElement('script')
      script.src = KATEX_JS
      script.async = true
      script.setAttribute('data-md-lib', 'katex')
      script.onload = () => resolve((typeof window !== 'undefined' ? window.katex : null) ?? null)
      script.onerror = () => reject(new Error('KaTeX 加载失败'))
      ;(document.head || document.documentElement).appendChild(script)
    } catch (error) {
      reject(error)
    }
  })
}

function loadKatex() {
  if (katexPromise) return katexPromise
  katexPromise = Promise.all([injectKatexScript(), injectKatexCss()]).then(([katex]) => {
    if (!katex || typeof katex.render !== 'function') throw new Error('KaTeX 未就绪')
    return katex
  })
  return katexPromise
}

/** 给元素打状态标记（失败也不能影响渲染）。 */
function mark(el, state) {
  try {
    el.setAttribute('data-md-math', state)
  } catch {
    // 极端环境（只读 DOM）下忽略
  }
}

/**
 * 收集 root 内尚未水合的公式占位节点。
 *
 * 只认带 data-latex 的元素；已经有 data-md-math（done/error）的一律跳过，保证幂等。
 *
 * @param {ParentNode|{querySelectorAll?: Function}|null} root
 * @returns {Element[]}
 */
export function collectMathTargets(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return []
  let list
  try {
    list = root.querySelectorAll('[data-latex]')
  } catch {
    return []
  }
  const out = []
  for (const el of Array.from(list ?? [])) {
    if (!el || typeof el.getAttribute !== 'function') continue
    if (el.getAttribute('data-md-math')) continue
    out.push(el)
  }
  return out
}

/**
 * 水合 root 内的公式占位：懒加载 KaTeX，把每个占位替换成公式。
 *
 * 无目标 / 非浏览器环境直接返回 {rendered:0, failed:0}，不注入任何资源、不抛异常。
 *
 * @param {ParentNode|null} root
 * @returns {Promise<{rendered: number, failed: number}>}
 */
export async function hydrateMath(root) {
  const stats = { rendered: 0, failed: 0 }
  const targets = collectMathTargets(root)
  if (targets.length === 0 || !hasDocument()) return stats

  let katex = null
  try {
    katex = await loadKatex()
  } catch {
    katex = null
  }
  if (!katex || typeof katex.render !== 'function') {
    for (const el of targets) mark(el, 'error')
    stats.failed = targets.length
    return stats
  }

  for (const el of targets) {
    const latex = el.getAttribute('data-latex') ?? ''
    const display = el.getAttribute('data-display') === '1'
    try {
      katex.render(latex, el, {
        displayMode: display,
        throwOnError: false,
        strict: 'ignore',
        // 不开放 \href 等可执行/自定义属性，避免公式成为注入面
        trust: false,
      })
      mark(el, 'done')
      stats.rendered += 1
    } catch {
      // render 抛错时保留原文，下次不再尝试
      mark(el, 'error')
      stats.failed += 1
    }
  }
  return stats
}
