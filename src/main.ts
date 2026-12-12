// @ts-nocheck —— TS 迁移 P1 临时标记：本文件只做搬移，P2–P4 分阶段补类型后移除
// Pod App —— 网页版界面。
//
// 与桥接的唯一契约是《Pod 桥接协议 v1》：
//   GET  /events?since=&token=  SSE 推送
//   POST /send                  发消息
//   POST /pair                  配对换 token
//   GET  /history               历史
//
// 界面结构：头像常驻左上，四个大类在底栏（消息/联系人/动态/设置）。
// 动态是**本地笔记**，不经过桥接（见设计文档 9.5）。

/**
 * 存储键。
 *
 * 消息与 seq 按会话隔离：现阶段只有一个联系人，缓存键里的 "private" 只是历史遗留的槽位名
 * （V2 的协议层已经不再使用 private，这里仅用于本地存储键，避免旧缓存失效）。
 * 将来有多 agent / 群聊时，每个会话一套消息与水位，互不干扰。
 */
const DEFAULT_CHAT = 'private'
const chatKey = (id, kind) => `pod.chat.${id}.${kind}`

const LS = {
  server: 'pod.server',
  token: 'pod.token',
  messages: chatKey(DEFAULT_CHAT, 'messages'),
  seq: chatKey(DEFAULT_CHAT, 'seq'),
  notes: 'pod.notes',
  push: 'pod.push',
}

const TYPING_TIMEOUT_MS = 15_000
import { archiveKey, pickOlder } from './core/store/archive.js'
import { DriveApiError, createDriveClient } from './core/drive/client.js'
import { createChatView } from './app/components/chat-view.js'
import { olderFromMemory, pageExhausted, trimProtected } from './core/messages/chat-window.js'
import { cspViolationEntry, formatCspViolations, pushCspViolation } from './diagnostics/csp-report.js'
import { applyContentVisibility, CONTENT_VISIBILITY_DEBUG_KEY, parseContentVisibility } from './diagnostics/content-visibility.js'
import { cacheBytes, parseLimit, planEvictions, planIdleRelease, refsOf, totalRefs, uniqueBlobUrls } from './core/files/url-cache.js'
import { collectMemory } from './diagnostics/memory.js'
import { createRowBuilders } from './app/components/message-rows.js'
import { renderMarkdown } from './render/markdown.js'
import { hydrateRichContent } from './render/md-hydrate.js'
import { READER_MAX_BYTES, buildReaderSrcdoc, decodeBase64Utf8 } from './render/reader.js'
import {
  compareMessages,
  dedupeKey,
  failOptimistic,
  findReplayTarget,
  insertSorted,
  isMine,
  nodeKey,
  normalizeLoaded,
  settleOptimistic,
  shouldCountUnread,
  stripDuplicateMessages,
  stripTransient,
} from './core/messages/messages.js'
import { createVoiceSession } from './voice/voice-session.js'

// 内存里最多保留多少条（超过就归档到 IndexedDB）
// 调试旋钮：localStorage['pod.debug.maxMessages'] 改成小值就能在几十条时验证归档
const MAX_LOCAL_MESSAGES = Number(
  (typeof localStorage !== 'undefined' && localStorage.getItem('pod.debug.maxMessages')) || 0,
) || 500
// 写入 localStorage 的上限：**必须与内存上限同口径**（P0-1）。
// 旧版是内存 800 / 落盘 500：超过 500 条后，501~800 这段在 reload 时既不在内存
// （落盘只存最近 500）也不在归档（归档只切 800 以上的），表现为聊天记录中间缺一截、
// 往上翻也翻不到。现在两边都是 500，裁剪时先把溢出归档，再落盘同一批。
const PERSIST_MESSAGES = MAX_LOCAL_MESSAGES

migrateLegacyCache()

/**
 * 默认中继地址：跟着当前页面的主机名走。
 * 为什么不能写死 127.0.0.1：手机上 127.0.0.1 指手机自己，
 * 而中继通常跑在电脑上——用 192.168.x.x 打开的页面，默认就该连那个地址。
 */
function defaultRelayUrl() {
  try {
    const host = location.hostname || new URL(location.href).hostname
    if (host) return `http://${host}:8800`
  } catch {
    // 拿不到 location（测试环境等）就退回本机
  }
  return 'http://127.0.0.1:8800'
}

/**
 * 旧版单对话缓存（`pod.chat.private.messages`）里的消息。
 *
 * 现在只在"还没有联系人"时作为兜底读一次（首次启动迁移），之后由
 * `state.messages` 访问器指向 `activeContact().messages`，不再写回这个旧键（P0-1）。
 */
let legacyMessages = parse(read(LS.messages), [])

const state = {
  tab: 'messages',
  /** 'list' | 'chat' | 'profile' | 'moment-edit' */
  view: 'list',
  editingNoteId: '',
  /** 设置页当前打开的大类；空 = 分类首页 */
  settingsCat: '',
  /** 'me' | 'agent' —— 当前查看的资料页 */
  profileWho: 'agent',
  server: read(LS.server) || defaultRelayUrl(),
  token: read(LS.token) || '',
  /** 中继账号（relay 模式下显示用） */
  relayAccount: read('pod.relayAccount') || '',
  /** 中继服务器名（从 /info 读，登录页用来确认连对了服务器） */
  serverName: '',
  /** 中继协议版本（从 /info.protocol 读；0 = 还不知道，网盘 tab 未知时先显示） */
  serverProtocol: 0,
  /** 已经查询过服务器名的地址，避免每次 render 都请求 */
  serverNameFor: '',
  /**
   * 当前会话的消息（只读访问器，P1-6）。
   *
   * 旧写法是 `state.messages` 与 `contact.messages` 手工别名：任何一处换了数组引用
   * （例如非当前会话裁剪用 `slice` 重建）别名就断了，列表页收消息后进会话会丢最新几条。
   * 现在只留 `activeContact().messages` 一个来源；所有裁剪/排序一律原地 splice/sort。
   * 还没有联系人时（首次启动迁移前）退回旧版单对话缓存。
   */
  get messages() {
    return activeContact()?.messages ?? legacyMessages
  },
  seq: Number(read(LS.seq) || 0) || 0,
  notes: parse(read(LS.notes), []),
  conn: 'offline',
  typing: false,
  status: '',
  /** 推送区的局部提示（显示在按钮旁，不放顶部） */
  pushMsg: '',
  pushEnabled: read(LS.push) === '1',
  draft: '',
  /** 本地资料（属于 profile 区，清缓存不影响） */
  profile: parse(read('pod.profile'), null) ?? {
    myName: '我',
    agentName: 'agent',
    myAvatar: '',
    agentAvatar: '',
    background: '',
    /** 这个联系人的 chatId：8 位数字，本地生成，桥接设置页要填同一个值 */
    agentChatId: '',
  },
  /** 桥接返回的已登记 chatId 列表（welcome.chats），用于显示"是否已配对" */
  serverChats: null,
  /**
   * 中继表单草稿。
   * 为什么要有：setStatus() 会调 render() 整页重建，输入框是新建的——不存草稿就丢了。
   * 密码只放内存不落盘；地址、账号、昵称可以持久化。
   */
  relayDraft: {
    url: read(LS.server) || defaultRelayUrl(),
    accountId: read('pod.relayAccount') || '',
    nickname: read('pod.relayNickname') || '',
    pass: '',
    pass2: '',
    serverPass: '',
  },
  /** 中继表单模式：默认登录（老用户直接进），注册是次入口 */
  relayMode: 'login',
  /**
   * 联系人（每个对应一个 chatId）。
   * 结构：{ chatId, name, avatar, messages[], seq, draft, unread, lastAt }
   */
  contacts: [],
  /** 当前打开的对话（chatId） */
  activeChatId: '',
  /** 已上传、等待随下一条消息发出的附件 */
  pending: [],
  /**
   * 录好但还没发的语音，按 chatId 存：{ [chatId]: { blob, mime, durationMs, url } }（实现要点 8.5）。
   * 旧版是全局单例，A 会话录的语音可能出现在 B 会话并可发给 B。
   */
  pendingVoiceByChat: {},
  /** 录音状态快照（voice-session 推送，UI 只读）：{ recording, busy, startedAt, chatId } */
  voiceRecording: { recording: false, busy: false, startedAt: 0, chatId: '' },
  /** 群聊待发送的 @ 名单（成员 id 数组），发出去后清空 */
  pendingMentions: [],
  /** 加载更早的请求是否在途；防止哨兵/滚动重复触发（实现要点 8.4） */
  loadingOlder: false,
  /** 群设置里「邀请」面板展开的群号（'' = 收起）；以后要支持按 ID 邀请，先留这个入口 */
  inviteOpen: '',
  /** 上传中提示 */
  uploading: false,
  /**
   * 网盘页缓存（协议 3）。
   *
   * render() 只按这份缓存同步重建，**不在渲染路径里发请求**；
   * 异步结果回来后要么局部更新节点（搜索框不丢焦点），要么在下次 render 时自然生效。
   * path 是进入文件夹的栈（面包屑），folderId 是当前层；根目录 folderId=null。
   */
  drive: {
    /** 至少成功加载过一次 */
    loaded: false,
    /** 首屏/整页加载中 */
    loading: false,
    /** 滚动分页加载中 */
    loadingMore: false,
    /** 上传中（串行上传期间置位，防止重复进上传流程） */
    uploading: false,
    /** 下次进入网盘 tab 需要重新拉第一页（tab 切换/登录切换时置位） */
    needsRefresh: true,
    /** 当前文件夹 id；null = 根目录 */
    folderId: null,
    /** 面包屑：进入过的文件夹（不含根） */
    path: [],
    folders: [],
    files: [],
    usage: { used: 0, quota: 0 },
    /** 下一页游标；null = 没有更多 */
    cursor: null,
    /** 服务端搜索词（防抖后） */
    query: '',
    /** 列表滚动位置：网盘页是整页重建的，render 前后靠它恢复（别一动就弹回顶部） */
    scrollTop: 0,
    /** 页内提示（上传/删除结果，不触发整页 render） */
    status: '',
    error: '',
  },
  /** 安卓原生桥是否可用 */
  nativeFs: false,
  /** 桌面壳的本机文件接口是否可用 */
  localFs: false,
  localFsDir: '',
  /** 文件 id -> objectURL 缓存（0.8.3 起带数量/字节上限与 LRU 淘汰，0.8.7 B3 起带 refs，见文件缓存函数区） */
  fileUrls: {},
  /** 文件策略：{ autoSaveMB, fileLibLimitMB } */
  localSettings: parse(read('pod.localSettings'), null) ?? { autoSaveMB: 10, fileLibLimitMB: 0 },
  /** 已收藏的表情 */
  stickers: [],
  /** 表情面板是否展开 */
  stickerPanel: false,
  stream: null,
  /** 诊断计数：收到多少 SSE 帧、应用了多少条消息、最后一条帧的时间 */
  debug: {
    frames: 0,
    msgs: 0,
    applied: 0,
    filtered: 0,
    lastFrameAt: 0,
    lastError: '',
    // P0 度量：render 次数 / 聊天页挂载次数 / 上次挂载耗时(ms) / 最近一次挂载的消息行数。
    // 改造后用这几个数对比"开一次对话重建几次、挂多少行、快了多少"。
    renders: 0,
    chatMounts: 0,
    lastMountMs: 0,
    // P1 首开计时：mount（建首屏行）与 attach（挂 DOM + 滚到底）分开计；首帧在 openChat 里测
    lastAttachMs: 0,
    lastPaintMs: 0,
    activeMsgCount: 0,
    domRows: 0,
    // Markdown 渲染调试开关：pod.debug.mdEnabled='0' 关闭；pod.debug.mdLimit 覆盖 200 字上限
    mdEnabled: read('pod.debug.mdEnabled') !== '0',
    mdLimit: Math.max(1, Math.floor(Number(read('pod.debug.mdLimit')) || 200)),
    // 麦克风自检最近一次结果（纯文本，设置页重建后仍能显示）与完成时间
    micTest: '',
    micTestAt: 0,
    // 加载缓存时一次性清理掉的重复消息条数（stripDuplicateMessages 接线）
    dedupeRemoved: 0,
    // CSP 违规记录：启动时注册的违规监听写入，只保留最近 20 条（见 csp-report.mjs）
    cspViolations: [],
    // 文件 objectURL 缓存：本轮 revoke 过的条数 / 最近一次释放原因（诊断 __podMem 用）
    fileUrlEvicted: 0,
    lastFileUrlRelease: '',
    // B4：离开/退后台收缩计数与最近一次结果（诊断页显示）
    shrinkCount: 0,
    shrinkRowsLast: 0,
    shrinkReasonLast: '',
    // B5：安卓新壳流式文件命中/保存计数（诊断页显示，验证是否绕开 Base64 路径）
    nativeFileUrlHits: 0,
    nativeStreamSaves: 0,
    nativeStreamFails: 0,
  },
}

const el = {
  title: document.getElementById('title'),
  view: document.getElementById('view'),
  conn: document.getElementById('conn'),
  tabs: document.getElementById('tabs'),
  avatar: document.getElementById('avatar'),
  back: document.getElementById('back'),
  menu: document.getElementById('menu'),
}

// ── 小工具 ────────────────────────────────────────────
function read(key) {
  try {
    return localStorage.getItem(key) || ''
  } catch {
    return ''
  }
}

function write(key, value) {
  try {
    localStorage.setItem(key, value)
  } catch {
    // 存储满/被禁用时忽略
  }
}

/** 一次性迁移：把老版本的 pod.messages / pod.seq 搬进会话键。 */
function migrateLegacyCache() {
  try {
    const legacyMessages = localStorage.getItem('pod.messages')
    if (legacyMessages && !localStorage.getItem(LS.messages)) {
      localStorage.setItem(LS.messages, legacyMessages)
      localStorage.removeItem('pod.messages')
    }
    const legacySeq = localStorage.getItem('pod.seq')
    if (legacySeq && !localStorage.getItem(LS.seq)) {
      localStorage.setItem(LS.seq, legacySeq)
      localStorage.removeItem('pod.seq')
    }
  } catch {
    // 存储不可用时忽略
  }
}

function parse(text, fallback) {
  try {
    const value = JSON.parse(text)
    return value ?? fallback
  } catch {
    return fallback
  }
}

function fmtTime(at) {
  const date = new Date(at)
  const now = new Date()
  const sameDay = date.toDateString() === now.toDateString()
  const pad = (n) => String(n).padStart(2, '0')
  return sameDay
    ? `${pad(date.getHours())}:${pad(date.getMinutes())}`
    : `${date.getMonth() + 1}/${date.getDate()} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function makeNode(tag, props = {}, ...children) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null) continue
    if (key === 'class') node.className = value
    else if (key === 'onclick') node.addEventListener('click', value)
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value)
    else if (key === 'text') node.textContent = value
    else node.setAttribute(key, value)
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue
    node.append(child instanceof Node ? child : document.createTextNode(String(child)))
  }
  return node
}

// ── 线性图标 ─────────────────────────────────────────
// 工具栏统一 24×24、2px 描边、圆角端点，与参考图标同一套线条风格。
const SVG_NS = 'http://www.w3.org/2000/svg'
const TOOL_ICONS = {
  smile: [
    ['circle', { cx: 12, cy: 12, r: 10 }],
    ['path', { d: 'M8 14s1.5 2 4 2 4-2 4-2' }],
    ['path', { d: 'M9 9h.01' }],
    ['path', { d: 'M15 9h.01' }],
  ],
  plus: [
    ['circle', { cx: 12, cy: 12, r: 10 }],
    ['path', { d: 'M8 12h8' }],
    ['path', { d: 'M12 8v8' }],
  ],
  image: [
    ['rect', { x: 3, y: 3, width: 18, height: 18, rx: 2, ry: 2 }],
    ['circle', { cx: 9, cy: 9, r: 2 }],
    ['path', { d: 'm21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21' }],
  ],
  mic: [
    ['path', { d: 'M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z' }],
    ['path', { d: 'M19 10v2a7 7 0 0 1-14 0v-2' }],
    ['path', { d: 'M12 19v3' }],
  ],
  // 录音中：实心方块，表示"再点一下结束"
  stop: [
    ['rect', { x: 7, y: 7, width: 10, height: 10, rx: 2, fill: 'currentColor', stroke: 'none' }],
  ],
  // 网盘云朵：平底、三团圆润弧线（左小丘 / 中间上峰 / 右侧大丘），单线描边、不填充。
  // 三段圆弧是同一枚图标，用于「网盘文件」入口、picker、图片查看器与「保存到网盘」菜单。
  cloud: [
    ['path', { d: 'M7 18A3 3 0 0 1 6.52 12.04A5.5 5.5 0 0 1 16.29 9.06A4.5 4.5 0 1 1 17 18Z' }],
  ],
}

function iconNode(name, size = 22) {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  for (const [tag, attrs] of TOOL_ICONS[name] || []) {
    const el = document.createElementNS(SVG_NS, tag)
    for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value))
    svg.append(el)
  }
  return svg
}

/** 设置提示，并在若干秒后自动清掉，避免"上传失败"一直挂在那里。 */
let statusTimer = null
function setStatus(text, autoClearMs = 6000) {
  state.status = text
  if (statusTimer) clearTimeout(statusTimer)
  if (text && autoClearMs > 0) {
    statusTimer = setTimeout(() => {
      statusTimer = null
      state.status = ''
      // 聊天页只改状态栏节点，不再整页重建（实现要点 8.2）
      applyStatusView()
    }, autoClearMs)
  }
  applyStatusView()
}

/** 推送区的局部提示：显示在按钮正下方，6 秒后消失。 */
let pushMsgTimer = null
function flash(text) {
  state.pushMsg = text
  if (pushMsgTimer) clearTimeout(pushMsgTimer)
  pushMsgTimer = setTimeout(() => {
    pushMsgTimer = null
    state.pushMsg = ''
    render()
  }, 6000)
  render()
}

/**
 * 高危操作的二次确认：弹窗随机生成 6 位数字，输入一致才允许继续。
 *
 * 比 window.confirm 多一道「读取并输入」的动作，单手误触很难连点过去。
 * 仅做客户端校验——这里防的是误触，不是恶意攻击。
 */
function confirmDanger({ title = '危险操作', message = '', confirmText = '确认执行' } = {}) {
  return new Promise((resolve) => {
    const code = String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0')
    const overlay = makeNode('div', { class: 'danger-overlay' })
    const card = makeNode('div', { class: 'danger-card', role: 'dialog', 'aria-modal': 'true' })
    const input = makeNode('input', {
      class: 'danger-input',
      type: 'text',
      inputmode: 'numeric',
      autocomplete: 'off',
      maxlength: '6',
      placeholder: '输入上方数字',
      'aria-label': '输入 6 位确认数字',
    })
    const cancelBtn = makeNode('button', { class: 'btn', type: 'button' }, '取消')
    const confirmBtn = makeNode(
      'button',
      { class: 'btn danger', type: 'button', disabled: 'disabled' },
      confirmText,
    )

    const close = (ok) => {
      overlay.remove()
      resolve(ok)
    }
    const sync = () => {
      confirmBtn.disabled = input.value !== code
    }

    input.addEventListener('input', () => {
      input.value = input.value.replace(/\D/g, '').slice(0, 6)
      sync()
    })
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !confirmBtn.disabled) close(true)
    })
    cancelBtn.addEventListener('click', () => close(false))
    confirmBtn.addEventListener('click', () => {
      if (!confirmBtn.disabled) close(true)
    })
    overlay.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') close(false)
    })

    card.append(
      ...[
        makeNode('div', { class: 'danger-title', text: title }),
        message ? makeNode('div', { class: 'danger-message', text: message }) : null,
        makeNode('div', { class: 'danger-code', text: code }),
        makeNode('div', { class: 'danger-hint', text: '为防止误触，请输入上面的 6 位数字：' }),
        input,
        makeNode('div', { class: 'danger-actions' }, cancelBtn, confirmBtn),
      ].filter(Boolean),
    )
    overlay.append(card)
    document.body.append(overlay)
    sync()
    requestAnimationFrame(() => input.focus())
  })
}

// ── 客户端本地文件库（IndexedDB）──────────────────────
// 为什么要单独存：手机上如果只有"缓存"，清一次或换页面就全没了，
// 翻历史会重新下载甚至裂图。文件必须和缓存分区：清缓存不碰文件。
const FILE_DB = 'pod-files'
const FILE_STORE = 'files'
const FILE_META_STORE = 'filemeta'
const STICKER_STORE = 'stickers'
const MESSAGE_STORE = 'messages'

// 桌面壳在自家 HTTP 服务器上提供 /local/* 接口（与界面同源），
// 用 fetch 直接调即可，不依赖 preload 注入。
// 网页版没有这些路由，探测失败就退回 IndexedDB。
function localFsOn() {
  return state.localFs === true
}

/**
 * 安卓壳通过 addJavascriptInterface 暴露 window.PodShell。
 * 为什么用 JS 桥而不是 /local/* HTTP：WebView 的 shouldInterceptRequest
 * 拿不到 POST body，写不了文件；JS 桥是 Android 官方给这个场景的机制。
 */
function nativeFs() {
  return typeof window !== 'undefined' && window.PodShell ? window.PodShell : null
}

/**
 * B5：安卓新壳的流式文件 API（fileUrl / hasFile / saveFileFromUrl）。
 * 旧壳与网页版没有这些方法，返回 null，调用方继续走原 base64/IndexedDB 路径。
 */
function nativeStreamFs() {
  const native = nativeFs()
  if (!native) return null
  if (typeof native.fileUrl !== 'function') return null
  if (typeof native.hasFile !== 'function') return null
  if (typeof native.saveFileFromUrl !== 'function') return null
  return native
}

/**
 * 调原生通知桥，兼容"三参数"和"两参数"两代壳。
 *
 * Android 的 JavascriptInterface 是按**方法名 + 参数个数**匹配的：
 * 少一个参数会直接抛 "method not found"，而不是忽略默认值。
 * 所以这里先试三参数（新壳，带 chatId 可跳转），失败再退回两参数（旧壳）。
 *
 * @returns {boolean} 有没有成功交给原生
 */
function notifyNative(title, body, chatId = '') {
  const native = nativeFs()
  if (!native || typeof native.notify !== 'function') return false
  try {
    native.notify(title, body, String(chatId || ''))
    return true
  } catch {
    try {
      native.notify(title, body)
      return true
    } catch {
      return false
    }
  }
}

/** blob → 纯 base64（去掉 dataURL 前缀），给 JS 桥用。 */
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const text = String(reader.result ?? '')
      const index = text.indexOf(',')
      resolve(index >= 0 ? text.slice(index + 1) : '')
    }
    reader.onerror = () => reject(reader.error ?? new Error('读取失败'))
    reader.readAsDataURL(blob)
  })
}

function base64ToBlob(base64, mime) {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return new Blob([bytes], { type: mime || 'application/octet-stream' })
}

const localUrl = (path, params = {}) => {
  const search = new URLSearchParams(params).toString()
  return `/local${path}${search ? '?' + search : ''}`
}

/** 启动时探测一次：桌面壳有 /local/dir，网页版没有。 */
async function probeLocalFs() {
  if (nativeFs()) {
    state.nativeFs = true
    state.localFs = false
    state.localFsDir = String(nativeFs().filesDir?.() ?? '')
    return true
  }
  try {
    const res = await fetch(localUrl('/dir'), { cache: 'no-store' })
    if (!res.ok) return false
    const body = await res.json().catch(() => null)
    state.localFs = Boolean(body?.ok)
    state.localFsDir = body?.dir ?? ''
    return state.localFs
  } catch {
    return false
  }
}

function openFileDb() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) return reject(new Error('当前环境不支持本地文件库'))
    // 版本 2：把元数据单独放一张表。
    // 为什么要拆：blob 和元数据放一起时，统计容量必须把所有 blob 反序列化出来，
    // 文件库到几 GB 时打开设置页会卡死（QQ 清理缓存慢就是这个原因）。
    const request = indexedDB.open(FILE_DB, 3)
    request.onupgradeneeded = (event) => {
      const db = request.result
      const hadFiles = db.objectStoreNames.contains(FILE_STORE)
      if (!hadFiles) db.createObjectStore(FILE_STORE, { keyPath: 'id' })
      if (!db.objectStoreNames.contains(FILE_META_STORE)) db.createObjectStore(FILE_META_STORE, { keyPath: 'id' })
      if (!db.objectStoreNames.contains(STICKER_STORE)) db.createObjectStore(STICKER_STORE, { keyPath: 'id' })
      // 版本 3：消息归档（超出内存上限的旧消息）
      if (!db.objectStoreNames.contains(MESSAGE_STORE)) db.createObjectStore(MESSAGE_STORE, { keyPath: 'key' })

      // 只在 1 → 2 升级时迁移一次：老记录把元数据和 blob 放一起，这里补元数据。
      // 不能放在 onsuccess 里——那会每次打开数据库都全量扫一遍，文件多了直接卡死。
      if (hadFiles && event.oldVersion < 2) {
        const tx = request.transaction
        const metaStore = tx.objectStore(FILE_META_STORE)
        const cursorReq = tx.objectStore(FILE_STORE).openCursor()
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result
          if (!cursor) return
          const value = cursor.value ?? {}
          metaStore.put({
            id: value.id,
            name: value.name ?? '',
            mime: value.mime ?? value.blob?.type ?? 'application/octet-stream',
            size: value.size ?? value.blob?.size ?? 0,
            savedAt: value.savedAt ?? Date.now(),
          })
          cursor.continue()
        }
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

// ── 文件 objectURL 缓存（0.8.3 / 内存优化 A1 → 0.8.7 / B3 引用计数）──
//
// state.fileUrls: id -> { id, url, size, usedAt, refs }
// 背景：objectURL 会把 Blob 锁在内存里；旧实现只增不减（只有清空文件库才 revoke），
// 图片多的会话会持续涨。A1 先加数量/字节上限（LRU 淘汰 + revoke），并用"当前文档里
// 仍被 img/audio/video 引用的 URL"做 pinned 保护、最近 30 秒用过的给空闲保护期；
// B3 再加引用计数 refs：
//   · ChatView 在行节点进入/离开 DOM 时回调 onRowMount / onRowUnmount；
//   · 这里扫描行内 img/audio/video 的 blob src，按 URL 反查条目做 retain/release；
//   · refs > 0 的条目连上限淘汰也不碰，refs 归零后延迟到空闲保护期结束再清理；
//   · B2 的图片/语音是懒加载的（挂载时还没有 blob src），所以媒体 load 之后会再补一次。
//
// 调试键（localStorage）：pod.debug.fileUrlMaxCount / pod.debug.fileUrlMaxBytes，0 = 不限制。
const FILE_URL_MAX_COUNT = parseLimit(read('pod.debug.fileUrlMaxCount'), 24)
const FILE_URL_MAX_BYTES = parseLimit(read('pod.debug.fileUrlMaxBytes'), 24 * 1024 * 1024)
/** 最近多少毫秒内用过的 objectURL 不淘汰（保护正在加载/刚显示的图）。 */
const FILE_URL_IDLE_MS = 30_000
/** B3：refs 归零的空闲条目低水位；空闲清扫最多保留这么多个最新的空闲条目。 */
const FILE_URL_LOW_WATER = 8
/**
 * B3：引用归零后延迟多久做空闲清扫。
 * 必须比空闲保护期长一点：刚归零的条目可能还在下载/预览，不能立刻 revoke。
 */
const FILE_URL_SWEEP_DELAY_MS = FILE_URL_IDLE_MS + 1_000
/** id -> 正在解析的 Promise：同一文件并发 resolve 只下载/保存一次。 */
const fileUrlInflight = new Map()
/**
 * B3：行节点 -> 该节点已登记引用的 objectURL 列表。
 * 用 WeakMap 不拖住已被 chat-view 丢弃的节点；release 只按这里记过的 URL 回退，
 * 节点被重复 unmount / 被外部改过 src 都不会把别人的计数减掉。
 */
const rowFileUrlRefs = new WeakMap()
/** B3：排队中的空闲清扫定时器（同一时间只排一次）。 */
let fileUrlSweepTimer = 0

/** 缓存里的全部条目（统计/淘汰用）。 */
function fileUrlEntries() {
  return Object.values(state.fileUrls)
}

/** url -> 条目（retain/release 各建一次：缓存最多 24 条，成本可忽略）。 */
function fileUrlEntryByUrl() {
  const byUrl = new Map()
  for (const entry of fileUrlEntries()) byUrl.set(entry.url, entry)
  return byUrl
}

/** 从缓存里删掉并 revoke 一条（淘汰/空闲清扫/主动释放共用）。 */
function revokeFileUrlEntry(entry) {
  // 同 id 可能已经被新条目替换：只删"还是它"的情况；旧 URL 无论如何都要 revoke
  if (state.fileUrls[entry.id] === entry) delete state.fileUrls[entry.id]
  try {
    URL.revokeObjectURL(entry.url)
  } catch {
    // URL 已释放/不是合法 URL：忽略
  }
  state.debug.fileUrlEvicted = (Number(state.debug.fileUrlEvicted) || 0) + 1
}

/** 诊断快照：文件缓存条目数 / 字节数 / 在途请求数 / B3 引用计数。 */
function fileUrlCacheStats() {
  const entries = fileUrlEntries()
  let referenced = 0
  for (const entry of entries) if (refsOf(entry) > 0) referenced += 1
  return {
    cacheEntries: entries.length,
    cacheBytes: cacheBytes(entries),
    inflight: fileUrlInflight.size,
    // B3：行节点引用总数 / 被引用的条目数（retain/release 是否配对看这两个数）
    refs: totalRefs(entries),
    referenced,
  }
}

/** 当前文档里仍被 img/audio/video 引用的 objectURL：淘汰时必须跳过。 */
function pinnedFileUrls() {
  const pinned = new Set()
  if (typeof document === 'undefined') return []
  for (const node of document.querySelectorAll('img[src^="blob:"], audio[src^="blob:"], video[src^="blob:"]')) {
    const src = String(node.src ?? '')
    if (src) pinned.add(src)
  }
  return [...pinned]
}

// ── B3：行节点 retain / release ──────────────────────────
//
// 行节点里真正会锁 Blob 的只有 img/audio/video 的 blob: src（表情是独立 Blob、不进
// state.fileUrls）。retain/release 都先扫节点、再按 URL 反查条目，所以：
//   · 同一个 URL 在一行里出现两次只算一次（uniqueBlobUrls 去重）；
//   · 同一节点重复 mount 只对新增 URL 计数（WeakMap 里记着已登记的 URL）；
//   · 重复 unmount / 外部改过 src 也不会误减别人的计数（只减登记过的 URL）。

/** 行节点内的 img/audio/video src 列表（去重与 blob: 过滤交给 uniqueBlobUrls）。 */
function rowMediaSources(node) {
  const sources = []
  if (!node) return sources
  if (typeof node.querySelectorAll === 'function') {
    for (const child of node.querySelectorAll('img, audio, video')) {
      if (child && typeof child.src === 'string' && child.src) sources.push(child.src)
    }
  }
  // 节点自己理论上不是媒体节点（消息行是 div），兜底也扫一次
  if (typeof node.src === 'string' && node.src) sources.push(node.src)
  return sources
}

/**
 * B3：行节点进入 DOM 时登记引用（幂等，可重复调用）。
 *
 * B2 的图片/语音是懒加载的：挂载时节点里还没有 blob src，等媒体 load 之后
 * ChatView 会再调一次，所以这里按「节点 + 已登记 URL」增量计数。
 * @returns {number} 本次新增的引用数
 */
function retainRowFileUrls(node) {
  if (!node) return 0
  const known = rowFileUrlRefs.get(node)
  const registered = Array.isArray(known) ? known : []
  const seen = new Set(registered)
  const byUrl = fileUrlEntryByUrl()
  const now = Date.now()
  const added = []
  for (const url of uniqueBlobUrls(rowMediaSources(node))) {
    if (seen.has(url)) continue
    const entry = byUrl.get(url)
    if (!entry) continue
    entry.refs = refsOf(entry) + 1
    entry.usedAt = now
    seen.add(url)
    added.push(url)
  }
  // 一条都没命中也要登记：release 时据此知道"这个节点没 retain 过"，不去减别人的计数
  rowFileUrlRefs.set(node, registered.concat(added))
  return added.length
}

/**
 * B3：行节点离开 DOM 时按登记表回退引用；没登记过的节点直接忽略（防重复 release）。
 *
 * 释放后刷新 usedAt：归零的条目重新进入空闲保护期，之后由空闲清扫淘汰
 * （不立即 revoke——它可能正被下载/预览/图片查看器引用）。
 * @returns {number} 本次回退的条目数
 */
function releaseRowFileUrls(node) {
  if (!node) return 0
  const registered = rowFileUrlRefs.get(node)
  if (!registered) return 0
  rowFileUrlRefs.delete(node)
  if (!Array.isArray(registered) || registered.length === 0) return 0
  const byUrl = fileUrlEntryByUrl()
  const now = Date.now()
  let released = 0
  let idle = 0
  for (const url of registered) {
    const entry = byUrl.get(url)
    if (!entry) continue
    const next = refsOf(entry) - 1
    entry.refs = next > 0 ? next : 0
    entry.usedAt = now
    released += 1
    if (entry.refs === 0) idle += 1
  }
  if (idle > 0) scheduleFileUrlSweep()
  return released
}

/**
 * B3：安排一次延迟空闲清扫（同一时间只排一次）。
 *
 * 为什么不立即 revoke：刚归零的条目可能正被下载/预览（也受 idle 保护），
 * 等过了空闲保护期再释放；期间行被重新挂载 retain 回来就自动跳过。
 */
function scheduleFileUrlSweep() {
  if (fileUrlSweepTimer) return
  if (fileUrlEntries().length <= FILE_URL_LOW_WATER) return
  fileUrlSweepTimer = setTimeout(() => {
    fileUrlSweepTimer = 0
    releaseIdleFileUrls()
  }, FILE_URL_SWEEP_DELAY_MS)
}

/** B3：空闲清扫——refs 归零且过了保护期的条目释放到低水位以内（不受数量/字节上限约束）。 */
function releaseIdleFileUrls() {
  const plan = planIdleRelease(fileUrlEntries(), {
    pinned: pinnedFileUrls(),
    idleMs: FILE_URL_IDLE_MS,
    lowWater: FILE_URL_LOW_WATER,
    now: Date.now(),
  })
  for (const entry of plan.released) revokeFileUrlEntry(entry)
}

/** 按上限淘汰缓存并 revoke；pinned / 行引用中（refs>0）/ 空闲期内的条目不淘汰。 */
function evictFileUrls() {
  const plan = planEvictions(fileUrlEntries(), {
    maxCount: FILE_URL_MAX_COUNT,
    maxBytes: FILE_URL_MAX_BYTES,
    pinned: pinnedFileUrls(),
    idleMs: FILE_URL_IDLE_MS,
    now: Date.now(),
  })
  for (const entry of plan.evicted) revokeFileUrlEntry(entry)
}

/** 记一条 objectURL；同 id 的旧 URL 先 revoke，再按上限淘汰。 */
function rememberFileUrl(id, url, size) {
  const key = String(id ?? '')
  if (!key) return url
  const old = state.fileUrls[key]
  // B3：同 id 换新 URL 时把旧条目的引用计数转移过来。旧 DOM 节点还显示旧 URL 的
  // 极端情况由 pinned（DOM 扫描）兜底，不能因为换 URL 把计数丢了（否则会提前 revoke）。
  const refs = old ? refsOf(old) : 0
  state.fileUrls[key] = { id: key, url, size: Number(size) || 0, usedAt: Date.now(), refs }
  if (old && old.url && old.url !== url) {
    try {
      URL.revokeObjectURL(old.url)
    } catch {
      // 同上
    }
  }
  evictFileUrls()
  return url
}

/** 取未过期的 objectURL；命中时刷新 usedAt（LRU）。 */
function fileUrlOf(id) {
  const entry = state.fileUrls[id]
  if (!entry) return ''
  entry.usedAt = Date.now()
  return entry.url
}

/**
 * 主动释放一条缓存（保存/删除等场景），并 revoke。
 *
 * B3 的节点登记按 URL 匹配：条目删掉后，之后行节点 unmount 时按同一个 URL 已经反查
 * 不到条目，自然 no-op，不会去减一个已删除/已被新 URL 替换的条目。
 */
function releaseFileUrl(id, reason) {
  const entry = state.fileUrls[id]
  if (!entry) return
  revokeFileUrlEntry(entry)
  if (reason) state.debug.lastFileUrlRelease = `${reason}:${id}`
}

/** 清空全部缓存（清空文件库/退出登录时）。 */
function releaseAllFileUrls(reason) {
  for (const entry of fileUrlEntries()) revokeFileUrlEntry(entry)
  if (reason) state.debug.lastFileUrlRelease = String(reason)
}

/** 存一份文件。meta: { name, mime, size } */
async function saveClientFile(id, blob, meta) {
  const native = nativeFs()
  if (native) {
    const saved = native.saveFile(id, meta?.name ?? '', meta?.mime ?? blob.type, await blobToBase64(blob))
    releaseFileUrl(id, 'resave')
    if (saved < 0) throw new Error('本机保存失败')
    return
  }
  if (localFsOn()) {
    const res = await fetch(localUrl('/save', { id, name: meta?.name ?? '', mime: meta?.mime ?? blob.type }), {
      method: 'POST',
      body: blob,
    })
    releaseFileUrl(id, 'resave')
    if (!res.ok) throw new Error(`本机保存失败：${res.status}`)
    return
  }
  const db = await openFileDb()
  await new Promise((resolve, reject) => {
    const tx = db.transaction([FILE_STORE, FILE_META_STORE], 'readwrite')
    tx.objectStore(FILE_STORE).put({ id, blob })
    tx.objectStore(FILE_META_STORE).put({
      id,
      name: meta?.name ?? '',
      mime: meta?.mime ?? blob.type ?? 'application/octet-stream',
      size: blob.size,
      savedAt: Date.now(),
    })
    tx.oncomplete = resolve
    tx.onerror = () => reject(tx.error)
  })
  db.close()
  releaseFileUrl(id, 'resave')
}

async function getClientFile(id) {
  const native = nativeFs()
  if (native) {
    const parsed = JSON.parse(native.readFile(id) || '{"ok":false}')
    if (!parsed?.ok) return null
    const blob = base64ToBlob(parsed.data, parsed.mime)
    return { id, blob, name: parsed.name, mime: parsed.mime, size: blob.size }
  }
  if (localFsOn()) {
    const res = await fetch(localUrl('/get', { id }), { cache: 'no-store' })
    if (!res.ok) return null
    const blob = await res.blob()
    return { id, blob, mime: res.headers.get('content-type') || blob.type, size: blob.size }
  }
  const db = await openFileDb()
  const record = await new Promise((resolve, reject) => {
    const tx = db.transaction([FILE_STORE, FILE_META_STORE], 'readonly')
    const blobReq = tx.objectStore(FILE_STORE).get(id)
    const metaReq = tx.objectStore(FILE_META_STORE).get(id)
    tx.oncomplete = () => resolve(blobReq.result ? { ...(metaReq.result ?? {}), ...blobReq.result } : null)
    tx.onerror = () => reject(tx.error)
  })
  db.close()
  return record
}

async function listClientFiles() {
  const native = nativeFs()
  if (native) {
    try {
      return JSON.parse(native.listFiles() || '[]')
    } catch {
      return []
    }
  }
  if (localFsOn()) {
    const res = await fetch(localUrl('/list'), { cache: 'no-store' })
    const body = await res.json().catch(() => null)
    return Array.isArray(body?.items) ? body.items : []
  }
  const db = await openFileDb()
  const rows = await new Promise((resolve, reject) => {
    // 只读元数据表：不碰 blob，几万个文件也很快
    const tx = db.transaction(FILE_META_STORE, 'readonly')
    const request = tx.objectStore(FILE_META_STORE).getAll()
    request.onsuccess = () => resolve(request.result ?? [])
    request.onerror = () => reject(request.error)
  })
  db.close()
  return rows
}

async function clearClientFiles() {
  const native = nativeFs()
  if (native) {
    native.clearFiles()
    releaseAllFileUrls('clear')
    return
  }
  if (localFsOn()) {
    await fetch(localUrl('/clear'), { method: 'POST' })
    releaseAllFileUrls('clear')
    return
  }
  const db = await openFileDb()
  await new Promise((resolve, reject) => {
    const tx = db.transaction([FILE_STORE, FILE_META_STORE], 'readwrite')
    tx.objectStore(FILE_STORE).clear()
    tx.objectStore(FILE_META_STORE).clear()
    tx.oncomplete = resolve
    tx.onerror = () => reject(tx.error)
  })
  db.close()
  releaseAllFileUrls('clear')
}

/**
 * 拿到可显示/可下载的 URL。
 *
 * auto=true（图片/视频预览）：只有 ≤ autoSaveLimit 的才存本地，避免自动下载大文件占空间。
 * auto=false（用户点了文件卡片）：**下载后一律存本地**——点击就是明确要它，
 * 存下来之后即使中继把文件删了（缓冲过期、消息被挤掉），本地副本还在。
 *
 * 0.8.3（内存优化 A1）：命中走 LRU 缓存；同一 id 并发只解析一次（in-flight 去重）；
 * 一律经 rememberFileUrl 记账，超上限时淘汰旧 URL 并 revoke。
 */
async function resolveFileUrl(id, meta, { auto = true } = {}) {
  const key = String(id ?? '')
  if (!key) return null
  const cached = fileUrlOf(key)
  if (cached) return cached
  const running = fileUrlInflight.get(key)
  if (running) return running
  const native = nativeStreamFs()
  // B5：新壳已经把文件流式落盘时，直接用同源 /files/<id> 地址（WebViewAssetLoader），
  // 不再 readFile → Base64 → Blob → objectURL。
  if (native) {
    try {
      if (native.hasFile(key)) {
        const url = String(native.fileUrl(key) || '')
        if (url) {
          state.debug.nativeFileUrlHits = (Number(state.debug.nativeFileUrlHits) || 0) + 1
          return url
        }
      }
    } catch {
      // 旧壳/桥异常：继续走下面的回退路径
    }
  }
  const task = (async () => {
    // B5：新壳下优先流式下载进 FileStore，JS 侧不持有整份 Blob/Base64。
    // auto=true 只自动缓存 <= autoSaveLimit 的小文件（maxBytes 让壳中途中止）；
    // 大文件仍回退临时 objectURL；auto=false（用户点击下载）不限大小。
    if (native) {
      const limit = autoSaveLimit()
      const allowAutoSave = auto && limit > 0
      if (!auto || allowAutoSave) {
        try {
          const saved = native.saveFileFromUrl(
            key,
            meta?.name ?? '',
            meta?.mime ?? '',
            `${state.server}/files/${encodeURIComponent(key)}?token=${encodeURIComponent(state.token)}`,
            allowAutoSave ? limit : 0,
          )
          if (saved >= 0) {
            const url = String(native.fileUrl(key) || '')
            if (url) {
              state.debug.nativeStreamSaves = (Number(state.debug.nativeStreamSaves) || 0) + 1
              return url
            }
          } else {
            state.debug.nativeStreamFails = (Number(state.debug.nativeStreamFails) || 0) + 1
          }
        } catch {
          state.debug.nativeStreamFails = (Number(state.debug.nativeStreamFails) || 0) + 1
        }
      }
    }
    try {
      // 旧壳才走本地 base64 读回；新壳 hasFile 为 false 时再 readFile 只会白读一遍
      if (!native) {
        const saved = await getClientFile(key).catch(() => null)
        if (saved?.blob) {
          return rememberFileUrl(key, URL.createObjectURL(saved.blob), saved.blob.size ?? saved.size)
        }
      }
      const res = await fetch(`${state.server}/files/${encodeURIComponent(key)}?token=${encodeURIComponent(state.token)}`)
      if (!res.ok) return null
      const blob = await res.blob()
      // 小文件自动存；大文件只给临时 objectURL，等用户明确要下载时再落盘
      const limit = autoSaveLimit()
      const shouldSave = auto ? limit > 0 && blob.size <= limit : true
      if (shouldSave) {
        await saveClientFile(key, blob, { name: meta?.name, mime: meta?.mime })
      }
      return rememberFileUrl(key, URL.createObjectURL(blob), blob.size)
    } catch {
      return null
    }
  })()
  fileUrlInflight.set(key, task)
  try {
    return await task
  } finally {
    fileUrlInflight.delete(key)
  }
}

// ── 表情包（本地收藏，存 IndexedDB）─────────────────────
async function listStickers() {
  const db = await openFileDb()
  const rows = await new Promise((resolve, reject) => {
    const tx = db.transaction(STICKER_STORE, 'readonly')
    const request = tx.objectStore(STICKER_STORE).getAll()
    request.onsuccess = () => resolve(request.result ?? [])
    request.onerror = () => reject(request.error)
  })
  db.close()
  return rows.sort((a, b) => (a.addedAt ?? 0) - (b.addedAt ?? 0))
}

// ── 表情懒加载（0.8.3 / 内存优化 A2）────────────────────
//
// 以前启动时就把 IndexedDB 里的表情包整包读进 state.stickers，Blob 常驻整个会话。
// 现在默认"打开面板才读、关闭面板释放"；pod.debug.stickersLazy=0 回退旧行为。
const STICKERS_LAZY = read('pod.debug.stickersLazy') !== '0'
let stickersLoadedFlag = false
let stickersLoadingPromise = null

/** 读表情包（只读一次）；并发调用共享同一个 Promise。 */
async function ensureStickersLoaded() {
  if (stickersLoadedFlag) return state.stickers
  if (stickersLoadingPromise) return stickersLoadingPromise
  stickersLoadingPromise = listStickers()
    .then((rows) => {
      state.stickers = rows
      stickersLoadedFlag = true
      return rows
    })
    .finally(() => {
      stickersLoadingPromise = null
    })
  return stickersLoadingPromise
}

/** 关闭面板时释放表情 Blob（懒加载模式下；旧行为模式保留常驻）。 */
function releaseStickers() {
  if (!STICKERS_LAZY || !stickersLoadedFlag) return
  state.stickers = []
  stickersLoadedFlag = false
}

/**
 * 选一张原始图片，不裁剪、不转码。
 *
 * 表情必须走这条路：过一遍 canvas 会把 GIF 变成静态 JPEG，
 * 而且用户也不需要给表情调构图。
 */
let rawImagePicker = null
let rawImageHandler = null
function pickRawImage(onPicked) {
  if (!rawImagePicker) {
    rawImagePicker = makeNode('input', { type: 'file', accept: 'image/*', class: 'file-picker' })
    rawImagePicker.addEventListener('change', () => {
      const file = rawImagePicker.files?.[0]
      rawImagePicker.value = ''
      if (file) rawImageHandler?.(file)
    })
    document.body.append(rawImagePicker)
  }
  rawImageHandler = onPicked
  rawImagePicker.click()
}

async function addSticker(blob, name) {
  // 从 dataURL 转出来的 blob 有时没有 type，补一个默认值
  if (!blob.type) blob = new Blob([blob], { type: 'image/png' })
  const db = await openFileDb()
  const id = `st-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STICKER_STORE, 'readwrite')
    tx.objectStore(STICKER_STORE).put({ id, blob, name: name || '表情', mime: blob.type, addedAt: Date.now() })
    tx.oncomplete = resolve
    tx.onerror = () => reject(tx.error)
  })
  db.close()
  state.stickers = await listStickers()
  stickersLoadedFlag = true
  // 表情面板开着时只重建面板本身，不整页重建聊天页
  refreshChatSticker()
}

async function removeSticker(id) {
  const db = await openFileDb()
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STICKER_STORE, 'readwrite')
    tx.objectStore(STICKER_STORE).delete(id)
    tx.oncomplete = resolve
    tx.onerror = () => reject(tx.error)
  })
  db.close()
  state.stickers = await listStickers()
  stickersLoadedFlag = true
  // 表情面板开着时只重建面板本身，不整页重建聊天页
  refreshChatSticker()
}

/** 发一个表情：先上传成文件，再作为附件发出去（空文本）。 */
/** 让表情带上扩展名：桥接与服务端都靠它识别类型，没有扩展名会被当成未知文件。 */
function stickerFileName(sticker) {
  const base = String(sticker.name || 'sticker')
  if (/\.[a-z0-9]+$/i.test(base)) return base
  const mime = String(sticker.mime || '')
  const ext = mime.includes('gif')
    ? 'gif'
    : mime.includes('webp')
      ? 'webp'
      : mime.includes('jpeg') || mime.includes('jpg')
        ? 'jpg'
        : 'png'
  return `${base}.${ext}`
}

async function sendSticker(sticker) {
  if (!state.token) {
    setStatus('尚未配对')
    return
  }
  try {
    const res = await fetch(`${state.server}/upload`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${state.token}`,
        'x-file-name': encodeURIComponent(stickerFileName(sticker)),
        'content-type': sticker.mime || 'image/png',
      },
      body: sticker.blob,
    })
    const body = await res.json().catch(() => null)
    if (!res.ok || !body?.ok) throw new Error(body?.error ?? `HTTP ${res.status}`)
    await saveClientFile(body.id, sticker.blob, { name: body.name, mime: body.mime }).catch(() => {})
    await sendText('', [{ id: body.id }])
    state.stickerPanel = false
    state.status = ''
    // 表情已随消息发出，面板关闭：懒加载模式下释放常驻 Blob
    releaseStickers()
  } catch (error) {
    state.status = `表情发送失败：${error.message}`
  }
  // 聊天页只收表情面板 + 状态栏，不整页重建
  refreshChatSticker()
  applyStatusView()
}

// ── 持久化 ────────────────────────────────────────────
/**
 * 当前联系人（agent）的 chatId。
 *
 * 8 位数字，**本地生成**：桥接设置页要把同一个值填到对应会话那一行。
 * 缺失或不是 8 位（例如旧版存的是 private）时生成一个新的并落盘。
 */
function ensureAgentChatId() {
  const current = String(state.profile.agentChatId ?? '').trim()
  if (/^\d{8}$/.test(current)) return current
  let next = ''
  do {
    next = String(Math.floor(10000000 + Math.random() * 90000000))
  } while (next === current)

  // 旧版升级：v0.1.0 的本地消息没有 chatId（协议 v1 固定 'private'）。
  // 不认领的话，新版按 chatId 过滤会把它们全部藏起来——用户看到的就是"聊天记录没了"。
  // 这里只改旧缓存（legacyMessages）；联系人建好之后初始化会把它交给第一个联系人并落盘。
  legacyMessages = (legacyMessages ?? []).map((item) => {
    const tag = String(item?.chatId ?? '')
    if (tag === '' || tag === 'private') return { ...item, chatId: next }
    return item
  })

  state.profile = { ...state.profile, agentChatId: next }
  write('pod.profile', JSON.stringify(state.profile))
  return next
}

/** 消息是否属于当前联系人：只看 chatId 是否等于自己的。 */
/** 某个 chatId 是否已经在桥接设置里登记（welcome.chats 为 null 时表示旧桥接，视为已登记）。 */
function chatRegistered(chatId = activeContact()?.chatId ?? '') {
  if (!Array.isArray(state.serverChats)) return true
  return state.serverChats.includes(chatId)
}

// ── 联系人（多对话）──────────────────────────────────────────────────
const CONTACTS_KEY = 'pod.contacts'

function contactStorageKey(chatId) {
  return `pod.contact.${chatId}.messages`
}

/**
 * 每个联系人的去重索引：Map<dedupeKey, message>（P0-2）。
 *
 * 旧版用 `contact.messages.some(...)` 全表扫，每收一条都是 O(n)；重连一次补投
 * 几十条就是几十次全表扫。Map 是 O(1)，代价是**每次增删消息都要同步索引**，
 * 所以所有改动消息数组的地方都必须走下面几个 helper，不能直接 push/splice。
 *
 * 用 WeakMap 按 contact 对象挂：联系人被删/被新对象替换时索引自动回收，
 * 也不会被 persistContacts 的 JSON.stringify 带进 localStorage。
 */
const dedupeIndexes = new WeakMap()

/** 取（或懒建）某个联系人的去重索引。 */
function dedupeIndexFor(contact) {
  let index = dedupeIndexes.get(contact)
  if (!index) {
    index = new Map()
    for (const item of contact.messages ?? []) index.set(dedupeKey(item), item)
    dedupeIndexes.set(contact, index)
  }
  return index
}

/** 消息进数组后同步索引（append / insertSorted / prepend 都要调）。 */
function indexMessages(contact, list) {
  if (!contact || !Array.isArray(list) || list.length === 0) return
  const index = dedupeIndexFor(contact)
  for (const item of list) index.set(dedupeKey(item), item)
}

/** 消息移出数组后同步索引（裁剪/清空时调）。 */
function unindexMessages(contact, list) {
  if (!contact || !Array.isArray(list) || list.length === 0) return
  const index = dedupeIndexFor(contact)
  for (const item of list) {
    const key = dedupeKey(item)
    // 只删"确实指向这条对象"的键：seq 回绕时同键可能已被新消息占用
    if (index.get(key) === item) index.delete(key)
  }
}

/** 清空索引（下一个用到时按当前数组重建）。 */
function resetDedupeIndex(contact) {
  if (contact) dedupeIndexes.delete(contact)
}

/** 当前打开的对话；没有 activeChatId 时退回第一个。 */
function activeContact() {
  return state.contacts.find((item) => item.chatId === state.activeChatId) ?? state.contacts[0] ?? null
}

// ── 持久化（P2：防抖 + 单会话写入）─────────────────────────
//
// 旧行为是每次状态变化同步写两份大 JSON：全部联系人元数据（含每个会话最近 500 条）
// 再加一次当前会话消息。发一条消息要 stringify 2~3 遍，280 条的对话在手机上要 3~5ms，
// SSE 连续补投时能明显感觉到卡。现在：
//   · 内存状态先改，localStorage 写入合并到 400ms 后再做；
//   · 元数据（未读/草稿/seq/昵称头像）单独写一份小 JSON；
//   · 消息只写"变脏"的那个会话（单会话写入，不重复 stringify 其它会话）；
//   · pagehide / 切后台（visibilitychange hidden）时立刻 flush，避免被系统杀掉丢数据。
const PERSIST_DEBOUNCE_MS = 400
let persistTimer = null
let contactsDirty = false
const dirtyChats = new Set()

/** 标记某个会话的消息需要落盘（只写这一个会话）。 */
function markMessagesDirty(chatId) {
  const id = String(chatId ?? '')
  if (!id) return
  dirtyChats.add(id)
  schedulePersist()
}

/** 标记联系人元数据需要落盘。 */
function markContactsDirty() {
  contactsDirty = true
  schedulePersist()
}

/** 一个会话的消息 + 元数据都变了。 */
function persistContact(contact) {
  if (!contact) return
  markMessagesDirty(contact.chatId)
  markContactsDirty()
}

function schedulePersist() {
  if (persistTimer) return
  persistTimer = setTimeout(() => {
    persistTimer = null
    flushPersist()
  }, PERSIST_DEBOUNCE_MS)
}

/** 联系人元数据（不含消息体，小 JSON）。消息按 chatId 单独存。 */
function writeContactsMeta() {
  const meta = state.contacts.map(({ messages, ...rest }) => rest)
  write(CONTACTS_KEY, JSON.stringify(meta))
}

/**
 * 立刻把待写数据落盘（防抖计时器还没到也写）。
 *
 * 先取快照再写：写的过程中状态又有变化会重新标脏，不会漏；
 * 失败（配额/隐私模式）只记诊断，不连累调用方。
 */
function flushPersist() {
  if (persistTimer) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
  if (!contactsDirty && dirtyChats.size === 0) return
  const writeMeta = contactsDirty
  const chatIds = [...dirtyChats]
  contactsDirty = false
  dirtyChats.clear()
  try {
    if (writeMeta) writeContactsMeta()
    for (const chatId of chatIds) {
      const contact = state.contacts.find((item) => item.chatId === chatId)
      // 联系人已删：缓存由删除流程自己清，这里跳过
      if (!contact) continue
      // 只落盘最近 PERSIST_MESSAGES 条，与内存同口径（P0-1）；更早的在归档里。
      // 落盘前剥掉 pending/failed/url/blob 这类瞬时字段（P1-4）：
      // 否则 reload 后旧消息会永远显示"发送中…"，blob/objectURL 也写不回去。
      const recent = (contact.messages ?? []).slice(-PERSIST_MESSAGES).map(stripTransient)
      write(contactStorageKey(chatId), JSON.stringify(recent))
    }
  } catch (error) {
    state.debug.lastError = `persist: ${error?.message ?? error}`
  }
}

/** 把内存里的联系人写回 localStorage（防抖；消息按会话分键单独写）。 */
function persistContacts() {
  markContactsDirty()
}

/**
 * 读回已落盘消息时的归一化（P1-4）。
 *
 * 1) `normalizeLoaded` 把 pending/failed 统一成 failed：旧版把 pending:true 写进了缓存，
 *    不归一的话 reload 后这些消息永远显示"发送中…"。
 * 2) 再兜一层：`seq<=0 && role==='user'` 一定是没拿到服务器编号的乐观消息。
 *    发送中被杀时 pending 已经被 stripTransient 剥掉，光靠第 1 步会显示成"已发送成功"，
 *    这里统一标成 failed，让用户知道这条没发出去。
 */
function normalizeLoadedMessage(message) {
  const next = normalizeLoaded(message)
  if (!next || typeof next !== 'object') return next
  if (Number(next.seq) <= 0 && next.role === 'user') {
    return { ...next, pending: false, failed: true }
  }
  return next
}

/**
 * 首次启动 / 升级：把旧的单对话缓存迁移成一个联系人。
 * 之后从 pod.contacts 读回；消息本身按 chatId 分开存。
 */
function initContacts() {
  const saved = parse(read(CONTACTS_KEY), null)
  if (Array.isArray(saved) && saved.length > 0) {
    // 读回每个联系人的缓存：先归一瞬时状态（P1-4），再清理历史重复消息。
    // 0.6.x 的 messageKey 把 at 拼进去重键：中继给消息打服务器 at、本地乐观消息用设备 at，
    // 断网重连回放同一条时两边 at 不同 → 缓存里残留两份（升级后一次性显示出来）。
    // 新链路已改成 seq 优先的 dedupeKey，不会继续新增；这里只清一次历史残留。
    let removedTotal = 0
    const cleanedChatIds = []
    state.contacts = saved.map((item) => {
      const loaded = parse(read(contactStorageKey(item.chatId)), []).map(normalizeLoadedMessage)
      const { kept, removed } = stripDuplicateMessages(loaded)
      if (removed > 0) {
        removedTotal += removed
        cleanedChatIds.push(item.chatId)
      }
      return { ...item, messages: kept }
    })
    if (removedTotal > 0) {
      state.debug.dedupeRemoved = (Number(state.debug.dedupeRemoved) || 0) + removedTotal
      for (const chatId of cleanedChatIds) {
        const contact = state.contacts.find((item) => item.chatId === chatId)
        // 清理结果必须落盘（沿用现有防抖）：否则下次启动又读到旧缓存，重复会回来
        markMessagesDirty(chatId)
        // 去重索引还没为这些新 contact 对象建过，按实现要点重置，确保之后从 kept 重建
        resetDedupeIndex(contact)
      }
    }
    const first = state.contacts[0]
    state.activeChatId = first.chatId
    state.seq = Number(first.seq) || 0
    state.draft = first.draft ?? ''
    // 迁移完成：旧单对话缓存不再作为兜底来源（P1-6）
    legacyMessages = []
    return
  }
  // 迁移：旧版只有一个对话（消息在 legacyMessages 里）
  const chatId = ensureAgentChatId()
  // 旧单对话缓存也可能残留重复（老版本按 at 去重），迁移时同样清一次
  const migratedLegacy = stripDuplicateMessages(Array.isArray(legacyMessages) ? legacyMessages : [])
  if (migratedLegacy.removed > 0) {
    state.debug.dedupeRemoved = (Number(state.debug.dedupeRemoved) || 0) + migratedLegacy.removed
  }
  state.contacts = [
    {
      chatId,
      name: state.profile.agentName || 'agent',
      avatar: state.profile.agentAvatar || '',
      messages: migratedLegacy.kept,
      seq: state.seq,
      draft: state.draft ?? '',
      unread: 0,
      lastAt: 0,
    },
  ]
  state.activeChatId = chatId
  legacyMessages = []
  // 首次迁移要把整批消息落盘（之后单个会话按需写）
  persistContact(state.contacts[0])
  // 清过重复才需要重置索引（新 contact 对象本来也没有索引，显式重置一次防以后复用对象）
  if (migratedLegacy.removed > 0) resetDedupeIndex(state.contacts[0])
}

/** 打开会话页（联系人列表点群聊走这里；私聊行点进的是资料页）。 */
function openChat(contact) {
  const openedAt = nowMs()
  // 切会话前取消录音（麦克风不能跨会话继续录，实现要点 8.5）
  voiceSession.cancelAll()
  persistMessages()
  state.pendingMentions = []
  state.activeChatId = contact.chatId
  // state.messages 是只读访问器，跟着 activeChatId 走，不用再手工换别名（P1-6）
  state.seq = Number(contact.seq) || 0
  state.draft = contact.draft ?? ''
  contact.unread = 0
  persistContacts()
  navPush()
  state.view = 'chat'
  render()
  markChatPaint(openedAt)
}

/** 切到某个对话：先把当前对话存回去，再装载目标对话。 */
function openContact(chatId) {
  const openedAt = nowMs()
  const target = state.contacts.find((item) => item.chatId === chatId)
  if (!target) return
  // 切会话前取消录音（麦克风不能跨会话继续录，实现要点 8.5）
  voiceSession.cancelAll()
  persistMessages()
  state.activeChatId = target.chatId
  // state.messages 是只读访问器，跟着 activeChatId 走，不用再手工换别名（P1-6）
  state.seq = Number(target.seq) || 0
  state.draft = target.draft ?? ''
  target.unread = 0
  persistContacts()
  navPush()
  state.view = 'chat'
  render()
  markChatPaint(openedAt)
}

/** 打开归档库（复用文件库同一个 IndexedDB）。 */
function openArchiveDb() {
  return openFileDb()
}

/** 把一批消息写进归档（异步、失败不打扰用户）。 */
async function archiveMessages(chatId, list) {
  if (list.length === 0 || !('indexedDB' in window)) return
  let db = null
  try {
    db = await openArchiveDb()
    await new Promise((resolve, reject) => {
      const tx = db.transaction(MESSAGE_STORE, 'readwrite')
      const store = tx.objectStore(MESSAGE_STORE)
      // 归档键带 at（archive.mjs 新签名）：seq 重置时同一 seq 的不同消息不会互相覆盖（P1-7）
      for (const item of list) store.put({ ...item, key: archiveKey(chatId, item.seq, item.at) })
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  } catch (error) {
    state.debug.lastError = `archive: ${error?.message ?? error}`
  } finally {
    // 每次 openArchiveDb() 都是新连接：用完必须关，否则归档/裁剪多次后连接堆积
    try { db?.close() } catch {}
  }
}

/**
 * 读某对话比 beforeSeq 更早的一页（升序）。
 *
 * 收够一页就停：旧版会把整个对话区间扫完才结束，900 条时打开一次要遍历整库（P1-7）。
 */
async function readOlderMessages(chatId, beforeSeq, pageSize = 50) {
  if (!('indexedDB' in window)) return []
  const db = await openArchiveDb()
  try {
    const prefix = String(chatId)
    const range = IDBKeyRange.bound(`${prefix}|`, `${prefix}|~`, false, false)
    // 多收几倍再让 pickOlder 去重/截页：同一 (chatId,seq) 可能有 at 不同的归档记录，
    // 只按 pageSize 收会因去重后不足一页而误判"没有更早的了"。
    const want = Math.max(pageSize * 4, pageSize, 1)
    const rows = await new Promise((resolve, reject) => {
      const tx = db.transaction(MESSAGE_STORE, 'readonly')
      const store = tx.objectStore(MESSAGE_STORE)
      const found = []
      const request = store.openCursor(range, 'prev')
      request.onsuccess = () => {
        const cursor = request.result
        if (!cursor) return resolve(found)
        const value = cursor.value
        if (Number(value?.seq) < Number(beforeSeq)) {
          found.push(value)
          // 收满一页（含去重余量）就 break，不再继续扫
          if (found.length >= want) return resolve(found)
        }
        cursor.continue()
      }
      request.onerror = () => reject(request.error)
    })
    const page = pickOlder(rows, beforeSeq, pageSize)
    return page.map(({ key, ...message }) => message)
  } finally {
    // 用完即关：归档连接不常驻（P1-7）
    try { db.close() } catch {}
  }
}

/**
 * 加载更早的一页消息（实现要点 8.4，两级加载）。
 *
 * 1) 内存页：窗口起点之前还有被 DOM 上限卸载的消息 → `olderFromMemory` 取 20 条补回 DOM；
 * 2) 归档页：内存到底 → `readOlderMessages` 取 50 条，原地前插内存 + `prependMessages`；
 * 3) 归档 0 条/不足一页 → `setHasOlder(false)`，顶部哨兵不再反复读库。
 *
 * 只改内存、不写回 localStorage：写回会立刻又被上限裁掉，等于白读。
 * 滚动位置由 ChatView.prependMessages 同步做高度补偿，这里不再手工动 scrollTop。
 */
async function loadOlderMessages(contact) {
  if (!contact || state.loadingOlder) return
  if (state.view !== 'chat' || !chatView || chatView.chatId !== contact.chatId) return
  state.loadingOlder = true
  try {
    // 1) 内存：窗口起点之前还有没挂载的消息（DOM 上限从顶部卸载过）
    const windowKey = firstMountedMessageKey()
    if (windowKey) {
      const memoryPage = olderFromMemory(contact.messages, windowKey, 20)
      if (memoryPage.length > 0) {
        chatView.prependMessages(memoryPage)
        syncChatWindowState()
        return
      }
    }
    // 2) 归档：用"窗口第一条里最早的 seq>0"当游标（seq=0 乐观消息不能当游标，P1-7）
    const windowIndex = windowKey
      ? contact.messages.findIndex((item) => nodeKey(item) === windowKey)
      : 0
    let beforeSeq = 0
    for (let index = windowIndex >= 0 ? windowIndex : 0; index < contact.messages.length; index += 1) {
      const seq = Number(contact.messages[index]?.seq) || 0
      if (seq > 0) {
        beforeSeq = seq
        break
      }
    }
    if (beforeSeq <= 0) {
      chatView.setHasOlder(false)
      return
    }
    const older = await readOlderMessages(contact.chatId, beforeSeq, 50)
    if (older.length === 0) {
      chatView.setHasOlder(false)
      return
    }
    // 归档里可能混着已在前端内存里的记录（旧键/重读），按去重索引过滤，避免内存重复
    const index = dedupeIndexFor(contact)
    const fresh = older.filter((message) => !index.has(dedupeKey(message)))
    if (fresh.length === 0) {
      chatView.setHasOlder(false)
      return
    }
    // 原地前插（P1-6）：trimMessages 受 chatWindowStartKey 保护，不会把刚加载的历史裁掉
    contact.messages.splice(0, 0, ...fresh)
    indexMessages(contact, fresh)
    chatView.prependMessages(fresh)
    syncChatWindowState()
    // 归档返回不足一页 = 到底了（实现要点 8.4 第 3 条）
    if (pageExhausted(older, 50)) chatView.setHasOlder(false)
  } catch (error) {
    state.debug.lastError = `loadOlder: ${error?.message ?? error}`
    // 交给 ChatView 处理加载失败（它会解除自己的 loading 标志，避免顶部哨兵永久卡死）
    throw error
  } finally {
    state.loadingOlder = false
  }
}

/**
 * 聊天窗口当前挂载的第一条消息 key（trimProtected 的保护点 + 两级加载游标）。
 *
 * 由 syncChatWindowState() 在 mount / append / insertSorted / prepend 之后维护；
 * 空字符串表示“不保护”（没在聊天页 / 全部消息都已挂载）。
 */
let chatWindowStartKey = ''

/**
 * 内存裁剪：超出 MAX_LOCAL_MESSAGES 的最旧消息先归档，再从内存原地删掉。
 *
 * 用 splice 而不是换数组：state.messages 现在是只读访问器，换引用会让
 * 聊天页/其它拿着旧数组的地方看到"没裁剪"的列表（P1-6）。
 * 必须先归档再删，保证被裁掉的消息 reload 后能从上滑加载里翻回来（P0-1）。
 *
 * 裁剪量受 trimProtected 约束（P1-7）：聊天窗口起点及之后的消息不能裁，
 * 否则用户上滑刚加载出来的历史会在下一轮裁剪时凭空消失。
 */
function trimMessages(contact) {
  if (!contact) return 0
  const list = contact.messages
  if (!Array.isArray(list) || list.length <= MAX_LOCAL_MESSAGES) return 0
  const { removable } = trimProtected(list, MAX_LOCAL_MESSAGES, chatWindowStartKey)
  if (removable <= 0) return 0
  const overflow = list.slice(0, removable)
  void archiveMessages(contact.chatId, overflow)
  list.splice(0, removable)
  unindexMessages(contact, overflow)
  return removable
}

/**
 * 当前会话的消息/水位/草稿落盘（防抖）。
 *
 * 同时做内存裁剪；落盘本身延迟 400ms 合并（P2），不再每条消息同步写大 JSON。
 * 不再写旧版单对话键 `pod.chat.private.messages`：消息按联系人分键存（P0-1）。
 */
function persistMessages() {
  const contact = activeContact()
  if (!contact) return
  trimMessages(contact)
  contact.seq = Number(state.seq) || 0
  contact.draft = state.draft ?? ''
  if (contact.messages.length > 0) {
    contact.lastAt = Number(contact.messages[contact.messages.length - 1]?.at) || contact.lastAt || 0
  }
  persistContact(contact)
}

/** 生成一个没被任何联系人用过的 8 位数字 chatId。 */
/** 新建联系人：号由中继发，桥接那边绑定会话后才能收发。 */
function addContact(name) {
  void createRelayContact(name)
  return null
}

/** 删除联系人：中继软删（号不回收），本地同步移除。 */
function removeContact(chatId) {
  void deleteRelayContact(chatId)
}

/** 所有联系人合计多少条消息。 */
function allMessagesCount() {
  return state.contacts.reduce((sum, item) => sum + (item.messages?.length ?? 0), 0)
}

/** 清空所有联系人的消息（不动联系人本身）。 */
function clearAllMessages() {
  for (const contact of state.contacts) {
    // 原地清空，不换数组引用（state.messages 访问器/聊天页都指着同一个数组，P1-6）
    contact.messages.length = 0
    contact.seq = 0
    contact.unread = 0
    resetDedupeIndex(contact)
    markMessagesDirty(contact.chatId)
  }
  state.seq = 0
  markContactsDirty()
  // 破坏性操作：立刻落盘，别等防抖（用户清空后可能马上刷新/被杀）
  flushPersist()
  // 录音/待发语音不能指向已清空的会话；聊天页实例也一并销毁（实现要点 8.5）
  voiceSession.cancelAll()
  clearAllPendingVoices()
  destroyChatView()
}

function persistNotes() {
  write(LS.notes, JSON.stringify(state.notes))
}

// ── 网络 ──────────────────────────────────────────────
function setConn(next) {
  state.conn = next
  const text = next === 'online' ? '已连接' : next === 'connecting' ? '连接中…' : '未连接'
  el.conn.textContent = text
  el.conn.className = `conn ${next === 'online' ? 'online' : next === 'offline' ? 'offline' : ''}`
}


// ── 中继（V3）──────────────────────────────────────────

/** 中继登录/注册：成功后保存地址 + token + 模式，并重连。 */
/** 中继登录/注册：登录用账号，注册用昵称（账号由服务器发）。 */
async function relayLogin({ url, accountId, nickname, password, serverPassword, register }) {
  const base = String(url).trim().replace(/\/+$/, '')
  if (!base) throw new Error('请先填中继地址')
  const path = register ? '/register' : '/login'
  const payload = register
    ? { nickname, password, serverPassword: String(serverPassword ?? ''), deviceName: 'Pod App' }
    : { accountId, password, deviceName: 'Pod App' }
  let res
  try {
    res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
  } catch {
    throw new Error(`连不上中继 ${base}（检查地址与网络）`)
  }
  const body = await res.json().catch(() => null)
  if (!body?.ok) throw new Error(body?.message ?? body?.code ?? `HTTP ${res.status}`)

  state.server = base
  state.token = body.token
  state.relayAccount = body.accountId
  // 换账号/换中继：网盘缓存与协议标记都作废，重新探测；探测完成前「网盘」tab 照旧可见
  state.serverProtocol = 0
  driveResetCache()
  write(LS.server, state.server)
  write(LS.token, state.token)
  write('pod.relayAccount', state.relayAccount)
  // 把服务器上的昵称落到本机资料：否则注册完资料页还显示“我”，账号页只有 u1
  const nick = String(body.nickname ?? '').trim()
  if (nick) {
    state.relayDraft.nickname = nick
    write('pod.relayNickname', nick)
    if (register || !state.profile.myName || state.profile.myName === '我') {
      saveProfile({ myName: nick })
    }
  }
  await connect()
  await refreshRelayContacts()
  // /info 探测（服务器名 + 协议版本）：网盘 tab 的显示由协议版本决定
  ensureServerName()
  return body
}

/** 退出登录：清本机凭据。数据都在中继上，重新登录就能回来。 */
function relayLogout() {
  // 录音/待发语音/聊天页实例都不能跨登录态存活（实现要点 8.5）
  voiceSession.cancelAll()
  clearAllPendingVoices()
  destroyChatView()
  state.token = ''
  state.relayAccount = ''
  state.serverProtocol = 0
  driveResetCache()
  write(LS.token, '')
  write('pod.relayAccount', '')
  if (state.stream) {
    try {
      state.stream.abort()
    } catch {
      // 忽略
    }
    state.stream = null
  }
  setConn('offline')
  setStatus('已退出登录')
}

/** 注销账号流程：密码确认 → 调云端删除 → 清本机 → 回登录页。 */
async function deleteAccountFlow() {
  let pwd = ''
  try {
    pwd = prompt('注销会删除中继上的账号、联系人和消息，不可恢复。\n输入密码确认：') ?? ''
  } catch {
    pwd = ''
  }
  if (!pwd) return
  try {
    await deleteRelayAccount(pwd)
    setStatus('账号已注销，本机数据也已清空')
  } catch (error) {
    setStatus(error.message)
  }
}

/** 注销云端账号：删除中继上的账号、联系人、漫游，并清空本机数据。 */
async function deleteRelayAccount(password) {
  const res = await fetch(`${state.server}/account/delete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${state.token}` },
    body: JSON.stringify({ password }),
  })
  const body = await res.json().catch(() => null)
  if (!body?.ok) throw new Error(body?.message ?? `HTTP ${res.status}`)
  // 云端已删，本机也清干净，避免下次登录看到残留
  for (const contact of state.contacts) {
    write(contactStorageKey(contact.chatId), '[]')
  }
  // 录音/待发语音/聊天页实例先释放（实现要点 8.5）
  voiceSession.cancelAll()
  clearAllPendingVoices()
  destroyChatView()
  state.contacts = []
  state.activeChatId = ''
  // state.messages 是只读访问器：contacts 清空后自然为空，不用再赋值（P1-6）
  markContactsDirty()
  flushPersist()
  relayLogout()
}

/**
 * 从 /sync 拉联系人。
 * 中继是唯一权威：列表只保留中继上有的（旧直连时代的孤儿联系人自然消失），
 * 本地消息按 chatId 复用，不会因为同步丢历史。
 */
async function refreshRelayContacts() {
  if (!state.token) return
  try {
    const res = await fetch(`${state.server}/sync?since_rev=0`, {
      headers: { authorization: `Bearer ${state.token}` },
    })
    const body = await res.json().catch(() => null)
    if (!body?.ok || !body.doc) return
    // 账号资料（昵称/头像）以服务器为准
    applyAccountProfile(body.account ?? body.doc.account)

    const rows = Array.isArray(body.doc.contacts) ? body.doc.contacts : []
    const cursors = body.doc.cursors ?? {}
    const existing = new Map(state.contacts.map((item) => [item.chatId, item]))

    const next = []
    for (const row of rows) {
      const chatId = String(row.chatId ?? '')
      if (!chatId) continue
      const old = existing.get(chatId)
      if (old) {
        // 中继不再存会话：只知道这个号「接上了没有」
        old.bound = Boolean(row.attached)
        if (row.label) old.name = String(row.label)
        // 联系人头像以服务器为准；服务器没有而本机有 → 把本机那张推上去
        const serverAvatar = typeof row.avatar === 'string' ? row.avatar : ''
        if (serverAvatar) {
          if (serverAvatar !== old.avatar) old.avatar = serverAvatar
        } else if (old.avatar) {
          void pushContactAvatar(chatId, old.avatar)
        }
        next.push(old)
        continue
      }
      next.push({
        chatId,
        name: String(row.label ?? '').trim() || chatId,
        avatar: typeof row.avatar === 'string' ? row.avatar : '',
        messages: [],
        seq: Number(cursors[chatId]) || 0,
        draft: '',
        unread: 0,
        lastAt: 0,
        bound: Boolean(row.attached),
      })
    }

    // 群聊也当"联系人"存：chatId 是 groupId，kind 区分，这样聊天页/缓存/归档全部复用
    const groupRows = Array.isArray(body.doc.groups) ? body.doc.groups : []
    for (const row of groupRows) {
      const groupId = String(row.groupId ?? '')
      if (!groupId) continue
      const old = existing.get(groupId)
      const members = Array.isArray(row.members) ? row.members : []
      if (old) {
        old.kind = 'group'
        old.members = members
        if (row.name) old.name = String(row.name)
        // 群头像以服务器为准；服务器没有而本机有 → 推上去
        const groupAvatar = typeof row.avatar === 'string' ? row.avatar : ''
        if (groupAvatar) {
          if (groupAvatar !== old.avatar) old.avatar = groupAvatar
        } else if (old.avatar) {
          void pushGroupProfile(groupId, { avatar: old.avatar })
        }
        next.push(old)
        continue
      }
      next.push({
        chatId: groupId,
        kind: 'group',
        name: String(row.name ?? '').trim() || groupId,
        avatar: typeof row.avatar === 'string' ? row.avatar : '',
        messages: [],
        seq: Number(cursors[groupId]) || 0,
        draft: '',
        unread: Number(row.unread) || 0,
        lastAt: 0,
        members,
      })
    }

    // 保持用户拖动过的顺序：已有联系人按旧顺序排，新号追加到末尾
    const previousOrder = new Map(state.contacts.map((item, index) => [item.chatId, index]))
    next.sort(
      (a, b) =>
        (previousOrder.get(a.chatId) ?? Number.MAX_SAFE_INTEGER) -
        (previousOrder.get(b.chatId) ?? Number.MAX_SAFE_INTEGER),
    )

    const sameIds = next.length === state.contacts.length &&
      next.every((item, index) => state.contacts[index]?.chatId === item.chatId)
    state.contacts = next
    // 当前打开的联系人如果没了（被删/旧数据被清），退回列表页
    if (!sameIds && !state.contacts.some((item) => item.chatId === state.activeChatId)) {
      const first = state.contacts[0]
      state.activeChatId = first?.chatId ?? ''
      // state.messages 是只读访问器，跟着 activeChatId 走（P1-6）
      state.seq = Number(first?.seq) || 0
      if (state.view === 'chat') state.view = 'list'
    }
    persistContacts()
    // 联系人名字/头像/群成员可能变了：聊天页持久行要重建（实现要点 8.2 末行）
    refreshChatRows()
  } catch {
    // 拉失败不影响主流程，下次 state 帧再拉
  }
}

/** 中继模式：新建联系人（号由中继发，桥接那边绑定会话后才能收发）。 */
async function createRelayContact(name) {
  if (!state.relayAccount) {
    setStatus('先登录中继')
    return
  }
  try {
    const res = await fetch(`${state.server}/accounts/${encodeURIComponent(state.relayAccount)}/contacts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${state.token}` },
      body: JSON.stringify({ label: String(name ?? '').trim() }),
    })
    const body = await res.json().catch(() => null)
    if (!body?.ok) throw new Error(body?.message ?? `HTTP ${res.status}`)
    setStatus(`已新建联系人，号码 ${body.chatId}；去桥接面板绑定会话后就能收发`)
    await refreshRelayContacts()
    const created = state.contacts.find((item) => item.chatId === String(body.chatId))
    if (created) {
      state.activeChatId = created.chatId
      // state.messages 是只读访问器，跟着 activeChatId 走（P1-6）
      state.seq = Number(created.seq) || 0
      state.draft = ''
    }
    render()
  } catch (error) {
    setStatus(error.message)
    render()
  }
}

/** 中继模式：删除联系人（中继软删，号不回收）。 */
async function deleteRelayContact(chatId) {
  if (!state.relayAccount) {
    setStatus('先登录中继')
    return
  }
  try {
    const res = await fetch(
      `${state.server}/accounts/${encodeURIComponent(state.relayAccount)}/contacts/${encodeURIComponent(chatId)}`,
      { method: 'DELETE', headers: { authorization: `Bearer ${state.token}` } },
    )
    const body = await res.json().catch(() => null)
    if (!body?.ok) throw new Error(body?.message ?? `HTTP ${res.status}`)
    const index = state.contacts.findIndex((item) => item.chatId === chatId)
    if (index >= 0) {
      const [removed] = state.contacts.splice(index, 1)
      write(contactStorageKey(removed.chatId), '[]')
      // 这个会话的待发语音 / 聊天页实例一起清掉（实现要点 8.5）
      setPendingVoiceForChat(removed.chatId, null)
      if (chatView && chatView.chatId === removed.chatId) destroyChatView()
      const next = state.contacts[0]
      state.activeChatId = next?.chatId ?? ''
      // state.messages 是只读访问器，跟着 activeChatId 走（P1-6）
      state.seq = Number(next?.seq) || 0
      state.draft = next?.draft ?? ''
      persistContacts()
      persistMessages()
      navReset()
      state.view = 'list'
    }
    setStatus('联系人已删除')
  } catch (error) {
    setStatus(error.message)
    render()
  }
}

async function sendText(text, attachments = []) {
  if (!state.token) throw new Error('尚未登录')
  const contact = activeContact()
  if (!contact) throw new Error('没有联系人')
  const clientMsgId = `m-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const payload = { kind: 'msg', clientMsgId, chatId: contact.chatId, text }
  // 群聊：结构化 @，不解析正文。只有群成员 id 才发得出去
  if (contact.kind === 'group' && state.pendingMentions.length > 0) {
    payload.mentions = state.pendingMentions.slice()
  }
  // 附件元信息一起发：中继会补全，但带上更保险（老中继不补的话，其他设备从历史里只看得到 id）
  if (attachments.length > 0) {
    payload.attachments = attachments.map((item) => ({
      id: item.id,
      name: item.name ?? '',
      size: item.size ?? 0,
      mime: item.mime ?? 'application/octet-stream',
      // 语音消息的时长：录音端记的，中继不解析音频、原样保留
      ...(Number.isFinite(Number(item.duration)) && item.duration > 0
        ? { duration: Number(item.duration) }
        : {}),
    }))
  }

  // 本地先渲染（乐观更新）：发出去立刻能看到，失败了再标红。
  // 服务端不会把自己的消息回推回来——回推只用于同账号的其他设备。
  const local = {
    chatId: contact.chatId,
    seq: 0,
    role: 'user',
    text,
    at: Date.now(),
    attachments: attachments.map((item) => ({ ...item })),
    // 本地先显示 @ 谁，否则要等服务器回显才有
    ...(payload.mentions ? { mentions: payload.mentions.slice() } : {}),
    clientMsgId,
    pending: true,
  }
  contact.messages.push(local)
  indexMessages(contact, [local])
  persistMessages()
  // 聊天页只 append 一行；其它页面照旧整页 render（实现要点 8.2）
  if (state.view === 'chat' && chatView && chatView.chatId === contact.chatId) {
    chatView.appendMessage(local)
    syncChatWindowState()
  } else {
    render()
  }

  try {
    const res = await fetch(`${state.server}/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${state.token}` },
      body: JSON.stringify(payload),
    })
    const body = await res.json().catch(() => null)
    if (!res.ok || !body?.ok) throw new Error(body?.message ?? body?.error ?? `HTTP ${res.status}`)
    // P0-2：结算乐观消息——补上服务器 seq；中继回包带 at 时覆盖本地 at。
    // 不覆盖的话本地 at 和服务器 at 不同，重连回放拿 seq 对不上，自己的消息会重复。
    const previousKey = dedupeKey(local)
    const settled = settleOptimistic(contact.messages, {
      clientMsgId,
      seq: Number(body.seq) || 0,
      at: Number(body.at) || 0,
    })
    if (settled) {
      // dedupeKey 从 c:<clientMsgId> 变成 s:<chatId>|<seq>，索引必须跟着换键
      const index = dedupeIndexFor(contact)
      index.delete(previousKey)
      index.set(dedupeKey(settled), settled)
      // 服务器 at 可能和本地 at 不同，顺序会漂：原地重排，保持内存顺序与显示一致
      contact.messages.sort(compareMessages)
    }
    persistMessages()
    // 成功只更新这一行（发送中 → 已发送），不整页重建（实现要点 8.2）
    if (state.view === 'chat' && chatView && chatView.chatId === contact.chatId) {
      chatView.updateMessage(local)
      syncChatWindowState()
    } else {
      render()
    }
    showTyping()
  } catch (error) {
    // P0-2/P3：失败只把这一条标红，不重建列表
    failOptimistic(contact.messages, clientMsgId)
    persistMessages()
    if (state.view === 'chat' && chatView && chatView.chatId === contact.chatId) {
      chatView.updateMessage(local)
    } else {
      render()
    }
    // fetch 失败的原文是 "Failed to fetch"，换成能懂的话
    throw new Error(error instanceof TypeError ? '网络不可用，消息未发送' : String(error?.message ?? error))
  }
}

let typingTimer = null

function showTyping() {
  state.typing = true
  if (typingTimer) clearTimeout(typingTimer)
  typingTimer = setTimeout(() => {
    typingTimer = null
    clearTyping()
  }, TYPING_TIMEOUT_MS)
  // 聊天页只切 typing 行，不整页重建（实现要点 8.2）
  if (state.view === 'chat' && chatView) {
    chatView.setTyping(true)
    return
  }
  render()
}

function clearTyping() {
  if (typingTimer) {
    clearTimeout(typingTimer)
    typingTimer = null
  }
  state.typing = false
  // 旧实现 clearTyping 不 render；聊天页只更新 typing 行
  if (state.view === 'chat' && chatView) {
    chatView.setTyping(false)
    return
  }
}

function applyMessage(message) {
  if (!message || typeof message.seq !== 'number') return
  state.debug.msgs += 1
  // 按 chatId 找到对应联系人；找不到 = 不属于任何已建联系人，忽略
  const chatId = String(message.chatId ?? '')
  const contact = state.contacts.find((item) => item.chatId === chatId)
  if (!contact) {
    state.debug.filtered += 1
    return
  }
  // 去重 + 重连回放（P0-2）：dedupeKey 已在索引里命中就更新那一条，不再重复入账。
  // 典型场景：自己发的消息本地已按 clientMsgId 入账，重连回放回来的服务端副本
  // 没有 clientMsgId 但有 seq；此时两者的 dedupeKey 都是 s:<chatId>|<seq>，
  // 命中后把服务器 at/附件/mentions 覆盖到本地那条上（旧版这里会重复成两条）。
  const index = dedupeIndexFor(contact)
  const key = dedupeKey(message)
  const existing = index.get(key)
  if (existing) {
    const target = findReplayTarget(contact.messages, message) ?? existing
    // 只更新「本地乐观消息的服务器副本」：它带 clientMsgId、刚拿到 seq。
    // 其它同键消息是重复投递，直接丢弃——seq 回绕时不能用新正文覆盖旧历史。
    if (!String(target.clientMsgId ?? '')) return
    let changed = false
    if (Number(message.at) > 0 && Number(target.at) !== Number(message.at)) {
      target.at = Number(message.at)
      changed = true
    }
    if (typeof message.text === 'string' && target.text !== message.text) {
      target.text = message.text
      changed = true
    }
    if (Array.isArray(message.attachments)) {
      target.attachments = message.attachments
      changed = true
    }
    if (Array.isArray(message.mentions)) {
      target.mentions = message.mentions
      changed = true
    }
    if (message.sender && typeof message.sender === 'object') target.sender = message.sender
    if (target.pending || target.failed) {
      // 能回放说明服务器已经收下了：清掉"发送中/发送失败"标记
      target.pending = false
      delete target.failed
      changed = true
    }
    // 回放不是新消息：不累加未读、不弹通知（P1-5）
    if (!changed) return
    // at 变了顺序可能变：原地重排，然后只落盘这个会话
    contact.messages.sort(compareMessages)
    persistContact(contact)
    // 聊天页只更新这一行（updateMessage 内容变了会整行换，但不动其它行，实现要点 8.2）
    if (contact.chatId === state.activeChatId && state.view === 'chat' && chatView) {
      chatView.updateMessage(target)
    }
    return
  }

  // 不是当前打开的那个对话：只累加未读，消息进它的缓存
  if (contact.chatId !== state.activeChatId || state.view !== 'chat') {
    if (!insertSorted(contact.messages, message, { hasDuplicate: (itemKey) => index.has(itemKey) })) return
    index.set(key, message)
    // 裁剪用统一入口：先归档再从内存原地删（P0-1/P1-6）
    trimMessages(contact)
    // 未读/通知按 shouldCountUnread 判定（P1-5）：群聊里别人用客户端发的消息是
    // role:'user' + sender.account，写死 role==='agent' 会漏角标/漏通知。
    if (shouldCountUnread(message, state.relayAccount)) {
      contact.unread = (Number(contact.unread) || 0) + 1
      contact.lastAt = Number(message.at) || contact.lastAt || 0
      notify(message.text, contact.name, contact.chatId)
    }
    // 消息 + 元数据都变了：只标记这个会话（P2 单会话写入）
    persistContact(contact)
    // 聊天页收的是别的会话：聊天页 DOM 不用动（只是角标/预览变化），
    // 其它页面才需要重建（SSE 批处理下会合并成一次 render）
    if (state.view !== 'chat') requestPageRender()
    return
  }

  if (!insertSorted(contact.messages, message, { hasDuplicate: (itemKey) => index.has(itemKey) })) return
  index.set(key, message)
  state.debug.applied += 1
  if (message.seq > state.seq) state.seq = message.seq

  // 未读/通知按 shouldCountUnread 判定（P1-5）
  if (shouldCountUnread(message, state.relayAccount)) {
    clearTyping()
    notify(message.text, contact.name, contact.chatId)
  }
  // 本地缓存写失败（配额/隐私模式）不能连累渲染：先画出来，再报告错误
  try {
    persistMessages()
  } catch (error) {
    state.debug.lastError = `persist: ${error?.message ?? error}`
  }
  try {
    // 聊天页只增量插一行（实现要点 8.2）；其它页面才整页 render
    if (state.view === 'chat' && chatView) {
      chatView.insertSorted(message)
      syncChatWindowState()
    } else {
      render()
    }
  } catch (error) {
    state.debug.lastError = `render: ${error?.message ?? error}`
  }
}

function notify(text, who = '', chatId = '') {
  if (!state.pushEnabled) return
  // 文案带联系人名：「[肥鱼] 晚上好」。名字取本地联系人，不用桥接的 label。
  const name = String(who || '').trim()
  const body = name ? `[${name}] ${text}` : String(text)
  if (nativeFs()?.notify) {
    if (!document.hidden) return
    notifyNative('Pod', body.slice(0, 120), chatId)
    return
  }
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
  if (!document.hidden) return
  try {
    new Notification(name || 'Pod', { body: body.slice(0, 120) })  // 网页通知不支持精确跳转
  } catch {
    // 通知失败不影响主流程
  }
}

// ── SSE UI 批处理（P5）────────────────────────────────
// 一次网络 chunk 里可能连着十几条 msg 帧；逐帧整页 render 在低端机会明显抖动。
// 这里把“同一次 read 内的完整帧”合并成一次页面级 render。
// 聊天页本身走 ChatView 增量，不受影响；被合并的主要是非聊天页的列表预览/角标刷新。
let sseBatchDepth = 0
let sseBatchDirty = false

/** 请求刷新页面级 UI：SSE 批处理期间合并成一次 render。 */
function requestPageRender() {
  if (sseBatchDepth > 0) {
    sseBatchDirty = true
    return
  }
  render()
}

function beginSseBatch() {
  sseBatchDepth += 1
}

function endSseBatch() {
  sseBatchDepth = Math.max(0, sseBatchDepth - 1)
  if (sseBatchDepth > 0 || !sseBatchDirty) return
  sseBatchDirty = false
  try {
    render()
  } catch (error) {
    state.debug.lastError = `render: ${error?.message ?? error}`
  }
}

/** SSE：建连 → 逐帧处理 → 断线退避重连。 */
let reconnectDelay = 1000

async function connect() {
  if (!state.token) {
    setConn('offline')
    return
  }
  if (state.stream) {
    try {
      state.stream.abort()
    } catch {
      // 忽略
    }
    state.stream = null
  }
  setConn('connecting')
  const controller = new AbortController()
  state.stream = controller
  try {
    // 总是从 0 补拉**自己这个对话**最近 50 条：桥接重启会让编号变化，
    // 只要两端 seq 有偏差，用 since=水位 就一条都拉不到（真机撞过）。
    // 重复拉一点无妨，applyMessage 会去重。
    //
    // V2：since 必须是 {chatId: 0} 的映射——数字 0 会被桥接当成"旧客户端"，
    // 只回主对话（private）的缓冲，自己对话的历史就永远补不回来。
    // 补拉**所有联系人**最近 50 条：只补当前对话的话，
    // 断线几秒里别的联系人收到的消息就再也补不回来了（表现为"晚点才突然出现"）。
    // 中继要 "chatId:seq,chatId:seq"；格式不对就一条都补不回来
    const since = encodeURIComponent(state.contacts.map((contact) => `${contact.chatId}:0`).join(','))
    const res = await fetch(`${state.server}/events?since=${since}`, {
      headers: { authorization: `Bearer ${state.token}` },
      signal: controller.signal,
    })
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
    setConn('online')
    reconnectDelay = 1000
    render()

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let index = buffer.indexOf('\n\n')
      beginSseBatch()
      try {
        while (index >= 0) {
          const block = buffer.slice(0, index)
          buffer = buffer.slice(index + 2)
          handleSseBlock(block)
          index = buffer.indexOf('\n\n')
        }
      } finally {
        endSseBatch()
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      setConn('offline')
    }
  } finally {
    if (state.stream === controller) {
      state.stream = null
      if (!controller.signal.aborted) {
        setConn('offline')
        setTimeout(connect, reconnectDelay)
        reconnectDelay = Math.min(reconnectDelay * 2, 30_000)
      }
    }
  }
}

function handleSseBlock(block) {
  for (const line of block.split('\n')) {
    if (!line.startsWith('data: ')) continue
    let frame
    try {
      frame = JSON.parse(line.slice(6))
    } catch {
      continue
    }
    state.debug.frames += 1
    state.debug.lastFrameAt = Date.now()
    // v1 帧用 type，v2 中继帧用 kind——两种都认
    const kind = frame.kind ?? frame.type
    if (kind === 'welcome') {
      applyAccountProfile(frame.account)
      setConn('online')
      requestPageRender()
      void refreshRelayContacts()
    } else if (kind === 'msg') {
      applyMessage(frame.message)
    } else if (kind === 'state') {
      // 中继侧状态变了（绑定/联系人），拉一次
      void refreshRelayContacts()
    } else if (kind === 'closed') {
      clearTyping()
      setConn('offline')
      state.status = `连接已断开（${frame.reason ?? '未知原因'}），点「重新连接」`
      requestPageRender()
    }
  }
}

// ── 视图 ──────────────────────────────────────────────
const TAB_TITLE = {
  messages: '消息',
  contacts: '联系人',
  drive: '网盘',
  moments: '动态',
  settings: '设置',
}

/** 保存本地资料。放 pod.profile（profile 区），不进缓存。 */
function saveLocalSettings(patch) {
  state.localSettings = { ...state.localSettings, ...patch }
  write('pod.localSettings', JSON.stringify(state.localSettings))
}

/** 自动保存阈值（字节）。0 表示不自动保存。 */
function autoSaveLimit() {
  const mb = Number(state.localSettings.autoSaveMB)
  return Number.isFinite(mb) && mb > 0 ? mb * 1024 * 1024 : 0
}

function saveProfile(patch) {
  state.profile = { ...state.profile, ...patch }
  write('pod.profile', JSON.stringify(state.profile))
  // 只推送这次真正改动的字段：改头像不该顺带把昵称覆盖成默认值
  const touchesAccount =
    Object.prototype.hasOwnProperty.call(patch, 'myName') ||
    Object.prototype.hasOwnProperty.call(patch, 'myAvatar')
  if (touchesAccount) void pushAccountProfile(patch)
}

/** 把本机改动的资料字段推到中继（只传 patch 里有的键，避免互相覆盖）。 */
async function pushAccountProfile(patch = {}) {
  if (!state.token || !state.relayAccount) return
  const payload = {}
  if (Object.prototype.hasOwnProperty.call(patch, 'myName')) payload.nickname = state.profile.myName || ''
  if (Object.prototype.hasOwnProperty.call(patch, 'myAvatar')) payload.avatar = state.profile.myAvatar || ''
  if (Object.keys(payload).length === 0) return
  try {
    const res = await fetch(`${state.server}/accounts/${encodeURIComponent(state.relayAccount)}/profile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${state.token}` },
      body: JSON.stringify(payload),
    })
    const body = await res.json().catch(() => null)
    if (!body?.ok) {
      setStatus(`资料同步失败：${body?.message ?? `HTTP ${res.status}`}`)
    }
  } catch {
    // 离线时忽略，下次保存资料会再同步
  }
}

/** 把群资料（群名/群头像）推到中继；失败不打断本地操作。 */
async function pushGroupProfile(groupId, patch) {
  if (!state.token || !state.relayAccount || !groupId) return
  const payload = {}
  if (Object.prototype.hasOwnProperty.call(patch, 'name')) payload.name = patch.name
  if (Object.prototype.hasOwnProperty.call(patch, 'avatar')) payload.avatar = patch.avatar || ''
  if (Object.keys(payload).length === 0) return
  try {
    const res = await fetch(
      `${state.server}/accounts/${encodeURIComponent(state.relayAccount)}/groups/${encodeURIComponent(groupId)}/profile`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${state.token}` },
        body: JSON.stringify(payload),
      },
    )
    const body = await res.json().catch(() => null)
    if (!body?.ok) setStatus(`群资料同步失败：${body?.message ?? `HTTP ${res.status}`}`)
    return body
  } catch {
    // 离线时忽略，下次保存再推
  }
}

/** 把联系人（agent）头像推到中继；失败不打断本地操作。 */
async function pushContactAvatar(chatId, avatar) {
  if (!state.token || !state.relayAccount || !chatId) return
  try {
    await fetch(`${state.server}/accounts/${encodeURIComponent(state.relayAccount)}/contacts/${encodeURIComponent(chatId)}/profile`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${state.token}` },
      body: JSON.stringify({ avatar: avatar || '' }),
    })
  } catch {
    // 离线时忽略，下次同步会再推
  }
}

/** 用服务器返回的账号资料覆盖本机（登录/重连时调用）。 */
function applyAccountProfile(account) {
  if (!account || typeof account !== 'object') return
  const nick = String(account.nickname ?? '').trim()
  const avatar = typeof account.avatar === 'string' ? account.avatar : ''
  // 服务器还没有头像、本机有 → 把本机那张推上去（换设备前设置的头像不至于丢）
  if (!avatar && state.profile.myAvatar) {
    void pushAccountProfile({ myAvatar: state.profile.myAvatar })
  }
  const patch = {}
  if (nick && nick !== state.profile.myName) patch.myName = nick
  if (avatar && avatar !== (state.profile.myAvatar || '')) patch.myAvatar = avatar
  if (Object.keys(patch).length === 0) return
  state.profile = { ...state.profile, ...patch }
  write('pod.profile', JSON.stringify(state.profile))
  // 我的昵称/头像会显示在气泡上：聊天页持久行要重建（实现要点 8.2 末行）
  refreshChatRows()
}

/**
 * 圆形头像节点：有本地图片就用图片，否则用名字首字。
 * size 用于区分顶栏与气泡。
 */
function avatarNode(source, name, extraClass = '') {
  const node = makeNode('div', { class: `mini-avatar ${extraClass}` })
  const text = String(name ?? '').trim()
  if (source) {
    node.append(makeNode('img', { src: source, alt: text }))
  } else {
    node.textContent = (text.slice(0, 1) || 'A').toUpperCase()
  }
  return node
}

/** 未登录时的整屏登录 / 注册页（像 QQ：没登录就进不了主界面）。 */
function renderAuthGate() {
  const draft = state.relayDraft
  const register = state.relayMode === 'register'

  // 查一下服务器名：登录前能确认自己连对了服务器（多台中继时有用）；
  // 顺便记下 /info.protocol，登录后「网盘」tab 按它做协议门禁（< 3 隐藏）。
  if (draft.url && state.serverNameFor !== draft.url) {
    const target = draft.url.replace(/\/+$/, '')
    state.serverNameFor = target
    void fetch(`${target}/info`)
      .then((res) => res.json())
      .then((body) => {
        if (state.serverNameFor !== target) return
        const protocol = Number(body?.protocol)
        if (Number.isFinite(protocol) && protocol > 0) state.serverProtocol = protocol
        if (body?.name) {
          state.serverName = String(body.name)
          render()
        }
      })
      .catch(() => {
        // 连不上就算了，点登录时会给出明确错误
      })
  }

  const urlInput = makeNode('input', {
    class: 'auth-input',
    type: 'text',
    value: draft.url,
    placeholder: '服务器地址，如 http://127.0.0.1:8800',
  })
  const identInput = makeNode('input', {
    class: 'auth-input',
    type: 'text',
    value: register ? draft.nickname : draft.accountId,
    placeholder: register ? '昵称（随便起，可重复）' : '账号（如 u1）',
  })
  const passInput = makeNode('input', {
    class: 'auth-input',
    type: 'password',
    value: draft.pass,
    placeholder: register ? '设置密码（至少 8 位）' : '密码',
  })
  const pass2Input = makeNode('input', {
    class: 'auth-input',
    type: 'password',
    value: draft.pass2,
    placeholder: '再输一次密码',
  })
  const serverPassInput = makeNode('input', {
    class: 'auth-input',
    type: 'password',
    value: draft.serverPass,
    placeholder: '服务器密码（服务器没设就留空）',
  })

  // 输入即写草稿：setStatus → render 之后表单不会清空
  urlInput.addEventListener('input', () => { draft.url = urlInput.value })
  identInput.addEventListener('input', () => {
    if (register) draft.nickname = identInput.value
    else draft.accountId = identInput.value
  })
  passInput.addEventListener('input', () => { draft.pass = passInput.value })
  pass2Input.addEventListener('input', () => { draft.pass2 = pass2Input.value })
  serverPassInput.addEventListener('input', () => { draft.serverPass = serverPassInput.value })

  const submit = async () => {
    try {
      // 注册：先做本地校验，别把不一致的密码发出去
      if (register) {
        if (String(draft.pass ?? '').length < 8) return setStatus('密码至少 8 位')
        if (draft.pass !== draft.pass2) return setStatus('两次输入的密码不一致')
      }
      setStatus(register ? '正在注册…' : '正在登录…')
      const body = await relayLogin({
        url: draft.url,
        accountId: draft.accountId.trim(),
        nickname: draft.nickname.trim(),
        password: draft.pass,
        serverPassword: draft.serverPass,
        register,
      })
      draft.pass = ''
      draft.pass2 = ''
      draft.serverPass = ''
      draft.accountId = body.accountId
      write('pod.relayAccount', body.accountId)
      if (register && draft.nickname) write('pod.relayNickname', draft.nickname.trim())
      if (register) {
        try {
          alert(`欢迎来到 Pod！\n\n你的账号：${body.accountId}\n\n这是唯一的登录凭证，请记下来——换设备登录要用它。`)
        } catch {
          // WebView 可能禁用 alert，资料页里也能看到账号
        }
      }
      setStatus(register ? `注册成功，账号 ${body.accountId}` : '')
    } catch (error) {
      setStatus(error.message)
    }
  }

  el.view.append(
    makeNode('div', { class: 'auth-page' },
      makeNode('div', { class: 'auth-logo', text: 'Pod' }),
      makeNode('div', { class: 'auth-title', text: register ? '欢迎注册 Pod' : '登录 Pod' }),
      state.serverName
        ? makeNode('div', { class: 'auth-server', text: `服务器：${state.serverName}` })
        : null,
      urlInput,
      identInput,
      passInput,
      register ? pass2Input : null,
      register ? serverPassInput : null,
      makeNode('button', { class: 'btn primary auth-submit', onclick: submit }, register ? '立即注册' : '登 录'),
      makeNode('button', {
        class: 'auth-link',
        onclick: () => {
          state.relayMode = register ? 'login' : 'register'
          state.status = ''
          render()
        },
      }, register ? '已有账号，去登录' : '没有账号？去注册'),
      state.status ? makeNode('div', { class: 'auth-error', text: state.status }) : null,
    ),
  )
}

function render() {
  // P0 度量：每次整页路由重建记一次，诊断页用来对比改造前后的重建次数。
  state.debug.renders += 1
  // 网盘页是整页重建的：重建前记下滚动位置，建好后由 renderDrivePage 恢复。
  // 否则后台来一条消息触发 render，正在翻的网盘列表就会弹回顶部。
  if (state.tab === 'drive' && state.view === 'list' && el.view) {
    state.drive.scrollTop = el.view.scrollTop
  }
  // 未登录 = 整屏登录页（像 QQ）；登录后才有 tab 和顶栏
  if (!state.token) {
    if (el.tabs) el.tabs.hidden = true
    if (el.back) el.back.hidden = true
    if (el.avatar) el.avatar.hidden = true
    if (el.conn) el.conn.hidden = true
    if (el.title) el.title.textContent = ''
    el.view.classList.remove('no-pad')
    // 退出登录/登录失效：聊天页实例没有意义了，直接销毁，避免残留旧会话的行
    destroyChatView()
    el.view.replaceChildren()
    renderAuthGate()
    return
  }
  if (el.tabs) el.tabs.hidden = false
  if (el.avatar) el.avatar.hidden = false
  if (el.conn) el.conn.hidden = false
  // 聊天页的顶栏代表"这个对话"：显示 agent 的名称与头像，并提供返回
  const inChat = state.view === 'chat'
  // 会话设置页也用聊天页的顶栏（返回 + 标题），但不显示右上角菜单
  const canBack = inChat || state.view === 'chat-settings' || state.view === 'group-create'
  el.view.classList.toggle('no-pad', inChat)
  if (el.back) el.back.hidden = !canBack
  if (el.menu) el.menu.hidden = !inChat
  // 聊天页顶栏代表"这个对话"：名字/头像必须取当前联系人，不能用全局 profile.agent*
  // （否则切到第二个联系人时，顶栏还挂着第一个的）
  const headerContact = activeContact()
  el.title.textContent = inChat
    ? headerContact?.name || 'agent'
    : TAB_TITLE[state.tab] ?? 'Pod'
  if (el.avatar) {
    const avatarSrc = inChat ? headerContact?.avatar || '' : state.profile.myAvatar
    el.avatar.textContent = ''
    if (inChat) {
      el.avatar.append(avatarNode(headerContact?.avatar || '', headerContact?.name || 'agent', 'top'))
    } else {
      el.avatar.append(avatarNode(state.profile.myAvatar, state.profile.myName || 'P', 'top'))
    }
    // 有图时去掉按钮自身的蓝色底，否则图片外会留一圈蓝边
    el.avatar.classList.toggle('has-image', Boolean(avatarSrc))
  }
  for (const button of el.tabs.querySelectorAll('.tab')) {
    button.classList.toggle('active', button.dataset.tab === state.tab)
    // 协议门禁：只有确认中继协议 < 3 才隐藏「网盘」；未知（0，探测失败/还没探测）先显示，
    // 否则一次探测失败会把功能永久藏起来（方案 §7 的升级顺序也依赖这一点）。
    if (button.dataset.tab === 'drive') button.hidden = !driveTabSupported()
  }
  // 聊天页走持久 DOM：在清空 el.view 之前交回 ChatView，不再整页重建（实现要点 8.1）
  if (state.view === 'chat') return renderChatView()
  // 离开聊天页：只 detach（节点随后被 replaceChildren 摘掉），不销毁实例
  leaveChatView()
  el.view.replaceChildren()

  if (state.view === 'chat-settings') return renderChatSettings()
  if (state.view === 'group-create') return renderGroupCreate()
  if (state.view === 'profile') return renderProfile()
  if (state.view === 'moment-edit') return renderMomentEditor()

  if (state.tab === 'messages') return renderMessages()
  if (state.tab === 'contacts') return renderContacts()
  if (state.tab === 'drive') return renderDrivePage()
  if (state.tab === 'moments') return renderMoments()
  if (state.tab === 'settings') {
    return state.settingsCat ? renderSettingsCategory() : renderSettingsHome()
  }
  return renderSettingsHome()
}

/** 消息列表的预览文案：纯图片/纯文件消息也要有可读摘要。 */
function previewText(message) {
  if (!message) return '还没有消息'
  const text = String(message.text ?? '').trim()
  if (text) return text
  const list = Array.isArray(message.attachments) ? message.attachments : []
  if (list.length === 0) return '（空消息）'
  const first = list[0]
  const isImage = String(first.mime ?? '').startsWith('image/')
  const label = isImage ? '[图片]' : `[文件] ${first.name ?? ''}`
  return list.length > 1 ? `${label} 等 ${list.length} 个` : label
}

function renderMessages() {
  if (state.contacts.length === 0) {
    el.view.append(makeNode('div', { class: 'empty', text: '还没有联系人' }))
    return
  }
  const container = makeNode('div', { class: 'chat-list' })
  let dragging = null
  let moved = false

  const onMove = (event) => {
    if (!dragging) return
    const y = event.clientY
    for (const child of container.children) {
      if (child === dragging) continue
      const rect = child.getBoundingClientRect()
      if (y < rect.top || y > rect.bottom) continue
      const before = y < rect.top + rect.height / 2
      container.insertBefore(dragging, before ? child : child.nextSibling)
      moved = true
      return
    }
  }

  const onUp = () => {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', onUp)
    if (!dragging) return
    dragging.classList.remove('dragging')
    dragging = null
    if (moved) {
      const byId = new Map(state.contacts.map((item) => [item.chatId, item]))
      const order = [...container.children].map((node) => node.dataset.chatid).filter(Boolean)
      const next = order.map((id) => byId.get(id)).filter(Boolean)
      if (next.length === state.contacts.length) {
        state.contacts = next
        persistContacts()
      }
    }
    render()
  }

  for (const contact of state.contacts) {
    const last = contact.messages[contact.messages.length - 1]
    const unread = Number(contact.unread) || 0
    const row = makeNode(
      'div',
      {
        class: 'row',
        'data-chatid': contact.chatId,
        onclick: (event) => {
          if (moved || event.target?.closest?.('.row-drag')) return
          openContact(contact.chatId)
        },
      },
      makeNode('span', {
        class: 'row-drag',
        text: '⋮⋮',
        onpointerdown: (event) => {
          event.preventDefault()
          event.stopPropagation()
          event.currentTarget?.setPointerCapture?.(event.pointerId)
          dragging = row
          moved = false
          row.classList.add('dragging')
          window.addEventListener('pointermove', onMove)
          window.addEventListener('pointerup', onUp)
          window.addEventListener('pointercancel', onUp)
        },
      }),
      avatarNode(contact.avatar, contact.name || 'agent', 'row'),
      makeNode(
        'div',
        { class: 'row-main' },
        makeNode('div', { class: 'row-title', text: contact.name || 'agent' }),
        makeNode('div', {
          class: 'row-sub',
          // 群聊里"别人发"的消息也是 role:'user' + sender.account，用 isMine 判断才准（P1-5）
          text: last ? `${isMine(last, state.relayAccount) ? '我：' : ''}${previewText(last)}` : '还没有消息',
        }),
      ),
      unread > 0
        ? makeNode('div', { class: 'badge', text: unread > 99 ? '99+' : String(unread) })
        : null,
      makeNode('div', { class: 'row-sub', text: last ? fmtTime(last.at) : '' }),
    )
    container.append(row)
  }
  el.view.append(container)
}

function fileUrl(attachment) {
  return `${state.server}/files/${encodeURIComponent(attachment.id)}?token=${encodeURIComponent(state.token)}`
}

function fmtSize(bytes) {
  const value = Number(bytes) || 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`
  return `${(value / 1024 / 1024 / 1024).toFixed(1)} GB`
}

/**
 * 网盘错误码 → 中文提示（统一入口，网盘页/分享/保存到网盘都走这里）。
 *
 * 码来自 core/drive/client.js 的 DriveApiError：中继业务码（quota_exceeded 等）、
 * http_<status>、bad_response、network、not_configured（客户端兜底）。
 * 不认识的服务端新码原样带上，方便定位。
 */
function driveErrorText(error) {
  const isDriveError = error instanceof DriveApiError
  const code = String(isDriveError ? error.code : error?.code ?? '')
  switch (code) {
    case 'quota_exceeded': return '网盘空间不足（已超出 1 GB 配额）'
    case 'too_large': return '文件太大（单文件上限 100 MB）'
    case 'not_found': return '文件不存在或已被删除'
    case 'folder_not_found': return '文件夹不存在或已被删除'
    case 'folder_cycle': return '不能移动到文件夹自身或它的子文件夹里'
    case 'forbidden_owner': return '没有权限操作这个文件'
    case 'source_not_found': return '文件已过期'
    case 'source_forbidden': return '只能保存当前账号自己的聊天文件'
    case 'invalid_name': return '文件名不合法'
    case 'not_configured': return '请先登录中继'
    case 'network': return '网络错误，请重试'
    case 'bad_response': return '中继响应异常，请重试'
    case 'http_404': return '中继还没有网盘接口（可能未升级到协议 3）'
    case 'http_403': return '没有权限（登录可能已失效）'
    case 'http_401': return '登录已失效，请重新登录'
    default:
      return code ? `操作失败（${code}）` : '操作失败，请重试'
  }
}

// ── 图片预览层 ────────────────────────────────────────────────────────
// 为什么不用新窗口/新页面：WebView 里那是导航，返回键会退回上一页并重载整个 SPA。
let imageViewerEl = null

/**
 * 打开大图：点空白/关闭按钮/返回键都能退出；点图片切换 1x ↔ 2x。
 *
 * attachment 可选：传了才在顶栏（关闭按钮左侧）显示云朵按钮 =「保存到网盘」。
 * 聊天里的图片保持原标题/类型不变，不新增常驻按钮（方案 §5.3）。
 */
function openImageViewer(src, name = '', attachment = null) {
  closeImageViewer()
  const image = makeNode('img', { class: 'viewer-image', src })
  const caption = makeNode('div', { class: 'viewer-caption', text: name })
  const close = makeNode('button', { class: 'viewer-close', text: '×' })
  const saveBtn =
    attachment && attachment.id
      ? makeNode(
          'button',
          {
            class: 'viewer-cloud',
            type: 'button',
            title: '保存到网盘',
            'aria-label': '保存到网盘',
          },
          iconNode('cloud', 20),
        )
      : null
  if (saveBtn) {
    saveBtn.addEventListener('click', (event) => {
      event.stopPropagation()
      void saveAttachmentToDrive(attachment)
    })
  }
  const overlay = makeNode('div', { class: 'image-viewer' }, image, saveBtn, close, caption)

  let zoomed = false
  image.addEventListener('click', (event) => {
    event.stopPropagation()
    zoomed = !zoomed
    image.classList.toggle('zoomed', zoomed)
  })
  // 点背景关闭（点图片本身不算）
  overlay.addEventListener('click', () => closeImageViewer())
  close.addEventListener('click', (event) => {
    event.stopPropagation()
    closeImageViewer()
  })
  document.body.append(overlay)
  imageViewerEl = overlay
  document.body.classList.add('viewer-open')
}

function closeImageViewer() {
  if (!imageViewerEl) return
  imageViewerEl.remove()
  imageViewerEl = null
  document.body.classList.remove('viewer-open')
}

// ── 阅读器（P3：Markdown 渲染 + sandbox iframe）─────────────────────────
//
// 数据流：openReader/openFileReader → 隐藏容器 renderMarkdown → hydrateRichContent
//        → 取 container.innerHTML 包成 srcdoc → iframe 展示。
// 为什么用 iframe：阅读器排版与聊天页完全隔离；sandbox 只给 allow-same-origin、
// 不开 allow-scripts —— 即使渲染结果被投毒，iframe 里也执行不了脚本。
// 关闭：× / Esc / 安卓返回键（window.__podBack 优先级最高）。
let readerEl = null
let readerPrevBodyOverflow = ''
let readerLoadToken = 0

/** 新建阅读器覆盖层（标题 + × + 内容容器 + 加载中占位）。 */
function newReaderOverlay(titleText) {
  closeReader()
  const titleNode = makeNode('div', { class: 'reader-title', text: titleText })
  const closeBtn = makeNode('button', { class: 'reader-close', type: 'button', text: '×', title: '关闭' })
  const header = makeNode('div', { class: 'reader-header' }, titleNode, closeBtn)
  const loading = makeNode('div', { class: 'reader-loading', text: '加载中…' })
  loading.style.cssText = 'padding:32px 16px;text-align:center;color:#8a9099;font-size:14px;'
  const body = makeNode('div', { class: 'reader-body' }, loading)
  body.style.cssText = 'flex:1 1 auto;min-height:0;display:flex;flex-direction:column;overflow:hidden;'
  const overlay = makeNode('div', {
    class: 'reader-overlay',
    // 键盘 Esc 关闭需要可聚焦；全屏布局/配色由 style.css 的 .reader-* 负责
    tabindex: '-1',
  }, header, body)
  // 可聚焦元素被聚焦时浏览器会画默认焦点框，覆盖层不需要
  overlay.style.outline = 'none'
  overlay.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      closeReader()
    }
  })
  closeBtn.addEventListener('click', (event) => {
    event.stopPropagation()
    closeReader()
  })
  readerPrevBodyOverflow = document.body.style.overflow
  document.body.style.overflow = 'hidden'
  document.body.classList.add('reader-open')
  document.body.append(overlay)
  readerEl = overlay
  // 阅读器打开期间不让输入框继续抢焦点 / 弹键盘
  try {
    if (document.activeElement && typeof document.activeElement.blur === 'function') {
      document.activeElement.blur()
    }
  } catch {}
  try { overlay.focus() } catch {}
  return { overlay, body }
}

/** 关闭阅读器并恢复页面滚动；同时让在途的异步加载失效。 */
function closeReader() {
  readerLoadToken += 1
  if (!readerEl) return
  readerEl.remove()
  readerEl = null
  document.body.classList.remove('reader-open')
  document.body.style.overflow = readerPrevBodyOverflow
  readerPrevBodyOverflow = ''
}

/** Markdown → 水合后的安全 HTML（供 iframe srcdoc 使用）。 */
async function renderReaderHtml(text) {
  const holder = document.createElement('div')
  try {
    holder.innerHTML = renderMarkdown(text)
  } catch {
    holder.textContent = String(text ?? '')
    return holder.innerHTML
  }
  try {
    await hydrateRichContent(holder)
  } catch {
    // 水合失败（公式/高亮没加载）也照常显示：此时还是 LaTeX 原文 / 纯代码
  }
  return holder.innerHTML
}

/** 把渲染结果挂到 iframe；srcdoc 不含任何 script。 */
function mountReaderFrame(body, html) {
  const iframe = makeNode('iframe', {
    class: 'reader-frame',
    title: '内容预览',
    sandbox: 'allow-same-origin',
  })
  // 视觉/布局兜底：.reader-frame 的样式在 style.css 里，这里先保证可用
  iframe.style.cssText = 'flex:1 1 auto;width:100%;min-height:0;border:0;background:#fff;display:block;'
  iframe.addEventListener('load', () => bindReaderLinks(iframe))
  body.replaceChildren(iframe)
  iframe.srcdoc = buildReaderSrcdoc(html)
}

/** 是否是允许打开的链接（http/https/mailto）。 */
function isSafeExternalUrl(url) {
  return /^(https?:\/\/|mailto:)/i.test(String(url ?? '').trim())
}

/** 打开外链：优先原生 openUrl（P4 才有），否则复制链接并提示。 */
function openExternalLink(url) {
  const native = nativeFs()
  if (native && typeof native.openUrl === 'function') {
    try {
      native.openUrl(url)
      return
    } catch {
      // 掉到复制兜底
    }
  }
  void copyTextForUser(url).then((ok) => {
    setStatus(ok ? `链接已复制：${url}` : `无法打开链接：${url}`)
  })
}

/**
 * 气泡里的 Markdown 链接：WebView 里点 <a href> 是一次页面导航（历史多一页、返回键重载 SPA），
 * 必须在父页面统一拦截，交给 openExternalLink（原生 openUrl / 复制回退）。
 * 阅读器 iframe 里的链接由 bindReaderLinks 单独处理（document 级监听看不到 iframe 内部）。
 */
document.addEventListener(
  'click',
  (event) => {
    const target = event.target
    if (!target || typeof target.closest !== 'function') return
    const anchor = target.closest('.bubble-text.md a[href]')
    if (!anchor) return
    event.preventDefault()
    const href = String(anchor.getAttribute('href') ?? '').trim()
    if (!isSafeExternalUrl(href)) return
    openExternalLink(href)
  },
  true,
)

/** 阅读器 iframe 里的链接点击拦截（allow-same-origin 允许父页面访问 contentDocument）。 */
function bindReaderLinks(iframe) {
  let doc = null
  try {
    doc = iframe.contentDocument
  } catch {
    doc = null
  }
  if (!doc || typeof doc.addEventListener !== 'function') return
  doc.addEventListener(
    'click',
    (event) => {
      const target = event.target
      const anchor = target && typeof target.closest === 'function' ? target.closest('a[href]') : null
      if (!anchor) return
      event.preventDefault()
      const href = String(anchor.getAttribute('href') ?? '').trim()
      if (!isSafeExternalUrl(href)) return
      openExternalLink(href)
    },
    true,
  )
}

/** 打开「查看详情」：消息原文 → md 渲染 → 阅读器。 */
async function openReader(message) {
  const text = String(message?.text ?? '')
  const { body } = newReaderOverlay('消息详情')
  const token = ++readerLoadToken
  try {
    const html = await renderReaderHtml(text)
    if (token !== readerLoadToken || !readerEl) return
    mountReaderFrame(body, html)
  } catch {
    if (token !== readerLoadToken || !readerEl) return
    const pre = makeNode('pre', { class: 'reader-body', text })
    pre.style.cssText = 'flex:1 1 auto;min-height:0;overflow:auto;padding:16px;white-space:pre-wrap;word-break:break-word;font-size:14px;'
    body.replaceChildren(pre)
  }
}

/**
 * 打开 md/txt 附件预览。
 *
 * 读取顺序：本地文件库（PodShell.readFile → base64）→ 中继 /files/<id>。
 * 大小判定不拉全文：附件消息自带 size；中继分支再按文本长度兜底。
 */
async function openFileReader(attachment) {
  const id = String(attachment?.id ?? '')
  const name = String(attachment?.name ?? '文件')
  const size = Number(attachment?.size) || 0
  if (size > READER_MAX_BYTES) {
    setStatus('文件过大，无法在应用内预览')
    return
  }
  if (!id) {
    setStatus('文件读取失败')
    return
  }
  const { body } = newReaderOverlay(name || '文件预览')
  const token = ++readerLoadToken
  const fail = () => {
    if (token !== readerLoadToken || !readerEl) return
    setStatus('文件读取失败')
    closeReader()
  }
  let content = ''
  // 1) 本地文件库（安卓壳）
  const native = nativeFs()
  if (native && typeof native.readFile === 'function') {
    try {
      const raw = native.readFile(id)
      if (raw) {
        const parsed = JSON.parse(raw)
        if (parsed && parsed.ok === true && typeof parsed.data === 'string') {
          content = decodeBase64Utf8(parsed.data)
        }
      }
    } catch {
      content = ''
    }
  }
  // 2) 中继
  if (!content) {
    try {
      const res = await fetch(`${state.server}/files/${encodeURIComponent(id)}?token=${encodeURIComponent(state.token)}`)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      content = await res.text()
      if (content.length > READER_MAX_BYTES) {
        if (token === readerLoadToken && readerEl) setStatus('文件过大，无法在应用内预览')
        closeReader()
        return
      }
    } catch {
      fail()
      return
    }
  }
  if (token !== readerLoadToken || !readerEl) return
  try {
    const html = await renderReaderHtml(content)
    if (token !== readerLoadToken || !readerEl) return
    mountReaderFrame(body, html)
  } catch {
    if (token !== readerLoadToken || !readerEl) return
    const pre = makeNode('pre', { class: 'reader-body', text: content })
    pre.style.cssText = 'flex:1 1 auto;min-height:0;overflow:auto;padding:16px;white-space:pre-wrap;word-break:break-word;font-size:14px;'
    body.replaceChildren(pre)
  }
}

/**
 * 返回键分发（安卓壳的 onBackPressed 调这个）。
 * 顺序：预览层 → 对话 → 资料/编辑页 → 设置分类；返回 false 表示让原生处理（退出 App）。
 */
// ── 导航栈 ────────────────────────────────────────────────────────────
// 为什么用栈而不是一串 if：if 链把"层级顺序"写死在代码里，加一个页面就得多插一条、
// 忘了插就会"返回键直接退出整页"。栈则是"进入时压、返回时弹"，新页面只要 navPush()。
const navStack = []

function navSnapshot() {
  return {
    tab: state.tab,
    view: state.view,
    settingsCat: state.settingsCat,
    activeChatId: state.activeChatId,
    profileWho: state.profileWho,
  }
}

/** 进入下一页之前调用：记住"现在在哪" */
function navPush() {
  navStack.push(navSnapshot())
  if (navStack.length > 30) navStack.shift()
}

/** 返回上一页；栈空返回 false（交给系统：退到上一页或退出 App） */
function navBack() {
  const entry = navStack.pop()
  if (!entry) return false
  state.tab = entry.tab
  state.view = entry.view
  state.settingsCat = entry.settingsCat
  state.profileWho = entry.profileWho
  const contact = state.contacts.find((item) => item.chatId === entry.activeChatId)
  if (contact) {
    state.activeChatId = contact.chatId
    // state.messages 是只读访问器，跟着 activeChatId 走（P1-6）
    state.seq = Number(contact.seq) || 0
    state.draft = contact.draft ?? ''
  }
  state.status = ''
  render()
  return true
}

/** 切 tab 不是"下一页"关系：回到根并清空栈 */
function navReset() {
  navStack.length = 0
}

window.__podBack = () => {
  if (readerEl) {
    closeReader()
    return true
  }
  if (imageViewerEl) {
    closeImageViewer()
    return true
  }
  // 网盘相关浮层（动作菜单 / 聊天 + 菜单 / picker / 文件夹选择）优先关闭
  if (closeDriveOverlays()) return true
  return navBack()
}

/** 秒数 → m:ss */
function fmtDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

/**
 * 全局唯一的文件选择器。
 *
 * 不能每次渲染新建：打开系统对话框期间只要界面重绘一次，
 * 那个 input 就脱离文档，change 事件不会再触发（表现为"选了没反应"）。
 */
let persistentPicker = null
function getFilePicker() {
  if (persistentPicker) return persistentPicker
  const picker = makeNode('input', { type: 'file', multiple: 'true', class: 'file-picker' })
  picker.addEventListener('change', () => {
    const files = picker.files
    void uploadFiles(files).finally(() => {
      picker.value = ''
    })
  })
  document.body.append(picker)
  persistentPicker = picker
  return picker
}

/** 只选图片的选择器：安卓上会打开相册，而不是文件浏览器。 */
let imagePickerEl = null
function getImagePicker() {
  if (imagePickerEl) return imagePickerEl
  const picker = makeNode('input', { type: 'file', accept: 'image/*', multiple: 'true', class: 'file-picker' })
  picker.addEventListener('change', () => {
    const files = picker.files
    void uploadFiles(files).finally(() => {
      picker.value = ''
    })
  })
  document.body.append(picker)
  imagePickerEl = picker
  return picker
}

/** 单个文件上限：和服务端 fileMaxBytes 一致（先在本机拦住，别白传一遍） */
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024

async function uploadFiles(fileList) {
  if (!state.token) {
    setStatus('尚未登录')
    return
  }
  const files = Array.from(fileList ?? [])
  if (files.length === 0) return
  const tooBig = files.find((f) => f.size > MAX_UPLOAD_BYTES)
  if (tooBig) {
    setStatus(`${tooBig.name} 超过 100 MB 上限`)
    return
  }
  state.uploading = true
  state.status = `上传中：${files[0].name}`
  // 聊天页只更新状态栏，不整页重建
  applyStatusView()
  const scopeChat = activeContact()
  const fileScope = scopeChat?.kind === 'group' ? `group:${scopeChat.chatId}` : `chat:${scopeChat?.chatId ?? ''}`
  try {
    for (const file of files) {
      const res = await fetch(`${state.server}/upload`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${state.token}`,
          'x-file-name': encodeURIComponent(file.name),
          // 归属：中继按这个决定文件跟谁一起过期（私聊 / 群聊）
          ...(scopeChat?.chatId ? { 'x-file-scope': fileScope } : {}),
          'content-type': file.type || 'application/octet-stream',
        },
        body: file,
      })
      const body = await res.json().catch(() => null)
      if (!res.ok || !body?.ok) {
        // 中继用 code，旧桥接用 error，两种都认
        const code = body?.code ?? body?.error
        throw new Error(code === 'too_large'
          ? `${file.name} 超过服务器上限`
          : `${file.name} 上传失败：${code ?? res.status}`)
      }
      // 发出的文件也留一份：浏览器记不住你当初选的路径，不留就只能在联网时回取。
      // 大文件跳过，避免成倍占空间。
      if (file.size <= 10 * 1024 * 1024) {
        void saveClientFile(body.id, file, { name: body.name, mime: body.mime }).catch(() => {})
      }
      state.pending.push({ id: body.id, name: body.name, size: body.size, mime: body.mime })
    }
    state.status = ''
  } catch (error) {
    state.status = `上传失败：${error.message}`
  } finally {
    state.uploading = false
    // 聊天页只更新状态栏 + 待发附件条，不整页重建
    applyStatusView()
    refreshChatPending()
  }
}

/**
 * 待发语音按会话管理（实现要点 8.5）。
 *
 * voice-session 只交回 `{ blob, mime, durationMs }`；objectURL 由 app 创建并挂在
 * `state.pendingVoiceByChat[chatId]` 上，发送成功/删除/替换时 revoke，避免内存泄漏。
 * 聊天页只显示当前 chatId 的那条。
 */
function setPendingVoiceForChat(chatId, voice) {
  const id = String(chatId ?? '')
  if (!id) return
  const previous = state.pendingVoiceByChat[id]
  if (previous?.url) URL.revokeObjectURL(previous.url)
  if (voice) state.pendingVoiceByChat[id] = voice
  else delete state.pendingVoiceByChat[id]
  if (state.view === 'chat' && chatView && chatView.chatId === id) {
    chatView.setPendingVoice(state.pendingVoiceByChat[id] ?? null)
  }
}

/** 清空所有会话的待发语音（退出登录/清空本机时用），objectURL 一并释放。 */
function clearAllPendingVoices() {
  for (const chatId of Object.keys(state.pendingVoiceByChat)) {
    const voice = state.pendingVoiceByChat[chatId]
    if (voice?.url) URL.revokeObjectURL(voice.url)
  }
  state.pendingVoiceByChat = {}
}

/**
 * 录音会话（voice-session.mjs）——模块级单例，状态跨页面/重绘存活。
 *
 * 60 秒自动停提示、<500ms 丢弃提示都由 session 自己发，这里只负责把状态推给聊天页；
 * 录音键点击必须同步栈调 `voiceSession.toggle(chatId)`（见 chatViewContext.onToggleVoice）。
 */
const voiceSession = createVoiceSession({
  onStateChange(snapshot) {
    state.voiceRecording = snapshot
    if (state.view === 'chat' && chatView) chatView.setVoiceRecording(snapshot)
  },
  onTick(elapsedMs) {
    // 计时只改 ChatView 的独立节点文本，绝不触发列表变更
    if (state.view === 'chat' && chatView) chatView.updateVoiceTick(elapsedMs)
  },
  onPendingVoice(chatId, voice) {
    setPendingVoiceForChat(
      chatId,
      voice
        ? {
            blob: voice.blob,
            mime: voice.mime,
            durationMs: voice.durationMs,
            url: URL.createObjectURL(voice.blob),
          }
        : null,
    )
  },
  onStatus(text) {
    setStatus(text)
  },
})

/**
 * 录完的语音：先传到中继，再作为「带 duration 的附件消息」发出。
 *
 * 本地也存一份（录音是转瞬即逝的东西，不存就再也拿不回来）。
 * 失败时抛错，由 sendPendingVoice 负责恢复待发语音（实现要点 8.5）。
 */
async function uploadVoice({ blob, mime, durationMs }) {
  if (!state.token) throw new Error('尚未登录')
  if (!blob || blob.size === 0) throw new Error('录音是空的')
  const seconds = Math.max(0.1, Math.round(durationMs / 100) / 10)
  const type = mime || 'audio/webm'
  const name = `voice-${Math.round(seconds)}s.webm`
  const res = await fetch(`${state.server}/upload`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${state.token}`,
      'x-file-name': encodeURIComponent(name),
      'content-type': type,
    },
    body: blob,
  })
  const body = await res.json().catch(() => null)
  if (!res.ok || !body?.ok) throw new Error(body?.code ?? `HTTP ${res.status}`)
  void saveClientFile(body.id, blob, { name, mime: type }).catch(() => {})
  await sendText('', [{ id: body.id, name, size: blob.size, mime: type, duration: seconds }])
}

/**
 * 发送当前会话的待发语音。
 *
 * 成功才真正清空（发送前先收掉 UI 防止重复点）；失败把 blob 挂回该会话待发区并提示，
 * 录音不会像旧版那样一失败就永久丢失（实现要点 8.5）。
 */
async function sendPendingVoice() {
  const contact = activeContact()
  if (!contact) return
  const chatId = contact.chatId
  const voice = state.pendingVoiceByChat[chatId]
  if (!voice) return
  setPendingVoiceForChat(chatId, null)
  try {
    setStatus('语音发送中…')
    await uploadVoice(voice)
    setStatus('')
  } catch (error) {
    setStatus(`语音发送失败：${error?.message ?? error}`)
    // restorePending 只是把 onPendingVoice 事件重新发一次，app 是 pending 的唯一存储
    voiceSession.restorePending(chatId, {
      blob: voice.blob,
      mime: voice.mime,
      durationMs: voice.durationMs,
    })
  }
}

/** 删除当前会话的待发语音（释放 objectURL）。 */
function discardPendingVoice() {
  const contact = activeContact()
  if (!contact) return
  setPendingVoiceForChat(contact.chatId, null)
}

/** 表情面板：点击即发；长按/右键删除。 */
function renderStickerPanel() {
  const panel = makeNode('div', { class: 'sticker-panel' })
  // 提示常驻（之前只在空列表时显示，有表情后用户就看不到了）
  panel.append(
    makeNode('div', { class: 'sticker-tip', text: '点表情发送 · 长按删除 · 「＋」添加' }),
  )
  if (state.stickers.length === 0) {
    panel.append(makeNode('div', { class: 'hint' }, '还没有收藏表情，点「＋」从本地图片添加'))
  }
  for (const sticker of state.stickers) {
    const url = URL.createObjectURL(sticker.blob)
    const img = makeNode('img', { src: url, alt: sticker.name ?? '表情' })
    img.addEventListener('load', () => URL.revokeObjectURL(url))
    let pressTimer = null
    const cell = makeNode('div', {
      class: 'sticker-cell',
      onclick: () => {
        // 长按刚结束时不要触发发送
        if (cell.dataset.longPressed === '1') {
          cell.dataset.longPressed = ''
          return
        }
        void sendSticker(sticker)
      },
      oncontextmenu: (event) => {
        event.preventDefault()
      },
    }, img)
    // 手机上长按（500ms）删除；桌面右键走 contextmenu
    cell.addEventListener('touchstart', () => {
      pressTimer = setTimeout(() => {
        cell.dataset.longPressed = '1'
        if (confirm('删除这个表情？')) void removeSticker(sticker.id)
      }, 500)
    }, { passive: true })
    for (const type of ['touchend', 'touchmove', 'touchcancel']) {
      cell.addEventListener(type, () => {
        if (pressTimer) clearTimeout(pressTimer)
        pressTimer = null
      }, { passive: true })
    }
    cell.addEventListener('contextmenu', (event) => {
      event.preventDefault()
      if (confirm('删除这个表情？')) void removeSticker(sticker.id)
    })
    panel.append(cell)
  }
  panel.append(
    makeNode('button', {
      class: 'sticker-add',
      onclick: () => {
        pickRawImage(async (file) => {
          await addSticker(file, file.name || '表情')
        })
      },
    }, '＋'),
  )
  return panel
}

/** 删掉某个对话在归档库里的全部消息（归档按 `chatId|seq` 做键）。 */
async function deleteArchivedMessages(chatId) {
  if (!('indexedDB' in window)) return
  try {
    const db = await openArchiveDb()
    const prefix = String(chatId)
    const range = IDBKeyRange.bound(`${prefix}|`, `${prefix}|~`, false, false)
    await new Promise((resolve, reject) => {
      const tx = db.transaction(MESSAGE_STORE, 'readwrite')
      const store = tx.objectStore(MESSAGE_STORE)
      const request = store.openCursor(range)
      request.onsuccess = () => {
        const cursor = request.result
        if (!cursor) return
        cursor.delete()
        cursor.continue()
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  } catch (error) {
    state.debug.lastError = `archive-clear: ${error?.message ?? error}`
  }
}

/**
 * 清空一个对话的本机消息。
 *
 * 刻意**不重置 seq**：清掉水位的话，重连时会从 0 把服务端 7 天内的漫游再拉回来，
 * 用户会觉得"清了又自己长出来"。保留水位 = 只删本地已存的，新消息照常接着收。
 * 文件库、动态、服务端漫游都不动。
 */
async function clearChatMessages(contact) {
  // 原地清空：不换数组引用（state.messages 访问器/聊天页都指着同一个数组，P1-6）
  contact.messages.length = 0
  contact.unread = 0
  resetDedupeIndex(contact)
  // 正在录这个会话的语音就取消；该会话的聊天页实例直接销毁，避免残留行
  try {
    if (voiceSession.getState().chatId === contact.chatId) voiceSession.cancelAll()
  } catch {
    // 录音状态读失败不影响清空
  }
  if (chatView && chatView.chatId === contact.chatId) destroyChatView()
  if (state.activeChatId === contact.chatId) {
    state.seq = Number(contact.seq) || 0
  }
  persistContact(contact)
  persistContacts()
  // 破坏性操作：立刻落盘（清完可能马上刷新）
  flushPersist()
  await deleteArchivedMessages(contact.chatId)
}

/** 群成员变更：加人 / 移除 / 解散（都只有群主能调，中继会校验）。 */
async function addGroupMembers(groupId, chatIds) {
  const res = await fetch(
    `${state.server}/accounts/${encodeURIComponent(state.relayAccount)}/groups/${encodeURIComponent(groupId)}/members`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${state.token}` },
      body: JSON.stringify({ members: chatIds }),
    },
  )
  const body = await res.json().catch(() => null)
  if (!res.ok || !body?.ok) throw new Error(body?.code ?? `HTTP ${res.status}`)
  await refreshRelayContacts()
  setStatus('已加入群')
  render()
}

async function removeGroupMember(groupId, memberId) {
  const res = await fetch(
    `${state.server}/accounts/${encodeURIComponent(state.relayAccount)}/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(memberId)}`,
    { method: 'DELETE', headers: { authorization: `Bearer ${state.token}` } },
  )
  const body = await res.json().catch(() => null)
  if (!res.ok || !body?.ok) throw new Error(body?.code ?? `HTTP ${res.status}`)
  await refreshRelayContacts()
  setStatus('已移出群')
  render()
}

async function dissolveGroup(groupId) {
  const res = await fetch(
    `${state.server}/accounts/${encodeURIComponent(state.relayAccount)}/groups/${encodeURIComponent(groupId)}`,
    { method: 'DELETE', headers: { authorization: `Bearer ${state.token}` } },
  )
  const body = await res.json().catch(() => null)
  if (!res.ok || !body?.ok) throw new Error(body?.code ?? `HTTP ${res.status}`)
  state.activeChatId = ''
  state.view = 'list'
  await refreshRelayContacts()
  setStatus('群已解散')
  render()
}

/** 会话设置页：对话信息 + 清空本对话缓存。 */
function renderChatSettings() {
  const contact = activeContact()
  if (!contact) {
    state.view = 'list'
    render()
    return
  }
  const display = chatDisplay(contact)
  const count = (contact.messages ?? []).length
  const attached = contact.bound !== undefined ? Boolean(contact.bound) : chatRegistered(contact.chatId)
  el.view.append(
    makeNode('div', { class: 'section' },
      makeNode('div', { class: 'label' }, '对话'),
      makeNode('div', { class: 'hint' }, `${contact.name || 'agent'} · ${contact.chatId}`),
      makeNode('div', { class: 'hint' }, attached ? '已接到桥接，可以收发。' : '还没接到桥接（在 DSH 面板里选一个会话接入）。'),
    ),
    // 群资料：群名 + 群头像（只有群主能改，改完同步给所有成员）
    ...(contact.kind === 'group'
      ? [(() => {
          const nameInput = makeNode('input', {
            class: 'auth-input',
            type: 'text',
            value: contact.name || '',
            placeholder: '群名',
          })
          return makeNode('div', { class: 'section' },
            makeNode('div', { class: 'label' }, '群资料'),
            makeNode('div', { class: 'profile-head' },
              makeNode('div', {
                class: 'profile-avatar',
                onclick: () => {
                  pickImage((dataUrl) => {
                    contact.avatar = dataUrl
                    persistContacts()
                    void pushGroupProfile(contact.chatId, { avatar: dataUrl })
                    markChatRowsDirty()
                    setStatus('群头像已更新')
                    render()
                  })
                },
              }, avatarNode(contact.avatar || '', contact.name || '群', 'big')),
              makeNode('div', { class: 'profile-meta' },
                makeNode('div', { class: 'profile-name', text: contact.name || contact.chatId }),
                makeNode('div', { class: 'hint' }, '点击头像更换群头像'))),
            makeNode('div', { class: 'hint' }, '只有群主能改；改动会同步给所有成员。'),
            nameInput,
            makeNode('div', { class: 'actions' },
              makeNode('button', {
                class: 'btn primary',
                onclick: async () => {
                  const next = nameInput.value.trim()
                  if (!next) {
                    setStatus('群名不能为空')
                    return
                  }
                  setStatus('正在保存群资料…')
                  const body = await pushGroupProfile(contact.chatId, { name: next })
                  if (body?.ok) {
                    contact.name = body.name || next
                    persistContacts()
                    markChatRowsDirty()
                    setStatus('群资料已保存')
                    render()
                  }
                },
              }, '保存群资料'),
            ),
          )
        })()]
      : []),
    ...(contact.kind === 'group'
      ? [(() => {
          const members = Array.isArray(contact.members) ? contact.members : []
          const isOwner = true   // 中继目前只允许群主账号；非群主的按钮会被 403 拒绝并显示原因
          const memberIds = new Set(
            members.map((m) => String(m.type === 'account' ? m.accountId ?? '' : m.chatId ?? '')),
          )
          const candidates = state.contacts.filter(
            (item) => item.kind !== 'group' && !memberIds.has(String(item.chatId)),
          )
          return makeNode('div', { class: 'section' },
            makeNode('div', { class: 'label' }, `成员（${members.length}）`),
            ...(members.length > 0
              ? members.map((member) => {
                  const id = String(member.type === 'account' ? member.accountId ?? '' : member.chatId ?? '')
                  const isAccount = member.type === 'account'
                  return makeNode('div', { class: 'member-row' },
                    makeNode('span', { class: 'member-name' },
                      `${isAccount ? '人' : 'agent'} · ${member.name || id}`),
                    isAccount
                      ? makeNode('span', { class: 'hint' }, '群主')
                      : (isOwner
                          ? makeNode('button', {
                              class: 'btn tiny',
                              onclick: () => {
                                if (!confirm(`把「${member.name || id}」移出群？`)) return
                                void removeGroupMember(contact.chatId, id).catch((error) => {
                                  setStatus(`移除失败：${error.message}`)
                                  render()
                                })
                              },
                            }, '移除')
                          : null))
                })
              : [makeNode('div', { class: 'hint' }, '成员信息还没同步下来。')]),
            state.inviteOpen === contact.chatId
              ? makeNode('div', { class: 'section invite-panel' },
                  makeNode('div', { class: 'label' }, '邀请成员'),
                  candidates.length > 0
                    ? makeNode('div', { class: 'actions wrap' },
                        ...candidates.map((item) => makeNode('button', {
                          class: 'btn tiny',
                          onclick: () => {
                            void addGroupMembers(contact.chatId, [item.chatId]).catch((error) => {
                              setStatus(`加入失败：${error.message}`)
                              render()
                            })
                          },
                        }, `+ ${item.name || item.chatId}`)))
                    : makeNode('div', { class: 'hint' }, '暂无可邀请成员（以后可以按 ID 邀请）'),
                )
              : null,
            makeNode('div', { class: 'actions' },
              makeNode('button', {
                class: 'btn',
                onclick: () => {
                  state.inviteOpen = state.inviteOpen === contact.chatId ? '' : contact.chatId
                  render()
                },
              }, state.inviteOpen === contact.chatId ? '收起邀请' : '邀请'),
            ),
          )
        })()]
      : []),
    // 显示开关：只影响渲染，不改消息本身，也不参与同步
    makeNode('div', { class: 'section' },
      makeNode('div', { class: 'label' }, '显示'),
      // 群聊不提供「正在输入」开关：群聊里本来就不显示
      contact.kind === 'group'
        ? null
        : makeNode('label', { class: 'check-row' },
            makeNode('input', {
              type: 'checkbox',
              ...(display.typing ? { checked: 'checked' } : {}),
              onchange: (event) => setChatDisplay(contact, 'typing', Boolean(event.target.checked)),
            }),
            makeNode('span', { text: '显示“正在输入”指示（…）' })),
      makeNode('label', { class: 'check-row' },
        makeNode('input', {
          type: 'checkbox',
          ...(display.avatars ? { checked: 'checked' } : {}),
          onchange: (event) => setChatDisplay(contact, 'avatars', Boolean(event.target.checked)),
        }),
        makeNode('span', { text: '气泡旁显示头像' })),
    ),
    makeNode('div', { class: 'section' },
      makeNode('div', { class: 'label' }, '缓存'),
      makeNode('div', { class: 'hint' }, `本机保存了 ${count} 条；往上滚更早的会从归档里读。`),
      makeNode('div', { class: 'hint' }, '只清本机的消息和归档，**不动文件库、动态、服务端漫游**。'),
      makeNode('div', { class: 'actions' },
        makeNode('button', {
          class: 'btn',
          onclick: async () => {
            const ok = await confirmDanger({
              title: '清空本对话缓存',
              message:
                `清空「${contact.name || contact.chatId}」的本机消息？\n\n` +
                `将删除本机保存的 ${count} 条，删除后本机无法恢复。\n` +
                '文件库、动态、服务端漫游都不受影响。',
              confirmText: '清空',
            })
            if (!ok) return
            await clearChatMessages(contact)
            setStatus('本对话缓存已清空')
            render()
          },
        }, '清空本对话缓存'),
      ),
    ),
    // 解散群聊：危险操作单独一栏放最下面
    ...(contact.kind === 'group'
      ? [makeNode('div', { class: 'section' },
          makeNode('div', { class: 'label' }, '解散群聊'),
          makeNode('div', { class: 'hint' }, '群会从所有人列表里消失；群里的消息按保留期自然过期，文件库不受影响。'),
          makeNode('div', { class: 'actions' },
            makeNode('button', {
              class: 'btn',
              onclick: async () => {
                const ok = await confirmDanger({
                  title: '解散群聊',
                  message: `解散「${contact.name || contact.chatId}」？\n\n群会从所有人列表里消失，群消息按保留期自然过期。`,
                })
                if (!ok) return
                void dissolveGroup(contact.chatId).catch((error) => {
                  setStatus(`解散失败：${error.message}`)
                  render()
                })
              },
            }, '解散群聊'),
          ),
        )]
      : []),
    makeNode('div', { class: 'status', text: state.status }),
  )
}

/** 建群页：群名 + 勾选要拉进来的 agent。 */
function renderGroupCreate() {
  const candidates = state.contacts.filter((item) => item.kind !== 'group')
  const nameInput = makeNode('input', { class: 'auth-input', placeholder: '群名（例如：三个臭皮匠）' })
  const boxes = candidates.map((contact) => ({
    contact,
    box: makeNode('input', { type: 'checkbox', value: contact.chatId }),
  }))
  el.view.append(
    makeNode('div', { class: 'section' },
      makeNode('div', { class: 'label' }, '群名'),
      nameInput,
      makeNode('div', { class: 'label' }, '拉哪些 agent 进来'),
      ...(boxes.length > 0
        ? boxes.map(({ contact, box }) =>
            makeNode('label', { class: 'check-row' },
              box,
              makeNode('span', { text: `${contact.name || contact.chatId}（${contact.chatId}）` })))
        : [makeNode('div', { class: 'hint' }, '还没有联系人，先去「私聊」建一个。')]),
      makeNode('div', { class: 'hint' }, '群号由中继分配（g 开头）；建好后再到 DSH 面板把群号接到会话。'),
      makeNode('div', { class: 'actions' },
        makeNode('button', {
          class: 'btn primary',
          onclick: async () => {
            const name = String(nameInput.value || '').trim()
            if (!name) {
              setStatus('群名不能为空')
              render()
              return
            }
            const members = boxes.filter((item) => item.box.checked).map((item) => item.contact.chatId)
            if (members.length === 0) {
              setStatus('至少选一个 agent')
              render()
              return
            }
            await createGroup(name, members)
          },
        }, '创建群聊'),
      ),
    ),
    makeNode('div', { class: 'status', text: state.status }),
  )
}

/** 建群：中继发群号，成员是已存在的 chatId。 */
async function createGroup(name, memberChatIds) {
  if (!state.relayAccount) {
    setStatus('先登录中继')
    render()
    return
  }
  try {
    const res = await fetch(`${state.server}/accounts/${encodeURIComponent(state.relayAccount)}/groups`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${state.token}` },
      body: JSON.stringify({ name, members: memberChatIds }),
    })
    const body = await res.json().catch(() => null)
    if (!res.ok || !body?.ok) throw new Error(body?.code ?? `HTTP ${res.status}`)
    await refreshRelayContacts()
    // 建完直接进这个群：刷新一次列表是为了拿到中继同步下来的群名和成员，
    // 但视图留在群里，否则用户刚建完就被弹回联系人页，以为失败了。
    const created = state.contacts.find((item) => item.chatId === body.groupId)
    if (created) {
      openChat(created)
      setStatus(`群已创建：${body.groupId}`)
      render()
      return
    }
    setStatus(`群已创建：${body.groupId}`)
    state.view = 'list'
    render()
  } catch (error) {
    setStatus(`创建失败：${error.message}`)
    render()
  }
}

// ── 网盘（协议 3）：网盘页 + 聊天入口 ───────────────────────────────
//
// 分工：core/drive/client.js 只管协议（URL/鉴权/分页/错误码），本区只管状态缓存与 DOM。
// 方案 §5 的硬约束：
//   · render() 只按 state.drive 缓存同步重建，**渲染路径里不发请求**（否则每次重绘都拉一次）；
//   · 列表游标分页：首屏 50 条，滚动到底部再拉下一页并**增量 append**，不重建整页；
//   · 聊天 picker 只在点「网盘文件」时加载，进聊天不预加载；
//   · 聊天附件「保存到网盘」= 普通确认 + /drive/import（服务端复制），不发消息、不上传字节；
//   · 协议 < 3 时隐藏网盘 tab，网盘页显示「中继未升级」空状态（未知时先放行）。
// 为什么错误提示统一走 driveErrorText：上传/移动/分享/保存到网盘的失败码同源，
// 分散写文案必然有地方漏翻成「操作失败」。

const DRIVE_PAGE_SIZE = 50
const DRIVE_UPLOAD_MAX_BYTES = 100 * 1024 * 1024

const drive = createDriveClient({
  getServer: () => state.server,
  getAccount: () => state.relayAccount,
  getToken: () => state.token,
})

// 网盘页当前挂着的节点（render 重建时整体换新；异步结果只更新这里的节点）
let drivePageNodes = null
/** 首屏加载代号：换目录/搜索时自增，旧请求回来直接丢弃（避免慢请求覆盖新目录） */
let driveLoadToken = 0
let driveStatusTimer = null
/** 动作菜单 / 聊天 + 菜单 / 各 picker 的根节点（同一时刻只允许一个） */
let driveMenuEl = null
let chatAttachMenuEl = null
let drivePickerEl = null
let driveFolderPickerEl = null
let driveContactPickerEl = null
/** 弹层 Promise 的 resolver：返回键/被新弹层顶掉时也要 resolve（否则 await 永远悬着） */
let driveFolderPickerResolve = null
let driveContactPickerResolve = null

/** 协议门禁：未知（0）先显示；只有确认 < 3 才隐藏「网盘」tab。 */
function driveTabSupported() {
  const protocol = Number(state.serverProtocol) || 0
  return protocol === 0 || protocol >= 3
}

/** 协议已知且 < 3：网盘页只放空状态，不发任何 drive 请求。 */
function driveProtocolBlocked() {
  const protocol = Number(state.serverProtocol) || 0
  return protocol > 0 && protocol < 3
}

/** 换账号/退出登录时清空网盘缓存（网盘按 accountId 隔离，不能串号）。 */
function driveResetCache() {
  state.drive = {
    loaded: false,
    loading: false,
    loadingMore: false,
    uploading: false,
    needsRefresh: true,
    folderId: null,
    path: [],
    folders: [],
    files: [],
    usage: { used: 0, quota: 0 },
    cursor: null,
    query: '',
    scrollTop: 0,
    status: '',
    error: '',
  }
  driveLoadToken += 1
  if (driveStatusTimer) {
    clearTimeout(driveStatusTimer)
    driveStatusTimer = null
  }
  if (state.tab === 'drive') render()
}

/** 网盘页是否正挂着（局部更新前判断，页面切走就别再动这些节点）。 */
function drivePageActive() {
  return state.tab === 'drive' && state.view === 'list' && Boolean(drivePageNodes?.root)
}

/**
 * 网盘页内提示（上传/删除结果）。
 * 只改状态行，**不触发整页 render**——否则上传进度会把搜索框/滚动位置冲掉。
 */
function driveSetStatus(text, autoClearMs = 6000) {
  const value = String(text ?? '')
  state.drive.status = value
  if (drivePageActive() && drivePageNodes?.status) drivePageNodes.status.textContent = value
  if (driveStatusTimer) {
    clearTimeout(driveStatusTimer)
    driveStatusTimer = null
  }
  if (value && autoClearMs > 0) {
    driveStatusTimer = setTimeout(() => {
      driveStatusTimer = null
      if (state.drive.status !== value) return
      state.drive.status = ''
      if (drivePageActive() && drivePageNodes?.status) drivePageNodes.status.textContent = ''
    }, autoClearMs)
  }
}

/**
 * 应用内输入弹窗（替代 window.prompt）。
 * 为什么不用原生：Android WebView 的 prompt 标题会显示 appassets 域名，观感差且无法定制。
 * @returns {Promise<string|null>} 确定返回文本，取消/点背景返回 null
 */
function promptText(message, defaultValue = '') {
  return new Promise((resolve) => {
    const overlay = makeNode('div', { class: 'prompt-overlay' })
    const input = makeNode('input', { class: 'prompt-input', type: 'text', value: String(defaultValue ?? '') })
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      overlay.remove()
      resolve(value)
    }
    const okBtn = makeNode('button', {
      class: 'btn primary',
      type: 'button',
      onclick: () => finish(String(input.value ?? '')),
    }, '确定')
    const cancelBtn = makeNode('button', {
      class: 'btn',
      type: 'button',
      onclick: () => finish(null),
    }, '取消')
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') finish(String(input.value ?? ''))
      else if (event.key === 'Escape') finish(null)
    })
    overlay.append(
      makeNode('div', { class: 'prompt-box' },
        makeNode('div', { class: 'prompt-title', text: message }),
        input,
        makeNode('div', { class: 'prompt-actions' }, cancelBtn, okBtn)),
    )
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) finish(null)
    })
    document.body.append(overlay)
    setTimeout(() => {
      try {
        input.focus()
        input.select()
      } catch {
        // 聚焦失败不影响弹窗可用
      }
    }, 0)
  })
}

/** 应用内普通确认（非 6 位数字）：删除文件/文件夹、保存到网盘用。返回 Promise<boolean>。 */
function confirmAction(message) {
  return new Promise((resolve) => {
    const overlay = makeNode('div', { class: 'prompt-overlay' })
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      overlay.remove()
      resolve(value)
    }
    const okBtn = makeNode('button', {
      class: 'btn primary',
      type: 'button',
      onclick: () => finish(true),
    }, '确定')
    const cancelBtn = makeNode('button', {
      class: 'btn',
      type: 'button',
      onclick: () => finish(false),
    }, '取消')
    overlay.append(
      makeNode('div', { class: 'prompt-box' },
        makeNode('div', { class: 'prompt-title', text: message }),
        makeNode('div', { class: 'prompt-actions' }, cancelBtn, okBtn)),
    )
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) finish(false)
    })
    document.body.append(overlay)
  })
}

function driveUsageLabel() {
  const usage = state.drive.usage || { used: 0, quota: 0 }
  const used = Number(usage.used) || 0
  const quota = Number(usage.quota) || 0
  // 首次加载完成前不显示 0 B/0 B（会被误读成"盘是空的"）
  if (quota <= 0 && used <= 0 && !state.drive.loaded) return ''
  return quota > 0 ? `已用 ${fmtSize(used)} / ${fmtSize(quota)}` : `已用 ${fmtSize(used)}`
}

/** 文件类型图标（与聊天附件卡片的 emoji 风格一致，不额外引图标库）。 */
function driveFileIcon(mime) {
  const value = String(mime || '')
  if (value.startsWith('image/')) return '🖼️'
  if (value.startsWith('audio/')) return '🎵'
  if (value.startsWith('video/')) return '🎬'
  if (value === 'application/pdf') return '📕'
  if (value.startsWith('text/')) return '📝'
  if (/zip|compressed|tar|rar|7z/i.test(value)) return '🗜️'
  return '📄'
}

function driveDateText(ms) {
  const value = Number(ms) || 0
  return value > 0 ? fmtTime(value) : ''
}

/** 文件夹行的文件数：中继带了 fileCount 才显示，没带就整行省略（不瞎猜 0）。 */
function driveFolderMeta(folder) {
  const count = Number(folder?.fileCount)
  return Number.isFinite(count) && count >= 0 ? `${count} 个文件` : ''
}

// ── 网盘页 ──────────────────────────────────────────────────────

/**
 * 网盘页（同步渲染，数据来自 state.drive 缓存）。
 *
 * 首次进入 / 切回 tab 时 needsRefresh=true → 异步拉第一页；异步回来后局部更新
 * 面包屑/列表/用量，不重建整页（搜索框焦点与滚动位置都不受影响）。
 */
function renderDrivePage() {
  const page = makeNode('div', { class: 'drive-page' })
  el.view.append(page)
  drivePageNodes = { root: page, usage: null, crumb: null, list: null, status: null, search: null }

  if (driveProtocolBlocked()) {
    page.append(
      makeNode('div', { class: 'drive-empty' },
        makeNode('div', { class: 'drive-empty-icon', text: '☁' }),
        makeNode('div', { class: 'empty', text: '中继未升级到协议 3' }),
        makeNode('div', { class: 'hint' }, '网盘需要中继 0.2.0（协议 3）及以上版本；升级中继后重新打开这个页面。')),
    )
    return
  }

  // 隐藏的文件选择器：必须挂在本页文档里，change 才会触发
  const uploadInput = makeNode('input', { type: 'file', multiple: 'true', class: 'file-picker' })
  uploadInput.addEventListener('change', () => {
    const files = Array.from(uploadInput.files ?? [])
    uploadInput.value = ''
    void driveUploadFiles(files)
  })
  const uploadBtn = makeNode('button', { class: 'btn primary', type: 'button', onclick: () => uploadInput.click() }, '上传')
  const newFolderBtn = makeNode('button', { class: 'btn', type: 'button', onclick: () => void driveCreateFolder() }, '新建文件夹')
  const usageNode = makeNode('span', { class: 'drive-usage', text: '' })
  const toolbar = makeNode('div', { class: 'drive-toolbar' }, uploadBtn, newFolderBtn, usageNode)
  const crumb = makeNode('div', { class: 'drive-crumb' })
  const searchInput = makeNode('input', {
    type: 'search',
    class: 'drive-search',
    placeholder: '搜索网盘文件',
    value: state.drive.query,
  })
  let searchTimer = null
  searchInput.addEventListener('input', () => {
    if (searchTimer) clearTimeout(searchTimer)
    const value = String(searchInput.value ?? '')
    searchTimer = setTimeout(() => {
      searchTimer = null
      if (!drivePageActive()) return
      state.drive.query = value.trim()
      void driveLoadFirstPage({ resetScroll: true })
    }, 300)
  })
  const list = makeNode('div', { class: 'drive-list' })
  const status = makeNode('div', { class: 'status drive-status', text: state.drive.status })
  page.append(toolbar, crumb, makeNode('div', { class: 'drive-search-row' }, searchInput), list, status, uploadInput)
  drivePageNodes.usage = usageNode
  drivePageNodes.crumb = crumb
  drivePageNodes.list = list
  drivePageNodes.status = status
  drivePageNodes.search = searchInput
  driveRenderChrome()
  // 恢复重建前的滚动位置（render 开头记下的），避免整页重建把列表弹回顶部
  try {
    el.view.scrollTop = Number(state.drive.scrollTop) || 0
  } catch {
    // 老内核/异常布局拿不到滚动位置不影响页面
  }
  driveEnsureLoaded()
}

/** 进入页面后的加载决策：tab 切换/登录切换后强制刷新，其余复用缓存。 */
function driveEnsureLoaded() {
  if (driveProtocolBlocked()) return
  const view = state.drive
  if (view.needsRefresh) {
    view.needsRefresh = false
    // 刷新但保留滚动位置：切回 tab 不该把列表弹回顶部
    void driveLoadFirstPage({ resetScroll: false })
    return
  }
  // error 时不自动重试（失败页有「重试」按钮），否则每次外部 render 都会再打一次请求
  if (!view.loaded && !view.loading && !view.error) void driveLoadFirstPage({ resetScroll: false })
}

/** 用量 + 面包屑 + 列表一起按缓存刷新（网盘页节点在时才动）。 */
function driveRenderChrome() {
  if (!drivePageNodes?.root) return
  if (drivePageNodes.usage) drivePageNodes.usage.textContent = driveUsageLabel()
  driveRenderCrumb()
  driveRenderList()
}

/** 面包屑：全部文件 › 文件夹 …（只有点击祖先/根才导航，当前层不可点）。 */
function driveRenderCrumb() {
  const nodes = drivePageNodes
  if (!nodes?.crumb) return
  const parts = []
  const rootBtn = makeNode('button', { class: 'drive-crumb-item', type: 'button' }, '全部文件')
  rootBtn.addEventListener('click', () => {
    if (state.drive.folderId !== null || state.drive.path.length > 0) driveOpenPath(-1)
  })
  parts.push(rootBtn)
  state.drive.path.forEach((folder, index) => {
    parts.push(makeNode('span', { class: 'drive-crumb-sep', text: '›' }))
    const btn = makeNode('button', {
      class: index === state.drive.path.length - 1 ? 'drive-crumb-item current' : 'drive-crumb-item',
      type: 'button',
      text: folder.name || '文件夹',
    })
    if (index < state.drive.path.length - 1) btn.addEventListener('click', () => driveOpenPath(index))
    parts.push(btn)
  })
  nodes.crumb.replaceChildren(...parts)
}

/** 列表：文件夹在前、文件在后；空状态区分「根目录空 / 文件夹空 / 搜索无结果」。 */
function driveRenderList() {
  const nodes = drivePageNodes
  if (!nodes?.list) return
  const view = state.drive
  nodes.list.replaceChildren()
  if (view.loading && !view.loaded) {
    nodes.list.append(makeNode('div', { class: 'drive-loading', text: '加载中…' }))
    return
  }
  if (view.error) {
    const retry = makeNode('button', {
      class: 'btn tiny',
      type: 'button',
      onclick: () => void driveLoadFirstPage({ resetScroll: true }),
    }, '重试')
    nodes.list.append(makeNode('div', { class: 'drive-error' },
      makeNode('div', { class: 'hint', text: view.error }), retry))
    return
  }
  if (view.folders.length === 0 && view.files.length === 0) {
    nodes.list.append(driveEmptyNode())
    return
  }
  for (const folder of view.folders) nodes.list.append(driveFolderRow(folder))
  for (const file of view.files) nodes.list.append(driveFileRow(file))
  driveSyncMoreHint()
  if (view.loadingMore) nodes.list.append(makeNode('div', { class: 'drive-loading', text: '加载中…' }))
}

function driveEmptyNode() {
  const view = state.drive
  const inFolder = view.path.length > 0
  const text = view.query
    ? `没有找到「${view.query}」相关的文件`
    : inFolder
      ? '这个文件夹还是空的'
      : '网盘还是空的，点上方「上传」存点文件吧'
  return makeNode('div', { class: 'drive-empty' },
    makeNode('div', { class: 'drive-empty-icon', text: view.query ? '🔍' : '☁' }),
    makeNode('div', { class: 'empty', text }))
}

/** 「上滑加载更多」占位：有 nextCursor 才出现（滚动监听在文件末尾统一注册）。 */
function driveSyncMoreHint() {
  const nodes = drivePageNodes
  if (!nodes?.list) return
  for (const node of nodes.list.querySelectorAll('.drive-more')) node.remove()
  const view = state.drive
  if (view.cursor && view.loaded && !view.error) {
    nodes.list.append(makeNode('div', { class: 'drive-more', text: '上滑加载更多' }))
  }
}

function driveFolderRow(folder) {
  const dots = makeNode('button', { class: 'drive-dots', type: 'button', title: '更多', 'aria-label': '更多操作' }, '⋮')
  const meta = driveFolderMeta(folder)
  const row = makeNode('div', { class: 'drive-row drive-folder' },
    makeNode('div', { class: 'drive-icon', text: '📁' }),
    makeNode('div', { class: 'drive-main' },
      makeNode('div', { class: 'drive-name', text: folder.name || '未命名文件夹' }),
      meta ? makeNode('div', { class: 'drive-meta', text: meta }) : null),
    dots)
  row.addEventListener('click', (event) => {
    if (event?.target === dots) return
    driveEnterFolder(folder)
  })
  dots.addEventListener('click', (event) => {
    event?.stopPropagation?.()
    openDriveActionMenu(dots, driveFolderMenuItems(folder))
  })
  return row
}

function driveFileRow(file) {
  const dots = makeNode('button', { class: 'drive-dots', type: 'button', title: '更多', 'aria-label': '更多操作' }, '⋮')
  const meta = [fmtSize(file.size), driveDateText(file.updatedAt || file.createdAt)].filter(Boolean).join(' · ')
  const row = makeNode('div', { class: 'drive-row drive-file' },
    makeNode('div', { class: 'drive-icon', text: driveFileIcon(file.mime) }),
    makeNode('div', { class: 'drive-main' },
      makeNode('div', { class: 'drive-name', text: file.name || '未命名文件' }),
      makeNode('div', { class: 'drive-meta', text: meta })),
    dots)
  // 点行 = 打开操作菜单（移动端 ⋮ 太小；桌面端右键菜单在聊天附件里，不在这里）
  row.addEventListener('click', () => openDriveActionMenu(dots, driveFileMenuItems(file)))
  dots.addEventListener('click', (event) => {
    event?.stopPropagation?.()
    openDriveActionMenu(dots, driveFileMenuItems(file))
  })
  return row
}

// ── 网盘页：导航 / 分页 ─────────────────────────────────────────

/** 进入子文件夹（drill down）：清掉搜索词，重新拉这一层。 */
function driveEnterFolder(folder) {
  const view = state.drive
  view.path = [...view.path, { id: folder.id, name: folder.name || '文件夹' }]
  view.folderId = folder.id
  view.query = ''
  if (drivePageNodes?.search) drivePageNodes.search.value = ''
  void driveLoadFirstPage({ resetScroll: true })
}

/** 面包屑跳转：index = -1 表示根，否则跳到 path[index] 这一层。 */
function driveOpenPath(index) {
  const view = state.drive
  if (index < 0) {
    view.path = []
    view.folderId = null
  } else {
    view.path = view.path.slice(0, index + 1)
    view.folderId = view.path[index]?.id ?? null
  }
  view.query = ''
  if (drivePageNodes?.search) drivePageNodes.search.value = ''
  void driveLoadFirstPage({ resetScroll: true })
}

/**
 * 拉当前层第一页（重置列表）。
 *
 * @param {{ resetScroll?: boolean }} [options] 换目录/搜索时滚回顶部
 */
async function driveLoadFirstPage({ resetScroll = false } = {}) {
  if (driveProtocolBlocked()) return
  const view = state.drive
  const token = ++driveLoadToken
  view.loading = true
  view.error = ''
  driveRenderList()
  try {
    const page = await drive.list({ folderId: view.folderId, query: view.query, limit: DRIVE_PAGE_SIZE })
    if (token !== driveLoadToken) return
    view.loading = false
    view.loaded = true
    view.folders = page.folders
    view.files = page.files
    view.usage = page.usage
    view.cursor = page.nextCursor
    driveRenderChrome()
    if (resetScroll) {
      state.drive.scrollTop = 0
      el.view.scrollTop = 0
    }
  } catch (error) {
    if (token !== driveLoadToken) return
    view.loading = false
    view.error = `网盘加载失败：${driveErrorText(error)}`
    driveRenderList()
  }
}

/**
 * 滚动到底部加载下一页：增量 append 新行，不清空已有列表。
 *
 * 去重按 id（服务端翻页期间有新增文件时可能重复出现）；游标只在请求成功后推进。
 */
async function driveLoadMore() {
  if (driveProtocolBlocked()) return
  const view = state.drive
  if (!view.cursor || view.loading || view.loadingMore || view.error) return
  const nodes = drivePageNodes
  view.loadingMore = true
  const loadingNode = makeNode('div', { class: 'drive-loading', text: '加载更多…' })
  if (nodes?.list) nodes.list.append(loadingNode)
  try {
    const page = await drive.list({
      folderId: view.folderId,
      query: view.query,
      cursor: view.cursor,
      limit: DRIVE_PAGE_SIZE,
    })
    view.loadingMore = false
    view.cursor = page.nextCursor
    view.usage = page.usage
    const knownFolders = new Set(view.folders.map((folder) => folder.id))
    const newFolders = page.folders.filter((folder) => !knownFolders.has(folder.id))
    const knownFiles = new Set(view.files.map((file) => file.id))
    const newFiles = page.files.filter((file) => !knownFiles.has(file.id))
    view.folders.push(...newFolders)
    view.files.push(...newFiles)
    loadingNode.remove()
    if (nodes && drivePageNodes === nodes) {
      if (drivePageNodes.usage) drivePageNodes.usage.textContent = driveUsageLabel()
      for (const folder of newFolders) nodes.list.append(driveFolderRow(folder))
      for (const file of newFiles) nodes.list.append(driveFileRow(file))
      driveSyncMoreHint()
    } else {
      driveRenderChrome()
    }
  } catch (error) {
    view.loadingMore = false
    loadingNode.remove()
    driveSetStatus(`加载更多失败：${driveErrorText(error)}`)
  }
}

// ── 网盘页：动作菜单 ────────────────────────────────────────────

function closeDriveActionMenu() {
  if (!driveMenuEl) return false
  driveMenuEl.remove()
  driveMenuEl = null
  return true
}

/**
 * 小动作菜单（⋮ 弹出）：半透明背景 + 贴着按钮定位的白色菜单。
 * 用独立根节点而不是 document 监听：背景点击即关，返回键也能关（见 __podBack）。
 */
function openDriveActionMenu(anchor, items) {
  closeDriveActionMenu()
  const backdrop = makeNode('div', { class: 'drive-menu-backdrop' })
  const panel = makeNode('div', { class: 'drive-menu', role: 'menu' })
  backdrop.addEventListener('click', () => closeDriveActionMenu())
  panel.addEventListener('click', (event) => event?.stopPropagation?.())
  for (const item of Array.isArray(items) ? items : []) {
    const btn = makeNode('button', {
      class: item.danger ? 'drive-menu-item danger' : 'drive-menu-item',
      type: 'button',
      role: 'menuitem',
    }, makeNode('span', { text: String(item.label ?? '') }))
    btn.addEventListener('click', (event) => {
      event?.stopPropagation?.()
      closeDriveActionMenu()
      try {
        item.run()
      } catch (error) {
        driveSetStatus(driveErrorText(error))
      }
    })
    panel.append(btn)
  }
  const root = makeNode('div', { class: 'drive-menu-root' }, backdrop, panel)
  document.body.append(root)
  driveMenuEl = root
  // 定位：优先贴按钮右下；越界翻到上方/左侧（窄屏也点得到）
  try {
    const rect = typeof anchor?.getBoundingClientRect === 'function' ? anchor.getBoundingClientRect() : null
    const width = 172
    const height = Math.max(44, panel.getBoundingClientRect?.().height || (items.length * 42 + 8))
    const vw = Number(window.innerWidth) || 0
    const vh = Number(window.innerHeight) || 0
    let left = rect ? rect.right - width : 12
    if (vw > 0) left = Math.min(Math.max(8, left), vw - width - 8)
    let top = rect ? rect.bottom + 6 : 60
    if (vh > 0 && rect && top + height > vh - 8) top = Math.max(8, rect.top - height - 6)
    panel.style.left = `${Math.round(left)}px`
    panel.style.top = `${Math.round(top)}px`
  } catch {
    // 定位失败也不影响菜单可用（退化为左上角）
  }
}

function driveFileMenuItems(file) {
  return [
    { label: '下载', run: () => driveDownloadFile(file) },
    { label: '重命名', run: () => void driveRenameFile(file) },
    { label: '移动', run: () => void driveMoveFile(file) },
    { label: '分享', run: () => void driveShareFile(file) },
    { label: '删除', danger: true, run: () => void driveDeleteFile(file) },
  ]
}

function driveFolderMenuItems(folder) {
  return [
    { label: '重命名', run: () => void driveRenameFolder(folder) },
    { label: '移动', run: () => void driveMoveFolder(folder) },
    { label: '清空文件夹', danger: true, run: () => void driveClearFolder(folder) },
    { label: '删除文件夹', danger: true, run: () => void driveDeleteFolder(folder) },
  ]
}

// ── 网盘页：文件/文件夹动作 ─────────────────────────────────────

/** 下载：桌面壳走系统下载器，网页版用临时 <a download>（token 在 URL 查询参数里）。 */
function driveDownloadFile(file) {
  const name = file.name || 'file'
  const url = drive.downloadUrl(file.id)
  const native = nativeFs()
  if (native?.downloadFile) {
    try {
      native.downloadFile(url, name, file.mime || '')
      driveSetStatus(`已开始下载：${name}（在系统下载里查看）`)
      return
    } catch {
      // 掉到浏览器下载兜底
    }
  }
  const link = makeNode('a', { href: url, download: name })
  link.style.display = 'none'
  document.body.append(link)
  link.click()
  link.remove()
  driveSetStatus(`已开始下载：${name}`)
}

async function driveRenameFile(file) {
  const next = await promptText('重命名文件', file.name || '')
  if (next === null) return
  const name = next.trim()
  if (!name || name === file.name) return
  try {
    await drive.updateFile(file.id, { name })
    driveSetStatus('已重命名')
    await driveLoadFirstPage()
  } catch (error) {
    driveSetStatus(`重命名失败：${driveErrorText(error)}`)
  }
}

async function driveRenameFolder(folder) {
  const next = await promptText('重命名文件夹', folder.name || '')
  if (next === null) return
  const name = next.trim()
  if (!name || name === folder.name) return
  try {
    await drive.updateFolder(folder.id, { name })
    driveSetStatus('已重命名')
    await driveLoadFirstPage()
  } catch (error) {
    driveSetStatus(`重命名失败：${driveErrorText(error)}`)
  }
}

async function driveMoveFile(file) {
  const target = await drivePickFolder({ title: `移动「${file.name || '文件'}」到` })
  if (target === undefined) return
  try {
    await drive.updateFile(file.id, { folderId: target })
    driveSetStatus('已移动')
    await driveLoadFirstPage()
  } catch (error) {
    driveSetStatus(`移动失败：${driveErrorText(error)}`)
  }
}

async function driveMoveFolder(folder) {
  const target = await drivePickFolder({ title: `移动「${folder.name || '文件夹'}」到`, excludeId: folder.id })
  if (target === undefined) return
  try {
    await drive.updateFolder(folder.id, { parentId: target })
    driveSetStatus('已移动')
    await driveLoadFirstPage()
  } catch (error) {
    driveSetStatus(`移动失败：${driveErrorText(error)}`)
  }
}

/** 删除文件：普通确认（不是 6 位数字；6 位只留给「清空文件夹」）。 */
async function driveDeleteFile(file) {
  const name = file.name || '文件'
  if (!(await confirmAction(`删除文件「${name}」？\n\n删除后，聊天里分享过这个文件的消息会显示“文件已删除”。`))) return
  try {
    await drive.deleteFile(file.id)
    driveSetStatus('已删除')
    await driveLoadFirstPage()
  } catch (error) {
    driveSetStatus(`删除失败：${driveErrorText(error)}`)
  }
}

/** 删除文件夹：默认只删文件夹，里面的文件移到根目录（中继默认 move 语义）。 */
async function driveDeleteFolder(folder) {
  const name = folder.name || '文件夹'
  if (!(await confirmAction(`删除文件夹「${name}」？\n\n文件夹里的文件会移到根目录，不会删除。`))) return
  try {
    await drive.deleteFolder(folder.id)
    driveSetStatus('文件夹已删除')
    await driveLoadFirstPage()
  } catch (error) {
    driveSetStatus(`删除失败：${driveErrorText(error)}`)
  }
}

/** 清空文件夹：连文件一起永久删除，用 6 位数字确认（与清空缓存同一套范式）。 */
async function driveClearFolder(folder) {
  const name = folder.name || '文件夹'
  const ok = await confirmDanger({
    title: '清空文件夹',
    message: `清空「${name}」？\n\n文件夹里的文件会被永久删除（不是移到根目录），删除后无法恢复。\n已分享到聊天里的这些文件会显示“文件已删除”。`,
    confirmText: '清空',
  })
  if (!ok) return
  try {
    await drive.deleteFolder(folder.id, { purge: true })
    driveSetStatus('文件夹已清空')
    await driveLoadFirstPage()
  } catch (error) {
    driveSetStatus(`清空失败：${driveErrorText(error)}`)
  }
}

/**
 * 分享到私聊/群：选会话 → 发一条**只带网盘文件 id 引用**的消息（不产生副本、不上传字节）。
 *
 * sendText 以 activeContact() 为目标，所以这里临时切到目标会话发送，发完恢复原会话；
 * 消息进入目标会话后，接收方点卡片走 /files/:id（中继先查缓冲再查网盘）。
 */
async function driveShareFile(file) {
  if (state.contacts.length === 0) {
    driveSetStatus('还没有联系人或群，先去「消息」里建一个')
    return
  }
  const contact = await drivePickContact({ title: `分享「${file.name || '文件'}」到` })
  if (!contact) return
  const previousChatId = state.activeChatId
  const previousSeq = state.seq
  const previousDraft = state.draft
  state.activeChatId = contact.chatId
  state.seq = Number(contact.seq) || 0
  state.draft = contact.draft ?? ''
  try {
    await sendText('', [{
      id: file.id,
      name: file.name || '文件',
      size: Number(file.size) || 0,
      mime: file.mime || 'application/octet-stream',
    }])
    driveSetStatus(`已分享给「${contact.name || contact.chatId}」`)
  } catch (error) {
    driveSetStatus(`分享失败：${error?.message ?? driveErrorText(error)}`)
  } finally {
    state.activeChatId = previousChatId
    state.seq = previousSeq
    state.draft = previousDraft
  }
}

// ── 网盘页：上传 / 新建 ────────────────────────────────────────

/**
 * 上传本地文件到当前文件夹：**串行** await（并发大文件会把手机流量/内存打满）。
 * 失败逐个报（不中断后面的文件）；完成后刷新当前列表看新文件。
 * 进度只有「第几个/共几个」——fetch 上传没有跨浏览器可靠的上传百分比。
 */
async function driveUploadFiles(fileList) {
  if (driveProtocolBlocked()) return
  if (!state.token) {
    driveSetStatus('尚未登录')
    return
  }
  const files = Array.from(fileList ?? [])
  if (files.length === 0) return
  if (state.drive.uploading) {
    driveSetStatus('还有文件在上传，稍等')
    return
  }
  state.drive.uploading = true
  const folderId = state.drive.folderId
  let done = 0
  let failed = 0
  let lastError = ''
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index]
    if (Number(file.size) > DRIVE_UPLOAD_MAX_BYTES) {
      failed += 1
      lastError = `${file.name} 超过 100 MB 上限`
      driveSetStatus(`上传失败（${file.name}）：超过 100 MB 上限`)
      continue
    }
    driveSetStatus(`上传中 ${index + 1}/${files.length}：${file.name}`, 0)
    try {
      await drive.upload({ blob: file, name: file.name, mime: file.type || '', folderId })
      done += 1
    } catch (error) {
      failed += 1
      lastError = `${file.name}：${driveErrorText(error)}`
      driveSetStatus(`上传失败（${file.name}）：${driveErrorText(error)}`)
    }
  }
  state.drive.uploading = false
  if (done > 0) await driveLoadFirstPage()
  if (failed === 0) driveSetStatus(`已上传 ${done} 个文件`)
  else if (done === 0) driveSetStatus(`上传失败：${lastError}`)
  else driveSetStatus(`已上传 ${done} 个，失败 ${failed} 个（${lastError}）`)
}

async function driveCreateFolder() {
  if (driveProtocolBlocked()) return
  const next = await promptText('新建文件夹', '')
  if (next === null) return
  const name = next.trim()
  if (!name) {
    driveSetStatus('文件夹名不能为空')
    return
  }
  try {
    await drive.createFolder(name, state.drive.folderId)
    driveSetStatus('已新建文件夹')
    await driveLoadFirstPage()
  } catch (error) {
    driveSetStatus(`新建失败：${driveErrorText(error)}`)
  }
}

// ── 文件夹选择弹窗（移动目标 / 分享对象）──────────────────────────

function closeDriveFolderPicker() {
  const overlay = driveFolderPickerEl
  if (!overlay) return false
  driveFolderPickerEl = null
  overlay.remove()
  const resolve = driveFolderPickerResolve
  driveFolderPickerResolve = null
  if (typeof resolve === 'function') resolve(undefined)
  return true
}

/**
 * 移动目标的文件夹选择器。
 *
 * 简化版：可以逐层进入（面包屑返回），底部「移到这里」= 当前层；根目录 = 「移到根目录」。
 * @returns {Promise<string|null|undefined>} 文件夹 id / null（根）/ undefined（取消）
 */
function drivePickFolder({ title = '选择文件夹', excludeId = '' } = {}) {
  return new Promise((resolve) => {
    closeDriveFolderPicker()
    const overlay = makeNode('div', { class: 'drive-sheet-overlay' })
    const card = makeNode('div', { class: 'drive-sheet' })
    const titleNode = makeNode('div', { class: 'drive-sheet-title', text: title })
    const closeBtn = makeNode('button', { class: 'drive-sheet-close', type: 'button', text: '×', title: '关闭' })
    const crumb = makeNode('div', { class: 'drive-sheet-crumb' })
    const list = makeNode('div', { class: 'drive-sheet-list' })
    const cancelBtn = makeNode('button', { class: 'btn', type: 'button' }, '取消')
    const pickBtn = makeNode('button', { class: 'btn primary', type: 'button' }, '移到这里')
    const foot = makeNode('div', { class: 'drive-sheet-foot' }, cancelBtn, pickBtn)
    card.append(makeNode('div', { class: 'drive-sheet-head' }, titleNode, closeBtn), crumb, list, foot)
    overlay.append(card)
    document.body.append(overlay)
    driveFolderPickerEl = overlay
    driveFolderPickerResolve = resolve

    let levelId = null
    let levelPath = []
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      driveFolderPickerEl = null
      driveFolderPickerResolve = null
      overlay.remove()
      resolve(value)
    }
    const renderCrumb = () => {
      crumb.replaceChildren()
      const rootBtn = makeNode('button', { class: 'drive-crumb-item', type: 'button' }, '全部文件')
      rootBtn.addEventListener('click', () => {
        levelId = null
        levelPath = []
        void loadLevel()
      })
      crumb.append(rootBtn)
      levelPath.forEach((folder, index) => {
        const btn = makeNode('button', { class: 'drive-crumb-item', type: 'button', text: folder.name || '文件夹' })
        btn.addEventListener('click', () => {
          levelPath = levelPath.slice(0, index + 1)
          levelId = folder.id
          void loadLevel()
        })
        crumb.append(makeNode('span', { class: 'drive-crumb-sep', text: '›' }), btn)
      })
      const current = levelPath[levelPath.length - 1]
      pickBtn.textContent = current ? `移到「${current.name || '文件夹'}」` : '移到根目录'
    }
    const loadLevel = async () => {
      renderCrumb()
      list.replaceChildren(makeNode('div', { class: 'drive-loading', text: '加载中…' }))
      try {
        const page = await drive.list({ folderId: levelId, limit: DRIVE_PAGE_SIZE })
        if (driveFolderPickerEl !== overlay) return
        list.replaceChildren()
        const folders = page.folders.filter((folder) => folder.id !== excludeId)
        if (folders.length === 0) list.append(makeNode('div', { class: 'hint', text: '这一层没有子文件夹' }))
        for (const folder of folders) {
          const row = makeNode('div', { class: 'drive-picker-row drive-picker-folder' },
            makeNode('div', { class: 'drive-icon', text: '📁' }),
            makeNode('div', { class: 'drive-picker-name', text: folder.name || '文件夹' }),
            makeNode('div', { class: 'chev', text: '›' }))
          row.addEventListener('click', () => {
            levelId = folder.id
            levelPath = [...levelPath, folder]
            void loadLevel()
          })
          list.append(row)
        }
      } catch (error) {
        if (driveFolderPickerEl !== overlay) return
        list.replaceChildren(makeNode('div', { class: 'hint', text: `读取失败：${driveErrorText(error)}` }))
      }
    }
    cancelBtn.addEventListener('click', () => finish(undefined))
    closeBtn.addEventListener('click', () => finish(undefined))
    overlay.addEventListener('click', () => finish(undefined))
    card.addEventListener('click', (event) => event?.stopPropagation?.())
    pickBtn.addEventListener('click', () => finish(levelId))
    void loadLevel()
  })
}

function closeDriveContactPicker() {
  const overlay = driveContactPickerEl
  if (!overlay) return false
  driveContactPickerEl = null
  overlay.remove()
  const resolve = driveContactPickerResolve
  driveContactPickerResolve = null
  if (typeof resolve === 'function') resolve(null)
  return true
}

/** 分享对象选择：列出全部联系人与群（单选）。取消返回 null。 */
function drivePickContact({ title = '分享到' } = {}) {
  return new Promise((resolve) => {
    closeDriveContactPicker()
    const overlay = makeNode('div', { class: 'drive-sheet-overlay' })
    const card = makeNode('div', { class: 'drive-sheet' })
    const titleNode = makeNode('div', { class: 'drive-sheet-title', text: title })
    const closeBtn = makeNode('button', { class: 'drive-sheet-close', type: 'button', text: '×', title: '关闭' })
    const list = makeNode('div', { class: 'drive-sheet-list' })
    const cancelBtn = makeNode('button', { class: 'btn', type: 'button' }, '取消')
    const foot = makeNode('div', { class: 'drive-sheet-foot' }, cancelBtn)
    card.append(makeNode('div', { class: 'drive-sheet-head' }, titleNode, closeBtn), list, foot)
    overlay.append(card)
    document.body.append(overlay)
    driveContactPickerEl = overlay
    driveContactPickerResolve = resolve
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      driveContactPickerEl = null
      driveContactPickerResolve = null
      overlay.remove()
      resolve(value)
    }
    for (const contact of state.contacts) {
      const row = makeNode('div', { class: 'drive-picker-row' },
        avatarNode(contact.avatar || '', contact.name || 'agent', 'row'),
        makeNode('div', { class: 'drive-picker-main' },
          makeNode('div', { class: 'drive-picker-name', text: contact.name || contact.chatId }),
          makeNode('div', { class: 'drive-meta', text: contact.kind === 'group' ? `群 · ${contact.chatId}` : `私聊 · ${contact.chatId}` })))
      row.addEventListener('click', () => finish(contact))
      list.append(row)
    }
    if (state.contacts.length === 0) list.append(makeNode('div', { class: 'hint', text: '还没有联系人或群' }))
    cancelBtn.addEventListener('click', () => finish(null))
    closeBtn.addEventListener('click', () => finish(null))
    overlay.addEventListener('click', () => finish(null))
    card.addEventListener('click', (event) => event?.stopPropagation?.())
  })
}

// ── 聊天：+ 菜单与网盘 picker ─────────────────────────────────

function closeChatAttachMenu() {
  if (!chatAttachMenuEl) return false
  chatAttachMenuEl.remove()
  chatAttachMenuEl = null
  return true
}

/**
 * 输入栏 `+` 的底部动作面板：本地文件（原有行为）+ 网盘文件（新增，点开才加载索引）。
 * 不改 chat-view：它的 onPickFile 回调被指向这里即可。
 */
function openChatAttachMenu() {
  closeChatAttachMenu()
  const overlay = makeNode('div', { class: 'action-sheet-overlay' })
  const sheet = makeNode('div', { class: 'action-sheet' })
  const titleNode = makeNode('div', { class: 'action-sheet-title', text: '发送' })
  const fileBtn = makeNode('button', { class: 'action-sheet-item', type: 'button' },
    iconNode('plus'), makeNode('span', { text: '发送文件' }))
  const driveBtn = makeNode('button', { class: 'action-sheet-item', type: 'button' },
    iconNode('cloud'), makeNode('span', { text: '网盘文件' }))
  const cancelBtn = makeNode('button', { class: 'action-sheet-cancel', type: 'button' }, '取消')
  fileBtn.addEventListener('click', (event) => {
    event?.stopPropagation?.()
    closeChatAttachMenu()
    getFilePicker().click()
  })
  driveBtn.addEventListener('click', (event) => {
    event?.stopPropagation?.()
    closeChatAttachMenu()
    openDrivePicker()
  })
  cancelBtn.addEventListener('click', () => closeChatAttachMenu())
  overlay.addEventListener('click', () => closeChatAttachMenu())
  sheet.addEventListener('click', (event) => event?.stopPropagation?.())
  sheet.append(titleNode, fileBtn, driveBtn, cancelBtn)
  overlay.append(sheet)
  document.body.append(overlay)
  chatAttachMenuEl = overlay
}

function closeDrivePicker() {
  if (!drivePickerEl) return false
  drivePickerEl.remove()
  drivePickerEl = null
  return true
}

/**
 * 聊天里的网盘 picker：**只在点「网盘文件」时才调用**（严禁进聊天就预加载）。
 *
 * 面包屑下钻 + 搜索 + 游标分页 + 多选；点「发送(n)」只发 file id 引用，不上传字节。
 * 取消/关闭即停止后续加载（所有异步回调都先判断 overlay 是否还挂着）。
 */
function openDrivePicker() {
  closeDrivePicker()
  if (driveProtocolBlocked()) {
    setStatus('中继未升级到协议 3，网盘暂不可用')
    return
  }
  const picked = new Map()
  let folderId = null
  let folderPath = []
  let query = ''
  let cursor = null
  let loading = false
  let loadToken = 0
  /** 加载途中又改了搜索词/换了目录：这次返回后补一次 reset，别把旧结果当新查询 */
  let pendingReset = false

  const overlay = makeNode('div', { class: 'drive-picker-overlay' })
  const card = makeNode('div', { class: 'drive-picker' })
  const titleNode = makeNode('div', { class: 'picker-title', text: '选择网盘文件' })
  const closeBtn = makeNode('button', { class: 'picker-close', type: 'button', text: '×', title: '关闭' })
  const crumb = makeNode('div', { class: 'picker-crumb' })
  const searchInput = makeNode('input', { type: 'search', class: 'drive-search', placeholder: '搜索网盘文件' })
  const list = makeNode('div', { class: 'picker-list' })
  const footCount = makeNode('span', { class: 'hint', text: '' })
  const sendBtn = makeNode('button', { class: 'btn primary', type: 'button' }, '发送')
  const cancelBtn = makeNode('button', { class: 'btn', type: 'button' }, '取消')
  const foot = makeNode('div', { class: 'picker-foot' },
    footCount,
    makeNode('div', { class: 'picker-foot-actions' }, cancelBtn, sendBtn))
  card.append(
    makeNode('div', { class: 'picker-head' },
      makeNode('span', { class: 'picker-icon' }, iconNode('cloud', 20)),
      titleNode,
      closeBtn),
    crumb,
    makeNode('div', { class: 'picker-search' }, searchInput),
    list,
    foot,
  )
  overlay.append(card)
  document.body.append(overlay)
  drivePickerEl = overlay

  const isOpen = () => drivePickerEl === overlay

  const syncFoot = () => {
    const count = picked.size
    sendBtn.disabled = count === 0
    sendBtn.textContent = count > 0 ? `发送(${count})` : '发送'
    footCount.textContent = count > 0 ? `已选 ${count} 个` : ''
  }

  const renderCrumb = () => {
    crumb.replaceChildren()
    const rootBtn = makeNode('button', { class: 'drive-crumb-item', type: 'button' }, '全部文件')
    rootBtn.addEventListener('click', () => {
      if (folderId === null && folderPath.length === 0) return
      folderId = null
      folderPath = []
      query = ''
      searchInput.value = ''
      void loadPage(true)
    })
    crumb.append(rootBtn)
    folderPath.forEach((folder, index) => {
      const btn = makeNode('button', {
        class: index === folderPath.length - 1 ? 'drive-crumb-item current' : 'drive-crumb-item',
        type: 'button',
        text: folder.name || '文件夹',
      })
      if (index < folderPath.length - 1) {
        btn.addEventListener('click', () => {
          folderPath = folderPath.slice(0, index + 1)
          folderId = folder.id
          query = ''
          searchInput.value = ''
          void loadPage(true)
        })
      }
      crumb.append(makeNode('span', { class: 'drive-crumb-sep', text: '›' }), btn)
    })
  }

  const fileRow = (file) => {
    const selected = picked.has(file.id)
    const mark = makeNode('div', { class: selected ? 'drive-pick-mark on' : 'drive-pick-mark', text: selected ? '✓' : '' })
    const row = makeNode('div', { class: selected ? 'drive-picker-row drive-picker-file on' : 'drive-picker-row drive-picker-file' },
      makeNode('div', { class: 'drive-icon', text: driveFileIcon(file.mime) }),
      makeNode('div', { class: 'drive-picker-main' },
        makeNode('div', { class: 'drive-picker-name', text: file.name || '未命名文件' }),
        makeNode('div', { class: 'drive-meta', text: `${fmtSize(file.size)}${driveDateText(file.updatedAt || file.createdAt) ? ` · ${driveDateText(file.updatedAt || file.createdAt)}` : ''}` })),
      mark)
    row.addEventListener('click', () => {
      if (picked.has(file.id)) picked.delete(file.id)
      else picked.set(file.id, file)
      const nowSelected = picked.has(file.id)
      row.classList.toggle('on', nowSelected)
      mark.classList.toggle('on', nowSelected)
      mark.textContent = nowSelected ? '✓' : ''
      syncFoot()
    })
    return row
  }

  const folderRow = (folder) => {
    const row = makeNode('div', { class: 'drive-picker-row drive-picker-folder' },
      makeNode('div', { class: 'drive-icon', text: '📁' }),
      makeNode('div', { class: 'drive-picker-main' },
        makeNode('div', { class: 'drive-picker-name', text: folder.name || '文件夹' })),
      makeNode('div', { class: 'chev', text: '›' }))
    row.addEventListener('click', () => {
      folderId = folder.id
      folderPath = [...folderPath, folder]
      // 进文件夹 = 换一层：清掉搜索词（否则会"搜着搜着只看到子文件夹"）
      query = ''
      searchInput.value = ''
      void loadPage(true)
    })
    return row
  }

  const loadPage = async (reset) => {
    if (loading) {
      if (reset) pendingReset = true
      return
    }
    loading = true
    pendingReset = false
    const token = ++loadToken
    renderCrumb()
    for (const node of list.querySelectorAll('.drive-more')) node.remove()
    if (reset) {
      cursor = null
      list.replaceChildren()
    }
    const loadingNode = makeNode('div', { class: 'drive-loading', text: '加载中…' })
    list.append(loadingNode)
    const runPending = () => {
      if (!pendingReset) return
      pendingReset = false
      void loadPage(true)
    }
    try {
      const page = await drive.list({
        folderId,
        query,
        cursor: reset ? null : cursor,
        limit: DRIVE_PAGE_SIZE,
      })
      if (!isOpen()) return
      loading = false
      if (token !== loadToken) return
      loadingNode.remove()
      cursor = page.nextCursor
      if (reset && page.folders.length === 0 && page.files.length === 0) {
        list.append(makeNode('div', { class: 'empty', text: query ? '没有匹配的文件' : '还没有网盘文件' }))
      }
      for (const folder of page.folders) list.append(folderRow(folder))
      for (const file of page.files) list.append(fileRow(file))
      if (cursor) list.append(makeNode('div', { class: 'drive-more', text: '上滑加载更多' }))
      runPending()
    } catch (error) {
      if (!isOpen()) return
      loading = false
      loadingNode.remove()
      list.append(makeNode('div', { class: 'drive-error' },
        makeNode('div', { class: 'hint', text: `加载失败：${driveErrorText(error)}` })))
      runPending()
    }
  }

  let searchTimer = null
  searchInput.addEventListener('input', () => {
    if (searchTimer) clearTimeout(searchTimer)
    const value = String(searchInput.value ?? '')
    searchTimer = setTimeout(() => {
      searchTimer = null
      if (!isOpen()) return
      query = value.trim()
      void loadPage(true)
    }, 300)
  })
  list.addEventListener('scroll', () => {
    if (!isOpen() || loading || !cursor) return
    if (list.scrollHeight - list.scrollTop - list.clientHeight < 200) void loadPage(false)
  })
  closeBtn.addEventListener('click', () => closeDrivePicker())
  cancelBtn.addEventListener('click', () => closeDrivePicker())
  overlay.addEventListener('click', () => closeDrivePicker())
  card.addEventListener('click', (event) => event?.stopPropagation?.())
  sendBtn.addEventListener('click', () => {
    if (picked.size === 0) return
    const attachments = [...picked.values()].map((file) => ({
      id: file.id,
      name: file.name || '文件',
      size: Number(file.size) || 0,
      mime: file.mime || 'application/octet-stream',
    }))
    closeDrivePicker()
    void sendText('', attachments).catch((error) => {
      setStatus(`发送失败：${error?.message ?? '请重试'}`)
    })
  })
  syncFoot()
  void loadPage(true)
}

// ── 聊天附件「保存到网盘」────────────────────────────────────────

/**
 * 聊天附件 → 网盘（服务端 import 复制，不发消息、不上传字节）。
 *
 * 普通二次确认（不是 6 位数字）：方案 §5.3 只要求防误触 + 说明会复制一份。
 * 失败按 DriveApiError.code 映射；source_not_found = 聊天缓冲里的文件已过期。
 */
async function saveAttachmentToDrive(attachment) {
  if (!attachment || !attachment.id) {
    setStatus('这个附件不能保存到网盘')
    return
  }
  if (driveProtocolBlocked()) {
    setStatus('中继未升级到协议 3，网盘暂不可用')
    return
  }
  const name = String(attachment.name ?? '文件')
  const ok = await confirmAction(
    `保存到网盘？\n\n文件会复制一份到网盘，聊天里的文件仍按原规则过期。\n\n${name}`,
  )
  if (!ok) return
  setStatus('正在保存到网盘…', 0)
  try {
    await drive.importFromChat(String(attachment.id))
    setStatus('已保存到网盘')
  } catch (error) {
    setStatus(`保存失败：${driveErrorText(error)}`)
  }
}

/** 返回键/返回手势：先关网盘相关的浮层，再交给导航栈。 */
function closeDriveOverlays() {
  if (closeChatAttachMenu()) return true
  if (closeDrivePicker()) return true
  if (closeDriveFolderPicker()) return true
  if (closeDriveContactPicker()) return true
  if (closeDriveActionMenu()) return true
  return false
}

/**
 * 每个对话的显示开关（只存本机，不参与同步）。
 * 默认都显示；关掉后不改消息数据，只是不渲染。
 */
function chatDisplay(contact) {
  const d = contact?.display ?? {}
  return { typing: d.typing !== false, avatars: d.avatars !== false }
}

/** 改一个显示开关：只存本机，不影响同步和消息本身。 */
function setChatDisplay(contact, key, value) {
  contact.display = { ...chatDisplay(contact), [key]: value }
  persistContacts()
  // 头像/typing 显示开关会影响已挂载行：持久行显式重建（实现要点 8.2 末行）
  refreshChatRows()
}

// ── 聊天页（持久 DOM + 增量，实现要点 6/8）─────────────────────────
//
// 旧 renderChat() 每次状态变化都把整个聊天页重建一遍（280 条 ≈ 2000+ 元素），
// 滚动位置还会被 120ms 定时器强制拉回底部。现在聊天页交给 chat-view.mjs：
//   · `.chat` / `.chat-list` / 输入区 / 工具按钮只建一次，状态变化只改对应节点；
//   · 消息行按 key 增量 append/insertSorted/prepend/update，不重建列表；
//   · 首屏窗口 40 条、上滑两级加载、DOM 挂载上限 200；
//   · 昵称/头像/显示开关变化用 refreshRows() 显式刷新持久行。
// 实现要点：docs/聊天页增量渲染实现要点.md 第 6、8 节。

/**
 * 消息行构建器：voiceBubble / attachmentNodes / bubbleNodes / buildMessageRow 等
 * 已从本文件平移到 message-rows.mjs（实现要点第 5 节），这里注入 app.js 的现有能力。
 */
const rowBuilders = createRowBuilders({
  makeNode,
  avatarNode,
  fmtSize,
  fmtDuration,
  fileUrl,
  resolveFileUrl,
  openImageViewer,
  setStatus,
  nativeFs,
  state,
  getDisplay: chatDisplay,
  isMine,
  // Markdown 渲染（P1）：debug 开关 + 字数上限；超限消息的「查看详情」进阅读器
  mdEnabled: state.debug.mdEnabled,
  mdLimit: state.debug.mdLimit,
  onOpenReader: (message) => openReader(message),
  // Markdown 附件预览（P3）：md/txt 卡片本体点击 → 阅读器；下载按钮独立（见 message-rows）
  onPreviewFile: (attachment) => openFileReader(attachment),
  // 不可预览文件被点本体时先问一句再下载（统一下载方式：下载只走右侧按钮）
  onRequestDownload: (attachment, run) => {
    const name = String(attachment?.name ?? '文件')
    try {
      if (window.confirm(`该文件不支持预览，是否下载「${name}」？`)) run()
    } catch {
      run()
    }
  },
  // 聊天附件「保存到网盘」：文件卡片/语音长按与右键、图片查看器云朵按钮都走这里
  // （方案 §5.3：不加常驻按钮，用长按/右键菜单承载；服务端 import 复制，不发消息）
  onSaveToDrive: (attachment) => { void saveAttachmentToDrive(attachment) },
  // 等价旧 renderChat 内联的头像点击四步
  onAvatarClick: (mine) => {
    state.profileWho = mine ? 'me' : 'agent'
    navPush()
    state.view = 'profile'
    render()
  },
})

/** 当前聊天页的 ChatView 实例；null = 还没建 / 已销毁。 */
let chatView = null

/** 高精度计时：优先 performance.now，测试/老环境退回 Date.now。 */
function nowMs() {
  return typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now()
}

/**
 * 记录「点击进会话 → 首帧」耗时。
 * rAF 回调在首帧绘制前执行，作为近似值足够对比改动前后；requestAnimationFrame 缺失时跳过。
 */
function markChatPaint(startedAt) {
  if (typeof requestAnimationFrame !== 'function') return
  requestAnimationFrame(() => {
    if (state.view !== 'chat') return
    state.debug.lastPaintMs = Math.round((nowMs() - startedAt) * 10) / 10
  })
}

/** 当前会话的群成员列表（@ 条用；私聊返回空数组）。 */
function currentChatMembers() {
  const contact = activeContact()
  return contact?.kind === 'group' && Array.isArray(contact.members) ? contact.members : []
}

/**
 * ChatView 依赖上下文（实现要点第 6 节）。
 *
 * 所有回调只改 state + 调 ChatView 的局部 setter，**不触发整页 render()**；
 * 需要换页面的动作（点头像进资料页）才 render。
 */
function chatViewContext() {
  return {
    makeNode,
    iconNode,
    nodeKey,
    compareMessages,
    fmtSize,
    fmtDuration,
    buildRow: rowBuilders.buildMessageRow,
    buildTypingRow: rowBuilders.buildTypingRow,
    buildEmptyRow: rowBuilders.buildEmptyRow,
    // B2：图片懒加载观察者的清理钩子（行卸载/替换时取消未加载图片的观察）
    releaseLazyImages: rowBuilders.releaseLazyImages,
    // B3：行节点进入/离开 DOM 时维护文件 objectURL 引用计数。
    // 媒体 load 之后 ChatView 会再补一次 onRowMount（B2 懒加载的图挂载后才拿到 blob src）。
    onRowMount: (node) => { retainRowFileUrls(node) },
    onRowUnmount: (node) => { releaseRowFileUrls(node) },
    renderStickerPanel,
    setStatus,
    state,
    getContact: activeContact,
    getDisplay: chatDisplay,
    getVoiceState: () => voiceSession.getState(),
    onSend: () => { void submitDraft() },
    // `+` 不再是"直接选本地文件"：先弹动作面板（发送文件 / 网盘文件），见 openChatAttachMenu()
    onPickFile: () => openChatAttachMenu(),
    onPickImage: () => getImagePicker().click(),
    // 录音键必须在点击的同步调用栈里进 getUserMedia：voice-session.toggle 第一段是同步的
    onToggleVoice: () => { void voiceSession.toggle(activeContact()?.chatId ?? '') },
    onToggleSticker: () => {
      state.stickerPanel = !state.stickerPanel
      if (!state.stickerPanel) {
        // 关闭面板：懒加载模式下释放表情 Blob，只保留节点隐藏
        releaseStickers()
        if (chatView) chatView.setStickerPanel(false)
        return
      }
      // 打开面板：已加载直接展开；未加载先读 IndexedDB（读到再展开，避免闪一下"还没有收藏"）
      if (stickersLoadedFlag) {
        if (chatView) chatView.setStickerPanel(true)
        return
      }
      setStatus('加载表情…', 0)
      void ensureStickersLoaded()
        .then(() => {
          if (state.status === '加载表情…') setStatus('', 0)
          if (state.stickerPanel && chatView) chatView.setStickerPanel(true)
          else releaseStickers()
        })
        .catch(() => setStatus('表情加载失败'))
    },
    onRemovePending: (index) => {
      state.pending.splice(index, 1)
      if (chatView) chatView.setPending(state.pending)
    },
    onMentionToggle: (id) => {
      const index = state.pendingMentions.indexOf(id)
      if (index >= 0) state.pendingMentions.splice(index, 1)
      else state.pendingMentions.push(id)
      if (chatView) chatView.setMentionBar(currentChatMembers(), state.pendingMentions)
    },
    onSendPendingVoice: () => { void sendPendingVoice() },
    onDiscardPendingVoice: () => discardPendingVoice(),
    onNeedOlder: () => loadOlderMessages(activeContact()),
    onDraftInput: (value) => {
      state.draft = value
      const contact = activeContact()
      if (contact) contact.draft = value
    },
  }
}

/** 销毁聊天页实例（切会话/退出登录/清空数据时用；普通换页只 detach）。 */
function destroyChatView() {
  if (!chatView) return
  try {
    chatView.destroy()
  } catch (error) {
    state.debug.lastError = `chatView.destroy: ${error?.message ?? error}`
  }
  chatView = null
  chatWindowStartKey = ''
}

/**
 * B4：离开聊天页/退后台时把已挂载行收缩到 keep 条，减少 DOM/图片常驻。
 * 调试键：pod.debug.shrinkOnHide=0 关闭；pod.debug.shrinkKeep 覆盖保留行数（默认 40 = 首屏窗口）。
 * 收缩失败只记诊断，不影响页面切换。
 */
function shrinkChatView(reason) {
  if (!chatView) return
  if (read('pod.debug.shrinkOnHide') === '0') return
  const rawKeep = Number(read('pod.debug.shrinkKeep'))
  const keep = Number.isFinite(rawKeep) && rawKeep > 0 ? Math.floor(rawKeep) : 40
  try {
    const removed = chatView.shrinkRows(keep)
    if (removed > 0) {
      state.debug.shrinkCount = (Number(state.debug.shrinkCount) || 0) + 1
      state.debug.shrinkRowsLast = removed
      state.debug.shrinkReasonLast = reason
    }
  } catch (error) {
    state.debug.lastError = `shrink(${reason}): ${error?.message ?? error}`
  }
}

/**
 * 离开聊天页：只 detach，保留实例和已挂载消息行（实现要点 8.1）。
 * 录音中离开聊天页要显式 cancelAll()，否则麦克风留在后台继续录（实现要点 8.5）。
 * B4：detach 前先收缩已挂载行，避免切到设置/列表页后 200 行 DOM + 图片仍常驻。
 */
function leaveChatView() {
  if (!chatView) return
  shrinkChatView('leave')
  try {
    chatView.detach()
  } catch (error) {
    state.debug.lastError = `chatView.detach: ${error?.message ?? error}`
  }
  try {
    const voiceState = voiceSession.getState()
    if (voiceState.recording || voiceState.busy) voiceSession.cancelAll()
  } catch {
    // 录音状态读失败不影响换页
  }
}

/** 当前挂载的第一条消息行 key（trimProtected 的保护点 + 两级加载的游标）。 */
function firstMountedMessageKey() {
  if (!chatView || !chatView.list) return ''
  for (let node = chatView.list.firstElementChild; node; node = node.nextElementSibling) {
    if (node.dataset && node.dataset.key) return String(node.dataset.key)
  }
  return ''
}

/**
 * 同步“聊天窗口起点 key”和诊断行数。
 *
 * 每轮 mount / append / insertSorted / prepend 之后调用：
 *   · trimMessages 用它做 trimProtected，防止把刚加载出来的历史裁掉（P1-7）；
 *   · loadOlderMessages 用它判断内存里窗口前还有没有更早的。
 */
function syncChatWindowState() {
  chatWindowStartKey = state.view === 'chat' ? firstMountedMessageKey() : ''
  if (chatView) state.debug.domRows = chatView.mountedCount()
}

/** 聊天行需要重建的标记：昵称/头像/显示开关在非聊天页改了，回到聊天页时要补刷。 */
let chatRowsDirty = false

/**
 * 只记“聊天行待刷新”标记，不触发当前页 render。
 * 适合资料页/设置页里“改完自己本来就要 render”的位置，避免多刷一次。
 */
function markChatRowsDirty() {
  chatRowsDirty = true
}

/**
 * 渲染聊天页：幂等 mount（实现要点 8.1）。
 *
 * 同一个 chatId 重复调用只 attach + 增量同步 + 刷新 chrome，绝不重建消息行；
 * 只有首次进入/切会话才新建 ChatView。
 */
function renderChatView() {
  const contact = activeContact()
  if (!contact) {
    // 联系人被删光：退回列表页（下一次 render 会走消息列表分支）
    state.view = 'list'
    return render()
  }
  const display = chatDisplay(contact)
  if (!chatView || chatView.chatId !== contact.chatId) {
    if (chatView) destroyChatView()
    const startedAt = nowMs()
    chatView = createChatView(chatViewContext())
    state.debug.chatMounts += 1
    chatView.mount(contact, contact.messages, { display })
    const mountedAt = nowMs()
    el.view.replaceChildren()
    chatView.attach(el.view)
    const attachedAt = nowMs()
    state.debug.lastMountMs = Math.round((mountedAt - startedAt) * 10) / 10
    state.debug.lastAttachMs = Math.round((attachedAt - mountedAt) * 10) / 10
    state.debug.activeMsgCount = Array.isArray(contact.messages) ? contact.messages.length : 0
    // 新实例的行都是按最新资料建的，清掉待刷新标记
    chatRowsDirty = false
    syncChatWindowState()
    return
  }
  // 同会话幂等：可能刚从资料页/设置页回来（节点被 replaceChildren 摘掉），先挂回去
  if (chatView.root.parentNode !== el.view) {
    el.view.replaceChildren()
    chatView.attach(el.view)
  }
  chatView.mount(contact, contact.messages, { display })
  state.debug.activeMsgCount = Array.isArray(contact.messages) ? contact.messages.length : 0
  // 昵称/头像/显示开关在其它页面改过：持久行不会自己更新，回到聊天页时补重建一次
  if (chatRowsDirty) {
    chatRowsDirty = false
    chatView.refreshRows()
  }
  syncChatWindowState()
}

/**
 * 昵称/头像/显示开关变化后刷新已挂载的持久行（实现要点 8.2 末行）。
 *
 * 持久 DOM 不会像旧 render 那样“顺带”重建，必须显式重建行节点，
 * 否则气泡头像/昵称会一直显示旧值。不在聊天页时只记标记，回来时再重建。
 */
function refreshChatRows() {
  chatRowsDirty = true
  if (state.view !== 'chat' || !chatView) {
    // 其它页面本来就要整页重建（沿用旧行为），顺便把标记留给聊天页
    render()
    return
  }
  chatRowsDirty = false
  const contact = activeContact()
  chatView.mount(contact, state.messages, { display: chatDisplay(contact) })
  chatView.refreshRows()
  syncChatWindowState()
}

/** 状态栏局部刷新：聊天页只改对应节点，其它页面整页 render（实现要点 8.2）。 */
function applyStatusView() {
  if (state.view === 'chat' && chatView) {
    chatView.setStatus(state.status)
    return
  }
  render()
}

/** 待发附件条局部刷新（实现要点 8.2）。 */
function refreshChatPending() {
  if (state.view === 'chat' && chatView) {
    chatView.setPending(state.pending)
    return
  }
  render()
}

/** 群聊 @ 条局部刷新（实现要点 8.2）。 */
function refreshChatMentions() {
  if (state.view === 'chat' && chatView) {
    chatView.setMentionBar(currentChatMembers(), state.pendingMentions)
    return
  }
  render()
}

/** 表情面板开合局部刷新（实现要点 8.2）。 */
function refreshChatSticker() {
  if (state.view === 'chat' && chatView) {
    chatView.setStickerPanel(state.stickerPanel)
    return
  }
  render()
}

/**
 * 直接写 ChatView 的 textarea 值。
 *
 * ChatView.setDraft() 在输入框聚焦时会跳过（避免挂载时覆盖用户正在打的字），
 * 但“发送成功清空 / 发送失败回填”必须无条件生效，所以这里直接改持久节点。
 */
function setChatInputValue(chatPage, text) {
  const value = text === undefined || text === null ? '' : String(text)
  const input = chatPage?.root?.querySelector?.('textarea')
  if (input) input.value = value
  if (chatPage && typeof chatPage.setDraft === 'function') chatPage.setDraft(value)
}

async function submitDraft() {
  // 输入框当前值以 ChatView 为准（textarea 是持久节点，state.draft 只是镜像）
  const chatPage = state.view === 'chat' && chatView ? chatView : null
  const raw = chatPage ? chatPage.getDraftValue() : state.draft
  const text = String(raw ?? '').trim()
  const attachments = state.pending.slice()
  if (!text && attachments.length === 0) return
  if (state.uploading) {
    setStatus('还有文件在上传，稍等')
    return
  }
  state.draft = ''
  state.pending = []
  if (chatPage) {
    // 强制清空（setDraft 在聚焦时会跳过，不能靠它）
    setChatInputValue(chatPage, '')
    chatPage.setPending([])
  }
  try {
    await sendText(text, attachments)
    state.pendingMentions = []
    state.status = ''
    if (chatPage) {
      chatPage.setMentionBar(currentChatMembers(), state.pendingMentions)
      chatPage.setStatus('')
    } else {
      render()
    }
  } catch (error) {
    // 气泡里已经标红「发送失败」，底部不再重复提示；内容还回输入区
    state.pending = attachments
    state.draft = text
    if (chatPage) {
      // 失败回填必须生效（同样不能依赖 setDraft 的“聚焦不覆盖”）
      setChatInputValue(chatPage, text)
      chatPage.setPending(attachments)
    } else {
      render()
    }
  }
}

function renderContacts() {
  const privates = state.contacts.filter((item) => item.kind !== 'group')
  const groups = state.contacts.filter((item) => item.kind === 'group')
  if (privates.length > 0) {
    el.view.append(makeNode('div', { class: 'group-head', text: '私聊' }))
  }
  for (const contact of privates) {
    // 中继只知道「这个号接上了没有」（attached），不知道接到哪个会话
    const attached = contact.bound !== undefined
      ? Boolean(contact.bound)
      : chatRegistered(contact.chatId)
    const boundLabel = attached ? '已接入' : '未接入'
    el.view.append(
      makeNode(
        'div',
        {
          class: 'row',
          onclick: () => {
            state.activeChatId = contact.chatId
            // state.messages 是只读访问器，跟着 activeChatId 走（P1-6）
            state.seq = Number(contact.seq) || 0
            state.profileWho = 'agent'
            navPush()
            state.view = 'profile'
            render()
          },
        },
        avatarNode(contact.avatar, contact.name || 'agent', 'row'),
        makeNode(
          'div',
          { class: 'row-main' },
          makeNode('div', { class: 'row-title', text: contact.name || 'agent' }),
          makeNode('div', {
            class: 'row-sub',
            text: `${contact.chatId} · ${boundLabel}`,
          }),
        ),
        makeNode('div', { class: 'chev', text: '›' }),
      ),
    )
  }

  if (groups.length > 0) {
    el.view.append(makeNode('div', { class: 'group-head', text: '群聊' }))
    for (const group of groups) {
      const memberCount = Array.isArray(group.members) ? group.members.length : 0
      el.view.append(
        makeNode(
          'div',
          {
            class: 'row',
            onclick: () => openChat(group),
          },
          avatarNode(group.avatar, group.name || '群', 'row'),
          makeNode(
            'div',
            { class: 'row-main' },
            makeNode('div', { class: 'row-title', text: group.name || '群聊' }),
            makeNode('div', {
              class: 'row-sub',
              text: `${group.chatId} · ${memberCount} 位成员`,
            }),
          ),
          makeNode('div', { class: 'chev', text: '›' }),
        ),
      )
    }
  }

  el.view.append(
    makeNode('div', { class: 'section' },
      makeNode('div', { class: 'actions' },
        makeNode('button', {
          class: 'btn primary',
          onclick: () => {
            const name = typeof window.prompt === 'function' ? window.prompt('新联系人的名字（可稍后改）', 'agent') : 'agent'
            if (name === null) return
            addContact(name)
          },
        }, '新建联系人'),
        makeNode('button', {
          class: 'btn',
          onclick: () => {
            navPush()
            state.view = 'group-create'
            render()
          },
        }, '新建群聊'),
      ),
      makeNode('div', { class: 'hint' },
        '每个联系人有自己的 chatId，需要在桥接设置页登记之后才能收发消息。'),
    ),
  )
}

/** 把选中的图片压到 128px 方图，转成 dataURL 存本地（避免 localStorage 被大图撑爆）。 */
let imagePicker = null
let imagePickHandler = null
function pickImage(onPicked) {
  // 复用同一个 input：每次新建时，浏览器有时不认这次 click 是用户手势，
  // 表现为"点了头像没反应"。
  if (!imagePicker) {
    imagePicker = makeNode('input', { type: 'file', accept: 'image/*', class: 'file-picker' })
    imagePicker.addEventListener('change', () => {
      const picked = imagePicker.files?.[0]
      imagePicker.value = ''
      if (picked) imagePickHandler?.(picked)
    })
    document.body.append(imagePicker)
  }
  imagePickHandler = (file) => {
    const reader = new FileReader()
    reader.onload = () => {
      const image = new Image()
      image.onload = () => {
        const size = 128
        const canvas = document.createElement('canvas')
        canvas.width = size
        canvas.height = size
        const context = canvas.getContext('2d')
        // 居中裁成正方形
        const side = Math.min(image.width, image.height)
        const sx = (image.width - side) / 2
        const sy = (image.height - side) / 2
        context.drawImage(image, sx, sy, side, side, 0, 0, size, size)
        // 先打开裁剪框让用户选位置，确认后再落地
        openCropper(String(reader.result), { aspect: 1, round: true, size: 128 }, onPicked)
      }
      image.src = String(reader.result)
    }
    reader.readAsDataURL(file)
  }
  imagePicker.click()
}

/**
 * 头像裁剪框：圆形取景 + 拖动 + 缩放。
 *
 * 为什么不用 canvas 逐帧重绘：DOM + CSS transform 更省事，也自带平滑；
 * 只在点「完成」时用 canvas 生成 128×128 的成品。
 */
function openCropper(dataUrl, options, onDone) {
  const round = options?.round !== false
  const aspect = Number(options?.aspect) > 0 ? Number(options.aspect) : 1
  const outSize = Number(options?.size) > 0 ? Number(options.size) : 128
  // 短边决定显示大小；长方形时另一条边按比例推出来
  const VIEW = Math.round(
    Math.min(300, Math.max(160, Math.min(window.innerWidth, window.innerHeight) * 0.55)),
  )
  const VIEW_H = round ? VIEW : Math.round(VIEW / aspect)
  let zoom = 1
  let dx = 0
  let dy = 0
  let naturalW = 1
  let naturalH = 1

  const image = makeNode('img', { class: 'crop-image', src: dataUrl, alt: '头像' })
  const stage = makeNode('div', { class: 'crop-stage' }, image)
  stage.style.width = `${VIEW}px`
  stage.style.height = `${VIEW_H}px`
  stage.classList.toggle('round', round)

  const slider = makeNode('input', { type: 'range', min: '1', max: '4', step: '0.01', value: '1', class: 'crop-zoom' })

  /** 基础缩放：让图片短边刚好铺满取景圆。 */
  // 让图片在裁剪框内"铺满"：取两边所需缩放的最大值
  const baseScale = () => Math.max(VIEW / naturalW, VIEW_H / naturalH)

  function apply() {
    const scale = baseScale() * zoom
    image.style.width = `${naturalW * scale}px`
    image.style.height = `${naturalH * scale}px`
    image.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px))`
    clamp()
  }

  /** 拖动时不能让圆内露出空白：限制偏移量。 */
  function clamp() {
    const scale = baseScale() * zoom
    const halfW = Math.max(0, (naturalW * scale - VIEW) / 2)
    const halfH = Math.max(0, (naturalH * scale - VIEW_H) / 2)
    dx = Math.max(-halfW, Math.min(halfW, dx))
    dy = Math.max(-halfH, Math.min(halfH, dy))
    image.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px))`
  }

  let dragging = false
  let startX = 0
  let startY = 0
  let baseDx = 0
  let baseDy = 0
  stage.addEventListener('pointerdown', (event) => {
    dragging = true
    startX = event.clientX
    startY = event.clientY
    baseDx = dx
    baseDy = dy
    stage.setPointerCapture?.(event.pointerId)
  })
  stage.addEventListener('pointermove', (event) => {
    if (!dragging) return
    dx = baseDx + (event.clientX - startX)
    dy = baseDy + (event.clientY - startY)
    clamp()
  })
  const stop = () => {
    dragging = false
  }
  stage.addEventListener('pointerup', stop)
  stage.addEventListener('pointercancel', stop)
  stage.addEventListener('wheel', (event) => {
    event.preventDefault()
    zoom = Math.max(1, Math.min(4, zoom * (event.deltaY > 0 ? 0.92 : 1.08)))
    slider.value = String(zoom)
    apply()
  }, { passive: false })

  slider.addEventListener('input', () => {
    zoom = Number(slider.value) || 1
    apply()
  })

  const overlay = makeNode('div', { class: 'crop-overlay' },
    makeNode('div', { class: 'crop-title', text: '移动和缩放' }),
    stage,
    makeNode('div', { class: 'crop-hint', text: '拖动调整位置，滑块缩放' }),
    slider,
    makeNode('div', { class: 'crop-actions' },
      makeNode('button', {
        class: 'btn',
        onclick: () => overlay.remove(),
      }, '取消'),
      makeNode('button', {
        class: 'btn primary',
        onclick: () => {
          // 把当前取景映射回原图坐标，生成 128×128
          const scale = baseScale() * zoom
          const visW = VIEW / scale
          const visH = VIEW_H / scale
          const centerX = naturalW / 2 - dx / scale
          const centerY = naturalH / 2 - dy / scale
          const canvas = document.createElement('canvas')
          canvas.width = outSize
          canvas.height = Math.max(1, Math.round(outSize / aspect))
          const context = canvas.getContext('2d')
          const source = new Image()
          source.onload = () => {
            context.drawImage(
              source,
              centerX - visW / 2,
              centerY - visH / 2,
              visW,
              visH,
              0,
              0,
              canvas.width,
              canvas.height,
            )
            overlay.remove()
            onDone(canvas.toDataURL('image/jpeg', 0.85))
          }
          source.src = dataUrl
        },
      }, '完成'),
    ),
  )

  image.addEventListener('load', () => {
    naturalW = image.naturalWidth || 1
    naturalH = image.naturalHeight || 1
    apply()
  })
  document.body.append(overlay)
}

/**
 * 背景图选择：和头像不同，不裁剪，只等比缩放到合适尺寸。
 * 裁剪框只适合头像那种小方图；背景被裁掉边缘会很奇怪。
 */
let backgroundPicker = null
let backgroundPickHandler = null
function pickBackgroundImage(onPicked) {
  if (!backgroundPicker) {
    backgroundPicker = makeNode('input', { type: 'file', accept: 'image/*', class: 'file-picker' })
    backgroundPicker.addEventListener('change', () => {
      const picked = backgroundPicker.files?.[0]
      backgroundPicker.value = ''
      if (picked) backgroundPickHandler?.(picked)
    })
    document.body.append(backgroundPicker)
  }
  backgroundPickHandler = (file) => {
    const reader = new FileReader()
    reader.onload = () => {
      // 按聊天区当前比例裁：宽屏裁扁、竖屏裁长，贴合实际显示
      const box = document.querySelector('.chat-list')?.getBoundingClientRect()
      const aspect = box && box.height > 0 ? box.width / box.height : 9 / 16
      openCropper(String(reader.result), { aspect, round: false, size: 1080 }, onPicked)
    }
    reader.readAsDataURL(file)
  }
  backgroundPicker.click()
}

function renderProfile() {
  const isMe = state.profileWho === 'me'
  const contact = isMe ? null : activeContact()
  const name = isMe ? state.profile.myName : contact?.name || 'agent'
  const avatar = isMe ? state.profile.myAvatar : contact?.avatar || ''
  const nameInput = makeNode('input', { type: 'text', value: name ?? '' })

  el.view.append(
    makeNode(
      'div',
      { class: 'section' },
      makeNode('div', { class: 'label' }, isMe ? '我的资料' : 'agent 资料'),
      makeNode('div', { class: 'profile-head' },
        makeNode('div', {
          class: 'profile-avatar',
          onclick: () => {
            pickImage((dataUrl) => {
              if (isMe) {
                saveProfile({ myAvatar: dataUrl })
              } else if (contact) {
                contact.avatar = dataUrl
                persistContacts()
                markChatRowsDirty()
                if (contact.kind !== 'group') void pushContactAvatar(contact.chatId, dataUrl)
              }
              setStatus('头像已更新')
            })
          },
        }, avatarNode(avatar, name || 'A', 'big')),
        makeNode('div', { class: 'profile-meta' },
          makeNode('div', { class: 'profile-name', text: name || (isMe ? '我' : 'agent') }),
          makeNode('div', { class: 'hint' }, isMe ? '点击头像更换' : '点击头像更换（仅本机显示）'))),
      makeNode('div', { class: 'hint' }, '昵称'),
      nameInput,
      makeNode(
        'div',
        { class: 'actions' },
        makeNode('button', {
          class: 'btn primary',
          onclick: () => {
            const next = nameInput.value.trim() || (isMe ? '我' : 'agent')
            if (isMe) {
              saveProfile({ myName: next })
            } else if (contact) {
              contact.name = next
              persistContacts()
            }
            markChatRowsDirty()
            setStatus('已保存')
          },
        }, '保存昵称'),
        isMe && avatar
          ? makeNode('button', {
              class: 'btn',
              onclick: () => {
                saveProfile({ myAvatar: '' })
                setStatus('已清除头像')
              },
            }, '清除头像')
          : null,
        !isMe && avatar
          ? makeNode('button', {
              class: 'btn',
              onclick: () => {
                if (contact) {
                  contact.avatar = ''
                  persistContacts()
                  markChatRowsDirty()
                  if (contact.kind !== 'group') void pushContactAvatar(contact.chatId, '')
                }
                setStatus('已清除头像')
              },
            }, '清除头像')
          : null,
        !isMe && state.contacts.length > 1 && contact
          ? makeNode('button', {
              class: 'btn danger',
              onclick: async () => {
                const ok = await confirmDanger({
                  title: '删除联系人',
                  message: `删除联系人「${contact.name || contact.chatId}」？\n\n本机保存的聊天记录会一起删除。`,
                })
                if (!ok) return
                removeContact(contact.chatId)
              },
            }, '删除联系人')
          : null,
      ),
    ),
    // 注意：Node.append(null) 会插入字符串 "null"，必须过滤后再展开
    ...(isMe
      ? [
          makeNode(
            'div',
            { class: 'section' },
            makeNode('div', { class: 'label' }, '账号'),
            makeNode('div', { class: 'chatid' }, state.relayAccount || '未登录'),
            makeNode('div', { class: 'hint' }, '这是登录唯一凭证。换设备时用它 + 密码登录；昵称只是显示用，可以重复。'),
          ),
          makeNode(
            'div',
            { class: 'section' },
            makeNode('div', { class: 'hint' }, '我的昵称与头像只存在本机，不随账号同步。'),
          ),
        ]
      : [
          makeNode(
            'div',
            { class: 'section' },
            makeNode('div', { class: 'label' }, 'chatId'),
            makeNode('div', { class: 'chatid' }, contact?.chatId ?? ''),
            makeNode('div', { class: 'hint' },
              '在 DSH 面板「Pod 桥接」里填这个号 + 选一个会话；绑定后手机就能收发。'),
            makeNode('div', { class: 'actions' },
              makeNode('button', {
                class: 'btn',
                onclick: () => {
                  const value = contact?.chatId ?? ''
                  const done = () => setStatus('已复制 chatId')
                  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(value).then(done, done)
                  else done()
                },
              }, '复制 chatId'),
            ),
          ),
          makeNode(
            'div',
            { class: 'section' },
            makeNode('div', { class: 'label' }, '状态'),
            makeNode('div', { class: 'hint' }, `中继连接：${state.conn === 'online' ? '已连接' : '未连接'}`),
            makeNode('div', { class: 'hint' },
              contact && (contact.bound !== undefined ? contact.bound : chatRegistered(contact.chatId))
                ? '这个联系人已接到桥接，可以收发。'
                : '这个联系人还没接到桥接（在 DSH 面板里选一个会话接入）。'),
            makeNode('div', { class: 'hint' }, '昵称与头像只存在本机；新建联系人时填的昵称会作为备注存到中继。'),
          ),
        ]),
    makeNode(
      'div',
      { class: 'section' },
      makeNode('button', {
        class: 'btn',
        onclick: () => {
          if (!navBack()) {
            state.view = 'list'
            render()
          }
        },
      }, '返回'),
    ),
  )
}

function renderMoments() {
  const header = makeNode(
    'div',
    { class: 'section' },
    makeNode('div', { class: 'label' }, '我的动态'),
    makeNode('div', { class: 'hint' }, '本地笔记，不上传、不进入 agent 上下文。'),
    makeNode(
      'div',
      { class: 'actions' },
      makeNode('button', {
        class: 'btn primary',
        onclick: () => {
          state.editingNoteId = ''
          navPush()
          state.view = 'moment-edit'
          render()
        },
      }, '写一条'),
    ),
  )
  el.view.append(header)

  if (state.notes.length === 0) {
    el.view.append(makeNode('div', { class: 'empty', text: '还没有动态' }))
    return
  }
  for (const note of state.notes) {
    el.view.append(
      makeNode(
        'div',
        { class: 'moment' },
        makeNode('div', { class: 'moment-time', text: fmtTime(note.at) }),
        makeNode('div', { class: 'moment-text', text: note.text }),
        makeNode(
          'div',
          { class: 'actions' },
          makeNode('button', {
            class: 'btn',
            onclick: () => {
              state.editingNoteId = note.id
              state.view = 'moment-edit'
              render()
            },
          }, '编辑'),
          makeNode('button', {
            class: 'btn danger',
            onclick: () => {
              state.notes = state.notes.filter((item) => item.id !== note.id)
              persistNotes()
              render()
            },
          }, '删除'),
        ),
      ),
    )
  }
}

function renderMomentEditor() {
  const editing = state.notes.find((item) => item.id === state.editingNoteId)
  const textarea = makeNode('textarea', { rows: '8', placeholder: '写点什么…' })
  textarea.value = editing ? editing.text : ''

  el.view.append(
    makeNode(
      'div',
      { class: 'section' },
      makeNode('div', { class: 'label' }, editing ? '编辑动态' : '新动态'),
      textarea,
      makeNode(
        'div',
        { class: 'actions' },
        makeNode('button', {
          class: 'btn primary',
          onclick: () => {
            const text = textarea.value.trim()
            if (!text) {
              setStatus('内容不能为空')
              return
            }
            if (editing) {
              editing.text = text
              editing.at = Date.now()
            } else {
              state.notes.unshift({
                id: `n-${Date.now()}`,
                text,
                at: Date.now(),
              })
            }
            persistNotes()
            state.view = 'list'
            setStatus('已保存')
          },
        }, '保存'),
        makeNode('button', {
          class: 'btn',
          onclick: () => {
            state.view = 'list'
            render()
          },
        }, '取消'),
      ),
      makeNode('div', { class: 'status', text: state.status }),
    ),
  )
}

// ── 设置：分类首页 + 各分类页 ──────────────────────────
const SETTINGS_CATS = [
  { id: 'account', name: '账号与连接', desc: '中继地址、账号、连接状态' },
  { id: 'appearance', name: '资料与外观', desc: '昵称、头像、聊天背景' },
  { id: 'message', name: '消息与通知', desc: '推送开关、测试通知' },
  { id: 'storage', name: '文件与缓存', desc: '文件库、缓存、占用与清理' },
  { id: 'about', name: '关于', desc: '版本、协议、存储位置' },
]

/** 聊天背景应用：颜色或图片，作用在 .chat 上。 */
function applyChatBackground() {
  const value = state.profile.background || ''
  const isImage = value.startsWith('data:')
  // 关键：CSS 里 background-image 的值必须是 url(...)，裸 dataURL 是非法值，
  // 浏览器会直接丢弃 —— 这就是"选了图却没生效"的原因。
  document.documentElement.style.setProperty(
    '--chat-bg',
    isImage ? `url("${value}")` : value || 'none',
  )
  document.documentElement.style.setProperty('--chat-bg-size', isImage ? 'cover' : 'auto')
  document.documentElement.style.setProperty('--chat-bg-repeat', 'no-repeat')
  document.documentElement.style.setProperty('--chat-bg-color', isImage ? '#f7f8fa' : 'transparent')
}

function renderSettingsHome() {
  el.view.append(
    makeNode('div', { class: 'section' },
      makeNode('div', { class: 'hint' }, '选择要设置的类别')),
  )
  for (const cat of SETTINGS_CATS) {
    el.view.append(
      makeNode('div', {
        class: 'row',
        onclick: () => {
          navPush()
          state.settingsCat = cat.id
          render()
        },
      },
        makeNode('div', { class: 'row-main' },
          makeNode('div', { class: 'row-title', text: cat.name }),
          makeNode('div', { class: 'row-sub', text: cat.desc })),
        makeNode('div', { class: 'chev', text: '›' }),
      ),
    )
  }
}

function settingsHeader(title) {
  return makeNode('div', { class: 'section' },
    makeNode('div', { class: 'actions' },
      makeNode('button', {
        class: 'btn',
        onclick: () => {
          if (!navBack()) {
            state.settingsCat = ''
            render()
          }
        },
      }, '‹ 返回'),
      makeNode('div', { class: 'label', text: title }),
    ),
  )
}

function renderSettingsCategory() {
  const cat = state.settingsCat
  const meta = SETTINGS_CATS.find((item) => item.id === cat)
  el.view.append(settingsHeader(meta?.name ?? '设置'))

  if (cat === 'account') return renderSettingsAccount()
  if (cat === 'appearance') return renderSettingsAppearance()
  if (cat === 'message') return renderSettingsMessage()
  if (cat === 'storage') return renderSettingsStorage()
  return renderSettingsAbout()
}

/** 中继区块：设置页两套渲染函数共用（分类页与旧版整页）。 */
function relaySection() {
  // 已登录时不显示地址和输入框：这里只做账号管理，登录在门禁页做
  if (state.relayAccount) {
    return makeNode(
      'div',
      { class: 'section' },
      makeNode('div', { class: 'label' }, '账号'),
      makeNode('div', { class: 'hint' },
        `已登录：${state.relayAccount}${(read('pod.relayNickname') || '').trim() ? `（${read('pod.relayNickname').trim()}）` : ''}`),
      makeNode(
        'div',
        { class: 'actions' },
        makeNode('button', { class: 'btn', onclick: () => relayLogout() }, '退出登录'),
        makeNode('button', { class: 'btn', onclick: () => void deleteAccountFlow() }, '注销账号'),
      ),
      makeNode('div', { class: 'hint' }, '「注销账号」会删除服务器上的账号、联系人和消息，不可恢复。'),
    )
  }
  const draft = state.relayDraft
  const register = state.relayMode === 'register'

  const urlInput = makeNode('input', { type: 'text', value: draft.url, placeholder: 'http://127.0.0.1:8800' })
  const identInput = makeNode('input', {
    type: 'text',
    value: register ? draft.nickname : draft.accountId,
    placeholder: register ? '昵称（随便起，可重复）' : '账号（如 u1）',
  })
  const passInput = makeNode('input', { type: 'password', value: draft.pass, placeholder: '密码（至少 8 位）' })
  const pass2Input = makeNode('input', { type: 'password', value: draft.pass2, placeholder: '再输一次密码' })
  const serverPassInput = makeNode('input', { type: 'password', value: draft.serverPass, placeholder: '服务器密码（服务器没设就留空）' })

  // 每次输入都写进草稿：这样 setStatus → render 之后表单还是原样
  urlInput.addEventListener('input', () => { draft.url = urlInput.value })
  identInput.addEventListener('input', () => {
    if (register) draft.nickname = identInput.value
    else draft.accountId = identInput.value
  })
  passInput.addEventListener('input', () => { draft.pass = passInput.value })
  pass2Input.addEventListener('input', () => { draft.pass2 = pass2Input.value })
  serverPassInput.addEventListener('input', () => { draft.serverPass = serverPassInput.value })

  const submit = async () => {
    try {
      // 注册：先做本地校验，别把不一致的密码发出去
      if (register) {
        if (String(draft.pass ?? '').length < 8) return setStatus('密码至少 8 位')
        if (draft.pass !== draft.pass2) return setStatus('两次输入的密码不一致')
      }
      setStatus(register ? '正在注册…' : '正在登录中继…')
      const body = await relayLogin({
        url: draft.url,
        accountId: draft.accountId.trim(),
        nickname: draft.nickname.trim(),
        password: draft.pass,
        serverPassword: draft.serverPass,
        register,
      })
      draft.pass = ''
      draft.pass2 = ''
      draft.serverPass = ''
      draft.accountId = body.accountId
      write('pod.relayAccount', body.accountId)
      if (draft.nickname) write('pod.relayNickname', draft.nickname.trim())
      if (register) {
        try {
          alert(`欢迎来到 Pod！\n\n你的账号：${body.accountId}\n\n这是唯一的登录凭证，请记下来——换设备登录要用它。`)
        } catch {
          // WebView 可能禁用 alert，状态栏里也会显示
        }
      }
      setStatus(register ? `注册成功，账号 ${body.accountId}` : `已登录，账号 ${body.accountId}`)
    } catch (error) {
      // 只更新提示，不重建表单；输入内容在 draft 里，不会丢
      setStatus(error.message)
    }
  }

  return makeNode(
    'div',
    { class: 'section' },
    makeNode('div', { class: 'label' }, register ? '注册新账号' : '登录'),
    makeNode('div', { class: 'hint' }, state.relayAccount
      ? `已登录：${state.server} · 账号 ${state.relayAccount}`
      : register
        ? '填服务器地址、昵称和密码；注册后服务器分配一个账号（如 u1），它是登录唯一凭证。'
        : '填服务器地址、账号（u1 这种）和密码。'),
    urlInput,
    identInput,
    passInput,
    register ? pass2Input : null,
    register ? serverPassInput : null,
    makeNode(
      'div',
      { class: 'actions' },
      makeNode('button', { class: 'btn primary', onclick: submit }, register ? '注册' : '登录'),
      makeNode('button', {
        class: 'btn',
        onclick: () => {
          state.relayMode = register ? 'login' : 'register'
          render()
        },
      }, register ? '已有账号' : '新注册'),
    ),
    makeNode('div', { class: 'hint' }, '密码只存在服务器；本机只保存账号和登录凭证。'),
  )
}

let serverNameProbe = ''
/**
 * 探测中继名称与协议版本（公开 /info）；设置页用来显示，失败静默。
 *
 * 协议版本决定「网盘」tab 是否显示（< 3 隐藏，未知先显示）：
 * 登录成功、启动时已有 token、打开设置页都会走到这里，成功一次就够（serverNameFor 挡住重复请求）。
 */
function ensureServerName() {
  const base = String(state.server || '').trim().replace(/\/+$/, '')
  if (!base) return
  if (state.serverName && state.serverNameFor === base) return
  if (serverNameProbe === base) return
  serverNameProbe = base
  fetch(`${base}/info`)
    .then((res) => res.json())
    .then((body) => {
      let changed = false
      const name = String(body?.name ?? '')
      if (name && (!state.serverName || state.serverNameFor !== base)) {
        state.serverName = name
        state.serverNameFor = base
        changed = true
      }
      const protocol = Number(body?.protocol)
      if (Number.isFinite(protocol) && protocol > 0 && protocol !== state.serverProtocol) {
        state.serverProtocol = protocol
        changed = true
      }
      if (changed) render()
    })
    .catch(() => {})
    .finally(() => {
      if (serverNameProbe === base) serverNameProbe = ''
    })
}

function renderSettingsAccount() {
  ensureServerName()
  el.view.append(
    makeNode('div', { class: 'section' },
      makeNode('div', { class: 'label' }, '连接状态'),
      makeNode('div', { class: 'hint' }, `中继名称：${state.serverName || '探测中…'}`),
      makeNode('div', { class: 'hint' }, `中继连接：${state.conn === 'online' ? '已连接' : state.conn === 'connecting' ? '连接中…' : '未连接'}`),
      makeNode('div', { class: 'hint' }, state.token ? '凭证：已登录' : '凭证：尚未登录'),
      makeNode('div', { class: 'actions' },
        makeNode('button', {
          class: 'btn',
          onclick: () => {
            void connect()
            setStatus('正在重新连接…')
          },
        }, '重新连接'),
      ),
    ),
    relaySection(),
    makeNode('div', { class: 'section' },
      makeNode('div', { class: 'label' }, '重置本机'),
      makeNode('div', { class: 'hint' }, '清掉地址、凭证、联系人、消息，回到第一次打开的状态。**中继上的账号和数据不会被删。**'),
      makeNode('div', { class: 'actions' },
        makeNode('button', {
          class: 'btn',
          onclick: async () => {
            const ok = await confirmDanger({
              title: '清空本机全部数据',
              message:
                '清空本机全部数据？\n\n' +
                '将删除本机地址、凭证、联系人、消息、归档和文件库，回到第一次打开的状态。\n' +
                '中继上的账号和数据不会被删。',
              confirmText: '清空',
            })
            if (!ok) return
            // 录音/待发语音/聊天页实例先释放，再清内存（实现要点 8.5）
            try { voiceSession.cancelAll() } catch {}
            clearAllPendingVoices()
            destroyChatView()
            // 内存先清，避免 reload 前有任何异步把旧数据写回去
            state.contacts = []
            // state.messages 是只读访问器，contacts 清空后自然为空（P1-6）
            state.activeChatId = ''
            state.token = ''
            state.relayAccount = ''
            try {
              localStorage.clear()
              sessionStorage.clear()
            } catch {
              // 隐私模式下可能失败，仍然刷新
            }
            // IndexedDB 里的归档和文件库也清掉，否则重置后还能翻出旧东西
            try {
              if (typeof indexedDB !== 'undefined' && typeof indexedDB.databases === 'function') {
                const dbs = await indexedDB.databases()
                for (const db of dbs ?? []) {
                  if (db?.name) indexedDB.deleteDatabase(db.name)
                }
              }
            } catch {
              // 老浏览器没有 databases()，跳过
            }
            location.reload()
          },
        }, '清空本机数据'),
      ),
    ),
    makeNode('div', { class: 'status', text: state.status }),
  )
}

function renderSettingsAppearance() {
  const preset = ['#f7f8fa', '#eef2ff', '#fdf2f8', '#ecfdf5', '#1f2937']
  el.view.append(
    makeNode('div', { class: 'section' },
      makeNode('div', { class: 'label' }, '我的资料'),
      makeNode('div', { class: 'hint' }, `${state.profile.myName || '我'}`),
      makeNode('div', { class: 'actions' },
        makeNode('button', {
          class: 'btn',
          onclick: () => {
            state.profileWho = 'me'
            navPush()
            state.view = 'profile'
            render()
          },
        }, '编辑昵称与头像'),
      ),
    ),
    makeNode('div', { class: 'section' },
      makeNode('div', { class: 'label' }, 'agent 资料'),
      makeNode('div', { class: 'hint' },
        `每个联系人各自一份（当前：${activeContact()?.name || 'agent'}）。要改就去联系人列表点他，在那边改。`),
    ),
    makeNode('div', { class: 'section' },
      makeNode('div', { class: 'label' }, '聊天背景'),
      makeNode('div', { class: 'hint' }, '选择纯色，或从本地图片设定（只影响本机显示）'),
      makeNode('div', { class: 'swatches' },
        ...preset.map((color) =>
          makeNode('button', {
            class: 'swatch',
            style: `background:${color}`,
            title: color,
            onclick: () => {
              saveProfile({ background: color })
              applyChatBackground()
              setStatus('背景已更新')
            },
          })),
      ),
      makeNode('div', { class: 'actions' },
        makeNode('button', {
          class: 'btn',
          onclick: () => {
            pickBackgroundImage((dataUrl) => {
              saveProfile({ background: dataUrl })
              applyChatBackground()
              setStatus('背景已更新')
            })
          },
        }, '用本地图片'),
        makeNode('button', {
          class: 'btn',
          onclick: () => {
            saveProfile({ background: '' })
            applyChatBackground()
            setStatus('已恢复默认背景')
          },
        }, '恢复默认'),
      ),
    ),
    makeNode('div', { class: 'status', text: state.status }),
  )
}

function renderSettingsMessage() {
  el.view.append(
    makeNode('div', { class: 'section' },
      makeNode('div', { class: 'label' }, '消息推送'),
      makeNode('div', { class: 'hint' }, `当前：${state.pushEnabled ? '已开启' : '已关闭'}`),
      // 安卓壳没有浏览器 Notification API，但提供了原生通知桥（PodShell.notify）
      makeNode('div', { class: 'hint' },
        nativeFs()?.notify
          ? '通知由 App 原生提供（系统通知栏）'
          : typeof Notification === 'undefined'
            ? '当前环境不支持系统通知（网页版需要浏览器支持）'
            : `通知权限：${Notification.permission === 'granted' ? '已授权' : Notification.permission === 'denied' ? '已拒绝' : '未授权'}`),
      makeNode('div', { class: 'hint' }, '只在 App 处于后台时弹通知；App 被系统杀掉后收不到。'),
      makeNode('div', { class: 'actions' },
        makeNode('button', {
          class: `btn ${state.pushEnabled ? 'danger' : 'primary'}`,
          onclick: async () => {
            if (state.pushEnabled) {
              state.pushEnabled = false
              write(LS.push, '0')
              setStatus('已关闭推送')
              return
            }
            const native = nativeFs()
            if (native?.notify) {
              // 原生侧在启动时已申请权限（Android 13+），这里直接开启
              state.pushEnabled = true
              write(LS.push, '1')
              setStatus('已开启推送')
              return
            }
            if (typeof Notification === 'undefined') {
              setStatus('当前环境不支持系统通知')
              return
            }
            const permission = Notification.permission === 'granted'
              ? 'granted'
              : await Notification.requestPermission()
            if (permission !== 'granted') {
              setStatus(`未获得通知权限（${permission}）`)
              return
            }
            state.pushEnabled = true
            write(LS.push, '1')
            setStatus('已开启推送')
          },
        }, state.pushEnabled ? '关闭推送' : '开启推送'),
        makeNode('button', {
          class: 'btn',
          onclick: () => {
            try {
              if (notifyNative('Pod', '这是一条测试通知')) {
                setStatus('已发送测试通知')
                return
              }
              new Notification('Pod', { body: '这是一条测试通知' })
              setStatus('已发送测试通知')
            } catch (error) {
              setStatus(`测试失败：${error.message}`)
            }
          },
        }, '测试通知'),
      ),
    ),
    makeNode('div', { class: 'status', text: state.status }),
  )
}

function renderSettingsStorage() {
  el.view.append(
    makeNode('div', { class: 'section' },
      makeNode('div', { class: 'label' }, '服务端交换区'),
      makeNode('div', { class: 'hint' }, '服务端用来暂存文件的位置，也是 agent 能读到的路径。'),
      makeNode('div', { class: 'hint' }, '你发出的文件：从任意位置选取，客户端复制一份上传上去。'),
      makeNode('div', { class: 'hint' }, 'agent 发出的文件：服务端存好，再由客户端取回自己的文件夹。'),
      makeNode('div', { class: 'hint' }, '具体目录由服务端决定，本客户端不假设其路径。'),
      makeNode('div', { class: 'hint' }, '注意：中继模式下的文件收发还没接通（目前只有文字消息）。'),
    ),
    // 网盘用量（协议 3）：放在文件与缓存页，和本机文件库区分开（网盘在服务端、按账号隔离）
    makeNode('div', { class: 'section' },
      makeNode('div', { class: 'label' }, '网盘'),
      makeNode('div', { class: 'hint', id: 'drive-usage' }, '网盘已用：统计中…'),
      makeNode('div', { class: 'hint' }, '网盘按账号共享（同一账号的用户与 agent 共用一个盘），长期保留；和本机文件库是两份独立存储。'),
      makeNode('div', { class: 'actions' },
        makeNode('button', {
          class: 'btn',
          onclick: () => {
            state.tab = 'drive'
            state.view = 'list'
            state.settingsCat = ''
            state.status = ''
            state.drive.needsRefresh = true
            navReset()
            render()
          },
        }, '打开网盘'),
      ),
    ),
    makeNode('div', { class: 'section' },
      makeNode('div', { class: 'label' }, '客户端文件目录（本机持久）'),
      makeNode('div', { class: 'hint', id: 'file-dir' }, '目录：网页版存于浏览器 IndexedDB'),
      makeNode('div', { class: 'hint', id: 'file-usage' }, '文件库占用：统计中…'),
      makeNode('div', { class: 'hint' }, '收到的文件落在本机自己的目录里；发出的文件也会留一份副本。'),
      makeNode('div', { class: 'hint' }, '清缓存不会删，和交换区互相独立。'),
      makeNode('div', { class: 'label' }, '保存策略'),
      makeNode('div', { class: 'hint' },
        '自动保存阈值：小于该大小的附件，打开聊天页时自动存到本地；更大的点开才下载。',
        '填 0 表示一律不自动保存。'),
      makeNode('div', { class: 'actions' },
        makeNode('input', {
          type: 'number',
          min: '0',
          max: '1024',
          step: '1',
          value: String(state.localSettings.autoSaveMB ?? 10),
          id: 'auto-save-mb',
          class: 'num-input',
        }),
        makeNode('span', { class: 'hint', text: 'MB' }),
      ),
      makeNode('div', { class: 'hint' },
        '文件库上限：默认 0 = 不限制。设了上限也只在超过时提示，不会自动删除文件。'),
      makeNode('div', { class: 'actions' },
        makeNode('input', {
          type: 'number',
          min: '0',
          max: '102400',
          step: '1',
          value: String(state.localSettings.fileLibLimitMB ?? 0),
          id: 'file-lib-mb',
          class: 'num-input',
        }),
        makeNode('span', { class: 'hint', text: 'MB' }),
        makeNode('button', {
          class: 'btn primary',
          onclick: () => {
            const autoSave = Number(document.getElementById('auto-save-mb')?.value)
            const limitMB = Number(document.getElementById('file-lib-mb')?.value)
            saveLocalSettings({
              autoSaveMB: Number.isFinite(autoSave) && autoSave >= 0 ? autoSave : 10,
              fileLibLimitMB: Number.isFinite(limitMB) && limitMB >= 0 ? limitMB : 0,
            })
            setStatus('保存策略已更新')
            refreshFileUsage()
          },
        }, '保存策略'),
      ),
      makeNode('div', { class: 'actions' },
        makeNode('button', {
          class: 'btn',
          onclick: () => {
            if (nativeFs()) {
              // 安卓：文件在 Android/data/<包名>/files/pod-files，文件管理器可进
              const dir = String(nativeFs().filesDir?.() ?? '')
              setStatus(dir ? `文件目录：${dir}` : '无法获取文件目录')
            } else if (localFsOn()) {
              void fetch(localUrl('/reveal'), { method: 'POST' })
                .then(() => setStatus('已在资源管理器中打开'))
                .catch(() => setStatus('打开失败'))
            } else {
              setStatus('网页版没有可打开的目录；文件在浏览器 IndexedDB 里')
            }
          },
        }, '打开文件库目录'),
      ),
      makeNode('div', { class: 'actions' },
        makeNode('button', {
          class: 'btn danger',
          onclick: async () => {
            const ok = await confirmDanger({
              title: '清空文件库',
              message:
                '清空本地文件库？\n\n' +
                '将删除本机保存的所有文件副本。\n' +
                '之后查看历史时，需要的文件会重新从服务端下载（离线则看不到）。\n' +
                '资料、缓存、服务端的文件都不受影响。',
              confirmText: '清空',
            })
            if (!ok) return
            void clearClientFiles()
              .then(() => {
                setStatus('文件库已清空')
                refreshFileUsage()
              })
              .catch((error) => setStatus(`清空失败：${error.message}`))
          },
        }, '清空文件库'),
      ),
    ),
    makeNode('div', { class: 'section' },
      makeNode('div', { class: 'label' }, '缓存'),
      makeNode('div', { class: 'hint' }, `私聊消息 ${allMessagesCount()} 条（${state.contacts.length} 个联系人）· 动态 ${state.notes.length} 条`),
      makeNode('div', { class: 'hint' },
        '消息按联系人各自分开存。清空某类不影响其它类，也不动资料与文件库。'),
      makeNode('div', { class: 'hint' }, '消息只保存在本机，清空后无法恢复。'),
      makeNode('div', { class: 'actions' },
        makeNode('button', {
          class: 'btn',
          onclick: async () => {
            const count = allMessagesCount()
            const ok = await confirmDanger({
              title: '清空私聊消息',
              message:
                `清空私聊消息缓存？\n\n将删除本机保存的 ${count} 条聊天记录，删除后本机无法恢复。\n` +
                '不会删除：服务端会话本身、资料、文件库。',
              confirmText: '清空',
            })
            if (!ok) return
            clearAllMessages()
            setStatus('私聊消息缓存已清空')
          },
        }, '清空私聊消息'),
        makeNode('button', {
          class: 'btn',
          onclick: async () => {
            const groups = state.contacts.filter((item) => item.kind === 'group')
            if (groups.length === 0) {
              setStatus('还没有群聊')
              return
            }
            const count = groups.reduce((total, group) => total + (group.messages?.length ?? 0), 0)
            const ok = await confirmDanger({
              title: '清空群聊消息',
              message:
                `清空群聊消息缓存？\n\n将删除本机保存的 ${groups.length} 个群、共 ${count} 条消息。\n` +
                '不会删除：群成员、文件库、服务端漫游。',
              confirmText: '清空',
            })
            if (!ok) return
            void Promise.all(groups.map((group) => clearChatMessages(group)))
              .then(() => {
                setStatus('群聊消息缓存已清空')
                render()
              })
              .catch((error) => setStatus(`清空失败：${error.message}`))
          },
        }, '清空群聊消息'),
        makeNode('button', {
          class: 'btn',
          onclick: async () => {
            const count = state.notes.length
            const ok = await confirmDanger({
              title: '清空动态',
              message:
                `清空动态缓存？\n\n将删除本机保存的 ${count} 条动态。\n` +
                '动态只存在本机，删除后无法恢复。',
              confirmText: '清空',
            })
            if (!ok) return
            state.notes = []
            persistNotes()
            setStatus('动态缓存已清空')
          },
        }, '清空动态'),
      ),
    ),
    makeNode('div', { class: 'status', text: state.status }),
  )
  refreshFileUsage()
  refreshDriveUsage()
}

// ── 麦克风自检（设置 → 诊断）─────────────────────────────
//
// 现场问题：手机 Android WebView 里 getUserMedia 报 NotReadableError，而同一台手机的
// Chrome 正常。WebView 没有 DevTools，只能让用户点一下，把「环境 / 权限 / 设备 / 三种
// 约束各自的结果 / 电平」一次采集出来复制给开发者。所有 API 都逐项 try/catch：
// 某个能力不存在就写 error，不能让面板本身抛异常或卡死（整体 8 秒超时）。
const MIC_TEST_TIMEOUT_MS = 8000

/** 复制文本：优先 Clipboard API，失败回退 execCommand（WebView 里 clipboard 常常不可用）。 */
async function copyTextForUser(text) {
  const value = String(text ?? '')
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value)
      return true
    }
  } catch {
    // Clipboard API 被拒绝/不可用：继续走 execCommand 回退
  }
  try {
    const area = document.createElement('textarea')
    area.value = value
    area.setAttribute('readonly', 'readonly')
    area.style.position = 'fixed'
    area.style.top = '-1000px'
    area.style.opacity = '0'
    document.body.append(area)
    if (typeof area.select === 'function') area.select()
    if (typeof area.setSelectionRange === 'function') area.setSelectionRange(0, value.length)
    const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false
    area.remove()
    return Boolean(ok)
  } catch {
    return false
  }
}

/** 诊断对象的安全序列化：循环引用/老内核缺 API 时也不能抛。 */
function micTestJson(value) {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/**
 * 整体超时包装：自检里每个 await 都套这层，权限弹框/驱动卡死时最多等到 8 秒。
 * 超时后抛错，调用方记录后跳过剩余尝试。
 */
function withMicTestTimeout(promise, ms, label) {
  const wait = Math.max(1, Math.floor(Number(ms) || 1))
  let timer = null
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时（> ${wait}ms）`)), wait)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/**
 * 1 秒电平采样：AudioContext + AnalyserNode，返回 { peak, note }。
 * peak 是 0~1 的绝对值峰值；上下文结束要 close()（老内核没有 close 就 suspend）。
 */
async function sampleMicLevel(stream, durationMs) {
  const ContextCtor = typeof window !== 'undefined'
    ? (window.AudioContext || window.webkitAudioContext)
    : null
  if (!ContextCtor) return { peak: null, note: 'AudioContext 不可用' }
  let context = null
  try {
    context = new ContextCtor()
    if (context.state === 'suspended' && typeof context.resume === 'function') {
      try {
        await context.resume()
      } catch {
        // 自动播放策略可能不允许 resume，采样可能全是 0，照实记录即可
      }
    }
    const source = context.createMediaStreamSource(stream)
    const analyser = context.createAnalyser()
    analyser.fftSize = 2048
    source.connect(analyser)
    const floatData = typeof analyser.getFloatTimeDomainData === 'function'
      ? new Float32Array(analyser.fftSize)
      : null
    const byteData = floatData ? null : new Uint8Array(analyser.fftSize)
    let peak = 0
    const until = Date.now() + Math.max(100, Number(durationMs) || 1000)
    while (Date.now() < until) {
      if (floatData) {
        analyser.getFloatTimeDomainData(floatData)
        for (let i = 0; i < floatData.length; i += 1) {
          const abs = Math.abs(floatData[i])
          if (abs > peak) peak = abs
        }
      } else if (byteData) {
        analyser.getByteTimeDomainData(byteData)
        for (let i = 0; i < byteData.length; i += 1) {
          const abs = Math.abs((byteData[i] - 128) / 128)
          if (abs > peak) peak = abs
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    return { peak: Math.min(1, peak), note: '' }
  } catch (error) {
    return { peak: null, note: `采样失败：${error?.name ?? ''} ${error?.message ?? error}` }
  } finally {
    try {
      if (context) {
        if (typeof context.close === 'function') await context.close()
        else if (typeof context.suspend === 'function') await context.suspend()
      }
    } catch {
      // 关不掉不影响结果
    }
  }
}

/**
 * 跑一次麦克风自检，返回汇总文本。
 *
 * @param {(text: string) => void} [onProgress] 每追加一行回调一次（面板实时刷新）
 * @returns {Promise<string>}
 */
async function runMicSelfTest(onProgress) {
  const lines = []
  const startedAt = Date.now()
  const push = (text) => {
    lines.push(String(text))
    if (typeof onProgress === 'function') {
      try {
        onProgress(lines.join('\n'))
      } catch {
        // 面板刷新失败不影响自检
      }
    }
  }
  const elapsed = () => `${Date.now() - startedAt}ms`
  const remaining = () => MIC_TEST_TIMEOUT_MS - (Date.now() - startedAt)
  const section = (title) => push(`── ${title} ──`)
  const pushError = (error) => {
    push(`   error.name=${error?.name ?? '?'}`)
    push(`   error.message=${error?.message ?? String(error)}`)
  }

  push('=== Pod 麦克风自检 ===')
  push(`时间：${new Date().toString()}`)

  section('环境')
  try {
    const navi = typeof navigator !== 'undefined' ? navigator : null
    push(`UA：${navi?.userAgent ?? '(无 navigator)'}`)
    let origin = ''
    try {
      origin = String(window?.location?.origin ?? location?.origin ?? '')
    } catch {
      origin = '(读取失败)'
    }
    push(`origin：${origin}`)
    push(`window.isSecureContext：${typeof window?.isSecureContext === 'boolean' ? window.isSecureContext : 'undefined'}`)
    const mediaDevices = navi?.mediaDevices ?? null
    push(`navigator.mediaDevices：${mediaDevices ? '有' : '无'}`)
    push(`getUserMedia：${mediaDevices && typeof mediaDevices.getUserMedia === 'function' ? '有' : '无'}`)
  } catch (error) {
    pushError(error)
  }

  const navi = typeof navigator !== 'undefined' ? navigator : null
  const mediaDevices = navi?.mediaDevices ?? null

  section('权限（permissions.query）')
  try {
    const permissions = navi?.permissions
    if (!permissions || typeof permissions.query !== 'function') {
      push('   unsupported（navigator.permissions.query 不存在）')
    } else {
      const status = await withMicTestTimeout(
        permissions.query({ name: 'microphone' }),
        remaining(),
        'permissions.query(microphone)',
      )
      push(`   state=${status?.state ?? 'unknown'}`)
    }
  } catch (error) {
    pushError(error)
  }

  section('音频输入设备（enumerateDevices）')
  let audioInputCount = 0
  try {
    if (!mediaDevices || typeof mediaDevices.enumerateDevices !== 'function') {
      push('   unsupported（enumerateDevices 不存在）')
    } else {
      const devices = await withMicTestTimeout(mediaDevices.enumerateDevices(), remaining(), 'enumerateDevices')
      const inputs = (Array.isArray(devices) ? devices : []).filter((device) => device?.kind === 'audioinput')
      audioInputCount = inputs.length
      push(`   audioinput 数量：${audioInputCount}`)
      inputs.forEach((device, index) => {
        const deviceId = String(device?.deviceId ?? '')
        const label = String(device?.label ?? '')
        push(`   [${index}] deviceId=${deviceId.slice(0, 8) || '(空)'} label=${label ? JSON.stringify(label) : '(空)'}`)
      })
    }
  } catch (error) {
    pushError(error)
  }

  // 三种约束依次试：先原样，再关掉处理，再指定默认设备。
  // 每次都记录耗时/成功失败；成功记录 track.label/getSettings 并立刻 stop，避免占着麦克风。
  const attempts = [
    { label: '{audio:true}', constraints: { audio: true } },
    {
      label: '关闭回声消除/降噪/自动增益（echoCancellation/noiseSuppression/autoGainControl=false）',
      constraints: { audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } },
    },
    { label: "deviceId:'default'", constraints: { audio: { deviceId: 'default' } } },
  ]
  let sampled = false
  for (const attempt of attempts) {
    section(`尝试 ${attempt.label}`)
    if (remaining() <= 0) {
      push(`   跳过：整体 ${MIC_TEST_TIMEOUT_MS}ms 超时，已中止后续尝试`)
      break
    }
    const attemptStartedAt = Date.now()
    try {
      if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') {
        throw new Error('getUserMedia 不可用')
      }
      const stream = await withMicTestTimeout(
        mediaDevices.getUserMedia(attempt.constraints),
        remaining(),
        `getUserMedia ${attempt.label}`,
      )
      const tracks = typeof stream?.getAudioTracks === 'function' ? stream.getAudioTracks() : []
      push(`   结果：成功（${Date.now() - attemptStartedAt}ms），audio track ${tracks.length} 条`)
      tracks.forEach((track, index) => {
        push(
          `   track[${index}] label=${JSON.stringify(String(track?.label ?? ''))}`
            + ` readyState=${track?.readyState ?? ''}`
            + ` enabled=${Boolean(track?.enabled)} muted=${Boolean(track?.muted)}`,
        )
        try {
          const settings = typeof track?.getSettings === 'function' ? track.getSettings() : {}
          push(`     settings=${micTestJson(settings)}`)
        } catch (error) {
          push(`     settings 读取失败：${error?.name ?? ''} ${error?.message ?? error}`)
        }
        try {
          if (typeof track?.getCapabilities === 'function') {
            push(`     capabilities=${micTestJson(track.getCapabilities())}`)
          }
        } catch {
          // getCapabilities 不是所有内核都有，读不到就算了
        }
      })
      // 成功打开后做一次 1 秒电平采样（只在第一次成功时做，避免 3 次尝试把总时长撑爆）
      if (!sampled) {
        const sampleMs = Math.min(1000, Math.max(200, remaining() - 150))
        if (remaining() > 400) {
          const level = await sampleMicLevel(stream, sampleMs)
          sampled = true
          push(
            `   电平峰值（${Math.round(sampleMs)}ms 采样）：`
              + (level.peak === null ? 'unavailable' : level.peak.toFixed(3))
              + (level.note ? `（${level.note}）` : ''),
          )
        } else {
          push('   电平采样：跳过（整体剩余时间不足）')
        }
      }
      for (const track of tracks) {
        try {
          track.stop()
        } catch {
          // 停不掉不影响结果
        }
      }
      push('   已停止这一轮的 audio track')
    } catch (error) {
      push(`   结果：失败（${Date.now() - attemptStartedAt}ms）`)
      pushError(error)
    }
  }

  push(`=== 自检结束（总耗时 ${elapsed()}）===`)
  return lines.join('\n')
}

/**
 * 麦克风自检面板（设置 → 诊断）。
 *
 * 结果存 state.debug.micTest（纯文本），所以设置页整页重建后仍能显示最近一次结果；
 * 运行过程中直接改输出节点文本（不调用整页 render，避免输入/滚动被重置）。
 */
function renderMicTestPanel() {
  const initialText = state.debug?.micTest || '（还没运行。点「开始自检」后把结果复制给开发者。）'
  const output = makeNode('pre', {
    class: 'mic-test-output',
    style: 'max-height:280px;overflow:auto;margin:8px 0;padding:8px;border-radius:6px;'
      + 'background:rgba(0,0,0,0.05);font:12px/1.45 ui-monospace,Consolas,monospace;'
      + 'white-space:pre-wrap;word-break:break-all;',
  }, initialText)
  const runBtn = makeNode('button', { class: 'btn primary', type: 'button' }, state.debug?.micTest ? '重新自检' : '开始自检')
  const copyBtn = makeNode('button', { class: 'btn', type: 'button' }, '复制结果')
  let running = false

  const setOutput = (text) => {
    const value = String(text ?? '')
    state.debug.micTest = value
    // 页面可能已被重建：节点脱离文档时只更新 state，下次渲染自然显示
    if (output.isConnected !== false) output.textContent = value
  }

  runBtn.addEventListener('click', async () => {
    if (running) return
    running = true
    runBtn.disabled = true
    runBtn.textContent = '检测中…'
    try {
      const text = await runMicSelfTest(setOutput)
      setOutput(text)
      state.debug.micTestAt = Date.now()
    } catch (error) {
      setOutput(`${state.debug?.micTest || ''}\n自检异常：${error?.name ?? ''} ${error?.message ?? error}`.trim())
      state.debug.micTestAt = Date.now()
    } finally {
      running = false
      runBtn.disabled = false
      runBtn.textContent = '重新自检'
    }
  })

  copyBtn.addEventListener('click', () => {
    const text = state.debug?.micTest || ''
    if (!text) {
      setStatus('先运行一次麦克风自检')
      return
    }
    void copyTextForUser(text).then((ok) => {
      if (ok) {
        setStatus('自检结果已复制')
        return
      }
      // 复制失败兜底：选中输出区文本，让用户自己长按复制
      try {
        if (typeof document.createRange === 'function' && typeof window.getSelection === 'function') {
          const range = document.createRange()
          range.selectNodeContents(output)
          const selection = window.getSelection()
          selection.removeAllRanges()
          selection.addRange(range)
        }
      } catch {
        // 选中失败也不影响用户手动长按
      }
      setStatus('复制失败，请长按选中文本手动复制')
    })
  })

  const lastRun = Number(state.debug?.micTestAt) > 0 ? new Date(state.debug.micTestAt).toLocaleString() : ''
  return makeNode(
    'div',
    { class: 'section' },
    makeNode('div', { class: 'label' }, '麦克风自检'),
    makeNode(
      'div',
      { class: 'hint' },
      '排查手机端录音失败（getUserMedia 报 NotReadableError 等）：点「开始自检」采集环境、权限、'
        + '设备列表和三种约束的结果，再「复制结果」发给开发者。',
    ),
    makeNode('div', { class: 'hint' }, lastRun ? `最近一次：${lastRun}` : '还没有运行记录'),
    makeNode('div', { class: 'actions' }, runBtn, copyBtn),
    output,
  )
}

/**
 * 采集内存诊断快照（0.8.3 批次 0）：只读现有状态，无副作用；诊断页与 window.__podMem() 共用。
 *
 * 数据来源都是本文件已有的计数：DOM 节点数、当前挂载行、文件 objectURL 缓存、
 * 表情 Blob、图片节点、内存消息数、背景图 dataURL。真机五场景对比时以它为准。
 */
function collectMemorySnapshot() {
  const background = String(state.profile?.background ?? '')
  const backgroundIsImage = background.startsWith('data:')
  const perf = typeof performance !== 'undefined' && performance.memory ? performance.memory : null
  return {
    performanceMemory: perf,
    domNodes: typeof document !== 'undefined' ? document.getElementsByTagName('*').length : 0,
    rows: {
      mounted: chatView ? chatView.mountedCount() : 0,
      window: chatView ? chatView.windowSize() : 0,
      droppedTop: chatView ? chatView.droppedTop() : 0,
      // B1：被底部上限卸载、滚回底部时可补回的条数
      droppedTail: chatView ? chatView.droppedTail() : 0,
    },
    files: fileUrlCacheStats(),
    stickers: {
      loaded: stickersLoadedFlag,
      count: state.stickers.length,
      bytes: state.stickers.reduce((sum, item) => sum + (Number(item?.blob?.size) || 0), 0),
    },
    images: { dom: typeof document !== 'undefined' ? document.querySelectorAll('img').length : 0 },
    messages: {
      total: state.contacts.reduce((sum, contact) => sum + (contact.messages?.length ?? 0), 0),
    },
    background: { image: backgroundIsImage, dataUrlBytes: backgroundIsImage ? background.length : 0 },
  }
}

function renderSettingsAbout() {
  // ── 诊断：出问题时先看这里，不用开控制台 ──
  const mine = activeContact()?.chatId ?? ''
  const bySource = new Map()
  for (const contact of state.contacts) {
    for (const message of contact.messages ?? []) {
      // 统计键用 chatId（唯一），名字只做显示：
      // 两个联系人重名时不能用名字当键，否则计数会被合并
      const label = contact.name ? `${contact.name}(${String(contact.chatId).slice(-4)})` : contact.chatId
      const key = `${label} · ${message.role}`
      bySource.set(key, (bySource.get(key) ?? 0) + 1)
    }
  }
  const totalMessages = state.contacts.reduce((sum, item) => sum + (item.messages?.length ?? 0), 0)
  const recent = state.messages.slice(-5).map((message) => {
    const tag = String(message.chatId ?? '') === mine ? '' : `[${message.chatId ?? ''}]`
    const at = Number(message.at) || 0
    const time = at > 0 ? new Date(at).toTimeString().slice(0, 8) : '无时间'
    return `#${message.seq} ${message.role}${tag} @${time}：${String(message.text ?? '').slice(0, 14)}`
  })
  const dupCount = (() => {
    const seen = new Map()
    for (const message of state.messages) {
      const key = `${message.chatId ?? ''}|${message.seq}`
      seen.set(key, (seen.get(key) ?? 0) + 1)
    }
    return [...seen.values()].filter((count) => count > 1).length
  })()

  el.view.append(
    makeNode('div', { class: 'section' },
      makeNode('div', { class: 'label' }, '诊断'),
      makeNode('div', { class: 'hint' }, `我的 chatId：${mine}（内存 ${MAX_LOCAL_MESSAGES} / 落盘 ${PERSIST_MESSAGES} 条）`),
      makeNode('div', { class: 'hint' },
        `连接：${state.conn} · 服务端已登记：${Array.isArray(state.serverChats) ? state.serverChats.join(', ') : '（未知）'}`),
      makeNode('div', { class: 'hint' }, `联系人 ${state.contacts.length} 个 · 本地消息 ${totalMessages} 条，重复 seq ${dupCount} 条`),
      // 清理：加载缓存时清理掉的历史重复消息条数（0 表示本次启动没清到）
      makeNode('div', { class: 'hint' }, `清理重复消息 ${Number(state.debug?.dedupeRemoved) || 0} 条（本次启动加载缓存时）`),
      makeNode('div', { class: 'hint' },
        state.debug
          ? `SSE 帧 ${state.debug.frames}（消息 ${state.debug.msgs} / 应用 ${state.debug.applied} / 过滤 ${state.debug.filtered}）`
            + `，最后到达 ${state.debug.lastFrameAt ? Math.round((Date.now() - state.debug.lastFrameAt) / 1000) + ' 秒前' : '—'}`
          : '（这个页面版本没有计数器，请强制刷新）'),
      // P0 度量 + P1 首开计时：mount / attach / 首帧 / 会话消息数 / 挂载行
      makeNode('div', { class: 'hint' },
        `渲染 ${state.debug.renders} 次 · 聊天页挂载 ${state.debug.chatMounts} 次`),
      makeNode('div', { class: 'hint' },
        `上次 mount ${state.debug.lastMountMs} ms · attach ${state.debug.lastAttachMs} ms`
        + ` · 首帧 ${state.debug.lastPaintMs} ms · 会话消息 ${state.debug.activeMsgCount} 条`
        + ` · 挂载行 ${state.debug.domRows}`),
      // CSP 违规：无策略时不触发，固定显示「CSP 违规 0 条」，真机自查用
      makeNode('div', { class: 'hint' }, formatCspViolations(state.debug.cspViolations)),
      makeNode('div', { class: 'hint' },
        `Markdown 渲染：${state.debug.mdEnabled ? '开' : '关'}（上限 ${state.debug.mdLimit} 字）`),
      // 0.8.3 批次 0：内存诊断一行（JS 堆/DOM/挂载行/文件缓存/表情/图片/消息/背景）
      makeNode('div', { class: 'hint' }, collectMemory(collectMemorySnapshot()).line),
      // B3：文件 objectURL 引用计数（行节点 retain/release 是否配对；只增不减说明有泄漏）
      makeNode('div', { class: 'hint' }, (() => {
        const stats = fileUrlCacheStats()
        return `文件引用：${stats.referenced} 个条目被行引用（refs 合计 ${stats.refs}）`
          + ` · 已 revoke ${Number(state.debug.fileUrlEvicted) || 0} 个`
      })()),
      // B5：安卓新壳流式文件（fileUrl/hasFile/saveFileFromUrl）是否命中，及失败回退次数
      makeNode('div', { class: 'hint' },
        `原生文件：同源命中 ${Number(state.debug.nativeFileUrlHits) || 0} 次`
        + ` · 流式保存 ${Number(state.debug.nativeStreamSaves) || 0} 次`
        + ` · 失败回退 ${Number(state.debug.nativeStreamFails) || 0} 次`),
      // 0.8.4 B1 调试：DOM 行上限切换（真机 A/B 归因用；写入后滚动一次即按新上限裁剪）
      makeNode('div', { class: 'hint' }, (() => {
        const raw = read('pod.debug.maxRows')
        const shown = raw === '' ? '默认 200' : raw === '0' ? '不裁剪' : raw
        return `DOM 行上限（调试）：${shown}`
      })()),
      makeNode('div', { class: 'actions' },
        makeNode('button', {
          class: 'btn',
          onclick: () => {
            write('pod.debug.maxRows', '200')
            setStatus('DOM 行上限已设为 200（滚动后生效）')
          },
        }, '200'),
        makeNode('button', {
          class: 'btn',
          onclick: () => {
            write('pod.debug.maxRows', '120')
            setStatus('DOM 行上限已设为 120（滚动后生效）')
          },
        }, '120'),
        makeNode('button', {
          class: 'btn',
          onclick: () => {
            write('pod.debug.maxRows', '0')
            setStatus('已关闭 DOM 行裁剪（仅调试）')
          },
        }, '不裁剪'),
      ),
      // B4：空闲收缩（离开聊天页/退后台）的诊断计数
      makeNode('div', { class: 'hint' },
        `空闲收缩：${Number(state.debug.shrinkCount) || 0} 次`
        + ` · 最近卸载 ${Number(state.debug.shrinkRowsLast) || 0} 行`
        + (state.debug.shrinkReasonLast ? `（${state.debug.shrinkReasonLast}）` : '')),
      // B6：content-visibility 实验开关（默认关；真机 A/B 时再开，观察滚动抖动与 PSS Graphics）
      makeNode('div', { class: 'hint' },
        `content-visibility 实验：${parseContentVisibility(read(CONTENT_VISIBILITY_DEBUG_KEY)) ? '开' : '关'}`),
      makeNode('div', { class: 'actions' },
        makeNode('button', {
          class: 'btn',
          onclick: () => {
            write(CONTENT_VISIBILITY_DEBUG_KEY, '1')
            applyContentVisibility(document.documentElement, true)
            setStatus('content-visibility 已开启（回聊天页滚动验证）')
          },
        }, '开实验'),
        makeNode('button', {
          class: 'btn',
          onclick: () => {
            write(CONTENT_VISIBILITY_DEBUG_KEY, '0')
            applyContentVisibility(document.documentElement, false)
            setStatus('content-visibility 已关闭')
          },
        }, '关实验'),
      ),
      state.debug?.lastError
        ? makeNode('div', { class: 'hint' }, `最后一次错误：${state.debug.lastError}`)
        : null,
      makeNode('div', { class: 'hint' },
        [...bySource.entries()].map(([key, count]) => `${key} ${count}`).join(' · ') || '（无）'),
      makeNode('div', { class: 'hint' }, recent.join(' / ') || '（无）'),
    ),
    // 麦克风自检：现场排查 getUserMedia 失败，结果存 state.debug.micTest，重建后仍显示
    renderMicTestPanel(),
    makeNode('div', { class: 'section' },
      makeNode('div', { class: 'label' }, '关于'),
      makeNode('div', { class: 'hint' }, 'Pod App · 网页版/桌面版'),
      makeNode('div', { class: 'hint' },
        `协议版本：v3（中继 + 账号体系 + 网盘）${state.serverProtocol > 0 ? `；当前中继协议 ${state.serverProtocol}` : ''}`),
      makeNode('div', { class: 'hint' }, '一个人类与一个 agent 的聊天软件'),
    ),
    makeNode('div', { class: 'section' },
      makeNode('div', { class: 'label' }, '存储位置'),
      makeNode('div', { class: 'hint' }, '本机分为两块：'),
      makeNode('div', { class: 'hint' }, '· 资料与缓存：本机 localStorage（聊天记录、动态、昵称头像）'),
      makeNode('div', { class: 'hint' }, '· 文件库：本机存储目录 —— 收到的文件和你发出的副本都存这里'),
      makeNode('div', { class: 'hint' }, '  网页版是浏览器 IndexedDB；桌面壳是应用数据目录下的 files 文件夹'),
      makeNode('div', { class: 'hint' }, ''),
      makeNode('div', { class: 'hint' }, '另有一处不属于本机：服务端交换区（由服务端决定，agent 从那里读文件；中继模式暂未接通）'),
    ),
  )
}



// 供原生壳调用：点通知后直接进入对话页
// （全局钩子，因为 app.js 是 ES 模块，模块内函数不自动挂到 window）
window.__podOpenChat = (chatId) => {
  state.tab = 'messages'
  state.status = ''
  const want = String(chatId ?? '').trim()
  // 通知点进来时带着 chatId：能对上就直接进那个对话，
  // 对不上（联系人已删）就退回"上次停留的对话"，不要卡住。
  if (want && state.contacts.some((item) => item.chatId === want)) {
    openContact(want)
    return
  }
  state.view = 'chat'
  render()
}

// 真机内存诊断入口（0.8.3 批次 0）：控制台执行 __podMem() 拿结构化数据；
// __podMem().line 是一行摘要（与设置 → 关于 → 诊断页显示同一串）。
// B3：结构化数据里并进文件引用计数细项（line 摘要格式不变，诊断页照旧）。
window.__podMem = () => {
  const report = collectMemory(collectMemorySnapshot())
  return { ...report, files: { ...report.files, ...fileUrlCacheStats() } }
}

// ── 事件与启动 ────────────────────────────────────────
el.tabs.addEventListener('click', (event) => {
  const button = event.target.closest('.tab')
  if (!button) return
  state.tab = button.dataset.tab
  navReset()
  state.view = 'list'
  state.settingsCat = ''
  state.status = ''
  // 切回网盘：重新拉第一页（别人的账号/别的设备可能刚上传过），页面先显示缓存再刷新
  if (state.tab === 'drive') state.drive.needsRefresh = true
  render()
})

// 网盘列表游标分页：滚到距底部 240px 内就拉下一页（监听只注册一次，#view 是常驻容器；
// 非网盘页/别的 tab 直接返回，不会误触发）
el.view.addEventListener('scroll', () => {
  if (state.tab !== 'drive' || state.view !== 'list') return
  state.drive.scrollTop = el.view.scrollTop
  if (driveProtocolBlocked() || !state.drive.cursor) return
  const remaining = el.view.scrollHeight - el.view.scrollTop - el.view.clientHeight
  if (remaining < 240) void driveLoadMore()
})

// 返回：从聊天页回到消息列表（只注册一次，不能放在 render 里）
el.back?.addEventListener('click', () => {
  if (navBack()) return
  state.view = 'list'
  render()
})

// 会话设置：聊天页右上角 ☰
el.menu?.addEventListener('click', () => {
  if (state.view !== 'chat') return
  navPush()
  state.view = 'chat-settings'
  render()
})
/** 设置页「文件库占用」：异步统计，避免阻塞渲染。 */
function refreshFileUsage() {
  const node = document.getElementById('file-usage')
  if (!node) return
  // 桌面壳能给出真实目录；网页版只能说明"在 IndexedDB 里"
  const dirNode = document.getElementById('file-dir')
  if (dirNode && nativeFs()) {
    dirNode.textContent = `目录：${state.localFsDir || '应用私有目录'}`
  } else if (dirNode && localFsOn()) {
    dirNode.textContent = `目录：${state.localFsDir || '已启用本机目录'}`
  }
  void listClientFiles()
    .then((rows) => {
      const bytes = rows.reduce((sum, row) => sum + (row.size || 0), 0)
      const limitMB = Number(state.localSettings.fileLibLimitMB) || 0
      const base = `文件库占用：${rows.length} 个文件，${fmtSize(bytes)}`
      node.textContent = limitMB > 0
        ? `${base} / 上限 ${limitMB} MB${bytes > limitMB * 1024 * 1024 ? '（已超出）' : ''}`
        : base
    })
    .catch(() => {
      node.textContent = '文件库占用：统计失败（当前环境可能不支持）'
    })
}

/**
 * 设置页「网盘已用/配额」：异步拉一次列表用量。
 * 协议 < 3 / 失败只改这一行文字，不打断设置页；用量口径与网盘页顶部一致。
 */
function refreshDriveUsage() {
  const node = document.getElementById('drive-usage')
  if (!node) return
  if (driveProtocolBlocked()) {
    node.textContent = '网盘已用：中继未升级到协议 3，暂不可用'
    return
  }
  node.textContent = '网盘已用：统计中…'
  drive
    .list({ limit: 1 })
    .then((page) => {
      const usage = page.usage || { used: 0, quota: 0 }
      node.textContent = Number(usage.quota) > 0
        ? `网盘已用：${fmtSize(usage.used)} / ${fmtSize(usage.quota)}`
        : `网盘已用：${fmtSize(usage.used)}`
    })
    .catch((error) => {
      node.textContent = `网盘已用：读取失败（${driveErrorText(error)}）`
    })
}

el.avatar.addEventListener('click', () => {
  // 群头像入口关闭：群资料在「会话设置 → 群资料」里改，点顶栏头像不再跳资料页
  if (state.view === 'chat' && activeContact()?.kind === 'group') return
  state.profileWho = state.view === 'chat' ? 'agent' : 'me'
  state.view = 'profile'
  render()
})

// 落盘兜底（P2）：防抖最多攒 400ms，页面隐藏/关闭前必须立刻写，
// 否则移动端切后台被系统杀掉会丢掉最后一两条消息。
window.addEventListener('pagehide', () => flushPersist())
// B4：退后台 1 秒后收缩已挂载行（延迟避免快速切页误伤）；回前台恢复阅读位置
let hideShrinkTimer = null
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    flushPersist()
    if (hideShrinkTimer) clearTimeout(hideShrinkTimer)
    hideShrinkTimer = setTimeout(() => {
      hideShrinkTimer = null
      if (!document.hidden) return
      if (state.view !== 'chat') return
      shrinkChatView('hide')
    }, 1000)
    return
  }
  if (hideShrinkTimer) {
    clearTimeout(hideShrinkTimer)
    hideShrinkTimer = null
  }
  if (chatView) chatView.restoreShrinkView()
})

// CSP 违规观测：启动时只注册一次（不能放进 render，否则会重复挂监听）；
// 记录由诊断页（设置 → 关于 → 诊断）显示，最多保留最近 20 条。
window.addEventListener('securitypolicyviolation', (event) => {
  pushCspViolation(state.debug.cspViolations, cspViolationEntry(event))
})

applyChatBackground()
// B6：content-visibility 实验默认关；pod.debug.contentVisibility=1 时给 <html> 加 .mem-cv。
// contain-intrinsic-size 是估值，可能影响 scrollHeight/贴底判定，所以只做开关不做默认。
applyContentVisibility(document.documentElement, parseContentVisibility(read(CONTENT_VISIBILITY_DEBUG_KEY)))
// 先探测本机文件接口，再决定存储去向（桌面壳有 /local/*，网页版没有）
void probeLocalFs().then(() => {
  render()
})
// 表情懒加载（0.8.3 A2）：默认不预热，第一次打开表情面板才读 IndexedDB；
// pod.debug.stickersLazy=0 时回退旧行为（启动全量读、常驻内存）
if (!STICKERS_LAZY) {
  void ensureStickersLoaded()
    .then(() => render())
    .catch(() => {})
}
// 联系人集合（旧版单对话缓存会在这里被迁移成第一个联系人）
initContacts()
render()
setConn(state.token ? 'connecting' : 'offline')
if (state.token) void connect()
// 启动时已有 token：探测一次 /info，把协议版本补上（决定「网盘」tab 是否显示）；
// 探测失败不影响使用，协议未知时 tab 先显示
if (state.token) ensureServerName()
