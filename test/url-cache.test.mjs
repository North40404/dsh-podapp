// objectURL 缓存淘汰纯逻辑的单元测试：node --test test/url-cache.test.mjs
//
// 被测模块只算淘汰计划，不创建/revoke objectURL——所以这里能用普通对象造出
// "超数量 / 超字节 / 被钉住 / 刚用过" 这些真聊图片很难稳定复现的边界。
import assert from 'node:assert/strict'
import test from 'node:test'

import { cacheBytes, parseLimit, planEvictions } from '../web/build/core/files/url-cache.js'

/** 造一个缓存条目：url 固定为 blob:<id>，方便 pinned 用 url 或 id 两种写法。 */
const entry = (id, usedAt, size = 0) => ({ id, url: `blob:${id}`, size, usedAt })

/** 默认参数：两个上限都关闭、无 pinned、无空闲窗口；单个用例按需覆盖。 */
const opts = (overrides = {}) => ({ maxCount: 0, maxBytes: 0, pinned: [], idleMs: 0, now: 10_000, ...overrides })

/** 只取 id 列表，断言顺序时更直观。 */
const idList = (list) => list.map((item) => item.id)

test('未超过上限：不淘汰，kept 保持输入顺序与原对象引用', () => {
  const list = [entry('a', 1, 100), entry('b', 2, 100), entry('c', 3, 100)]
  const plan = planEvictions(list, opts({ maxCount: 5, maxBytes: 1000 }))
  assert.deepEqual(plan.evicted, [])
  assert.deepEqual(idList(plan.kept), ['a', 'b', 'c'])
  assert.equal(plan.bytes, 300)
  // kept 是原对象引用（调用方按 id 删 Map 需要它）
  assert.equal(plan.kept[1], list[1])
})

test('超过数量上限：按 usedAt 从旧到新淘汰，直到 maxCount', () => {
  const list = [entry('a', 10, 10), entry('b', 20, 10), entry('c', 30, 10), entry('d', 40, 10), entry('e', 50, 10)]
  const plan = planEvictions(list, opts({ maxCount: 3 }))
  assert.deepEqual(idList(plan.evicted), ['a', 'b'])
  assert.deepEqual(idList(plan.kept), ['c', 'd', 'e'])
  assert.equal(plan.bytes, 30)
})

test('超过字节上限：按 usedAt 从旧到新淘汰，直到字节达标', () => {
  const list = [
    entry('a', 10, 300),
    entry('b', 20, 300),
    entry('c', 30, 300),
    entry('d', 40, 300),
    entry('e', 50, 300),
  ]
  const plan = planEvictions(list, opts({ maxBytes: 700 }))
  assert.deepEqual(idList(plan.evicted), ['a', 'b', 'c'])
  assert.deepEqual(idList(plan.kept), ['d', 'e'])
  assert.equal(plan.bytes, 600)
})

test('pinned 保护：最旧的被钉住时跳过它，淘汰次旧的', () => {
  const list = [entry('a', 10, 100), entry('b', 20, 100), entry('c', 30, 100)]
  const plan = planEvictions(list, opts({ maxCount: 2, pinned: ['blob:a'] }))
  assert.deepEqual(idList(plan.evicted), ['b'])
  assert.deepEqual(idList(plan.kept), ['a', 'c'])
  assert.equal(plan.bytes, 200)
  // 兼容按 id 钉住：调用方传 id 也不会把正在显示的条目淘汰掉
  const byId = planEvictions(list, opts({ maxCount: 2, pinned: ['a'] }))
  assert.deepEqual(idList(byId.evicted), ['b'])
  assert.deepEqual(idList(byId.kept), ['a', 'c'])
})

test('空闲保护：idleMs 内刚用过的条目不淘汰，边界值恰好 = idleMs 可淘汰', () => {
  const now = 10_000
  const list = [entry('just-used', 9_901, 100), entry('cold', 8_000, 100), entry('mid', 9_000, 100)]
  const plan = planEvictions(list, opts({ now, maxCount: 2, idleMs: 500 }))
  assert.deepEqual(idList(plan.evicted), ['cold'])
  assert.deepEqual(idList(plan.kept), ['just-used', 'mid'])
  // 整批都刚用过时，连 usedAt 最旧的那个也受保护：数量超限也一个都不淘汰
  const burst = [entry('oldest-just-used', 9_800, 10), entry('newer-just-used', 9_990, 10)]
  const burstPlan = planEvictions(burst, opts({ now, maxCount: 1, idleMs: 500 }))
  assert.deepEqual(burstPlan.evicted, [])
  assert.deepEqual(idList(burstPlan.kept), ['oldest-just-used', 'newer-just-used'])
  // now - usedAt 正好等于 idleMs：已经不算「刚用过」，可以被淘汰
  const boundary = [entry('exact', 9_000, 10), entry('fresh', 9_500, 10)]
  const exactPlan = planEvictions(boundary, opts({ now, maxCount: 1, idleMs: 1_000 }))
  assert.deepEqual(idList(exactPlan.evicted), ['exact'])
  assert.deepEqual(idList(exactPlan.kept), ['fresh'])
})

test('数量与字节同时超限：两个上限都满足才停手', () => {
  const list = [entry('a', 10, 100), entry('b', 20, 200), entry('c', 30, 300), entry('d', 40, 400)]
  const plan = planEvictions(list, opts({ maxCount: 2, maxBytes: 500 }))
  // 淘汰 a 后数量还超；淘汰 b 后数量达标但字节仍超；再淘汰 c 才两个都满足
  assert.deepEqual(idList(plan.evicted), ['a', 'b', 'c'])
  assert.deepEqual(idList(plan.kept), ['d'])
  assert.equal(plan.bytes, 400)
})

test('上限为 0 表示不限制：数量/字节两个开关互相独立', () => {
  const list = [entry('a', 10, 300), entry('b', 20, 200), entry('c', 30, 100)]
  // maxCount=0（不限数量），只按字节淘汰
  const byBytes = planEvictions(list, opts({ maxCount: 0, maxBytes: 250 }))
  assert.deepEqual(idList(byBytes.evicted), ['a', 'b'])
  assert.deepEqual(idList(byBytes.kept), ['c'])
  assert.equal(byBytes.bytes, 100)
  // maxBytes=0（不限字节），只按数量淘汰
  const byCount = planEvictions(list, opts({ maxCount: 2, maxBytes: 0 }))
  assert.deepEqual(idList(byCount.evicted), ['a'])
  assert.deepEqual(idList(byCount.kept), ['b', 'c'])
  // 两个都是 0：完全不淘汰，kept 原样（新数组、同引用）
  const none = planEvictions(list, opts())
  assert.deepEqual(none.evicted, [])
  assert.deepEqual(none.kept, list)
  assert.notEqual(none.kept, list)
  assert.equal(none.bytes, 600)
})

test('全部被 pinned 保护：即使远超上限也不淘汰', () => {
  const list = [entry('a', 10, 10), entry('b', 20, 20), entry('c', 30, 30)]
  const plan = planEvictions(list, opts({ maxCount: 1, maxBytes: 15, pinned: ['blob:a', 'blob:b', 'blob:c'] }))
  assert.deepEqual(plan.evicted, [])
  assert.deepEqual(idList(plan.kept), ['a', 'b', 'c'])
  assert.equal(plan.bytes, 60)
  // 只保护一部分、上限怎么都够不到时：淘汰能淘汰的，受保护的一个不动（不强求达标）
  const partial = [entry('pinned-a', 10, 100), entry('pinned-b', 20, 100), entry('free', 30, 100)]
  const partialPlan = planEvictions(partial, opts({ maxCount: 1, pinned: ['blob:pinned-a', 'blob:pinned-b'] }))
  assert.deepEqual(idList(partialPlan.evicted), ['free'])
  assert.deepEqual(idList(partialPlan.kept), ['pinned-a', 'pinned-b'])
  assert.equal(partialPlan.bytes, 200)
})

test('空数组与非法字段：空计划 / 非法 size、usedAt 按 0 处理且不抛错', () => {
  assert.deepEqual(planEvictions([], opts({ maxCount: 1, maxBytes: 1 })), { evicted: [], kept: [], bytes: 0 })
  const list = [
    { id: 'nan', url: 'blob:nan', usedAt: Number.NaN, size: Number.NaN },
    { id: 'negative', url: 'blob:negative', usedAt: -5, size: -100 },
    { id: 'infinity', url: 'blob:infinity', usedAt: Number.POSITIVE_INFINITY, size: Number.POSITIVE_INFINITY },
    { id: 'ok', url: 'blob:ok', usedAt: 10, size: 400 },
  ]
  const plan = planEvictions(list, opts({ maxCount: 1 }))
  // usedAt 非法一律归 0（并列时按 id 字典序：infinity < nan < negative）
  assert.deepEqual(idList(plan.evicted), ['infinity', 'nan', 'negative'])
  assert.deepEqual(idList(plan.kept), ['ok'])
  assert.equal(plan.bytes, 400)
})

test('cacheBytes：合计非负有限字节，空列表与坏字段按 0', () => {
  assert.equal(cacheBytes([]), 0)
  assert.equal(cacheBytes([entry('a', 1, 100), entry('b', 2, 50)]), 150)
  assert.equal(
    cacheBytes([
      entry('a', 1, Number.NaN),
      entry('b', 2, -1),
      entry('c', 3, Number.POSITIVE_INFINITY),
    ]),
    0,
  )
  // plan.bytes 与 kept 的 cacheBytes 同口径
  const list = [entry('a', 10, 100), entry('b', 20, 200), entry('c', 30, 300)]
  const plan = planEvictions(list, opts({ maxBytes: 500 }))
  assert.equal(plan.bytes, cacheBytes(plan.kept))
})

test('parseLimit：合法非负数字取整，缺失/非法回退，0 是合法值', () => {
  assert.equal(parseLimit('24', 10), 24)
  assert.equal(parseLimit('0', 10), 0)
  assert.equal(parseLimit(' 12 ', 10), 12)
  assert.equal(parseLimit('12.9', 10), 12)
  assert.equal(parseLimit('0.9', 10), 0)
  assert.equal(parseLimit('-1', 10), 10)
  assert.equal(parseLimit('abc', 10), 10)
  assert.equal(parseLimit('', 10), 10)
  assert.equal(parseLimit(undefined, 10), 10)
  assert.equal(parseLimit(null, 10), 10)
  assert.equal(parseLimit(Number.NaN, 10), 10)
  assert.equal(parseLimit(Number.POSITIVE_INFINITY, 10), 10)
  // 数字类型也接受；fallback 本身不参与校验
  assert.equal(parseLimit(8, 10), 8)
  assert.equal(parseLimit('24', 0), 24)
})

/** 造一个带引用计数的条目（B3）：url 仍是 blob:<id>，refs 显式给。 */
const refEntry = (id, usedAt, size, refs) => ({ ...entry(id, usedAt, size), refs })

test('B3 有引用不淘汰：refs > 0 的条目即使最旧、远超数量/字节上限也保留', () => {
  const list = [
    refEntry('busy-old', 10, 500, 2),
    entry('idle-mid', 30, 100),
    entry('idle-new', 40, 100),
  ]
  const plan = planEvictions(list, opts({ maxCount: 1, maxBytes: 50 }))
  // busy-old 有行引用：优先于 LRU，也优先于上限；其余两点按 usedAt 从旧到新淘汰
  assert.deepEqual(idList(plan.evicted), ['idle-mid', 'idle-new'])
  assert.deepEqual(idList(plan.kept), ['busy-old'])
  // 受保护条目太多导致够不到上限时也不强求：引用中的那个绝不能被淘汰
  assert.equal(plan.bytes, 500)
})

test('B3 引用归零可淘汰：refs: 0 与缺省同义，按普通 LRU 候选处理', () => {
  const list = [refEntry('a', 10, 50, 0), refEntry('b', 20, 50, 0), entry('c', 30, 50)]
  const plan = planEvictions(list, opts({ maxCount: 2 }))
  assert.deepEqual(idList(plan.evicted), ['a'])
  assert.deepEqual(idList(plan.kept), ['b', 'c'])
  // 引用刚归零（refs:0）但仍在 idle 保护期内的条目：依旧不淘汰（保护叠加，不互斥）
  const fresh = [refEntry('just-released', 9_900, 50, 0), entry('cold', 8_000, 50)]
  const freshPlan = planEvictions(fresh, opts({ maxCount: 1, idleMs: 500, now: 10_000 }))
  assert.deepEqual(idList(freshPlan.evicted), ['cold'])
  assert.deepEqual(idList(freshPlan.kept), ['just-released'])
})

test('B3 引用数按整数算：refs 小数向下取整，1 和 100 一样受保护', () => {
  const list = [refEntry('one', 10, 10, 1), refEntry('hundred', 20, 10, 100), entry('free', 30, 10)]
  const plan = planEvictions(list, opts({ maxCount: 1 }))
  assert.deepEqual(idList(plan.evicted), ['free'])
  assert.deepEqual(idList(plan.kept), ['one', 'hundred'])
  // 0.9 向下取整是 0：不算引用，可淘汰
  const rounded = [refEntry('fraction', 10, 10, 0.9), entry('free', 20, 10)]
  const roundedPlan = planEvictions(rounded, opts({ maxCount: 1 }))
  assert.deepEqual(idList(roundedPlan.evicted), ['fraction'])
  assert.deepEqual(idList(roundedPlan.kept), ['free'])
})

test('B3 pinned 优先于引用计数：两者都保护，只有完全没人引用的才淘汰', () => {
  const list = [
    refEntry('pinned-and-ref', 10, 100, 1),
    entry('pinned-only', 15, 100),
    refEntry('ref-only', 20, 100, 1),
    entry('free', 30, 100),
  ]
  const plan = planEvictions(list, opts({ maxCount: 1, pinned: ['blob:pinned-and-ref', 'pinned-only'] }))
  assert.deepEqual(idList(plan.evicted), ['free'])
  assert.deepEqual(idList(plan.kept), ['pinned-and-ref', 'pinned-only', 'ref-only'])
})

test('B3 refs 非法按 0：NaN/负数/Infinity 一律当无引用，可正常淘汰', () => {
  const list = [
    refEntry('nan', 5, 10, Number.NaN),
    refEntry('negative', 10, 10, -3),
    refEntry('infinity', 15, 10, Number.POSITIVE_INFINITY),
    refEntry('zero', 20, 10, 0),
    entry('plain', 25, 10),
  ]
  const plan = planEvictions(list, opts({ maxCount: 1 }))
  // usedAt 正常的按从旧到新淘汰；四个「非法 refs」都当 0，不被保护
  assert.deepEqual(idList(plan.evicted), ['nan', 'negative', 'infinity', 'zero'])
  assert.deepEqual(idList(plan.kept), ['plain'])
  assert.equal(plan.bytes, 10)
  // 反过来说：非数字的坏 refs 也不会把 protected 判定搞崩——按 0 处理
  const stringRefs = [refEntry('string-refs', 5, 10, 'abc'), entry('plain', 25, 10)]
  const stringPlan = planEvictions(stringRefs, opts({ maxCount: 1 }))
  assert.deepEqual(idList(stringPlan.evicted), ['string-refs'])
  assert.deepEqual(idList(stringPlan.kept), ['plain'])
})

test('B3 引用中的条目不会出现在淘汰计划里，也不影响 kept 原对象引用', () => {
  const list = [refEntry('busy', 10, 100, 3), entry('a', 20, 100), entry('b', 30, 100)]
  const plan = planEvictions(list, opts({ maxCount: 1 }))
  assert.equal(plan.kept[0], list[0])
  assert.deepEqual(idList(plan.evicted), ['a', 'b'])
})

test('纯函数：不修改入参数组/对象/选项，kept/evicted 保持原对象引用', () => {
  const list = [entry('a', 1, 100), entry('b', 20, 100), entry('c', 30, 100)]
  const snapshot = structuredClone(list)
  const pinned = ['blob:a']
  const options = opts({ maxCount: 2, pinned })
  const optionsSnapshot = structuredClone(options)
  // 冻住入参：模块一旦尝试写入就会在 ESM 严格模式下直接抛错
  list.forEach(Object.freeze)
  Object.freeze(list)
  Object.freeze(pinned)
  Object.freeze(options)
  const plan = planEvictions(list, options)
  assert.deepEqual(list, snapshot)
  assert.deepEqual(options, optionsSnapshot)
  assert.deepEqual(pinned, ['blob:a'])
  // 被淘汰/保留的元素就是原对象（调用方可按 id 从 Map 删除、按 url revoke）
  assert.equal(plan.evicted[0], list[1])
  assert.equal(plan.kept[0], list[0])
  assert.equal(plan.kept[1], list[2])
})

