// message-rows Markdown 接入分支的单测：node test/message-rows-md.test.mjs
//
// 用极简 fake DOM 驱动 bubbleNodes()（不需要浏览器）：
//   - agent 短消息 → .bubble-text.md（innerHTML 是渲染结果）
//   - 超限消息（含用户）→ .bubble-text.preview + button.bubble-more
//   - user / system 不渲染 md；system 不截断
//   - mdEnabled=false / 不传 onOpenReader 时回退旧行为
import assert from 'node:assert/strict'
import test from 'node:test'

import { createRowBuilders } from '../web/build/app/components/message-rows.js'

// ── 极简 fake DOM ─────────────────────────────────────────
class FakeText {
  constructor(value) {
    this._value = String(value ?? '')
  }
  get textContent() {
    return this._value
  }
}

class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase()
    this.children = []
    this.attrs = {}
    this.listeners = {}
    this.className = ''
    this.style = {}
    this._text = null
    this._html = null
  }
  set textContent(value) {
    this._text = String(value ?? '')
    this.children = []
  }
  get textContent() {
    if (this.children.length > 0) return this.children.map((child) => child.textContent).join('')
    return this._text ?? ''
  }
  set innerHTML(value) {
    this._html = String(value ?? '')
  }
  get innerHTML() {
    return this._html ?? ''
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node === null || node === undefined || node === false) continue
      this.children.push(node instanceof FakeNode || node instanceof FakeText ? node : new FakeText(node))
    }
  }
  appendChild(node) {
    this.append(node)
    return node
  }
  addEventListener(type, handler) {
    ;(this.listeners[type] ??= []).push(handler)
  }
  click() {
    for (const handler of this.listeners.click ?? []) handler({ stopPropagation() {} })
  }
  setAttribute(key, value) {
    this.attrs[key] = String(value)
  }
  remove() {}
}

function makeNode(tag, props = {}, ...children) {
  const node = new FakeNode(tag)
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null) continue
    if (key === 'class') node.className = value
    else if (key === 'onclick') node.addEventListener('click', value)
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value)
    else if (key === 'text') node.textContent = value
    else node.setAttribute(key, value)
  }
  node.append(...children)
  return node
}

function avatarNode(_source, name, extraClass = '') {
  return makeNode('div', { class: `mini-avatar ${extraClass}`.trim(), text: String(name ?? '').slice(0, 1) || 'A' })
}

const contact = { chatId: 'c1', kind: 'private', name: 'Agent' }
const state = { relayAccount: 'me', contacts: [contact], activeChatId: 'c1', profile: { name: '我' } }

function makeBuilders(extra = {}) {
  return createRowBuilders({
    makeNode,
    avatarNode,
    fmtSize: (bytes) => `${bytes} B`,
    fmtDuration: (sec) => `${sec}s`,
    fileUrl: () => '',
    resolveFileUrl: async () => null,
    openImageViewer: () => {},
    setStatus: () => {},
    nativeFs: () => null,
    state,
    getDisplay: () => ({ typing: true, avatars: true }),
    isMine: (message) => message.role === 'user',
    onAvatarClick: () => {},
    ...extra,
  })
}

function flatten(nodes) {
  const out = []
  for (const node of nodes) {
    out.push(node)
    if (node instanceof FakeNode && node.children.length > 0) out.push(...flatten(node.children))
  }
  return out
}

/** 找出 class 里包含某段文字的第一个节点。 */
function findByClass(nodes, fragment) {
  return flatten(nodes).find((node) => node instanceof FakeNode && String(node.className).includes(fragment))
}

/** 按 class 精确匹配（class 里 token 完全相等）。 */
function byExactClass(nodes, token) {
  return flatten(nodes).filter(
    (node) => node instanceof FakeNode && String(node.className).split(/\s+/).includes(token),
  )
}

// ── 用例 ─────────────────────────────────────────────────

test('agent 短消息渲染为 md，并包含渲染结果', () => {
  const builders = makeBuilders({ mdEnabled: true, mdLimit: 200, onOpenReader: () => {} })
  const nodes = builders.bubbleNodes({ role: 'agent', text: '# 标题\n\n**粗** 和 `code`' }, contact)
  const md = findByClass(nodes, 'md')
  assert.ok(md, '应有 .bubble-text.md')
  assert.equal(md.className, 'bubble-text md')
  assert.match(md.innerHTML, /<h1>标题<\/h1>/)
  assert.match(md.innerHTML, /<strong>粗<\/strong>/)
  assert.equal(byExactClass(nodes, 'preview').length, 0)
})

test('超限 agent 消息：200 字摘要 + 查看详情按钮，点击回调收到原消息', () => {
  const seen = []
  const builders = makeBuilders({ mdEnabled: true, mdLimit: 200, onOpenReader: (message) => seen.push(message) })
  const message = { role: 'agent', text: '长'.repeat(300) }
  const nodes = builders.bubbleNodes(message, contact)
  const preview = findByClass(nodes, 'preview')
  assert.ok(preview, '应有 .bubble-text.preview')
  assert.equal(preview.textContent.length, 201)
  assert.ok(preview.textContent.endsWith('…'))
  const button = findByClass(nodes, 'bubble-more')
  assert.ok(button, '应有查看详情按钮')
  assert.equal(button.textContent, '查看详情')
  assert.equal(byExactClass(nodes, 'md').length, 0, '超限消息不渲染 md')
  button.click()
  assert.equal(seen.length, 1)
  assert.equal(seen[0], message)
})

test('用户消息：短消息纯文本、长消息截断（不渲染 md）', () => {
  const builders = makeBuilders({ mdEnabled: true, mdLimit: 200, onOpenReader: () => {} })
  const short = builders.bubbleNodes({ role: 'user', text: '**不是 md**' }, contact)
  assert.equal(byExactClass(short, 'md').length, 0)
  assert.equal(findByClass(short, 'bubble-text').textContent, '**不是 md**')

  const long = builders.bubbleNodes({ role: 'user', text: '文'.repeat(250) }, contact)
  assert.ok(findByClass(long, 'preview'))
  assert.ok(findByClass(long, 'bubble-more'))
})

test('system 消息不渲染 md、不截断', () => {
  const builders = makeBuilders({ mdEnabled: true, mdLimit: 200, onOpenReader: () => {} })
  const nodes = builders.bubbleNodes({ role: 'system', text: 'x'.repeat(300) }, contact)
  assert.equal(byExactClass(nodes, 'md').length, 0)
  assert.equal(findByClass(nodes, 'preview'), undefined)
  assert.equal(findByClass(nodes, 'bubble-text').textContent, 'x'.repeat(300))
})

test('mdEnabled=false：agent 消息回退纯文本', () => {
  const builders = makeBuilders({ mdEnabled: false, mdLimit: 200, onOpenReader: () => {} })
  const nodes = builders.bubbleNodes({ role: 'agent', text: '**粗**' }, contact)
  assert.equal(byExactClass(nodes, 'md').length, 0)
  assert.equal(findByClass(nodes, 'bubble-text').textContent, '**粗**')
})

test('不传 onOpenReader：超限也不截断；关闭 md 时回退纯文本', () => {
  // md 关闭（旧 app 行为）：300 字原样纯文本
  const off = makeBuilders({ mdEnabled: false, mdLimit: 200 })
  const offNodes = off.bubbleNodes({ role: 'agent', text: 'y'.repeat(300) }, contact)
  assert.equal(findByClass(offNodes, 'preview'), undefined)
  assert.equal(findByClass(offNodes, 'bubble-more'), undefined)
  assert.equal(findByClass(offNodes, 'bubble-text').textContent.length, 300)

  // md 开、但没有 onOpenReader：不截断，但按 md 渲染
  const on = makeBuilders({ mdEnabled: true, mdLimit: 200 })
  const onNodes = on.bubbleNodes({ role: 'agent', text: 'y'.repeat(300) }, contact)
  assert.equal(findByClass(onNodes, 'preview'), undefined)
  assert.equal(findByClass(onNodes, 'bubble-more'), undefined)
  assert.ok(findByClass(onNodes, 'md').innerHTML.includes('y'.repeat(300)))
})

test('自定义 mdLimit 生效', () => {
  const builders = makeBuilders({ mdEnabled: true, mdLimit: 10, onOpenReader: () => {} })
  const nodes = builders.bubbleNodes({ role: 'agent', text: '12345678901' }, contact)
  assert.equal(findByClass(nodes, 'preview').textContent.length, 11)
  assert.ok(findByClass(nodes, 'preview').textContent.endsWith('…'))
})

test('超限摘要按 code point 截断（emoji 不裂开）', () => {
  const builders = makeBuilders({ mdEnabled: true, mdLimit: 5, onOpenReader: () => {} })
  const nodes = builders.bubbleNodes({ role: 'agent', text: '👍'.repeat(10) }, contact)
  const preview = findByClass(nodes, 'preview')
  assert.equal(preview.textContent, `${'👍'.repeat(5)}…`)
})
