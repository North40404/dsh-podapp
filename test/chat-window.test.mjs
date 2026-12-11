// 消息窗口纯逻辑的单测：node --test test/chat-window.test.mjs
import assert from 'node:assert/strict'
import test from 'node:test'

import { nodeKey } from '../web/build/core/messages/messages.js'
import {
  isNearBottom,
  olderFromMemory,
  pageExhausted,
  trimProtected,
  windowStart,
} from '../web/build/core/messages/chat-window.js'

/** 造 n 条升序消息（chatId=c1，seq 从 1 开始，at 随 seq 递增）。 */
const makeMessages = (count, chatId = 'c1') =>
  Array.from({ length: count }, (_, index) => ({
    chatId,
    seq: index + 1,
    role: index % 2 === 0 ? 'agent' : 'user',
    text: `m${index + 1}`,
    at: (index + 1) * 1000,
  }))

test('windowStart：正常切片 / 不足一窗 / 正好一窗 / 多一条', () => {
  assert.equal(windowStart(280, 40), 240)
  assert.equal(windowStart(10, 40), 0)
  assert.equal(windowStart(40, 40), 0)
  assert.equal(windowStart(41, 40), 1)
})

test('windowStart：0/1 条、n=0（全量）、非法入参', () => {
  assert.equal(windowStart(0, 40), 0)
  assert.equal(windowStart(1, 40), 0)
  assert.equal(windowStart(280, 0), 0)
  assert.equal(windowStart(280, -5), 0)
  assert.equal(windowStart(-3, 40), 0)
  // 调试开关读出来是字符串
  assert.equal(windowStart('280', '40'), 240)
})

test('olderFromMemory：从窗口第一条往前取 count 条（升序、不含 before）', () => {
  const messages = makeMessages(200)
  const before = messages[100]
  const page = olderFromMemory(messages, nodeKey(before), 20)
  assert.equal(page.length, 20)
  assert.equal(page[0].seq, 81)
  assert.equal(page[page.length - 1].seq, 100)
})

test('olderFromMemory：不足 count 时取到头', () => {
  const messages = makeMessages(10)
  const page = olderFromMemory(messages, nodeKey(messages[3]), 20)
  assert.deepEqual(page.map((item) => item.seq), [1, 2, 3])
})

test('olderFromMemory：before 是第 0 条 / 找不到 key / count 为 0 → 空页', () => {
  const messages = makeMessages(10)
  assert.deepEqual(olderFromMemory(messages, nodeKey(messages[0]), 20), [])
  assert.deepEqual(olderFromMemory(messages, 's:c1|999', 20), [])
  assert.deepEqual(olderFromMemory(messages, nodeKey(messages[5]), 0), [])
  assert.deepEqual(olderFromMemory(messages, '', 20), [])
  assert.deepEqual(olderFromMemory([], 's:c1|1', 20), [])
})

test('olderFromMemory：seq 重复（回绕）的记录也能定位并成页', () => {
  // 两条同 seq 不同 at：nodeKey 都是 s:c1|5，按"第一条已挂载消息"取前面的
  const messages = [
    { chatId: 'c1', seq: 5, at: 1000, text: 'a' },
    { chatId: 'c1', seq: 5, at: 9000, text: 'b' },
    { chatId: 'c1', seq: 6, at: 10000, text: 'c' },
  ]
  assert.equal(nodeKey(messages[0]), nodeKey(messages[1]))
  const page = olderFromMemory(messages, nodeKey(messages[2]), 10)
  assert.deepEqual(page.map((item) => item.text), ['a', 'b'])
})

test('olderFromMemory：可以传自定义 keyOf', () => {
  const messages = makeMessages(5)
  const keyOf = (message) => `k${message.seq}`
  const page = olderFromMemory(messages, 'k4', 2, keyOf)
  assert.deepEqual(page.map((item) => item.seq), [2, 3])
})

test('isNearBottom：距底 60 以内算贴底，61 不算', () => {
  const box = (diff) => ({ scrollTop: 1000 - diff, scrollHeight: 2000, clientHeight: 1000 })
  assert.equal(isNearBottom(box(0)), true)
  assert.equal(isNearBottom(box(60)), true)
  assert.equal(isNearBottom(box(61)), false)
})

test('isNearBottom：可自定义阈值，布局未就绪视为贴底', () => {
  assert.equal(isNearBottom({ scrollTop: 985, scrollHeight: 2000, clientHeight: 1000 }, 10), false)
  assert.equal(isNearBottom({ scrollTop: 990, scrollHeight: 2000, clientHeight: 1000 }, 10), true)
  assert.equal(isNearBottom({}), true)
  assert.equal(isNearBottom(null), true)
  assert.equal(isNearBottom({ scrollTop: null, scrollHeight: null, clientHeight: null }), true)
})

test('trimProtected：没超上限不裁', () => {
  const messages = makeMessages(500)
  assert.deepEqual(trimProtected(messages, 500, nodeKey(messages[0])), { removable: 0, keepFrom: 0 })
})

test('trimProtected：窗口起点挡住裁剪', () => {
  const messages = makeMessages(520)
  // 要回到 500 得裁 20 条，但窗口起点在第 5 条（下标 5）→ 最多裁 5 条
  assert.deepEqual(trimProtected(messages, 500, nodeKey(messages[5])), { removable: 5, keepFrom: 5 })
  // 窗口起点足够靠后 → 正常裁 20 条
  assert.deepEqual(trimProtected(messages, 500, nodeKey(messages[100])), { removable: 20, keepFrom: 20 })
})

test('trimProtected：窗口起点就是第 0 条 → 一条都不能裁', () => {
  const messages = makeMessages(520)
  assert.deepEqual(trimProtected(messages, 500, nodeKey(messages[0])), { removable: 0, keepFrom: 0 })
})

test('trimProtected：找不到保护点 / 没给 → 按上限正常裁', () => {
  const messages = makeMessages(520)
  assert.equal(trimProtected(messages, 500, 's:c1|999').removable, 20)
  assert.equal(trimProtected(messages, 500, '').removable, 20)
})

test('trimProtected：正好等于上限、空数组、上限非法都不裁', () => {
  assert.equal(trimProtected(makeMessages(500), 500, 's:c1|1').removable, 0)
  assert.equal(trimProtected([], 500, 's:c1|1').removable, 0)
  assert.equal(trimProtected(makeMessages(520), 0, 's:c1|1').removable, 0)
  assert.equal(trimProtected(null, 500, 's:c1|1').removable, 0)
})

test('trimProtected：可传自定义 keyOf', () => {
  const messages = makeMessages(520)
  const keyOf = (message) => `k${message.seq}`
  // k3 对应下标 2（seq 从 1 开始），要裁 20 条但只能裁到下标 2 → 2 条
  assert.equal(trimProtected(messages, 500, 'k3', keyOf).removable, 2)
})

test('pageExhausted：空页 / 不足一页 = 到底，满页/超页 = 没到底', () => {
  assert.equal(pageExhausted([], 50), true)
  assert.equal(pageExhausted(makeMessages(49), 50), true)
  assert.equal(pageExhausted(makeMessages(50), 50), false)
  assert.equal(pageExhausted(makeMessages(60), 50), false)
  assert.equal(pageExhausted(null, 50), true)
})

test('pageExhausted：页大小非法时只有空页算到底', () => {
  assert.equal(pageExhausted(makeMessages(3), 0), false)
  assert.equal(pageExhausted([], 0), true)
})
