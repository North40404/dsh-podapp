// B3（引用计数 LRU）纯逻辑单测：node test/url-cache-refs.test.mjs
//
// 这里只测 src/core/files/url-cache.ts 里与引用计数相关的纯函数：
//   refsOf / totalRefs      —— main.ts retain/release 记账用
//   uniqueBlobUrls          —— 行节点扫描结果去重（同一 URL 一行只算一次）
//   planIdleRelease         —— 引用归零后的「及时释放」（空闲条目降到低水位）
// planEvictions 的 refs 保护见 url-cache.test.mjs；main.ts 的 DOM 侧接线由真机验证。
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  planIdleRelease,
  refsOf,
  totalRefs,
  uniqueBlobUrls,
} from '../web/build/core/files/url-cache.js'

/** 造一个缓存条目：url 固定为 blob:<id>，方便 pinned 用 url 或 id 两种写法。 */
const entry = (id, usedAt, size = 0, refs) => ({ id, url: `blob:${id}`, size, usedAt, refs })

/** 空闲清扫默认参数：无 pinned、无空闲保护、低水位 8、now=10000；用例按需覆盖。 */
const idleOpts = (overrides = {}) => ({ pinned: [], idleMs: 0, now: 10_000, lowWater: 8, ...overrides })

/** 只取 id 列表，断言顺序时更直观。 */
const idList = (list) => list.map((item) => item.id)

// ── refsOf / totalRefs ─────────────────────────────────────

test('refsOf：缺省/非法引用数按 0，正常值原样，小数向下取整', () => {
  assert.equal(refsOf(entry('a', 1)), 0) // 缺省 refs
  assert.equal(refsOf(entry('a', 1, 0, 0)), 0)
  assert.equal(refsOf(entry('a', 1, 0, 3)), 3)
  assert.equal(refsOf(entry('a', 1, 0, 2.9)), 2) // 引用数只能是整数
  assert.equal(refsOf(entry('a', 1, 0, Number.NaN)), 0)
  assert.equal(refsOf(entry('a', 1, 0, -4)), 0)
  assert.equal(refsOf(entry('a', 1, 0, Number.POSITIVE_INFINITY)), 0)
  assert.equal(refsOf(entry('a', 1, 0, 0.9)), 0)
  // 运行期坏数据（数字字符串）按 Number 口径：'3' 认成 3，非数字按 0
  assert.equal(refsOf(entry('a', 1, 0, '3')), 3)
  assert.equal(refsOf(entry('a', 1, 0, 'abc')), 0)
})

test('totalRefs：合计当前引用数，空列表与坏字段按 0', () => {
  assert.equal(totalRefs([]), 0)
  assert.equal(totalRefs([entry('a', 1, 0, 1), entry('b', 2, 0, 2)]), 3)
  assert.equal(
    totalRefs([
      entry('a', 1, 0, Number.NaN),
      entry('b', 2, 0, -1),
      entry('c', 3, 0, Number.POSITIVE_INFINITY),
      entry('d', 4, 0, 4.7), // 向下取整 4
    ]),
    4,
  )
})

// ── uniqueBlobUrls ─────────────────────────────────────────

test('uniqueBlobUrls：只留 blob: URL，去重并保持首次出现顺序', () => {
  const sources = [
    'blob:http://host/aaa',
    'https://server/files/1',
    'blob:http://host/bbb',
    'blob:http://host/aaa', // 同一行两张图引用同一文件：只算一次
    '',
    null,
    undefined,
    42,
    'Blob:http://host/case-sensitive', // 大小写不同不算 blob:（与 element.src 实际取值一致）
  ]
  assert.deepEqual(uniqueBlobUrls(sources), ['blob:http://host/aaa', 'blob:http://host/bbb'])
  assert.deepEqual(uniqueBlobUrls([]), [])
  assert.deepEqual(uniqueBlobUrls(['data:image/png;base64,xx']), [])
})

// ── planIdleRelease ────────────────────────────────────────

test('planIdleRelease：空列表返回空计划；空闲数未超低水位时一个都不释放', () => {
  assert.deepEqual(planIdleRelease([], idleOpts()), { released: [], kept: [] })
  const list = [entry('a', 10), entry('b', 20), entry('c', 30)]
  const plan = planIdleRelease(list, idleOpts({ lowWater: 3 }))
  assert.deepEqual(plan.released, [])
  assert.deepEqual(idList(plan.kept), ['a', 'b', 'c'])
  // 空闲数正好等于低水位：不释放（只有在“超过”低水位时才清）
  assert.deepEqual(planIdleRelease(list, idleOpts({ lowWater: 9 })).released, [])
})

test('planIdleRelease：空闲数超过低水位时释放最旧的，只保留最新 lowWater 个', () => {
  const list = []
  for (let index = 0; index < 10; index += 1) list.push(entry(`e${index}`, 100 + index))
  const plan = planIdleRelease(list, idleOpts({ lowWater: 8 }))
  assert.deepEqual(idList(plan.released), ['e0', 'e1']) // 旧 -> 新
  assert.deepEqual(idList(plan.kept), ['e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8', 'e9'])
  // 分区不重不漏：released + kept 正好是输入集合
  assert.equal(plan.released.length + plan.kept.length, list.length)
  assert.deepEqual(new Set([...plan.released, ...plan.kept]), new Set(list))
  // 原对象引用，调用方按 id 删 Map / 按 url revoke 直接用
  assert.equal(plan.released[0], list[0])
  assert.equal(plan.kept[0], list[2])
})

test('planIdleRelease：refs > 0 的条目永不释放，也不占低水位名额', () => {
  const list = [
    entry('busy-oldest', 10, 0, 2),
    entry('idle-a', 20),
    entry('idle-b', 30),
    entry('idle-c', 40),
  ]
  const plan = planIdleRelease(list, idleOpts({ lowWater: 2 }))
  // 空闲 3 个 > 低水位 2：释放最旧的 idle-a，busy 永远不动
  assert.deepEqual(idList(plan.released), ['idle-a'])
  assert.deepEqual(idList(plan.kept), ['busy-oldest', 'idle-b', 'idle-c'])
  // 全部都被引用（或部分被引用但空闲数没超低水位）：不释放
  const allBusy = [entry('a', 10, 0, 1), entry('b', 20, 0, 1)]
  assert.deepEqual(planIdleRelease(allBusy, idleOpts({ lowWater: 0 })).released, [])
})

test('planIdleRelease：pinned 保护（url 与 id 两种写法），pinned 不占低水位名额', () => {
  const list = [entry('a', 10), entry('b', 20), entry('c', 30)]
  const byUrl = planIdleRelease(list, idleOpts({ lowWater: 1, pinned: ['blob:a'] }))
  assert.deepEqual(idList(byUrl.released), ['b'])
  assert.deepEqual(idList(byUrl.kept), ['a', 'c'])
  const byId = planIdleRelease(list, idleOpts({ lowWater: 1, pinned: ['a'] }))
  assert.deepEqual(idList(byId.released), ['b'])
  assert.deepEqual(idList(byId.kept), ['a', 'c'])
  // pinned 非法（不是数组）时按「没有 pinned」处理，不抛错
  const badPinned = planIdleRelease(list, idleOpts({ lowWater: 1, pinned: 'blob:a' }))
  assert.deepEqual(idList(badPinned.released), ['a', 'b'])
})

test('planIdleRelease：空闲保护期内不释放，now - usedAt 恰好 = idleMs 可释放', () => {
  const now = 10_000
  const list = [
    entry('fresh', 9_900), // 100ms 前用过 → 保护
    entry('edge', 9_000), // 正好 idleMs 前 → 可释放
    entry('cold', 8_000),
  ]
  const plan = planIdleRelease(list, idleOpts({ now, idleMs: 1_000, lowWater: 1 }))
  // 只有 fresh 受保护；其余两个空闲条目超过低水位 1 → 释放最旧的 cold，edge 保留
  assert.deepEqual(idList(plan.released), ['cold'])
  assert.deepEqual(idList(plan.kept), ['fresh', 'edge'])
})

test('planIdleRelease：低水位非法按 0（全部释放空闲），refs 非法按 0 参与释放', () => {
  const list = [
    entry('nan-refs', 10, 0, Number.NaN),
    entry('negative-refs', 20, 0, -2),
    entry('idle', 30),
  ]
  // lowWater 非法（NaN/负数/Infinity）→ 0：空闲条目全部释放
  const plan = planIdleRelease(list, idleOpts({ lowWater: Number.NaN }))
  assert.deepEqual(idList(plan.released), ['nan-refs', 'negative-refs', 'idle'])
  assert.deepEqual(plan.kept, [])
  assert.deepEqual(idList(planIdleRelease(list, idleOpts({ lowWater: -5 })).released), ['nan-refs', 'negative-refs', 'idle'])
  assert.deepEqual(idList(planIdleRelease(list, idleOpts({ lowWater: 0 })).released), ['nan-refs', 'negative-refs', 'idle'])
  // 低水位 Infinity 也按 0：全部释放（非法值宁少勿多占内存）
  assert.deepEqual(idList(planIdleRelease(list, idleOpts({ lowWater: Number.POSITIVE_INFINITY })).released), [
    'nan-refs',
    'negative-refs',
    'idle',
  ])
})

test('planIdleRelease：usedAt 相同按 id 字典序释放，坏 usedAt 按 0（最旧先释放）', () => {
  const list = [
    entry('b', 500),
    entry('a', 500), // 同 usedAt，字典序 a < b
    entry('nan', Number.NaN), // usedAt 坏数据归 0 = 最旧
  ]
  const plan = planIdleRelease(list, idleOpts({ lowWater: 1 }))
  assert.deepEqual(idList(plan.released), ['nan', 'a'])
  assert.deepEqual(idList(plan.kept), ['b'])
})

test('planIdleRelease：纯函数——不改入参，released/kept 保持原对象引用', () => {
  const list = [entry('a', 10), entry('b', 20), entry('c', 30)]
  const snapshot = structuredClone(list)
  const options = idleOpts({ lowWater: 1 })
  const optionsSnapshot = structuredClone(options)
  list.forEach(Object.freeze)
  Object.freeze(list)
  Object.freeze(options)
  const plan = planIdleRelease(list, options)
  assert.deepEqual(list, snapshot)
  assert.deepEqual(options, optionsSnapshot)
  assert.equal(plan.released[0], list[0])
  assert.equal(plan.released[1], list[1])
  assert.notEqual(plan.kept, list) // kept 是新数组，元素仍是原对象
  assert.equal(plan.kept[0], list[2])
})
