// 文件 objectURL 缓存的淘汰决策（纯逻辑：不碰 DOM、不碰 Map、不调用 revoke）
//
// 背景：main.ts 里 state.fileUrls 是「文件 id -> objectURL」的常驻映射，而 objectURL
// 会一直把 Blob 锁在内存里——图片/文件预览得越多，内存越下不来。为了能按
// 「LRU + 数量/字节上限 + pinned + 空闲保护」淘汰，这里把**决策**单独抽出来：
//   - 真实 objectURL 的创建/revoke、state.fileUrls 这个 Map 的增删，全部留在 main.ts；
//   - 本模块只回答「这一轮该 revoke 哪些、保留哪些」，不产生任何侧效应；
//   - 所以可以脱离浏览器用 node:test 直接测（边界条件靠真聊图片很难造出来）。
//
// B3（引用计数 LRU）扩展：条目可带 `refs`——行节点仍显示这个 objectURL 时 >0。
//   - planEvictions：`refs > 0` 的条目和 pinned/空闲期内的条目一样受保护，永不淘汰；
//   - planIdleRelease：引用归零、过了空闲保护期、且「空闲条目数 > 低水位」时，
//     把最旧的空闲条目挑出来（这部分不受数量/字节上限约束，专门给「行卸载后真正释放」用）；
//   - refsOf / totalRefs / uniqueBlobUrls：main.ts 的 retain/release 记账小工具。
//
// 约定：entries 里各对象的 size/usedAt/refs 即使运行时是 NaN/负数/Infinity 也按 0 处理，
// 不让坏数据把统计变成 NaN、把排序搞乱。

/** 一个已缓存的 objectURL 条目。 */
export interface UrlCacheEntry {
  id: string
  url: string
  /** Blob 字节数；未知时 0 */
  size: number
  /** 最近一次使用时间（毫秒时间戳） */
  usedAt: number
  /**
   * 当前 DOM 引用数（B3：行节点 mount/unmount 时 retain/release）。
   * 缺省/非法按 0；>0 表示还有行显示着这个 objectURL，绝不能 revoke。
   */
  refs?: number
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

/** 空闲清扫参数（B3：引用归零后「及时释放」用）。 */
export interface IdleReleaseOptions {
  /** 当前文档仍引用的 objectURL（不允许 revoke） */
  pinned: readonly string[]
  /** 最近这么多次毫秒内用过的仍算「活跃」，不释放（避免刚归零就 revoke 打断下载/预览） */
  idleMs: number
  now: number
  /** 空闲条目保留上限（低水位）：空闲条目降到这个数量就停手；非法/<=0 表示全部释放 */
  lowWater: number
}

/** 一轮空闲清扫的结果。 */
export interface IdleReleasePlan {
  /** 可以 revoke 的空闲条目，按 usedAt 从旧到新 */
  released: UrlCacheEntry[]
  /** 没被挑中的条目（原对象引用，输入顺序） */
  kept: UrlCacheEntry[]
}

/** 淘汰决策用的一行内部视图：原条目 + 归一化后的字节/时间/引用数。 */
interface Row {
  entry: UrlCacheEntry
  id: string
  size: number
  usedAt: number
  refs: number
  evicted: boolean
}

/** 非负有限数：NaN/Infinity/负数（含运行时坏数据）一律归 0。 */
function toNonNegative(value: number): number {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/** 引用数归一化：缺省/非法/负数归 0；小数向下取整（引用数只能是整数）。 */
function toRefs(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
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
 * 单个条目的引用数（B3）：缺省/非法按 0。
 *
 * main.ts retain/release 用它读写 `entry.refs`，避免直接拿 undefined/NaN 做算术。
 */
export function refsOf(entry: UrlCacheEntry): number {
  return toRefs(entry ? entry.refs : 0)
}

/** 所有条目当前的引用数合计（诊断 `__podMem().files.refs` 用）。 */
export function totalRefs(entries: readonly UrlCacheEntry[]): number {
  let total = 0
  for (const entry of entries) total += refsOf(entry)
  return total
}

/**
 * 从一组 src 值里挑出 `blob:` objectURL，去重后返回（保持首次出现顺序）。
 *
 * 用途（B3）：ChatView 行挂载/媒体加载完成后，把节点里 img/audio/video 的 src 交给
 * main.ts 做 retain；同一行里同一个 URL 出现多次（两张图引用同一文件）只算一次引用，
 * 否则 release 一次还会剩一半计数。
 *
 * @param sources 任意 src 值（运行时可能是 undefined/空串/服务端直链）
 */
export function uniqueBlobUrls(sources: readonly unknown[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const source of sources) {
    if (typeof source !== 'string') continue
    if (!source.startsWith('blob:')) continue
    if (seen.has(source)) continue
    seen.add(source)
    out.push(source)
  }
  return out
}

/** pinned 判定：按 objectURL 或 id 都认（两种键不会互撞：文件 id 不会长得像 blob: URL）。 */
function isPinnedEntry(entry: UrlCacheEntry, pinnedKeys: ReadonlySet<string>): boolean {
  return pinnedKeys.has(entry.url) || pinnedKeys.has(String(entry.id))
}

/** 把 options.pinned 归一化成 Set（运行时可能不是数组）。 */
function pinnedKeysOf(options: EvictionOptions | IdleReleaseOptions): Set<string> {
  const pinned: readonly string[] = Array.isArray(options.pinned) ? options.pinned : []
  const keys = new Set<string>()
  for (const key of pinned) keys.add(String(key))
  return keys
}

/** idleMs 归一化：非法或 <=0 时不做空闲保护（开关坏了不该把整个缓存锁死）。 */
function idleWindowOf(options: EvictionOptions | IdleReleaseOptions): number {
  return Number.isFinite(options.idleMs) && options.idleMs > 0 ? options.idleMs : 0
}

/**
 * 计算本轮要淘汰哪些条目；不修改入参、不调用 revoke（侧效应由调用方做）。
 *
 * 规则：
 *   - pinned（当前文档仍引用）、`refs > 0`（行节点仍引用，B3）和「最近 idleMs 内用过」
 *     的条目受保护，绝不淘汰；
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
  const idleMs = idleWindowOf(options)
  const pinnedKeys = pinnedKeysOf(options)

  const rows: Row[] = []
  let bytes = 0
  for (const entry of entries) {
    const size = toNonNegative(entry.size)
    rows.push({
      entry,
      id: String(entry.id),
      size,
      usedAt: toNonNegative(entry.usedAt),
      refs: refsOf(entry),
      evicted: false,
    })
    bytes += size
  }

  // 「刚用过」保护：now - usedAt < idleMs 的条目这一轮不动
  const isIdleProtected = (row: Row): boolean => now - row.usedAt < idleMs
  // B3：还有行节点显示它的条目这一轮也不动（优先于 LRU 和上限）
  const isReferenced = (row: Row): boolean => row.refs > 0

  // 候选按 usedAt 从旧到新（相同时间按 id 字典序）排队，逐个淘汰
  const candidates = rows.filter(
    (row) => !isPinnedEntry(row.entry, pinnedKeys) && !isIdleProtected(row) && !isReferenced(row),
  )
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
 * B3：引用释放后的空闲清扫——把「没人引用、也过了空闲保护期」的条目数量降回低水位。
 *
 * 与 planEvictions 的分工：planEvictions 只回答「超没超数量/字节上限」，
 * 满编以内（例如缓存 24 个上限、行卸载后剩 20 个）时它一个都不会淘汰；
 * 本函数专门补这一块：refs 归零且空闲条目数 > lowWater 时，从最旧的开始释放，
 * 只保留 lowWater 个最新的空闲条目。pinned / refs>0 / 空闲保护期内的照旧不动。
 *
 * 调用时机由 main.ts 决定（释放到 0 之后延迟到空闲保护期结束再跑，避免打断下载/预览）。
 *
 * @param entries 当前缓存里的全部条目（不会被修改）
 * @param options pinned、空闲保护窗口、当前时间与低水位
 * @returns released 按释放顺序（旧 -> 新）；kept 保持输入顺序且是原对象引用
 */
export function planIdleRelease(
  entries: readonly UrlCacheEntry[],
  options: IdleReleaseOptions,
): IdleReleasePlan {
  if (entries.length === 0) return { released: [], kept: [] }

  const now = Number.isFinite(options.now) ? options.now : 0
  const idleMs = idleWindowOf(options)
  const pinnedKeys = pinnedKeysOf(options)
  // 低水位非法（NaN/Infinity/负数）一律按 0：全部释放空闲条目，宁少勿多占内存
  const lowWater = toLimit(options.lowWater)

  const idle: { entry: UrlCacheEntry; id: string; usedAt: number }[] = []
  for (const entry of entries) {
    if (refsOf(entry) > 0) continue
    if (isPinnedEntry(entry, pinnedKeys)) continue
    const usedAt = toNonNegative(entry.usedAt)
    if (now - usedAt < idleMs) continue
    idle.push({ entry, id: String(entry.id), usedAt })
  }
  if (idle.length <= lowWater) return { released: [], kept: entries.slice() }

  idle.sort((left, right) => left.usedAt - right.usedAt || compareId(left.id, right.id))
  const excess = idle.length - lowWater
  const released: UrlCacheEntry[] = []
  for (let index = 0; index < excess; index += 1) released.push(idle[index].entry)
  const releasedSet = new Set<UrlCacheEntry>(released)
  const kept = entries.filter((entry) => !releasedSet.has(entry))
  return { released, kept }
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
