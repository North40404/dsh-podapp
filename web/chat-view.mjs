/**
 * 聊天页持久 DOM 组件（ChatView）。
 *
 * 背景：旧 `renderChat()` 每次状态变化都把整个聊天页重建一遍（280 条消息 ≈ 2000+ 元素），
 * 打开慢，而且滚动位置会被 120ms 定时器强制拉回底部。这里改成：
 *   - `.chat` / `.chat-list` / textarea / 发送按钮 / 四个工具按钮只在创建时建一次；
 *   - 消息行按 key 增量 append / insertSorted / prepend / update，不重建整个列表；
 *   - 状态栏、typing、待发附件、@、表情、待发语音、录音计时各自独立局部更新；
 *   - 滚动由本模块自己维护（贴底判定、prepend 高度补偿、DOM 行数上限）。
 *
 * 实现要点：docs/聊天页增量渲染实现要点.md 第 6 节。
 * 本模块**不 import app.js**（避免循环依赖），外部能力全部由 `createChatView(ctx)` 注入。
 * 浏览器基线 Chrome 88：不要用 `Array.prototype.at` / `structuredClone` 等更新的 API。
 *
 * ctx 依赖（全部来自 app.js / message-rows.mjs，见实现要点第 5、6 节）：
 *   makeNode(tag, props, ...children)     建节点（同 app.js 的 makeNode，支持 class/text/onclick）
 *   iconNode(name, size?)                 线性图标（smile/plus/image/mic/stop）
 *   fmtSize(bytes) / fmtDuration(seconds) 待发附件、语音时长文案
 *   nodeKey(message)                      消息节点 key（乐观消息用 clientMsgId，服务端消息用 seq）
 *   buildRow(message, { contact, display })  消息行节点（message-rows.mjs 的 buildMessageRow）
 *   buildTypingRow(contact, display) / buildEmptyRow()
 *   renderStickerPanel()                  表情面板节点（app.js 现有函数）
 *   getContact() / getDisplay(contact)    可选：读当前会话/显示开关
 *   getVoiceState()                       可选：读录音状态快照 { recording, busy }
 *   compareMessages(a, b)                 可选：排序比较（缺省用本文件兜底实现）
 *   onSend / onSendClick?                 发送（Enter 与发送按钮）
 *   onPickFile / onPickImage / onToggleVoice / onToggleSticker
 *   onRemovePending(index) / onMentionToggle(id)
 *   onSendPendingVoice() / onDiscardPendingVoice()
 *   onNeedOlder()                         顶部哨兵触发加载更早
 *   onAvatarClick(mine)                   透传给行构建（本模块不直接调用）
 *   onDraftInput(value)                   输入框输入
 *   state                                 只读：status/typing/pending/pendingMentions/pendingVoice(ByChat)/stickers/stickerPanel/draft/relayAccount
 */

/** 距底多少像素以内算“贴底”。 */
const NEAR_BOTTOM_PX = 60
/** 距顶多少像素以内触发“加载更早”。 */
const TOP_LOAD_PX = 80
/** 同时挂载的消息行上限；超过就按当前视口决定卸载哪一头。 */
const MAX_MOUNTED_ROWS = 200
/** 首屏窗口默认值（可用 localStorage 的 pod.debug.chatWindow 覆盖，0=全量）。 */
const DEFAULT_CHAT_WINDOW = 40
/** onNeedOlder 的触发节流，避免一次滚动连发多页请求。 */
const OLDER_THROTTLE_MS = 120
/**
 * chrome 节点的固定顺序：list 之后、输入框之前。
 * 与旧 renderChat() 的 append 顺序一致（状态栏 → 计时 → 待发附件 → @ → 待发语音 → 表情面板）。
 */
const CHROME_ORDER = ['status', 'voiceTick', 'pending', 'mention', 'pendingVoice', 'sticker']

/** 兜底 key 规则（与 messages.mjs 的 nodeKey 约定一致；ctx.nodeKey 缺失时才用）。 */
function fallbackNodeKey(message) {
  if (!message || typeof message !== 'object') return 'f:unknown'
  if (message.clientMsgId) return `c:${message.clientMsgId}`
  const seq = Number(message.seq) || 0
  if (seq > 0) return `s:${message.chatId ?? ''}|${seq}`
  return `f:${message.chatId ?? ''}|${Number(message.at) || 0}|${String(message.text ?? '').slice(0, 40)}`
}

/** 兜底排序：先 at、再 seq；seq=0 的乐观消息在同 at 时排在服务端消息之后。 */
function fallbackCompareMessages(a, b) {
  const atA = Number(a?.at) || 0
  const atB = Number(b?.at) || 0
  if (atA !== atB) return atA - atB
  const seqA = Number(a?.seq) || 0
  const seqB = Number(b?.seq) || 0
  if (seqA === 0 && seqB > 0) return 1
  if (seqB === 0 && seqA > 0) return -1
  return seqA - seqB
}

function fallbackSize(bytes) {
  const value = Number(bytes) || 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / 1024 / 1024).toFixed(1)} MB`
}

function fallbackDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

/** 只影响“状态文案”的瞬态字段：变了只 patch `.bubble-state`，不整体替换行。 */
const TRANSIENT_MESSAGE_FIELDS = ['pending', 'failed']
/** 不参与气泡渲染的元数据字段：settle 时 seq/at 变化不应触发整行重建。 */
const METADATA_MESSAGE_FIELDS = ['at', 'seq', 'chatId', 'clientMsgId', 'id']

/**
 * 气泡“内容签名”：只包含真正会影响 DOM 的字段（transient 与元数据除外）。
 * 用途：`updateMessage` 收到新对象/原地被改的对象时，判断是否只有发送状态变了。
 * 排除 seq/at 很关键：乐观消息 settle 时它们一定会变，但气泡不该整行重建，
 * 否则刚发出去的语音/图片节点会被重置（试听中断、图片重新加载）。
 */
function contentSignature(message) {
  if (!message || typeof message !== 'object') return ''
  const keys = Object.keys(message).sort()
  const parts = []
  for (const key of keys) {
    if (TRANSIENT_MESSAGE_FIELDS.indexOf(key) >= 0) continue
    if (METADATA_MESSAGE_FIELDS.indexOf(key) >= 0) continue
    parts.push([key, message[key]])
  }
  try {
    return JSON.stringify(parts)
  } catch {
    // 理论上消息是纯数据，不会循环引用；真遇到了就当作“内容变了”处理（走整行替换，安全）
    return `!${Date.now()}-${Math.random()}`
  }
}

/**
 * 创建 ChatView。
 * 一个实例对应一个聊天页；切会话/退出登录时由 app.js `destroy()` 后重建。
 * @param {object} ctx 见文件头注释的依赖清单
 */
export function createChatView(ctx) {
  const deps = ctx && typeof ctx === 'object' ? ctx : {}
  if (typeof deps.makeNode !== 'function') throw new Error('createChatView: ctx.makeNode 缺失')
  const make = deps.makeNode
  const buildRow = typeof deps.buildRow === 'function'
    ? deps.buildRow
    : (typeof deps.buildMessageRow === 'function' ? deps.buildMessageRow : null)
  if (typeof buildRow !== 'function') throw new Error('createChatView: ctx.buildRow 缺失')
  const icon = typeof deps.iconNode === 'function' ? deps.iconNode : () => make('span')
  const state = deps.state && typeof deps.state === 'object' ? deps.state : {}
  const keyOf = typeof deps.nodeKey === 'function' ? deps.nodeKey : fallbackNodeKey
  const compare = typeof deps.compareMessages === 'function' ? deps.compareMessages : fallbackCompareMessages
  const fmtSize = typeof deps.fmtSize === 'function' ? deps.fmtSize : fallbackSize
  const fmtDuration = typeof deps.fmtDuration === 'function' ? deps.fmtDuration : fallbackDuration
  const buildTypingRow = typeof deps.buildTypingRow === 'function' ? deps.buildTypingRow : null
  const buildEmptyRow = typeof deps.buildEmptyRow === 'function' ? deps.buildEmptyRow : null
  /** 发送动作：实现要点里 onSendClick 可选，默认复用 onSend。 */
  const sendAction = typeof deps.onSendClick === 'function' ? deps.onSendClick : deps.onSend

  // ── 实例状态 ─────────────────────────────────────────
  // 注意：这里只放“跨方法需要记住”的运行时状态；消息数据仍在 app.js 的 contact.messages 里。
  const self = {
    mounted: false,
    destroyed: false,
    chatId: '',
    contact: null,
    /** 最近一次 mount/setMessages/syncMessages 收到的消息数组（refreshRows 用它取最新内容） */
    messages: [],
    display: { typing: true, avatars: true },
    /** 是否显示 typing 行（由 app.js 推过来，不直接信 state 快照） */
    typing: false,
    /** 是否还有更早的消息可加载（app.js 用 setHasOlder 维护） */
    hasOlder: true,
    /** 加载更早的请求是否在途（本模块自己维护，prependMessages/setHasOlder 解除） */
    loadingOlder: false,
    /** 贴底状态：距底 ≤60px 为 true；用户翻历史时为 false */
    stick: true,
    /** 离开页面时记下的滚动位置，重新 attach 后用来恢复 */
    lastScrollTop: 0,
    /** onNeedOlder 节流时间戳 */
    lastOlderAt: 0,
    /** 被上限从顶部卸载的 key（droppedTop() 返回条数；prepend 回来时删掉） */
    droppedKeys: new Set(),
    /** scrollToBottom() 显式请求：即使用户刚上滑也要滚到底 */
    forceBottom: false,
  }

  // ── 持久 DOM：只创建一次，之后所有更新都只改这些节点内部 ──────────
  const list = make('div', { class: 'chat-list' })
  // 「回到最新消息」浮动按钮：默认隐藏（加 class visible 才显示），事件只在创建时绑一次。
  // 放在 .chat-body 里相对消息区绝对定位，这样只有消息区滚动、输入区/工具栏不受影响。
  const scrollBottomBtn = make('button', { class: 'chat-scroll-bottom', type: 'button' }, makeScrollBottomIcon())
  scrollBottomBtn.title = '回到最新消息'
  scrollBottomBtn.setAttribute('aria-label', '回到最新消息')
  const input = make('textarea', { rows: '1', placeholder: '发消息…' })
  const sendBtn = make('button', { class: 'send' }, '发送')

  const stickerBtn = make('button', { class: 'attach', type: 'button' }, icon('smile'))
  stickerBtn.title = '表情'
  const attachBtn = make('button', { class: 'attach', type: 'button' }, icon('plus'))
  attachBtn.title = '发送文件'
  const photoBtn = make('button', { class: 'attach', type: 'button' }, icon('image'))
  photoBtn.title = '发送图片'
  const voiceBtn = make('button', { class: 'attach voice-btn', type: 'button' }, icon('mic'))
  voiceBtn.title = '点击开始录音'

  const inputRow = make('div', { class: 'chat-input' }, input, sendBtn)
  // 输入框独占一行、工具按钮单独一行：与旧 renderChat() 的布局一致
  const toolbar = make('div', { class: 'chat-toolbar' }, stickerBtn, attachBtn, photoBtn, voiceBtn)
  const root = make('div', { class: 'chat' })
  // 消息区包一层 .chat-body：list 撑满、按钮相对它绝对定位；chrome/输入区/工具栏仍是 chat 的直接子节点
  const chatBody = make('div', { class: 'chat-body' }, list, scrollBottomBtn)
  root.append(chatBody, inputRow, toolbar)

  // ── 行索引与 chrome 节点引用 ─────────────────────────
  /** key -> { node, message }；顺序以 list 的 DOM 顺序为准，Map 只用来按 key 找节点。 */
  const rows = new Map()
  /** chrome 节点引用，key 见 CHROME_ORDER；null 表示当前没显示。 */
  const chrome = {
    status: null,
    voiceTick: null,
    pending: null,
    mention: null,
    pendingVoice: null,
    sticker: null,
  }
  let typingNode = null
  /** typing 行的显示签名（头像显隐变化时要重建行） */
  let typingNodeSig = ''
  let emptyNode = null

  /** 待发语音：voice 对象、<audio>、试听按钮各记一份（只重建自己的节点） */
  let pendingVoiceRef = null
  let pendingVoiceAudio = null
  let pendingVoicePlayBtn = null

  /** 录音计时节点与按钮当前图标状态 */
  let voiceTickEl = null
  let voiceBtnRecording = false

  let scrollRaf = 0
  /** 「回到最新消息」按钮当前是否可见（和 DOM class 同步，避免每次比较都改 class） */
  let scrollButtonVisible = false

  // ── 小工具 ───────────────────────────────────────────
  // localStorage 可能被禁用（隐私模式/壳环境），读调试键一律 try/catch。
  function readDebugKey(key) {
    try {
      return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null
    } catch {
      return null
    }
  }

  /**
   * 「回到最新消息」的下箭头图标。
   * ctx.iconNode 只有工具栏那几个图标（smile/plus/image/mic/stop），这里本地画一个同风格 SVG：
   * 24×24 viewBox、2px 描边、圆角端点，颜色走 currentColor（跟随按钮文字色）。
   */
  function makeScrollBottomIcon() {
    const doc = typeof document !== 'undefined' ? document : null
    if (!doc || typeof doc.createElementNS !== 'function') {
      // 极端环境（例如只提供 makeNode 的测试桩）退化成文本箭头
      return make('span', { class: 'chat-scroll-bottom-glyph', text: '↓' })
    }
    const ns = 'http://www.w3.org/2000/svg'
    const svg = doc.createElementNS(ns, 'svg')
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('width', '20')
    svg.setAttribute('height', '20')
    svg.setAttribute('fill', 'none')
    svg.setAttribute('stroke', 'currentColor')
    svg.setAttribute('stroke-width', '2')
    svg.setAttribute('stroke-linecap', 'round')
    svg.setAttribute('stroke-linejoin', 'round')
    svg.setAttribute('aria-hidden', 'true')
    const shaft = doc.createElementNS(ns, 'path')
    shaft.setAttribute('d', 'M12 5v14')
    const chevron = doc.createElementNS(ns, 'path')
    chevron.setAttribute('d', 'm6 13 6 6 6-6')
    svg.append(shaft, chevron)
    return svg
  }

  /**
   * 首屏窗口大小。
   * 默认 40；`pod.debug.chatWindow` 可覆盖，0=全量（应急回退，仍走增量渲染）。
   */
  function readWindowSize() {
    const raw = readDebugKey('pod.debug.chatWindow')
    if (raw === null || raw === '') return DEFAULT_CHAT_WINDOW
    const size = Number.parseInt(raw, 10)
    if (!Number.isFinite(size)) return DEFAULT_CHAT_WINDOW
    return size > 0 ? size : 0
  }

  /** 显示开关归一化：默认都显示；显式 false 才关。 */
  function resolveDisplay(value) {
    const source = value && typeof value === 'object'
      ? value
      : (typeof deps.getDisplay === 'function' ? deps.getDisplay(self.contact) : null)
    return {
      typing: source?.typing !== false,
      avatars: source?.avatars !== false,
    }
  }

  /** 当前联系人：优先 mount 时传进来的，缺省再问 app.js。 */
  function currentContact() {
    if (self.contact) return self.contact
    return typeof deps.getContact === 'function' ? deps.getContact() : null
  }

  /** 只保留属于当前会话的消息（旧 renderChat 也有一道同样的过滤）。 */
  function chatMessages(messages) {
    if (!Array.isArray(messages)) return []
    const chatId = self.chatId
    const out = []
    for (const message of messages) {
      if (!message || typeof message !== 'object') continue
      if (String(message.chatId ?? '') !== chatId) continue
      out.push(message)
    }
    return out
  }

  // ── 消息行 ───────────────────────────────────────────
  /** 建一行消息节点；单条消息构建失败时退化成纯文本行，不能拖垮整个列表。 */
  function makeRow(message) {
    let node = null
    try {
      node = buildRow(message, { contact: self.contact, display: self.display })
    } catch {
      node = null
    }
    if (!node) node = makeFallbackRow(message)
    if (node.dataset) node.dataset.key = String(keyOf(message))
    return node
  }

  function makeFallbackRow(message) {
    const text = String(message?.text ?? '') || '（消息内容无法显示）'
    return make(
      'div',
      { class: 'msg-row theirs' },
      make('div', { class: 'msg-body' }, make('div', { class: 'bubble them', text })),
    )
  }

  /** 记一行时顺手存下内容签名与发送状态，供 updateMessage 判断“只变状态/内容变了”。 */
  function makeEntry(node, message) {
    return {
      node,
      message,
      contentSig: contentSignature(message),
      pending: Boolean(message?.pending),
      failed: Boolean(message?.failed),
    }
  }

  function hasClass(node, name) {
    const cls = node && node.className
    if (typeof cls !== 'string') return false
    return cls.split(/\s+/).indexOf(name) >= 0
  }

  /**
   * 在行节点里找“消息气泡”容器。
   *
   * 不能按 class 广度搜 `bubble`：头像节点是 `div.mini-avatar.bubble`（avatarNode(who, name, 'bubble')），
   * 它在 msg-row 里排在 .msg-body 前面，广度搜索会先命中头像，状态补丁就打到头像里了
   * （真实回归 bug：发送中→已发送永远不生效）。正确结构只有两种：
   *   - system 行：列表直接子节点自己就是 div.bubble.system，没有 msg-row 包裹；
   *   - 普通行：div.msg-row > (div.avatar-hit > div.mini-avatar.bubble) + div.msg-body > div.bubble(.me/.them)。
   * 所以普通行只在 `.msg-body` 的直接子节点里找气泡。
   */
  function findBubbleNode(rowNode) {
    if (!rowNode) return null
    // 1) system 消息：气泡就是行节点本身
    if (hasClass(rowNode, 'bubble') && hasClass(rowNode, 'system')) return rowNode
    // 2) 普通行：气泡固定在 .msg-body 的直接子节点里（头像在 .avatar-hit 里，不会被误认）
    for (let body = rowNode.firstElementChild; body; body = body.nextElementSibling) {
      if (!hasClass(body, 'msg-body')) continue
      for (let child = body.firstElementChild; child; child = child.nextElementSibling) {
        if (hasClass(child, 'bubble')) return child
      }
    }
    // 3) 兜底：万一以后行构建器直接返回 .bubble.me/.them（不是 msg-row 包裹），也认
    if (hasClass(rowNode, 'bubble') && !hasClass(rowNode, 'mini-avatar')) return rowNode
    return null
  }

  function findBubbleStateNodes(root) {
    const out = []
    const stack = [root]
    while (stack.length > 0) {
      const node = stack.pop()
      for (let child = node.firstElementChild; child; child = child.nextElementSibling) {
        if (hasClass(child, 'bubble-state')) out.push(child)
        else stack.push(child)
      }
    }
    return out
  }

  /**
   * 只 patch 气泡里的 `.bubble-state`：正文/附件/语音/图片节点原地保留，
   * 这样“发送中→已发送/发送失败”不会把正在播放的音频、已加载的图片重置。
   * 文案与 class 和 message-rows 的 bubbleNodes() 保持一致（pending 在前、failed 在后）。
   */
  function patchBubbleState(rowNode, message, adjustScroll) {
    const bubble = findBubbleNode(rowNode)
    // 防御：头像也带 bubble class，绝不能把状态节点塞进头像里（历史 bug）
    if (!bubble || hasClass(bubble, 'mini-avatar')) return false
    let oldHeight = 0
    let aboveViewport = false
    if (adjustScroll) {
      const oldRect = rowNode.getBoundingClientRect()
      const listRect = list.getBoundingClientRect()
      oldHeight = oldRect.height
      aboveViewport = oldRect.bottom <= listRect.top
    }
    for (const stateNode of findBubbleStateNodes(bubble)) stateNode.remove()
    if (message.pending) bubble.append(make('div', { class: 'bubble-state', text: '发送中…' }))
    if (message.failed) bubble.append(make('div', { class: 'bubble-state failed', text: '⚠ 发送失败' }))
    if (!adjustScroll) return true
    if (self.stick || readNearBottom()) {
      scheduleScrollBottom()
      return true
    }
    if (aboveViewport) {
      const delta = rowNode.getBoundingClientRect().height - oldHeight
      if (delta !== 0) list.scrollTop += delta
    }
    return true
  }

  function rowEntryOf(node) {
    if (!node || !node.dataset || !node.dataset.key) return null
    return rows.get(node.dataset.key) || null
  }

  /** 第一条消息行（跳过 typing/空状态节点）。 */
  function firstRowNode() {
    for (let node = list.firstElementChild; node; node = node.nextElementSibling) {
      if (node.dataset && node.dataset.key) return node
    }
    return null
  }

  /** 最后一条消息行。 */
  function lastRowNode() {
    for (let node = list.lastElementChild; node; node = node.previousElementSibling) {
      if (node.dataset && node.dataset.key) return node
    }
    return null
  }

  /** 按 DOM 顺序返回所有 { node, message }。 */
  function rowsInOrder() {
    const out = []
    for (let node = list.firstElementChild; node; node = node.nextElementSibling) {
      const entry = rowEntryOf(node)
      if (entry) out.push(entry)
    }
    return out
  }

  /** 消息区末尾的“非消息行”锚点：追加/前置都插在它们前面。 */
  function tailAnchor() {
    if (typingNode && typingNode.parentNode === list) return typingNode
    if (emptyNode && emptyNode.parentNode === list) return emptyNode
    return null
  }

  /** 找到某个消息的插入位置：第一条比它大的行之前；没有就插到 typing/空状态之前。 */
  function findInsertRef(message) {
    for (let node = list.firstElementChild; node; node = node.nextElementSibling) {
      const entry = rowEntryOf(node)
      if (!entry) continue
      if (compare(entry.message, message) > 0) return node
    }
    return tailAnchor()
  }

  function removeRowEntry(entry, droppedFromTop = false) {
    const key = entry.node.dataset ? entry.node.dataset.key : ''
    entry.node.remove()
    if (key) rows.delete(key)
    if (droppedFromTop && key) self.droppedKeys.add(key)
  }

  /** 清空消息行 + typing + 空状态（只在整个窗口重建/切换会话时用）。 */
  function clearRows() {
    for (const entry of rows.values()) entry.node.remove()
    rows.clear()
    hideTypingRow()
    hideEmptyRow()
  }

  // ── 滚动 ─────────────────────────────────────────────
  function readNearBottom() {
    const maxScroll = list.scrollHeight - list.clientHeight
    // 内容不足一屏：没有“翻历史”的概念，天然算贴底
    if (maxScroll <= 0) return true
    return maxScroll - list.scrollTop <= NEAR_BOTTOM_PX
  }

  /**
   * 刷新「回到最新消息」按钮显隐：离开底部（或正在强制滚底）才显示。
   * 只读 scrollTop/scrollHeight/clientHeight 并切换一个 class，不重建任何节点，
   * 所以 scroll 事件里直接调也没问题；forceBottom 置位期间先藏起来，等 rAF 真正落底。
   */
  function updateScrollButton() {
    if (self.destroyed) return
    const visible = !self.forceBottom && !readNearBottom()
    if (visible === scrollButtonVisible) return
    scrollButtonVisible = visible
    scrollBottomBtn.classList.toggle('visible', visible)
  }

  /**
   * 调度一次“滚到底”。
   * force=true 用于显式 scrollToBottom()：即使刚上滑也照滚；
   * 普通 append/图片加载只在用户仍贴底时才滚（不能被抢回底部）。
   */
  function scheduleScrollBottom(force = false) {
    if (self.destroyed) return
    if (force) self.forceBottom = true
    if (scrollRaf) return
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0
      const forceNow = self.forceBottom
      self.forceBottom = false
      if (self.destroyed) return
      // 调度后用户可能已经上滑（self.stick=false）：非强制请求就尊重用户位置
      if (forceNow || self.stick) {
        list.scrollTop = list.scrollHeight
        self.stick = true
        self.lastScrollTop = list.scrollTop
      }
      updateScrollButton()
    })
  }

  /** attach 回文档后恢复滚动位置（浏览器把脱离文档的列表 scrollTop 归零了）。 */
  function restoreScroll() {
    if (self.destroyed || !root.parentNode) return
    if (self.stick) {
      list.scrollTop = list.scrollHeight
      self.lastScrollTop = list.scrollTop
    } else if (self.lastScrollTop > 0) {
      list.scrollTop = self.lastScrollTop
    }
    // 重新挂载/恢复位置后按真实滚动位置重算按钮显隐
    updateScrollButton()
  }

  /** 顶部哨兵：靠得够近且还有更早的消息时，请求 app.js 加载一页。 */
  function maybeRequestOlder() {
    if (self.destroyed || !self.mounted) return
    if (!self.hasOlder || self.loadingOlder) return
    if (typeof deps.onNeedOlder !== 'function') return
    const now = Date.now()
    if (now - self.lastOlderAt < OLDER_THROTTLE_MS) return
    self.lastOlderAt = now
    // 先置 loading：app.js 是异步加载，期间滚动事件不能重复请求
    self.loadingOlder = true
    try {
      const result = deps.onNeedOlder()
      // 加载失败时自己解除，避免一次异常把“加载更早”永久卡住
      if (result && typeof result.catch === 'function') {
        result.catch(() => { self.loadingOlder = false })
      }
    } catch {
      self.loadingOlder = false
    }
  }

  /** 首屏/短列表的兜底检查：列表没滚动条时 scroll 事件永远不会来，主动问一次。 */
  function scheduleOlderCheck() {
    requestAnimationFrame(() => {
      if (self.destroyed || !self.mounted) return
      if (list.scrollTop < TOP_LOAD_PX) maybeRequestOlder()
    })
  }

  function handleScroll() {
    self.stick = readNearBottom()
    self.lastScrollTop = list.scrollTop
    if (list.scrollTop < TOP_LOAD_PX) maybeRequestOlder()
    updateScrollButton()
  }

  /** 图片/头像高度是异步才知道的：贴底时补滚一次，史前那种“所有图片都强制滚底”不再需要。 */
  function handleListLoad(event) {
    const target = event.target
    if (!target || target.tagName !== 'IMG') return
    if (self.stick) scheduleScrollBottom()
    // 图片撑高后“离底距离”会变：刷新按钮（贴底时上面已调度补滚，rAF 里还会再刷一次）
    updateScrollButton()
  }

  // ── typing 行 / 空状态 ───────────────────────────────
  function typingVisible() {
    if (!self.typing) return false
    if (self.display.typing === false) return false
    // 群聊不显示“正在输入”：群里无法预期谁会回、谁先回，那个指示只是假象
    return currentContact()?.kind !== 'group'
  }

  function showTypingRow() {
    if (!buildTypingRow) return
    const contact = currentContact()
    if (!contact) return
    const sig = self.display.avatars ? 'avatars' : 'no-avatars'
    if (typingNode && typingNodeSig === sig) return
    const node = buildTypingRow(contact, self.display)
    if (typingNode) typingNode.remove()
    typingNode = node
    typingNodeSig = sig
    list.append(node)
  }

  function hideTypingRow() {
    if (!typingNode) return
    typingNode.remove()
    typingNode = null
    typingNodeSig = ''
  }

  function hideEmptyRow() {
    if (!emptyNode) return
    emptyNode.remove()
    emptyNode = null
  }

  function updateEmptyRow() {
    // 旧逻辑：没有可见消息且没有 typing 行时显示“发一条试试”
    if (rows.size === 0 && !typingVisible()) {
      if (!emptyNode && buildEmptyRow) {
        emptyNode = buildEmptyRow()
        list.append(emptyNode)
      }
      // 空状态必须永远在列表最后
      if (emptyNode && emptyNode.nextElementSibling) list.append(emptyNode)
      return
    }
    hideEmptyRow()
  }

  function refreshTypingRow() {
    if (typingVisible()) showTypingRow()
    else hideTypingRow()
    updateEmptyRow()
  }

  // ── 高度上限：卸载时保持当前可视区 ────────────────────
  /**
   * 挂载行 > 200 时卸载：
   *   - 贴底：从顶部卸（用户在看最新的，历史可以之后再加载回来）；
   *   - 停在顶部：从底部卸（当前视口不动）；
   *   - 停在中间：也从顶部卸，但同步 `scrollTop -= 卸载高度` 保住视口。
   * 顶部卸载的 key 记进 droppedKeys，供 app.js 的 loadOlderMessages 判断“内存里还有更早的”。
   * 底部卸载是实现要点允许的取舍：停顶时用户看不到底部，代价是临时缺口（见交付报告的风险说明）。
   */
  function trimDomExcess() {
    if (rows.size <= MAX_MOUNTED_ROWS) return
    const atBottom = readNearBottom()
    const atTop = list.scrollTop < TOP_LOAD_PX
    if (!atBottom && atTop) {
      while (rows.size > MAX_MOUNTED_ROWS) {
        const node = lastRowNode()
        if (!node) break
        const entry = rowEntryOf(node)
        if (!entry) break
        removeRowEntry(entry)
      }
      // 卸载行会改变离底距离，按钮显隐要跟着重算
      updateScrollButton()
      return
    }
    const beforeHeight = list.scrollHeight
    while (rows.size > MAX_MOUNTED_ROWS) {
      const node = firstRowNode()
      if (!node) break
      const entry = rowEntryOf(node)
      if (!entry) break
      removeRowEntry(entry, true)
    }
    const delta = list.scrollHeight - beforeHeight
    if (atBottom) scheduleScrollBottom()
    else if (delta !== 0) list.scrollTop += delta
    updateScrollButton()
  }

  // ── 窗口渲染 / 增量更新 ──────────────────────────────
  /** 按首屏窗口渲染最后 N 条（N=0 时全量）。调用前假定列表已清空。 */
  function renderWindow(messages) {
    const visible = chatMessages(messages)
    const size = readWindowSize()
    const start = size > 0 ? Math.max(0, visible.length - size) : 0
    for (let i = start; i < visible.length; i += 1) {
      const message = visible[i]
      const node = makeRow(message)
      list.append(node)
      rows.set(String(keyOf(message)), makeEntry(node, message))
    }
  }

  /**
   * 把当前挂载的行对齐到 messages 尾部窗口。
   * 用于同会话重复 mount：只补/删/换变化的行，不重建已有行，也不把用户加载出来的
   * 历史压缩回 N 条（窗口至少保留现有挂载数量）。
   */
  function syncMessages(messages) {
    if (self.destroyed) return
    self.messages = Array.isArray(messages) ? messages : []
    const visible = chatMessages(messages)
    const size = readWindowSize()
    const keep = size > 0 ? Math.max(size, rows.size) : 0
    const target = keep > 0 ? visible.slice(Math.max(0, visible.length - keep)) : visible
    const targetKeys = new Set()
    for (const message of target) targetKeys.add(String(keyOf(message)))
    // 1) 删掉已不在目标窗口里的行
    for (const [key, entry] of Array.from(rows.entries())) {
      if (targetKeys.has(key)) continue
      entry.node.remove()
      rows.delete(key)
    }
    // 2) 从后往前对齐顺序 + 补齐缺口 + 内容变了的行整体替换（不换 key）
    let nextRef = tailAnchor()
    for (let i = target.length - 1; i >= 0; i -= 1) {
      const message = target[i]
      const key = String(keyOf(message))
      let entry = rows.get(key)
      if (!entry) {
        const node = makeRow(message)
        list.insertBefore(node, nextRef)
        entry = makeEntry(node, message)
        rows.set(key, entry)
      } else {
        if (entry.message !== message) {
          // 复用 updateMessage 的规则：只变发送状态就 patch 状态节点，内容变了才整行换
          updateRow(message, false)
        }
        if (entry.node.nextSibling !== nextRef) list.insertBefore(entry.node, nextRef)
      }
      nextRef = entry.node
    }
    trimDomExcess()
    refreshTypingRow()
    updateEmptyRow()
    if (self.stick) scheduleScrollBottom()
    updateScrollButton()
  }

  /** 追加一行（乐观发送/收新消息）。已存在同 key 时按 updateMessage 处理，不重复插。 */
  function appendMessage(message) {
    if (self.destroyed || !message || typeof message !== 'object') return false
    const key = String(keyOf(message))
    if (rows.has(key)) {
      updateMessage(message)
      return false
    }
    const node = makeRow(message)
    const anchor = tailAnchor()
    if (anchor) list.insertBefore(node, anchor)
    else list.append(node)
    rows.set(key, makeEntry(node, message))
    self.droppedKeys.delete(key)
    trimDomExcess()
    updateEmptyRow()
    if (self.stick) scheduleScrollBottom()
    // 新消息把离底距离拉大：贴底会由 rAF 补滚，非贴底要让按钮立即出现
    updateScrollButton()
    return true
  }

  /** 按 (at, seq) 插到正确位置（乱序/重连回放）。比当前窗口起点更早的不进 DOM。 */
  function insertSorted(message) {
    if (self.destroyed || !message || typeof message !== 'object') return false
    const key = String(keyOf(message))
    if (rows.has(key)) {
      updateMessage(message)
      return false
    }
    const firstNode = firstRowNode()
    if (firstNode) {
      const firstEntry = rowEntryOf(firstNode)
      if (firstEntry && compare(message, firstEntry.message) < 0) {
        // 窗口外的历史：交给两级加载流程，不在顶部造一个“跳过若干条”的断层
        return false
      }
    }
    const node = makeRow(message)
    const ref = findInsertRef(message)
    if (ref) list.insertBefore(node, ref)
    else list.append(node)
    rows.set(key, makeEntry(node, message))
    self.droppedKeys.delete(key)
    trimDomExcess()
    updateEmptyRow()
    if (self.stick) scheduleScrollBottom()
    updateScrollButton()
    return true
  }

  /**
   * 单行更新：不换 key、不重建列表。
   * 只变 pending/failed 时只 patch 气泡里的 `.bubble-state`（保住音频/图片节点）；
   * 文本/附件/发送者等内容变了才整体替换这一行。
   * @returns {boolean} 找到该行返回 true；key 不在当前挂载窗口里返回 false。
   */
  function updateMessage(message) {
    const updated = updateRow(message, true)
    // 行高变化（失败标红/附件补上等）会改变离底距离，按钮显隐跟着重算
    if (updated) updateScrollButton()
    return updated
  }

  function updateRow(message, adjustScroll) {
    if (self.destroyed || !message || typeof message !== 'object') return false
    const key = String(keyOf(message))
    const entry = rows.get(key)
    if (!entry) return false
    const nextSignature = contentSignature(message)
    const nextPending = Boolean(message.pending)
    const nextFailed = Boolean(message.failed)
    const contentChanged = nextSignature !== entry.contentSig
    const transientChanged = nextPending !== entry.pending || nextFailed !== entry.failed
    if (!contentChanged && !transientChanged) {
      // 只有 seq/at 之类的元数据变化：行内容完全没变，不产生任何 DOM 变更
      entry.message = message
      return true
    }
    if (!contentChanged && transientChanged) {
      // 只变发送状态：原地 patch 气泡里的 .bubble-state（保住音频/图片节点）
      if (patchBubbleState(entry.node, message, adjustScroll)) {
        entry.message = message
        entry.pending = nextPending
        entry.failed = nextFailed
        return true
      }
      // 没找到消息气泡（行结构异常）时不能只记账：退化成整行替换，保证状态一定落地
    }
    const oldNode = entry.node
    let oldHeight = 0
    let aboveViewport = false
    if (adjustScroll) {
      // 行在视口上方时，替换后高度变化会把下面的内容顶走，需要补一个 scrollTop
      const oldRect = oldNode.getBoundingClientRect()
      const listRect = list.getBoundingClientRect()
      oldHeight = oldRect.height
      aboveViewport = oldRect.bottom <= listRect.top
    }
    const node = makeRow(message)
    if (node.dataset) node.dataset.key = key
    list.replaceChild(node, oldNode)
    entry.node = node
    entry.message = message
    entry.contentSig = nextSignature
    entry.pending = nextPending
    entry.failed = nextFailed
    if (!adjustScroll) return true
    if (self.stick || readNearBottom()) {
      scheduleScrollBottom()
      return true
    }
    if (aboveViewport) {
      const delta = node.getBoundingClientRect().height - oldHeight
      if (delta !== 0) list.scrollTop += delta
    }
    return true
  }

  /**
   * 列表头部插入更早的一页。
   * 高度补偿必须**同步**做：先记 scrollHeight，插完立刻 `scrollTop += 高度差`，
   * 否则用户会先看到视口跳一下（`.chat-list` 已加 overflow-anchor:none，不会双重补偿）。
   * @returns {number} 实际新增的行数
   */
  function prependMessages(messages) {
    if (self.destroyed) return 0
    const visible = chatMessages(messages)
    if (visible.length === 0) {
      self.loadingOlder = false
      return 0
    }
    const beforeHeight = list.scrollHeight
    const beforeTop = list.scrollTop
    const atBottom = readNearBottom()
    const additions = []
    const touched = []
    for (const message of visible) {
      const key = String(keyOf(message))
      if (rows.has(key)) touched.push(message)
      else additions.push(message)
    }
    // app.js 的 olderFromMemory 已按升序返回；这里再排一次，任何调用方传乱序都不会插错
    additions.sort(compare)
    // 全部插到原第一条消息行之前（没有消息行时插到 typing/空状态之前）
    const ref = firstRowNode() || tailAnchor()
    for (const message of additions) {
      const key = String(keyOf(message))
      const node = makeRow(message)
      if (ref) list.insertBefore(node, ref)
      else list.append(node)
      rows.set(key, makeEntry(node, message))
      self.droppedKeys.delete(key)
    }
    // 重复 key 只更新内容（不再单独补偿，高度差统一在下面算）
    for (const message of touched) updateRow(message, false)
    const grown = list.scrollHeight - beforeHeight
    if (!atBottom) list.scrollTop = beforeTop + grown
    // 一页加载完成：解除 loading，下一次滚动/布局检查再决定要不要继续
    self.loadingOlder = false
    trimDomExcess()
    refreshTypingRow()
    updateEmptyRow()
    if (atBottom) scheduleScrollBottom()
    // 头部插入已做高度补偿，离底距离变了：重算按钮显隐
    updateScrollButton()
    return additions.length
  }

  /** 全量替换窗口（切会话/顺序兜底）。平时不要用，用 append/prepend/update。 */
  function setMessages(messages, options) {
    if (self.destroyed) return
    const opts = options && typeof options === 'object' ? options : {}
    const stick = opts.stick !== false
    const previousTop = list.scrollTop
    self.messages = Array.isArray(messages) ? messages : []
    clearRows()
    self.droppedKeys.clear()
    self.loadingOlder = false
    renderWindow(messages)
    self.mounted = true
    refreshTypingRow()
    updateEmptyRow()
    if (stick) {
      scheduleScrollBottom(true)
    } else {
      list.scrollTop = Math.min(previousTop, Math.max(0, list.scrollHeight - list.clientHeight))
      // 程序化改 scrollTop 的 scroll 事件要下一帧才到，这里先把贴底状态同步好，
      // 避免紧接着的 appendMessage 误以为用户还在底部。
      self.stick = readNearBottom()
      self.lastScrollTop = list.scrollTop
    }
    // 窗口整体换了，按新高度重新算按钮显隐（贴底时 forceBottom 已置位，会隐藏）
    updateScrollButton()
  }

  /**
   * 原地重建已挂载的消息行（昵称/头像/显示开关变了才用；普通增删消息别调它）。
   *
   * 旧实现每次 render 全量重建，昵称头像变化是“碰巧”刷新的；持久 DOM 下要显式刷新。
   * 做法：保留当前挂载窗口的顺序与条数，从最近一次 `self.messages` 快照里按 key 取最新
   * 消息对象重新 buildRow；快照里找不到的 key 沿用行自己的旧对象。
   * 重建后保留 scrollTop 与贴底状态：贴底仍然贴底，否则回到原来的像素位置。
   */
  function refreshRows() {
    if (self.destroyed) return
    const entries = rowsInOrder()
    if (entries.length === 0) {
      refreshTypingRow()
      updateEmptyRow()
      updateScrollButton()
      return
    }
    const atBottom = readNearBottom()
    const beforeTop = list.scrollTop
    // 从最新快照里按 key 取消息；快照比 DOM 旧时退回流自己记的消息（不丢行）
    const snapshot = new Map()
    for (const message of chatMessages(self.messages)) {
      snapshot.set(String(keyOf(message)), message)
    }
    const messages = entries.map((entry) => {
      const key = entry.node.dataset ? entry.node.dataset.key : ''
      return (key && snapshot.get(key)) || entry.message
    })
    for (const entry of entries) entry.node.remove()
    rows.clear()
    hideTypingRow()
    hideEmptyRow()
    for (const message of messages) {
      const node = makeRow(message)
      list.append(node)
      rows.set(String(keyOf(message)), makeEntry(node, message))
    }
    // typing 行的头像/名字也可能一起变了：藏掉后按当前 display/contact 重新建
    refreshTypingRow()
    updateEmptyRow()
    if (atBottom) {
      scheduleScrollBottom(true)
      updateScrollButton()
      return
    }
    self.stick = false
    list.scrollTop = Math.min(beforeTop, Math.max(0, list.scrollHeight - list.clientHeight))
    updateScrollButton()
  }

  // ── chrome 局部更新（绝不碰消息行）────────────────────
  function chromeAnchor(kind) {
    const index = CHROME_ORDER.indexOf(kind)
    for (let i = index + 1; i < CHROME_ORDER.length; i += 1) {
      const later = chrome[CHROME_ORDER[i]]
      if (later && later.parentNode === root) return later
    }
    // 所有 chrome 之后就是输入区
    return inputRow
  }

  function setChrome(kind, node) {
    const old = chrome[kind]
    if (old && old !== node) old.remove()
    chrome[kind] = node
    if (node) root.insertBefore(node, chromeAnchor(kind))
  }

  function clearChrome(kind) {
    const old = chrome[kind]
    if (old) old.remove()
    chrome[kind] = null
  }

  function setStatus(text) {
    const value = text === undefined || text === null ? '' : String(text)
    if (!value) {
      clearChrome('status')
      return
    }
    let node = chrome.status
    if (!node) {
      node = make('div', { class: 'chat-status' })
      setChrome('status', node)
    }
    if (node.textContent !== value) node.textContent = value
  }

  function setTyping(on) {
    const next = Boolean(on)
    const changed = next !== self.typing
    const atBottom = readNearBottom()
    self.typing = next
    // refreshTypingRow 内部幂等：没变化时不会重建节点
    refreshTypingRow()
    if (changed && next && atBottom) scheduleScrollBottom()
  }

  function setPending(listValue) {
    const items = Array.isArray(listValue) ? listValue : []
    if (items.length === 0) {
      clearChrome('pending')
      return
    }
    let bar = chrome.pending
    if (!bar) {
      bar = make('div', { class: 'pending-bar' })
      setChrome('pending', bar)
    }
    // 每次变化只重建待发条自身，不碰 list
    bar.replaceChildren()
    for (let index = 0; index < items.length; index += 1) {
      const attachment = items[index] || {}
      const remove = make('button', {
        class: 'pending-remove',
        onclick: () => {
          if (typeof deps.onRemovePending === 'function') deps.onRemovePending(index)
        },
      }, '×')
      bar.append(
        make(
          'div',
          { class: 'pending-chip' },
          make('span', { text: `${attachment.name}（${fmtSize(attachment.size)}）` }),
          remove,
        ),
      )
    }
  }

  /** 群聊 @ 条：成员来自 contact.members，选中状态由 app.js 传进来。 */
  function setMentionBar(members, ids) {
    const items = Array.isArray(members) ? members : []
    const selected = Array.isArray(ids) ? ids.map((id) => String(id)) : []
    if (items.length === 0) {
      clearChrome('mention')
      return
    }
    let bar = chrome.mention
    if (!bar) {
      bar = make('div', { class: 'mention-bar' })
      setChrome('mention', bar)
    }
    bar.replaceChildren()
    bar.append(make('span', { class: 'mention-hint', text: '@' }))
    for (const member of items) {
      const id = String(member?.type === 'account' ? member?.accountId ?? '' : member?.chatId ?? '')
      if (!id) {
        // 旧实现会留一个空 span 占位，这里保持一致
        bar.append(make('span'))
        continue
      }
      const isMe = member?.type === 'account' && id === String(state.relayAccount ?? '')
      const chip = make('button', {
        class: `mention-chip${selected.indexOf(id) >= 0 ? ' on' : ''}`,
        type: 'button',
      }, member?.name || id)
      if (isMe) chip.disabled = true
      chip.addEventListener('click', () => {
        if (isMe) return
        if (typeof deps.onMentionToggle === 'function') deps.onMentionToggle(id)
      })
      bar.append(chip)
    }
  }

  /** 待发语音条：试听/发送/删除。同一个 voice 对象重复设置时保留节点（试听不被打断）。 */
  function setPendingVoice(voice) {
    const next = voice && typeof voice === 'object' ? voice : null
    if (next !== null && next === pendingVoiceRef && chrome.pendingVoice) return
    if (next !== pendingVoiceRef) pausePendingVoice()
    pendingVoiceRef = next
    clearChrome('pendingVoice')
    pendingVoiceAudio = null
    pendingVoicePlayBtn = null
    if (!next) return

    const seconds = Math.max(0.1, Math.round(Number(next.durationMs || 0) / 100) / 10)
    const audio = make('audio', { src: next.url || '', preload: 'metadata' })
    const playBtn = make('button', { class: 'voice-draft-play', type: 'button', text: '▶' })
    playBtn.addEventListener('click', () => { void togglePendingVoicePlay() })
    audio.addEventListener('ended', () => {
      if (pendingVoicePlayBtn) pendingVoicePlayBtn.textContent = '▶'
      try { audio.currentTime = 0 } catch {}
    })
    audio.addEventListener('pause', () => {
      if (pendingVoicePlayBtn) pendingVoicePlayBtn.textContent = '▶'
    })
    const bar = make(
      'div',
      { class: 'voice-draft' },
      playBtn,
      make('span', { class: 'voice-draft-time', text: fmtDuration(seconds) }),
      make('button', {
        class: 'btn primary voice-draft-send',
        type: 'button',
        onclick: () => {
          if (typeof deps.onSendPendingVoice === 'function') deps.onSendPendingVoice()
        },
      }, '发送'),
      make('button', {
        class: 'btn voice-draft-remove',
        type: 'button',
        onclick: () => {
          if (typeof deps.onDiscardPendingVoice === 'function') deps.onDiscardPendingVoice()
        },
      }, '×'),
      audio,
    )
    pendingVoiceAudio = audio
    pendingVoicePlayBtn = playBtn
    setChrome('pendingVoice', bar)
  }

  function pausePendingVoice() {
    if (pendingVoiceAudio) {
      try { pendingVoiceAudio.pause() } catch {}
    }
    if (pendingVoicePlayBtn) pendingVoicePlayBtn.textContent = '▶'
  }

  async function togglePendingVoicePlay() {
    const audio = pendingVoiceAudio
    if (!audio) return
    if (!audio.paused) {
      audio.pause()
      return
    }
    try {
      await audio.play()
      if (pendingVoicePlayBtn) pendingVoicePlayBtn.textContent = '⏸'
    } catch {
      // 格式不支持时给用户一个提示；优先走 app.js 的 setStatus（带自动清除），否则只改本页状态栏
      const text = '试听失败（格式可能不受支持）'
      if (typeof deps.setStatus === 'function') deps.setStatus(text)
      else if (typeof deps.onStatus === 'function') deps.onStatus(text)
      else setStatus(text)
    }
  }

  /** 表情面板：打开时按 ctx.renderStickerPanel() 重新取节点（收藏增删后重复调用即可刷新）。 */
  function setStickerPanel(open) {
    const want = Boolean(open)
    if (!want) {
      clearChrome('sticker')
      return
    }
    if (typeof deps.renderStickerPanel !== 'function') return
    let panel = null
    try {
      panel = deps.renderStickerPanel()
    } catch {
      panel = null
    }
    if (!panel) return
    setChrome('sticker', panel)
  }

  /**
   * 录音状态：切图标（mic/stop）、recording class、busy 时禁用按钮，并按需创建/移除计时行。
   * 只改按钮和计时节点，绝不触发列表变更。
   */
  function setVoiceRecording(recordingState) {
    const source = recordingState && typeof recordingState === 'object' ? recordingState : {}
    const recording = Boolean(source.recording)
    if (recording !== voiceBtnRecording) {
      voiceBtnRecording = recording
      voiceBtn.replaceChildren(icon(recording ? 'stop' : 'mic'))
    }
    voiceBtn.classList.toggle('recording', recording)
    voiceBtn.title = recording ? '点击结束录音' : '点击开始录音'
    voiceBtn.disabled = Boolean(source.busy)
    if (recording) {
      if (!chrome.voiceTick) {
        voiceTickEl = make('div', { class: 'chat-voice-tick' })
        setChrome('voiceTick', voiceTickEl)
        // 先给一个 0:00 的初值；后续 onTick 只改 textContent
        updateVoiceTick(0)
      }
    } else {
      voiceTickEl = null
      clearChrome('voiceTick')
    }
  }

  /** 只改计时文案：不建节点、不碰列表（旧实现每次 render 重建，计时会乱闪）。 */
  function updateVoiceTick(elapsedMs) {
    if (!voiceTickEl) return
    const ms = Math.max(0, Number(elapsedMs) || 0)
    const text = `录音中 ${fmtDuration(ms / 1000)}…再点一次结束`
    if (voiceTickEl.textContent !== text) voiceTickEl.textContent = text
  }

  function setDraft(text) {
    const value = text === undefined || text === null ? '' : String(text)
    // 焦点在输入框时不覆盖：用户正在打字，重绘不能把输入吃掉
    if (typeof document !== 'undefined' && document.activeElement === input) return
    if (input.value === value) return
    input.value = value
  }

  function getDraftValue() {
    return String(input.value ?? '')
  }

  // ── mount / attach / destroy ─────────────────────────
  /**
   * 挂载（幂等）：同一 chatId 重复调用只刷新 chrome + 增量同步消息行，绝不重建列表。
   * @param {object} contact 当前会话联系人
   * @param {Array} messages 当前会话消息（contact.messages）
   * @param {{display?: {typing?: boolean, avatars?: boolean}, chatId?: string}} options
   */
  function mount(contact, messages, options) {
    if (self.destroyed) return
    const opts = options && typeof options === 'object' ? options : {}
    const nextContact = contact && typeof contact === 'object' ? contact : null
    const nextChatId = String(nextContact?.chatId ?? opts.chatId ?? '')
    const nextDisplay = resolveDisplay(opts.display)
    const sameChat = self.mounted && nextChatId === self.chatId
    const avatarsChanged = sameChat && nextDisplay.avatars !== self.display.avatars

    self.contact = nextContact
    self.chatId = nextChatId
    self.messages = Array.isArray(messages) ? messages : []
    self.display = nextDisplay

    if (!sameChat) {
      // 首屏/换会话：清空重建窗口，底部对齐（rAF 一次 scrollTop=scrollHeight）
      self.typing = Boolean(state.typing)
      self.hasOlder = true
      self.loadingOlder = false
      self.lastOlderAt = 0
      self.stick = true
      self.lastScrollTop = 0
      self.droppedKeys.clear()
      clearRows()
      renderWindow(messages)
      self.mounted = true
      refreshChrome()
      scheduleScrollBottom(true)
      // 列表短到没有滚动条时 scroll 事件不会来，主动检查一次“是否还有更早的”
      scheduleOlderCheck()
      // 首屏先隐藏按钮（forceBottom 已置位），rAF 落底后再按真实位置校正
      updateScrollButton()
      return
    }

    // 同会话重复 mount：不重建消息行
    if (avatarsChanged) refreshRows()
    else syncMessages(messages)
    self.mounted = true
    refreshChrome()
    if (self.stick) scheduleScrollBottom()
    updateScrollButton()
  }

  /** 刷新所有 chrome 当前值（mount 幂等分支与首次 mount 都用它）。 */
  function refreshChrome() {
    setStatus(typeof state.status === 'string' ? state.status : '')
    setTyping(Boolean(state.typing))
    setPending(Array.isArray(state.pending) ? state.pending : [])
    const contact = currentContact()
    const members = contact?.kind === 'group' && Array.isArray(contact.members) ? contact.members : []
    const ids = Array.isArray(state.pendingMentions) ? state.pendingMentions : []
    setMentionBar(members, ids)
    setPendingVoice(pickPendingVoice())
    setStickerPanel(Boolean(state.stickerPanel))
    if (typeof deps.getVoiceState === 'function') {
      const voiceState = deps.getVoiceState()
      setVoiceRecording(voiceState && typeof voiceState === 'object'
        ? voiceState
        : { recording: false, busy: false })
    }
    // 草稿：优先 state.draft（app.js 每次输入都会同步），否则退回联系人自身存的草稿
    setDraft(typeof state.draft === 'string' ? state.draft : (contact?.draft ?? ''))
  }

  /** 当前会话的待发语音：新结构按 chatId 存，旧结构（全局单例）作兼容读。 */
  function pickPendingVoice() {
    const byChat = state.pendingVoiceByChat
    if (byChat && typeof byChat === 'object') {
      return Object.prototype.hasOwnProperty.call(byChat, self.chatId)
        ? (byChat[self.chatId] || null)
        : null
    }
    return state.pendingVoice || null
  }

  /** 挂到容器上（幂等）。节点被外部 replaceChildren 摘掉后再挂回来时恢复滚动位置。 */
  function attach(container) {
    if (self.destroyed || !container) return
    if (root.parentNode === container) return
    if (root.parentNode) root.remove()
    container.append(root)
    // 脱离文档再挂回来，浏览器会把 scrollTop 归零：按离开前的位置恢复（restoreScroll 里会刷新按钮）
    requestAnimationFrame(restoreScroll)
  }

  /** 从容器上摘下来（聊天页切到别的页面时用），不销毁、不丢消息行。 */
  function detach() {
    if (self.destroyed) return
    // 离开聊天页时把待发语音停掉（旧实现整页重建，音频节点被丢弃；这里显式暂停）
    pausePendingVoice()
    if (root.parentNode) {
      self.lastScrollTop = list.scrollTop
      root.remove()
    }
  }

  /** 彻底销毁（切会话/退出登录/清数据）。之后所有方法都变 no-op。 */
  function destroy() {
    if (self.destroyed) return
    pausePendingVoice()
    self.destroyed = true
    if (scrollRaf) {
      cancelAnimationFrame(scrollRaf)
      scrollRaf = 0
    }
    clearRows()
    self.droppedKeys.clear()
    pendingVoiceRef = null
    pendingVoiceAudio = null
    pendingVoicePlayBtn = null
    voiceTickEl = null
    if (root.parentNode) root.remove()
  }

  /** app.js 用来维护“还有没有更早的消息”；同时负责解除本模块的 loading 标志。 */
  function setHasOlder(value) {
    self.hasOlder = Boolean(value)
    self.loadingOlder = false
    if (!self.hasOlder) return
    // 刚知道“还有更早”时，如果列表还贴着顶（常见于短会话/翻到底），主动补一页
    scheduleOlderCheck()
  }

  // ── 持久节点的事件：只在创建时绑一次 ─────────────────
  list.addEventListener('scroll', handleScroll, { passive: true })
  // 图片/头像是 load 事件（不冒泡），用 capture 捕获；贴底时才补滚
  list.addEventListener('load', handleListLoad, true)

  input.addEventListener('input', () => {
    if (typeof deps.onDraftInput === 'function') deps.onDraftInput(input.value)
  })
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      if (typeof sendAction === 'function') sendAction()
    }
  })
  sendBtn.addEventListener('click', () => {
    if (typeof sendAction === 'function') sendAction()
  })
  stickerBtn.addEventListener('click', () => {
    if (typeof deps.onToggleSticker === 'function') deps.onToggleSticker()
  })
  attachBtn.addEventListener('click', () => {
    if (typeof deps.onPickFile === 'function') deps.onPickFile()
  })
  photoBtn.addEventListener('click', () => {
    if (typeof deps.onPickImage === 'function') deps.onPickImage()
  })
  // 点击切换录音：点一下开始，再点一下结束；状态机在 voice-session.mjs，本模块只发事件
  voiceBtn.addEventListener('click', () => {
    if (typeof deps.onToggleVoice === 'function') deps.onToggleVoice()
  })
  // 「回到最新消息」：只绑一次；强制滚底（forceBottom 置位后 updateScrollButton 会立即隐藏按钮）
  scrollBottomBtn.addEventListener('click', () => {
    self.stick = true
    scheduleScrollBottom(true)
    updateScrollButton()
  })
  // 桌面端 mousedown 默认会把焦点移到按钮上（textarea 失焦）：拦掉，保住用户正在打字的焦点
  scrollBottomBtn.addEventListener('mousedown', (event) => {
    if (event && typeof event.preventDefault === 'function') event.preventDefault()
  })

  // ── 对外 API（实现要点第 6 节）────────────────────────────
  return {
    root,
    list,
    /** 当前会话 id；app.js 用它判断“是否同一个会话，能不能复用实例” */
    get chatId() {
      return self.chatId
    },
    attach,
    detach,
    mount,
    destroy,
    setMessages,
    syncMessages,
    appendMessage,
    insertSorted,
    prependMessages,
    updateMessage,
    /** 昵称/头像/显示开关变化后，用最新快照原地重建已挂载行（实现要点 6.4） */
    refreshRows,
    setHasOlder,
    setStatus,
    setTyping,
    setPending,
    setPendingVoice,
    setStickerPanel,
    setMentionBar,
    setDraft,
    getDraftValue,
    setVoiceRecording,
    updateVoiceTick,
    isNearBottom: readNearBottom,
    scrollToBottom: () => scheduleScrollBottom(true),
    /** 当前挂载的消息行数（诊断用；不含 typing/空状态节点） */
    mountedCount: () => rows.size,
    /** 被顶部上限卸载的条数（>0 说明内存里还有更早的可以直接 loadOlder） */
    droppedTop: () => self.droppedKeys.size,
  }
}
