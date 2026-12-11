// core 层的领域类型：只放类型，不放运行时代码（导入方用 `import type`，产物里不会多出逻辑）。
//
// 为什么单独一个文件：core 的纯函数同时接收三种来源的"消息"——中继下发的服务端消息、
// 本地乐观消息、旧版本 localStorage 缓存。字段缺失、类型漂移是常态（见 messages.ts
// 顶部对旧缓存的说明），所以这里的字段如实写成可选，而不是假装数据干净。
// strict 检查因此有意义：它盯的是"读取可能不存在的字段"这件事，而不是用 any 把洞盖住。
//
// 扩展约定：新增字段先判断是不是三种来源都可能有；只有本地才有的（pending/failed/url…）
// 也保留在这里，因为节点 key、持久化剥离等逻辑都要认识它们。
//
// 两个已知取舍（P2 复核记录）：
// - `Message` 带 `[key: string]: unknown`：中继字段可能比客户端版本新、旧缓存也可能带
//   历史字段，所以必须允许未知键；代价是对象字面量里拼错字段名不会报错（已知字段仍受检）。
//   对"外部输入边界"这是有意的宽松，真正的领域约束应写在函数签名/守卫里。
// - 尚未类型化的 12 个调用方（main.ts 等文件仍暂时关闭类型检查）可能把任意值传进 core：
//   编译期管不到，所以 core 的运行时守卫（非对象/缺字段兜底）必须保留，
//   P3/P4 之前不要假设调用方一定传对类型。

/** 中继账号：/login 返回、客户端一律字符串化后比较（数字/字符串混用不会漏判）。 */
export type RelayAccount = string

/**
 * 消息发送者。
 *
 * 中继给客户端发的群消息是 `{type:'account', id: 账号}`，给桥接发的是
 * `{type:'agent', id: chatId}`；私聊消息可以没有 sender（靠 role 判定自己人）。
 */
export interface MessageSender {
  id?: string | number
  name?: string
  type?: string
}

/**
 * 附件摘要（中继 /upload 返回、消息里引用、归档缓存共用）。
 *
 * url/objectUrl/blob 只在当前运行期间有意义：url 是带鉴权的取文件地址缓存，
 * objectUrl/blob 是本地预览的临时对象，都不进 localStorage（见 messages.ts 的 TRANSIENT_FIELDS）。
 */
export interface MessageAttachment {
  id?: string | number
  name?: string
  size?: number
  mime?: string
  duration?: number
  url?: string
  objectUrl?: string
  blob?: unknown
  [key: string]: unknown
}

/** 一条聊天消息：服务端字段 + 本地乐观状态 + 旧缓存兼容字段。 */
export interface Message {
  /** 会话 id（私聊=对方账号/agent chatId；群聊=群 id），一律按字符串比较。 */
  chatId?: string | number
  /** 本地乐观消息 id：中继的 /send 幂等键，结算前是它唯一的稳定身份。 */
  clientMsgId?: string
  /** 服务端会话内序号；0/缺失 = 还没被服务端确认。 */
  seq?: number
  /** 时间戳（毫秒）：服务端消息用服务器时间，本地乐观消息先用设备时间。 */
  at?: number
  /** user=我，agent=桥接/other 侧，system=系统消息（不算未读）。 */
  role?: string
  text?: string
  /** 本地乐观状态：还没收到服务端回执。 */
  pending?: boolean
  /** 本地乐观状态：发送失败（气泡下显示「⚠ 发送失败」）。 */
  failed?: boolean
  /** 群消息发送者；私聊可能没有。 */
  sender?: MessageSender | null
  attachments?: MessageAttachment[]
  /** @ 提及的账号 id 列表。 */
  mentions?: Array<string | number>
  [key: string]: unknown
}

/** 持久化前要剥掉的瞬时字段名（类型层面留档；运行时清单见 messages.ts）。 */
export type TransientMessageField = 'pending' | 'failed' | 'url' | 'objectUrl' | 'blob'

/** 滚动位置度量：只需要这三个值，不依赖真实 DOM 元素（方便纯函数单测）。 */
export interface ScrollMetrics {
  scrollTop?: number
  scrollHeight?: number
  clientHeight?: number
}

/** 从消息取节点 key 的解析器：默认 nodeKey，测试可注入假 key。 */
export type MessageKeyOf<M extends Message = Message> = (message: M) => string

/** 归档记录：消息本体 + IndexedDB 主键（key 由 archiveKey 生成）。 */
export interface ArchiveRecord extends Message {
  key?: string
}
