// 开发用静态预览服务器：托管 web/ 目录（含 web/build/ 构建产物）。
//
// 用法：node scripts/serve.mjs [端口] [监听地址]
//   默认 http://127.0.0.1:8899；第二个参数传 0.0.0.0 可让手机同 WiFi 访问。
//
// 启动前会校验构建产物与源码一致；没构建或源码改过就报错，避免预览到旧 JS。
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, verifyFreshness } from './build.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', 'web')
const PORT = Number(process.argv[2] || 8899)
const HOST = process.argv[3] || '127.0.0.1'

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.json': 'application/json; charset=utf-8',
}

try {
  build()
  verifyFreshness()
} catch (error) {
  console.error(`构建检查失败：${error.message}`)
  process.exit(1)
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const relative = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '')
  const file = path.join(ROOT, relative)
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
  if (HOST === '0.0.0.0') console.log('           局域网：http://<本机 IP>:' + PORT)
})
