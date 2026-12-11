// DOM 行裁剪 / 调试上限 / 尾部补齐的单测：node --test test/chat-window-trim.test.mjs
//
// 这些函数是 B1「行数超上限时从哪一端卸载」的判定核心：真机上要滑几百屏才能撞全的
// 触发 × 视口位置组合，在这里逐一钉成用例。从构建产物导入，跑之前先 node scripts/build.mjs。
import assert from 'node:assert/strict'
import test from 'node:test'

import { nodeKey } from '../web/build/core/messages/messages.js'
import { missingTail, planDomTrim, resolveMaxRows } from '../web/build/core/messages/chat-window.js'

/** 造 n 条升序消息（chatId=c1，seq 从 1 开始，at 随 seq 递增）。 */
const makeMessages = (count, chatId = 'c1') =>
  Array.from({ length: count }, (_, index) => ({
    chatId,
    seq: index + 1,
    role: index % 2 === 0 ? 'agent' : 'user',
    text: `m${index + 1}`,
    at: (index + 1) * 1000,
  }))

/** planDomTrim 的便捷调用：默认「中段 + scroll 触发」，只覆盖本用例关心的字段。 */
const plan = (mounted, maxRows, extra = {}) =>
  planDomTrim({ mounted, maxRows, atTop: false, atBottom: false, intent: 'scroll', ...extra })

test('planDomTrim：没超上限 / 正好等于上限 → 不裁', () => {
  assert.deepEqual(plan(100, 200), { side: 'none', remove: 0 })
  assert.deepEqual(plan(200, 200), { side: 'none', remove: 0 })
  assert.deepEqual(plan(1, 1, { atTop: true }), { side: 'none', remove: 0 })
})

test('planDomTrim：maxRows=0（调试关）/ 负数 / NaN → 不裁', () => {
  assert.deepEqual(plan(500, 0), { side: 'none', remove: 0 })
  assert.deepEqual(plan(500, -5), { side: 'none', remove: 0 })
  assert.deepEqual(plan(500, Number.NaN), { side: 'none', remove: 0 })
})

test('planDomTrim：mounted 为 0 / 负数 / 非数字 → 不裁', () => {
  assert.deepEqual(plan(0, 200), { side: 'none', remove: 0 })
  assert.deepEqual(plan(-3, 200), { side: 'none', remove: 0 })
  assert.deepEqual(plan(Number.NaN, 200), { side: 'none', remove: 0 })
})

test('planDomTrim：prepend 超限从底部卸（视口在顶/中/底都一样）', () => {
  assert.deepEqual(plan(260, 200, { intent: 'prepend' }), { side: 'bottom', remove: 60 })
  assert.deepEqual(plan(260, 200, { intent: 'prepend', atTop: true }), { side: 'bottom', remove: 60 })
  assert.deepEqual(plan(260, 200, { intent: 'prepend', atBottom: true }), { side: 'bottom', remove: 60 })
})

test('planDomTrim：prepend 正好超 1 条也只从底部卸 1 条', () => {
  assert.deepEqual(plan(201, 200, { intent: 'prepend', atBottom: true }), { side: 'bottom', remove: 1 })
})

test('planDomTrim：append 停在顶部 → 从底部卸（别动视口上方）', () => {
  assert.deepEqual(plan(240, 200, { intent: 'append', atTop: true }), { side: 'bottom', remove: 40 })
})

test('planDomTrim：append 不在顶部 → 从顶部卸', () => {
  assert.deepEqual(plan(240, 200, { intent: 'append' }), { side: 'top', remove: 40 })
})

test('planDomTrim：append 贴底 → 从顶部卸', () => {
  assert.deepEqual(plan(240, 200, { intent: 'append', atBottom: true }), { side: 'top', remove: 40 })
})

test('planDomTrim：scroll 贴底 → 从顶部卸', () => {
  assert.deepEqual(plan(240, 200, { atBottom: true }), { side: 'top', remove: 40 })
})

test('planDomTrim：scroll 停顶 → 从底部卸（保护用户正在看的历史）', () => {
  assert.deepEqual(plan(240, 200, { atTop: true }), { side: 'bottom', remove: 40 })
})

test('planDomTrim：scroll 中段 → 从顶部卸（调用方补偿 scrollTop）', () => {
  assert.deepEqual(plan(240, 200), { side: 'top', remove: 40 })
})

test('planDomTrim：sync 停顶 → 底部；中段 → 顶部', () => {
  assert.deepEqual(plan(240, 200, { intent: 'sync', atTop: true }), { side: 'bottom', remove: 40 })
  assert.deepEqual(plan(240, 200, { intent: 'sync' }), { side: 'top', remove: 40 })
})

test('planDomTrim：remove = min(超出量, mounted)，小数入参向下取整', () => {
  assert.deepEqual(plan(5000, 1), { side: 'top', remove: 4999 })
  assert.deepEqual(plan(205.9, 200.5), { side: 'top', remove: 5 })
  assert.deepEqual(plan(201, 200), { side: 'top', remove: 1 })
})

test('resolveMaxRows：undefined/null/空串/非法/负数 → fallback 200', () => {
  const dirty = [undefined, null, '', '   ', 'abc', '-5', [], {}, Number.NaN, Number.POSITIVE_INFINITY]
  for (const raw of dirty) assert.equal(resolveMaxRows(raw, 200), 200)
})

test('resolveMaxRows：0 / 字符串数字 / 空白 / 小数 / 数字 → parseInt 结果', () => {
  assert.equal(resolveMaxRows('0', 200), 0)
  assert.equal(resolveMaxRows('120', 200), 120)
  assert.equal(resolveMaxRows(' 120 ', 200), 120)
  assert.equal(resolveMaxRows('12.9', 200), 12)
  assert.equal(resolveMaxRows(120, 200), 120)
  assert.equal(resolveMaxRows(12.9, 200), 12)
  assert.equal(resolveMaxRows('200', 200), 200)
})

test('missingTail：中间 key → 其后 limit 条（升序、不含自身）', () => {
  const messages = makeMessages(10)
  const page = missingTail(messages, nodeKey(messages[4]), 3)
  assert.deepEqual(page.map((item) => item.seq), [6, 7, 8])
  assert.ok(!page.some((item) => nodeKey(item) === nodeKey(messages[4])))
})

test('missingTail：key 在尾部 / 找不到 / 空 key → 空数组', () => {
  const messages = makeMessages(10)
  assert.deepEqual(missingTail(messages, nodeKey(messages[9]), 5), [])
  assert.deepEqual(missingTail(messages, 's:c1|999', 5), [])
  assert.deepEqual(missingTail(messages, null, 5), [])
  assert.deepEqual(missingTail(messages, '', 5), [])
})

test('missingTail：limit 0 / 负数 / 非有限 / 非数组 → 空数组', () => {
  const messages = makeMessages(10)
  const key = nodeKey(messages[0])
  assert.deepEqual(missingTail(messages, key, 0), [])
  assert.deepEqual(missingTail(messages, key, -1), [])
  assert.deepEqual(missingTail(messages, key, Number.NaN), [])
  assert.deepEqual(missingTail(messages, key, Number.POSITIVE_INFINITY), [])
  assert.deepEqual(missingTail(null, key, 5), [])
  assert.deepEqual(missingTail(undefined, key, 5), [])
  assert.deepEqual(missingTail([], key, 5), [])
  assert.deepEqual(missingTail('not-an-array', key, 5), [])
})

test('missingTail：limit 大于剩余 → 返回剩余全部', () => {
  const messages = makeMessages(10)
  const page = missingTail(messages, nodeKey(messages[5]), 100)
  assert.deepEqual(page.map((item) => item.seq), [7, 8, 9, 10])
})

test('missingTail：可传自定义 keyOf', () => {
  const messages = makeMessages(6)
  const keyOf = (message) => `k${message.seq}`
  assert.deepEqual(missingTail(messages, 'k2', 2, keyOf).map((item) => item.seq), [3, 4])
  assert.deepEqual(missingTail(messages, 'k6', 2, keyOf), [])
})

test('纯函数：不改入参数组 / 入参对象，返回新数组', () => {
  const messages = makeMessages(10)
  const snapshot = JSON.parse(JSON.stringify(messages))
  const page = missingTail(messages, nodeKey(messages[2]), 3)
  assert.deepEqual(messages, snapshot)
  assert.notEqual(page, messages)
  assert.deepEqual(page.map((item) => item.seq), [4, 5, 6])

  // 冻结入参：planDomTrim 只读，不会因为忘了拷贝而在真机上抛 TypeError
  const input = Object.freeze({ mounted: 260, maxRows: 200, atTop: true, atBottom: false, intent: 'sync' })
  assert.deepEqual(planDomTrim(input), { side: 'bottom', remove: 60 })
  assert.deepEqual(input, { mounted: 260, maxRows: 200, atTop: true, atBottom: false, intent: 'sync' })
})
