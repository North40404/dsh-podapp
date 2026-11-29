// 消息归档的纯逻辑（不碰 DOM / IndexedDB，方便单测）
//
// 为什么要拆出来：归档的边界条件（正好等于上限、超出 1 条、空列表）
// 靠"真聊 500 条"根本测不到，只能靠纯函数 + 单测。

/**
 * 把超出上限的消息切出来。
 *
 * @param {object[]} messages 按时间升序
 * @param {number} limit 内存里最多留多少条
 * @returns {{keep: object[], overflow: object[]}}
 *   keep = 保留的（最新的 limit 条）；overflow = 要归档的（更早的）
 */
export function splitOverflow(messages, limit) {
  const list = Array.isArray(messages) ? messages : []
  const max = Math.max(0, Math.floor(Number(limit) || 0))
  if (list.length <= max) return { keep: list, overflow: [] }
  const cut = list.length - max
  return { keep: list.slice(cut), overflow: list.slice(0, cut) }
}

/** 归档键：`chatId|零填充 seq`，保证同一对话内按字典序 = 按 seq 序。 */
export function archiveKey(chatId, seq) {
  return `${String(chatId)}|${String(Number(seq) || 0).padStart(12, '0')}`
}

/**
 * 从归档里挑出比 `beforeSeq` 更早的最近 `pageSize` 条（升序返回）。
 *
 * @param {Map<string, object> | object[]} records 归档记录（含 seq）
 * @param {number} beforeSeq 只要 seq < beforeSeq 的
 * @param {number} pageSize
 */
export function pickOlder(records, beforeSeq, pageSize = 50) {
  const list = Array.isArray(records) ? records : [...(records?.values?.() ?? [])]
  const bound = Number(beforeSeq)
  const size = Math.max(1, Math.floor(Number(pageSize) || 50))
  return list
    .filter((item) => Number(item?.seq) < bound)
    .sort((a, b) => Number(a.seq) - Number(b.seq))
    .slice(-size)
}
