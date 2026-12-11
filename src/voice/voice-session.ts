// @ts-nocheck —— TS 迁移 P1 临时标记：本文件只做搬移，P2–P4 分阶段补类型后移除
// 录音会话：录音引擎（voice.mjs）和聊天页之间的一层状态机。
//
// 为什么需要这一层：聊天页改成持久 DOM 后，录音状态不能再挂在 render() 的闭包里；
// 而 voice.mjs 只负责一次录音的句柄，不知道 chatId、busy、待发语音归哪个会话。
// 这一层负责：
//   - 模块级状态（getState 推快照给 UI，不碰 DOM）；
//   - start 时记住 chatId，stop 后待发语音归该 chatId；
//   - 60 秒自动停 → 正常收尾 + 提示；
//   - 切会话 / 退出登录 / 清空本机时 cancelAll() 释放麦克风。
//
// app.js 里应该只创建一次（模块级单例）：
//   const voiceSession = createVoiceSession({ onStateChange, onPendingVoice, onStatus })
//
// 所有依赖都可注入，单测不需要真实麦克风（见 test/voice-session.test.mjs）。

import {
  MAX_DURATION_MS as DEFAULT_MAX_DURATION_MS,
  isVoiceSupported as defaultIsVoiceSupported,
  startRecording as defaultStartRecording,
} from './voice.js'

/** 太短的录音多半是误触；沿用旧 app.js 的 500ms 阈值。 */
const MIN_DURATION_MS = 500

/** 没有任何录音会话 / 收尾完成时的快照。 */
const IDLE_STATE = Object.freeze({ recording: false, busy: false, startedAt: 0, chatId: '' })

function snapshot(state) {
  return {
    recording: state.recording,
    busy: state.busy,
    startedAt: state.startedAt,
    chatId: state.chatId,
  }
}

function sameState(a, b) {
  return (
    a.recording === b.recording &&
    a.busy === b.busy &&
    a.startedAt === b.startedAt &&
    a.chatId === b.chatId
  )
}

function messageOf(error, fallback = '录音失败') {
  return error && error.message ? String(error.message) : fallback
}

/**
 * 创建录音会话（一个 app 实例只建一个，放在模块级）。
 *
 * @param {object} [deps]
 * @param {() => boolean} [deps.isVoiceSupported] 环境能力查询，默认 voice.mjs 的实现
 * @param {Function} [deps.startRecording] 起录函数，默认 voice.mjs 的实现
 * @param {number} [deps.MAX_DURATION_MS] 录音上限（毫秒），默认 60000
 * @param {(state: {recording: boolean, busy: boolean, startedAt: number, chatId: string}) => void} [deps.onStateChange] 状态快照变化（只在真正变化时回调）
 * @param {(chatId: string, voice: {blob: Blob, mime: string, durationMs: number} | null) => void} [deps.onPendingVoice] 录完的待发语音；app 负责按 chatId 存
 * @param {(text: string) => void} [deps.onStatus] 提示文案（不支持/权限错误/太短/自动停）
 * @param {(elapsedMs: number) => void} [deps.onTick] 可选扩展：录音计时节流回调，供 UI 直接改文本
 * @returns {{
 *   getState: () => {recording: boolean, busy: boolean, startedAt: number, chatId: string},
 *   toggle: (chatId: string) => Promise<object>,
 *   start: (chatId: string) => Promise<object>,
 *   stop: (options?: {cancel?: boolean}) => Promise<object>,
 *   cancelAll: () => object,
 *   restorePending: (chatId: string, voice: object | null) => object | null,
 * }}
 */
export function createVoiceSession({
  isVoiceSupported = defaultIsVoiceSupported,
  startRecording = defaultStartRecording,
  MAX_DURATION_MS: maxDurationMs = DEFAULT_MAX_DURATION_MS,
  onStateChange,
  onPendingVoice,
  onStatus,
  onTick,
} = {}) {
  const limitMs =
    Number.isFinite(Number(maxDurationMs)) && Number(maxDurationMs) > 0
      ? Number(maxDurationMs)
      : DEFAULT_MAX_DURATION_MS

  let state = snapshot(IDLE_STATE)
  /** 正在开始 / 正在录音的会话：{ chatId, startedAt, handle, pending, canceled, stopping, autoStopped } */
  let active = null
  /** 正在收尾的会话（active 已让出来，等 handle.stop() 回来） */
  let stopping = null
  let stoppingPromise = null

  function emitState() {
    if (typeof onStateChange !== 'function') return
    try {
      onStateChange(snapshot(state))
    } catch {
      // UI 回调异常不能影响录音状态机
    }
  }

  function setState(next) {
    const merged = { ...state, ...next }
    if (sameState(state, merged)) return
    state = merged
    emitState()
  }

  function resetIdle() {
    setState(IDLE_STATE)
  }

  function report(text) {
    if (typeof onStatus !== 'function' || !text) return
    try {
      onStatus(String(text))
    } catch {
      // 提示失败不影响录音
    }
  }

  function emitPending(chatId, voice) {
    if (typeof onPendingVoice !== 'function') return
    try {
      onPendingVoice(String(chatId ?? ''), voice ?? null)
    } catch {
      // UI 回调异常不能影响录音状态机
    }
  }

  function safeCancel(handle) {
    if (!handle || typeof handle.cancel !== 'function') return
    try {
      handle.cancel()
    } catch {
      // 已经停了
    }
  }

  function getState() {
    return snapshot(state)
  }

  /**
   * 开始录音。
   *
   * 注意：`startRecording()` 必须在点击事件的同步调用栈里执行（Safari/iOS 要求
   * getUserMedia 处于用户手势中），所以这里在 await 之前**不能**插入任何异步操作。
   */
  async function start(chatId) {
    if (state.busy || active) return snapshot(state)

    let supported = false
    try {
      supported = Boolean(isVoiceSupported())
    } catch {
      supported = false
    }
    if (!supported) {
      report('当前环境不支持录音（需要 HTTPS 或 localhost）')
      return snapshot(state)
    }

    const sessionChatId = String(chatId ?? '')
    const current = {
      chatId: sessionChatId,
      startedAt: Date.now(),
      handle: null,
      pending: null,
      canceled: false,
      stopping: false,
      autoStopped: false,
    }
    active = current
    setState({
      recording: true,
      busy: true,
      startedAt: current.startedAt,
      chatId: sessionChatId,
    })

    // ↓↓↓ 这一行必须同步执行，前面不能有 await ↓↓↓
    let pending
    try {
      pending = startRecording({
        maxMs: limitMs,
        onTick: (elapsedMs) => {
          if (active !== current) return
          if (typeof onTick !== 'function') return
          try {
            onTick(elapsedMs)
          } catch {
            // 计时回调异常不能影响录音
          }
        },
        onAutoStop: () => {
          handleAutoStop(current)
        },
      })
    } catch (error) {
      // 注入的实现可能同步抛错（真实实现是 async，不会走到这里）
      active = null
      resetIdle()
      report(messageOf(error))
      return snapshot(state)
    }
    current.pending = pending

    let handle = null
    try {
      handle = await pending
    } catch (error) {
      // 用户主动取消（cancelAll / stop cancel）后，权限失败不再弹提示
      if (current.canceled) return snapshot(state)
      if (active === current) {
        active = null
        resetIdle()
      }
      report(messageOf(error))
      return snapshot(state)
    }

    if (current.canceled) {
      // 等权限期间已经被取消：麦克风一拿到就立即释放
      safeCancel(handle)
      return snapshot(state)
    }
    if (active !== current) {
      // 正常 stop() 已经接管（它自己 await 了这个 pending），不要抢着取消
      return snapshot(state)
    }

    current.handle = handle
    setState({
      recording: true,
      busy: false,
      startedAt: current.startedAt,
      chatId: sessionChatId,
    })
    return snapshot(state)
  }

  /**
   * 60 秒自动停：voice.mjs 在它自己的 stop() 之前回调这里。
   * 只认当前会话；重复回调（理论上不该有）也只处理一次。
   */
  function handleAutoStop(current) {
    if (active !== current || current.canceled) return
    if (current.autoStopped) return
    current.autoStopped = true
    void beginStop({ auto: true })
  }

  /** 收尾主流程：停止句柄 → 判断太短 → 自动停提示 → 发待发语音。 */
  async function doStop(current, { cancel = false, auto = false } = {}) {
    if (active === current) active = null
    current.stopping = true
    stopping = current
    setState({ recording: false, busy: true, startedAt: 0, chatId: current.chatId })
    try {
      if (cancel) {
        current.canceled = true
        // 还没拿到句柄：start() 的延续看到 canceled 后会立即 cancel（不能在此 await，
        // 否则权限框一直不关，stop 也一直不返回）
        if (current.handle) safeCancel(current.handle)
        return snapshot(state)
      }

      let handle = current.handle
      if (!handle && current.pending) {
        try {
          handle = await current.pending
        } catch {
          handle = null
        }
        // 记到会话上，cancelAll 在这段等待里也能拿到它
        if (handle) current.handle = handle
      }
      if (current.canceled) {
        safeCancel(handle)
        return snapshot(state)
      }
      if (!handle || typeof handle.stop !== 'function') return snapshot(state)

      let result = null
      try {
        result = await handle.stop()
      } catch (error) {
        report(messageOf(error))
        return snapshot(state)
      }
      if (current.canceled) {
        safeCancel(handle)
        return snapshot(state)
      }
      if (!result) return snapshot(state)
      if (Number(result.durationMs) < MIN_DURATION_MS) {
        report('录音太短，已丢弃')
        return snapshot(state)
      }
      // 实现要点顺序：先报“到上限了”，再把待发语音交给 app
      if (auto) report('录音到 60 秒上限，已自动结束')
      emitPending(current.chatId, {
        blob: result.blob,
        mime: result.mime,
        durationMs: result.durationMs,
      })
      return snapshot(state)
    } finally {
      if (stopping === current) stopping = null
      if (!active && !stopping) resetIdle()
    }
  }

  function beginStop(options) {
    if (stoppingPromise) return stoppingPromise
    const current = active
    if (!current) return Promise.resolve(snapshot(state))
    stoppingPromise = doStop(current, options)
    const clear = () => {
      stoppingPromise = null
    }
    stoppingPromise.then(clear, clear)
    return stoppingPromise
  }

  /**
   * 结束当前录音（幂等：并发调用返回同一个 Promise）。
   * @param {{cancel?: boolean}} [options] cancel=true 丢弃本次录音
   */
  function stop(options = {}) {
    return beginStop({ cancel: Boolean(options && options.cancel) })
  }

  /**
   * 切会话 / 退出登录 / 清空本机时调用：立刻取消当前录音并释放麦克风。
   * 不生成待发语音、不弹提示；app 自己决定是否清 pendingVoiceByChat。
   */
  function cancelAll() {
    const current = active
    active = null
    if (current) {
      current.canceled = true
      // 还在等 getUserMedia：start() 的延续拿到句柄后会 cancel；这里不 await
      if (current.handle) safeCancel(current.handle)
    }
    if (stopping && stopping !== current) {
      stopping.canceled = true
      if (stopping.handle) safeCancel(stopping.handle)
    }
    resetIdle()
    return snapshot(state)
  }

  /**
   * 发送失败恢复：由 app 调回，把那条语音重新挂回该会话的待发区。
   * session 不存 pending（app 的 pendingVoiceByChat 是唯一存储），这里只把事件
   * 重新发出去，保证“恢复”和“新录完”走同一条 UI 路径。传 null 表示显式清空。
   */
  function restorePending(chatId, voice) {
    emitPending(String(chatId ?? ''), voice ?? null)
    return voice ?? null
  }

  return {
    getState,
    toggle:
      // 点一下开始、再点一下结束；busy 时忽略（避免权限框/收尾期间重复触发）
      async function toggle(chatId) {
        if (state.busy) return snapshot(state)
        if (active) return stop()
        return start(chatId)
      },
    start,
    stop,
    cancelAll,
    restorePending,
  }
}
