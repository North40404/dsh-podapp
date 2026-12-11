// 把壳打包成可双击运行的 Pod.exe。
//
// 为什么需要它：electron.exe 本身只是运行时，必须带参数才知道加载哪个 app。
// 双击 electron.exe 等于"启动了浏览器但没给网址"，自然什么都不会开。

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, verifyFreshness } from '../scripts/build.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WEB_SRC = path.join(HERE, '..', 'web')
const WEB_DEST = path.join(HERE, 'web')
const OUT = path.join(HERE, 'dist')

// 0. 先构建 TS 并校验产物新鲜度，避免把旧 JS 打进 Pod.exe
try {
  build()
  verifyFreshness()
} catch (error) {
  console.error(`构建失败：${error?.message ?? error}`)
  process.exit(1)
}

if (!fs.existsSync(WEB_SRC)) {
  console.error(`找不到界面目录：${WEB_SRC}`)
  process.exit(1)
}

// 1. 把界面复制进壳目录：打包时只会带壳目录，../web 不在范围内
console.log('复制界面 → shell-windows/web')
fs.rmSync(WEB_DEST, { recursive: true, force: true })
fs.cpSync(WEB_SRC, WEB_DEST, { recursive: true })

// 2. 打包
console.log('开始打包（约 1~2 分钟）…')
// 直接用 node 跑打包器入口：沙箱里 spawn npx.cmd 会 EINVAL
execFileSync(
  process.execPath,
  [
    path.join(HERE, 'node_modules', '@electron', 'packager', 'bin', 'electron-packager.mjs'),
    '.',
    'Pod',
    '--platform=win32',
    '--arch=x64',
    '--out=dist',
    '--overwrite',
    '--prune=true',
    '--ignore=node_modules/electron$',
    '--ignore=node_modules/@electron/packager',
  ],
  { cwd: HERE, stdio: 'inherit' },
)

const exe = path.join(OUT, 'Pod-win32-x64', 'Pod.exe')
if (!fs.existsSync(exe)) {
  console.error(`打包结束但没找到 ${exe}`)
  process.exit(1)
}
console.log(`\n完成：${exe}`)
console.log('双击这个 exe 就能启动，不需要命令行，也不会弹黑框。')
