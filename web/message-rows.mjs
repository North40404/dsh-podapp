// Pod App —— 聊天消息行 DOM 构建模块。
//
// 从 web/app.js（0.6.2 基线，2026-12-09）平移：
//   voiceBubble / attachmentNodes / bubbleNodes，
//   以及 renderChat() 里逐条消息的循环体（抽成 buildMessageRow）、
//   typing 段（buildTypingRow）、空列表段（buildEmptyRow）。
// 改造前快照：web/app.js。
//
// 为什么单独成文件：ChatView（web/chat-view.mjs）要增量 append/update 单行，
// 必须能脱离 app.js 的整页 render() 单独构建一行。
//
// 约束：
//   · 不 import app.js（避免循环依赖），也不 import 任何业务模块；
//     模块依赖只有纯函数渲染器 web/markdown.mjs 与水合入口 web/md-hydrate.mjs
//     （后者只在真实浏览器里懒加载 web/vendor 下的 KaTeX/Prism，不碰 app.js 状态）；
//   · 不缓存节点、不订阅全局状态：每次调用返回新节点；
//   · 除文件下载临时 <a>（与平移前一致）外不查询 document；
//   · 文本/头像/语音等 DOM 输出与平移前一致；P3 起文件卡片改为
//     `div.attach-file`（可读附件点击预览 + 右侧独立下载按钮），见 attachmentNodes()。
// 实现要点：docs/聊天页增量渲染实现要点.md 第 5 节。

import { hydrateRichContent } from './md-hydrate.mjs'
import { SUMMARY_LIMIT, exceedsLimit, renderMarkdown, sliceChars } from './markdown.mjs'

/**
 * 创建消息行构建器。
 *
 * deps 必需项（直接注入 app.js 现有函数）：
 *   makeNode(tag, props?, ...children)    app.js 的 DOM 工厂（支持 class/text/onclick/on* 等）
 *   avatarNode(source, name, extraClass)  app.js 的圆形头像工厂
 *   fmtSize(bytes)                        app.js 的文件大小文案
 *   fmtDuration(seconds)                  app.js 的 m:ss 文案
 *   fileUrl(attachment)                   app.js 的服务端文件直链
 *   resolveFileUrl(id, meta, { auto })    app.js 的本地文件库/下载（返回 objectURL 或 null）
 *   openImageViewer(src, name)            app.js 的应用内大图预览层
 *   setStatus(text, autoClearMs?)         app.js 的提示
 *   nativeFs()                            app.js 的安卓壳桥（可能返回 null；downloadFile 交给系统下载）
 *   state                                 只读全局状态，仅读 relayAccount / contacts / profile
 *   getDisplay(contact)                   app.js 的 chatDisplay(contact)（头像显示开关）
 *   onAvatarClick(mine)                   点头像进资料页（app.js 原逻辑：profileWho/navPush/view/render）
 *
 * deps 可选：
 *   isMine(message, relayAccount)         自己发消息判定；不传时用与 renderChat 原逻辑完全一致的兜底。
 *                                         可传已绑定的 (message) => isMine(message, state.relayAccount)。
 *   mdLimit                               气泡内渲染 / 截断的字符上限（code point，默认 SUMMARY_LIMIT=200）。
 *   mdEnabled                             是否把 agent 消息渲染成 Markdown；不传等价旧行为（纯文本）。
 *   onOpenReader(message)                 「查看详情」回调；不传时不做截断、不出按钮（旧行为）。
 *   onPreviewFile(attachment)             可读附件（.md/.markdown/.txt）卡片主体点击时的预览回调；
 *                                         不传时卡片主体仍走下载（与旧版一致）。
 *   onRequestDownload(attachment, run)    不可预览文件被点主体时的「是否下载」确认回调；
 *                                         不传时直接下载（旧行为）。
 *
 * 注意：实现要点第 5 节 deps 列表里的 fmtTime 本模块并不使用——现有消息行 DOM 没有时间标签。
 *
 * @returns {{
 *   buildMessageRow(message, { contact, display }?): Element,
 *   buildTypingRow(contact, display?): Element,
 *   buildEmptyRow(): Element,
 *   voiceBubble(attachment): Element,
 *   attachmentNodes(attachments, persist?): Element[],
 *   bubbleNodes(message, contact?): Element[],
 * }}
 */
export function createRowBuilders(deps = {}) {
  const {
    makeNode,
    avatarNode,
    fmtSize,
    fmtDuration,
    fileUrl,
    resolveFileUrl,
    openImageViewer,
    setStatus,
    nativeFs,
    state,
    getDisplay,
    onAvatarClick,
    isMine,
  } = deps

  // 可选：Markdown 渲染 / 截断。不传时保持旧行为（纯文本、不截断、不出按钮）。
  const mdLimit = Number(deps.mdLimit) > 0 ? Math.floor(Number(deps.mdLimit)) : SUMMARY_LIMIT
  const mdEnabled = deps.mdEnabled === true
  const onOpenReader = typeof deps.onOpenReader === 'function' ? deps.onOpenReader : null
  // 可选：可读附件（md/txt）点击预览；不传时卡片主体仍走下载（向后兼容）。
  const onPreviewFile = typeof deps.onPreviewFile === 'function' ? deps.onPreviewFile : null
  // 可选：不可预览文件点击主体时先弹「是否下载」；不传时直接下载（向后兼容）。
  const onRequestDownload = typeof deps.onRequestDownload === 'function' ? deps.onRequestDownload : null

  // ── 判定小工具（只读状态，不碰 DOM）────────────────────────────

  function relayAccount() {
    return String(state?.relayAccount ?? '')
  }

  function senderOf(message) {
    return message.sender && typeof message.sender === 'object' ? message.sender : null
  }

  /** 自己发的判定：群聊看 sender.id，私聊回退 role。与 app.js renderChat 原逻辑逐字一致。 */
  function mineOf(message) {
    if (typeof isMine === 'function') return Boolean(isMine(message, relayAccount()))
    const sender = senderOf(message)
    const senderId = String(sender?.id ?? '')
    // 群聊里"谁说的"由 sender 决定；私聊沿用 role（user=我，agent=对方）
    return senderId ? senderId === relayAccount() : message.role === 'user'
  }

  /**
   * 显示开关：优先用调用方传的快照；否则向 app 要 chatDisplay(contact)；最后退回“全显示”。
   *
   * 传了部分字段时缺省按“开”处理（与 chatDisplay 的默认值一致），
   * 避免调用方只传 { typing } 时把头像误判成关闭。完整快照（chatDisplay 返回值）行为不变。
   */
  function displayOf(contact, override) {
    if (override && typeof override === 'object') {
      return { typing: override.typing !== false, avatars: override.avatars !== false }
    }
    if (typeof getDisplay === 'function') return getDisplay(contact)
    return { typing: true, avatars: true }
  }

  // ── 语音气泡 ───────────────────────────────────────────────────

  /**
   * 语音气泡：播放/暂停 + 进度条 + 时长。
   *
   * 音频本体走文件通道（和图片一样），首次点播放时才下载。
   * 时长优先用消息里带的值（录音端记的），音频元数据加载好之后以实际为准。
   */
  function voiceBubble(attachment) {
    const hintTotal = Math.max(0, Number(attachment.duration) || 0)
    const audio = makeNode('audio', { preload: 'none' })
    const button = makeNode('button', { type: 'button', class: 'voice-play', text: '▶' })
    const fill = makeNode('div', { class: 'voice-fill' })
    const bar = makeNode('div', { class: 'voice-bar' }, fill)
    const label = makeNode('span', { class: 'voice-time', text: fmtDuration(hintTotal) })
    let objectUrl = ''
    let playing = false

    function currentTotal() {
      return Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : hintTotal
    }

    function sync() {
      const total = currentTotal()
      const cur = playing ? audio.currentTime || 0 : 0
      fill.style.width = total > 0 ? `${Math.min(100, (cur / total) * 100)}%` : '0%'
      label.textContent = fmtDuration(playing ? cur : total)
    }

    async function ensureSource() {
      if (objectUrl) return true
      // 点播放 = 用户明确要听：auto=false，下载后一定存本地
      const local = await resolveFileUrl(attachment.id, attachment, { auto: false })
      if (!local) {
        setStatus('语音已过期（中继上已删除）')
        return false
      }
      objectUrl = local
      audio.src = local
      return true
    }

    button.addEventListener('click', async () => {
      if (playing) {
        audio.pause()
        playing = false
        button.textContent = '▶'
        sync()
        return
      }
      if (!(await ensureSource())) return
      try {
        await audio.play()
        playing = true
        button.textContent = '⏸'
      } catch {
        setStatus('播放失败（格式可能不受支持）')
      }
    })

    audio.addEventListener('timeupdate', () => { if (playing) sync() })
    audio.addEventListener('ended', () => {
      playing = false
      button.textContent = '▶'
      try { audio.currentTime = 0 } catch {}
      sync()
    })

    // 点进度条跳转
    bar.addEventListener('click', (event) => {
      if (!objectUrl) return
      const total = currentTotal()
      if (!(total > 0)) return
      const rect = bar.getBoundingClientRect()
      if (!rect.width) return
      const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))
      try { audio.currentTime = ratio * total } catch {}
      sync()
    })

    return makeNode('div', { class: 'voice-bubble' }, button, bar, label, audio)
  }

  // ── 附件 ───────────────────────────────────────────────────────

  /** 可在应用内预览的附件：md / markdown / txt（按后缀或 mime 判定，mime 去掉 charset 参数）。 */
  function isReadableAttachment(attachment) {
    const name = String(attachment?.name ?? '').toLowerCase()
    if (/\.(md|markdown|txt)$/.test(name)) return true
    const mime = String(attachment?.mime ?? '').split(';')[0].trim().toLowerCase()
    return mime === 'text/markdown' || mime === 'text/plain'
  }

  /**
   * 创建 SVG 元素：必须走 createElementNS。
   *
   * document.createElement('svg') 得到的是 HTMLUnknownElement，子节点 path 不会渲染——
   * 表现为"按钮在、但图标看不见"（0.8.0 测试反馈的问题）。fake DOM（单测）没有
   * createElementNS 时退回 makeNode，测试只断言结构即可。
   */
  function svgNode(tag, attrs = {}, ...children) {
    if (typeof document !== 'undefined' && typeof document.createElementNS === 'function') {
      const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
      for (const [key, value] of Object.entries(attrs)) {
        if (value === undefined || value === null) continue
        node.setAttribute(key, value)
      }
      for (const child of children) {
        if (child) node.append(child)
      }
      return node
    }
    return makeNode(tag, attrs, ...children)
  }

  /** 下载图标：下竖箭头 + 底部横杠，与工具栏图标同风格（stroke=currentColor）。 */
  function downloadIcon() {
    return svgNode('svg', {
      viewBox: '0 0 24 24',
      width: '18',
      height: '18',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '2',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
      svgNode('path', { d: 'M12 4v11' }),
      svgNode('path', { d: 'm7.5 11.5 4.5 4.5 4.5-4.5' }),
      svgNode('path', { d: 'M5 20h14' }))
  }

  /** 把一条消息里的附件渲染成节点：图片内联（含 GIF，浏览器原生播放），其它是文件卡片。 */
  function attachmentNodes(attachments, persist = true) {
    const list = Array.isArray(attachments) ? attachments : []
    return list.map((attachment) => {
      const url = fileUrl(attachment)
      const mime = String(attachment.mime ?? '')
      // 语音单独渲染成播放条，不当文件卡片
      if (mime.startsWith('audio/')) return voiceBubble(attachment)
      const isImage = mime.startsWith('image/')
      if (isImage) {
        const img = makeNode('img', { alt: attachment.name ?? '', loading: 'lazy' })
        // 先给一个服务端直链兜底，再异步换成已保存到本地的副本
        img.src = url
        void resolveFileUrl(attachment.id, attachment, { auto: persist }).then((localUrl) => {
          if (localUrl) img.src = localUrl
        })
        // 不用 <a href>：WebView 里那是一次页面导航（历史多一页、返回键会重载 SPA），
        // 而且 target=_blank 在 WebView 里打不开。改成应用内预览层，返回键也能分层处理。
        img.classList.add('zoomable')
        const holder = makeNode('div', { class: 'attach-image' }, img)
        holder.addEventListener('click', (event) => {
          event.preventDefault()
          openImageViewer(img.currentSrc || img.src, attachment.name ?? '')
        })
        return holder
      }
      const readable = isReadableAttachment(attachment)
      // 文件卡片：左侧图标 + 名字/大小 + 右侧独立下载按钮。
      // 用 div 而不是 <a>：整卡是一个带行为的容器（可读→预览、不可读→下载），下载是独立动作，
      // 而且 WebView 里 <a href> 是一次页面导航（历史多一页、返回键会重载 SPA）。
      let saved = false

      /** 下载流程（与旧版一致）：先尝试存本地文件库，再交给系统下载器/浏览器下载。 */
      function startDownload() {
        if (saved) return
        saved = true
        // 安卓 WebView 不处理下载：必须交给壳层的系统下载管理器，
        // 否则点 apk/zip 这类"无法显示"的类型毫无反应（txt 只是被 WebView 内联打开，看着像正常）。
        const native = nativeFs()
        if (native?.downloadFile) {
          native.downloadFile(url, attachment.name ?? 'file', attachment.mime ?? '')
          setStatus(`已开始下载：${attachment.name ?? 'file'}（在系统下载里查看）`)
          return
        }
        void (async () => {
          const localUrl = await resolveFileUrl(attachment.id, attachment, { auto: false })
          const link = makeNode('a', { href: localUrl || url, download: attachment.name ?? 'file' })
          document.body.append(link)
          link.click()
          link.remove()
        })()
      }

      const downloadBtn = makeNode('button', {
        class: 'attach-download',
        type: 'button',
        title: '下载',
        'aria-label': '下载',
      }, downloadIcon())
      downloadBtn.addEventListener('click', (event) => {
        // 下载与预览是两个独立动作：阻止冒泡，避免顺带触发卡片主体的预览
        if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
        if (event && typeof event.preventDefault === 'function') event.preventDefault()
        startDownload()
      })

      const card = makeNode('div', { class: readable ? 'attach-file readable' : 'attach-file' },
        makeNode('div', { class: 'attach-icon', text: '📄' }),
        makeNode('div', { class: 'attach-main' },
          makeNode('div', { class: 'attach-name', text: attachment.name ?? '文件' }),
          makeNode('div', { class: 'attach-size', text: fmtSize(attachment.size) })),
        downloadBtn)
      card.addEventListener('click', (event) => {
        if (event && event.target === downloadBtn) return
        if (event && typeof event.preventDefault === 'function') event.preventDefault()
        // 统一交互：下载只走右侧按钮；卡片主体 = 预览。
        // 可预览 → 阅读器；不可预览 → 交给 app 弹「是否下载」提示；
        // 没有对应回调（旧版/其它调用方）时保持旧行为：点击即下载。
        if (readable && onPreviewFile) {
          onPreviewFile(attachment)
          return
        }
        if (!readable && onRequestDownload) {
          onRequestDownload(attachment, startDownload)
          return
        }
        startDownload()
      })
      return card
    })
  }

  // ── 气泡内容 ───────────────────────────────────────────────────

  /**
   * 正文节点：短 agent 消息渲染 Markdown；超限消息截断 + 「查看详情」；其余保持纯文本。
   *
   * 渲染失败逐条回退 textContent —— 不能让一条消息的解析异常拖垮整个列表。
   * 用户 / system 消息不渲染 Markdown；system 不做截断（本身很短）。
   */
  function textNodes(message, text) {
    const nodes = []
    // 超限：截断 + 查看详情（用户消息也截断，只为防布局放大；system 除外）
    if (message.role !== 'system' && onOpenReader !== null && exceedsLimit(text, mdLimit)) {
      nodes.push(makeNode('div', {
        class: 'bubble-text preview',
        text: `${sliceChars(text, mdLimit)}…`,
      }))
      nodes.push(makeNode('button', {
        class: 'bubble-more',
        type: 'button',
        text: '查看详情',
        onclick: () => onOpenReader(message),
      }))
      return nodes
    }
    // 只渲染 agent 消息的 Markdown；用户消息保持原文
    if (mdEnabled && message.role === 'agent') {
      const node = makeNode('div', { class: 'bubble-text md' })
      try {
        node.innerHTML = renderMarkdown(text)
        // 公式/代码块懒水合：不等待、不阻塞首屏；失败只影响这条消息的公式/高亮显示
        void hydrateRichContent(node).catch(() => {})
      } catch (error) {
        node.className = 'bubble-text'
        node.textContent = text
      }
      nodes.push(node)
      return nodes
    }
    nodes.push(makeNode('div', { class: 'bubble-text', text }))
    return nodes
  }

  /** 气泡内容：文本在上、附件在下。 */
  function bubbleNodes(message, contact = null) {
    const nodes = []
    // 群聊：把结构化 mentions 显示出来，否则只看正文根本不知道 @ 了谁
    const mentions = Array.isArray(message.mentions) ? message.mentions : []
    if (mentions.length > 0) {
      const members = contact?.kind === 'group' && Array.isArray(contact.members) ? contact.members : []
      const nameOf = (id) => {
        const found = members.find((member) => String(member.type === 'account' ? member.accountId ?? '' : member.chatId ?? '') === String(id))
        return String(found?.name ?? '').trim() || String(id)
      }
      nodes.push(
        makeNode('div', { class: 'bubble-mentions' },
          ...mentions.map((id) => makeNode('span', { class: 'mention-tag', text: `@${nameOf(id)}` }))),
      )
    }
    const text = String(message.text ?? '').trim()
    if (text) nodes.push(...textNodes(message, text))
    // 自己发的文件不留本地副本（原件还在原处），只缓存收到的
    const attachments = attachmentNodes(message.attachments, true)
    if (attachments.length > 0) nodes.push(makeNode('div', { class: 'attach-list' }, ...attachments))
    // 乐观更新的两种状态：发送中 / 发送失败（失败点气泡可重发）
    if (message.pending) nodes.push(makeNode('div', { class: 'bubble-state', text: '发送中…' }))
    if (message.failed) nodes.push(makeNode('div', { class: 'bubble-state failed', text: '⚠ 发送失败' }))
    return nodes
  }

  // ── 整行（从 renderChat 循环体/typing/空状态平移）────────────────

  /**
   * 一条消息的整行节点。
   *
   * 返回 div.msg-row（含头像/msg-body/气泡）；system 消息直接返回 div.bubble.system，
   * 与 renderChat 现状一致（system 消息不参与 msg-row 包裹）。
   *
   * @param {object} message
   * @param {{ contact?: object|null, display?: { avatars?: boolean, typing?: boolean } }} [options]
   */
  function buildMessageRow(message, { contact = null, display } = {}) {
    const shown = displayOf(contact, display)
    const sender = senderOf(message)
    const senderId = String(sender?.id ?? '')
    const mine = mineOf(message)
    // 群聊里"谁说的"由 sender 决定；私聊沿用 role（user=我，agent=对方）
    const cls =
      message.role === 'system' ? 'bubble system' : mine ? 'bubble me' : 'bubble them'
    if (message.role === 'system') {
      return makeNode('div', { class: cls }, ...bubbleNodes(message, contact))
    }
    const isGroup = contact?.kind === 'group'
    // 群聊：非自己的气泡按发送者 chatId 找联系人头像；找不到再用群头像（别所有人都用群头像）
    const senderContact = isGroup && !mine && senderId
      ? state.contacts.find((item) => item.kind !== 'group' && String(item.chatId) === senderId)
      : null
    const who = mine
      ? state.profile.myAvatar
      : (isGroup ? senderContact?.avatar || '' : contact?.avatar || '')
    const whoName = mine
      ? state.profile.myName
      : (isGroup
          ? String(sender?.name ?? '') || senderContact?.name || ''
          : contact?.name || 'agent') || 'agent'
    const showName = isGroup && !mine && Boolean(sender?.name)
    return makeNode(
      'div',
      { class: `msg-row ${mine ? 'mine' : 'theirs'}${shown.avatars ? '' : ' no-avatar'}` },
      ...(shown.avatars
        ? [makeNode('div', {
            class: 'avatar-hit',
            onclick: () => {
              // 导航动作由 app.js 注入，模块内不碰 state.view / render()
              onAvatarClick(mine)
            },
          }, avatarNode(who, whoName || 'A', 'bubble'))]
        : []),
      makeNode('div', { class: 'msg-body' },
        ...(showName ? [makeNode('div', { class: 'msg-sender', text: whoName })] : []),
        makeNode('div', { class: cls }, ...bubbleNodes(message, contact))),
    )
  }

  /**
   * 「正在输入」行：正常对方气泡 + 三个点。群聊不显示由调用方（ChatView）决定，
   * 这里只负责节点与 avatar 开关，与 renderChat 原实现一致（该行头像不可点击）。
   */
  function buildTypingRow(contact, display) {
    const shown = displayOf(contact, display)
    return makeNode('div', { class: `msg-row theirs${shown.avatars ? '' : ' no-avatar'}` },
      ...(shown.avatars
        ? [makeNode('div', { class: 'avatar-hit' },
            avatarNode(contact?.avatar || '', contact?.name || 'agent', 'bubble'))]
        : []),
      makeNode('div', { class: 'bubble them typing' },
        makeNode('span', { class: 'dot' }),
        makeNode('span', { class: 'dot' }),
        makeNode('span', { class: 'dot' })))
  }

  /** 空会话提示（仅当没有消息也没有 typing 时由 ChatView 挂上）。 */
  function buildEmptyRow() {
    return makeNode('div', { class: 'empty', text: '发一条试试' })
  }

  return {
    buildMessageRow,
    buildTypingRow,
    buildEmptyRow,
    voiceBubble,
    attachmentNodes,
    bubbleNodes,
  }
}
