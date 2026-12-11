// 内存诊断的纯逻辑：把 main.ts 采集到的「内存快照」整理成诊断页的一行摘要，
// 以及 window.__podMem() 的结构化数据（MemoryReport）。
//
// 数据采集在 main.ts（performance.memory、DOM 节点数、行窗口、文件缓存、表情/
// 图片/消息计数、背景图 data URL 大小），本模块只负责整理/格式化：纯函数、
// 不读全局对象、不碰 DOM，所以能直接在 Node 里单测（见 test/memory.test.mjs）。
//
// 为什么要拆出来：诊断页这些数字只能靠真机慢慢攒，而内存泄漏、行窗口裁剪失效
// 这类问题的边界恰恰是「performance.memory 缺失」「字段是 NaN/负数/字符串」
// 「字节换算的 0.5 进位」——真机凑不出这些组合，只能靠纯函数 + 单测锁住。
//
// 文案口径（字段顺序固定，用 " · " 分隔）：
//   内存 JS 堆 12.3/40.0MB（上限 2048MB） · DOM 1234 节点 · 行 40/40 ·
//   文件缓存 12 个/3.2MB · 表情 0 张/0KB · 图片 8 · 消息 350 · 背景图 180KB
// 其中 JS 堆的 已用/总量 固定 1 位小数（示例里的 40.0），上限按 1 位小数取整后
// 去掉多余的 .0（示例里的 2048MB）；文件缓存/表情/背景的 MB、KB 用同样口径的
// 1 位小数，整数就不补 .0（示例里的 0KB、180KB）。

/** performance.memory（Chrome 非标准扩展）里本模块关心的三个字段。 */
export interface PerformanceMemoryLike {
  usedJSHeapSize?: number
  totalJSHeapSize?: number
  jsHeapSizeLimit?: number
}

/** main.ts 采集到的原始快照：字段全可缺省，缺失/非法值由本模块兜底。 */
export interface MemorySnapshot {
  performanceMemory?: PerformanceMemoryLike | null
  domNodes?: number
  rows?: { mounted?: number; window?: number; droppedTop?: number; droppedTail?: number }
  files?: { cacheEntries?: number; cacheBytes?: number; inflight?: number }
  stickers?: { loaded?: boolean; count?: number; bytes?: number }
  images?: { dom?: number }
  messages?: { total?: number }
  background?: { image?: boolean; dataUrlBytes?: number }
}

/** 整理后的结构化报告：全部字段都有值，可直接给 window.__podMem() 用。 */
export interface MemoryReport {
  jsHeap: { usedMB: number | null; totalMB: number | null; limitMB: number | null }
  domNodes: number
  rows: { mounted: number; window: number; droppedTop: number; droppedTail: number }
  files: { cacheEntries: number; cacheBytes: number; inflight: number }
  stickers: { loaded: boolean; count: number; bytes: number }
  images: { dom: number }
  messages: { total: number }
  background: { image: boolean; dataUrlKB: number }
  /** 诊断页用的一行摘要（字段顺序固定，见下） */
  line: string
}

/** 各段文案之间的分隔符（诊断页和 __podMem().line 共用，别各写一个）。 */
const SEGMENT_SEPARATOR = ' · '

/** 字节换算用二进制口径（1KB = 1024B），和 performance.memory 的字节数一致。 */
const BYTES_PER_KB = 1024
const BYTES_PER_MB = 1024 * 1024

/**
 * JS 堆那段的「不可用」文案。
 *
 * 为什么不用 0MB 顶上：Safari/Firefox 没有 performance.memory，显示 0MB 会被
 * 误读成「堆是空的」，反而不如直接说明本环境没有这个 API。
 */
const NO_HEAP_TEXT = 'JS 堆 —（本环境无 performance.memory）'

/** 统一取数字：缺失/null/NaN/Infinity 一律当 0（负数由 toCount/toBytes 再兜）。 */
function toNumber(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

/** 计数类字段（节点数/行数/条目数等）：非法或负数 → 0，其余四舍五入成整数。 */
function toCount(value: unknown): number {
  const n = toNumber(value)
  return n > 0 ? Math.round(n) : 0
}

/** 字节类字段：非法或负数 → 0；这里先保留小数，换算单位时再取整。 */
function toBytes(value: unknown): number {
  const n = toNumber(value)
  return n > 0 ? n : 0
}

/** 保留 1 位小数（四舍五入）：MB/KB 的统一口径，避免浮点长尾巴进诊断页。 */
function round1(value: number): number {
  return Math.round(value * 10) / 10
}

/** 字节 → MB（1 位小数）。 */
function bytesToMB(bytes: number): number {
  return round1(bytes / BYTES_PER_MB)
}

/** 字节 → KB（1 位小数）。 */
function bytesToKB(bytes: number): number {
  return round1(bytes / BYTES_PER_KB)
}

/**
 * 不含 line 的报告主体。
 *
 * 拆出来是为了让 collectMemory 先算数据、再用同一份数据生成 line，
 * 避免「算一遍 + 另写一遍格式化」两份口径漂移；formatMemoryLine 也必须能
 * 直接吃完整报告（报告是主体的超集，结构上可直接传入）。
 */
type MemoryMetrics = Omit<MemoryReport, 'line'>

/**
 * 把快照整理成报告主体：每一层都可能缺失，逐字段兜底，永不抛错。
 *
 * @param snapshot main.ts 采集的快照
 * @returns 字段齐全的报告主体
 */
function collectMetrics(snapshot: MemorySnapshot): MemoryMetrics {
  // 类型上 snapshot 不可为空（契约要求传入快照），但 JS 调用方（调试台/采集失败）
  // 可能传空：这里故意把局部类型放宽再取字段，运行期按空快照兜底，
  // 也不至于让「可选链」在严格模式下显得可疑。
  const data: MemorySnapshot | null | undefined = snapshot
  const memory = data?.performanceMemory ?? null
  // performance.memory 整个缺失时三个 MB 给 null（而不是 0），line 据此换文案；
  // 只要对象在，个别字段缺失/非法就按 0 兜底（见 toBytes）。
  const jsHeap: MemoryReport['jsHeap'] = memory
    ? {
        usedMB: bytesToMB(toBytes(memory.usedJSHeapSize)),
        totalMB: bytesToMB(toBytes(memory.totalJSHeapSize)),
        limitMB: bytesToMB(toBytes(memory.jsHeapSizeLimit)),
      }
    : { usedMB: null, totalMB: null, limitMB: null }

  const rows = data?.rows
  const files = data?.files
  const stickers = data?.stickers
  const background = data?.background

  return {
    jsHeap,
    domNodes: toCount(data?.domNodes),
    rows: {
      mounted: toCount(rows?.mounted),
      window: toCount(rows?.window),
      droppedTop: toCount(rows?.droppedTop),
      droppedTail: toCount(rows?.droppedTail),
    },
    files: {
      cacheEntries: toCount(files?.cacheEntries),
      // cacheBytes 保留原始字节数：结构化数据里给精确值，line 里才换算成 MB
      cacheBytes: toBytes(files?.cacheBytes),
      inflight: toCount(files?.inflight),
    },
    stickers: {
      loaded: Boolean(stickers?.loaded),
      count: toCount(stickers?.count),
      bytes: toBytes(stickers?.bytes),
    },
    images: { dom: toCount(data?.images?.dom) },
    messages: { total: toCount(data?.messages?.total) },
    background: {
      image: Boolean(background?.image),
      dataUrlKB: bytesToKB(toBytes(background?.dataUrlBytes)),
    },
  }
}

/**
 * JS 堆那段文案：没有 performance.memory 时给明确说明，有的话
 * `JS 堆 12.3/40.0MB（上限 2048MB）`（上限缺失时省掉括号那截）。
 *
 * @param jsHeap 报告里的 jsHeap
 * @returns 不含「内存 」前缀的单段文案
 */
function formatHeap(jsHeap: MemoryReport['jsHeap']): string {
  const { usedMB, totalMB, limitMB } = jsHeap
  // 三个 MB 同生同灭（collectMetrics 保证），任一为 null 就当本环境没有该 API
  if (usedMB === null || totalMB === null) return NO_HEAP_TEXT
  const heapText = `JS 堆 ${usedMB.toFixed(1)}/${totalMB.toFixed(1)}MB`
  return limitMB === null ? heapText : `${heapText}（上限 ${String(limitMB)}MB）`
}

/**
 * 由报告主体拼出一行摘要（字段顺序固定）。
 *
 * 顺序：JS 堆 → DOM → 行 → 文件缓存 → 表情 → 图片 → 消息 → 背景，
 * 共 8 段，用 " · " 连接；第一段前置「内存 」。
 *
 * @param metrics 报告主体（或完整报告，结构上是超集）
 * @returns 诊断页那一行
 */
function formatMetrics(metrics: MemoryMetrics): string {
  const { rows, files, stickers, images, messages, background } = metrics
  // window 为 0 表示「全量挂载、没开窗口裁剪」，这时只报 mounted，别写成 40/0
  const rowsText = rows.window > 0 ? `${rows.mounted}/${rows.window}` : String(rows.mounted)
  return [
    `内存 ${formatHeap(metrics.jsHeap)}`,
    `DOM ${metrics.domNodes} 节点`,
    `行 ${rowsText}`,
    // cacheBytes 是原始字节，这里换算成 MB；个数在前、体量在后
    `文件缓存 ${files.cacheEntries} 个/${String(bytesToMB(files.cacheBytes))}MB`,
    `表情 ${stickers.count} 张/${String(bytesToKB(stickers.bytes))}KB`,
    `图片 ${images.dom}`,
    `消息 ${messages.total}`,
    background.image ? `背景图 ${String(round1(background.dataUrlKB))}KB` : '背景 纯色',
  ].join(SEGMENT_SEPARATOR)
}

/**
 * 把内存快照整理成完整报告：结构化数据 + 诊断页一行摘要。
 *
 * 纯函数：同一份快照永远得到同样的结果，不读全局、不改入参。
 * 运行期也容忍 null/undefined 入参（采集失败时直接传空），此时各字段按 0 兜底。
 *
 * @param snapshot main.ts 采集到的快照
 * @returns 字段齐全的报告（含 line）
 */
export function collectMemory(snapshot: MemorySnapshot): MemoryReport {
  const metrics = collectMetrics(snapshot)
  return { ...metrics, line: formatMetrics(metrics) }
}

/**
 * 只由报告生成诊断页那一行（与 report.line 逐字一致）。
 *
 * 单独导出给「已经拿到报告、只想再格式化一次」的场景：
 * __podMem() 的返回值和诊断页文案必须同源，测试也用它断言 report.line 不漂移。
 *
 * @param report collectMemory 的返回值
 * @returns 一行摘要
 */
export function formatMemoryLine(report: MemoryReport): string {
  return formatMetrics(report)
}
