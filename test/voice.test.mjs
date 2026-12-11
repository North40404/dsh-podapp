// 录音模块的单元测试：node --test test/voice.test.mjs
//
// 浏览器 API（MediaRecorder / getUserMedia）在 Node 里不存在，这里用最小的假实现
// 注入 globalThis——只模拟模块真正用到的那几个面（start/stop/事件/state/轨道）。
import assert from 'node:assert/strict'
import test from 'node:test'

import { MAX_DURATION_MS, isVoiceSupported, startRecording } from '../web/build/voice/voice.js'

const MIME_PRIORITY = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg;codecs=opus',
]

const ORIGINAL_MEDIA_RECORDER = Object.getOwnPropertyDescriptor(globalThis, 'MediaRecorder')
const ORIGINAL_NAVIGATOR = Object.getOwnPropertyDescriptor(globalThis, 'navigator')

function restoreGlobals() {
  if (ORIGINAL_MEDIA_RECORDER) {
    Object.defineProperty(globalThis, 'MediaRecorder', ORIGINAL_MEDIA_RECORDER)
  } else {
    delete globalThis.MediaRecorder
  }
  if (ORIGINAL_NAVIGATOR) {
    Object.defineProperty(globalThis, 'navigator', ORIGINAL_NAVIGATOR)
  } else {
    delete globalThis.navigator
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function makeTrack() {
  const listeners = new Map()
  return {
    stopped: false,
    stop() {
      this.stopped = true
    },
    addEventListener(type, listener) {
      const set = listeners.get(type) ?? new Set()
      set.add(listener)
      listeners.set(type, set)
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener)
    },
    emit(type) {
      for (const listener of [...(listeners.get(type) ?? [])]) listener({ type })
    },
  }
}

function makeStream() {
  const track = makeTrack()
  return { track, getTracks: () => [track] }
}

function installNavigator(getUserMedia) {
  Object.defineProperty(globalThis, 'navigator', {
    value: { mediaDevices: { getUserMedia } },
    configurable: true,
    writable: true,
  })
}

/**
 * 装一个假 MediaRecorder。
 * - supported：isTypeSupported 认哪些格式
 * - recorderMimeType：非 null 时强行改写 recorder.mimeType（模拟实现改口）
 */
function installRecorder({ supported = MIME_PRIORITY, recorderMimeType = null } = {}) {
  const instances = []

  class FakeMediaRecorder {
    static isTypeSupported(type) {
      return supported.includes(type)
    }

    constructor(stream, options = {}) {
      this.stream = stream
      this.options = options
      this.state = 'inactive'
      this.mimeType = recorderMimeType === null ? options.mimeType ?? '' : recorderMimeType
      this.listeners = new Map()
      instances.push(this)
    }

    addEventListener(type, listener, options = {}) {
      const list = this.listeners.get(type) ?? []
      list.push({ listener, once: Boolean(options && options.once) })
      this.listeners.set(type, list)
    }

    removeEventListener(type, listener) {
      const list = this.listeners.get(type) ?? []
      this.listeners.set(
        type,
        list.filter((entry) => entry.listener !== listener),
      )
    }

    emit(type, event = {}) {
      for (const entry of [...(this.listeners.get(type) ?? [])]) {
        if (entry.once) this.removeEventListener(type, entry.listener)
        entry.listener(event)
      }
    }

    start() {
      if (this.state !== 'inactive') throw new Error('InvalidStateError: already started')
      this.state = 'recording'
    }

    stop() {
      if (this.state === 'inactive') throw new Error('InvalidStateError: not recording')
      this.state = 'inactive'
      // 浏览器在 stop() 之后异步发最后一块数据和 stop 事件，用微任务还原这个顺序
      queueMicrotask(() => {
        this.emit('dataavailable', {
          data: new Blob(['fake-audio-chunk'], { type: this.mimeType || 'audio/webm' }),
        })
        this.emit('stop', {})
      })
    }
  }

  Object.defineProperty(globalThis, 'MediaRecorder', {
    value: FakeMediaRecorder,
    configurable: true,
    writable: true,
  })

  return { FakeMediaRecorder, instances }
}

/** 装齐整套环境；返回 stream / instances 供断言。 */
function installEnv({ supported = MIME_PRIORITY, recorderMimeType = null, getUserMedia } = {}) {
  const stream = makeStream()
  const recorderEnv = installRecorder({ supported, recorderMimeType })
  installNavigator(getUserMedia ?? (async () => stream))
  return { stream, ...recorderEnv }
}

test('isVoiceSupported：没有 MediaRecorder 时为 false', (t) => {
  t.after(restoreGlobals)
  delete globalThis.MediaRecorder
  installNavigator(async () => makeStream())
  assert.equal(isVoiceSupported(), false)
})

test('isVoiceSupported：没有 getUserMedia 时为 false', (t) => {
  t.after(restoreGlobals)
  installRecorder()
  Object.defineProperty(globalThis, 'navigator', {
    value: { mediaDevices: {} },
    configurable: true,
    writable: true,
  })
  assert.equal(isVoiceSupported(), false)
})

test('isVoiceSupported：没有任何支持的音频格式时为 false', (t) => {
  t.after(restoreGlobals)
  installEnv({ supported: [] })
  assert.equal(isVoiceSupported(), false)
})

test('isVoiceSupported：环境齐全且支持 webm 时为 true', (t) => {
  t.after(restoreGlobals)
  installEnv()
  assert.equal(isVoiceSupported(), true)
})

test('MAX_DURATION_MS 是 60 秒', () => {
  assert.equal(MAX_DURATION_MS, 60000)
})

test('录音 → stop：返回 blob / mime / durationMs，并释放麦克风', async (t) => {
  t.after(restoreGlobals)
  const env = installEnv()

  const handle = await startRecording({ maxMs: 5000 })
  assert.equal(handle.state, 'recording')
  await sleep(20)

  const result = await handle.stop()
  assert.equal(handle.state, 'stopped')
  assert.ok(result)
  assert.deepEqual(Object.keys(result).sort(), ['blob', 'durationMs', 'mime'])
  assert.equal(result.mime, 'audio/webm;codecs=opus')
  assert.equal(result.blob.type, 'audio/webm;codecs=opus')
  assert.ok(result.blob.size > 0, 'blob 应该非空')
  assert.ok(result.durationMs > 0, '时长应该大于 0')
  assert.equal(env.stream.track.stopped, true, '轨道必须被 stop')
})

test('stop 幂等：重复调用返回同一个 Promise 和同一份结果', async (t) => {
  t.after(restoreGlobals)
  installEnv()

  const handle = await startRecording({ maxMs: 5000 })
  await sleep(10)
  const first = handle.stop()
  const second = handle.stop()
  assert.equal(first, second)

  const [a, b] = await Promise.all([first, second])
  assert.equal(a, b)
  assert.ok(a.blob.size > 0)
})

test('stop 之后不再回调 onTick', async (t) => {
  t.after(restoreGlobals)
  installEnv()

  const ticks = []
  const handle = await startRecording({ maxMs: 5000, onTick: (ms) => ticks.push(ms) })
  await sleep(130)
  assert.ok(ticks.length >= 1, '录音期间应该有 tick')

  await handle.stop()
  const frozen = ticks.length
  await sleep(200)
  assert.equal(ticks.length, frozen, 'stop 之后不该再有 tick')
})

test('onTick 收到递增的已录时长', async (t) => {
  t.after(restoreGlobals)
  installEnv()

  const ticks = []
  const handle = await startRecording({ maxMs: 5000, onTick: (ms) => ticks.push(ms) })
  await sleep(250)
  await handle.stop()

  assert.ok(ticks.length >= 2)
  for (let i = 1; i < ticks.length; i += 1) {
    assert.ok(ticks[i] >= ticks[i - 1], 'elapsed 不应倒退')
  }
  assert.ok(ticks[0] < 1000, '第一次 tick 应该接近 100ms，不该等很久')
})

test('到 maxMs 自动停：50ms 后自己收尾、释放麦克风，结果仍可取', async (t) => {
  t.after(restoreGlobals)
  const env = installEnv()

  const handle = await startRecording({ maxMs: 50 })
  assert.equal(handle.state, 'recording')
  await sleep(180)

  assert.equal(handle.state, 'stopped', '到点应自动停')
  assert.equal(env.stream.track.stopped, true)

  const result = await handle.stop()
  assert.ok(result.blob.size > 0)
  assert.ok(result.durationMs >= 40, `录了约 50ms，实际 ${result.durationMs}ms`)
  assert.ok(result.durationMs < 2000)
})

test('自动停前调用 onAutoStop：只一次，且发生在 stop() 之前', async (t) => {
  t.after(restoreGlobals)
  const env = installEnv()

  let calls = 0
  let stateAtCall = ''
  let handle = null
  handle = await startRecording({
    maxMs: 50,
    onAutoStop: () => {
      calls += 1
      stateAtCall = handle.state
    },
  })
  await sleep(180)

  assert.equal(calls, 1, 'onAutoStop 只该调一次')
  assert.equal(stateAtCall, 'recording', '回调发生在 stop() 之前，句柄还是 recording')
  assert.equal(handle.state, 'stopped')
  const result = await handle.stop()
  assert.ok(result.blob.size > 0)
  assert.equal(env.stream.track.stopped, true)
})

test('手动 stop 早于上限：不调用 onAutoStop', async (t) => {
  t.after(restoreGlobals)
  installEnv()

  let calls = 0
  const handle = await startRecording({ maxMs: 5000, onAutoStop: () => { calls += 1 } })
  await sleep(20)
  await handle.stop()
  await sleep(150)

  assert.equal(calls, 0, '手动结束后不该再报自动停')
})

test('onAutoStop 抛错不影响自动收尾', async (t) => {
  t.after(restoreGlobals)
  const env = installEnv()

  const handle = await startRecording({
    maxMs: 50,
    onAutoStop: () => {
      throw new Error('boom')
    },
  })
  await sleep(180)

  assert.equal(handle.state, 'stopped')
  const result = await handle.stop()
  assert.ok(result && result.blob.size > 0)
  assert.equal(env.stream.track.stopped, true)
})

test('cancel：丢弃数据、释放麦克风、之后不再 onTick', async (t) => {
  t.after(restoreGlobals)
  const env = installEnv()

  const ticks = []
  const handle = await startRecording({ maxMs: 5000, onTick: (ms) => ticks.push(ms) })
  await sleep(130)
  assert.ok(ticks.length >= 1)

  handle.cancel()
  assert.equal(handle.state, 'canceled')
  assert.equal(env.stream.track.stopped, true, 'cancel 必须立刻放掉麦克风')

  const frozen = ticks.length
  await sleep(200)
  assert.equal(ticks.length, frozen, 'cancel 之后不该再有 tick')

  assert.equal(await handle.stop(), null, 'cancel 后不该再产出 blob')
})

test('浏览器自己停掉（轨道 ended）也能收尾，之后 stop() 仍拿到录音', async (t) => {
  t.after(restoreGlobals)
  const env = installEnv()

  const handle = await startRecording({ maxMs: 5000 })
  await sleep(20)
  env.instances[0].stop() // 模拟浏览器内部把 recorder 停了
  await sleep(20)

  assert.equal(handle.state, 'stopped')
  const result = await handle.stop()
  assert.ok(result)
  assert.ok(result.blob.size > 0)
  assert.equal(env.stream.track.stopped, true)
})

test('格式协商：全支持时选 webm;codecs=opus', async (t) => {
  t.after(restoreGlobals)
  const env = installEnv({ supported: MIME_PRIORITY })

  const handle = await startRecording({ maxMs: 5000 })
  await sleep(10)
  const result = await handle.stop()

  assert.equal(env.instances[0].options.mimeType, 'audio/webm;codecs=opus')
  assert.equal(result.mime, 'audio/webm;codecs=opus')
})

test('格式协商：只支持 audio/mp4 时选 mp4（Safari/iOS 路径）', async (t) => {
  t.after(restoreGlobals)
  const env = installEnv({ supported: ['audio/mp4'] })

  const handle = await startRecording({ maxMs: 5000 })
  await sleep(10)
  const result = await handle.stop()

  assert.equal(env.instances[0].options.mimeType, 'audio/mp4')
  assert.equal(result.mime, 'audio/mp4')
  assert.equal(result.blob.type, 'audio/mp4')
})

test('格式协商：webm 优先于 mp4，ogg 兜底', async (t) => {
  t.after(restoreGlobals)
  const env = installEnv({ supported: ['audio/ogg;codecs=opus'] })
  const handle = await startRecording({ maxMs: 5000 })
  await sleep(10)
  const result = await handle.stop()
  assert.equal(env.instances[0].options.mimeType, 'audio/ogg;codecs=opus')
  assert.equal(result.mime, 'audio/ogg;codecs=opus')
})

test('mime 优先用 recorder.mimeType（实现可能改写协商值）', async (t) => {
  t.after(restoreGlobals)
  installEnv({ supported: ['audio/mp4'], recorderMimeType: 'audio/mp4;codecs=mp4a.40.2' })

  const handle = await startRecording({ maxMs: 5000 })
  await sleep(10)
  const result = await handle.stop()

  assert.equal(result.mime, 'audio/mp4;codecs=mp4a.40.2')
  assert.equal(result.blob.type, 'audio/mp4;codecs=mp4a.40.2')
})

test('recorder.mimeType 为空时回落到协商结果', async (t) => {
  t.after(restoreGlobals)
  installEnv({ supported: ['audio/webm'], recorderMimeType: '' })

  const handle = await startRecording({ maxMs: 5000 })
  await sleep(10)
  const result = await handle.stop()

  assert.equal(result.mime, 'audio/webm')
})

test('权限被拒：NotAllowedError 抛"没有麦克风权限"', async (t) => {
  t.after(restoreGlobals)
  installRecorder()
  installNavigator(async () => {
    const error = new Error('Permission denied')
    error.name = 'NotAllowedError'
    throw error
  })

  await assert.rejects(startRecording(), (error) => {
    assert.equal(error.message, '没有麦克风权限')
    assert.equal(error.cause && error.cause.name, 'NotAllowedError')
    return true
  })
})

test('没有麦克风设备：NotFoundError 给出清晰提示', async (t) => {
  t.after(restoreGlobals)
  installRecorder()
  installNavigator(async () => {
    const error = new Error('Requested device not found')
    error.name = 'NotFoundError'
    throw error
  })

  await assert.rejects(startRecording(), /没有找到麦克风设备/)
})

test('不支持的环境：startRecording 抛清晰错误，且不去要麦克风', async (t) => {
  t.after(restoreGlobals)
  delete globalThis.MediaRecorder
  let called = false
  installNavigator(async () => {
    called = true
    return makeStream()
  })

  await assert.rejects(startRecording(), /不支持录音/)
  assert.equal(called, false, '不支持时不该弹权限框')
})
