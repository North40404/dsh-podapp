// 消息窗口的纯逻辑：首屏窗口、内存取更早、贴底判定、裁剪保护、一页是否到底。
//
// 为什么单独拆出来：窗口化的 bug 几乎全是边界——正好 N 条、窗口起点在第 0 条、
// 保护点在裁剪量之内/之外、滚动到阈值那一刻算不算贴底。这些在真机上要复现很久，
// 拆成纯函数可以直接单测（见 test/chat-window.test.mjs）。
// 接口约定见 docs/聊天页增量渲染实现要点.md 第 3 节。

import { nodeKey } from './messages.mjs'

/** 贴底判定的默认阈值（px）：与 ChatView 的滚动策略共用，避免两处各写一个 60。 */
export const DEFAULT_NEAR_BOTTOM_PX = 60

/** 统一取数字：布局属性可能缺失/为 null，非法值一律当 0。 */
function toNumber(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

/** keyOf 允许传 null/undefined，统一回落到 nodeKey。 */
function keyResolver(keyOf) {
  return typeof keyOf === 'function' ? keyOf : nodeKey
}

/**
 * 首屏窗口的起始下标：只挂最后 n 条，不复制数据。
 *
 * n<=0 表示「不裁剪、全量」（调试开关 pod.debug.chatWindow=0 的回退路径）。
 *
 * @param {number} total 消息总条数
 * @param {number} n 窗口大小
 * @returns {number} 起始下标（0 表示从头开始）
 */
export function windowStart(total, n) {
  const count = toNumber(total)
  const size = toNumber(n)
  if (count <= 0) return 0
  if (size <= 0) return 0
  const start = Math.floor(count) - Math.floor(size)
  return start > 0 ? start : 0
}

/**
 * 从内存里取更早的一页：按 beforeKey 找到第一条已挂载消息，向前取 count 条。
 *
 * 返回升序（原数组顺序），**不含 before 那条**（它已经在 DOM 里了）。
 * beforeKey 找不到（窗口起点已被裁掉、或刚换过会话）返回空页，
 * 调用方据此改走归档路径；已经在第 0 条时也返回空页。
 *
 * 注意：返回的页里可能夹着 seq=0 的本地乐观消息（正常情况它们总在队尾，
 * 只有设备时钟严重偏慢才会排到前面）；归档游标请由调用方另取第一条 seq>0。
 *
 * @param {object[]} messages 完整消息数组（升序）
 * @param {string} beforeKey 窗口第一条已挂载消息的 key
 * @param {number} count 本次最多取多少条
 * @param {(message: object) => string} [keyOf] 默认 nodeKey
 * @returns {object[]} 升序页（不含 before）
 */
export function olderFromMemory(messages, beforeKey, count, keyOf = nodeKey) {
  if (!Array.isArray(messages) || messages.length === 0) return []
  const size = Math.floor(toNumber(count))
  if (size <= 0) return []
  const want = String(beforeKey ?? '')
  if (!want) return []
  const resolve = keyResolver(keyOf)
  let index = -1
  for (let i = 0; i < messages.length; i += 1) {
    if (String(resolve(messages[i])) === want) {
      index = i
      break
    }
  }
  if (index <= 0) return []
  const from = index - size > 0 ? index - size : 0
  return messages.slice(from, index)
}

/**
 * 是否贴底（距底 <= threshold 视为贴底）。
 *
 * 布局还没算出来（scrollHeight/clientHeight 都是 0）时视为贴底：
 * 首次挂载就该对齐底部。宁可多滚一次底，也不要在打开会话时停在半空。
 *
 * @param {{ scrollTop?: number, scrollHeight?: number, clientHeight?: number }} metrics
 * @param {number} [threshold] 默认 60px
 * @returns {boolean}
 */
export function isNearBottom(metrics, threshold = DEFAULT_NEAR_BOTTOM_PX) {
  const box = metrics && typeof metrics === 'object' ? metrics : {}
  const top = toNumber(box.scrollTop)
  const height = toNumber(box.scrollHeight)
  const client = toNumber(box.clientHeight)
  const limit = Number.isFinite(Number(threshold)) ? Number(threshold) : DEFAULT_NEAR_BOTTOM_PX
  return height - top - client <= limit
}

/**
 * 裁剪保护：内存超过上限要裁时，不能把窗口起点（及之后）的消息裁掉，
 * 否则用户正看着的历史会凭空消失、上滑也翻不回去。
 *
 * 规则：先算「为了回到上限最少要裁几条」，再被窗口起点挡住——
 * 最多只能裁到 protectFromKey 的前一条。找不到保护点（起点已被裁掉/没给）
 * 视为不保护，按上限正常裁。上限非法或为 0 时直接不裁（防传参错误删历史）。
 *
 * @param {object[]} messages 升序消息数组
 * @param {number} limit 内存上限
 * @param {string} protectFromKey 窗口第一条消息的 key
 * @param {(message: object) => string} [keyOf] 默认 nodeKey
 * @returns {{ removable: number, keepFrom: number }}
 *   removable = 可以从头部裁掉的条数；keepFrom = 裁剪后保留部分的起始下标（两者相等）
 */
export function trimProtected(messages, limit, protectFromKey, keyOf = nodeKey) {
  const list = Array.isArray(messages) ? messages : []
  const total = list.length
  const rawLimit = Number(limit)
  const max = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 0
  // 上限非法/为 0 时宁可不裁：多占一点内存，也不能因为一次传参错误把历史删了
  const needed = max > 0 ? Math.max(0, total - max) : 0
  if (needed === 0) return { removable: 0, keepFrom: 0 }
  const want = String(protectFromKey ?? '')
  let protectIndex = total
  if (want) {
    const resolve = keyResolver(keyOf)
    for (let i = 0; i < total; i += 1) {
      if (String(resolve(list[i])) === want) {
        protectIndex = i
        break
      }
    }
  }
  const removable = needed < protectIndex ? needed : protectIndex
  return { removable, keepFrom: removable }
}

/**
 * 一页是否到底：空页或不足一页都算到底，之后不再重复读库。
 *
 * @param {object[]} page
 * @param {number} pageSize
 * @returns {boolean}
 */
export function pageExhausted(page, pageSize) {
  if (!Array.isArray(page) || page.length === 0) return true
  const size = Math.floor(toNumber(pageSize))
  if (size <= 0) return false
  return page.length < size
}
