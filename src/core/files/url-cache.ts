// 文件 objectURL 缓存的淘汰决策（纯逻辑：不碰 DOM、不碰 Map、不调用 revoke）
//
// 背景：main.ts 里 state.fileUrls 是「文件 id -> objectURL」的常驻映射，而 objectURL
// 会一直把 Blob 锁在内存里——图片/文件预览得越多，内存越下不来。为了能按
// 「LRU + 数量/字节上限 + pinned + 空闲保护」淘汰，这里把**决策**单独抽出来：
//   - 真实 objectURL 的创建/revoke、state.fileUrls 这个 Map 的增删，全部留在 main.ts；
//   - 本模块只回答「这一轮该 revoke 哪些、保留哪些」，不产生任何侧效应；
//   - 所以可以脱离浏览器用 node:test 直接测（边界条件靠真聊图片很难造出来）。
//
// 约定：entries 里各对象的 size/usedAt 即使运行时是 NaN/负数/Infinity 也按 0 处理，
// 不让坏数据把统计变成 NaN、把排序搞乱。

/** 一个已缓存的 objectURL 条目。 */
export interface UrlCacheEntry {
  id: string
  url: string
  /** Blob 字节数；未知时 0 */
  size: number
  /** 最近一次使用时间（毫秒时间戳） */
  usedAt: number
}

/** 淘汰参数（由 main.ts 每轮按当前上限/占用/时间算好传进来）。 */
export interface EvictionOptions {
  /** 最多保留几个；<=0 表示不按数量限制 */
  maxCount: number
  /** 最多保留多少字节；<=0 表示不按字节限制 */
  maxBytes: number
  /** 当前文档仍引用的 objectURL（不允许 revoke） */
  pinned: readonly string[]
  /** 最近这么多次毫秒内用过的也不淘汰（保护正在加载/刚显示的图） */
  idleMs: number
  now: number
}

/** 一轮淘汰的结果。 */
export interface EvictionPlan {
  /** 需要 revoke 的条目，按 usedAt 从旧到新 */
  evicted: UrlCacheEntry[]
  /** 保留的条目（原对象引用，顺序按 usedAt 从新到旧或输入顺序均可） */
  kept: UrlCacheEntry[]
  /** 保留条目的总字节数 */
  bytes: number
}

/** 淘汰决策用的一行内部视图：原条目 + 归一化后的字节/时间。 */
interface Row {
  entry: UrlCacheEntry
  id: string
  size: number
  usedAt: number
  evicted: boolean
}

/** 非负有限数：NaN/Infinity/负数（含运行时坏数据）一律归 0。 */
function toNonNegative(value: number): number {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/** 上限归一化：向下取整后 <=0 或非法值都表示「不限制」（返回 0）。 */
function toLimit(value: number): number {
  const n = Math.floor(Number(value))
  return Number.isFinite(n) && n > 0 ? n : 0
}

/** 按 id 字典序比较（UTF-16 码元序，不依赖运行环境的 locale 排序规则）。 */
function compareId(left: string, right: string): number {
  if (left === right) return 0
  return left < right ? -1 : 1
}

/** 所有条目字节合计（负数/NaN/Infinity 当 0）。 */
export function cacheBytes(entries: readonly UrlCacheEntry[]): number {
  let total = 0
  for (const entry of entries) total += toNonNegative(entry.size)
  return total
}

/**
 * 计算本轮要淘汰哪些条目；不修改入参、不调用 revoke（侧效应由调用方做）。
 *
 * 规则：
 *   - pinned（当前文档仍引用）和「最近 idleMs 内用过」的条目受保护，绝不淘汰；
 *   - 其余条目按 usedAt 升序（相同则 id 字典序）依次淘汰，直到同时满足两个上限；
 *   - 受保护条目太多导致够不到上限时，返回「能淘汰的都淘汰」的计划，不强求达标；
 *   - 两个上限都 <=0 时不淘汰，kept 原样返回；
 *   - entries 为空时返回空计划。
 *
 * @param entries 当前缓存里的全部条目（不会被修改）
 * @param options 上限、pinned、空闲保护窗口与当前时间
 * @returns evicted 按淘汰顺序（旧 -> 新）；kept 保持输入顺序且是原对象引用
 */
export function planEvictions(entries: readonly UrlCacheEntry[], options: EvictionOptions): EvictionPlan {
  if (entries.length === 0) return { evicted: [], kept: [], bytes: 0 }

  const maxCount = toLimit(options.maxCount)
  const maxBytes = toLimit(options.maxBytes)
  // 两个上限都没开：kept 原样返回，不排序也不归一化
  if (maxCount === 0 && maxBytes === 0) {
    return { evicted: [], kept: entries.slice(), bytes: cacheBytes(entries) }
  }

  const now = Number.isFinite(options.now) ? options.now : 0
  // idleMs 非法或 <=0 时不做空闲保护：开关坏了不该把整个缓存锁死
  const idleMs = Number.isFinite(options.idleMs) && options.idleMs > 0 ? options.idleMs : 0
  const pinned: readonly string[] = Array.isArray(options.pinned) ? options.pinned : []
  const pinnedKeys = new Set<string>()
  for (const key of pinned) pinnedKeys.add(String(key))

  const rows: Row[] = []
  let bytes = 0
  for (const entry of entries) {
    const size = toNonNegative(entry.size)
    rows.push({
      entry,
      id: String(entry.id),
      size,
      usedAt: toNonNegative(entry.usedAt),
      evicted: false,
    })
    bytes += size
  }

  // pinned 按 objectURL 匹配（调用方传的就是 url）；同时认 id，避免调用方拿错字段时
  // 把正在显示的图 revoke 掉——两种键不会互撞（文件 id 不会长得像 blob: URL）。
  const isPinned = (row: Row): boolean => pinnedKeys.has(row.entry.url) || pinnedKeys.has(row.id)
  // 「刚用过」保护：now - usedAt < idleMs 的条目这一轮不动
  const isIdleProtected = (row: Row): boolean => now - row.usedAt < idleMs

  // 候选按 usedAt 从旧到新（相同时间按 id 字典序）排队，逐个淘汰
  const candidates = rows.filter((row) => !isPinned(row) && !isIdleProtected(row))
  candidates.sort((left, right) => left.usedAt - right.usedAt || compareId(left.id, right.id))

  const evicted: UrlCacheEntry[] = []
  let keptCount = rows.length
  for (const row of candidates) {
    const overCount = maxCount > 0 && keptCount > maxCount
    const overBytes = maxBytes > 0 && bytes > maxBytes
    // 两个上限都满足了就收手；受保护条目不在候选里，所以永远不会被淘汰
    if (!overCount && !overBytes) break
    row.evicted = true
    evicted.push(row.entry)
    keptCount -= 1
    bytes -= row.size
  }

  // kept 用输入顺序，元素仍是原对象引用（调用方按 id 删 Map 最方便）
  const kept = rows.filter((row) => !row.evicted).map((row) => row.entry)
  return { evicted, kept, bytes }
}

/**
 * 解析调试开关（localStorage 里的字符串）：合法非负数字返回 floor；
 * 缺失/非法返回 fallback；0 是合法值（调用方解释为「不限制」）。
 *
 * 数字类型也接受（便于代码里直接传默认值/测试）；测试/调试工具用字符串即可。
 *
 * @param raw localStorage.getItem 的返回值（可能 null / undefined / 空串）
 * @param fallback raw 非法时使用的默认值（原样返回，调用方应传合法值）
 */
export function parseLimit(raw: unknown, fallback: number): number {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return fallback
    return Math.max(0, Math.floor(raw))
  }
  if (typeof raw !== 'string') return fallback
  const text = raw.trim()
  if (text === '') return fallback
  const value = Number(text)
  if (!Number.isFinite(value) || value < 0) return fallback
  return Math.max(0, Math.floor(value))
}
