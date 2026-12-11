// 唯一构建入口：找 tsc → 编译 src/ 到 web/build/ → 写构建戳。
//
// 为什么产物不进仓库（干净优先）：克隆后必须 npm ci && npm run build 才能运行；
// 三端（浏览器/Android/Windows）的构建脚本都先调本脚本，并用 verifyFreshness()
// 拒绝旧产物，避免"改了源码但打出去的还是旧 JS"。
//
// 编译器定位顺序：POD_TSC 环境变量 → 仓库根 build.local.json（gitignore）→ node_modules/.bin
// 找不到就报错并提示安装方式，不静默降级。
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const ROOT = path.join(HERE, '..')
export const SRC = path.join(ROOT, 'src')
export const OUT = path.join(ROOT, 'web', 'build')
const BUILD_INFO = path.join(OUT, 'build.json')
const TSCONFIG = path.join(ROOT, 'tsconfig.json')

/** 找到 tsc 可执行文件；找不到抛错。 */
export function findTsc() {
  const fromEnv = process.env.POD_TSC
  if (fromEnv) {
    if (!fs.existsSync(fromEnv)) throw new Error(`POD_TSC 指向的文件不存在：${fromEnv}`)
    return fromEnv
  }
  const localConfig = path.join(ROOT, 'build.local.json')
  if (fs.existsSync(localConfig)) {
    const config = JSON.parse(fs.readFileSync(localConfig, 'utf8'))
    if (config.tsc) {
      if (!fs.existsSync(config.tsc)) throw new Error(`build.local.json 里的 tsc 不存在：${config.tsc}`)
      return config.tsc
    }
  }
  const bin = path.join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc')
  if (fs.existsSync(bin)) return bin
  throw new Error(
    '找不到 TypeScript 编译器。请任选一种：设置 POD_TSC；配置 build.local.json；或执行 npm install 安装 devDependencies。',
  )
}

/** src/ 下所有 .ts 文件内容的稳定哈希（按相对路径排序后拼接再哈希）。 */
export function srcHash() {
  if (!fs.existsSync(SRC)) throw new Error(`源码目录不存在：${SRC}`)
  const files = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && full.endsWith('.ts')) files.push(full)
    }
  }
  walk(SRC)
  files.sort()
  const hash = createHash('sha256')
  for (const file of files) {
    hash.update(path.relative(SRC, file).replace(/\\/g, '/'))
    hash.update('\0')
    hash.update(fs.readFileSync(file))
    hash.update('\0')
  }
  return { hash: hash.digest('hex'), count: files.length }
}

/** 读构建戳；不存在返回 null。 */
export function readBuildInfo() {
  try {
    return JSON.parse(fs.readFileSync(BUILD_INFO, 'utf8'))
  } catch {
    return null
  }
}

/** 校验产物与源码一致；三端构建脚本、serve、test 都先调它。 */
export function verifyFreshness() {
  const info = readBuildInfo()
  if (!info) throw new Error('web/build/build.json 不存在：请先运行 node scripts/build.mjs')
  const current = srcHash()
  if (info.srcHash !== current.hash) {
    throw new Error('构建产物与源码不一致（srcHash 不匹配）：请重新运行 node scripts/build.mjs')
  }
  const main = path.join(OUT, 'main.js')
  if (!fs.existsSync(main)) throw new Error('web/build/main.js 不存在：构建不完整')
  return info
}

/** 执行构建；失败抛错。 */
export function build() {
  const tsc = findTsc()
  fs.rmSync(OUT, { recursive: true, force: true })
  // Windows 上 tsc 是 .cmd 批处理，不能直接 spawn（EINVAL），也不要用 shell:true
  // （Node 会告警 DEP0190）；显式经 cmd.exe 调用。
  const isWindowsShim = /\.(?:cmd|bat)$/i.test(tsc)
  const command = isWindowsShim ? 'cmd.exe' : tsc
  const args = isWindowsShim ? ['/d', '/s', '/c', tsc, '-p', TSCONFIG] : ['-p', TSCONFIG]
  const result = spawnSync(command, args, { cwd: ROOT, stdio: 'inherit' })
  if (result.status !== 0) throw new Error(`tsc 编译失败（exit=${result.status}）`)
  const { hash, count } = srcHash()
  // 只记录与构建相关的信息：不写本机编译器路径/Node 版本，
  // 因为 build.json 会随 web/ 一起进 APK 与 Electron 包。
  const info = {
    builtAt: new Date().toISOString(),
    srcHash: hash,
    srcFiles: count,
  }
  fs.mkdirSync(OUT, { recursive: true })
  fs.writeFileSync(BUILD_INFO, JSON.stringify(info, null, 2) + '\n')
  if (!fs.existsSync(path.join(OUT, 'main.js'))) throw new Error('构建后没有 web/build/main.js')
  return info
}

// 直接运行时才执行构建（被其它脚本 import 时不执行）
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const info = build()
    console.log(`构建完成：${info.srcFiles} 个源文件 → web/build/（srcHash ${info.srcHash.slice(0, 12)}）`)
  } catch (error) {
    console.error(String(error?.message ?? error))
    process.exit(1)
  }
}
