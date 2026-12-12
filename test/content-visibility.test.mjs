// B6 content-visibility 实验的单测：node --test test/content-visibility.test.mjs
//
// src/diagnostics/content-visibility.ts 只做两件事：解析调试键、给 <html> 挂/摘
// .mem-cv。开关的边界（null/脏值/大小写/空格）和 root 缺失时的容错，真机除了
// 改 localStorage 重启没别的办法造，只能靠纯函数 + 单测锁住。
//
// 默认关是契约的一部分：localStorage 里任何非白名单值都不该把实验打开。
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

import {
  CONTENT_VISIBILITY_CLASS,
  CONTENT_VISIBILITY_DEBUG_KEY,
  applyContentVisibility,
  parseContentVisibility,
} from '../web/build/diagnostics/content-visibility.js'

/**
 * 假 root：只实现本模块用到的 classList.toggle(name, force)，并记录每次调用，
 * 顺便模拟「最终 class 集合」，用来断言开启/关闭真的作用到 DOM 上。
 */
function fakeRoot() {
  const classes = new Set()
  const calls = []
  return {
    classes,
    calls,
    classList: {
      toggle(name, force) {
        calls.push({ name, force })
        const on = force === undefined ? !classes.has(name) : Boolean(force)
        if (on) classes.add(name)
        else classes.delete(name)
        return on
      },
    },
  }
}

test('parseContentVisibility：1 / true / on / yes 开启', () => {
  for (const raw of ['1', 'true', 'on', 'yes']) {
    assert.equal(parseContentVisibility(raw), true, `应该开启：${raw}`)
  }
})

test('parseContentVisibility：大小写与首尾空白不影响结果', () => {
  for (const raw of ['TRUE', 'True', ' ON ', 'Yes', ' 1 ', '\ttrue\n', '  yes  ']) {
    assert.equal(parseContentVisibility(raw), true, `应该开启：${JSON.stringify(raw)}`)
  }
})

test('parseContentVisibility：0 / false / off / no / 空串 / 其它文本一律关闭', () => {
  for (const raw of ['0', 'false', 'off', 'no', '', '   ', '2', 'enabled', 'on!', 'true1']) {
    assert.equal(parseContentVisibility(raw), false, `应该关闭：${JSON.stringify(raw)}`)
  }
})

test('parseContentVisibility：null/undefined/非字符串关闭且不抛错', () => {
  const values = [null, undefined, 1, 0, true, false, {}, [], () => 'true']
  for (const raw of values) {
    assert.doesNotThrow(() => parseContentVisibility(raw), `不该抛错：${String(raw)}`)
    assert.equal(parseContentVisibility(raw), false, `非字符串应该关闭：${String(raw)}`)
  }
})

test('常量契约：class 名与调试键固定（main.ts / CSS / 诊断页共用）', () => {
  assert.equal(CONTENT_VISIBILITY_CLASS, 'mem-cv')
  assert.equal(CONTENT_VISIBILITY_DEBUG_KEY, 'pod.debug.contentVisibility')
})

test('applyContentVisibility：enabled=true 时挂上 class 并返回 true', () => {
  const root = fakeRoot()
  assert.equal(applyContentVisibility(root, true), true)
  assert.equal(root.classes.has(CONTENT_VISIBILITY_CLASS), true)
  assert.deepEqual(root.calls, [{ name: CONTENT_VISIBILITY_CLASS, force: true }])
})

test('applyContentVisibility：enabled=false 时摘掉 class 并返回 false', () => {
  const root = fakeRoot()
  root.classes.add(CONTENT_VISIBILITY_CLASS) // 模拟先开后关
  assert.equal(applyContentVisibility(root, false), false)
  assert.equal(root.classes.has(CONTENT_VISIBILITY_CLASS), false)
  assert.deepEqual(root.calls, [{ name: CONTENT_VISIBILITY_CLASS, force: false }])
})

test('applyContentVisibility：重复应用幂等，返回值为目标状态', () => {
  const root = fakeRoot()
  assert.equal(applyContentVisibility(root, true), true)
  assert.equal(applyContentVisibility(root, true), true)
  assert.equal(root.classes.has(CONTENT_VISIBILITY_CLASS), true)
  assert.equal(applyContentVisibility(root, false), false)
  assert.equal(applyContentVisibility(root, false), false)
  assert.equal(root.classes.has(CONTENT_VISIBILITY_CLASS), false)
})

test('applyContentVisibility：root 为 null/undefined 返回 false 且不抛错', () => {
  assert.doesNotThrow(() => applyContentVisibility(null, true))
  assert.equal(applyContentVisibility(null, true), false)
  assert.equal(applyContentVisibility(null, false), false)
  // 运行期调用方（调试台/初始化顺序）可能传 undefined，同样按「没有 root」处理
  assert.doesNotThrow(() => applyContentVisibility(undefined, true))
  assert.equal(applyContentVisibility(undefined, true), false)
})

test('applyContentVisibility：classList 异常时吞掉异常返回 false', () => {
  const broken = { classList: { toggle() { throw new Error('boom') } } }
  assert.doesNotThrow(() => applyContentVisibility(broken, true))
  assert.equal(applyContentVisibility(broken, true), false)
  assert.equal(applyContentVisibility(broken, false), false)
})

test('web/style.css 有 B6 规则：限定 .mem-cv 下、只作用于聊天行、估算高度 88px', () => {
  const css = readFileSync(new URL('../web/style.css', import.meta.url), 'utf8')
  // 规则必须挂在 .mem-cv 下（默认关），且选择器只到聊天行 `.chat-list > .msg-row`
  assert.match(
    css,
    /\.mem-cv \.chat-list > \.msg-row\s*\{[^}]*content-visibility:\s*auto;/,
    '缺少 .mem-cv .chat-list > .msg-row 的 content-visibility: auto 规则',
  )
  assert.match(
    css,
    /\.mem-cv \.chat-list > \.msg-row\s*\{[^}]*contain-intrinsic-size:\s*88px;/,
    'contain-intrinsic-size 必须是 88px（B6 估算值，真机 A/B 的比对基准）',
  )
  // 不允许无条件给 .msg-row 开：那会绕过默认关的开关，所有环境都改变滚动行为
  assert.doesNotMatch(
    css,
    /(^|\n)\.msg-row\s*\{[^}]*content-visibility:/,
    '.msg-row 不带 .mem-cv 前缀就开 content-visibility：绕过了默认关',
  )
})
