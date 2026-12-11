// 构建安卓 APK：同步界面 → 调 Gradle 打包 → 输出路径。
// 依赖本机已安装的 Android SDK / JDK / Gradle，通过环境变量传入：
//   ANDROID_HOME（或 ANDROID_SDK_ROOT）、JAVA_HOME；GRADLE 可选（默认从 PATH 找 gradle）。
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, verifyFreshness } from '../scripts/build.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WEB_SRC = path.join(HERE, '..', 'web')
const WEB_DEST = path.join(HERE, 'app', 'src', 'main', 'assets', 'web')
const GRADLE = process.env.GRADLE || (process.platform === 'win32' ? 'gradle.bat' : 'gradle')
const ANDROID_HOME = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || ''
const JAVA_HOME = process.env.JAVA_HOME || ''

// 0. 先构建 TS：产物在 web/build/（不进仓库），并校验与源码一致，
//    避免把旧 JS 打进 APK。
try {
  build()
  verifyFreshness()
} catch (error) {
  console.error(`构建失败：${error?.message ?? error}`)
  process.exit(1)
}

// 1. 同步界面（每次覆盖，避免打进旧副本——桌面壳踩过这个坑）
if (!fs.existsSync(path.join(WEB_SRC, 'index.html'))) {
  console.error(`找不到界面源码：${WEB_SRC}`)
  process.exit(1)
}
fs.rmSync(WEB_DEST, { recursive: true, force: true })
fs.mkdirSync(WEB_DEST, { recursive: true })
fs.cpSync(WEB_SRC, WEB_DEST, { recursive: true })
console.log(`界面已同步 → ${WEB_DEST}`)

// 2. 环境检查
if (!ANDROID_HOME) {
  console.error('缺少 ANDROID_HOME（或 ANDROID_SDK_ROOT）')
  process.exit(1)
}
if (!JAVA_HOME) {
  console.error('缺少 JAVA_HOME')
  process.exit(1)
}
for (const [name, value] of [['Android SDK', ANDROID_HOME], ['JDK', JAVA_HOME]]) {
  if (!fs.existsSync(value)) {
    console.error(`缺少 ${name}：${value}`)
    process.exit(1)
  }
}

// 3. 打包
console.log('开始构建（首次会下载 AndroidX 依赖，较慢）…')
const log = []
// Windows 上 .bat 不能直接 execFileSync（spawnSync EINVAL），必须经 cmd.exe /c
const useCmd = /\.(bat|cmd)$/i.test(GRADLE)
const gradleArgs = ['assembleDebug', '--no-daemon', '--console=plain']
try {
  execFileSync(
    useCmd ? 'cmd.exe' : GRADLE,
    useCmd ? ['/c', GRADLE, ...gradleArgs] : gradleArgs,
    {
      cwd: HERE,
      stdio: 'inherit',
      env: {
        ...process.env,
        ANDROID_HOME,
        ANDROID_SDK_ROOT: ANDROID_HOME,
        JAVA_HOME,
      },
    },
  )
} catch (error) {
  log.push(String(error?.message ?? error))
  console.error('构建失败：', log.join('\n'))
  process.exit(1)
}

const apk = path.join(HERE, 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk')
if (!fs.existsSync(apk)) {
  console.error(`构建完成但没找到 APK：${apk}`)
  process.exit(1)
}
const size = (fs.statSync(apk).size / 1024 / 1024).toFixed(1)
console.log(`\n完成：${apk}（${size} MB）`)
console.log(`安装：adb install -r "${apk}"`)
