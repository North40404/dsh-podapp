// @ts-nocheck —— TS 迁移 P1 临时标记：本文件只做搬移，P2–P4 分阶段补类型后移除
// Pod App 的内容安全策略（CSP）。
//
// 单一事实来源：web/index.html 里 <meta http-equiv="Content-Security-Policy">
// 的 content 必须与本字符串逐字相同（test/csp-policy.test.mjs 锁定一致性）。
// 见 docs/pod-app/CSP安全策略升级方案.md §3。
//
// 约束：单行、指令间 "; " 分隔、无尾分号、指令顺序固定。
export const CSP_POLICY = "default-src 'self'; script-src 'self'; script-src-attr 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http: https:; media-src 'self' blob: data:; font-src 'self'; connect-src 'self' http: https:; frame-src 'self'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
