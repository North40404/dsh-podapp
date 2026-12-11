// B4「离开聊天页收缩保留区间」的单测：node --test test/chat-window-shrink.test.mjs
//
// planShrinkRange 决定收缩时保留哪一段：贴底保留尾部，看历史时以视口第一条可见行为锚点、
// 让锚点落在保留窗口约 1/3 处。真机上要同时撞到「锚点靠前/靠后 + keep 边界 + 非法入参」
// 才有问题，这里逐一钉成用例。从构建产物导入，跑之前先 node scripts/build.mjs。
import assert from 'node:assert/strict'
import test from 'node:test'

import { planShrinkRange } from '../web/build/core/messages/chat-window.js'

test('planShrinkRange：贴底 → 保留最后 keep 条', () => {
  assert.deepEqual(planShrinkRange(200, 40, 0, true), { start: 160, end: 200 })
  // 贴底优先于锚点：锚点给得再怪也按尾部裁
  assert.deepEqual(planShrinkRange(200, 40, 999, true), { start: 160, end: 200 })
  assert.deepEqual(planShrinkRange(200, 40, Number.NaN, true), { start: 160, end: 200 })
})

test('planShrinkRange：贴底但总数小于 keep → 全保留 {0,total}', () => {
  assert.deepEqual(planShrinkRange(30, 40, 0, true), { start: 0, end: 30 })
  assert.deepEqual(planShrinkRange(1, 40, 0, true), { start: 0, end: 1 })
})

test('planShrinkRange：非贴底、锚点在中间 → 锚点落在保留窗口约 1/3 处', () => {
  assert.deepEqual(planShrinkRange(200, 40, 100, false), { start: 87, end: 127 })
  // floor(40/3) = 13：锚点距窗口起点 13 条，约 1/3
  assert.equal(100 - 87, 13)
})

test('planShrinkRange：非贴底、锚点太靠前 → start 被 clamp 到 0', () => {
  assert.deepEqual(planShrinkRange(200, 40, 5, false), { start: 0, end: 40 })
  assert.deepEqual(planShrinkRange(200, 40, 0, false), { start: 0, end: 40 })
  // 锚点正好落在窗口起点时也保持 start=0
  assert.deepEqual(planShrinkRange(200, 40, 13, false), { start: 0, end: 40 })
})

test('planShrinkRange：非贴底、锚点太靠后 → start 被 clamp 到 total-keep', () => {
  assert.deepEqual(planShrinkRange(200, 40, 199, false), { start: 160, end: 200 })
  assert.deepEqual(planShrinkRange(200, 40, 180, false), { start: 160, end: 200 })
})

test('planShrinkRange：total<=keep 不需要收缩 → {0,total}', () => {
  assert.deepEqual(planShrinkRange(40, 40, 10, false), { start: 0, end: 40 })
  assert.deepEqual(planShrinkRange(39, 40, 10, false), { start: 0, end: 39 })
  assert.deepEqual(planShrinkRange(1, 1, 0, true), { start: 0, end: 1 })
})

test('planShrinkRange：keep<=0 → 按 1 计算', () => {
  assert.deepEqual(planShrinkRange(10, 0, 0, true), { start: 9, end: 10 })
  assert.deepEqual(planShrinkRange(10, -3, 0, true), { start: 9, end: 10 })
  // 看历史、keep 归一为 1：锚点即窗口起点（floor(1/3)=0），不留缓冲
  assert.deepEqual(planShrinkRange(10, 0, 5, false), { start: 5, end: 6 })
  assert.deepEqual(planShrinkRange(10, Number.NaN, 5, false), { start: 5, end: 6 })
  assert.deepEqual(planShrinkRange(10, Number.POSITIVE_INFINITY, 0, true), { start: 9, end: 10 })
})

test('planShrinkRange：total 非法 → {0,0}；小数入参向下取整', () => {
  assert.deepEqual(planShrinkRange(0, 40, 0, true), { start: 0, end: 0 })
  assert.deepEqual(planShrinkRange(Number.NaN, 40, 0, true), { start: 0, end: 0 })
  assert.deepEqual(planShrinkRange(Number.POSITIVE_INFINITY, 40, 0, true), { start: 0, end: 0 })
  assert.deepEqual(planShrinkRange(-5, 40, 0, true), { start: 0, end: 0 })
  // 小数向下取整：total 200.9→200、keep 40.9→40、anchor 100.9→100
  assert.deepEqual(planShrinkRange(200.9, 40.9, 0, true), { start: 160, end: 200 })
  assert.deepEqual(planShrinkRange(200.9, 40.9, 100.9, false), { start: 87, end: 127 })
  // 调试配置读出来是字符串（历史写法：windowStart('280','40') 也这么测）
  assert.deepEqual(planShrinkRange('200', '40', 0, true), { start: 160, end: 200 })
})

test('planShrinkRange：锚点非法 → 按 0；超过 total-1 → 按 total-1', () => {
  assert.deepEqual(planShrinkRange(200, 40, Number.NaN, false), { start: 0, end: 40 })
  assert.deepEqual(planShrinkRange(200, 40, -5, false), { start: 0, end: 40 })
  assert.deepEqual(planShrinkRange(200, 40, undefined, false), { start: 0, end: 40 })
  assert.deepEqual(planShrinkRange(200, 40, Number.POSITIVE_INFINITY, false), { start: 0, end: 40 })
  // 超过 total-1 → 钳到 199，结果同「锚点靠后被 clamp」
  assert.deepEqual(planShrinkRange(200, 40, 200, false), { start: 160, end: 200 })
  assert.deepEqual(planShrinkRange(200, 40, 999, false), { start: 160, end: 200 })
})

test('planShrinkRange：属性——start>=0、end<=total、end-start<=归一后的 keep', () => {
  const totals = [0, 1, 2, 39, 40, 41, 200, 201]
  const keeps = [1, 2, 3, 40, 1000]
  const anchors = [-5, 0, 1, 5, 13, 100, 199, 200, 999, Number.NaN]
  for (const total of totals) {
    for (const keep of keeps) {
      const size = Math.max(1, Math.floor(keep))
      for (const anchor of anchors) {
        for (const stick of [true, false]) {
          const label = `total=${total} keep=${keep} anchor=${anchor} stick=${stick}`
          const { start, end } = planShrinkRange(total, keep, anchor, stick)
          assert.ok(Number.isInteger(start) && Number.isInteger(end), `区间必须是整数：${label}`)
          assert.ok(start >= 0, `start>=0：${label}`)
          assert.ok(end <= total, `end<=total：${label}`)
          assert.ok(end - start <= size, `区间不超过归一后的 keep：${label}`)
          assert.ok(end - start > 0 || total === 0, `total>0 时区间非空：${label}`)
          if (total <= size) assert.deepEqual({ start, end }, { start: 0, end: total }, `不收缩：${label}`)
        }
      }
    }
  }
})
