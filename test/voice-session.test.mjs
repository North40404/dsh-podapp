// 录音会话状态机的单元测试：node --test test/voice-session.test.mjs
//
// 不依赖真实麦克风：startRecording / isVoiceSupported 全部注入 fake，
// 60 秒自动停用手动触发 fake 的 onAutoStop（不靠真实等 60 秒）。
import assert from 'node:assert/strict'
import test from 'node:test'

import { createVoiceSession } from '../web/build/voice/voice-session.js'

const IDLE = { recording: false, busy: false, startedAt: 0, chatId: '' }

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** 假起录：返回一个可 stop/cancel 的句柄；deferredStart=true 时模拟权限框等待。 */
function makeFake({ deferredStart = false, durationMs = 800, error = null } = {}) {
  const calls = { start: 0, stop: 0, cancel: 0, options: [] }
  const handle = {
    state: 'recording',
    stop() {
      calls.stop += 1
      handle.state = 'stopped'
      return Promise.resolve({
        blob: new Blob(['fake-voice'], { type: 'audio/webm' }),
        mime: 'audio/webm',
        durationMs,
      })
    },
    cancel() {
      calls.cancel += 1
      handle.state = 'canceled'
    },
  }

  let gate = null
  const startRecording = (options) => {
    calls.start += 1
    calls.options.push(options)
    if (error) return Promise.reject(error)
    if (deferredStart) {
      gate = deferred()
      return gate.promise.then(() => handle)
    }
    return Promise.resolve(handle)
  }

  return {
    startRecording,
    handle,
    calls,
    resolve: () => gate?.resolve(handle),
    reject: (reason) => gate?.reject(reason),
  }
}

/** 建 session，记录所有回调的顺序。 */
function setup({ fake = makeFake(), sessionOptions = {} } = {}) {
  const events = { states: [], pending: [], statuses: [], ticks: [], log: [] }
  const session = createVoiceSession({
    isVoiceSupported: () => true,
    startRecording: fake.startRecording,
    MAX_DURATION_MS: 60000,
    onStateChange: (state) => {
      events.states.push(state)
      events.log.push({ type: 'state', state })
    },
    onPendingVoice: (chatId, voice) => {
      events.pending.push({ chatId, voice })
      events.log.push({ type: 'pending', chatId, voice })
    },
    onStatus: (text) => {
      events.statuses.push(text)
      events.log.push({ type: 'status', text })
    },
    onTick: (ms) => {
      events.ticks.push(ms)
      events.log.push({ type: 'tick', ms })
    },
    ...sessionOptions,
  })
  return { session, fake, events }
}

test('初始状态：idle', () => {
  const { session } = setup()
  assert.deepEqual(session.getState(), IDLE)
})

test('start 在同步栈内调用 startRecording（不插入 await），并传 maxMs', async () => {
  const fake = makeFake()
  const { session } = setup({ fake })

  const pending = session.start('c1')
  // 关键：还没 await 返回，起录已经同步发生了（Safari/iOS 手势要求）
  assert.equal(fake.calls.start, 1, 'startRecording 必须在点击同步栈里被调用')
  assert.equal(fake.calls.options[0].maxMs, 60000)
  assert.equal(typeof fake.calls.options[0].onAutoStop, 'function')

  await pending
  const state = session.getState()
  assert.equal(state.recording, true)
  assert.equal(state.busy, false)
  assert.equal(state.chatId, 'c1')
  assert.ok(state.startedAt > 0)
})

test('toggle：开始 → 结束，待发语音归记录时的 chatId', async () => {
  const { session, fake, events } = setup()

  await session.toggle('c1')
  assert.equal(session.getState().recording, true)

  await session.toggle('c1')
  assert.deepEqual(session.getState(), IDLE)

  assert.equal(fake.calls.stop, 1)
  assert.equal(events.pending.length, 1)
  const { chatId, voice } = events.pending[0]
  assert.equal(chatId, 'c1')
  assert.deepEqual(Object.keys(voice).sort(), ['blob', 'durationMs', 'mime'])
  assert.equal(voice.mime, 'audio/webm')
  assert.equal(voice.durationMs, 800)
  assert.ok(voice.blob.size > 0)
})

test('stop 幂等：并发调用返回同一个 Promise，只停一次', async () => {
  const { session, fake, events } = setup()
  await session.start('c1')

  const first = session.stop()
  const second = session.stop()
  assert.equal(first, second)

  await first
  assert.equal(fake.calls.stop, 1)
  assert.equal(events.pending.length, 1)
  assert.deepEqual(session.getState(), IDLE)

  // 已经结束后再 stop 也不报错、不重复生成
  await session.stop()
  assert.equal(fake.calls.stop, 1)
  assert.equal(events.pending.length, 1)
})

test('stop({cancel:true})：丢弃数据、释放麦克风、不生成待发语音', async () => {
  const { session, fake, events } = setup()
  await session.start('c1')

  await session.stop({ cancel: true })

  assert.equal(fake.calls.cancel, 1)
  assert.equal(fake.calls.stop, 0)
  assert.equal(events.pending.length, 0)
  assert.deepEqual(session.getState(), IDLE)
})

test('cancelAll：释放已拿到句柄的录音', async () => {
  const { session, fake, events } = setup()
  await session.start('c1')

  const state = session.cancelAll()

  assert.equal(fake.calls.cancel, 1)
  assert.equal(events.pending.length, 0)
  assert.deepEqual(state, IDLE)
  assert.deepEqual(session.getState(), IDLE)
})

test('cancelAll 在等权限期间：句柄一到位就 cancel，不生成 pending', async () => {
  const fake = makeFake({ deferredStart: true })
  const { session, events } = setup({ fake })

  const pending = session.start('c1')
  const during = session.getState()
  assert.equal(during.recording, true)
  assert.equal(during.busy, true)

  session.cancelAll()
  assert.deepEqual(session.getState(), IDLE)

  fake.resolve()
  await pending
  await flush()

  assert.equal(fake.calls.cancel, 1, '权限回来后必须立刻释放麦克风')
  assert.equal(fake.calls.stop, 0)
  assert.equal(events.pending.length, 0)
})

test('60 秒自动停：onAutoStop → stop → 提示 → pending，只处理一次', async () => {
  const { session, fake, events } = setup()
  await session.start('c1')

  const options = fake.calls.options[0]
  options.onAutoStop()
  options.onAutoStop() // 重复回调也不该二次收尾
  await flush()

  assert.equal(fake.calls.stop, 1)
  assert.equal(events.pending.length, 1)
  assert.equal(events.pending[0].chatId, 'c1')
  assert.deepEqual(events.statuses, ['录音到 60 秒上限，已自动结束'])
  assert.deepEqual(session.getState(), IDLE)

  // 顺序：先提示“到上限了”，再把待发语音交给 UI（契约第 7 节）
  const types = events.log.map((item) => item.type)
  assert.ok(types.indexOf('status') >= 0)
  assert.ok(types.indexOf('status') < types.indexOf('pending'))
})

test('busy 幂等：起录未完成时重复 start/toggle 不会二次起录', async () => {
  const fake = makeFake({ deferredStart: true })
  const { session } = setup({ fake })

  const pending = session.start('c1')
  const second = await session.toggle('c1') // busy → 直接返回快照
  const third = await session.start('c1') // active 已存在 → 直接返回
  assert.equal(fake.calls.start, 1)
  assert.equal(second.recording, true)
  assert.equal(third.recording, true)

  fake.resolve()
  await pending
  assert.equal(session.getState().recording, true)
  assert.equal(session.getState().busy, false)

  await session.stop()
})

test('不支持录音：给提示，不调用 startRecording', async () => {
  const fake = makeFake()
  const { session, events } = setup({
    fake,
    sessionOptions: { isVoiceSupported: () => false },
  })

  const state = await session.start('c1')

  assert.equal(fake.calls.start, 0)
  assert.deepEqual(state, IDLE)
  assert.deepEqual(events.statuses, ['当前环境不支持录音（需要 HTTPS 或 localhost）'])
})

test('权限失败：提示错误信息并回到 idle', async () => {
  const error = new Error('没有麦克风权限')
  error.name = 'NotAllowedError'
  const fake = makeFake({ error })
  const { session, events } = setup({ fake })

  const state = await session.start('c1')

  assert.deepEqual(state, IDLE)
  assert.deepEqual(events.statuses, ['没有麦克风权限'])
  assert.equal(events.pending.length, 0)
})

test('录音太短：丢弃并提示，不生成待发语音', async () => {
  const fake = makeFake({ durationMs: 120 })
  const { session, events } = setup({ fake })

  await session.start('c1')
  await session.stop()

  assert.deepEqual(events.statuses, ['录音太短，已丢弃'])
  assert.equal(events.pending.length, 0)
  assert.deepEqual(session.getState(), IDLE)
})

test('onTick：转发计时；stop 之后不再转发', async () => {
  const { session, fake, events } = setup()
  await session.start('c1')

  const options = fake.calls.options[0]
  options.onTick(123)
  assert.deepEqual(events.ticks, [123])

  await session.stop()
  options.onTick(456)
  assert.deepEqual(events.ticks, [123], '收尾后模块的 tick 不应再进 UI')
})

test('不同会话各自归属：A 录的归 A，B 录的归 B', async () => {
  const { session, events } = setup()

  await session.start('chatA')
  await session.stop()
  await session.start('chatB')
  await session.stop()

  assert.deepEqual(events.pending.map((item) => item.chatId), ['chatA', 'chatB'])
})

test('状态快照顺序：starting(busy) → recording → stopping → idle', async () => {
  const { session, events } = setup()

  await session.start('c1')
  await session.stop()

  const states = events.states.map((state) => `${state.recording}/${state.busy}`)
  assert.deepEqual(states, ['true/true', 'true/false', 'false/true', 'false/false'])
})

test('restorePending：重新发出待发语音事件；null 表示清空', () => {
  const { session, events } = setup()
  const voice = { blob: new Blob(['x']), mime: 'audio/webm', durationMs: 1000, url: 'blob:fake' }

  const restored = session.restorePending('c9', voice)
  assert.equal(restored, voice)
  assert.equal(events.pending.length, 1)
  assert.equal(events.pending[0].chatId, 'c9')
  assert.equal(events.pending[0].voice, voice)

  session.restorePending('c9', null)
  assert.equal(events.pending.length, 2)
  assert.equal(events.pending[1].voice, null)
})
