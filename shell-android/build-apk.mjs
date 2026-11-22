// 构建安卓 APK：同步界面 → 调 Gradle 打包 → 输出路径。
//
// 环境依赖（不再写死本机路径）：
//   ANDROID_HOME / ANDROID_SDK_ROOT  Android SDK 目录
//   JAVA_HOME                        JDK 17+（本项目用 21 验证）
//   GRADLE_BIN                       可选，gradle 可执行文件；缺省从 PATH 找 gradle
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WEB_SRC = path.join(HERE, '..', 'web')
const WEB_DEST = path.join(HERE, 'app', 'src', 'main', 'assets', 'web')

// ── 1. 同步界面（每次覆盖，避免打进旧副本）────────────────
if (!fs.existsSync(path.join(WEB_SRC, 'index.html'))) {
  console.error(`找不到界面源码：${WEB_SRC}`)
  process.exit(1)
}
fs.rmSync(WEB_DEST, { recursive: true, force: true })
fs.mkdirSync(WEB_DEST, { recursive: true })
fs.cpSync(WEB_SRC, WEB_DEST, { recursive: true })
console.log(`界面已同步 → ${WEB_DEST}`)

// ── 2. 环境检查 ────────────────────────────────────────────
const ANDROID_HOME = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || ''
if (!ANDROID_HOME || !fs.existsSync(ANDROID_HOME)) {
  console.error(
    '缺少 Android SDK：请设置 ANDROID_HOME（或 ANDROID_SDK_ROOT）指向 SDK 目录。\n' +
      '例：$env:ANDROID_HOME = "C:\\Android\\sdk"',
  )
  process.exit(1)
}

const JAVA_HOME = process.env.JAVA_HOME || ''
if (!JAVA_HOME || !fs.existsSync(JAVA_HOME)) {
  console.error(
    '缺少 JDK：请设置 JAVA_HOME 指向 JDK 17+ 目录。\n' +
      '例：$env:JAVA_HOME = "C:\\Java\\jdk-21"',
  )
  process.exit(1)
}

/** 找 gradle：GRADLE_BIN 优先，其次 PATH 里的 gradle / gradle.bat。 */
function resolveGradle() {
  const candidates = [
    process.env.GRADLE_BIN,
    process.platform === 'win32' ? 'gradle.bat' : 'gradle',
    'gradle',
  ].filter(Boolean)
  for (const candidate of candidates) {
    try {
      runGradle(candidate, ['--version'], { stdio: 'ignore' })
      return candidate
    } catch {
      // 试下一个
    }
  }
  return null
}

/**
 * Windows 上 .bat / .cmd 不能直接 execFileSync（抛 EINVAL），
 * 必须经 cmd.exe /c。这里统一包一层。
 */
function runGradle(command, args, options) {
  if (process.platform === 'win32' && /\.(bat|cmd)$/i.test(command)) {
    return execFileSync('cmd.exe', ['/c', command, ...args], options)
  }
  return execFileSync(command, args, options)
}

const gradle = resolveGradle()
if (!gradle) {
  console.error(
    '找不到 gradle：请安装 Gradle 8.x，或设置 GRADLE_BIN 指向 gradle 可执行文件。\n' +
      '例：$env:GRADLE_BIN = "C:\\Gradle\\gradle-8.7\\bin\\gradle.bat"',
  )
  process.exit(1)
}

// ── 3. 打包 ────────────────────────────────────────────────
console.log('开始构建（首次会下载 AndroidX 依赖，较慢）…')
try {
  runGradle(gradle, ['assembleDebug', '--no-daemon', '--console=plain'], {
    cwd: HERE,
    stdio: 'inherit',
    env: {
      ...process.env,
      ANDROID_HOME,
      ANDROID_SDK_ROOT: ANDROID_HOME,
      JAVA_HOME,
    },
  })
} catch (error) {
  console.error('构建失败：', String(error?.message ?? error))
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
console.log('发布签名：配置 shell-android/keystore.properties 后改用 gradle assembleRelease')
