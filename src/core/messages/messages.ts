// 消息的纯逻辑：节点 key / 去重 key / 自己人判定 / 排序 / 乐观消息结算 / 持久化剥离。
//
// 为什么单独拆出来：增量渲染靠三条规则撑着——同一条消息永远算同一个节点、
// 重连回放不能重复入账、发送中→已发只更新一行。这些规则写错时，只有真机
// 收发几百条、断网重连几次才可能撞见；拆成不碰 DOM / storage / 全局状态的
// 纯函数之后，边界条件可以直接单测（见 test/messages.test.mjs）。
//
// 类型约定（P2）：入参按 Message 收——它把"字段可能缺失"如实写进类型，
// 读取前先兜底；纯函数对非对象入参保留运行时守卫（旧缓存/调用方 bug 仍会传脏值）。
// 接口约定见 docs/聊天页增量渲染实现要点.md 第 2 节。

import type { Message } from '../types.js'

/** 兜底身份取正文前多少字：与旧的 messageKey 对齐，方便对照旧缓存排查。 */
const TEXT_PREFIX = 40

/**
 * 持久化前要剥掉的瞬时字段。
 * pending/failed 只对「这次运行」有意义；url/blob 是内存里的临时对象，
 * 写进 localStorage 既没用又浪费配额（旧版把 pending 写进去，重开后永远是"发送中…"）。
 */
const TRANSIENT_FIELDS: readonly string[] = ['pending', 'failed', 'url', 'objectUrl', 'blob']

/** 统一取数字：旧缓存/中继字段可能缺失，非法值一律当 0。 */
function toNumber(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

/** 会话 id 一律按字符串比对：数字和字符串混用时不会漏判。 */
function chatIdOf(message: Message | null | undefined): string {
  return String(message?.chatId ?? '')
}

/** 兜底身份：既没有 clientMsgId 也没有 seq 的旧数据，用「会话+时间+文本前缀」。 */
function fallbackKey(message: Message | null | undefined): string {
  const text = String(message?.text ?? '').slice(0, TEXT_PREFIX)
  return `f:${chatIdOf(message)}|${toNumber(message?.at)}|${text}`
}

/**
 * 消息身份（ChatView 的节点 key）：同一条消息在整个生命周期里必须返回同一个值。
 *
 * - 本地乐观消息：`c:<clientMsgId>`，**优先于 seq**。因为发送成功后
 *   `settleOptimistic` 会把 seq 从 0 改成服务端编号；key 若跟着 seq 变，
 *   ChatView 会以为旧节点作废而重建，气泡就闪一下（甚至丢"发送中"状态）。
 * - 服务端消息：`s:<chatId>|<seq>`。
 * - 都没有（旧缓存）：`f:<chatId>|<at>|<文本前 40 字>`。
 *
 * @returns 空字符串表示不是合法消息
 */
export function nodeKey(message: Message | null | undefined): string {
  if (!message || typeof message !== 'object') return ''
  const clientMsgId = String(message.clientMsgId ?? '')
  if (clientMsgId) return `c:${clientMsgId}`
  const seq = toNumber(message.seq)
  if (seq > 0) return `s:${chatIdOf(message)}|${seq}`
  return fallbackKey(message)
}

/**
 * 去重键：判断「这条是不是已经收过」。
 *
 * 顺序和 nodeKey 相反——**seq 优先**。重连回放回来的服务端消息不带
 * clientMsgId（中继只把它用于 /send 幂等），而本地那条虽然还带着
 * clientMsgId，两边 seq 是一致的；只有用 seq 才能把「同一条消息的本地副本
 * 和服务端副本」对上（旧版把 at 混进去，服务器时间≠本地时间，必然重复）。
 * 没有 seq（还没发出去）才退回 clientMsgId，最后才是时间+文本（兼容旧缓存）。
 *
 * 注意：乐观消息 `settleOptimistic` 之后，dedupeKey 会从 `c:...` 变成 `s:...`，
 * 调用方的去重索引（Map<dedupeKey, message>）要在这时补上新键、删掉旧键。
 */
export function dedupeKey(message: Message | null | undefined): string {
  if (!message || typeof message !== 'object') return ''
  const seq = toNumber(message.seq)
  if (seq > 0) return `s:${chatIdOf(message)}|${seq}`
  const clientMsgId = String(message.clientMsgId ?? '')
  if (clientMsgId) return `c:${clientMsgId}`
  return fallbackKey(message)
}

/**
 * 是不是自己发的。
 *
 * 私聊消息没有 sender，沿用 role（user=我）；群聊按 sender 判定：
 * 中继给客户端发的群消息是 `{type:'account', id: 账号}`，给桥接发的是
 * `{type:'agent', id: chatId}`，所以只有 sender.id === 自己的中继账号才算我。
 * sender 是对象但没有 id（旧数据）时退回 role 判断，和老逻辑保持一致。
 *
 * @param relayAccount 当前登录的中继账号（可能为空 = 未登录）
 */
export function isMine(message: Message | null | undefined, relayAccount: string | null | undefined): boolean {
  if (!message || typeof message !== 'object') return false
  const sender = message.sender && typeof message.sender === 'object' ? message.sender : null
  if (sender) {
    const senderId = String(sender.id ?? '')
    if (senderId) return senderId === String(relayAccount ?? '')
  }
  return message.role === 'user'
}

/**
 * 排序比较：先时间（服务端/本地都拿得到），再 seq。
 *
 * 为什么不能只比 seq：不同会话各有自己的数轴，混排会把旧会话的消息插到中间
 * （旧版注释里记过这个坑）。seq 只用来给「同一毫秒」兜底。
 *
 * seq<=0 是本地乐观消息：它稍后会拿到真 seq，同一毫秒时应排在服务端消息
 * **之后**，否则"发送中"的气泡会插到已确认消息前面。
 *
 * @returns 负数 a 在前，正数 b 在前，0 相等
 */
export function compareMessages(a: Message | null | undefined, b: Message | null | undefined): number {
  const atA = toNumber(a?.at)
  const atB = toNumber(b?.at)
  if (atA !== atB) return atA - atB
  const seqA = toNumber(a?.seq)
  const seqB = toNumber(b?.seq)
  if (seqA === seqB) return 0
  const optimisticA = seqA <= 0
  const optimisticB = seqB <= 0
  if (optimisticA && !optimisticB) return 1
  if (!optimisticA && optimisticB) return -1
  return seqA - seqB
}

/**
 * 升序排序，返回新数组（不原地改）。调用方要原地改时自己 splice 回去。
 */
export function sortMessages<M extends Message>(list: readonly M[] | null | undefined): M[] {
  const copy = Array.isArray(list) ? list.slice() : []
  return copy.sort(compareMessages)
}

/**
 * 升序插入（原地 splice），返回是否真的新增。
 *
 * @param list 目标数组（原地修改）
 * @param options.hasDuplicate 收到的是 dedupeKey(message)，命中即视为重复、不插入
 * @returns 插入返回 true，重复/入参非法返回 false
 */
export function insertSorted<M extends Message>(
  list: M[],
  message: M,
  { hasDuplicate }: { hasDuplicate?: (key: string) => boolean } = {},
): boolean {
  if (!Array.isArray(list) || !message || typeof message !== 'object') return false
  if (typeof hasDuplicate === 'function') {
    const key = dedupeKey(message)
    if (key && hasDuplicate(key)) return false
  }
  // 二分找插入点：插在「第一个比它大的元素」前面；相等时插在后面（稳定）
  let low = 0
  let high = list.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (compareMessages(list[mid], message) <= 0) low = mid + 1
    else high = mid
  }
  list.splice(low, 0, message)
  return true
}

/**
 * 找「已存在的同一条消息」：seq>0 且 chatId+seq 都对得上。
 *
 * 用途是重连回放：回放回来的服务端消息带服务器 at/补全后的附件，
 * 本地那条是当时用本地时钟记的；命中后把服务器字段刷到本地那条上，
 * 不要当成新消息 append（否则自己发的消息会变成两条）。
 *
 * 只按 (chatId, seq) 匹配、不比对 at：两边的 at 本来就可能因为时钟不同而不同。
 *
 * @param message 回放回来的服务端消息
 */
export function findReplayTarget<M extends Message>(
  list: readonly M[] | null | undefined,
  message: Message | null | undefined,
): M | null {
  if (!Array.isArray(list) || !message || typeof message !== 'object') return null
  const seq = toNumber(message.seq)
  if (seq <= 0) return null
  const chatId = chatIdOf(message)
  // 从后往前找：回放命中的基本都是最近发的，比从头扫快
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const item = list[index]
    if (toNumber(item?.seq) !== seq) continue
    if (chatIdOf(item) !== chatId) continue
    return item
  }
  return null
}

/**
 * 乐观消息结算：按 clientMsgId 找到本地那条，写入服务端 seq/at 并清掉瞬时状态。
 *
 * 只改对象字段，**不保证数组顺序**：at 换成服务器时间后顺序可能变化，
 * 是否重排由调用方决定（ChatView 只更新单行，不重排时顺序要等下一次全量同步）。
 */
export function settleOptimistic(
  list: Message[] | null | undefined,
  { clientMsgId, seq, at }: { clientMsgId?: string | number; seq?: unknown; at?: unknown } = {},
): Message | null {
  if (!Array.isArray(list)) return null
  const id = String(clientMsgId ?? '')
  if (!id) return null
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const item = list[index]
    if (!item || typeof item !== 'object') continue
    if (String(item.clientMsgId ?? '') !== id) continue
    item.pending = false
    delete item.failed
    const nextSeq = toNumber(seq)
    if (nextSeq > 0) item.seq = nextSeq
    const nextAt = toNumber(at)
    if (nextAt > 0) item.at = nextAt
    return item
  }
  return null
}

/**
 * 乐观消息发送失败：按 clientMsgId 标成失败（气泡下方显示「⚠ 发送失败」）。
 */
export function failOptimistic(list: Message[] | null | undefined, clientMsgId: string | null | undefined): Message | null {
  if (!Array.isArray(list)) return null
  const id = String(clientMsgId ?? '')
  if (!id) return null
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const item = list[index]
    if (!item || typeof item !== 'object') continue
    if (String(item.clientMsgId ?? '') !== id) continue
    item.pending = false
    item.failed = true
    return item
  }
  return null
}

/**
 * 持久化前剥掉瞬时字段，返回新对象（浅拷贝，附件/提及数组按引用带过去，JSON 序列化不关心）。
 *
 * 类型上仍返回同一条消息：运行时只少了瞬时字段，调用方（storage 层）不需要改签名。
 *
 * @returns 非对象原样返回
 */
export function stripTransient<M extends Message>(message: M): M {
  if (!message || typeof message !== 'object') return message
  // 消息一定是对象；传进来数组/其它容器说明调用方有 bug，原样退回去，别悄悄改成普通对象
  if (Array.isArray(message)) return message
  const next: Record<string, unknown> = {}
  for (const key of Object.keys(message)) {
    if (TRANSIENT_FIELDS.indexOf(key) >= 0) continue
    next[key] = message[key]
  }
  // 这里必须断言：Record<string, unknown> 丢失了 M 的泛型关联，无法直接赋给 M。
  // 运行时是"同一条消息去掉瞬时字段"，类型上 M 的可选字段允许缺失，所以断言成立。
  return next as M
}

/**
 * 从缓存读回时归一瞬时状态：旧版本会把 pending:true 写进 localStorage，
 * 读回来永远等不到结果，会一直显示「发送中…」。统一按失败处理，用户能看懂。
 *
 * @returns 没有瞬时状态时返回原对象（保持引用，避免无谓拷贝）
 */
export function normalizeLoaded<M extends Message>(message: M): M {
  if (!message || typeof message !== 'object') return message
  if (message.pending === true || message.failed === true) {
    // 展开后类型仍满足 M（M 只要求 Message 的字段，pending/failed 是其中两个）
    return { ...message, pending: false, failed: true }
  }
  return message
}

/**
 * 未读/通知判定：不是自己发的就算一条（群聊里别人说话也要有角标）。
 *
 * 系统消息（role==='system'，只有桥接能发）不算未读：它不是"有人找你"，
 * 保持旧版行为，避免群公告之类把角标顶起来。
 */
export function shouldCountUnread(message: Message | null | undefined, relayAccount: string | null | undefined): boolean {
  if (!message || typeof message !== 'object') return false
  if (message.role === 'system') return false
  return !isMine(message, relayAccount)
}

/**
 * 可见内容签名：判定两条消息「用户看到的内容」是否完全一样。
 *
 * 刻意**不含 at/seq/pending/failed**：老版本的去重键把 at 拼了进去，而中继
 * 回放副本用的是服务器 at、本地那条是设备 at，同一条消息因此被存成两条；
 * 清理时必须忽略 at 才认得出它们是同一条。
 *
 * 附件按 (id,name,size,mime,duration)、sender 按 (id,name,type)、mentions 按列表
 * 参与签名——这些字段不同就是两条不同的消息，不能当重复删掉。
 *
 * 用 JSON.stringify 而不是拼字符串：文本/文件名里出现分隔符也不会撞签名。
 */
function contentSignature(message: Message): string {
  const attachments = Array.isArray(message.attachments) ? message.attachments : []
  const mentions = Array.isArray(message.mentions) ? message.mentions : []
  const sender = message.sender && typeof message.sender === 'object' ? message.sender : null
  return JSON.stringify([
    String(message.role ?? ''),
    String(message.text ?? ''),
    attachments.map((item) => [
      String(item?.id ?? ''),
      String(item?.name ?? ''),
      String(item?.size ?? ''),
      String(item?.mime ?? ''),
      String(item?.duration ?? ''),
    ]),
    mentions.map((id) => String(id ?? '')),
    sender ? [String(sender.id ?? ''), String(sender.name ?? ''), String(sender.type ?? '')] : null,
  ])
}

/**
 * 清理历史重复消息：加载缓存后调用一次。
 *
 * 为什么会出现重复：0.6.x 的 messageKey 把 at 拼进了去重键，而中继给消息打的是
 * 服务器 at、本地乐观消息是设备 at。断网重连回放同一条消息时两边 at 不同，
 * 去重失配 → 缓存里同一条消息多存了一份（升级 0.7.0 后这批残留就显示出来了；
 * 新链路已改成 seq 优先的 dedupeKey，所以重连不会继续增加）。
 *
 * 判定规则：先按 dedupeKey 分组，同一 key 下再比「可见内容签名」，两者都相同才算
 * 重复、只保留第一条；同一 key 但内容不同（seq 回绕 / 同号不同消息）**都保留**，
 * 绝不误删。旧数据没有 seq/clientMsgId 时 dedupeKey 走 fallback（会话+at+文本前缀），
 * 同一条回放副本多半 at 也相同，仍能被清掉。
 *
 * 纯函数：不改入参数组、不改消息对象；返回新数组（元素仍是原对象引用）。
 * 非对象条目原样保留——清理重复不该顺手吞掉来路不明的数据。
 *
 * @param messages 消息数组（顺序不限，按遍历顺序保留第一条）
 * @returns kept = 新数组；removed = 删掉的条数
 */
export function stripDuplicateMessages<M extends Message>(
  messages: readonly M[] | null | undefined,
): { kept: M[]; removed: number } {
  const kept: M[] = []
  if (!Array.isArray(messages)) return { kept, removed: 0 }
  const seen = new Map<string, Set<string>>() // dedupeKey -> Set<可见内容签名>
  let removed = 0
  for (const message of messages) {
    if (!message || typeof message !== 'object') {
      kept.push(message)
      continue
    }
    const key = dedupeKey(message)
    const signature = contentSignature(message)
    let signatures = seen.get(key)
    if (!signatures) {
      signatures = new Set()
      seen.set(key, signatures)
    }
    if (signatures.has(signature)) {
      removed += 1
      continue
    }
    signatures.add(signature)
    kept.push(message)
  }
  return { kept, removed }
}
