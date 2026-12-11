// @ts-nocheck —— TS 迁移 P1 临时标记：本文件只做搬移，P2–P4 分阶段补类型后移除
// CSP 违规观测的纯逻辑（不碰 DOM，方便单测）。
//
// 为什么要拆出来：诊断页那行统计的边界（空列表、字段缺失、超过上限只留最近
// 几条）靠真机触发 CSP 违规测不全，只能靠纯函数 + 单测。
// 契约见 docs/pod-app/CSP安全策略升级方案.md §6。
//
// app.js 只做两件事：启动时把 securitypolicyviolation 事件压进
// state.debug.cspViolations，诊断页调 formatCspViolations 显示。

/** 内存里最多保留多少条违规记录（诊断页只看总数 + 最近一条）。 */
export const CSP_VIOLATION_LIMIT = 20

/**
 * 把 securitypolicyviolation 事件压成可显示、可存的小对象。
 *
 * 事件字段各家浏览器不完全一致：directive 用 effectiveDirective（Chrome 新名）
 * 兜底 violatedDirective；其余缺失一律给空串/0，保证诊断页不会显示 undefined。
 *
 * @param {object} event securitypolicyviolation 事件
 * @returns {{directive: string, blockedURI: string, source: string, line: number, sample: string}}
 */
export function cspViolationEntry(event) {
  const info = event ?? {}
  return {
    directive: String(info.effectiveDirective ?? info.violatedDirective ?? ''),
    blockedURI: String(info.blockedURI ?? ''),
    source: String(info.sourceFile ?? ''),
    line: Number(info.lineNumber) || 0,
    // 被拦截内容的片段可能有几 KB，诊断页只留开头 80 字符
    sample: String(info.sample ?? '').slice(0, 80),
  }
}

/**
 * 追加一条违规记录；超过上限时丢弃最旧的，只保留最近 CSP_VIOLATION_LIMIT 条。
 *
 * @param {object[]} list state.debug.cspViolations（原地修改）
 * @param {object} entry cspViolationEntry 的返回值
 * @returns {object[]} 同一个数组
 */
export function pushCspViolation(list, entry) {
  const target = Array.isArray(list) ? list : []
  target.push(entry)
  if (target.length > CSP_VIOLATION_LIMIT) target.splice(0, target.length - CSP_VIOLATION_LIMIT)
  return target
}

/**
 * 诊断页显示文案：空 → 「CSP 违规 0 条」；否则总数 + 最近一条的定位信息。
 *
 * @param {object[]} [list]
 * @returns {string}
 */
export function formatCspViolations(list) {
  if (!Array.isArray(list) || list.length === 0) return 'CSP 违规 0 条'
  const last = list[list.length - 1] ?? {}
  return `CSP 违规 ${list.length} 条 · 最近 ${String(last.directive ?? '')} ${String(last.blockedURI ?? '')}`
}
