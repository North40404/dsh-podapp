// 网盘 API client 的单元测试：node test/drive-client.test.mjs（先 node scripts/build.mjs）
//
// 被测模块只做 URL 拼装/请求发送/响应容错，不碰 DOM——这里用假的 fetchImpl 记录每次请求，
// 返回可控的 Response，把「编码、头、body、包裹/平铺响应、错误码」这些集成时最容易出错的
// 点锁死。响应形状以中继 relay-drive 定稿（2026-12-12）为准：
//   list → { ok, folder, folders, files, usage:{usedBytes,quotaBytes}, nextCursor }
//   单对象 → { ok, file } / { ok, folder }；错误 → { ok:false, code, message }
import assert from 'node:assert/strict'
import test from 'node:test'

import { DriveApiError, createDriveClient } from '../web/build/core/drive/client.js'

const SERVER = 'http://127.0.0.1:8800'
const ACCOUNT = 'u1'
const TOKEN = 'app-token'

/** 造一个 client；不传 fetchImpl 的用例（downloadUrl/未配置）不会真的发请求。 */
function makeClient({ fetchImpl, server = SERVER, account = ACCOUNT, token = TOKEN } = {}) {
  return createDriveClient({
    getServer: () => server,
    getAccount: () => account,
    getToken: () => token,
    fetchImpl,
  })
}

/** JSON 响应（中继 sendJson 就是 application/json）。 */
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/**
 * 记录请求并按预置队列返回响应的 fetchImpl。
 *
 * 队列元素可以是 Response，也可以是 (call) => Response/throw 的函数——
 * 网络错误、非 JSON 页面这类特殊响应用它构造。
 */
function scriptedFetch(responses) {
  const calls = []
  const queue = responses.slice()
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init })
    if (queue.length === 0) throw new Error(`没有预置响应：第 ${calls.length} 次请求 ${url}`)
    const next = queue.shift()
    return typeof next === 'function' ? next({ url, init }) : next
  }
  return { calls, fetchImpl }
}

/** 上传用 Blob（Node 18+ 全局有 Blob，类型不传就是空串）。 */
function makeBlob(text, type = '') {
  return new Blob([text], { type })
}

/** 中继定稿的单个文件响应（包一层 file）。 */
function filePayload(overrides = {}) {
  return {
    ok: true,
    file: {
      id: 'f'.repeat(32),
      folderId: null,
      name: '设计稿.pdf',
      mime: 'application/pdf',
      size: 1234,
      uploader: 'u1',
      uploaderRole: 'app',
      createdAt: 1,
      updatedAt: 2,
      ...overrides,
    },
  }
}

/** 中继定稿的单个文件夹响应（包一层 folder）。 */
function folderPayload(overrides = {}) {
  return {
    ok: true,
    folder: { id: 'a'.repeat(32), name: '项目资料', parentId: null, createdAt: 3, ...overrides },
  }
}

/** 取 promise 的失败值；成功则让测试直接失败（比 assert.rejects 的谓词断言更直观）。 */
async function captureError(promise) {
  try {
    await promise
  } catch (error) {
    return error
  }
  assert.fail('预期抛 DriveApiError，但请求成功了')
}

test('list 根目录：GET、无多余 query、带 Authorization，usage 映射成 used/quota', async () => {
  const { calls, fetchImpl } = scriptedFetch([
    () =>
      jsonResponse({
        ok: true,
        folder: null,
        folders: [],
        files: [],
        usage: { usedBytes: 1024, quotaBytes: 1024 * 1024 },
        nextCursor: null,
      }),
  ])
  const page = await makeClient({ fetchImpl }).list()

  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `${SERVER}/accounts/u1/drive`)
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].init.headers.authorization, `Bearer ${TOKEN}`)
  assert.equal(calls[0].init.body, undefined)
  assert.deepEqual(page, {
    folders: [],
    files: [],
    usage: { used: 1024, quota: 1024 * 1024 },
    nextCursor: null,
  })
})

test('list 带 folder/query/cursor/limit：query 编码正确、空值不拼、limit 不 clamp', async () => {
  const { calls, fetchImpl } = scriptedFetch([
    () => jsonResponse({ ok: true, folders: [], files: [], usage: {}, nextCursor: null }),
    () => jsonResponse({ ok: true, folders: [], files: [], usage: {}, nextCursor: null }),
    () => jsonResponse({ ok: true, folders: [], files: [], usage: {}, nextCursor: null }),
  ])
  const client = makeClient({ fetchImpl })

  await client.list({ folderId: 'f/1 2', query: '  报告 2026&x  ', cursor: 'cur+/=', limit: 200 })
  assert.equal(
    calls[0].url,
    `${SERVER}/accounts/u1/drive?folder=f%2F1%202&q=${encodeURIComponent('报告 2026&x')}&cursor=cur%2B%2F%3D&limit=200`,
  )
  // limit 是原样下发：200 是服务端上限，这里不截断；传 500 也照发（由服务端决定拒绝还是 clamp）
  await client.list({ limit: 500 })
  assert.match(calls[1].url, /[?&]limit=500$/)
  // null/空白 query/空串 cursor/0 limit 都不拼参数（folderId 为 null 表示根，也不拼）
  await client.list({ folderId: null, query: '   ', cursor: null, limit: 0 })
  assert.equal(calls[2].url, `${SERVER}/accounts/u1/drive`)
})

test('list 未知字段/缺字段容错：多余字段忽略、缺数组/usage/cursor 按默认值、空 body 不炸', async () => {
  const full = scriptedFetch([
    () =>
      jsonResponse({
        ok: true,
        // 当前文件夹信息不在 DriveListPage 契约里，应当被忽略（main.ts 自己维护面包屑）
        folder: { id: 'cur-folder', name: '当前文件夹', parentId: null, createdAt: 9, fileCount: 2 },
        folders: [
          { id: 'fd1', name: '子文件夹', parentId: 'cur-folder', createdAt: 7, fileCount: 3, unknown: true },
        ],
        files: [
          {
            id: 'fi1',
            name: 'a.txt',
            mime: 'text/plain',
            size: 5,
            folderId: 'fd1',
            uploader: 'u1',
            uploaderRole: 'app',
            createdAt: 1,
            updatedAt: 2,
            extra: { deep: true },
          },
        ],
        usage: { usedBytes: 5, quotaBytes: 50 },
        nextCursor: 'cursor-1',
        ignored: 'x',
      }),
  ])
  assert.deepEqual(await makeClient({ fetchImpl: full.fetchImpl }).list(), {
    folders: [{ id: 'fd1', name: '子文件夹', parentId: 'cur-folder', createdAt: 7 }],
    files: [
      {
        id: 'fi1',
        name: 'a.txt',
        mime: 'text/plain',
        size: 5,
        folderId: 'fd1',
        uploader: 'u1',
        uploaderRole: 'app',
        createdAt: 1,
        updatedAt: 2,
      },
    ],
    usage: { used: 5, quota: 50 },
    nextCursor: 'cursor-1',
  })

  // 只剩 ok：列表字段全缺省 → 空数组 / 0 / null
  const empty = scriptedFetch([() => jsonResponse({ ok: true })])
  assert.deepEqual(await makeClient({ fetchImpl: empty.fetchImpl }).list(), {
    folders: [],
    files: [],
    usage: { used: 0, quota: 0 },
    nextCursor: null,
  })

  // 显式 null 等价于缺省（容器字段为 null 时按空处理，不按结构错误）
  const nulls = scriptedFetch([() => jsonResponse({ ok: true, folders: null, files: null, usage: null })])
  assert.deepEqual(await makeClient({ fetchImpl: nulls.fetchImpl }).list(), {
    folders: [],
    files: [],
    usage: { used: 0, quota: 0 },
    nextCursor: null,
  })

  // usage 兼容契约里的 { used, quota }；nextCursor 空串归一为 null
  const alias = scriptedFetch([
    () => jsonResponse({ ok: true, folders: [], files: [], usage: { used: 7, quota: 70 }, nextCursor: '' }),
  ])
  const aliasPage = await makeClient({ fetchImpl: alias.fetchImpl }).list()
  assert.deepEqual(aliasPage.usage, { used: 7, quota: 70 })
  assert.equal(aliasPage.nextCursor, null)

  // 2xx 但没有响应体（DELETE 类语义）：按成功返回空页，不报 bad_response
  const emptyBody = scriptedFetch([() => new Response('', { status: 200 })])
  assert.deepEqual(await makeClient({ fetchImpl: emptyBody.fetchImpl }).list(), {
    folders: [],
    files: [],
    usage: { used: 0, quota: 0 },
    nextCursor: null,
  })
})

test('createFolder/updateFolder/deleteFolder：方法、JSON body、URL 编码正确（兼容平铺响应）', async () => {
  const { calls, fetchImpl } = scriptedFetch([
    () => jsonResponse(folderPayload()),
    () => jsonResponse(folderPayload({ id: 'child-folder', name: '子文件夹', parentId: 'parent-folder' })),
    () => jsonResponse(folderPayload({ name: '新名字' })),
    () => jsonResponse(folderPayload({ parentId: 'p2' })),
    () => jsonResponse({ ok: true, id: 'fold-3', mode: 'move', movedFiles: 2, deletedFiles: 0 }),
    // 平铺响应（没有 folder 包裹）也要能解析：中继早期接口就是这个风格
    () => jsonResponse({ ok: true, id: 'flat-folder', name: '平铺文件夹', parentId: null, createdAt: 9 }),
  ])
  const client = makeClient({ fetchImpl })

  const created = await client.createFolder('项目 资料/2026', null)
  assert.equal(calls[0].url, `${SERVER}/accounts/u1/drive/folders`)
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers.authorization, `Bearer ${TOKEN}`)
  assert.equal(calls[0].init.headers['content-type'], 'application/json')
  // parentId 为 null 表示根目录：不发这个字段（中继缺省就是根）
  assert.deepEqual(JSON.parse(calls[0].init.body), { name: '项目 资料/2026' })
  assert.deepEqual(created, { id: 'a'.repeat(32), name: '项目资料', parentId: null, createdAt: 3 })

  const child = await client.createFolder('子文件夹', 'parent-folder')
  assert.deepEqual(JSON.parse(calls[1].init.body), { name: '子文件夹', parentId: 'parent-folder' })
  assert.equal(child.parentId, 'parent-folder')

  const renamed = await client.updateFolder('fold/1', { name: '新名字' })
  assert.equal(calls[2].url, `${SERVER}/accounts/u1/drive/folders/fold%2F1`)
  assert.equal(calls[2].init.method, 'PATCH')
  assert.equal(calls[2].init.headers['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(calls[2].init.body), { name: '新名字' })
  assert.equal(renamed.name, '新名字')

  // parentId: null 是「移到根」，必须显式出现在 body 里（undefined 才表示不动）
  await client.updateFolder('fold-2', { parentId: null })
  assert.deepEqual(JSON.parse(calls[3].init.body), { parentId: null })

  const deleted = await client.deleteFolder('fold-3')
  assert.equal(deleted, undefined)
  assert.equal(calls[4].url, `${SERVER}/accounts/u1/drive/folders/fold-3`)
  assert.equal(calls[4].init.method, 'DELETE')
  assert.equal(calls[4].init.body, undefined)

  const flat = await client.createFolder('平铺文件夹')
  assert.deepEqual(flat, { id: 'flat-folder', name: '平铺文件夹', parentId: null, createdAt: 9 })
})

test('deleteFolder purge：显式 purge 才带 ?mode=purge，默认/显式 false 都不带', async () => {
  const { calls, fetchImpl } = scriptedFetch([
    () => jsonResponse({ ok: true, id: 'fold-1', mode: 'purge', movedFiles: 0, deletedFiles: 3 }),
    () => jsonResponse({ ok: true, id: 'fold-1', mode: 'move', movedFiles: 2, deletedFiles: 0 }),
    () => jsonResponse({ ok: true, id: 'fold-1', mode: 'move', movedFiles: 2, deletedFiles: 0 }),
  ])
  const client = makeClient({ fetchImpl })

  await client.deleteFolder('fold-1', { purge: true })
  await client.deleteFolder('fold-1')
  await client.deleteFolder('fold-1', { purge: false })

  assert.equal(calls[0].url, `${SERVER}/accounts/u1/drive/folders/fold-1?mode=purge`)
  assert.equal(calls[1].url, `${SERVER}/accounts/u1/drive/folders/fold-1`)
  assert.equal(calls[2].url, `${SERVER}/accounts/u1/drive/folders/fold-1`)
})

test('upload：裸 Blob body、x-file-name URL 编码、content-type 取 mime/blob.type、可选 x-folder-id', async () => {
  const { calls, fetchImpl } = scriptedFetch([
    () => jsonResponse(filePayload()),
    () => jsonResponse(filePayload({ id: 'b'.repeat(32), name: 'raw.bin', mime: 'application/octet-stream', size: 1 })),
    () => jsonResponse(filePayload()),
  ])
  const client = makeClient({ fetchImpl })
  const blob = makeBlob('hello', 'text/plain')

  const file = await client.upload({ blob, name: '报告 2026.pdf', folderId: 'fold-1' })
  assert.equal(calls[0].url, `${SERVER}/accounts/u1/drive/files`)
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers.authorization, `Bearer ${TOKEN}`)
  assert.equal(calls[0].init.headers['x-file-name'], encodeURIComponent('报告 2026.pdf'))
  assert.equal(calls[0].init.headers['x-folder-id'], 'fold-1')
  assert.equal(calls[0].init.headers['content-type'], 'text/plain')
  // body 就是 Blob 本身（裸字节，不是 FormData/multipart）
  assert.equal(calls[0].init.body, blob)
  assert.deepEqual(file, {
    id: 'f'.repeat(32),
    folderId: null,
    name: '设计稿.pdf',
    mime: 'application/pdf',
    size: 1234,
    uploader: 'u1',
    uploaderRole: 'app',
    createdAt: 1,
    updatedAt: 2,
  })

  // 没给 mime、Blob.type 也是空：content-type 兜底 application/octet-stream；folderId 缺省不带头
  await client.upload({ blob: makeBlob('x'), name: 'raw.bin' })
  assert.equal(calls[1].init.headers['content-type'], 'application/octet-stream')
  assert.equal('x-folder-id' in calls[1].init.headers, false)

  // 显式 mime 优先于 Blob.type
  await client.upload({ blob, name: 'x.pdf', mime: 'application/pdf' })
  assert.equal(calls[2].init.headers['content-type'], 'application/pdf')
})

test('importFromChat：POST /drive/import，body {sourceFileId, folderId?}，服务端 import 不传 Blob', async () => {
  const { calls, fetchImpl } = scriptedFetch([
    () => jsonResponse(filePayload()),
    () => jsonResponse(filePayload({ id: 'c'.repeat(32), name: '聊天附件.pdf' })),
    () => jsonResponse(filePayload({ id: 'd'.repeat(32) })),
  ])
  const client = makeClient({ fetchImpl })

  const first = await client.importFromChat('source-file-1')
  assert.equal(calls[0].url, `${SERVER}/accounts/u1/drive/import`)
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers['content-type'], 'application/json')
  assert.equal(calls[0].init.headers.authorization, `Bearer ${TOKEN}`)
  assert.deepEqual(JSON.parse(calls[0].init.body), { sourceFileId: 'source-file-1' })
  assert.equal(first.id, 'f'.repeat(32))

  // folderId 非空才拼进 body；null/undefined 都不带（落根目录）
  await client.importFromChat('source-file-2', 'folder-1')
  assert.deepEqual(JSON.parse(calls[1].init.body), { sourceFileId: 'source-file-2', folderId: 'folder-1' })
  await client.importFromChat('source-file-3', null)
  assert.deepEqual(JSON.parse(calls[2].init.body), { sourceFileId: 'source-file-3' })
})

test('downloadUrl：只带 token 查询参数，id/token/account 都 URL 编码、尾斜杠归一', () => {
  const client = makeClient({ server: `${SERVER}/`, token: 'a+b&=c d' })
  const url = client.downloadUrl('file/1 2')
  assert.equal(url, `${SERVER}/accounts/u1/drive/files/file%2F1%202?token=a%2Bb%26%3Dc%20d`)
  // 只有一个 token 参数：编码后的 token 里不会再有 & 把查询串拆开
  assert.equal(url.slice(url.indexOf('?') + 1), 'token=a%2Bb%26%3Dc%20d')

  const encodedAccount = makeClient({ account: 'u 1', token: 't' }).downloadUrl('x')
  assert.equal(encodedAccount, `${SERVER}/accounts/u%201/drive/files/x?token=t`)
})

test('updateFile/deleteFile：PATCH/DELETE、只带显式字段、folderId:null 表示移到根', async () => {
  const { calls, fetchImpl } = scriptedFetch([
    () => jsonResponse(filePayload({ name: '新.pdf' })),
    () => jsonResponse(filePayload({ folderId: null })),
    () => jsonResponse({ ok: true, id: 'fi1' }),
  ])
  const client = makeClient({ fetchImpl })

  const renamed = await client.updateFile('fi/1', { name: '新.pdf' })
  assert.equal(calls[0].url, `${SERVER}/accounts/u1/drive/files/fi%2F1`)
  assert.equal(calls[0].init.method, 'PATCH')
  assert.equal(calls[0].init.headers['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(calls[0].init.body), { name: '新.pdf' })
  assert.equal(renamed.name, '新.pdf')

  await client.updateFile('fi1', { folderId: null })
  assert.deepEqual(JSON.parse(calls[1].init.body), { folderId: null })

  const deleted = await client.deleteFile('fi1')
  assert.equal(deleted, undefined)
  assert.equal(calls[2].url, `${SERVER}/accounts/u1/drive/files/fi1`)
  assert.equal(calls[2].init.method, 'DELETE')
  assert.equal(calls[2].init.body, undefined)
})

test('HTTP 错误：优先用响应体 error/code，缺失时 http_<status>，2xx 的 ok:false 也算错误', async () => {
  async function expectError(response, expectedCode, expectedStatus) {
    const { fetchImpl } = scriptedFetch([response])
    const error = await captureError(makeClient({ fetchImpl }).list())
    assert.ok(error instanceof DriveApiError)
    assert.ok(error instanceof Error)
    assert.equal(error.code, expectedCode)
    assert.equal(error.status, expectedStatus)
    assert.equal(typeof error.message, 'string')
  }

  // 契约示例：{ ok:false, error } —— 错误体只在非 2xx 时也照样取 error 字段
  await expectError(
    () => jsonResponse({ ok: false, error: 'quota_exceeded' }, 413),
    'quota_exceeded',
    413,
  )
  // 中继现有习惯：错误码在 code 字段
  await expectError(
    () => jsonResponse({ ok: false, code: 'folder_not_found', message: '文件夹不存在' }, 404),
    'folder_not_found',
    404,
  )
  // 没有任何错误码 → 用 HTTP 状态拼
  await expectError(() => jsonResponse({ ok: false }, 500), 'http_500', 500)
  // 2xx 但 body.ok === false（防御中继状态码用错）：同样抛错，不冒充成功
  await expectError(() => jsonResponse({ ok: false, error: 'invalid_name' }, 200), 'invalid_name', 200)
  // 非 2xx + 非 JSON 错误页：用状态码，不要吞成 bad_response
  await expectError(() => new Response('<html>bad gateway</html>', { status: 502 }), 'http_502', 502)
})

test('非 JSON/缺字段：bad_response，status 用真实 HTTP 状态', async () => {
  async function expectBadResponse(response, run = (client) => client.list()) {
    const { fetchImpl } = scriptedFetch([response])
    const error = await captureError(run(makeClient({ fetchImpl })))
    assert.ok(error instanceof DriveApiError)
    assert.equal(error.code, 'bad_response')
    assert.equal(error.status, 200)
  }

  await expectBadResponse(() => new Response('not json', { status: 200 }))
  // JSON 但不是对象（中继约定永远返回对象）
  await expectBadResponse(() => jsonResponse([]))
  // 条目缺必需 id：没法操作，宁可报错
  await expectBadResponse(() => jsonResponse({ ok: true, folders: [], files: [{ name: '没有 id' }] }))
  // folders/files 不是数组：结构错误
  await expectBadResponse(() => jsonResponse({ ok: true, folders: [], files: 'nope' }))
  // 单对象接口的包裹缺失/解析不出文件夹
  await expectBadResponse(() => jsonResponse({ ok: true }), (client) => client.createFolder('x'))
})

test('fetch 抛错：network / status 0（断网时 UI 可提示重试）', async () => {
  const offline = scriptedFetch([
    () => {
      throw new TypeError('Failed to fetch')
    },
  ])
  const error = await captureError(makeClient({ fetchImpl: offline.fetchImpl }).list())
  assert.ok(error instanceof DriveApiError)
  assert.equal(error.code, 'network')
  assert.equal(error.status, 0)

  // 上传/删除也走同一层错误换算（Promise.reject 与同步 throw 都要接住）
  const rejected = scriptedFetch([() => Promise.reject(new Error('断网'))])
  const deleteError = await captureError(makeClient({ fetchImpl: rejected.fetchImpl }).deleteFile('x'))
  assert.equal(deleteError.code, 'network')
  assert.equal(deleteError.status, 0)
})

test('未登录（server/account/token 为空）：not_configured 且不发请求；downloadUrl 仍同步返回串', async () => {
  let called = 0
  const fetchImpl = async () => {
    called += 1
    return jsonResponse({ ok: true })
  }
  const error = await captureError(makeClient({ fetchImpl, token: '' }).list())
  assert.ok(error instanceof DriveApiError)
  assert.equal(error.code, 'not_configured')
  assert.equal(error.status, 0)
  assert.equal(called, 0, '未配置时不应发出请求')

  // downloadUrl 是纯拼串：调用方只在已登录时用，不抛错（空值原样出现，便于排查）
  assert.equal(makeClient({ server: '', account: '', token: '' }).downloadUrl('x'), '/accounts//drive/files/x?token=')
})
