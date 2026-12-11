// @ts-nocheck —— TS 迁移 P1 临时标记：本文件只做搬移，P2–P4 分阶段补类型后移除
// 聊天页 Markdown 渲染器（纯函数，不依赖 DOM）。
//
// 输入：消息的原始 markdown 文本（agent 输出，来自桥接，未做任何转换）。
// 输出：安全的 HTML 字符串。
//
// 安全不变量（必须保持）：
//   1. 所有来自消息的文本都经过 escapeHtml()；
//   2. 输出的标签全部由本模块生成，只使用白名单标签与白名单 class；
//   3. 链接只允许 http/https/mailto，其他 scheme 按普通文本输出；
//   4. 公式不在这里渲染成 KaTeX，只输出带 data-latex 的占位节点，由 md-math.mjs 懒加载后水合。
//
// 为什么在 node 里也能单测：全部是字符串处理，不碰 document（test/markdown.test.mjs）。

/** 气泡字符上限：超过就走「截断 + 查看详情」。 */
export const SUMMARY_LIMIT = 200

/** 控制字符（占位符 \u0001 除外，见 mathToken）。用户文本里的控制字符一律去掉。 */
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g

const ESCAPE_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

/** HTML 转义（消息文本进入输出的唯一通道）。 */
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(CONTROL_CHARS, '')
    .replace(/[&<>"']/g, (ch) => ESCAPE_MAP[ch])
}

/** 按 Unicode code point 数长度（emoji/生僻字算 1）。 */
export function charLength(text) {
  let count = 0
  for (const _ of String(text ?? '')) count += 1
  return count
}

/** 是否超过字符上限；数到 limit 就停，不扫完整串。 */
export function exceedsLimit(text, limit = SUMMARY_LIMIT) {
  const max = Math.max(0, Math.floor(Number(limit) || 0))
  if (max <= 0) return false
  let count = 0
  for (const _ of String(text ?? '')) {
    count += 1
    if (count > max) return true
  }
  return false
}

/** 按 code point 截断，不会切出半个代理对。 */
export function sliceChars(text, limit = SUMMARY_LIMIT) {
  const max = Math.max(0, Math.floor(Number(limit) || 0))
  const source = String(text ?? '')
  if (max <= 0) return ''
  let out = ''
  let count = 0
  for (const ch of source) {
    if (count >= max) return out
    out += ch
    count += 1
  }
  return out
}

// ── 公式占位 ────────────────────────────────────────────────
// 先把公式抽出来换成 \u0001M<idx>\u0001，等 Markdown 行内解析完再放回，
// 避免 LaTeX 里的 _ * \ 被强调/转义规则吃掉。

const MATH_TOKEN_RE = /\u0001M(\d+)\u0001/g

function mathToken(index) {
  return `\u0001M${index}\u0001`
}

function mathHtml(item) {
  const latex = escapeHtml(item.tex)
  const display = item.display ? '1' : '0'
  const cls = item.display ? 'md-math md-math-block' : 'md-math'
  // 未水合前显示 LaTeX 原文；md-math.mjs 会用 data-latex 渲染成 KaTeX。
  return `<span class="${cls}" data-display="${display}" data-latex="${latex}">${latex}</span>`
}

/** 行内公式规则：`$...$`（排除 $5 这类价格）、`\(...\)`、同一行的 `$$...$$`。 */
function replaceInlineMath(line, items) {
  let out = ''
  let i = 0
  let inCode = false
  const source = String(line ?? '')
  while (i < source.length) {
    const ch = source[i]
    if (ch === '\\' && source[i + 1] === '$') {
      // 转义的价格符号：保留反斜杠，让后面的行内解析还原成字面 $
      out += '\\$'
      i += 2
      continue
    }
    if (ch === '`') {
      inCode = !inCode
      out += ch
      i += 1
      continue
    }
    if (!inCode && ch === '\\' && source[i + 1] === '(') {
      const end = source.indexOf('\\)', i + 2)
      if (end > i + 2) {
        items.push({ tex: source.slice(i + 2, end), display: false })
        out += mathToken(items.length - 1)
        i = end + 2
        continue
      }
    }
    if (!inCode && ch === '$') {
      if (source.startsWith('$$', i)) {
        const end = source.indexOf('$$', i + 2)
        if (end > i + 2) {
          items.push({ tex: source.slice(i + 2, end).trim(), display: true })
          out += mathToken(items.length - 1)
          i = end + 2
          continue
        }
      }
      const next = source[i + 1]
      if (next && !/\s/.test(next) && !/\d/.test(next)) {
        let j = i + 1
        let end = -1
        while (j < source.length) {
          if (source[j] === '$' && source[j - 1] !== '\\') {
            end = j
            break
          }
          j += 1
        }
        if (end > i + 1) {
          const tex = source.slice(i + 1, end)
          // 价格规则只看开头：`$` 后紧跟数字/空格的不算公式（`$5`），
          // 结尾是数字是正常公式（`$x^2$`），不能排除。
          const bad = tex.trim() === '' || /^\s/.test(tex) || /\s$/.test(tex)
          if (!bad) {
            items.push({ tex: tex.trim(), display: false })
            out += mathToken(items.length - 1)
            i = end + 1
            continue
          }
        }
      }
    }
    out += ch
    i += 1
  }
  return out
}

/** 抽公式：跳过围栏代码块；块级 `$$`/`\[` 支持跨行。 */
function extractMath(source) {
  const items = []
  const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n')
  const out = []
  let inFence = false
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]
    if (/^\s*```/.test(raw)) {
      inFence = !inFence
      out.push(raw)
      continue
    }
    if (inFence) {
      out.push(raw)
      continue
    }
    const trimmed = raw.trim()
    const close = trimmed.startsWith('$$') ? '$$' : trimmed.startsWith('\\[') ? '\\]' : ''
    if (close) {
      const after = trimmed.slice(2)
      const end = after.indexOf(close)
      if (end >= 0) {
        items.push({ tex: after.slice(0, end).trim(), display: true })
        out.push(mathToken(items.length - 1))
        continue
      }
      const parts = [after]
      let found = false
      let j = i + 1
      for (; j < lines.length; j += 1) {
        const at = lines[j].indexOf(close)
        if (at >= 0) {
          parts.push(lines[j].slice(0, at))
          found = true
          break
        }
        parts.push(lines[j])
      }
      if (found) {
        items.push({ tex: parts.join('\n').trim(), display: true })
        out.push(mathToken(items.length - 1))
        i = j
        continue
      }
      // 未闭合：原样保留（渲染成文本，不把后面的内容吞掉）
      out.push(raw)
      continue
    }
    out.push(replaceInlineMath(raw, items))
  }
  return { lines: out, items }
}

// ── 行内解析 ────────────────────────────────────────────────

/** 只允许 http/https/mailto；返回转义后的 href，不允许返回 null。 */
function safeHref(raw) {
  const url = String(raw ?? '').trim()
  if (!url) return null
  if (/[\u0000-\u001F\u007F\s]/.test(url)) return null
  if (!/^(https?:\/\/|mailto:)/i.test(url)) return null
  return escapeHtml(url)
}

function renderMathSpan(item) {
  if (!item) return ''
  return mathHtml(item)
}

/** 找闭合定界符（用于 ** / * / ~~）。返回闭合位置，找不到返回 -1。 */
function findCloser(text, from, delim) {
  const at = text.indexOf(delim, from)
  if (at <= from) return -1
  return at
}

function renderInline(input, state) {
  const text = String(input ?? '')
  const math = state?.math ?? []
  let out = ''
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    // 公式占位 token
    if (ch === '\u0001') {
      const end = text.indexOf('\u0001', i + 1)
      if (end > i) {
        const idx = Number(text.slice(i + 2, end))
        out += renderMathSpan(math[idx])
        i = end + 1
        continue
      }
    }
    if (ch === '\\' && i + 1 < text.length) {
      out += escapeHtml(text[i + 1])
      i += 2
      continue
    }
    if (ch === '\n') {
      out += '<br>'
      i += 1
      continue
    }
    if (ch === '`') {
      const end = text.indexOf('`', i + 1)
      if (end > i) {
        out += `<code class="md-inline-code">${escapeHtml(text.slice(i + 1, end))}</code>`
        i = end + 1
        continue
      }
      out += escapeHtml(ch)
      i += 1
      continue
    }
    if (text.startsWith('**', i) || text.startsWith('__', i)) {
      const delim = text.slice(i, i + 2)
      const end = findCloser(text, i + 2, delim)
      if (end > 0) {
        out += `<strong>${renderInline(text.slice(i + 2, end), state)}</strong>`
        i = end + 2
        continue
      }
    }
    if (text.startsWith('~~', i)) {
      const end = findCloser(text, i + 2, '~~')
      if (end > 0) {
        out += `<del>${renderInline(text.slice(i + 2, end), state)}</del>`
        i = end + 2
        continue
      }
    }
    if (ch === '*' || ch === '_') {
      const end = findCloser(text, i + 1, ch)
      if (end > 0 && end - i > 1) {
        out += `<em>${renderInline(text.slice(i + 1, end), state)}</em>`
        i = end + 1
        continue
      }
    }
    if (ch === '[') {
      const match = /^\[([^\]\n]*)\]\(([^)\s]+)\)/.exec(text.slice(i))
      if (match) {
        const href = safeHref(match[2])
        if (href) {
          out += `<a href="${href}" rel="noreferrer">${renderInline(match[1], state)}</a>`
          i += match[0].length
          continue
        }
      }
    }
    if (text.startsWith('http://', i) || text.startsWith('https://', i)) {
      const m = /^https?:\/\/[^\s<>"'`]+/i.exec(text.slice(i))
      if (m) {
        const raw = m[0].replace(/[.,;:!?)\]}]+$/, '')
        const href = safeHref(raw)
        if (href) {
          out += `<a href="${href}" rel="noreferrer">${escapeHtml(raw)}</a>`
          i += raw.length
          continue
        }
      }
    }
    out += escapeHtml(ch)
    i += 1
  }
  return out
}

// ── 块级解析 ────────────────────────────────────────────────

const FENCE_RE = /^\s*```(.*)$/
const HEADING_RE = /^(#{1,6})\s+(.*)$/
const HR_RE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/
const QUOTE_RE = /^\s{0,3}>\s?/
const LIST_RE = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/
const TABLE_SEP_RE = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/

function leadingSpaces(line) {
  return /^\s*/.exec(line)[0].length
}

function isListLine(line) {
  return LIST_RE.test(line)
}

function splitRow(line) {
  let s = String(line ?? '').trim()
  if (s.startsWith('|')) s = s.slice(1)
  if (s.endsWith('|')) s = s.slice(0, -1)
  return s.split('|').map((cell) => cell.trim())
}

function alignClass(spec) {
  const s = String(spec ?? '').trim()
  const left = s.startsWith(':')
  const right = s.endsWith(':')
  if (left && right) return 'md-align-center'
  if (right) return 'md-align-right'
  if (left) return 'md-align-left'
  return ''
}

function isTableStart(lines, i) {
  const line = lines[i]
  const next = lines[i + 1]
  if (!line || !next) return false
  if (!line.includes('|')) return false
  if (!next.includes('-')) return false
  if (!TABLE_SEP_RE.test(next)) return false
  return splitRow(next).every((cell) => /^:?-{1,}:?$/.test(cell))
}

function startsBlock(lines, i) {
  const line = lines[i]
  if (!line) return true
  if (FENCE_RE.test(line)) return true
  if (HEADING_RE.test(line)) return true
  if (HR_RE.test(line)) return true
  if (QUOTE_RE.test(line)) return true
  if (isListLine(line)) return true
  if (isTableStart(lines, i)) return true
  return false
}

function renderCodeFence(lines, i, out) {
  const info = FENCE_RE.exec(lines[i])?.[1]?.trim() ?? ''
  const lang = /^[A-Za-z0-9_+-]*/.exec(info)?.[0] ?? ''
  const buf = []
  let j = i + 1
  for (; j < lines.length; j += 1) {
    if (/^\s*```/.test(lines[j])) break
    buf.push(lines[j])
  }
  const attr = lang ? ` data-lang="${escapeHtml(lang)}"` : ''
  out.push(`<pre class="md-code"${attr}><code>${escapeHtml(buf.join('\n'))}</code></pre>`)
  return j < lines.length ? j + 1 : j
}

function renderTable(lines, i, out, state) {
  const header = splitRow(lines[i])
  const aligns = splitRow(lines[i + 1]).map(alignClass)
  const rows = []
  let j = i + 2
  for (; j < lines.length; j += 1) {
    const line = lines[j]
    if (!line.trim() || !line.includes('|')) break
    rows.push(splitRow(line))
  }
  const width = header.length
  const th = header
    .map((cell, idx) => {
      const cls = aligns[idx] ? ` class="${aligns[idx]}"` : ''
      return `<th${cls}>${renderInline(cell, state)}</th>`
    })
    .join('')
  const body = rows
    .map((row) => {
      const tds = []
      for (let c = 0; c < width; c += 1) {
        const cls = aligns[c] ? ` class="${aligns[c]}"` : ''
        tds.push(`<td${cls}>${renderInline(row[c] ?? '', state)}</td>`)
      }
      return `<tr>${tds.join('')}</tr>`
    })
    .join('')
  out.push(
    `<div class="md-table-wrap"><table><thead><tr>${th}</tr></thead>` +
      `<tbody>${body}</tbody></table></div>`,
  )
  return j
}

function renderList(lines, i, out, state, baseIndent) {
  const ordered = /^\s*\d{1,9}[.)]\s+/.test(lines[i])
  const items = []
  let j = i
  while (j < lines.length) {
    const m = LIST_RE.exec(lines[j])
    if (!m) break
    const indent = m[1].length
    if (indent < baseIndent) break
    if (indent > baseIndent) {
      // 缩进更深：作为上一条的子列表
      if (items.length === 0) break
      const nested = []
      j = renderList(lines, j, nested, state, indent)
      items[items.length - 1].children += nested.join('')
      continue
    }
    let text = m[3]
    j += 1
    // 续行（缩进比标记深、又不是列表行）并入当前条目
    while (
      j < lines.length &&
      lines[j].trim() &&
      !isListLine(lines[j]) &&
      leadingSpaces(lines[j]) > baseIndent &&
      !startsBlock(lines, j)
    ) {
      text += `\n${lines[j].trim()}`
      j += 1
    }
    items.push({ text, children: '' })
  }
  const tag = ordered ? 'ol' : 'ul'
  out.push(
    `<${tag}>` +
      items
        .map((item) => `<li>${renderInline(item.text, state)}${item.children}</li>`)
        .join('') +
      `</${tag}>`,
  )
  return j
}

function renderBlocks(lines, state) {
  const out = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) {
      i += 1
      continue
    }
    if (FENCE_RE.test(line)) {
      i = renderCodeFence(lines, i, out)
      continue
    }
    const h = HEADING_RE.exec(line)
    if (h) {
      const level = h[1].length
      out.push(`<h${level}>${renderInline(h[2], state)}</h${level}>`)
      i += 1
      continue
    }
    if (HR_RE.test(line)) {
      out.push('<hr>')
      i += 1
      continue
    }
    if (QUOTE_RE.test(line)) {
      const buf = []
      while (i < lines.length && QUOTE_RE.test(lines[i])) {
        buf.push(lines[i].replace(QUOTE_RE, ''))
        i += 1
      }
      out.push(`<blockquote>${renderBlocks(buf, state)}</blockquote>`)
      continue
    }
    if (isTableStart(lines, i)) {
      i = renderTable(lines, i, out, state)
      continue
    }
    if (isListLine(line)) {
      i = renderList(lines, i, out, state, leadingSpaces(line))
      continue
    }
    const buf = []
    while (i < lines.length && lines[i].trim() && !startsBlock(lines, i)) {
      buf.push(lines[i])
      i += 1
    }
    if (buf.length > 0) out.push(`<p>${renderInline(buf.join('\n'), state)}</p>`)
  }
  return out.join('')
}

/**
 * 把一条消息的 Markdown 源码渲染成安全 HTML。
 *
 * 不负责公式水合（KaTeX）和代码高亮（Prism）——由 md-math.mjs / md-highlight.mjs 后处理。
 * 解析异常不应抛出：调用方按原文回退（见 message-rows.mjs）。
 */
export function renderMarkdown(source) {
  const text = String(source ?? '').replace(/\r\n?/g, '\n')
  if (!text.trim()) return ''
  const { lines, items } = extractMath(text)
  const state = { math: items }
  const html = renderBlocks(lines, state)
  // 兜底：极少数漏网的占位 token（例如从异常结构里漏出来）按 LaTeX 原文显示
  return html.replace(MATH_TOKEN_RE, (_, idx) => escapeHtml(items[Number(idx)]?.tex ?? ''))
}
