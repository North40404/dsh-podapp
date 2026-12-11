// @ts-nocheck —— TS 迁移 P1 临时标记：本文件只做搬移，P2–P4 分阶段补类型后移除
// 录音模块：只负责"录不录、录多久、录成什么"，不碰 DOM。
//
// 为什么单独一个文件：录音的坑几乎全在边界上——格式协商、60 秒上限、
// 取消后残留的定时器、权限错误被吞掉。这些靠点按钮试不出来，只能拆成
// 独立模块 + 单测（见 test/voice.test.mjs）。
//
// 调用方拿到的是句柄：
//   const handle = await startRecording({ onTick })
//   const { blob, mime, durationMs } = await handle.stop()
//   // 或 handle.cancel() 丢弃，不拿 blob

/** 录音上限：60 秒。语音条再长没意义，也省得误触后一直录。 */
export const MAX_DURATION_MS = 60000

/** onTick 的节流间隔：约 100ms 一次，够 UI 画秒数和波形。 */
const TICK_INTERVAL_MS = 100

/**
 * 格式优先级：
 *   1. webm/opus —— 体积最小，Chrome / Edge / Android WebView 都支持
 *   2. 裸 webm    —— 老一点的 Chromium 不认 codecs 参数
 *   3. mp4        —— Safari / iOS 只认这个
 *   4. ogg/opus   —— Firefox 的备选
 */
const MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg;codecs=opus',
]

function getMediaRecorder() {
  return typeof globalThis.MediaRecorder === 'function' ? globalThis.MediaRecorder : null
}

function getMediaDevices() {
  const navi = globalThis.navigator
  const devices = navi && navi.mediaDevices
  return devices && typeof devices.getUserMedia === 'function' ? devices : null
}

/**
 * 协商一个当前环境支持的格式；都不支持返回 null。
 * 只在调用时读全局对象，方便测试注入 mock。
 */
function negotiateMimeType() {
  const Recorder = getMediaRecorder()
  // isTypeSupported 是所有 MediaRecorder 实现都有的静态方法；缺了就没法协商
  if (!Recorder || typeof Recorder.isTypeSupported !== 'function') return null
  for (const candidate of MIME_CANDIDATES) {
    try {
      if (Recorder.isTypeSupported(candidate)) return candidate
    } catch {
      // 个别实现会对陌生参数抛错，当成"不支持"继续试下一个
    }
  }
  return null
}

function makeError(message, cause) {
  const error = new Error(message)
  if (cause !== undefined) error.cause = cause
  return error
}

/** 把 getUserMedia 的原始错误翻成人能看懂的一句话。 */
function describeStartError(error) {
  switch (error && error.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return '没有麦克风权限'
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return '没有找到麦克风设备'
    case 'NotReadableError':
    case 'TrackStartError':
      return '麦克风被其他程序占用，请关闭通话/录音/语音助手后重试'
    default: {
      const detail = error && error.message ? error.message : String(error)
      return `无法打开麦克风：${detail}`
    }
  }
}

/**
 * 打开麦克风。部分机型/WebView 在默认音频处理参数下会报 NotReadableError，
 * 换成关闭回声消除/降噪/自动增益的约束再试一次；仍失败才把原因抛给用户。
 */
async function openAudioStream(mediaDevices) {
  const attempts = [
    { audio: true },
    {
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    },
  ]
  let lastError = null
  for (const constraints of attempts) {
    try {
      return await mediaDevices.getUserMedia(constraints)
    } catch (error) {
      lastError = error
      const retryable =
        error &&
        ['NotReadableError', 'TrackStartError', 'AbortError'].includes(error.name)
      if (!retryable) break
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
  throw makeError(describeStartError(lastError), lastError)
}

/** 释放麦克风。stop()/cancel() 都必须走这里，否则浏览器会一直亮着录音图标。 */
function stopStream(stream) {
  if (!stream || typeof stream.getTracks !== 'function') return
  for (const track of stream.getTracks()) {
    try {
      track.stop()
    } catch {
      // 已经停了，无所谓
    }
  }
}

function normalizeMaxMs(value) {
  const ms = Math.floor(Number(value))
  if (!Number.isFinite(ms) || ms <= 0) return MAX_DURATION_MS
  // 不允许超过模块承诺的上限：调用方传更大也只录 60 秒
  return Math.min(ms, MAX_DURATION_MS)
}

function unref(timer) {
  // Node 单测里让定时器别把进程钉住；浏览器里 setInterval 返回数字，没有 unref
  if (timer && typeof timer.unref === 'function') timer.unref()
}

/**
 * 当前环境能不能录音。
 *
 * 三个条件缺一不可：有 MediaRecorder、有 getUserMedia、至少一种目标格式被支持。
 * 只查能力，不会碰麦克风（不弹权限框）。
 */
export function isVoiceSupported() {
  return getMediaDevices() !== null && negotiateMimeType() !== null
}

/**
 * 开始录音。
 *
 * @param {{ maxMs?: number, onTick?: (elapsedMs: number) => void, onAutoStop?: () => void }} [options]
 *   maxMs      最长录制时间（毫秒），自动封顶 MAX_DURATION_MS；非法值回落到 60000。
 *   onTick     录音期间约每 100ms 回调一次已录时长；stop()/cancel() 之后不再回调。
 *   onAutoStop 到 maxMs 上限自动停时调用一次，且在 stop() 之前；手动停不会触发。
 * @returns {Promise<{
 *   stop: () => Promise<{ blob: Blob, mime: string, durationMs: number } | null>,
 *   cancel: () => void,
 *   readonly state: 'recording' | 'stopping' | 'stopped' | 'canceled',
 * }>}
 *   stop() 幂等：重复调用返回同一个 Promise，不会重复收尾；cancel() 之后再 stop()
 *   解析为 null（数据已丢弃）。浏览器自己停掉（麦克风被系统收回）时也会完成收尾，
 *   之后调 stop() 仍能拿到那段录音。
 * @throws {Error} 环境不支持、没有权限、没有设备、被占用等情况，消息可直接给用户看。
 */
export async function startRecording({ maxMs = MAX_DURATION_MS, onTick, onAutoStop } = {}) {
  const Recorder = getMediaRecorder()
  const mediaDevices = getMediaDevices()
  const mime = negotiateMimeType()
  if (!Recorder || !mediaDevices || !mime) {
    throw makeError('当前环境不支持录音（缺少 MediaRecorder / getUserMedia 或音频格式）')
  }

  const stream = await openAudioStream(mediaDevices)

  const startedAt = Date.now()
  const limitMs = normalizeMaxMs(maxMs)
  const chunks = []

  let recorder
  try {
    recorder = new Recorder(stream, { mimeType: mime })
  } catch (error) {
    stopStream(stream)
    throw makeError(`无法启动录音：${error && error.message ? error.message : String(error)}`, error)
  }

  /** recording → stopping → stopped / canceled */
  let phase = 'recording'
  let canceled = false
  let settled = false
  let stopPromise = null
  let resolveStop = null
  let finalResult = null
  let tickTimer = null
  let autoStopTimer = null
  /** 到上限只播报一次；手动停/取消后即使回调已排队也不能再报 */
  let autoStopNotified = false
  const trackedTracks = []

  function stopTimers() {
    if (tickTimer !== null) {
      clearInterval(tickTimer)
      tickTimer = null
    }
    if (autoStopTimer !== null) {
      clearTimeout(autoStopTimer)
      autoStopTimer = null
    }
  }

  function detachTrackEnd() {
    for (const track of trackedTracks) {
      try {
        track.removeEventListener('ended', onTrackEnded)
      } catch {
        // 没有事件接口，忽略
      }
    }
    trackedTracks.length = 0
  }

  /**
   * 唯一收尾入口：只跑一次。
   * 由 recorder 的 `stop` 事件驱动——不管是自己调的 stop() 还是浏览器自己停的，
   * 事件都在最后的 dataavailable 之后触发，所以这里拿到的数据是完整的。
   */
  function finalize() {
    if (settled) return
    settled = true
    stopTimers()
    phase = canceled ? 'canceled' : 'stopped'
    detachTrackEnd()
    try {
      recorder.removeEventListener('dataavailable', onData)
      recorder.removeEventListener('stop', finalize)
    } catch {
      // 有些实现没有 removeEventListener，无害
    }
    stopStream(stream)

    if (!canceled) {
      const type = recorder.mimeType || mime
      finalResult = {
        blob: new Blob(chunks, { type }),
        mime: type,
        // 不用 audio.duration：录制中的 blob 还没法解码
        durationMs: Math.max(0, Date.now() - startedAt),
      }
    }
    // 数据丢弃（cancel）时 resolveStop 拿到 null
    if (resolveStop) resolveStop(finalResult)
  }

  function onData(event) {
    if (settled) return
    const data = event && event.data
    if (data) chunks.push(data)
  }

  /** 系统层面把麦克风收走了（拔耳机 / 权限被撤销）：走正常收尾，别让 UI 干等。 */
  function onTrackEnded() {
    if (phase === 'recording') stop()
  }

  recorder.addEventListener('dataavailable', onData)
  // 一开始就挂上：浏览器自己停的时候也要能收尾
  recorder.addEventListener('stop', finalize)

  if (typeof stream.getTracks === 'function') {
    for (const track of stream.getTracks()) {
      if (typeof track.addEventListener !== 'function') continue
      try {
        track.addEventListener('ended', onTrackEnded)
        trackedTracks.push(track)
      } catch {
        // 没有事件接口，忽略
      }
    }
  }

  function stop() {
    if (stopPromise) return stopPromise
    if (settled) {
      // 已经收尾（浏览器自己停的，或之前取消过）
      stopPromise = Promise.resolve(canceled ? null : finalResult)
      return stopPromise
    }
    stopPromise = new Promise((resolve) => {
      resolveStop = resolve
    })
    phase = 'stopping'
    stopTimers()
    if (recorder.state !== 'inactive') {
      try {
        recorder.stop()
      } catch (error) {
        // 极少数实现会在 stop() 里抛错；已经录到的数据不能跟着丢
        console.warn('[voice] MediaRecorder.stop() 失败：', error)
        finalize()
      }
    }
    // state 已经是 inactive：浏览器自己停了，stop 事件马上会来，等它收尾即可
    return stopPromise
  }

  function cancel() {
    if (settled) {
      stopStream(stream)
      return
    }
    canceled = true
    settled = true
    phase = 'canceled'
    chunks.length = 0
    stopTimers()
    detachTrackEnd()
    try {
      recorder.removeEventListener('dataavailable', onData)
      recorder.removeEventListener('stop', finalize)
    } catch {
      // 忽略
    }
    try {
      if (recorder.state !== 'inactive') recorder.stop()
    } catch {
      // 已经停了
    }
    stopStream(stream)
    if (resolveStop) resolveStop(null)
  }

  /**
   * 到 maxMs 上限：先通知 UI（只一次），再走正常 stop()。
   * 手动 stop()/cancel() 会清掉定时器；即使这个回调已经被排进任务队列，
   * 下面的 state 检查也会拦住，避免“手动停了还报自动停”。
   */
  function fireAutoStop() {
    autoStopTimer = null
    if (settled || stopPromise || phase !== 'recording') return
    if (autoStopNotified) return
    autoStopNotified = true
    if (typeof onAutoStop === 'function') {
      try {
        onAutoStop()
      } catch {
        // UI 回调里的异常不能影响收尾
      }
    }
    stop()
  }

  try {
    recorder.start()
  } catch (error) {
    settled = true
    phase = 'stopped'
    detachTrackEnd()
    try {
      recorder.removeEventListener('dataavailable', onData)
      recorder.removeEventListener('stop', finalize)
    } catch {
      // 忽略
    }
    stopStream(stream)
    throw makeError(`无法开始录音：${error && error.message ? error.message : String(error)}`, error)
  }

  if (typeof onTick === 'function') {
    tickTimer = setInterval(() => {
      if (phase !== 'recording') return
      try {
        onTick(Math.max(0, Date.now() - startedAt))
      } catch {
        // UI 回调里的异常不该把录音搅黄
      }
    }, TICK_INTERVAL_MS)
    unref(tickTimer)
  }

  autoStopTimer = setTimeout(fireAutoStop, limitMs)
  unref(autoStopTimer)

  return {
    stop,
    cancel,
    get state() {
      return phase
    },
  }
}
