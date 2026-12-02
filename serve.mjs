// 开发用的静态预览服务器：把 web/ 目录跑起来，浏览器访问 http://127.0.0.1:8899
//
// 为什么不直接双击 index.html：file:// 下 fetch 到桥接会被当成跨源，
// 有些浏览器对 null origin 的预检更严格；用 http 起一个静态服务最省事。
//
// 用法：node serve.mjs [端口]

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'web')
const PORT = Number(process.argv[2] || 8899)
/** 监听地址：默认对外（手机同 WiFi 也能开），第二个参数传 127.0.0.1 可收回来只给本机 */
const HOST = process.argv[3] || '0.0.0.0'

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  // app.js 会 import './archive.mjs'；.mjs 不声明成 JS，浏览器会拒收整个模块
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const relative = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '')
  const file = path.join(ROOT, relative)
  // 防目录穿越
  if (!file.startsWith(ROOT)) {
    res.writeHead(403).end('forbidden')
    return
  }
  fs.readFile(file, (error, data) => {
    if (error) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found')
      return
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'cache-control': 'no-store',
    })
    res.end(data)
  })
})

server.listen(PORT, HOST, () => {
  console.log(`Pod App 预览：http://127.0.0.1:${PORT}`)
  if (HOST === '0.0.0.0') console.log(`           局域网：http://<本机 IP>:${PORT}`)
})
