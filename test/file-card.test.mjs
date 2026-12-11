// 附件卡片单测：node test/file-card.test.mjs
//
// 覆盖 P3-A 的 5 组行为：
//   1) 可读附件（.md/.txt/text·markdown）卡片主体点击 → onPreviewFile，不下载；
//   2) 下载按钮点击 → 只下载一次，不触发预览（stopPropagation 生效）；
//   3) 不可读附件（.pdf/.zip）卡片主体点击 → 旧下载流程；
//   4) 不传 onPreviewFile → 全部走下载（向后兼容）；
//   5) 图片/语音节点不出现下载按钮。
import assert from 'node:assert/strict'
import test from 'node:test'

import { createRowBuilders } from '../web/build/app/components/message-rows.js'

// ── 极简 fake DOM（带事件冒泡，能验证 stopPropagation）───────
class FakeText {
  constructor(value) {
    this._value = String(value ?? '')
  }
  get textContent() {
    return this._value
  }
}

function dispatch(node, event) {
  event.currentTarget = node
  for (const handler of node.listeners[event.type] ?? []) handler(event)
  if (!event.propagationStopped && node.parent) dispatch(node.parent, event)
}

class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase()
    this.children = []
    this.parent = null
    this.attrs = {}
    this.listeners = {}
    this.className = ''
    this.dataset = {}
    this.style = {}
    this._text = null
    this._html = null
    const self = this
    this.classList = {
      add(name) {
        const set = new Set(String(self.className).split(/\s+/).filter(Boolean))
        set.add(name)
        self.className = [...set].join(' ')
      },
      remove(name) {
        const set = new Set(String(self.className).split(/\s+/).filter(Boolean))
        set.delete(name)
        self.className = [...set].join(' ')
      },
      contains(name) {
        return String(self.className).split(/\s+/).includes(name)
      },
    }
  }
  set textContent(value) {
    this._text = String(value ?? '')
    this.children = []
  }
  get textContent() {
    if (this.children.length > 0) return this.children.map((c) => c.textContent).join('')
    return this._text ?? ''
  }
  set innerHTML(value) {
    this._html = String(value ?? '')
  }
  get innerHTML() {
    return this._html ?? ''
  }
  get firstElementChild() {
    return this.children.find((child) => child instanceof FakeNode) ?? null
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node === null || node === undefined || node === false) continue
      const child = node instanceof FakeNode || node instanceof FakeText ? node : new FakeText(node)
      child.parent = this
      this.children.push(child)
    }
  }
  appendChild(node) {
    this.append(node)
    return node
  }
  remove() {
    if (!this.parent) return
    const index = this.parent.children.indexOf(this)
    if (index >= 0) this.parent.children.splice(index, 1)
    this.parent = null
  }
  addEventListener(type, handler) {
    ;(this.listeners[type] ??= []).push(handler)
  }
  setAttribute(name, value) {
    this.attrs[name] = String(value)
  }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null
  }
  click() {
    const event = {
      type: 'click',
      target: this,
      currentTarget: this,
      propagationStopped: false,
      defaultPrevented: false,
      stopPropagation() {
        this.propagationStopped = true
      },
      preventDefault() {
        this.defaultPrevented = true
      },
    }
    dispatch(this, event)
    return event
  }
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

// ── 工具 ──────────────────────────────────────────────────
function flatten(nodes) {
  const out = []
  for (const node of nodes) {
    out.push(node)
    if (node instanceof FakeNode && node.children.length > 0) out.push(...flatten(node.children))
  }
  return out
}

function findAll(nodes, predicate) {
  return flatten(nodes).filter(predicate)
}

function hasClass(node, token) {
  return node instanceof FakeNode && String(node.className).split(/\s+/).includes(token)
}

function findByClass(nodes, token) {
  return flatten(nodes).find((node) => hasClass(node, token)) ?? null
}

function descendantsOf(node) {
  return flatten([node]).slice(1)
}

const contact = { chatId: 'c1', kind: 'private', name: 'Agent' }
const state = { relayAccount: 'me', contacts: [contact], activeChatId: 'c1', profile: { name: '我' } }

function flushAsync() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function setupDocument() {
  const previous = globalThis.document
  const body = new FakeNode('body')
  globalThis.document = { body, createElement: (tag) => new FakeNode(tag) }
  return () => {
    globalThis.document = previous
  }
}

function makeBuilders(overrides = {}) {
  const calls = {
    previews: [],
    downloads: [],
    statuses: [],
    resolveCalls: [],
  }
  const native = 'native' in overrides ? overrides.native : { downloadFile: (...args) => calls.downloads.push(args) }
  const builders = createRowBuilders({
    makeNode,
    avatarNode,
    fmtSize: (bytes) => `${bytes} B`,
    fmtDuration: (sec) => `${sec}s`,
    fileUrl: (attachment) => `https://relay.example/files/${attachment.id}`,
    resolveFileUrl: async (id, meta, options) => {
      calls.resolveCalls.push({ id, meta, options })
      return 'blob:local-copy'
    },
    openImageViewer: () => {},
    setStatus: (text) => calls.statuses.push(text),
    nativeFs: () => native,
    state,
    getDisplay: () => ({ typing: true, avatars: true }),
    isMine: (message) => message.role === 'user',
    onAvatarClick: () => {},
    mdEnabled: true,
    mdLimit: 200,
    onOpenReader: () => {},
    onPreviewFile: 'onPreviewFile' in overrides ? overrides.onPreviewFile : (attachment) => calls.previews.push(attachment),
    ...overrides,
  })
  return { builders, calls }
}

const readmeMd = { id: 'f1', name: '说明.md', mime: 'text/markdown', size: 1234 }
const notesTxt = { id: 'f2', name: '随手记.txt', mime: 'text/plain; charset=utf-8', size: 42 }
const manualMdWithoutExt = { id: 'f3', name: 'MANUAL', mime: 'text/markdown', size: 9 }
const reportPdf = { id: 'f4', name: '报告.pdf', mime: 'application/pdf', size: 2048 }
const bundleZip = { id: 'f5', name: 'bundle.zip', mime: 'application/zip', size: 4096 }

// ── 1. 可读附件：卡片主体点击 = 预览，不下载 ──────────────
test('可读附件：卡片结构 + 点击主体走预览', () => {
  const { builders, calls } = makeBuilders()
  const cards = builders.attachmentNodes([readmeMd], false)
  assert.equal(cards.length, 1)
  const card = cards[0]

  assert.equal(card.tagName, 'DIV', '卡片从 <a> 改为 div')
  assert.ok(hasClass(card, 'attach-file'))
  assert.ok(hasClass(card, 'readable'), '.md 卡片带 readable class')
  assert.ok(findByClass([card], 'attach-icon'), '有 .attach-icon')
  assert.ok(findByClass([card], 'attach-main'), '有 .attach-main')
  assert.equal(findByClass([card], 'attach-name').textContent, '说明.md')
  assert.equal(findByClass([card], 'attach-size').textContent, '1234 B')

  const downloadBtn = findByClass([card], 'attach-download')
  assert.ok(downloadBtn, '有独立下载按钮')
  assert.equal(downloadBtn.tagName, 'BUTTON')
  assert.equal(downloadBtn.getAttribute('type'), 'button')
  assert.equal(downloadBtn.getAttribute('title'), '下载')
  assert.equal(downloadBtn.getAttribute('aria-label'), '下载')
  const svg = descendantsOf(downloadBtn).find((node) => node.tagName === 'SVG')
  assert.ok(svg, '按钮内联 svg')
  assert.equal(svg.getAttribute('stroke'), 'currentColor')
  assert.equal(svg.getAttribute('viewBox'), '0 0 24 24')
  assert.equal(descendantsOf(svg).filter((node) => node.tagName === 'PATH').length, 3, '箭头两条 + 底部横杠一条')

  card.click()
  assert.equal(calls.previews.length, 1, '点击主体回调预览一次')
  assert.equal(calls.previews[0], readmeMd, '回调收到原 attachment 对象')
  assert.equal(calls.downloads.length, 0, '预览不触发下载')
  assert.equal(calls.statuses.length, 0)
})

test('可读判定：.txt 后缀与 text/markdown mime 都算可读', () => {
  for (const attachment of [notesTxt, manualMdWithoutExt, { id: 'f6', name: 'x.bin', mime: 'text/plain', size: 1 }]) {
    const { builders, calls } = makeBuilders()
    const card = builders.attachmentNodes([attachment], false)[0]
    assert.ok(hasClass(card, 'readable'), `${attachment.name} 应带 readable`)
    card.click()
    assert.equal(calls.downloads.length, 0)
    assert.equal(calls.previews.length, 1)
  }
})

// ── 2. 下载按钮：只下载一次、不触发预览 ───────────────────
test('下载按钮：只下载、不冒泡到卡片主体', () => {
  const { builders, calls } = makeBuilders()
  const card = builders.attachmentNodes([readmeMd], false)[0]
  const downloadBtn = findByClass([card], 'attach-download')

  const event = downloadBtn.click()
  assert.equal(event.propagationStopped, true, '下载按钮阻止了事件冒泡')
  assert.equal(calls.downloads.length, 1, '下载流程只触发一次')
  assert.deepEqual(calls.downloads[0], ['https://relay.example/files/f1', '说明.md', 'text/markdown'])
  assert.equal(calls.previews.length, 0, '没有触发预览')
  assert.equal(calls.statuses.length, 1)
  assert.match(calls.statuses[0], /已开始下载：说明\.md/)

  // 旧版语义：同一张卡不会重复下载
  downloadBtn.click()
  assert.equal(calls.downloads.length, 1, '重复点击不重复下载')
})

// ── 3. 不可读附件：卡片主体照旧走下载 ─────────────────────
test('不可读附件：主体点击走旧下载流程', () => {
  for (const attachment of [reportPdf, bundleZip]) {
    const { builders, calls } = makeBuilders()
    const card = builders.attachmentNodes([attachment], false)[0]
    assert.ok(hasClass(card, 'attach-file'))
    assert.equal(hasClass(card, 'readable'), false, `${attachment.name} 不带 readable`)
    card.click()
    assert.equal(calls.downloads.length, 1)
    assert.equal(calls.previews.length, 0)
    assert.equal(calls.downloads[0][1], attachment.name)
  }
})

// ── 4. 不传 onPreviewFile：全部走下载（向后兼容）──────────
test('不传 onPreviewFile：可读附件点击也下载', () => {
  const { builders, calls } = makeBuilders({ onPreviewFile: undefined })
  const card = builders.attachmentNodes([readmeMd], false)[0]
  assert.ok(hasClass(card, 'readable'), '类型判定与回调无关，class 仍为 readable')
  card.click()
  assert.equal(calls.downloads.length, 1, '向后兼容：仍然下载')
  assert.equal(calls.previews.length, 0)
})

// ── 5. 图片/语音分支不受影响 ─────────────────────────────
test('图片与语音节点没有下载按钮', () => {
  const { builders } = makeBuilders()
  const imageNodes = builders.attachmentNodes([{ id: 'img1', name: '截图.png', mime: 'image/png', size: 100 }], false)
  assert.equal(imageNodes.length, 1)
  assert.ok(hasClass(imageNodes[0], 'attach-image'))
  assert.equal(findByClass(imageNodes, 'attach-download'), null)

  const voiceNodes = builders.attachmentNodes([{ id: 'a1', name: '语音.m4a', mime: 'audio/mp4', size: 1000, duration: 3 }], false)
  assert.equal(voiceNodes.length, 1)
  assert.ok(hasClass(voiceNodes[0], 'voice-bubble'))
  assert.equal(findByClass(voiceNodes, 'attach-download'), null)
})

// ── 6. 浏览器回退：没有原生桥时走 resolveFileUrl + 临时 <a> ──
test('无原生桥：下载回退到 resolveFileUrl + 临时链接', async () => {
  const restore = setupDocument()
  try {
    const { builders, calls } = makeBuilders({ native: null })
    const card = builders.attachmentNodes([reportPdf], false)[0]
    card.click()
    await flushAsync()
    assert.equal(calls.downloads.length, 0, '没有原生桥不调用 downloadFile')
    assert.equal(calls.resolveCalls.length, 1, '调用 resolveFileUrl 取本地副本')
    assert.deepEqual(calls.resolveCalls[0].options, { auto: false }, '下载路径用 auto:false（显式下载会存本地）')
    assert.equal(globalThis.document.body.children.length, 0, '临时 <a> 用完已移除')
  } finally {
    restore()
  }
})
