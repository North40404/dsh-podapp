// 手工组装可双击运行的 Pod.exe（不依赖 electron-packager）。
//
// Electron 的便携布局很简单：
//   Pod-win32-x64/
//   ├── Pod.exe                ← electron.exe 改名
//   ├── *.dll / *.pak / ...    ← 原样复制
//   └── resources/app/         ← 我们的应用（package.json + main.js + icon + web）
//
// 为什么不用 electron-packager：它会去 GitHub 下载 Electron，本机连不上，
// 而我们已经把 electron 解压在 node_modules 里，直接复用即可。

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, verifyFreshness } from '../scripts/build.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ELECTRON_DIST = path.join(HERE, 'node_modules', 'electron', 'dist')
const OUT_ROOT = path.join(HERE, 'dist')
const OUT = path.join(OUT_ROOT, 'Pod-win32-x64')
let APP_DIR = path.join(OUT, 'resources', 'app')

// 0. 先构建 TS：产物在 web/build/（不进仓库），并校验与源码一致，
//    避免把旧 JS 打进便携壳。
try {
  build()
  verifyFreshness()
} catch (error) {
  console.error(`构建失败：${error?.message ?? error}`)
  process.exit(1)
}

if (!fs.existsSync(path.join(ELECTRON_DIST, 'electron.exe'))) {
  console.error(`找不到 Electron 运行时：${ELECTRON_DIST}`)
  process.exit(1)
}

console.log('1/4 准备输出目录')
// 旧目录可能被正在运行的 Pod.exe 占用，或被沙箱 ACL 禁止删除：
// 删不掉就换一个带序号的新目录，而不是失败退出。
let out = OUT
try {
  if (fs.existsSync(out)) fs.rmSync(out, { recursive: true, force: true })
} catch {
  let index = 2
  while (fs.existsSync(`${OUT}-${index}`)) index += 1
  out = `${OUT}-${index}`
  console.warn(`旧目录无法删除（可能程序还在运行），改用 ${path.basename(out)}`)
}
fs.mkdirSync(out, { recursive: true })

console.log('2/4 复制 Electron 运行时')
fs.cpSync(ELECTRON_DIST, out, { recursive: true, filter: (src) => !src.endsWith('default_app.asar') })

console.log('3/4 改名 Pod.exe')
fs.renameSync(path.join(out, 'electron.exe'), path.join(out, 'Pod.exe'))

console.log('4/4 放入应用')
APP_DIR = path.join(out, 'resources', 'app')
fs.mkdirSync(APP_DIR, { recursive: true })
for (const file of ['main.js', 'preload.js', 'icon.png']) {
  const src = path.join(HERE, file)
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(APP_DIR, file))
}
// 打包版只带生产依赖：这里没有运行时依赖，package.json 精简成一个入口声明即可
fs.writeFileSync(
  path.join(APP_DIR, 'package.json'),
  JSON.stringify(
    {
      name: 'pod',
      productName: 'Pod',
      version: '0.1.0',
      main: 'main.js',
    },
    null,
    2,
  ),
  'utf8',
)

// 每次都从源码目录 ../web 同步：否则会打进上一次留下的旧副本，
// 构建"成功"但发的是旧代码（线上踩过）。
const webSrc = path.join(HERE, '..', 'web')
const webDest = path.join(APP_DIR, 'web')
if (!fs.existsSync(path.join(webSrc, 'index.html'))) {
  console.error(`找不到界面源码：${webSrc}`)
  process.exit(1)
}
fs.cpSync(webSrc, webDest, { recursive: true })
// 顺手把源码副本也放到壳目录，方便下次对比
fs.rmSync(path.join(HERE, 'web'), { recursive: true, force: true })
fs.cpSync(webSrc, path.join(HERE, 'web'), { recursive: true })
console.log('界面已从 ../web 同步')

const exe = path.join(out, 'Pod.exe')
if (!fs.existsSync(exe)) {
  console.error('组装完成但没找到 Pod.exe')
  process.exit(1)
}
console.log(`\n完成：${exe}`)
console.log('双击这个 exe 即可启动，不需要命令行。')
