// 网盘 API client：只做 URL 拼装、请求发送、响应解析，不碰 DOM、不读全局状态、不 import 上层模块。
//
// 中继契约见 docs/pod-app/网盘功能方案.md §4（协议 3）：
//   base = `${server}/accounts/${account}/drive`；鉴权统一 `Authorization: Bearer <token>`；
//   成功响应 `{ ok: true, ... }`，失败响应 `{ ok: false, code, message }`。
//
// 为什么单独一层：main.ts 的网盘页/聊天 picker 只关心「拿到什么、失败给什么码」，
// 编码、游标分页、上传头、错误码收敛都在这里；P3 把网盘视图拆到 app/views/drive 时
// 网络细节不用跟着搬，也能脱离浏览器用 node:test 直接测（见 test/drive-client.test.mjs）。
//
// 容错口径（与中继 relay-drive 2026-12-12 定稿的响应形状对齐）：
//   - 列表固定 `{ ok, folder, folders, files, usage: { usedBytes, quotaBytes }, nextCursor }`；
//     缺 folders/files 按空数组、缺 usage 按 0/0、缺 nextCursor 按 null；未知字段一律忽略
//     （协议只加字段时旧客户端不会炸）。usage 同时认契约里的 { used, quota } 写法。
//   - 文件/文件夹条目必须有非空 id：没有 id 的对象根本没法操作，宁可报 bad_response，
//     也不要往 UI 里塞一个点不动的幽灵条目。
//   - 单对象响应优先取 `{ file }` / `{ folder }` 包裹，也兼容平铺 `{ ok, id, ... }`
//     （中继早期接口 /upload、建群都是平铺风格，容错成本很低）。
//   - 错误码优先取 body.error（本模块契约写法），再取 body.code（中继现有习惯），
//     两者都没有才用 `http_<status>`；2xx 但 body.ok === false 也按错误处理。
//   - 2xx 但 body 不是 JSON 对象（含空 body 之外的坏 JSON）→ bad_response；
//     fetch 本身抛错/读 body 失败 → network（status 固定 0，UI 提示断网重试）。
//
// 字段缺失（name/size/mime/时间等）按「空值」兜底而不是抛错：strict 的意义是显式处理
// 可能不存在的数据，不是假设中继永远只发完整对象。文件名只做 encodeURIComponent，
// 不做路径清理——cleanFileName 是中继的唯一口径，客户端清理只会两边不一致。

/** 网盘文件（中继 `drive_files` 一行；camelCase 由中继转换好）。 */
export interface DriveFile {
  id: string
  name: string
  mime: string
  size: number
  folderId: string | null
  uploader: string
  uploaderRole: 'app' | 'bridge'
  createdAt: number
  updatedAt: number
}

/** 网盘文件夹（UI v1 单层，但数据模型支持嵌套，parentId 为 null 表示根）。 */
export interface DriveFolder {
  id: string
  name: string
  parentId: string | null
  createdAt: number
}

/** 账号网盘用量（字节）。中继响应里是 usage.usedBytes/quotaBytes，本模块映射成 used/quota。 */
export interface DriveUsage {
  used: number
  quota: number
}

/** 一页列表：当前层文件夹 + 文件 + 用量 + 下一页游标（null = 没有下一页）。 */
export interface DriveListPage {
  folders: DriveFolder[]
  files: DriveFile[]
  usage: DriveUsage
  nextCursor: string | null
}

/** 列表参数：全部可选；query 走服务端搜索，cursor 原样回传上一页的 nextCursor。 */
export interface DriveListOptions {
  folderId?: string | null
  query?: string
  cursor?: string | null
  limit?: number
}

/** 建 client 的依赖：全部用回调取当前值，登录/切账号/换中继后立即生效。 */
export interface DriveClientOptions {
  /** 当前中继地址（不带尾斜杠；带了也会归一化） */
  getServer: () => string
  /** 当前账号 id（如 u1） */
  getAccount: () => string
  /** 当前 app token */
  getToken: () => string
  /** 测试注入；默认 globalThis.fetch */
  fetchImpl?: typeof fetch
}

/** 网盘 API 门面。方法失败一律抛 DriveApiError（不会返回 null/undefined 冒充成功）。 */
export interface DriveClient {
  list(options?: DriveListOptions): Promise<DriveListPage>
  createFolder(name: string, parentId?: string | null): Promise<DriveFolder>
  updateFolder(id: string, patch: { name?: string; parentId?: string | null }): Promise<DriveFolder>
  deleteFolder(id: string, options?: { purge?: boolean }): Promise<void>
  upload(input: { blob: Blob; name: string; mime?: string; folderId?: string | null }): Promise<DriveFile>
  /** 聊天附件 → 网盘（服务端 import，不下载再上传） */
  importFromChat(sourceFileId: string, folderId?: string | null): Promise<DriveFile>
  /** 下载 URL（带 token 查询参数；供 <img>/下载器用） */
  downloadUrl(id: string): string
  updateFile(id: string, patch: { name?: string; folderId?: string | null }): Promise<DriveFile>
  deleteFile(id: string): Promise<void>
}

/**
 * 网盘接口错误。
 *
 * code 取值：
 *   - 服务端错误码：quota_exceeded / too_large / not_found / folder_not_found /
 *     folder_cycle / forbidden_owner / source_not_found / source_forbidden / invalid_name …
 *   - `http_<status>`：非 2xx 且响应体没给错误码（含非 JSON 错误页）
 *   - `bad_response`：2xx 但响应不是 JSON 对象，或条目缺必需字段（如没有 id）
 *   - `network`：fetch 抛错/读响应体失败，status 固定 0
 *   - `not_configured`：server/account/token 还没准备好，请求根本没发出（客户端兜底，非中继码）
 */
export class DriveApiError extends Error {
  /** 服务端 error/code 字段，或本模块的 http_<status> / bad_response / network / not_configured */
  code: string
  /** HTTP 状态码；0 表示请求没拿到响应（网络/未配置） */
  status: number

  constructor(code: string, status: number) {
    super(status > 0 ? `网盘请求失败：${code}（HTTP ${status}）` : `网盘请求失败：${code}`)
    this.name = 'DriveApiError'
    this.code = code
    this.status = status
  }
}

/** 默认 fetch：包一层避免把未绑定的 fetch 当回调传时丢 this（浏览器老内核会报 Illegal invocation）。 */
function defaultFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return globalThis.fetch(input, init)
}

/** 普通对象（排除 null/数组）；JSON 里只可能有这两种非对象值需要区分。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 读字符串字段：类型不对/缺失一律 null（不把数字/对象硬转成字符串）。 */
function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key]
  return typeof value === 'string' ? value : null
}

/** 读有限数字段：NaN/Infinity/字符串都当缺失（JSON 正常不会出现，防中继 bug 传坏值）。 */
function readNumber(record: Record<string, unknown>, key: string): number | null {
  const value = record[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** 读非负字节数：负数当 0（用量/大小没有负数的语义）。 */
function readBytes(record: Record<string, unknown>, key: string): number | null {
  const value = readNumber(record, key)
  return value !== null && value >= 0 ? value : null
}

/** 读可空字符串（folderId/parentId）：空串等价于 null（根目录）。 */
function readNullableString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key]
  return typeof value === 'string' && value !== '' ? value : null
}

/** 响应格式错误：带真实 HTTP 状态，方便 main.ts 区分「服务端坏了」和「断网」。 */
function badResponse(status: number): DriveApiError {
  return new DriveApiError('bad_response', status)
}

/**
 * 文件条目解析：id 必须有，其余字段缺失按空值兜底。
 *
 * @param raw 中继返回的单个文件对象（unknown：外部输入边界）
 * @param status 用于错误里带上 HTTP 状态
 */
function parseFile(raw: unknown, status: number): DriveFile {
  const record = isRecord(raw) ? raw : null
  const id = record ? readString(record, 'id') : null
  if (!record || !id) throw badResponse(status)
  return {
    id,
    name: readString(record, 'name') ?? '',
    mime: readString(record, 'mime') ?? 'application/octet-stream',
    size: readBytes(record, 'size') ?? 0,
    folderId: readNullableString(record, 'folderId'),
    uploader: readString(record, 'uploader') ?? '',
    // 中继只会发 app/bridge；缺省/未知一律按 app（agent 上传是后续桥接的事）
    uploaderRole: readString(record, 'uploaderRole') === 'bridge' ? 'bridge' : 'app',
    createdAt: readNumber(record, 'createdAt') ?? 0,
    updatedAt: readNumber(record, 'updatedAt') ?? 0,
  }
}

/**
 * 文件夹条目解析：id 必须有，其余字段缺失按空值兜底。
 *
 * 中继还会带 fileCount（该层文件数）；契约的 DriveFolder 不含这个字段，这里按未知字段忽略。
 */
function parseFolder(raw: unknown, status: number): DriveFolder {
  const record = isRecord(raw) ? raw : null
  const id = record ? readString(record, 'id') : null
  if (!record || !id) throw badResponse(status)
  return {
    id,
    name: readString(record, 'name') ?? '',
    parentId: readNullableString(record, 'parentId'),
    createdAt: readNumber(record, 'createdAt') ?? 0,
  }
}

/**
 * 拆单对象响应：优先 `{ file: {...} }` / `{ folder: {...} }` 包裹。
 *
 * 包裹键存在但不是对象时（如 null）说明格式不对，交给 parseX 报 bad_response；
 * 包裹键不存在时按平铺响应处理（早期中继接口风格）。
 */
function unwrapEntity(payload: Record<string, unknown>, key: 'file' | 'folder'): Record<string, unknown> {
  const nested = payload[key]
  if (isRecord(nested)) return nested
  return payload
}

/** 用量解析：中继是 usage.{usedBytes,quotaBytes}，契约类型是 { used, quota }，两种都认。 */
function parseUsage(payload: Record<string, unknown>): DriveUsage {
  const usage = isRecord(payload.usage) ? payload.usage : null
  const used = usage ? readBytes(usage, 'usedBytes') ?? readBytes(usage, 'used') : null
  const quota = usage ? readBytes(usage, 'quotaBytes') ?? readBytes(usage, 'quota') : null
  return {
    used: used ?? readBytes(payload, 'usedBytes') ?? readBytes(payload, 'used') ?? 0,
    quota: quota ?? readBytes(payload, 'quotaBytes') ?? readBytes(payload, 'quota') ?? 0,
  }
}

/**
 * 列表响应解析。
 *
 * 容错：folders/files 缺失或为 null 按空数组（中继不省略，但空数组不该让整页报错）；
 * nextCursor 非字符串/空串按 null；未知字段忽略。
 * 结构错误（folders/files 不是数组、条目缺 id）→ bad_response。
 */
function parseListPage(payload: Record<string, unknown>, status: number): DriveListPage {
  let folderItems: unknown[] = []
  if (payload.folders !== undefined && payload.folders !== null) {
    if (!Array.isArray(payload.folders)) throw badResponse(status)
    folderItems = payload.folders
  }
  let fileItems: unknown[] = []
  if (payload.files !== undefined && payload.files !== null) {
    if (!Array.isArray(payload.files)) throw badResponse(status)
    fileItems = payload.files
  }
  const nextCursor = readString(payload, 'nextCursor')
  return {
    folders: folderItems.map((item) => parseFolder(item, status)),
    files: fileItems.map((item) => parseFile(item, status)),
    usage: parseUsage(payload),
    nextCursor: nextCursor !== null && nextCursor !== '' ? nextCursor : null,
  }
}

/** 一次调用的当前配置（每次请求都重新取回调值，换账号/中继立即生效）。 */
interface RequestConfig {
  server: string
  account: string
  token: string
  /** `${server}/accounts/${account}/drive` */
  base: string
  fetchImpl: typeof fetch
}

/** 请求参数：path/query 都已编码好，headers/body 原样交给 fetch。 */
interface RequestOptions {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  /** 追加在 base 后面的路径（已编码，如 `/folders/${encodeURIComponent(id)}`） */
  path: string
  /** 已编码的 query（含前导 `?`；没有就是空串） */
  query: string
  headers: Record<string, string>
  body?: BodyInit
}

/** request 的返回：解析好的 JSON 对象 + HTTP 状态（解析函数要用状态拼 bad_response）。 */
interface ApiResponse {
  payload: Record<string, unknown>
  status: number
}

/**
 * 发一次请求并解析响应。
 *
 * 失败语义（与 DriveApiError 的 code 口径一致）：
 *   - fetch 抛错/读 body 抛错 → network / 0；
 *   - 非 2xx → body.error ?? body.code ?? `http_<status>`；
 *   - 2xx 但 body 解析不出 JSON 对象 → bad_response；
 *   - 2xx 但 body.ok === false（防御：中继正常会用非 2xx）→ 同上取错误码；
 *   - 2xx 且空 body → {}（DELETE 类接口允许没有响应体，调用方只看成功与否）。
 */
async function request(config: RequestConfig, options: RequestOptions): Promise<ApiResponse> {
  const init: RequestInit = { method: options.method, headers: options.headers }
  if (options.body !== undefined) init.body = options.body

  let response: Response
  try {
    response = await config.fetchImpl(`${config.base}${options.path}${options.query}`, init)
  } catch {
    throw new DriveApiError('network', 0)
  }

  let payload: Record<string, unknown> | null = null
  let invalidBody = false
  try {
    const text = (await response.text()).trim()
    if (text !== '') {
      const parsed: unknown = JSON.parse(text)
      if (isRecord(parsed)) payload = parsed
      else invalidBody = true
    }
  } catch {
    // JSON.parse 失败与读 body 失败都归到「响应体不可用」；非 2xx 时下面仍优先用状态码
    invalidBody = true
  }

  const errorCode = payload ? readString(payload, 'error') ?? readString(payload, 'code') : null

  if (!response.ok) throw new DriveApiError(errorCode ?? `http_${response.status}`, response.status)
  if (invalidBody) throw badResponse(response.status)
  if (payload === null) return { payload: {}, status: response.status }
  if (payload.ok === false) {
    throw new DriveApiError(errorCode ?? `http_${response.status}`, response.status)
  }
  return { payload, status: response.status }
}

/** 鉴权头（所有请求都带）。 */
function authHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` }
}

/** JSON 请求头：鉴权 + content-type（PATCH/POST 的 body 是 JSON 字符串）。 */
function jsonHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
}

/** 安全的读取配置回调：main.ts 尚未类型化，运行期可能给 undefined/抛错，统一降级为空。 */
function readCallback(callback: (() => string) | undefined | null): string {
  if (typeof callback !== 'function') return ''
  try {
    const value: unknown = callback()
    if (typeof value === 'string') return value
    if (value === null || value === undefined) return ''
    return String(value)
  } catch {
    return ''
  }
}

/** 中继地址归一化：去首尾空白与尾斜杠（调用方可能传 `http://x/`）。 */
function normalizeServer(value: string): string {
  return value.trim().replace(/\/+$/, '')
}

/**
 * 解析本次请求的配置。
 *
 * server/account/token 任一为空（未登录、登录页刚切换）时抛 not_configured 且不发请求：
 * 与其发出 `/accounts//drive` 这种注定 404 的请求，不如让 UI 直接提示「先登录」。
 */
function resolveConfig(options: DriveClientOptions): RequestConfig {
  const server = normalizeServer(readCallback(options.getServer))
  const account = readCallback(options.getAccount).trim()
  const token = readCallback(options.getToken).trim()
  if (server === '' || account === '' || token === '') throw new DriveApiError('not_configured', 0)
  return {
    server,
    account,
    token,
    base: `${server}/accounts/${encodeURIComponent(account)}/drive`,
    fetchImpl: options.fetchImpl ?? defaultFetch,
  }
}

/**
 * 列表 query 拼装：folder/q/cursor/limit 按固定顺序，空值不拼。
 *
 * 全部用 encodeURIComponent（不用 URLSearchParams：后者把空格编码成 `+`，
 * 且 base64 游标里的 `+/=` 在个别服务端实现里会被二次解读）。
 * limit 原样下发（只取整，不 clamp）——上限 200 由服务端把关。
 */
function buildListQuery(options: DriveListOptions): string {
  const parts: string[] = []
  const folderId = options.folderId
  if (folderId !== undefined && folderId !== null && folderId !== '') {
    parts.push(`folder=${encodeURIComponent(folderId)}`)
  }
  if (typeof options.query === 'string') {
    const query = options.query.trim()
    if (query !== '') parts.push(`q=${encodeURIComponent(query)}`)
  }
  const cursor = options.cursor
  if (cursor !== undefined && cursor !== null && cursor !== '') {
    parts.push(`cursor=${encodeURIComponent(cursor)}`)
  }
  if (typeof options.limit === 'number' && Number.isFinite(options.limit)) {
    const limit = Math.floor(options.limit)
    if (limit > 0) parts.push(`limit=${String(limit)}`)
  }
  return parts.length === 0 ? '' : `?${parts.join('&')}`
}

/**
 * 上传的 content-type：显式 mime 优先，其次 Blob.type，最后兜底 octet-stream。
 *
 * 中继其实会按扩展名重猜 mime 并存库（不采信上传方声明），这里给一个合理值只是
 * 为了让请求头完整、中间代理不困惑。
 */
function uploadMime(blob: Blob, mime?: string): string {
  const declared = typeof mime === 'string' ? mime.trim() : ''
  if (declared !== '') return declared
  const blobType = typeof blob.type === 'string' ? blob.type.trim() : ''
  return blobType !== '' ? blobType : 'application/octet-stream'
}

/**
 * 创建网盘 API client。
 *
 * 依赖全部通过回调注入（getServer/getAccount/getToken），每次调用时重新取：
 * main.ts 里登录态是可变全局，不能在建 client 时快照一次。
 *
 * @param options 回调 + 可注入的 fetch（单测用）
 * @returns DriveClient（方法失败抛 DriveApiError）
 */
export function createDriveClient(options: DriveClientOptions): DriveClient {
  async function list(listOptions?: DriveListOptions): Promise<DriveListPage> {
    const config = resolveConfig(options)
    const response = await request(config, {
      method: 'GET',
      path: '',
      query: buildListQuery(listOptions ?? {}),
      headers: authHeaders(config.token),
    })
    return parseListPage(response.payload, response.status)
  }

  async function createFolder(name: string, parentId?: string | null): Promise<DriveFolder> {
    const config = resolveConfig(options)
    const body: Record<string, string> = { name }
    if (parentId !== undefined && parentId !== null) body.parentId = parentId
    const response = await request(config, {
      method: 'POST',
      path: '/folders',
      query: '',
      headers: jsonHeaders(config.token),
      body: JSON.stringify(body),
    })
    return parseFolder(unwrapEntity(response.payload, 'folder'), response.status)
  }

  async function updateFolder(
    id: string,
    patch: { name?: string; parentId?: string | null },
  ): Promise<DriveFolder> {
    const config = resolveConfig(options)
    // 只带显式给出的字段：parentId 显式 null 表示「移到根」，undefined 表示「不动」
    const body: Record<string, string | null> = {}
    if (patch.name !== undefined) body.name = patch.name
    if (patch.parentId !== undefined) body.parentId = patch.parentId
    const response = await request(config, {
      method: 'PATCH',
      path: `/folders/${encodeURIComponent(id)}`,
      query: '',
      headers: jsonHeaders(config.token),
      body: JSON.stringify(body),
    })
    return parseFolder(unwrapEntity(response.payload, 'folder'), response.status)
  }

  async function deleteFolder(id: string, deleteOptions?: { purge?: boolean }): Promise<void> {
    const config = resolveConfig(options)
    // 默认 move（文件移到根，中继默认行为）；只有明确 purge 才带 mode=purge
    const purge = deleteOptions?.purge === true
    await request(config, {
      method: 'DELETE',
      path: `/folders/${encodeURIComponent(id)}`,
      query: purge ? '?mode=purge' : '',
      headers: authHeaders(config.token),
    })
  }

  async function upload(input: {
    blob: Blob
    name: string
    mime?: string
    folderId?: string | null
  }): Promise<DriveFile> {
    const config = resolveConfig(options)
    const headers: Record<string, string> = {
      authorization: `Bearer ${config.token}`,
      // 中继按 URL 编码读 x-file-name（与现有 /upload 同一个约定），中文/空格/表情都能过
      'x-file-name': encodeURIComponent(input.name),
      'content-type': uploadMime(input.blob, input.mime),
    }
    const folderId = input.folderId
    if (folderId !== undefined && folderId !== null && folderId !== '') {
      // 文件夹 id 是 32 位 hex，按原值放头里；中继不对此头做 URL 解码
      headers['x-folder-id'] = folderId
    }
    const response = await request(config, {
      method: 'POST',
      path: '/files',
      query: '',
      headers,
      body: input.blob,
    })
    return parseFile(unwrapEntity(response.payload, 'file'), response.status)
  }

  async function importFromChat(sourceFileId: string, folderId?: string | null): Promise<DriveFile> {
    const config = resolveConfig(options)
    const body: Record<string, string> = { sourceFileId }
    if (folderId !== undefined && folderId !== null && folderId !== '') body.folderId = folderId
    const response = await request(config, {
      method: 'POST',
      path: '/import',
      query: '',
      headers: jsonHeaders(config.token),
      body: JSON.stringify(body),
    })
    return parseFile(unwrapEntity(response.payload, 'file'), response.status)
  }

  function downloadUrl(id: string): string {
    // 同步拼串：<img>/<a download> 加不了 Authorization 头，token 只能走查询参数。
    // 只放 token 一个参数，不携带账号昵称等其它信息；token/id 都编码。
    const server = normalizeServer(readCallback(options.getServer))
    const account = readCallback(options.getAccount).trim()
    const token = readCallback(options.getToken).trim()
    return `${server}/accounts/${encodeURIComponent(account)}/drive/files/${encodeURIComponent(id)}?token=${encodeURIComponent(token)}`
  }

  async function updateFile(
    id: string,
    patch: { name?: string; folderId?: string | null },
  ): Promise<DriveFile> {
    const config = resolveConfig(options)
    // folderId 显式 null = 移到根；undefined = 不动
    const body: Record<string, string | null> = {}
    if (patch.name !== undefined) body.name = patch.name
    if (patch.folderId !== undefined) body.folderId = patch.folderId
    const response = await request(config, {
      method: 'PATCH',
      path: `/files/${encodeURIComponent(id)}`,
      query: '',
      headers: jsonHeaders(config.token),
      body: JSON.stringify(body),
    })
    return parseFile(unwrapEntity(response.payload, 'file'), response.status)
  }

  async function deleteFile(id: string): Promise<void> {
    const config = resolveConfig(options)
    await request(config, {
      method: 'DELETE',
      path: `/files/${encodeURIComponent(id)}`,
      query: '',
      headers: authHeaders(config.token),
    })
  }

  return { list, createFolder, updateFolder, deleteFolder, upload, importFromChat, downloadUrl, updateFile, deleteFile }
}
