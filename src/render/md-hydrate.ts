// @ts-nocheck —— TS 迁移 P1 临时标记：本文件只做搬移，P2–P4 分阶段补类型后移除
// 富文本水合入口：一条消息渲染成 HTML 之后，把公式占位与代码块懒加载成最终形态。
//
// 调用方（message-rows.mjs）只做 `void hydrateRichContent(node)`，不等待、不影响首屏；
// 这里把 math / code 并行水合，任何一侧失败都吞掉（消息保持可用，最多公式/高亮不生效）。
//
// 非浏览器环境（Node 单测 / fake DOM）：root 没有 querySelectorAll 或没有 document 时直接返回空统计。

import { hydrateMath } from './md-math.js'
import { hydrateCode } from './md-highlight.js'

function emptyMathStats() {
  return { rendered: 0, failed: 0 }
}

function emptyCodeStats() {
  return { rendered: 0, skipped: 0, failed: 0 }
}

/**
 * 水合一条消息渲染结果里的公式与代码块。
 *
 * @param {ParentNode|{querySelectorAll?: Function}|null} root 已渲染的消息容器
 * @returns {Promise<{math: {rendered:number, failed:number}, code: {rendered:number, skipped:number, failed:number}}>}
 */
export async function hydrateRichContent(root) {
  const empty = { math: emptyMathStats(), code: emptyCodeStats() }
  if (!root || typeof root.querySelectorAll !== 'function') return empty
  if (typeof document === 'undefined') return empty

  const [mathResult, codeResult] = await Promise.allSettled([hydrateMath(root), hydrateCode(root)])
  return {
    math: mathResult.status === 'fulfilled' ? mathResult.value : emptyMathStats(),
    code: codeResult.status === 'fulfilled' ? codeResult.value : emptyCodeStats(),
  }
}
