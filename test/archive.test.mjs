// 归档纯逻辑的单元测试：node --test test/archive.test.mjs
import assert from 'node:assert/strict'
import test from 'node:test'

import { archiveKey, pickOlder, splitOverflow } from '../web/build/core/store/archive.js'

/** 造一条归档用的消息：at 默认随 seq 递增，便于验证 (seq, at) 排序。 */
const msg = (seq, at = seq * 1000) => ({ seq, chatId: 'c1', role: 'agent', text: `m${seq}`, at })

test('归档：未超过上限时全保留', () => {
  const list = Array.from({ length: 30 }, (_, i) => msg(i + 1))
  const { keep, overflow } = splitOverflow(list, 500)
  assert.equal(keep.length, 30)
  assert.equal(overflow.length, 0)
  assert.deepEqual(keep, list)
})

test('归档：正好等于上限不裁', () => {
  const list = Array.from({ length: 500 }, (_, i) => msg(i + 1))
  const { keep, overflow } = splitOverflow(list, 500)
  assert.equal(keep.length, 500)
  assert.equal(overflow.length, 0)
})

test('归档：超出 1 条时只切最旧的 1 条', () => {
  const list = Array.from({ length: 501 }, (_, i) => msg(i + 1))
  const { keep, overflow } = splitOverflow(list, 500)
  assert.equal(keep.length, 500)
  assert.deepEqual(overflow.map((m) => m.seq), [1])
  assert.deepEqual(keep.map((m) => m.seq).slice(0, 2), [2, 3])
  assert.equal(keep[keep.length - 1].seq, 501)
})

test('归档：超出很多时保留最新的 limit 条', () => {
  const list = Array.from({ length: 620 }, (_, i) => msg(i + 1))
  const { keep, overflow } = splitOverflow(list, 500)
  assert.equal(overflow.length, 120)
  assert.equal(overflow[0].seq, 1)
  assert.equal(overflow[overflow.length - 1].seq, 120)
  assert.equal(keep[0].seq, 121)
})

test('归档：空列表 / 非法输入不炸', () => {
  assert.deepEqual(splitOverflow([], 500), { keep: [], overflow: [] })
  assert.deepEqual(splitOverflow(null, 500), { keep: [], overflow: [] })
  assert.deepEqual(splitOverflow(undefined, 500).overflow, [])
  // 上限为 0 → 全部归档
  const list = [msg(1), msg(2)]
  const { keep, overflow } = splitOverflow(list, 0)
  assert.equal(keep.length, 0)
  assert.equal(overflow.length, 2)
})

test('归档键：字典序 = 按 seq 序，同 seq 再按 at', () => {
  const keys = [9, 10, 100].map((seq) => archiveKey('c1', seq, seq * 1000))
  assert.deepEqual([...keys].sort(), keys)
  // 毫秒时间戳本身就是 13 位，补零到 13 位后不变
  assert.equal(archiveKey('c1', 10, 1700000000000), 'c1|000000000010|1700000000000')
  // 小 at 补零，保证和 13 位 at 的字典序仍是数值序
  assert.equal(archiveKey('c1', 10, 999), 'c1|000000000010|0000000000999')
  // 同 seq、不同 at：新键不会互相覆盖，字典序以 at 为第二关键字
  const sameSeq = [archiveKey('c1', 10, 9000), archiveKey('c1', 10, 1000)]
  assert.deepEqual([...sameSeq].sort(), [archiveKey('c1', 10, 1000), archiveKey('c1', 10, 9000)])
})

test('归档键：旧调用方不传 at 时按 0 补位（仍是三段键、同前缀）', () => {
  assert.equal(archiveKey('c1', 10), 'c1|000000000010|0000000000000')
  assert.equal(archiveKey('c1', 0), 'c1|000000000000|0000000000000')
  // 负数/非法值一律归 0，不会出现 '-' 破坏字典序
  assert.equal(archiveKey('c1', -3, -1), 'c1|000000000000|0000000000000')
})

test('取更早的一页：按 seq 过滤、升序返回、只取最后 pageSize 条', () => {
  const records = Array.from({ length: 30 }, (_, i) => msg(i + 1))
  const page = pickOlder(records, 20, 5)
  assert.deepEqual(page.map((m) => m.seq), [15, 16, 17, 18, 19])

  const all = pickOlder(records, 100, 50)
  assert.equal(all.length, 30)
  assert.equal(all[0].seq, 1)

  assert.deepEqual(pickOlder(records, 1, 5), [])
})

test('取更早的一页：乱序记录也能按 seq 排好', () => {
  const records = [msg(5), msg(3), msg(9), msg(1)]
  const page = pickOlder(records, 6, 10)
  assert.deepEqual(page.map((m) => m.seq), [1, 3, 5])
})

test('取更早的一页：新旧两段/三段键混排，都能取到', () => {
  // 旧版本只按 seq 打键（两段），新版本带 at（三段）
  const legacy = { ...msg(5), key: 'c1|000000000005' }
  const fresh = { ...msg(6, 6000), key: archiveKey('c1', 6, 6000) }
  const page = pickOlder([legacy, fresh], 10, 50)
  assert.deepEqual(page.map((item) => item.seq), [5, 6])
  assert.equal(page[0].key, 'c1|000000000005')
})

test('取更早的一页：同一条消息的新旧键只返回一次（按值去重）', () => {
  const legacy = { ...msg(7, 7000), key: 'c1|000000000007' }
  const fresh = { ...msg(7, 7000), key: archiveKey('c1', 7, 7000) }
  const page = pickOlder([legacy, fresh], 10, 50)
  assert.equal(page.length, 1)
  assert.equal(page[0].seq, 7)
})

test('取更早的一页：seq 回绕后同 seq 不同 at 的两条都能取到', () => {
  const oldOne = { ...msg(7, 7000), key: archiveKey('c1', 7, 7000) }
  const newOne = { ...msg(7, 1700000000000), text: 'reset', key: archiveKey('c1', 7, 1700000000000) }
  const page = pickOlder([oldOne, newOne], 10, 50)
  assert.deepEqual(page.map((item) => item.at), [7000, 1700000000000])
})

test('取更早的一页：不同会话同 seq 不互相干扰', () => {
  const a = { ...msg(3), chatId: 'c1', key: archiveKey('c1', 3, 3000) }
  const b = { ...msg(3), chatId: 'c2', key: archiveKey('c2', 3, 3000) }
  const page = pickOlder([a, b], 10, 50)
  assert.deepEqual(page.map((item) => item.chatId), ['c1', 'c2'])
})

test('取更早的一页：游标非法（undefined/NaN）返回空页', () => {
  assert.deepEqual(pickOlder([msg(1)], undefined, 5), [])
  assert.deepEqual(pickOlder([msg(1)], Number.NaN, 5), [])
})

test('取更早的一页：Map 形态的记录也能读', () => {
  const map = new Map()
  map.set(archiveKey('c1', 1, 1000), { ...msg(1, 1000), key: archiveKey('c1', 1, 1000) })
  const page = pickOlder(map, 10, 50)
  assert.deepEqual(page.map((item) => item.seq), [1])
})
