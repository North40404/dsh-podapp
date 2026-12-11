// 消息窗口的纯逻辑：首屏窗口、内存取更早、贴底判定、裁剪保护、一页是否到底，
// 以及 B1 的 DOM 行裁剪方向（planDomTrim）、调试上限解析（resolveMaxRows）、
// 尾部缺失补齐（missingTail）。
//
// 为什么单独拆出来：窗口化的 bug 几乎全是边界——正好 N 条、窗口起点在第 0 条、
// 保护点在裁剪量之内/之外、滚动到阈值那一刻算不算贴底。这些在真机上要复现很久，
// 拆成纯函数可以直接单测（见 test/chat-window.test.mjs）。
// 接口约定见 docs/聊天页增量渲染实现要点.md 第 3 节。

import type { Message, MessageKeyOf, ScrollMetrics } from '../types.js'
import { nodeKey } from './messages.js'

/** 贴底判定的默认阈值（px）：与 ChatView 的滚动策略共用，避免两处各写一个 60。 */
export const DEFAULT_NEAR_BOTTOM_PX = 60

/** 统一取数字：布局属性可能缺失/为 null，非法值一律当 0。 */
function toNumber(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

/** keyOf 允许传 null/undefined，统一回落到 nodeKey。 */
function keyResolver<M extends Message>(keyOf?: MessageKeyOf<M> | null): MessageKeyOf<M> {
  return typeof keyOf === 'function' ? keyOf : nodeKey
}

/**
 * 首屏窗口的起始下标：只挂最后 n 条，不复制数据。
 *
 * n<=0 表示「不裁剪、全量」（调试开关 pod.debug.chatWindow=0 的回退路径）。
 *
 * @param total 消息总条数
 * @param n 窗口大小
 * @returns 起始下标（0 表示从头开始）
 */
export function windowStart(total: unknown, n: unknown): number {
  const count = toNumber(total)
  const size = toNumber(n)
  if (count <= 0) return 0
  if (size <= 0) return 0
  const start = Math.floor(count) - Math.floor(size)
  return start > 0 ? start : 0
}

/**
 * 从内存里取更早的一页：按 beforeKey 找到第一条已挂载消息，向前取 count 条。
 *
 * 返回升序（原数组顺序），**不含 before 那条**（它已经在 DOM 里了）。
 * beforeKey 找不到（窗口起点已被裁掉、或刚换过会话）返回空页，
 * 调用方据此改走归档路径；已经在第 0 条时也返回空页。
 *
 * 注意：返回的页里可能夹着 seq=0 的本地乐观消息（正常情况它们总在队尾，
 * 只有设备时钟严重偏慢才会排到前面）；归档游标请由调用方另取第一条 seq>0。
 *
 * @param messages 完整消息数组（升序）
 * @param beforeKey 窗口第一条已挂载消息的 key
 * @param count 本次最多取多少条
 * @param keyOf 默认 nodeKey
 * @returns 升序页（不含 before）
 */
export function olderFromMemory<M extends Message>(
  messages: readonly M[] | null | undefined,
  beforeKey: unknown,
  count: unknown,
  keyOf: MessageKeyOf<M> | null = nodeKey,
): M[] {
  if (!Array.isArray(messages) || messages.length === 0) return []
  const size = Math.floor(toNumber(count))
  if (size <= 0) return []
  const want = String(beforeKey ?? '')
  if (!want) return []
  const resolve = keyResolver(keyOf)
  let index = -1
  for (let i = 0; i < messages.length; i += 1) {
    if (String(resolve(messages[i])) === want) {
      index = i
      break
    }
  }
  if (index <= 0) return []
  const from = index - size > 0 ? index - size : 0
  return messages.slice(from, index)
}

/**
 * 是否贴底（距底 <= threshold 视为贴底）。
 *
 * 布局还没算出来（scrollHeight/clientHeight 都是 0）时视为贴底：
 * 首次挂载就该对齐底部。宁可多滚一次底，也不要在打开会话时停在半空。
 *
 * @param metrics 滚动位置度量
 * @param threshold 默认 60px
 */
export function isNearBottom(metrics: ScrollMetrics | null | undefined, threshold = DEFAULT_NEAR_BOTTOM_PX): boolean {
  const box = metrics && typeof metrics === 'object' ? metrics : {}
  const top = toNumber(box.scrollTop)
  const height = toNumber(box.scrollHeight)
  const client = toNumber(box.clientHeight)
  const limit = Number.isFinite(Number(threshold)) ? Number(threshold) : DEFAULT_NEAR_BOTTOM_PX
  return height - top - client <= limit
}

/**
 * 裁剪保护：内存超过上限要裁时，不能把窗口起点（及之后）的消息裁掉，
 * 否则用户正看着的历史会凭空消失、上滑也翻不回去。
 *
 * 规则：先算「为了回到上限最少要裁几条」，再被窗口起点挡住——
 * 最多只能裁到 protectFromKey 的前一条。找不到保护点（起点已被裁掉/没给）
 * 视为不保护，按上限正常裁。上限非法或为 0 时直接不裁（防传参错误删历史）。
 *
 * @param messages 升序消息数组
 * @param limit 内存上限
 * @param protectFromKey 窗口第一条消息的 key
 * @param keyOf 默认 nodeKey
 * @returns removable = 可以从头部裁掉的条数；keepFrom = 裁剪后保留部分的起始下标（两者相等）
 */
export function trimProtected<M extends Message>(
  messages: readonly M[] | null | undefined,
  limit: unknown,
  protectFromKey: unknown,
  keyOf: MessageKeyOf<M> | null = nodeKey,
): { removable: number; keepFrom: number } {
  const list = Array.isArray(messages) ? messages : []
  const total = list.length
  const rawLimit = Number(limit)
  const max = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 0
  // 上限非法/为 0 时宁可不裁：多占一点内存，也不能因为一次传参错误把历史删了
  const needed = max > 0 ? Math.max(0, total - max) : 0
  if (needed === 0) return { removable: 0, keepFrom: 0 }
  const want = String(protectFromKey ?? '')
  let protectIndex = total
  if (want) {
    const resolve = keyResolver(keyOf)
    for (let i = 0; i < total; i += 1) {
      if (String(resolve(list[i])) === want) {
        protectIndex = i
        break
      }
    }
  }
  const removable = needed < protectIndex ? needed : protectIndex
  return { removable, keepFrom: removable }
}

/**
 * 一页是否到底：空页或不足一页都算到底，之后不再重复读库。
 */
export function pageExhausted(page: readonly unknown[] | null | undefined, pageSize: unknown): boolean {
  if (!Array.isArray(page) || page.length === 0) return true
  const size = Math.floor(toNumber(pageSize))
  if (size <= 0) return false
  return page.length < size
}

// ── DOM 行裁剪（B1）───────────────────────────────────
//
// 为什么抽成纯函数：卸载方向以前写在 ChatView 的 if/else 里，四种触发（prepend/append/
// scroll/sync）× 三种视口位置（贴顶/中段/贴底）在真机上要滑几百屏才能撞全，而撞错时的
// 表现是「刚加载的历史页立刻被裁掉」（上滑抖动、反复加载）这种很难归因的现象。
// 方向规则放这里可单测；调用方只负责按计划卸行、补偿 scrollTop、记录 dropped*Keys。

/** 归一为有限非负整数：入参可能来自布局/调试配置，非法值一律当 0。 */
function toNonNegativeInt(value: unknown): number {
  const n = Math.floor(toNumber(value))
  return n > 0 ? n : 0
}

/** DOM 行裁剪意图：prepend=头部加载历史、append=追加新消息、scroll=滚动触发、sync=全量对齐 */
export type TrimIntent = 'prepend' | 'append' | 'scroll' | 'sync'

/** planDomTrim 的入参。 */
export interface TrimPlanInput {
  /** 当前挂载行数 */
  mounted: number
  /** 行数上限；<=0 表示不裁剪（调试） */
  maxRows: number
  /** 视口是否停在顶部（进入「加载更早」阈值内） */
  atTop: boolean
  /** 视口是否贴底（距底 <= NEAR_BOTTOM_PX） */
  atBottom: boolean
  /** 本轮裁剪的触发原因 */
  intent: TrimIntent
}

/** planDomTrim 的结果：从哪一端卸载几行；side='none' 时 remove 恒为 0。 */
export interface TrimPlan {
  side: 'top' | 'bottom' | 'none'
  remove: number
}

/**
 * 计算这一轮从哪一端卸载几行（只出计划，不碰 DOM）。
 *
 * 规则：
 *  - maxRows<=0（调试关）、mounted<=maxRows（没超）、或入参非法 → none/0；
 *  - intent='prepend' → 一律 bottom：刚插入的历史页在顶部，从顶部裁会把它立刻裁掉
 *    （旧实现先补偿 scrollTop 再裁剪，补偿后已经不算「贴顶」，于是裁在顶部 → 上滑抖动）；
 *  - intent='append' → atTop 时 bottom（用户停在顶部看历史，别动视口上方），否则 top；
 *  - intent='scroll' / 'sync' → atBottom 时 top（贴底裁头部不影响视口）；atTop 时 bottom
 *    （别把用户正在看的这段往上裁）；其余 top（调用方按 scrollHeight 差补偿 scrollTop）。
 *  - remove = min(超出量, mounted)，不返回负数。
 *
 * mounted/maxRows 先归一为有限非负整数（小数向下取整）；atTop/atBottom 按真值处理
 * （chat-view 尚未类型化，可能传非布尔）；无法识别的 intent 按 scroll/sync 处理。
 *
 * @param input 当前挂载行数、上限、视口位置、触发原因
 * @returns 卸载端与条数；side='none' 时 remove=0
 */
export function planDomTrim(input: TrimPlanInput): TrimPlan {
  const box: Partial<TrimPlanInput> = input ?? {}
  const mounted = toNonNegativeInt(box.mounted)
  const maxRows = toNonNegativeInt(box.maxRows)
  if (maxRows <= 0 || mounted <= maxRows) return { side: 'none', remove: 0 }
  const remove = Math.min(mounted - maxRows, mounted)
  const atTop = Boolean(box.atTop)
  const atBottom = Boolean(box.atBottom)
  if (box.intent === 'prepend') return { side: 'bottom', remove }
  if (box.intent === 'append') return { side: atTop ? 'bottom' : 'top', remove }
  if (atBottom) return { side: 'top', remove }
  if (atTop) return { side: 'bottom', remove }
  return { side: 'top', remove }
}

/**
 * 解析 localStorage 调试值 `pod.debug.maxRows`（DOM 挂载行上限）。
 *
 * 为什么单独成函数：调试值可能是一年前写进去的脏数据（负数、'abc'、JSON 片段），
 * 直接 Number() 会拿到 NaN——上限为 NaN 时「超过上限」永远不成立，于是一直不裁剪，
 * 直到真机卡死才发现。规则：
 *  - null/undefined/''（含纯空白）/非法/负数 → fallback；
 *  - '0' → 0（0 = 不裁剪，调试用）；0 是合法值，不能当成「没配置」；
 *  - 其余按 Number.parseInt(String(raw), 10)：'120' / ' 120 ' → 120，'12.9' → 12。
 *
 * fallback 本身非法（非有限/负数）时按 0 处理，与 trimProtected 对非法上限的约定一致
 * （宁可先不裁，也不要因为一次传参错误把上限变成负数而疯狂卸载行）。
 *
 * @param raw localStorage 原始值（可能为 null/字符串/任何脏值）
 * @param fallback 解析失败时的默认上限（调用方传 DEFAULT_MAX_MOUNTED_ROWS = 200）
 * @returns 非负整数上限；0 表示不裁剪
 */
export function resolveMaxRows(raw: unknown, fallback: number): number {
  const base = toNonNegativeInt(fallback)
  if (raw === null || raw === undefined) return base
  const text = String(raw).trim()
  if (!text) return base
  const parsed = Number.parseInt(text, 10)
  if (!Number.isFinite(parsed) || parsed < 0) return base
  return parsed
}

/**
 * 从「最后一条已挂载消息」之后取缺失的尾部消息（升序，不含 lastMountedKey 本身）。
 *
 * 用途（B1）：行数超上限时从底部卸载的行记进 droppedTailKeys，滚回底部时用本函数
 * 从内存快照里把卸载掉的行补回来——旧实现底部卸载既不记录也不补回，滚回底部就缺行。
 * 只看 key 之后的顺序，不关心哪些 key 曾被卸载（调用方自己跳过已挂载的 key），
 * 这样 droppedTailKeys 漏记一两行也不会造成缺行。
 *
 * 边界：
 *  - messages 非数组/空 → []；limit<=0/非有限 → []；lastMountedKey 为空 → []；
 *  - lastMountedKey 在快照里找不到（切换会话/被裁掉）→ []，调用方据此清掉 droppedTailKeys；
 *  - key 在尾部（后面没有消息）→ []；limit 大于剩余 → 返回剩余全部；
 *  - 同 key 重复（seq 回绕）时取**最后一次**出现：那一行才是「最后一条挂载」，
 *    从它之后补才不会把已挂载过的重复 key 再补一遍。
 *
 * @param messages 内存里的完整消息快照（升序）
 * @param lastMountedKey 当前最后一条已挂载消息的 key（空值返回空页）
 * @param limit 本次最多补多少条
 * @param keyOf 默认 nodeKey（与 olderFromMemory 同一约定）
 * @returns 升序新数组（slice，不改入参）
 */
export function missingTail<M extends Message>(
  messages: readonly M[] | null | undefined,
  lastMountedKey: unknown,
  limit: unknown,
  keyOf: MessageKeyOf<M> | null = nodeKey,
): M[] {
  if (!Array.isArray(messages) || messages.length === 0) return []
  const count = Math.floor(toNumber(limit))
  if (count <= 0) return []
  const want = String(lastMountedKey ?? '')
  if (!want) return []
  const resolve = keyResolver(keyOf)
  let index = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (String(resolve(messages[i])) === want) {
      index = i
      break
    }
  }
  if (index < 0) return []
  const rest = messages.length - index - 1
  const take = count < rest ? count : rest
  return messages.slice(index + 1, index + 1 + take)
}

// ── 离开页面收缩（B4）───────────────────────────────────
//
// 为什么抽成纯函数：收缩要同时满足「贴底时回来还在底部」和「看历史时回来还停在
// 原来那一段」，而锚点位置 × keep 大小 × 总数边界在真机上很难同时撞到；拆出来可单测，
// chat-view 只负责按 [start, end) 卸载区间外的行。

/** B4：收缩后保留的消息行区间 [start, end)（0-based，end 不含）。 */
export interface ShrinkRange {
  start: number
  end: number
}

/**
 * 计算收缩时保留哪一段（纯函数）。
 *
 * 场景（B4）：离开聊天页 / 退后台时把已挂载的消息行收缩到 keep 条，减少常驻 DOM
 * 与图片解码；保留区间是 [start, end)，chat-view 按它卸载区间外的行。
 *
 * 规则：
 *  - total / keep / anchorIndex 先归一为有限整数（NaN/Infinity 当 0，负数当 0，小数向下取整）；
 *  - total<=0 → {0,0}；keep<=0 → 按 1 计算；
 *  - total<=keep → {0,total}（不需要收缩，原样保留，连贴底/锚点都不用看）；
 *  - stick=true（贴底）→ 保留最后 keep 条：{total-keep, total}，回来时视口仍在底部；
 *  - stick=false（在看历史）→ 以"当前视口第一条可见行"为锚点，让锚点落在保留窗口约
 *    1/3 处：start = anchorIndex - floor(keep/3)，再 clamp 到 [0, total-keep]；
 *    上方留下这点缓冲，回来时不会立刻触发"加载更早"；
 *  - anchorIndex 缺省/非法（undefined/NaN/负数）→ 0；超过 total-1 → total-1。
 *  - 返回值保证 start>=0、end=start+keep<=total、end>start（total>0 时）。
 *
 * 不依赖 DOM：只算区间，卸载行、补偿 scrollTop 由调用方负责。
 *
 * @param total 消息总条数
 * @param keep 收缩后保留的条数
 * @param anchorIndex 用户正在看的锚点行下标（0-based，通常是视口第一条可见行）
 * @param stick 收缩前是否贴底（true=保留尾部，false=以锚点为准）
 * @returns 保留区间 [start, end)（0-based，end 不含）
 */
export function planShrinkRange(total: number, keep: number, anchorIndex: number, stick: boolean): ShrinkRange {
  const count = toNonNegativeInt(total)
  if (count <= 0) return { start: 0, end: 0 }
  const want = toNonNegativeInt(keep)
  const size = want > 0 ? want : 1
  if (count <= size) return { start: 0, end: count }
  if (Boolean(stick)) return { start: count - size, end: count }
  const last = count - 1
  const rawAnchor = toNonNegativeInt(anchorIndex)
  const anchor = rawAnchor < last ? rawAnchor : last
  // floor(keep/3) 让锚点落在保留窗口约 1/3 处（keep=1/2 时为 0，锚点即窗口起点）
  const start = Math.min(Math.max(anchor - Math.floor(size / 3), 0), count - size)
  return { start, end: start + size }
}
