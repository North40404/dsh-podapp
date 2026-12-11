// 消息纯逻辑的单测：node --test test/messages.test.mjs
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  compareMessages,
  dedupeKey,
  failOptimistic,
  findReplayTarget,
  insertSorted,
  isMine,
  nodeKey,
  normalizeLoaded,
  settleOptimistic,
  shouldCountUnread,
  sortMessages,
  stripDuplicateMessages,
  stripTransient,
} from '../web/build/core/messages/messages.js'

/** 服务端消息（私聊）：没有 sender，归属看 role。 */
const serverMsg = (seq, at = seq * 1000, extra = {}) => ({
  chatId: 'c1',
  seq,
  role: 'agent',
  text: `m${seq}`,
  at,
  ...extra,
})

/** 本地乐观消息：还没有 seq，靠 clientMsgId 认人。 */
const localMsg = (clientMsgId, at = 1000) => ({
  chatId: 'c1',
  seq: 0,
  role: 'user',
  text: 'hi',
  at,
  clientMsgId,
  pending: true,
})

test('nodeKey：服务端消息用 会话+seq，数字 chatId 当字符串', () => {
  assert.equal(nodeKey(serverMsg(7)), 's:c1|7')
  assert.equal(nodeKey(serverMsg(7, 9999, { chatId: 42 })), 's:42|7')
})

test('nodeKey：乐观消息优先 clientMsgId，结算后 key 不变', () => {
  const local = localMsg('m-1-abc')
  const before = nodeKey(local)
  assert.equal(before, 'c:m-1-abc')
  const list = [local]
  const settled = settleOptimistic(list, { clientMsgId: 'm-1-abc', seq: 42, at: 5000 })
  // 关键：seq 从 0 变成 42，节点 key 必须还是原来那个，否则 ChatView 会重建气泡
  assert.equal(settled.seq, 42)
  assert.equal(nodeKey(settled), before)
})

test('nodeKey：没有 clientMsgId 和 seq 的旧数据用时间+文本兜底', () => {
  const legacy = { chatId: 'c1', seq: 0, role: 'agent', at: 1700, text: 'x'.repeat(60) }
  assert.equal(nodeKey(legacy), `f:c1|1700|${'x'.repeat(40)}`)
})

test('nodeKey：非法输入返回空串', () => {
  assert.equal(nodeKey(null), '')
  assert.equal(nodeKey(undefined), '')
  assert.equal(nodeKey('x'), '')
})

test('dedupeKey：seq 优先（已结算的消息即使带 clientMsgId 也用 seq）', () => {
  const settled = { chatId: 'c1', seq: 42, role: 'user', at: 5000, text: 'hi', clientMsgId: 'm-1-abc' }
  assert.equal(dedupeKey(settled), 's:c1|42')
})

test('dedupeKey：重连回放能和本地副本对上（seq 相同、at 不同）', () => {
  // P0-2 的回归点：旧 messageKey 含 at，服务器时间≠本地时间，重连必重复
  const localSettled = {
    chatId: 'c1',
    seq: 42,
    role: 'user',
    text: 'hi',
    at: 1700000000000,
    clientMsgId: 'm-1-abc',
  }
  const replay = { chatId: 'c1', seq: 42, role: 'user', text: 'hi', at: 1700000000123 }
  assert.equal(dedupeKey(localSettled), dedupeKey(replay))
  // 但节点 key 不同：本地那条继续用 clientMsgId，回放那条不应新建节点
  assert.notEqual(nodeKey(localSettled), nodeKey(replay))
})

test('dedupeKey：没有 seq 时退回 clientMsgId，再退回时间+文本', () => {
  assert.equal(dedupeKey(localMsg('m-2')), 'c:m-2')
  assert.equal(dedupeKey({ chatId: 'c1', at: 10, text: 'abc' }), 'f:c1|10|abc')
})

test('isMine：私聊按 role 判断', () => {
  assert.equal(isMine(serverMsg(1), 'u1'), false)
  assert.equal(isMine({ chatId: 'c1', seq: 2, role: 'user' }, 'u1'), true)
})

test('isMine：群聊按 sender.id 判断（account 是我 / agent 不是我）', () => {
  const fromOtherHuman = { chatId: 'g1', seq: 1, role: 'user', sender: { type: 'account', id: 'u2', name: '别人' } }
  const fromMyAgent = { chatId: 'g1', seq: 2, role: 'agent', sender: { type: 'agent', id: '12345678', name: 'agent' } }
  const fromMe = { chatId: 'g1', seq: 3, role: 'user', sender: { type: 'account', id: 'u1', name: '我' } }
  assert.equal(isMine(fromOtherHuman, 'u1'), false)
  assert.equal(isMine(fromMyAgent, 'u1'), false)
  assert.equal(isMine(fromMe, 'u1'), true)
})

test('isMine：未登录或 sender 缺 id 时退回 role 判断', () => {
  assert.equal(isMine({ role: 'user', seq: 1, sender: { id: 'u1' } }, ''), false)
  assert.equal(isMine({ role: 'user', seq: 2, sender: {} }, 'u1'), true)
  assert.equal(isMine({ role: 'agent', seq: 3, sender: 'legacy' }, 'u1'), false)
  assert.equal(isMine(null, 'u1'), false)
})

test('shouldCountUnread：agent 消息算未读，自己的不算', () => {
  assert.equal(shouldCountUnread(serverMsg(1), 'u1'), true)
  assert.equal(shouldCountUnread({ chatId: 'c1', seq: 2, role: 'user' }, 'u1'), false)
})

test('shouldCountUnread：群聊里别人的消息也算未读（P1-5 回归点）', () => {
  const fromOtherHuman = { chatId: 'g1', seq: 1, role: 'user', sender: { type: 'account', id: 'u2' } }
  assert.equal(shouldCountUnread(fromOtherHuman, 'u1'), true)
})

test('shouldCountUnread：系统消息不算未读', () => {
  assert.equal(shouldCountUnread({ chatId: 'g1', seq: 9, role: 'system', text: '公告' }, 'u1'), false)
})

test('compareMessages：先 at，再 seq', () => {
  assert.ok(compareMessages(serverMsg(1, 1000), serverMsg(2, 2000)) < 0)
  assert.ok(compareMessages(serverMsg(3, 2000), serverMsg(2, 2000)) > 0)
  assert.equal(compareMessages(serverMsg(1, 1000), serverMsg(1, 1000)), 0)
})

test('compareMessages：同一毫秒时乐观消息排在服务端消息之后', () => {
  const optimistic = localMsg('m-9', 2000)
  const server = serverMsg(5, 2000)
  assert.ok(compareMessages(optimistic, server) > 0)
  assert.ok(compareMessages(server, optimistic) < 0)
})

test('compareMessages：非法 at 当 0（旧数据不炸）', () => {
  assert.equal(compareMessages({ at: undefined, seq: 1 }, { at: 0, seq: 2 }), -1)
  assert.equal(compareMessages({ at: 'bad', seq: 2 }, { at: null, seq: 2 }), 0)
})

test('sortMessages：返回新的升序数组，不改原数组', () => {
  const list = [serverMsg(3, 3000), serverMsg(1, 1000), serverMsg(2, 2000)]
  const sorted = sortMessages(list)
  assert.deepEqual(sorted.map((item) => item.seq), [1, 2, 3])
  assert.deepEqual(list.map((item) => item.seq), [3, 1, 2])
  assert.notEqual(sorted, list)
})

test('sortMessages：非数组返回空数组', () => {
  assert.deepEqual(sortMessages(null), [])
  assert.deepEqual(sortMessages(undefined), [])
})

test('sortMessages：乱序 + 同一毫秒 + 乐观消息一起排', () => {
  const list = [serverMsg(9, 2000), localMsg('m-1', 2000), serverMsg(2, 1000)]
  const sorted = sortMessages(list)
  assert.equal(sorted[0].seq, 2)
  assert.equal(sorted[1].seq, 9)
  assert.equal(sorted[2].clientMsgId, 'm-1')
})

test('insertSorted：按 (at, seq) 插到正确位置并返回 true', () => {
  const list = [serverMsg(1, 1000), serverMsg(3, 3000)]
  assert.equal(insertSorted(list, serverMsg(2, 2000)), true)
  assert.deepEqual(list.map((item) => item.seq), [1, 2, 3])
})

test('insertSorted：hasDuplicate 命中时不插入', () => {
  const list = [serverMsg(1, 1000)]
  const seen = new Set([dedupeKey(serverMsg(2, 2000))])
  const added = insertSorted(list, serverMsg(2, 2000), { hasDuplicate: (key) => seen.has(key) })
  assert.equal(added, false)
  assert.equal(list.length, 1)
})

test('insertSorted：同 (at, seq) 的重复消息插在后面（稳定）', () => {
  const list = [serverMsg(1, 1000, { text: 'a' })]
  insertSorted(list, serverMsg(1, 1000, { text: 'b' }))
  assert.deepEqual(list.map((item) => item.text), ['a', 'b'])
})

test('insertSorted：入参非法返回 false', () => {
  assert.equal(insertSorted(null, serverMsg(1)), false)
  assert.equal(insertSorted([], null), false)
  assert.equal(insertSorted([], 'x'), false)
})

test('findReplayTarget：命中同 chatId+seq 的已存在消息', () => {
  const list = [serverMsg(7, 1000), serverMsg(8, 2000)]
  assert.equal(findReplayTarget(list, serverMsg(7, 99999)), list[0])
})

test('findReplayTarget：seq=0 / 别的会话 / 不存在 → null', () => {
  const list = [serverMsg(7, 1000)]
  assert.equal(findReplayTarget(list, localMsg('m-1')), null)
  assert.equal(findReplayTarget(list, serverMsg(7, 1000, { chatId: 'c2' })), null)
  assert.equal(findReplayTarget(list, serverMsg(99, 99000)), null)
  assert.equal(findReplayTarget(null, serverMsg(7)), null)
})

test('settleOptimistic：写入 seq/at 并清掉 pending/failed', () => {
  const local = localMsg('m-1', 1000)
  local.failed = true
  const list = [local]
  const settled = settleOptimistic(list, { clientMsgId: 'm-1', seq: 12, at: 5000 })
  assert.equal(settled, local)
  assert.equal(settled.seq, 12)
  assert.equal(settled.at, 5000)
  assert.equal(settled.pending, false)
  assert.equal('failed' in settled, false)
})

test('settleOptimistic：找不到 clientMsgId 返回 null', () => {
  assert.equal(settleOptimistic([], { clientMsgId: 'm-1', seq: 1 }), null)
  assert.equal(settleOptimistic([localMsg('m-1')], { clientMsgId: '' }), null)
  assert.equal(settleOptimistic(null, { clientMsgId: 'm-1' }), null)
})

test('settleOptimistic：seq/at 非法时保留原值', () => {
  const local = localMsg('m-1', 1000)
  settleOptimistic([local], { clientMsgId: 'm-1', seq: 0, at: Number.NaN })
  assert.equal(local.seq, 0)
  assert.equal(local.at, 1000)
})

test('failOptimistic：标记 failed 并清 pending', () => {
  const local = localMsg('m-1')
  const failed = failOptimistic([local], 'm-1')
  assert.equal(failed, local)
  assert.equal(local.pending, false)
  assert.equal(local.failed, true)
})

test('failOptimistic：找不到返回 null', () => {
  assert.equal(failOptimistic([], 'm-1'), null)
  assert.equal(failOptimistic([localMsg('m-1')], 'm-2'), null)
})

test('stripTransient：剥掉瞬时字段，保留正文与附件', () => {
  const message = {
    chatId: 'c1',
    seq: 0,
    role: 'user',
    text: 'hi',
    at: 1000,
    pending: true,
    failed: true,
    url: 'blob:x',
    blob: {},
    objectUrl: 'blob:y',
    attachments: [{ id: 'f1' }],
  }
  const stored = stripTransient(message)
  assert.equal(stored.pending, undefined)
  assert.equal(stored.failed, undefined)
  assert.equal(stored.url, undefined)
  assert.equal(stored.objectUrl, undefined)
  assert.equal(stored.blob, undefined)
  assert.equal(stored.text, 'hi')
  assert.deepEqual(stored.attachments, [{ id: 'f1' }])
  // 返回新对象，原消息不动
  assert.notEqual(stored, message)
  assert.equal(message.pending, true)
})

test('stripTransient：非对象原样返回', () => {
  assert.equal(stripTransient(null), null)
  assert.equal(stripTransient('x'), 'x')
})

test('normalizeLoaded：pending 归一为 failed（不会永远发送中）', () => {
  const loaded = normalizeLoaded({ chatId: 'c1', seq: 0, text: 'hi', pending: true })
  assert.equal(loaded.pending, false)
  assert.equal(loaded.failed, true)
})

test('normalizeLoaded：已失败保持，正常消息原样返回', () => {
  const failed = normalizeLoaded({ seq: 0, failed: true })
  assert.equal(failed.failed, true)
  const normal = { seq: 1, text: 'ok' }
  assert.equal(normalizeLoaded(normal), normal)
})

test('组合：乐观发送 → 结算 → 重连回放不重复', () => {
  const list = []
  // 调用方的去重索引：dedupeKey -> 消息
  const index = new Map()
  const hasDuplicate = (key) => index.has(key)
  const local = localMsg('m-1', 1000)
  assert.equal(insertSorted(list, local, { hasDuplicate }), true)
  index.set(dedupeKey(local), local)
  // 发送成功：结算后 dedupeKey 从 c: 变成 s:，索引要跟着换
  const settled = settleOptimistic(list, { clientMsgId: 'm-1', seq: 42, at: 1700000000000 })
  index.delete('c:m-1')
  index.set(dedupeKey(settled), settled)
  // 重连回放：同 seq、服务器 at 略不同 → 只应找到旧那条，不新增
  const replay = { chatId: 'c1', seq: 42, role: 'user', text: 'hi', at: 1700000000123 }
  assert.equal(insertSorted(list, replay, { hasDuplicate }), false)
  assert.equal(findReplayTarget(list, replay), settled)
  assert.equal(nodeKey(settled), 'c:m-1')
  assert.equal(list.length, 1)
})

// ── stripDuplicateMessages：升级 0.7.0 后旧消息重复的清理 ──────────────────
//
// 老版本的 messageKey 把 at 拼进了去重键，服务器回放副本（服务器 at）和本地那条
// （设备 at）因此被当成两条存了下来。清理时按 dedupeKey 分组 + 忽略 at 的内容签名，
// 同一条只留一份；内容不同的（seq 回绕等）绝不误删。

test('stripDuplicateMessages：完全重复只留第一条', () => {
  const first = serverMsg(7)
  const second = { ...first }
  const { kept, removed } = stripDuplicateMessages([first, second])
  assert.equal(removed, 1)
  assert.equal(kept.length, 1)
  assert.equal(kept[0], first)
})

test('stripDuplicateMessages：at 不同但内容相同 → 清掉（老版本重复的来源）', () => {
  const localCopy = { chatId: 'c1', seq: 42, role: 'user', text: 'hi', at: 1700000000000 }
  const replayCopy = { chatId: 'c1', seq: 42, role: 'user', text: 'hi', at: 1700000000123 }
  // 同一个 dedupeKey（seq 优先，不含 at）
  assert.equal(dedupeKey(localCopy), dedupeKey(replayCopy))
  const { kept, removed } = stripDuplicateMessages([localCopy, replayCopy])
  assert.equal(removed, 1)
  assert.deepEqual(kept, [localCopy])
})

test('stripDuplicateMessages：三条完全重复只留第一条', () => {
  const message = serverMsg(9)
  const { kept, removed } = stripDuplicateMessages([message, { ...message }, { ...message }])
  assert.equal(removed, 2)
  assert.equal(kept.length, 1)
  assert.equal(kept[0], message)
})

test('stripDuplicateMessages：同 dedupeKey 但内容不同 → 都保留（seq 回绕）', () => {
  const oldMessage = { chatId: 'c1', seq: 7, role: 'agent', text: '旧消息', at: 7000 }
  const newMessage = { chatId: 'c1', seq: 7, role: 'agent', text: '新消息', at: 1700000000000 }
  assert.equal(dedupeKey(oldMessage), dedupeKey(newMessage))
  const { kept, removed } = stripDuplicateMessages([oldMessage, newMessage])
  assert.equal(removed, 0)
  assert.deepEqual(kept, [oldMessage, newMessage])
})

test('stripDuplicateMessages：附件不同 → 不误删', () => {
  const base = {
    chatId: 'c1',
    seq: 9,
    role: 'user',
    text: '',
    at: 1000,
    attachments: [{ id: 'f1', name: 'a.png', size: 10, mime: 'image/png' }],
  }
  const otherId = { ...base, attachments: [{ id: 'f2', name: 'a.png', size: 10, mime: 'image/png' }] }
  const otherName = { ...base, attachments: [{ id: 'f1', name: 'b.png', size: 10, mime: 'image/png' }] }
  const same = { ...base, attachments: [{ id: 'f1', name: 'a.png', size: 10, mime: 'image/png' }] }
  const { kept, removed } = stripDuplicateMessages([base, otherId, otherName, same])
  assert.equal(removed, 1)
  assert.equal(kept.length, 3)
})

test('stripDuplicateMessages：sender / mentions 不同 → 不误删', () => {
  const base = {
    chatId: 'g1',
    seq: 3,
    role: 'user',
    text: '@某人 看下',
    at: 1000,
    sender: { type: 'account', id: 'u2', name: '别人' },
    mentions: ['u3'],
  }
  const otherSenderName = { ...base, sender: { ...base.sender, name: '别人（改名）' } }
  const otherMentions = { ...base, mentions: ['u4'] }
  const same = { ...base, sender: { ...base.sender }, mentions: ['u3'] }
  const { kept, removed } = stripDuplicateMessages([base, otherSenderName, otherMentions, same])
  assert.equal(removed, 1)
  assert.equal(kept.length, 3)
})

test('stripDuplicateMessages：pending / failed / at 不参与签名', () => {
  // 同一条乐观消息被写过两次：一次是"发送中"，一次是"发送失败"，at 也差一点
  const sending = { ...localMsg('m-5', 1000) }
  const failed = { ...localMsg('m-5', 1001), pending: false, failed: true }
  assert.equal(dedupeKey(sending), dedupeKey(failed))
  const { kept, removed } = stripDuplicateMessages([sending, failed])
  assert.equal(removed, 1)
  assert.equal(kept.length, 1)
})

test('stripDuplicateMessages：没有 seq/clientMsgId 的旧消息按 fallback 键清理', () => {
  const legacy = { chatId: 'c1', role: 'agent', text: '很久以前', at: 5000 }
  const legacyCopy = { ...legacy }
  assert.equal(dedupeKey(legacy), 'f:c1|5000|很久以前')
  const { kept, removed } = stripDuplicateMessages([legacy, legacyCopy])
  assert.equal(removed, 1)
  assert.equal(kept.length, 1)
})

test('stripDuplicateMessages：fallback 键相同但正文不同 → 都保留', () => {
  // 文本前缀只取 40 字：前 40 字相同会落进同一 fallback key，但内容不同不能删
  const longA = { chatId: 'c1', role: 'agent', text: 'x'.repeat(40) + 'A', at: 5000 }
  const longB = { chatId: 'c1', role: 'agent', text: 'x'.repeat(40) + 'B', at: 5000 }
  assert.equal(dedupeKey(longA), dedupeKey(longB))
  const { kept, removed } = stripDuplicateMessages([longA, longB])
  assert.equal(removed, 0)
  assert.equal(kept.length, 2)
})

test('stripDuplicateMessages：不同会话的同 seq 同内容不互相删', () => {
  const inC1 = { chatId: 'c1', seq: 5, role: 'agent', text: 'hi', at: 1000 }
  const inC2 = { chatId: 'c2', seq: 5, role: 'agent', text: 'hi', at: 1000 }
  const { kept, removed } = stripDuplicateMessages([inC1, inC2])
  assert.equal(removed, 0)
  assert.equal(kept.length, 2)
})

test('stripDuplicateMessages：空数组 / 非法输入不炸', () => {
  assert.deepEqual(stripDuplicateMessages([]), { kept: [], removed: 0 })
  assert.deepEqual(stripDuplicateMessages(null), { kept: [], removed: 0 })
  assert.deepEqual(stripDuplicateMessages(undefined), { kept: [], removed: 0 })
  assert.deepEqual(stripDuplicateMessages('x'), { kept: [], removed: 0 })
})

test('stripDuplicateMessages：不改入参数组和元素引用，非对象条目原样保留', () => {
  const first = serverMsg(1)
  const duplicate = { ...first }
  const list = [first, duplicate, null]
  const { kept, removed } = stripDuplicateMessages(list)
  assert.equal(removed, 1)
  // 入参数组没被改：长度、顺序、元素引用都不变
  assert.equal(list.length, 3)
  assert.equal(list[0], first)
  assert.equal(list[1], duplicate)
  assert.equal(list[2], null)
  // 返回新数组，元素仍是原引用；非对象条目原样保留
  assert.notEqual(kept, list)
  assert.equal(kept.length, 2)
  assert.equal(kept[0], first)
  assert.equal(kept[1], null)
})
