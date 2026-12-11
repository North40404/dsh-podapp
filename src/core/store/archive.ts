// 消息归档的纯逻辑（不碰 DOM / IndexedDB，方便单测）
//
// 为什么要拆出来：归档的边界条件（正好等于上限、超出 1 条、空列表）
// 靠"真聊 500 条"根本测不到，只能靠纯函数 + 单测。
// 接口约定见 docs/聊天页增量渲染实现要点.md 第 4 节。

import type { Message } from '../types.js'

/** seq 补零位数：够放 9999 亿条消息；补零后字典序 = 数值序。 */
const SEQ_DIGITS = 12
/** at 补零位数：毫秒时间戳是 13 位（到 2286 年），同样补零后字典序 = 数值序。 */
const AT_DIGITS = 13

/** 非负整数：负数/空值/NaN 一律归 0（补零和比较都按这个口径）。 */
function toDigit(value: unknown): number {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.floor(n)
}

/** 补零到固定宽度：字典序 = 数值序。 */
function pad(value: unknown, digits: number): string {
  return String(toDigit(value)).padStart(digits, '0')
}

/** 归档记录的 at：非法值归 0。 */
function atOf(record: Message | null | undefined): number {
  return toDigit(record?.at)
}

/**
 * 把超出上限的消息切出来。
 *
 * @param messages 按时间升序
 * @param limit 内存里最多留多少条
 * @returns keep = 保留的（最新的 limit 条）；overflow = 要归档的（更早的）
 */
export function splitOverflow<M extends Message>(
  messages: M[] | null | undefined,
  limit: unknown,
): { keep: M[]; overflow: M[] } {
  const list = Array.isArray(messages) ? messages : []
  const max = Math.max(0, Math.floor(Number(limit) || 0))
  if (list.length <= max) return { keep: list, overflow: [] }
  const cut = list.length - max
  return { keep: list.slice(cut), overflow: list.slice(0, cut) }
}

/**
 * 归档键：`chatId|seq(12 位)|at(13 位)`。
 *
 * 为什么键里要带 at：中继的 seq 并不是绝对单调的——换服务器、恢复旧漫游、
 * 重装中继都可能让编号回到旧值。只用 seq 做键时，新消息会**静默覆盖**同号的
 * 旧归档；带上 at 之后两条都留得住。字典序仍以 seq 为主，所以按 `chatId|`
 * 前缀做范围查询、按 seq 取更早的语义都不变。
 *
 * 兼容旧两段键：老版本的键是 `chatId|seq`，同一个前缀（`chatId|` 到 `chatId|~`）
 * 仍然能扫到它们；`pickOlder` 按记录自身的 (chatId, seq, at) 去重，
 * 所以新旧键混排不会把同一条消息取两遍。
 *
 * @param chatId 会话 id
 * @param seq 消息序号
 * @param at 消息时间戳（毫秒）；旧调用方不传时按 0 补位
 */
export function archiveKey(chatId: string | number | null | undefined, seq: unknown, at?: unknown): string {
  return `${String(chatId)}|${pad(seq, SEQ_DIGITS)}|${pad(at, AT_DIGITS)}`
}

/**
 * 从归档里挑出比 `beforeSeq` 更早的最近 `pageSize` 条（升序返回）。
 *
 * 去重键用记录值里的 (chatId, seq, at)：旧两段键记录与新三段键记录可能同时
 * 存在，同一条消息只保留先遇到的那条；seq 相同但 at 不同的是两条消息
 * （seq 回绕过），都要保留。
 *
 * @param records 归档记录（含 seq）：IndexedDB 取出的数组或 idb 的 Map
 * @param beforeSeq 只要 seq < beforeSeq 的
 * @param pageSize 一页多少条
 * @returns 升序页（记录原样返回，key 字段由调用方处理）
 */
export function pickOlder<M extends Message>(
  records: Map<string, M> | M[] | null | undefined,
  beforeSeq: unknown,
  pageSize: unknown = 50,
): M[] {
  const list = Array.isArray(records) ? records : [...(records?.values?.() ?? [])]
  const bound = Number(beforeSeq)
  const size = Math.max(1, Math.floor(Number(pageSize) || 50))
  // 游标非法（没给 / 不是数字）时不知道"更早"从哪算起，直接返回空页
  if (!Number.isFinite(bound)) return []
  const seen = new Set<string>()
  const older: M[] = []
  for (const record of list) {
    const seq = Number(record?.seq)
    if (!Number.isFinite(seq) || seq >= bound) continue
    const dedupe = `${String(record?.chatId ?? '')}|${seq}|${atOf(record)}`
    if (seen.has(dedupe)) continue
    seen.add(dedupe)
    older.push(record)
  }
  older.sort((a, b) => (Number(a.seq) - Number(b.seq)) || (atOf(a) - atOf(b)))
  return older.slice(-size)
}
