// 内存诊断纯逻辑的单测：node --test test/memory.test.mjs
//
// src/diagnostics/memory.ts 只做整理/格式化（数据采集在 main.ts），所以这里锁的是
// 诊断页那行文案的契约：字段顺序、单位换算、全角括号，以及各种脏输入的兜底。
// 真机上凑不出「performance.memory 缺失 + 字段全是 NaN/负数/字符串」这种组合，
// 而这些恰恰是内存诊断最容易被误读的地方。
import assert from 'node:assert/strict'
import test from 'node:test'

import { collectMemory, formatMemoryLine } from '../web/build/diagnostics/memory.js'

/**
 * 一份「什么都有」的快照：字节数都按目标显示值反推，保证断言是精确值。
 * 12.3MB / 40.0MB / 2048MB、3.2MB 缓存、180KB 背景图。
 */
const fullSnapshot = () => ({
  performanceMemory: {
    usedJSHeapSize: 12897485, // 12.3MB
    totalJSHeapSize: 41943040, // 40.0MB
    jsHeapSizeLimit: 2147483648, // 2048MB
  },
  domNodes: 1234,
  rows: { mounted: 40, window: 40, droppedTop: 3, droppedTail: 0 },
  files: { cacheEntries: 12, cacheBytes: 3355443, inflight: 1 },
  stickers: { loaded: false, count: 0, bytes: 0 },
  images: { dom: 8 },
  messages: { total: 350 },
  background: { image: true, dataUrlBytes: 184320 },
})

/** 递归冻结：用来证明 collectMemory 不改入参（ESM 严格模式下写冻结对象会抛错）。 */
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

test('collectMemory：完整快照的字段、单位换算与 line 逐字匹配', () => {
  const report = collectMemory(fullSnapshot())
  // 字节 → MB 保留 1 位小数；缓存体量保留原始字节数，背景图给 KB
  assert.deepEqual(report.jsHeap, { usedMB: 12.3, totalMB: 40, limitMB: 2048 })
  assert.equal(report.domNodes, 1234)
  assert.deepEqual(report.rows, { mounted: 40, window: 40, droppedTop: 3, droppedTail: 0 })
  assert.deepEqual(report.files, { cacheEntries: 12, cacheBytes: 3355443, inflight: 1 })
  assert.deepEqual(report.stickers, { loaded: false, count: 0, bytes: 0 })
  assert.deepEqual(report.images, { dom: 8 })
  assert.deepEqual(report.messages, { total: 350 })
  assert.deepEqual(report.background, { image: true, dataUrlKB: 180 })
  // 逐字匹配：段落顺序、' · ' 分隔符、全角括号、单位都是契约
  assert.equal(
    report.line,
    '内存 JS 堆 12.3/40.0MB（上限 2048MB） · DOM 1234 节点 · 行 40/40 · 文件缓存 12 个/3.2MB · 表情 0 张/0KB · 图片 8 · 消息 350 · 背景图 180KB',
  )
  // 固定 8 段：多一段少一段都会让 split 长度变
  assert.equal(report.line.split(' · ').length, 8)
})

test('collectMemory：空快照全部兜底 0，不抛错', () => {
  const { line, ...body } = collectMemory({})
  assert.deepEqual(body, {
    jsHeap: { usedMB: null, totalMB: null, limitMB: null },
    domNodes: 0,
    rows: { mounted: 0, window: 0, droppedTop: 0, droppedTail: 0 },
    files: { cacheEntries: 0, cacheBytes: 0, inflight: 0 },
    stickers: { loaded: false, count: 0, bytes: 0 },
    images: { dom: 0 },
    messages: { total: 0 },
    background: { image: false, dataUrlKB: 0 },
  })
  assert.equal(
    line,
    '内存 JS 堆 —（本环境无 performance.memory） · DOM 0 节点 · 行 0 · 文件缓存 0 个/0MB · 表情 0 张/0KB · 图片 0 · 消息 0 · 背景 纯色',
  )
})

test('collectMemory：没有 performance.memory 时三个 MB 为 null，line 说明原因', () => {
  const report = collectMemory({ domNodes: 10 })
  assert.deepEqual(report.jsHeap, { usedMB: null, totalMB: null, limitMB: null })
  // 不显示 0MB（会被误读成「堆是空的」），而是明确说明本环境没有该 API
  assert.ok(report.line.startsWith('内存 JS 堆 —'))
  assert.ok(report.line.includes('无 performance.memory'))
  // 其余段落照常输出，不因缺 JS 堆就整行消失
  assert.ok(report.line.includes('DOM 10 节点'))
  // 显式 null 与整个字段缺失同一种处理
  assert.deepEqual(collectMemory({ performanceMemory: null }), collectMemory({}))
})

test('collectMemory：负数/NaN/Infinity/字符串数字兜底，且不把 NaN 写进 line', () => {
  const report = collectMemory({
    performanceMemory: { usedJSHeapSize: -1, totalJSHeapSize: Number.NaN, jsHeapSizeLimit: Number.POSITIVE_INFINITY },
    domNodes: -5,
    rows: { mounted: Number.NaN, window: -2, droppedTop: Number.POSITIVE_INFINITY, droppedTail: '7' },
    files: { cacheEntries: -12, cacheBytes: Number.NaN, inflight: '3' },
    stickers: { loaded: 'yes', count: Number.NEGATIVE_INFINITY, bytes: -9 },
    images: { dom: 'x' },
    messages: { total: -1 },
    background: { image: 0, dataUrlBytes: Number.NaN },
  })
  assert.deepEqual(report.jsHeap, { usedMB: 0, totalMB: 0, limitMB: 0 })
  assert.equal(report.domNodes, 0)
  // 字符串数字按数值处理（'7' → 7、'3' → 3），其余非法值一律 0
  assert.deepEqual(report.rows, { mounted: 0, window: 0, droppedTop: 0, droppedTail: 7 })
  assert.deepEqual(report.files, { cacheEntries: 0, cacheBytes: 0, inflight: 3 })
  assert.deepEqual(report.stickers, { loaded: true, count: 0, bytes: 0 })
  assert.equal(report.images.dom, 0)
  assert.equal(report.messages.total, 0)
  assert.deepEqual(report.background, { image: false, dataUrlKB: 0 })
  assert.doesNotMatch(report.line, /NaN|Infinity|undefined|null/)
  // 对象在、字段全非法 → 按 0MB 显示，不走「本环境没有 performance.memory」分支
  assert.ok(report.line.includes('JS 堆 0.0/0.0MB（上限 0MB）'))
})

test('collectMemory：背景有图/无图的两种 line', () => {
  const withImage = collectMemory({ background: { image: true, dataUrlBytes: 184320 } })
  assert.equal(withImage.background.dataUrlKB, 180)
  assert.ok(withImage.line.endsWith('背景图 180KB'))

  const noImage = collectMemory({ background: { image: false, dataUrlBytes: 184320 } })
  assert.equal(noImage.background.image, false)
  assert.ok(noImage.line.endsWith('背景 纯色'))

  // 有图但没量到字节 → 背景图 0KB，不该退回「纯色」（否则看不出是漏采集）
  assert.ok(collectMemory({ background: { image: true } }).line.endsWith('背景图 0KB'))
})

test('collectMemory：rows.window 为 0 时 line 只显示 mounted', () => {
  const noWindow = collectMemory({ rows: { mounted: 40, window: 0 } })
  assert.equal(noWindow.rows.window, 0)
  assert.ok(noWindow.line.includes(' · 行 40 · '))
  assert.ok(!noWindow.line.includes('行 40/'))
  // window 缺省同样只显示 mounted（全量挂载、没开窗口裁剪的老路径）
  assert.ok(collectMemory({ rows: { mounted: 40 } }).line.includes(' · 行 40 · '))
  // 正常窗口仍然是 挂载/窗口
  assert.ok(collectMemory({ rows: { mounted: 5, window: 40 } }).line.includes(' · 行 5/40 · '))
})

test('formatMemoryLine：与 report.line 逐字一致，重复调用稳定且不改报告', () => {
  const report = collectMemory(fullSnapshot())
  assert.equal(formatMemoryLine(report), report.line)
  assert.equal(formatMemoryLine({ ...report }), report.line)
  assert.equal(formatMemoryLine(report), formatMemoryLine(report))
  assert.equal(formatMemoryLine(collectMemory({})), collectMemory({}).line)
  // 只读：格式化不该改报告（诊断页会拿同一个对象显示两次）
  const before = JSON.stringify(report)
  formatMemoryLine(report)
  assert.equal(JSON.stringify(report), before)
})

test('单位换算：字节→MB/KB 的 0.5 进位边界', () => {
  const cacheLine = (bytes) => collectMemory({ files: { cacheEntries: 1, cacheBytes: bytes } }).line
  // 0.05MB = 52428.8B：多 1 字节进位成 0.1MB，少 1 字节落到 0MB
  assert.ok(cacheLine(52429).includes('文件缓存 1 个/0.1MB'))
  assert.ok(cacheLine(52428).includes('文件缓存 1 个/0MB'))
  // 1.5MB 是精确值，不能被舍成 1MB 或 2MB
  assert.ok(cacheLine(1.5 * 1024 * 1024).includes('文件缓存 1 个/1.5MB'))

  const backgroundKB = (bytes) => collectMemory({ background: { image: true, dataUrlBytes: bytes } })
  // 1023B 差 1 字节到 1KB，按 1 位小数仍是 1KB；1024B 正好 1KB
  assert.equal(backgroundKB(1023).background.dataUrlKB, 1)
  assert.ok(backgroundKB(1023).line.endsWith('背景图 1KB'))
  assert.equal(backgroundKB(1024).background.dataUrlKB, 1)
  // 半 KB 要显示成 0.5KB，不能抹成 0
  assert.equal(backgroundKB(512).background.dataUrlKB, 0.5)
  assert.ok(backgroundKB(512).line.endsWith('背景图 0.5KB'))

  // 表情的字节同样走 KB（2048B = 2KB），原始字节数保留在结构化数据里
  const stickers = collectMemory({ stickers: { loaded: true, count: 3, bytes: 2048 } })
  assert.deepEqual(stickers.stickers, { loaded: true, count: 3, bytes: 2048 })
  assert.ok(stickers.line.includes('表情 3 张/2KB'))
})

test('collectMemory：纯函数——不改入参、每次返回新对象', () => {
  const snapshot = deepFreeze(fullSnapshot())
  // 冻结后若内部写回入参，这里会直接抛错
  const first = collectMemory(snapshot)
  const second = collectMemory(snapshot)
  assert.deepEqual(first, second)
  assert.notEqual(first, second)
  // 不能把入参的嵌套对象直接当返回值用（外部改报告会污染快照）
  assert.notEqual(first.rows, snapshot.rows)
  assert.notEqual(first.files, snapshot.files)
  assert.notEqual(first.background, snapshot.background)
})

test('collectMemory：null/undefined 入参在运行期也按空快照处理', () => {
  const empty = collectMemory({})
  // 类型契约要求传快照，但调试台/采集失败时可能传空：运行期不该炸
  assert.doesNotThrow(() => collectMemory(null))
  assert.doesNotThrow(() => collectMemory(undefined))
  assert.deepEqual(collectMemory(null), empty)
  assert.deepEqual(collectMemory(undefined), empty)
})
