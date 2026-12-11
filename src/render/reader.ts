// @ts-nocheck —— TS 迁移 P1 临时标记：本文件只做搬移，P2–P4 分阶段补类型后移除
// 阅读器纯函数：srcdoc 组装、base64 文本解码、渲染预算。
//
// 为什么单独成模块：这三件事都能在 Node 里单测（test/reader.test.mjs），
// 不需要 DOM；app.js 只负责把结果塞进 overlay/iframe。
//
// 安全：srcdoc 里**不引入任何 <script>**，iframe 用 sandbox="allow-same-origin"
// 但不开 allow-scripts —— 就算渲染结果被投毒，也执行不了脚本。

/** 阅读器文本渲染预算：超过就不在应用内预览（不是传输限制）。 */
export const READER_MAX_BYTES = 2 * 1024 * 1024

/**
 * 阅读器 iframe 的文档头。
 *
 * 三个样式表都用相对路径：srcdoc 继承父页面 URL，因此解析的是
 * `web/reader.css`、`web/vendor/katex/katex.min.css`、`web/vendor/prism/prism-light.css`。
 * KaTeX 的字体路径在 katex.min.css 里是相对自身的 `fonts/...`，跟着 vendor 目录走。
 */
const READER_HEAD =
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<title>Pod 阅读器</title>' +
  '<link rel="stylesheet" href="./reader.css">' +
  '<link rel="stylesheet" href="./vendor/katex/katex.min.css">' +
  '<link rel="stylesheet" href="./vendor/prism/prism-light.css">' +
  '</head><body class="reader-page">'

/**
 * 把渲染好的正文 HTML 包成阅读器 iframe 的完整文档。
 *
 * @param {string} bodyHtml 已经过 renderMarkdown + 水合的 HTML（消息、md 附件都走这里）
 * @returns {string}
 */
export function buildReaderSrcdoc(bodyHtml) {
  return `${READER_HEAD}${String(bodyHtml ?? '')}</body></html>`
}

/**
 * base64 → UTF-8 文本（安卓壳 readFile 返回的就是 base64）。
 *
 * 非法 base64 返回空串：调用方按"读取失败"处理，不抛异常。
 *
 * @param {string} b64
 * @returns {string}
 */
export function decodeBase64Utf8(b64) {
  const raw = String(b64 ?? '').replace(/\s+/g, '')
  if (!raw) return ''
  // 先按 base64 字符集与长度做严格校验：atob 对 "abc" 这类缺 padding 的输入是宽容的，
  // 但真实来源（Android Base64.NO_WRAP）一定是补齐的；宁可返回空串按"读取失败"处理。
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(raw)) return ''
  if (raw.length % 4 !== 0) return ''
  let binary = ''
  try {
    if (typeof atob === 'function') {
      binary = atob(raw)
    } else if (typeof Buffer !== 'undefined') {
      // Node 兜底（浏览器没有 Buffer）
      binary = Buffer.from(raw, 'base64').toString('binary')
    } else {
      return ''
    }
  } catch {
    return ''
  }
  try {
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    if (typeof TextDecoder === 'function') return new TextDecoder('utf-8').decode(bytes)
    // 极老环境兜底：手工 percent-encoding 再 decodeURIComponent
    let escaped = ''
    for (let i = 0; i < bytes.length; i += 1) {
      escaped += `%${bytes[i].toString(16).padStart(2, '0')}`
    }
    return decodeURIComponent(escaped)
  } catch {
    return ''
  }
}
