// 图片懒加载（0.8.5 / 内存优化 B2）的单测：node test/message-rows-image.test.mjs
//
// 用极简 fake DOM 驱动 attachmentNodes() 的图片分支，锁住 B2 的四个契约：
//   1) 不再"先赋服务端直链、再 fetch 换 objectURL"——首屏只解析一次，src 只会变成解析结果；
//   2) 解析失败才回退服务端直链（只此一次）；
//   3) 没有 IntersectionObserver 的老内核/测试环境退回立即加载（行为与旧版一致）；
//   4) 有 IntersectionObserver 时进入视口附近才解析；行卸载时 releaseLazyImages 会取消观察；
//   5) 图片还没加载完就点击：先解析再打开预览，不会用空 src。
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
    this.classList = {
      _owner: this,
      add: (name) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean))
        set.add(name)
        this.className = [...set].join(' ')
      },
      contains: (name) => this.className.split(/\s+/).includes(name),
    }
    this.style = {}
    this._text = null
  }
  set textContent(value) {
    this._text = String(value ?? '')
    this.children = []
  }
  get textContent() {
    if (this.children.length > 0) return this.children.map((child) => child.textContent).join('')
    return this._text ?? ''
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
    for (const handler of this.listeners.click ?? []) handler({ preventDefault() {}, stopPropagation() {} })
  }
  setAttribute(key, value) {
    this.attrs[key] = String(value)
  }
  remove() {}
  /** 只支持按 class 找后代（message-rows 只用 .attach-image）。 */
  querySelectorAll(selector) {
    const wanted = selector.replace(/^\./, '')
    const out = []
    const walk = (node) => {
      for (const child of node.children) {
        if (!(child instanceof FakeNode)) continue
        if (child.classList.contains(wanted)) out.push(child)
        walk(child)
      }
    }
    walk(this)
    return out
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

function makeBuilders(overrides = {}) {
  const calls = { resolve: [], opened: [] }
  const builders = createRowBuilders({
    makeNode,
    avatarNode: () => makeNode('div'),
    fmtSize: (bytes) => `${bytes} B`,
    fmtDuration: (seconds) => `${seconds}s`,
    fileUrl: (attachment) => `/files/${attachment.id}`,
    resolveFileUrl: async (id, attachment, options) => {
      calls.resolve.push({ id, auto: options?.auto })
      if (overrides.resolve) return overrides.resolve(id, attachment, options)
      return `blob:local-${id}`
    },
    openImageViewer: (src, name) => calls.opened.push({ src, name }),
    setStatus: () => {},
    nativeFs: () => null,
    state: { relayAccount: 'u1', contacts: [], activeChatId: 'c1', profile: { name: '我' } },
    getDisplay: () => ({ typing: true, avatars: true }),
    isMine: (message) => message?.role === 'user',
    onAvatarClick: () => {},
    ...overrides.deps,
  })
  return { builders, calls }
}

const IMAGE = { id: 'f1', name: 'pic.png', mime: 'image/png', size: 1024 }

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

test('无 IntersectionObserver：立即解析一次，src 只变成解析结果（不再先赋直链）', async () => {
  const { builders, calls } = makeBuilders()
  const holder = builders.attachmentNodes([IMAGE], true)[0]
  const img = holder.children[0]
  assert.equal(img.tagName, 'IMG')
  assert.equal(img.attrs.loading, 'lazy')
  assert.equal(img.attrs.decoding, 'async')
  // 解析调用是同步发起的（async 函数在第一个 await 前执行）
  assert.deepEqual(calls.resolve, [{ id: 'f1', auto: true }])
  assert.notEqual(img.src, '/files/f1', '不能先赋服务端直链（双下载来源）')
  await tick()
  assert.equal(img.src, 'blob:local-f1')
  assert.equal(calls.resolve.length, 1, '全程只解析一次')
})

test('解析失败才回退服务端直链，且只回退一次', async () => {
  const { builders, calls } = makeBuilders({ resolve: () => null })
  const holder = builders.attachmentNodes([IMAGE], true)[0]
  const img = holder.children[0]
  await tick()
  assert.equal(img.src, '/files/f1')
  assert.equal(calls.resolve.length, 1)
})

test('有 IntersectionObserver：进入视口前不解析，进入后才解析', async () => {
  class FakeObserver {
    static instances = []
    constructor(callback, options) {
      this.callback = callback
      this.options = options
      this.targets = new Set()
      FakeObserver.instances.push(this)
    }
    observe(target) {
      this.targets.add(target)
    }
    unobserve(target) {
      this.targets.delete(target)
    }
    disconnect() {
      this.targets.clear()
    }
    takeRecords() {
      return []
    }
  }
  const previous = globalThis.IntersectionObserver
  globalThis.IntersectionObserver = FakeObserver
  try {
    const { builders, calls } = makeBuilders()
    const holder = builders.attachmentNodes([IMAGE], true)[0]
    const img = holder.children[0]
    assert.equal(calls.resolve.length, 0, '未进入视口不应发起解析')
    assert.equal(img.src, undefined)
    const observer = FakeObserver.instances.at(-1)
    assert.ok(observer.targets.has(holder), '图片容器应被观察')
    // 模拟进入视口
    observer.callback([{ target: holder, isIntersecting: true }])
    assert.equal(calls.resolve.length, 1)
    await tick()
    assert.equal(img.src, 'blob:local-f1')
    assert.equal(observer.targets.has(holder), false, '加载后应停止观察')
  } finally {
    if (previous === undefined) delete globalThis.IntersectionObserver
    else globalThis.IntersectionObserver = previous
  }
})

test('releaseLazyImages：行卸载时取消未加载图片的观察', async () => {
  class FakeObserver {
    static instances = []
    constructor(callback) {
      this.callback = callback
      this.targets = new Set()
      FakeObserver.instances.push(this)
    }
    observe(target) {
      this.targets.add(target)
    }
    unobserve(target) {
      this.targets.delete(target)
    }
    disconnect() {
      this.targets.clear()
    }
    takeRecords() {
      return []
    }
  }
  const previous = globalThis.IntersectionObserver
  globalThis.IntersectionObserver = FakeObserver
  try {
    const { builders } = makeBuilders()
    const holder = builders.attachmentNodes([IMAGE], true)[0]
    const row = makeNode('div', { class: 'row' }, holder)
    const observer = FakeObserver.instances.at(-1)
    assert.ok(observer.targets.has(holder))
    builders.releaseLazyImages(row)
    assert.equal(observer.targets.has(holder), false, '行卸载后不应再被观察')
  } finally {
    if (previous === undefined) delete globalThis.IntersectionObserver
    else globalThis.IntersectionObserver = previous
  }
})

test('图片未加载完就点击：先解析再打开预览，打开的不是空 src', async () => {
  let release = null
  const { builders, calls } = makeBuilders({
    resolve: (id) => new Promise((resolve) => {
      release = () => resolve(`blob:local-${id}`)
    }),
  })
  const holder = builders.attachmentNodes([IMAGE], true)[0]
  assert.equal(calls.resolve.length, 1) // 懒加载任务在途
  holder.click()
  assert.equal(calls.resolve.length, 2) // 点击触发一次 auto:false 解析
  assert.equal(calls.resolve[1].auto, false)
  assert.deepEqual(calls.opened, [])
  release()
  await tick()
  assert.deepEqual(calls.opened, [{ src: 'blob:local-f1', name: 'pic.png' }])
})

test('普通图片路径不请求音频/不误走文件卡片', () => {
  const { builders } = makeBuilders()
  const nodes = builders.attachmentNodes([IMAGE], true)
  assert.equal(nodes.length, 1)
  assert.equal(nodes[0].className, 'attach-image')
})
