// 下载 Electron 发行包。
//
// 为什么不用 curl：本机 curl 走 schannel，报 SEC_E_NO_CREDENTIALS；
// Node 自带 TLS 栈不受影响。

import fs from 'node:fs'
import path from 'node:path'

const url = process.argv[2]
const out = process.argv[3]

if (!url || !out) {
  console.error('用法: node download-electron.mjs <url> <目标文件>')
  process.exit(1)
}

const target = path.resolve(out)
fs.mkdirSync(path.dirname(target), { recursive: true })

console.log(`开始下载 ${url}`)
const response = await fetch(url)
if (!response.ok) {
  console.error(`HTTP ${response.status} ${response.statusText}`)
  process.exit(1)
}

const total = Number(response.headers.get('content-length') || 0)
const stream = response.body
const file = fs.createWriteStream(target)

let received = 0
let lastReport = 0
for await (const chunk of stream) {
  file.write(chunk)
  received += chunk.length
  const now = Date.now()
  if (now - lastReport > 2000) {
    lastReport = now
    const pct = total ? ((received / total) * 100).toFixed(1) : '?'
    console.log(`  ${(received / 1024 / 1024).toFixed(1)} MB / ${(total / 1024 / 1024).toFixed(1)} MB (${pct}%)`)
  }
}
await new Promise((resolve) => file.end(resolve))
console.log(`完成：${target}（${(received / 1024 / 1024).toFixed(1)} MB）`)
