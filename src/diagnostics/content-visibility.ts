// B6 content-visibility 实验的纯模块：解析调试键、给 <html> 挂/摘 .mem-cv。
//
// 为什么默认关：CSS 里 `.mem-cv .chat-list > .msg-row` 会开 content-visibility:auto，
// 并用 contain-intrinsic-size: 88px 估算屏外行的高度——高度是估的，scrollHeight 不再
// 精确，可能影响贴底判定（readNearBottom）、prepend 高度补偿、顶部哨兵（scrollTop<80），
// 滚动时也可能抖动（见 docs/pod-app/内存优化方案.md §B6）。所以只留调试键
// pod.debug.contentVisibility 做真机 A/B，验证通过前不设默认值。
//
// 本模块不直接读 localStorage / document：main.ts 读键后把 root 传进来，
// 这样「取值解析」和「classList 容错」两条逻辑都能在 Node 里单测
// （见 test/content-visibility.test.mjs）。

/** 挂在 <html>（document.documentElement）上的 class；CSS 只认这一个。 */
export const CONTENT_VISIBILITY_CLASS = 'mem-cv'

/** 调试键：localStorage 里的 '1'/'true'/'on'/'yes' 视为开启，默认关。 */
export const CONTENT_VISIBILITY_DEBUG_KEY = 'pod.debug.contentVisibility'

/** 视为开启的取值（比较前已 trim + 转小写）；其余一律关。 */
const ENABLED_VALUES: readonly string[] = ['1', 'true', 'on', 'yes']

/**
 * 解析调试键 → 是否开启 B6 实验。
 *
 * 容错口径：只认字符串。去首尾空白、转小写后命中 ENABLED_VALUES 才算开；
 * 缺失（null/undefined）、空串、'0'、'false'、数字/布尔等脏值一律 false——
 * 默认关是安全侧，别因为 localStorage 里一个随手写的值把实验打开。
 *
 * @param raw localStorage.getItem 的原始值（可能是 null/undefined）
 * @returns 是否开启（默认 false）
 */
export function parseContentVisibility(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false
  return ENABLED_VALUES.includes(raw.trim().toLowerCase())
}

/**
 * 按开关状态给 root 挂/摘 .mem-cv。
 *
 * 只做一件事：root 存在时 classList.toggle(CONTENT_VISIBILITY_CLASS, enabled)。
 * 容错：root 为 null（页面未初始化/单测）返回 false 且不抛错；classList 本身
 * 异常（老 WebView/伪对象）也吞掉——一个诊断开关不该把页面搞崩。
 *
 * @param root 通常是 document.documentElement；可为 null
 * @param enabled parseContentVisibility 的结果
 * @returns 实际生效的开关状态（root 缺失或切换失败为 false）
 */
export function applyContentVisibility(root: Element | null, enabled: boolean): boolean {
  if (!root) return false
  try {
    root.classList.toggle(CONTENT_VISIBILITY_CLASS, enabled)
    return enabled
  } catch {
    return false
  }
}
