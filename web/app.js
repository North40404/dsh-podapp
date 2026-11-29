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
import { archiveKey, pickOlder, splitOverflow } from './archive.mjs'

// 内存里最多保留多少条（超过就归档到 IndexedDB）
// 调试旋钮：localStorage['pod.debug.maxMessages'] 改成小值就能在几十条时验证归档
const MAX_LOCAL_MESSAGES = Number(
  (typeof localStorage !== 'undefined' && localStorage.getItem('pod.debug.maxMessages')) || 0,
) || 800
// 写入 localStorage 的上限（比内存小：localStorage 只有几 MB）。
// 与内存上限联动：调试旋钮设成 20 时，落盘也只存 20，这样才测得到归档。
const PERSIST_MESSAGES = Math.min(500, MAX_LOCAL_MESSAGES)

migrateLegacyCache()

const state = {
  tab: 'messages',
  /** 'list' | 'chat' | 'profile' | 'moment-edit' */
  view: 'list',
  editingNoteId: '',
  /** 设置页当前打开的大类；空 = 分类首页 */
  settingsCat: '',
  /** 'me' | 'agent' —— 当前查看的资料页 */
  profileWho: 'agent',
  server: read(LS.server) || 'http://127.0.0.1:8787',
  token: read(LS.token) || '',
  messages: parse(read(LS.messages), []),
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
   * 联系人（每个对应一个 chatId）。
   * 结构：{ chatId, name, avatar, messages[], seq, draft, unread, lastAt }
   */
  contacts: [],
  /** 当前打开的对话（chatId） */
  activeChatId: '',
  /** 已上传、等待随下一条消息发出的附件 */
  pending: [],
  /** 上传中提示 */
  uploading: false,
  /** 安卓原生桥是否可用 */
  nativeFs: false,
  /** 桌面壳的本机文件接口是否可用 */
  localFs: false,
  localFsDir: '',
  /** 文件 id -> objectURL（内存映射，重绘不重复建） */
  fileUrls: {},
  /** 文件策略：{ autoSaveMB, fileLibLimitMB } */
  localSettings: parse(read('pod.localSettings'), null) ?? { autoSaveMB: 10, fileLibLimitMB: 0 },
  /** 已收藏的表情 */
  stickers: [],
  /** 表情面板是否展开 */
  stickerPanel: false,
  stream: null,
  /** 诊断计数：收到多少 SSE 帧、应用了多少条消息、最后一条帧的时间 */
  debug: { frames: 0, msgs: 0, applied: 0, filtered: 0, lastFrameAt: 0, lastError: '' },
}

const el = {
  title: document.getElementById('title'),
  view: document.getElementById('view'),
  conn: document.getElementById('conn'),
  tabs: document.getElementById('tabs'),
  avatar: document.getElementById('avatar'),
  back: document.getElementById('back'),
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
    else if (key === 'text') node.textContent = value
    else node.setAttribute(key, value)
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue
    node.append(child instanceof Node ? child : document.createTextNode(String(child)))
  }
  return node
}

let statusTimer = null
/** 设置提示，并在若干秒后自动清掉，避免"上传失败"一直挂在那里。 */
function setStatus(text, autoClearMs = 6000) {
  state.status = text
  if (statusTimer) clearTimeout(statusTimer)
  if (text && autoClearMs > 0) {
    statusTimer = setTimeout(() => {
      statusTimer = null
      state.status = ''
      render()
    }, autoClearMs)
  }
  render()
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

/** 存一份文件。meta: { name, mime, size } */
async function saveClientFile(id, blob, meta) {
  const native = nativeFs()
  if (native) {
    const saved = native.saveFile(id, meta?.name ?? '', meta?.mime ?? blob.type, await blobToBase64(blob))
    delete state.fileUrls[id]
    if (saved < 0) throw new Error('本机保存失败')
    return
  }
  if (localFsOn()) {
    const res = await fetch(localUrl('/save', { id, name: meta?.name ?? '', mime: meta?.mime ?? blob.type }), {
      method: 'POST',
      body: blob,
    })
    delete state.fileUrls[id]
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
  delete state.fileUrls[id]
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
    for (const url of Object.values(state.fileUrls)) URL.revokeObjectURL(url)
    state.fileUrls = {}
    return
  }
  if (localFsOn()) {
    await fetch(localUrl('/clear'), { method: 'POST' })
    for (const url of Object.values(state.fileUrls)) URL.revokeObjectURL(url)
    state.fileUrls = {}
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
  for (const url of Object.values(state.fileUrls)) URL.revokeObjectURL(url)
  state.fileUrls = {}
}

/**
 * 取文件的显示地址：先本地库，没有就下载并保存。
 * 返回 objectURL；失败返回 null（调用方回退到服务端直链）。
 */
async function resolveFileUrl(id, meta, persist = true) {
  if (state.fileUrls[id]) return state.fileUrls[id]
  const saved = await getClientFile(id).catch(() => null)
  if (saved?.blob) {
    const url = URL.createObjectURL(saved.blob)
    state.fileUrls[id] = url
    return url
  }
  try {
    const res = await fetch(`${state.server}/files/${encodeURIComponent(id)}?token=${encodeURIComponent(state.token)}`)
    if (!res.ok) return null
    const blob = await res.blob()
    // 小文件自动存；大文件只给临时 objectURL，等用户明确要下载时再落盘
    const limit = autoSaveLimit()
    if (persist && limit > 0 && blob.size <= limit) {
      await saveClientFile(id, blob, { name: meta?.name, mime: meta?.mime })
    }
    const url = URL.createObjectURL(blob)
    state.fileUrls[id] = url
    return url
  } catch {
    return null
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
  render()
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
  render()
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
  } catch (error) {
    state.status = `表情发送失败：${error.message}`
  }
  render()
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
  let adopted = 0
  state.messages = state.messages.map((item) => {
    const tag = String(item?.chatId ?? '')
    if (tag === '' || tag === 'private') {
      adopted += 1
      return { ...item, chatId: next }
    }
    return item
  })

  state.profile = { ...state.profile, agentChatId: next }
  write('pod.profile', JSON.stringify(state.profile))
  if (adopted > 0) {
    try {
      persistMessages()
    } catch {
      // 缓存写不进去也不影响本次运行
    }
  }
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

/** 当前打开的对话；没有 activeChatId 时退回第一个。 */
function activeContact() {
  return state.contacts.find((item) => item.chatId === state.activeChatId) ?? state.contacts[0] ?? null
}

/** 把内存里的联系人写回 localStorage（消息按对话分键存）。 */
function persistContacts() {
  const meta = state.contacts.map(({ messages, ...rest }) => rest)
  write(CONTACTS_KEY, JSON.stringify(meta))
  for (const contact of state.contacts) {
    // 只落盘最近 PERSIST_MESSAGES 条：更早的在 IndexedDB 归档里，需要时再读回来
    const recent = (contact.messages ?? []).slice(-PERSIST_MESSAGES)
    write(contactStorageKey(contact.chatId), JSON.stringify(recent))
  }
}

/**
 * 首次启动 / 升级：把旧的单对话缓存迁移成一个联系人。
 * 之后从 pod.contacts 读回；消息本身按 chatId 分开存。
 */
function initContacts() {
  const saved = parse(read(CONTACTS_KEY), null)
  if (Array.isArray(saved) && saved.length > 0) {
    state.contacts = saved.map((item) => ({
      ...item,
      messages: parse(read(contactStorageKey(item.chatId)), []),
    }))
    const first = state.contacts[0]
    state.activeChatId = first.chatId
    state.messages = first.messages
    state.seq = Number(first.seq) || 0
    state.draft = first.draft ?? ''
    return
  }
  // 迁移：旧版只有一个对话（消息在 state.messages 里）
  const chatId = ensureAgentChatId()
  state.contacts = [
    {
      chatId,
      name: state.profile.agentName || 'agent',
      avatar: state.profile.agentAvatar || '',
      messages: state.messages,
      seq: state.seq,
      draft: state.draft ?? '',
      unread: 0,
      lastAt: 0,
    },
  ]
  state.activeChatId = chatId
  persistContacts()
}

/** 切到某个对话：先把当前对话存回去，再装载目标对话。 */
function openContact(chatId) {
  const target = state.contacts.find((item) => item.chatId === chatId)
  if (!target) return
  persistMessages()
  state.activeChatId = target.chatId
  state.messages = target.messages
  state.seq = Number(target.seq) || 0
  state.draft = target.draft ?? ''
  target.unread = 0
  persistContacts()
  navPush()
  state.view = 'chat'
  render()
}

/** 打开归档库（复用文件库同一个 IndexedDB）。 */
function openArchiveDb() {
  return openFileDb()
}

/** 把一批消息写进归档（异步、失败不打扰用户）。 */
async function archiveMessages(chatId, list) {
  if (list.length === 0 || !('indexedDB' in window)) return
  try {
    const db = await openArchiveDb()
    await new Promise((resolve, reject) => {
      const tx = db.transaction(MESSAGE_STORE, 'readwrite')
      const store = tx.objectStore(MESSAGE_STORE)
      for (const item of list) store.put({ ...item, key: archiveKey(chatId, item.seq) })
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  } catch (error) {
    state.debug.lastError = `archive: ${error?.message ?? error}`
  }
}

/** 读某对话比 beforeSeq 更早的一页（升序）。 */
async function readOlderMessages(chatId, beforeSeq, pageSize = 50) {
  if (!('indexedDB' in window)) return []
  const db = await openArchiveDb()
  const prefix = String(chatId)
  const range = IDBKeyRange.bound(`${prefix}|`, `${prefix}|~`, false, false)
  const rows = await new Promise((resolve, reject) => {
    const tx = db.transaction(MESSAGE_STORE, 'readonly')
    const store = tx.objectStore(MESSAGE_STORE)
    const found = []
    const request = store.openCursor(range, 'prev')
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) return resolve(found)
      const value = cursor.value
      if (Number(value?.seq) < Number(beforeSeq) && found.length < Math.max(pageSize * 4, pageSize)) {
        found.push(value)
      }
      cursor.continue()
    }
    request.onerror = () => reject(request.error)
  })
  const page = pickOlder(rows, beforeSeq, pageSize)
  return page.map(({ key, ...message }) => message)
}

/**
 * 加载更早的一页消息（从归档里取）。
 *
 * 只改内存、不写回 localStorage：写回会立刻又被上限裁掉，等于白读。
 * 滚动位置按"高度差"补偿，避免加载后视口跳走。
 */
async function loadOlderMessages(contact) {
  if (!contact || state.loadingOlder) return
  const oldestSeq = Number(contact.messages[0]?.seq) || 0
  if (oldestSeq <= 0) return
  state.loadingOlder = true
  const list = el.view.querySelector('.chat-list')
  const beforeHeight = list ? list.scrollHeight : 0
  const beforeScroll = list ? list.scrollTop : 0
  try {
    const older = await readOlderMessages(contact.chatId, oldestSeq, 50)
    if (older.length === 0) return
    contact.messages = [...older, ...contact.messages]
    if (contact.chatId === state.activeChatId) state.messages = contact.messages
    render()
    requestAnimationFrame(() => {
      const next = el.view.querySelector('.chat-list')
      if (!next) return
      next.scrollTop = beforeScroll + (next.scrollHeight - beforeHeight)
    })
  } catch (error) {
    state.debug.lastError = `loadOlder: ${error?.message ?? error}`
  } finally {
    state.loadingOlder = false
  }
}

function persistMessages() {
  // 超出内存上限的旧消息：先归档到 IndexedDB，再从内存裁掉。
  // 这样"翻不到更早"就变成"往上滚一点就能加载"。
  const { keep, overflow } = splitOverflow(state.messages, MAX_LOCAL_MESSAGES)
  if (overflow.length > 0) {
    const chatId = activeContact()?.chatId ?? ''
    if (chatId) void archiveMessages(chatId, overflow)
  }
  state.messages = keep
  const contact = activeContact()
  if (contact) {
    contact.messages = state.messages
    contact.seq = state.seq
    contact.draft = state.draft ?? ''
    if (state.messages.length > 0) {
      contact.lastAt = Number(state.messages[state.messages.length - 1]?.at) || contact.lastAt || 0
    }
    persistContacts()
  }
  write(LS.messages, JSON.stringify(state.messages))
  write(LS.seq, String(state.seq))
}

/** 生成一个没被任何联系人用过的 8 位数字 chatId。 */
function freshChatId() {
  const used = new Set(state.contacts.map((item) => item.chatId))
  let next = ''
  do {
    next = String(Math.floor(10000000 + Math.random() * 90000000))
  } while (used.has(next))
  return next
}

/** 新建一个联系人（本地生成 chatId，需要人到桥接设置页登记后才能真正收发）。 */
function addContact(name) {
  const contact = {
    chatId: freshChatId(),
    name: String(name || '').trim() || 'agent',
    avatar: '',
    messages: [],
    seq: 0,
    draft: '',
    unread: 0,
    lastAt: 0,
  }
  state.contacts.push(contact)
  persistContacts()
  state.activeChatId = contact.chatId
  state.messages = contact.messages
  state.seq = 0
  state.draft = ''
  state.profileWho = 'agent'
  navPush()
  state.view = 'profile'
  setStatus(`已新建联系人，chatId ${contact.chatId}（去桥接设置页登记后才能收发）`)
  render()
  return contact
}

/** 删除联系人（连同它的本地消息）。 */
function removeContact(chatId) {
  const index = state.contacts.findIndex((item) => item.chatId === chatId)
  if (index < 0) return
  const [removed] = state.contacts.splice(index, 1)
  write(contactStorageKey(removed.chatId), '[]')
  const next = state.contacts[0]
  state.activeChatId = next?.chatId ?? ''
  state.messages = next?.messages ?? []
  state.seq = Number(next?.seq) || 0
  state.draft = next?.draft ?? ''
  persistContacts()
  persistMessages()
  navReset()
  state.view = 'list'
  setStatus('联系人已删除')
  render()
}

/** 所有联系人合计多少条消息。 */
function allMessagesCount() {
  return state.contacts.reduce((sum, item) => sum + (item.messages?.length ?? 0), 0)
}

/** 清空所有联系人的消息（不动联系人本身）。 */
function clearAllMessages() {
  for (const contact of state.contacts) {
    contact.messages = []
    contact.seq = 0
    contact.unread = 0
  }
  state.messages = []
  state.seq = 0
  persistContacts()
  persistMessages()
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

/**
 * 把 fetch 抛出的底层错误包成人能看懂的话。
 * 地址填错时浏览器只会给 "Failed to fetch"，用户完全不知道是地址问题。
 */
async function requestJson(path, options = {}) {
  let res
  try {
    res = await fetch(`${state.server}${path}`, options)
  } catch (error) {
    throw new Error(`无法连接到 ${state.server}（请检查地址、端口与网络）`)
  }
  const body = await res.json().catch(() => null)
  if (!res.ok || !body?.ok) {
    const reason = body?.error ?? `HTTP ${res.status}`
    throw new Error(reason === 'invalid_code' ? '配对码不正确' : reason === 'code_expired' ? '配对码已过期，请重新生成' : reason === 'code_used' ? '配对码已被使用' : reason)
  }
  return body
}

async function pair(code) {
  const body = await requestJson('/pair', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: String(code).trim(), deviceName: 'Pod App' }),
  })
  state.token = body.token
  write(LS.token, state.token)
}

async function sendText(text, attachments = []) {
  if (!state.token) throw new Error('尚未配对')
  const contact = activeContact()
  if (!contact) throw new Error('没有联系人')
  const clientMsgId = `m-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const payload = { clientMsgId, chatId: contact.chatId, text }
  if (attachments.length > 0) payload.attachments = attachments.map((item) => ({ id: item.id }))
  const res = await fetch(`${state.server}/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${state.token}` },
    body: JSON.stringify(payload),
  })
  const body = await res.json().catch(() => null)
  if (!res.ok || !body?.ok) throw new Error(body?.error ?? `HTTP ${res.status}`)
  showTyping()
}

let typingTimer = null

function showTyping() {
  state.typing = true
  if (typingTimer) clearTimeout(typingTimer)
  typingTimer = setTimeout(() => {
    typingTimer = null
    state.typing = false
    render()
  }, TYPING_TIMEOUT_MS)
  render()
}

function clearTyping() {
  if (typingTimer) {
    clearTimeout(typingTimer)
    typingTimer = null
  }
  state.typing = false
}

/**
 * 消息去重键。
 *
 * 不能只看 seq：桥接重启后编号会重来，新旧 seq 可能撞车。
 * 加上 chatId / 时间戳 / 文本前缀后，重复投递能认出、真新消息不会误杀。
 */
function messageKey(item) {
  return `${item.chatId ?? ''}|${item.seq}|${item.at ?? 0}|${String(item.text ?? '').slice(0, 40)}`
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
  // 去重放在最前面：重连时会把每个对话最近 50 条重发一遍，
  // 非当前对话之前没做去重，导致每次重连都重复入账、未读固定增长。
  const key = messageKey(message)
  if (contact.messages.some((item) => messageKey(item) === key)) return

  // 不是当前打开的那个对话：只累加未读，消息进它的缓存
  if (contact.chatId !== state.activeChatId || state.view !== 'chat') {
    contact.messages.push(message)
    contact.messages.sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || a.seq - b.seq)
    {
      const { keep, overflow } = splitOverflow(contact.messages, MAX_LOCAL_MESSAGES)
      if (overflow.length > 0) void archiveMessages(contact.chatId, overflow)
      contact.messages = keep
    }
    if (message.role === 'agent') {
      contact.unread = (Number(contact.unread) || 0) + 1
      contact.lastAt = Number(message.at) || contact.lastAt || 0
      notify(message.text, contact.name, contact.chatId)
    }
    persistContacts()
    render()
    return
  }

  state.messages.push(message)
  state.debug.applied += 1
  // 排序：**先按时间**，seq 只做同一毫秒的兜底。
  // 不能只按 seq——不同对话各有自己的数轴（private 到过 700 多，自己的才 20 几），
  // 混在一起排会把旧对话的消息插到中间，表现为"新消息显示在错误的位置"。
  state.messages.sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || a.seq - b.seq)
  if (message.seq > state.seq) state.seq = message.seq

  if (message.role === 'agent') {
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
    render()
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
    const sinceMap = {}
    for (const contact of state.contacts) sinceMap[contact.chatId] = 0
    const since = encodeURIComponent(JSON.stringify(sinceMap))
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
      while (index >= 0) {
        const block = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        handleSseBlock(block)
        index = buffer.indexOf('\n\n')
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
    if (frame.type === 'welcome') {
      setConn('online')
      const mine = activeContact()?.chatId ?? ''
      if (Array.isArray(frame.chats)) {
        state.serverChats = frame.chats.map((row) => String(row.chatId))
      }
      if (mine && !chatRegistered(mine)) {
        state.status = `这个 chatId（${mine}）还没在桥接设置里登记，消息发不出去`
      }
      // 重启判断只看**自己这个对话**的 seq（V2 每个 chatId 各自一条数轴）
      const own = Array.isArray(frame.chats) ? frame.chats.find((row) => String(row.chatId) === mine) : null
      const serverSeq = own ? Number(own.lastSeq) || 0 : Number(frame.lastSeq) || 0
      // 只有"服务端确实有编号、而且比本地小"才是桥接重启/编号回退；
      // serverSeq === 0 表示这个对话在桥接那边还没发过消息（例如刚配对新 chatId），
      // 这时清空缓存会把升级前的历史一起删掉，只需要把本地水位归零。
      if (Number.isFinite(serverSeq) && serverSeq === 0 && state.seq > 0) {
        state.seq = 0
      } else if (Number.isFinite(serverSeq) && serverSeq < state.seq) {
        // 服务端 seq 比本地小 = 桥接重启过，它的编号从 1 重新开始。
        // 本地缓存里同样有 1、2、3… 的旧消息，新消息会被当成"重复"丢掉，
        // 所以必须把本地缓存一起清掉，重新收。
        clearAllMessages()
        state.status = '连接已重置，本地缓存已清空'
      }
      render()
    } else if (frame.type === 'msg') {
      applyMessage(frame.message)
    } else if (frame.type === 'closed') {
      clearTyping()
      setConn('offline')
      state.status = `连接已断开（${frame.reason ?? '未知原因'}），点「重新连接」`
      render()
    }
  }
}

// ── 视图 ──────────────────────────────────────────────
const TAB_TITLE = {
  messages: '消息',
  contacts: '联系人',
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

function render() {
  // 聊天页的顶栏代表"这个对话"：显示 agent 的名称与头像，并提供返回
  const inChat = state.view === 'chat'
  el.view.classList.toggle('no-pad', inChat)
  if (el.back) el.back.hidden = !inChat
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
  }
  el.view.replaceChildren()


  if (state.view === 'chat') return renderChat()
  if (state.view === 'profile') return renderProfile()
  if (state.view === 'moment-edit') return renderMomentEditor()

  if (state.tab === 'messages') return renderMessages()
  if (state.tab === 'contacts') return renderContacts()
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
  for (const contact of state.contacts) {
    const last = contact.messages[contact.messages.length - 1]
    const unread = Number(contact.unread) || 0
    el.view.append(
      makeNode(
        'div',
        {
          class: 'row',
          onclick: () => openContact(contact.chatId),
        },
        avatarNode(contact.avatar, contact.name || 'agent', 'row'),
        makeNode(
          'div',
          { class: 'row-main' },
          makeNode('div', { class: 'row-title', text: contact.name || 'agent' }),
          makeNode('div', {
            class: 'row-sub',
            text: last ? `${last.role === 'agent' ? '' : '我：'}${previewText(last)}` : '还没有消息',
          }),
        ),
        unread > 0
          ? makeNode('div', { class: 'badge', text: unread > 99 ? '99+' : String(unread) })
          : null,
        makeNode('div', { class: 'row-sub', text: last ? fmtTime(last.at) : '' }),
      ),
    )
  }
}

function fileUrl(attachment) {
  return `${state.server}/files/${encodeURIComponent(attachment.id)}?token=${encodeURIComponent(state.token)}`
}

function fmtSize(bytes) {
  const value = Number(bytes) || 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / 1024 / 1024).toFixed(1)} MB`
}

// ── 图片预览层 ────────────────────────────────────────────────────────
// 为什么不用新窗口/新页面：WebView 里那是导航，返回键会退回上一页并重载整个 SPA。
let imageViewerEl = null

/** 打开大图：点空白/关闭按钮/返回键都能退出；点图片切换 1x ↔ 2x。 */
function openImageViewer(src, name = '') {
  closeImageViewer()
  const image = makeNode('img', { class: 'viewer-image', src })
  const caption = makeNode('div', { class: 'viewer-caption', text: name })
  const close = makeNode('button', { class: 'viewer-close', text: '×' })
  const overlay = makeNode('div', { class: 'image-viewer' }, image, close, caption)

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
    state.messages = contact.messages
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
  if (imageViewerEl) {
    closeImageViewer()
    return true
  }
  return navBack()
}

/** 把一条消息里的附件渲染成节点：图片内联（含 GIF，浏览器原生播放），其它是文件卡片。 */
function attachmentNodes(attachments, persist = true) {
  const list = Array.isArray(attachments) ? attachments : []
  return list.map((attachment) => {
    const url = fileUrl(attachment)
    const isImage = String(attachment.mime ?? '').startsWith('image/')
    if (isImage) {
      const img = makeNode('img', { alt: attachment.name ?? '', loading: 'lazy' })
      // 先给一个服务端直链兜底，再异步换成已保存到本地的副本
      img.src = url
      void resolveFileUrl(attachment.id, attachment, persist).then((localUrl) => {
        if (localUrl) img.src = localUrl
      })
      // 不用 <a href>：WebView 里那是一次页面导航（历史多一页、返回键会重载 SPA），
      // 而且 target=_blank 在 WebView 里打不开。改成应用内预览层，返回键也能分层处理。
      img.classList.add('zoomable')
      const holder = makeNode('div', { class: 'attach-image' }, img)
      holder.addEventListener('click', (event) => {
        event.preventDefault()
        openImageViewer(img.currentSrc || img.src, attachment.name ?? '')
      })
      return holder
    }
    const card = makeNode('a', { class: 'attach-file', href: url, target: '_blank', rel: 'noreferrer', download: attachment.name ?? '' },
      makeNode('div', { class: 'attach-icon', text: '📄' }),
      makeNode('div', { class: 'attach-main' },
        makeNode('div', { class: 'attach-name', text: attachment.name ?? '文件' }),
        makeNode('div', { class: 'attach-size', text: fmtSize(attachment.size) })))
    // 点击时先尝试存进本地文件库；存好后再交给浏览器下载，这样离线也有副本
    card.addEventListener('click', (event) => {
      if (card.dataset.saved === '1') return
      event.preventDefault()
      // 安卓 WebView 不处理下载：必须交给壳层的系统下载管理器，
      // 否则点 apk/zip 这类"无法显示"的类型毫无反应（txt 只是被 WebView 内联打开，看着像正常）。
      const native = nativeFs()
      if (native?.downloadFile) {
        native.downloadFile(url, attachment.name ?? 'file', attachment.mime ?? '')
        card.dataset.saved = '1'
        setStatus(`已开始下载：${attachment.name ?? 'file'}（在系统下载里查看）`)
        return
      }
      void (async () => {
        const localUrl = await resolveFileUrl(attachment.id, attachment, true)
        card.dataset.saved = '1'
        const link = makeNode('a', { href: localUrl || url, download: attachment.name ?? 'file' })
        document.body.append(link)
        link.click()
        link.remove()
      })()
    })
    return card
  })
}

/** 气泡内容：文本在上、附件在下。 */
function bubbleNodes(message) {
  const nodes = []
  const text = String(message.text ?? '').trim()
  if (text) nodes.push(makeNode('div', { class: 'bubble-text', text }))
  // 自己发的文件不留本地副本（原件还在原处），只缓存收到的
  const attachments = attachmentNodes(message.attachments, true)
  if (attachments.length > 0) nodes.push(makeNode('div', { class: 'attach-list' }, ...attachments))
  return nodes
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

async function uploadFiles(fileList) {
  if (!state.token) {
    setStatus('尚未配对')
    return
  }
  const files = Array.from(fileList ?? [])
  if (files.length === 0) return
  state.uploading = true
  state.status = `上传中：${files[0].name}`
  render()
  try {
    for (const file of files) {
      const res = await fetch(`${state.server}/upload`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${state.token}`,
          'x-file-name': encodeURIComponent(file.name),
          'content-type': file.type || 'application/octet-stream',
        },
        body: file,
      })
      const body = await res.json().catch(() => null)
      if (!res.ok || !body?.ok) {
        throw new Error(body?.error === 'file_too_large'
          ? `${file.name} 超过上限（${body.maxMB ?? '?'} MB）`
          : `${file.name} 上传失败：${body?.error ?? res.status}`)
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
    render()
  }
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

function renderChat() {
  // 渲染前先记住视口：重建 DOM 会丢掉滚动位置。
  // stick=true（原本就在底部）→ 跟到底；否则恢复到原位，别把正在翻历史的用户弹回去。
  const previousList = el.view.querySelector('.chat-list')
  const previousScroll = previousList ? previousList.scrollTop : 0
  const stick = !previousList
    || previousList.scrollHeight - previousList.scrollTop - previousList.clientHeight < 60

  const wrapper = makeNode('div', { class: 'chat' })
  const list = makeNode('div', { class: 'chat-list' })
  // 滚到接近顶部时，向归档要更早的一页（有就加载，没有就什么也不发生）
  list.addEventListener('scroll', () => {
    if (list.scrollTop < 60) void loadOlderMessages(activeContact())
  })
  // 只画属于当前联系人的消息：缓存里可能残留别的对话（例如删掉 private 之前的扇出副本），
  // 它们在时间轴上会插错位置，所以渲染层再拦一道。
  const contact = activeContact()
  const chatId = contact?.chatId ?? ''
  const visible = state.messages.filter((item) => String(item.chatId ?? '') === chatId)
  for (const message of visible) {
    const cls =
      message.role === 'agent' ? 'bubble them' : message.role === 'user' ? 'bubble me' : 'bubble system'
    if (message.role === 'system') {
      list.append(makeNode('div', { class: cls }, ...bubbleNodes(message)))
    } else {
      const mine = message.role === 'user'
      const who = mine ? state.profile.myAvatar : contact?.avatar || ''
      const whoName = mine ? state.profile.myName : contact?.name || 'agent'
      list.append(
        makeNode('div', { class: `msg-row ${mine ? 'mine' : 'theirs'}` },
          makeNode('div', {
            class: 'avatar-hit',
            onclick: () => {
              state.profileWho = mine ? 'me' : 'agent'
              navPush()
              state.view = 'profile'
              render()
            },
          }, avatarNode(who, whoName || 'A', 'bubble')),
          makeNode('div', { class: cls }, ...bubbleNodes(message))),
      )
    }
  }
  if (state.typing) {
    list.append(
      makeNode('div', { class: 'msg-row theirs' },
        makeNode('div', { class: 'avatar-hit' },
          avatarNode(contact?.avatar || '', contact?.name || 'agent', 'bubble')),
        makeNode('div', { class: 'bubble them typing' },
          makeNode('span', { class: 'dot' }),
          makeNode('span', { class: 'dot' }),
          makeNode('span', { class: 'dot' }))),
    )
  }
  if (visible.length === 0 && !state.typing) {
    list.append(makeNode('div', { class: 'empty', text: '发一条试试' }))
  }

  const input = makeNode('textarea', { rows: '1', placeholder: '发消息…' })
  input.value = state.draft
  input.addEventListener('input', () => {
    state.draft = input.value
    if (contact) contact.draft = input.value
  })
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void submitDraft()
    }
  })

  const sendBtn = makeNode('button', { class: 'send' }, '发送')
  sendBtn.addEventListener('click', () => void submitDraft())

  const stickerBtn = makeNode('button', { class: 'attach' }, '🙂')
  stickerBtn.title = '表情'
  stickerBtn.addEventListener('click', () => {
    state.stickerPanel = !state.stickerPanel
    render()
  })

  const attachBtn = makeNode('button', { class: 'attach' }, '＋')
  attachBtn.title = '发送文件'
  attachBtn.addEventListener('click', () => getFilePicker().click())

  const photoBtn = makeNode('button', { class: 'attach' }, '🖼')
  photoBtn.title = '发送图片'
  photoBtn.addEventListener('click', () => getImagePicker().click())

  // 待发送附件：可以逐个移除
  const pendingBar = state.pending.length > 0
    ? makeNode('div', { class: 'pending-bar' },
        ...state.pending.map((attachment, index) =>
          makeNode('div', { class: 'pending-chip' },
            makeNode('span', { text: `${attachment.name}（${fmtSize(attachment.size)}）` }),
            makeNode('button', {
              class: 'pending-remove',
              onclick: () => {
                state.pending.splice(index, 1)
                render()
              },
            }, '×'))))
    : null

  wrapper.append(
    list,
    // 上传/失败提示显示在聊天页本身，否则用户看不到任何反馈。
    // 注意：Node.append(null) 会插入字符串 "null"，所以用展开过滤而不是传 null。
    ...(state.status ? [makeNode('div', { class: 'chat-status', text: state.status })] : []),
    ...(pendingBar ? [pendingBar] : []),
    ...(state.stickerPanel ? [renderStickerPanel()] : []),
    // 输入框独占一行；工具按钮放它下面一行，避免挤压输入区域
    makeNode('div', { class: 'chat-input' }, input, sendBtn),
    makeNode('div', { class: 'chat-toolbar' }, stickerBtn, attachBtn, photoBtn),
  )
  el.view.append(wrapper)
  // 滚到底：图片/头像加载完高度还会变，只滚一次会"停在半路"，
  // 表现就是"新消息在下面但看不到"。
  const scrollToBottom = () => {
    const chatList = el.view.querySelector('.chat-list')
    if (!chatList) return
    chatList.scrollTop = stick ? chatList.scrollHeight : previousScroll
  }
  requestAnimationFrame(scrollToBottom)
  setTimeout(scrollToBottom, 120)
  for (const image of el.view.querySelectorAll('.chat-list img')) {
    image.addEventListener('load', scrollToBottom, { once: true })
  }
}

async function submitDraft() {
  const text = state.draft.trim()
  const attachments = state.pending.slice()
  if (!text && attachments.length === 0) return
  if (state.uploading) {
    setStatus('还有文件在上传，稍等')
    return
  }
  state.draft = ''
  state.pending = []
  try {
    await sendText(text, attachments)
    state.status = ''
  } catch (error) {
    state.status = `发送失败：${error.message}`
    // 失败时把内容还回输入区，别让用户重打
    state.pending = attachments
    state.draft = text
  }
  render()
}

function renderContacts() {
  for (const contact of state.contacts) {
    const registered = chatRegistered(contact.chatId)
    el.view.append(
      makeNode(
        'div',
        {
          class: 'row',
          onclick: () => {
            state.activeChatId = contact.chatId
            state.messages = contact.messages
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
            text: `${contact.chatId} · ${registered ? '已登记' : '未登记'}`,
          }),
        ),
        makeNode('div', { class: 'chev', text: '›' }),
      ),
    )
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
                }
                setStatus('已清除头像')
              },
            }, '清除头像')
          : null,
        !isMe && state.contacts.length > 1 && contact
          ? makeNode('button', {
              class: 'btn danger',
              onclick: () => {
                if (!confirm(`删除联系人「${contact.name || contact.chatId}」？\n\n本机保存的聊天记录会一起删除。`)) return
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
            makeNode('div', { class: 'hint' }, '昵称与头像只存在本机，不会上传。'),
          ),
        ]
      : [
          makeNode(
            'div',
            { class: 'section' },
            makeNode('div', { class: 'label' }, 'chatId'),
            makeNode('div', { class: 'chatid' }, contact?.chatId ?? ''),
            makeNode('div', { class: 'hint' },
              '把这个 8 位数字填到桥接设置页对应的会话那一行（桥接不会自动知道它）。'),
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
            makeNode('div', { class: 'hint' }, `连接：${state.conn === 'online' ? '已连接' : '未连接'}`),
            makeNode('div', { class: 'hint' },
              contact && chatRegistered(contact.chatId)
                ? '这个 chatId 已在桥接里登记。'
                : '这个 chatId 还没在桥接设置里登记。'),
            makeNode('div', { class: 'hint' }, '昵称与头像只存在本机，不会上传。'),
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
  { id: 'account', name: '账号与配对', desc: '服务器地址、配对、连接状态' },
  { id: 'appearance', name: '外观', desc: '昵称、头像、聊天背景' },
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

function renderSettingsAccount() {
  const serverInput = makeNode('input', { type: 'text', value: state.server })
  const codeInput = makeNode('input', { type: 'text', placeholder: '6 位配对码' })
  el.view.append(
    makeNode('div', { class: 'section' },
      makeNode('div', { class: 'label' }, '连接状态'),
      makeNode('div', { class: 'hint' }, `连接：${state.conn === 'online' ? '已连接' : state.conn === 'connecting' ? '连接中…' : '未连接'}`),
      makeNode('div', { class: 'hint' }, state.token ? '凭证：已配对' : '凭证：尚未配对'),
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
    makeNode('div', { class: 'section' },
      makeNode('div', { class: 'label' }, '服务器地址'),
      serverInput,
      makeNode('div', { class: 'actions' },
        makeNode('button', {
          class: 'btn',
          onclick: () => {
            const next = serverInput.value.trim().replace(/\/+$/, '')
            if (!/^https?:\/\/[^\s]+$/i.test(next)) {
              setStatus('地址格式不对，应形如 http://192.168.1.10:8787')
              return
            }
            state.server = next
            write(LS.server, next)
            setStatus('服务器已保存')
          },
        }, '保存地址'),
      ),
    ),
    makeNode('div', { class: 'section' },
      makeNode('div', { class: 'label' }, '配对'),
      codeInput,
      makeNode('div', { class: 'actions' },
        makeNode('button', {
          class: 'btn primary',
          onclick: async () => {
            try {
              await pair(codeInput.value)
              setStatus('配对成功')
              await connect()
            } catch (error) {
              setStatus(`配对失败：${error.message}`)
            }
          },
        }, '配对'),
        makeNode('button', {
          class: 'btn',
          onclick: () => {
            state.token = ''
            write(LS.token, '')
            setStatus('已清除本机凭证')
            setConn('offline')
          },
        }, '忘记凭证'),
      ),
      makeNode('div', { class: 'hint' },
        '「忘记凭证」只删除本机保存的凭证。服务端是否仍然承认它，取决于你所连接的服务。'),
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
      makeNode('div', { class: 'hint' }, `${activeContact()?.name || 'agent'}（仅本机显示；每个联系人各自一份）`),
      makeNode('div', { class: 'actions' },
        makeNode('button', {
          class: 'btn',
          onclick: () => {
            state.profileWho = 'agent'
            navPush()
            state.view = 'profile'
            render()
          },
        }, '编辑昵称与头像'),
      ),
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
          onclick: () => {
            const ok = confirm(
              '清空本地文件库？\n\n将删除本机保存的所有文件副本。\n' +
              '之后查看历史时，需要的文件会重新从服务端下载（离线则看不到）。\n' +
              '资料、缓存、服务端的文件都不受影响。',
            )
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
          onclick: () => {
            const count = allMessagesCount()
            const ok = confirm(
              `清空私聊消息缓存？\n\n将删除本机保存的 ${count} 条聊天记录，删除后本机无法恢复。\n` +
              '不会删除：服务端会话本身、资料、文件库。',
            )
            if (!ok) return
            clearAllMessages()
            setStatus('私聊消息缓存已清空')
          },
        }, '清空私聊消息'),
        makeNode('button', {
          class: 'btn',
          onclick: () => {
            const count = state.notes.length
            const ok = confirm(
              `清空动态缓存？\n\n将删除本机保存的 ${count} 条动态。\n` +
              '动态只存在本机，删除后无法恢复。',
            )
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
      makeNode('div', { class: 'hint' },
        state.debug
          ? `SSE 帧 ${state.debug.frames}（消息 ${state.debug.msgs} / 应用 ${state.debug.applied} / 过滤 ${state.debug.filtered}）`
            + `，最后到达 ${state.debug.lastFrameAt ? Math.round((Date.now() - state.debug.lastFrameAt) / 1000) + ' 秒前' : '—'}`
          : '（这个页面版本没有计数器，请强制刷新）'),
      state.debug?.lastError
        ? makeNode('div', { class: 'hint' }, `最后一次错误：${state.debug.lastError}`)
        : null,
      makeNode('div', { class: 'hint' },
        [...bySource.entries()].map(([key, count]) => `${key} ${count}`).join(' · ') || '（无）'),
      makeNode('div', { class: 'hint' }, recent.join(' / ') || '（无）'),
    ),
    makeNode('div', { class: 'section' },
      makeNode('div', { class: 'label' }, '关于'),
      makeNode('div', { class: 'hint' }, 'Pod App · 网页版/桌面版'),
      makeNode('div', { class: 'hint' }, '协议版本：v1（含文件扩展）'),
      makeNode('div', { class: 'hint' }, '一个人类与一个 agent 的聊天软件'),
    ),
    makeNode('div', { class: 'section' },
      makeNode('div', { class: 'label' }, '存储位置'),
      makeNode('div', { class: 'hint' }, '本机分为两块：'),
      makeNode('div', { class: 'hint' }, '· 资料与缓存：本机 localStorage（聊天记录、动态、昵称头像）'),
      makeNode('div', { class: 'hint' }, '· 文件库：本机存储目录 —— 收到的文件和你发出的副本都存这里'),
      makeNode('div', { class: 'hint' }, '  网页版是浏览器 IndexedDB；桌面壳是应用数据目录下的 files 文件夹'),
      makeNode('div', { class: 'hint' }, ''),
      makeNode('div', { class: 'hint' }, '另有一处不属于本机：服务端交换区（由服务端决定，agent 从那里读文件）'),
    ),
  )
}

function renderSettings() {
  const serverInput = makeNode('input', { type: 'text', value: state.server })
  const codeInput = makeNode('input', { type: 'text', placeholder: '6 位配对码' })

  el.view.append(
    // 独立状态区：放在最上面，任何操作的结果都在这里，不会被下方内容挤走
    makeNode(
      'div',
      { class: 'section' },
      makeNode('div', { class: 'label' }, '当前状态'),
      makeNode('div', { class: 'hint' }, `连接：${state.conn === 'online' ? '已连接' : state.conn === 'connecting' ? '连接中…' : '未连接'}`),
      makeNode('div', { class: 'hint' }, state.token ? '凭证：已配对' : '凭证：尚未配对'),
      makeNode('div', { class: 'status', text: state.status || '—' }),
    ),
    makeNode(
      'div',
      { class: 'section' },
      makeNode('div', { class: 'label' }, '服务器'),
      serverInput,
      makeNode('div', { class: 'hint' }, '服务端地址，默认 http://127.0.0.1:8787'),
      makeNode(
        'div',
        { class: 'actions' },
        makeNode('button', {
          class: 'btn',
          onclick: () => {
            state.server = serverInput.value.trim().replace(/\/+$/, '')
            write(LS.server, state.server)
            setStatus('服务器已保存')
          },
        }, '保存地址'),
        makeNode('button', {
          class: 'btn',
          onclick: () => {
            void connect()
            setStatus('正在重新连接…')
          },
        }, '重新连接'),
      ),
    ),
    makeNode(
      'div',
      { class: 'section' },
      makeNode('div', { class: 'label' }, '配对'),
      makeNode('div', { class: 'hint' }, state.token ? '已配对（凭证保存在本机）' : '尚未配对'),
      codeInput,
      makeNode(
        'div',
        { class: 'actions' },
        makeNode('button', {
          class: 'btn primary',
          onclick: async () => {
            try {
              await pair(codeInput.value)
              setStatus('配对成功')
              await connect()
            } catch (error) {
              setStatus(`配对失败：${error.message}`)
            }
          },
        }, '配对'),
        makeNode('button', {
          class: 'btn',
          onclick: () => {
            state.token = ''
            write(LS.token, '')
            setStatus('已清除本机凭证')
            setConn('offline')
          },
        }, '忘记凭证'),
      ),
      makeNode('div', { class: 'hint' },
        '「忘记凭证」只删除本机保存的凭证。服务端是否仍然承认它，取决于你所连接的服务——',
        '要真正作废，请在该服务端处理。'),
    ),
    makeNode(
      'div',
      { class: 'section' },
      makeNode('div', { class: 'label' }, '消息推送'),
      makeNode('div', { class: 'hint' }, `当前：${state.pushEnabled ? '已开启' : '已关闭'}`),
      makeNode('div', { class: 'hint' },
        typeof Notification === 'undefined'
          ? '当前环境不支持系统通知。'
          : `通知权限：${Notification.permission === 'granted' ? '已授权' : Notification.permission === 'denied' ? '已拒绝（需在浏览器/系统设置里改）' : '未授权（点开启后浏览器会问你）'}`),
      makeNode('div', { class: 'hint' },
        '网页版只是"页面内提醒"：页面开着且切到后台才有；页面关掉完全收不到。',
        '真正的后台推送留到壳层（托盘常驻 / 前台服务）再做。'),
      makeNode(
        'div',
        { class: 'actions' },
        makeNode('button', {
          class: `btn ${state.pushEnabled ? 'danger' : 'primary'}`,
          onclick: async () => {
            if (state.pushEnabled) {
              state.pushEnabled = false
              write(LS.push, '0')
              flash('已关闭推送')
              return
            }
            if (typeof Notification === 'undefined') {
              flash('当前环境不支持系统通知')
              return
            }
            try {
              const permission =
                Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission()
              if (permission !== 'granted') {
                flash(`未获得通知权限（${permission}）`)
                return
              }
              state.pushEnabled = true
              write(LS.push, '1')
              flash('已开启推送')
            } catch (error) {
              flash(`开启失败：${error.message}`)
            }
          },
        }, state.pushEnabled ? '关闭推送' : '开启推送'),
        makeNode('button', {
          class: 'btn',
          onclick: () => {
            try {
              new Notification('Pod', { body: '这是一条测试通知' })
              flash('已发送测试通知；没看到就检查系统通知设置')
            } catch (error) {
              flash(`测试通知失败：${error.message}`)
            }
          },
        }, '测试通知'),
      ),
      state.pushMsg ? makeNode('div', { class: 'hint' }, state.pushMsg) : null,
    ),
    makeNode(
      'div',
      { class: 'section' },
      makeNode('div', { class: 'label' }, '本地存储'),
      makeNode('div', { class: 'hint' }, '分三个区，互不影响：'),

      makeNode('div', { class: 'hint' }, `· 资料：我的昵称头像 + ${state.contacts.length} 个联系人各自的昵称头像`),
      makeNode('div', { class: 'hint' }, '· 文件库：收发过的文件原件（清缓存不会删）'),
      makeNode('div', { class: 'hint' }, `· 缓存：消息 ${allMessagesCount()} 条、动态 ${state.notes.length} 条`),

      makeNode('div', { class: 'hint', id: 'file-usage' }, '文件库占用：统计中…'),

      makeNode(
        'div',
        { class: 'actions' },
        makeNode('button', {
          class: 'btn',
          onclick: () => {
            if (!confirm('清空本地文件库？之后需要的文件需要重新从服务端下载。')) return
            void clearClientFiles()
              .then(() => {
                setStatus('文件库已清空')
              })
              .catch((error) => setStatus(`清空失败：${error.message}`))
          },
        }, '清空文件库'),
        makeNode('button', {
          class: 'btn danger',
          onclick: () => {
            if (!confirm('清空消息与动态缓存？不会影响资料和文件库。')) return
            clearAllMessages()
            state.notes = []
            persistNotes()
            setStatus('缓存已清空')
          },
        }, '清空缓存'),
      ),
      makeNode('div', { class: 'status', text: state.status }),
    ),
  )
}

// 设置页渲染完成后统计文件库
const originalRenderSettings = renderSettings
renderSettings = function renderSettingsWithUsage() {
  const result = originalRenderSettings()
  refreshFileUsage()
  return result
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
// ── 事件与启动 ────────────────────────────────────────
el.tabs.addEventListener('click', (event) => {
  const button = event.target.closest('.tab')
  if (!button) return
  state.tab = button.dataset.tab
  navReset()
  state.view = 'list'
  state.settingsCat = ''
  state.status = ''
  render()
})

// 返回：从聊天页回到消息列表（只注册一次，不能放在 render 里）
el.back?.addEventListener('click', () => {
  if (navBack()) return
  state.view = 'list'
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

el.avatar.addEventListener('click', () => {
  state.profileWho = state.view === 'chat' ? 'agent' : 'me'
  state.view = 'profile'
  render()
})

applyChatBackground()
// 先探测本机文件接口，再决定存储去向（桌面壳有 /local/*，网页版没有）
void probeLocalFs().then(() => {
  render()
})
void listStickers()
  .then((rows) => {
    state.stickers = rows
    render()
  })
  .catch(() => {})
// 联系人集合（旧版单对话缓存会在这里被迁移成第一个联系人）
initContacts()
render()
setConn(state.token ? 'connecting' : 'offline')
if (state.token) void connect()
