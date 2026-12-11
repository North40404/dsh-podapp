// CSP 违规观测的纯函数单测：node test/csp-report.test.mjs
//
// csp-report.mjs 不碰 DOM，是「安全策略违规」在诊断页显示的唯一逻辑，
// 见 docs/pod-app/CSP安全策略升级方案.md §6。覆盖：
//   - cspViolationEntry：事件字段 → 记录字段，sample 截 80 字符，缺省给空串/0；
//   - pushCspViolation：只保留最近 CSP_VIOLATION_LIMIT（20）条；
//   - formatCspViolations：空列表与非空列表的诊断页文案。
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  CSP_VIOLATION_LIMIT,
  cspViolationEntry,
  formatCspViolations,
  pushCspViolation,
} from '../web/build/diagnostics/csp-report.js'

/** 典型的 securitypolicyviolation 事件（字段名按 Chromium）。 */
function makeEvent(overrides = {}) {
  return {
    effectiveDirective: 'script-src',
    violatedDirective: 'script-src',
    blockedURI: 'https://evil.example/x.js',
    sourceFile: 'http://127.0.0.1:17878/app.js',
    lineNumber: 42,
    sample: 'alert(1)',
    ...overrides,
  }
}

// ── 常量 ────────────────────────────────────────────────

test('CSP_VIOLATION_LIMIT = 20', () => {
  assert.equal(CSP_VIOLATION_LIMIT, 20)
})

// ── cspViolationEntry ───────────────────────────────────

test('cspViolationEntry：五个字段按事件映射', () => {
  const entry = cspViolationEntry(makeEvent())
  assert.deepEqual(entry, {
    directive: 'script-src',
    blockedURI: 'https://evil.example/x.js',
    source: 'http://127.0.0.1:17878/app.js',
    line: 42,
    sample: 'alert(1)',
  })
})

test('cspViolationEntry：缺 effectiveDirective 时用 violatedDirective 兜底', () => {
  const entry = cspViolationEntry({ violatedDirective: 'img-src', blockedURI: 'data:' })
  assert.equal(entry.directive, 'img-src')
  assert.equal(entry.blockedURI, 'data:')
})

test('cspViolationEntry：字段缺省给空串 / 0', () => {
  assert.deepEqual(cspViolationEntry({}), {
    directive: '',
    blockedURI: '',
    source: '',
    line: 0,
    sample: '',
  })
})

test('cspViolationEntry：line 非数字归 0，数字原样保留', () => {
  assert.equal(cspViolationEntry({ lineNumber: 'abc' }).line, 0)
  assert.equal(cspViolationEntry({ lineNumber: NaN }).line, 0)
  assert.equal(cspViolationEntry({ lineNumber: 7 }).line, 7)
})

test('cspViolationEntry：sample 超过 80 字符截断，未超过原样保留', () => {
  const longSample = 'x'.repeat(120)
  const truncated = cspViolationEntry({ sample: longSample })
  assert.equal(truncated.sample.length, 80)
  assert.equal(truncated.sample, 'x'.repeat(80))
  assert.equal(cspViolationEntry({ sample: 'y'.repeat(80) }).sample, 'y'.repeat(80))
  assert.equal(cspViolationEntry({ sample: '短样本' }).sample, '短样本')
})

// ── pushCspViolation ────────────────────────────────────

test('pushCspViolation：追加并返回同一个数组', () => {
  const list = []
  const entry = { directive: 'script-src', blockedURI: 'https://evil.example/x.js' }
  const returned = pushCspViolation(list, entry)
  assert.equal(returned, list)
  assert.deepEqual(list, [entry])
})

test('pushCspViolation：第 21 条挤掉第 1 条，只留最近 20 条', () => {
  const list = []
  for (let index = 1; index <= 21; index += 1) {
    pushCspViolation(list, {
      directive: 'img-src',
      blockedURI: `https://evil.example/${index}.png`,
    })
  }
  assert.equal(list.length, CSP_VIOLATION_LIMIT)
  assert.equal(list[0].blockedURI, 'https://evil.example/2.png')
  assert.equal(list[list.length - 1].blockedURI, 'https://evil.example/21.png')
})

test('pushCspViolation：正好 20 条时再压一条仍为 20 条，最旧的被丢弃', () => {
  const list = Array.from({ length: CSP_VIOLATION_LIMIT }, (_, index) => ({ blockedURI: `old-${index}` }))
  pushCspViolation(list, { blockedURI: 'new' })
  assert.equal(list.length, CSP_VIOLATION_LIMIT)
  assert.equal(list[0].blockedURI, 'old-1')
  assert.equal(list[list.length - 1].blockedURI, 'new')
})

// ── formatCspViolations ─────────────────────────────────

test('formatCspViolations：空列表 → 「CSP 违规 0 条」', () => {
  assert.equal(formatCspViolations([]), 'CSP 违规 0 条')
})

test('formatCspViolations：非空 → 总数 + 最近一条的 directive / blockedURI', () => {
  const list = [
    { directive: 'script-src', blockedURI: 'https://evil.example/a.js' },
    { directive: 'img-src', blockedURI: 'https://evil.example/b.png' },
  ]
  assert.equal(formatCspViolations(list), 'CSP 违规 2 条 · 最近 img-src https://evil.example/b.png')
})

test('formatCspViolations：与 cspViolationEntry / pushCspViolation 串起来可用', () => {
  const list = []
  pushCspViolation(
    list,
    cspViolationEntry(
      makeEvent({
        effectiveDirective: 'style-src',
        violatedDirective: 'style-src',
        blockedURI: 'inline',
        sample: 'style="width:1px"',
      }),
    ),
  )
  const text = formatCspViolations(list)
  assert.equal(text, 'CSP 违规 1 条 · 最近 style-src inline')
})
