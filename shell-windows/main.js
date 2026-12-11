// Pod App 的 Windows 桌面壳。
//
// 职责边界（见《Pod App 设计需求》第三章）：
//   · 壳只负责：窗口、托盘、通知、进程常驻
//   · 界面与逻辑都在 web/ 里，壳不写业务
//
// 为什么不直接 loadFile('index.html')：
//   file:// 下的 fetch 带 Authorization 头更容易被策略挡住，
//   起一个内部静态服务器（随机端口）可以让页面处在正常的 http 源里。

const { app, BrowserWindow, Tray, Menu, nativeImage, shell, ipcMain } = require('electron')
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')

// 开发时界面在 ../web；打包后会被复制进 ./web（见 package-win.mjs）
const LOCAL_WEB = path.join(__dirname, 'web')
const DEV_WEB = path.join(__dirname, '..', 'web')
const WEB_ROOT = fs.existsSync(LOCAL_WEB) ? LOCAL_WEB : DEV_WEB
const MIME = {
  '.html': 'text/html; charset=utf-8',
  // .js 与 .mjs 都必须是 JS MIME：app.js 是 type=module，它 import 的 ./*.mjs
  // 一旦被当成 application/octet-stream，整棵模块图直接加载失败（白壳、无交互）。
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  // KaTeX 的字体：MIME 不对时部分内核会拒绝解码（公式显示成方块）
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
}

const BOOT_LOG = require('node:path').join(__dirname, 'boot.log')
function boot(message) {
  try {
    require('node:fs').appendFileSync(BOOT_LOG, `${new Date().toISOString()} ${message}\n`)
  } catch {
    // 诊断用，失败无所谓
  }
}
boot('main.js 已加载')
app.on('ready', () => boot('app ready'))
process.on('uncaughtException', (error) => boot('uncaughtException: ' + (error?.stack ?? error)))
process.on('unhandledRejection', (error) => boot('unhandledRejection: ' + (error?.stack ?? error)))

// 渲染进程启动失败（render-process-gone: launch-failed / exitCode 18）的兜底：
// 某些环境（安全软件、受限账户、虚拟化）不允许 Chromium 的沙箱子进程启动。
// 关掉沙箱后渲染进程能正常拉起；代价是少了渲染层隔离。
// 注意：本项目只加载自带的本地界面，不执行外部内容，这个取舍可以接受。
app.commandLine.appendSwitch('no-sandbox')
app.disableHardwareAcceleration()
// 关掉 GPU 着色器磁盘缓存：多个实例（或残留实例）会抢同一个缓存文件，
// 从而在控制台刷一条 "另一个程序正在使用此文件" 的告警。关掉只是少了点加速。
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache')
let mainWindow = null
let tray = null
let server = null
let serverPort = 0
/** 关闭窗口时是否真的退出（托盘菜单里会置 true）。 */
let quitting = false

// ── 内部静态服务器 ─────────────────────────────────────
function startStaticServer() {
  return new Promise((resolve, reject) => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const relative = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '')
      const file = path.join(WEB_ROOT, relative)
      if (!file.startsWith(WEB_ROOT)) {
        res.writeHead(403).end('forbidden')
        return
      }
      // 桌面壳的本地文件接口：界面用 fetch 调用，不需要 preload
      if (url.pathname.startsWith('/local/')) {
        void handleLocalApi(url, req, res)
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
    // 端口必须固定：localStorage 是按"源"隔离的，端口一变源就变，
    // 已配对的 token 会丢，等于每次启动都要重新配对。
    // 若被占用再退回随机端口（此时会丢一次配对，日志里会写明）。
    const PREFERRED_PORT = 17878
    const listen = (port) =>
      new Promise((res, rej) => {
        const onError = (error) => {
          server.removeListener('listening', onListening)
          rej(error)
        }
        const onListening = () => {
          server.removeListener('error', onError)
          res(server.address().port)
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(port, '127.0.0.1')
      })

    listen(PREFERRED_PORT)
      .then((port) => {
        serverPort = port
        resolve(port)
      })
      .catch(async (error) => {
        if (error?.code !== 'EADDRINUSE') return reject(error)
        console.warn(`端口 ${PREFERRED_PORT} 被占用，改用随机端口（本次需要重新配对）`)
        const port = await listen(0)
        serverPort = port
        resolve(port)
      })
  })
}

// ── 默认窗口尺寸 ──────────────────────────────────────
// 每次启动都用默认尺寸（不记忆上次），按屏幕工作区算比例，
// 这样高分辨率屏上不会显得过小，小屏上也不会超出屏幕。
function defaultBounds() {
  const area = require('electron').screen.getPrimaryDisplay().workAreaSize
  const width = Math.min(1100, Math.max(480, Math.round(area.width * 0.62)))
  const height = Math.min(820, Math.max(520, Math.round(area.height * 0.78)))
  return { width, height }
}
/** 桌面壳的本地文件 API。路径以 /local/ 开头，和界面同源。 */
async function handleLocalApi(url, req, res) {
  const send = (code, body, headers = {}) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers })
    res.end(JSON.stringify(body))
  }
  const id = url.searchParams.get('id') ?? ''

  try {
    if (url.pathname === '/local/dir') {
      send(200, { ok: true, dir: filesDir() })
      return
    }
    if (url.pathname === '/local/list') {
      const rows = []
      for (const entry of fs.readdirSync(filesDir())) {
        if (!entry.endsWith('.json')) continue
        try {
          rows.push(JSON.parse(fs.readFileSync(path.join(filesDir(), entry), 'utf8')))
        } catch {
          // 忽略坏文件
        }
      }
      send(200, { ok: true, items: rows })
      return
    }
    if (url.pathname === '/local/save' && req.method === 'POST') {
      if (!id) {
        send(400, { ok: false, error: 'missing_id' })
        return
      }
      const chunks = []
      await new Promise((resolve) => {
        req.on('data', (chunk) => chunks.push(chunk))
        req.on('end', resolve)
        req.on('error', resolve)
      })
      const buffer = Buffer.concat(chunks)
      fs.writeFileSync(fileBlobPath(id), buffer)
      fs.writeFileSync(
        fileMetaPath(id),
        JSON.stringify({
          id,
          name: url.searchParams.get('name') ?? '',
          mime: url.searchParams.get('mime') ?? 'application/octet-stream',
          size: buffer.length,
          savedAt: Date.now(),
        }),
        'utf8',
      )
      send(200, { ok: true, size: buffer.length })
      return
    }
    if (url.pathname === '/local/get') {
      try {
        const data = fs.readFileSync(fileBlobPath(id))
        const meta = JSON.parse(fs.readFileSync(fileMetaPath(id), 'utf8'))
        res.writeHead(200, {
          'content-type': meta.mime || 'application/octet-stream',
          'cache-control': 'no-store',
          'content-length': String(data.length),
        })
        res.end(data)
      } catch {
        send(404, { ok: false, error: 'not_found' })
      }
      return
    }
    if (url.pathname === '/local/clear' && req.method === 'POST') {
      for (const entry of fs.readdirSync(filesDir())) {
        try {
          fs.unlinkSync(path.join(filesDir(), entry))
        } catch {
          // 忽略
        }
      }
      send(200, { ok: true })
      return
    }
    if (url.pathname === '/local/reveal' && req.method === 'POST') {
      await shell.openPath(filesDir())
      send(200, { ok: true, dir: filesDir() })
      return
    }
    send(404, { ok: false, error: 'unknown_route' })
  } catch (error) {
    send(500, { ok: false, error: String(error?.message ?? error) })
  }
}

// ── 窗口 ──────────────────────────────────────────────
function createWindow() {
  const bounds = defaultBounds()
  mainWindow = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    center: true,
    minWidth: 420,
    minHeight: 480,
    title: 'Pod',
    backgroundColor: '#ffffff',
    show: false,
    webPreferences: {
      // 界面是我们自己的静态页，不需要 node 能力；
      // 文件读写只通过 preload 暴露的最小接口
      nodeIntegration: false,
      contextIsolation: true,
      // 必须关掉渲染进程沙箱：
      //   1) 主进程为绕过本机渲染进程启动失败，已经加了 --no-sandbox
      //   2) 两者同时存在时，preload 会被静默跳过、且不报错（实测）
      // 安全性由 contextIsolation + 最小 IPC 接口保证：界面只加载自带静态页
      sandbox: false,
      // 聊天界面不需要拼写检查，关闭可少一份字典与拼写服务常驻（内存优化 A3）
      spellcheck: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  })


  mainWindow.loadURL(`http://127.0.0.1:${serverPort}/`)
  mainWindow.once('ready-to-show', () => {
    boot('ready-to-show')
    mainWindow.show()
  })
  // 诊断：preload 自身报错时会走这里
  mainWindow.webContents.on('preload-error', (_event, preloadPath, error) => {
    boot(`preload 报错: ${preloadPath} → ${error?.message ?? error}`)
  })
  mainWindow.webContents.on('did-finish-load', () => {
    boot('页面加载完成')
  })
  mainWindow.webContents.on('did-fail-load', (_event, code, description) => {
    boot(`did-fail-load ${code} ${description}`)
  })
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    boot('render-process-gone: ' + JSON.stringify(details))
  })
  mainWindow.on('closed', () => boot('窗口已关闭'))

  // 外链交给系统浏览器，不在应用内开新窗口
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })

  // 关闭 = 收进托盘，而不是退出
  mainWindow.on('close', (event) => {
    if (quitting) return
    event.preventDefault()
    mainWindow.hide()
  })


  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

// ── 客户端文件目录 ─────────────────────────────────────
// 收发的文件留在本机自己的目录里，和桥接的交换区互不相干。
// 桌面端用 userData/files；安卓端将来换成应用私有目录，接口一致。
function filesDir() {
  const dir = path.join(app.getPath('userData'), 'files')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function fileMetaPath(id) {
  return path.join(filesDir(), `${id}.json`)
}

function fileBlobPath(id) {
  return path.join(filesDir(), `${id}.bin`)
}

function registerFileHandlers() {
  ipcMain.on('pod:preload-ok', () => boot('preload 已注入'))
  ipcMain.handle('pod:files-dir', () => filesDir())

  ipcMain.handle('pod:files-reveal', async () => {
    const dir = filesDir()
    await shell.openPath(dir)
    return dir
  })

  ipcMain.handle('pod:files-save', (_event, payload) => {
    const { id, name, mime, data } = payload ?? {}
    if (!id) throw new Error('缺少文件 id')
    fs.writeFileSync(fileBlobPath(id), Buffer.from(data))
    fs.writeFileSync(
      fileMetaPath(id),
      JSON.stringify({ id, name: name ?? '', mime: mime ?? 'application/octet-stream', size: data?.length ?? 0, savedAt: Date.now() }),
      'utf8',
    )
    return { ok: true }
  })

  ipcMain.handle('pod:files-get', (_event, id) => {
    try {
      const meta = JSON.parse(fs.readFileSync(fileMetaPath(id), 'utf8'))
      const data = fs.readFileSync(fileBlobPath(id))
      return { ...meta, data: new Uint8Array(data) }
    } catch {
      return null
    }
  })

  ipcMain.handle('pod:files-list', () => {
    const dir = filesDir()
    const out = []
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.endsWith('.json')) continue
      try {
        out.push(JSON.parse(fs.readFileSync(path.join(dir, entry), 'utf8')))
      } catch {
        // 忽略坏文件
      }
    }
    return out.sort((a, b) => (b.savedAt ?? 0) - (a.savedAt ?? 0))
  })

  ipcMain.handle('pod:files-remove', (_event, id) => {
    for (const file of [fileBlobPath(id), fileMetaPath(id)]) {
      try {
        fs.unlinkSync(file)
      } catch {
        // 不存在就算了
      }
    }
    return { ok: true }
  })

  ipcMain.handle('pod:files-clear', () => {
    const dir = filesDir()
    for (const entry of fs.readdirSync(dir)) {
      try {
        fs.unlinkSync(path.join(dir, entry))
      } catch {
        // 忽略
      }
    }
    return { ok: true }
  })
}
// ── 托盘 ──────────────────────────────────────────────
function createTray() {
  // 用仓库里的 icon.png（make-icon.mjs 生成）：手写的 base64 图标曾经是坏的，托盘显示空白
  const iconPath = path.join(__dirname, 'icon.png')
  const icon = fs.existsSync(iconPath)
    ? nativeImage.createFromPath(iconPath)
    : nativeImage.createFromPath(process.execPath)
  tray = new Tray(icon)
  tray.setToolTip('Pod')

  const menu = Menu.buildFromTemplate([
    {
      label: '显示 Pod',
      click: () => {
        if (!mainWindow) createWindow()
        else {
          mainWindow.show()
          mainWindow.focus()
        }
      },
    },
    {
      label: '重新加载界面',
      click: () => mainWindow?.webContents.reload(),
    },
    { type: 'separator' },
    {
      label: '开机自启',
      type: 'checkbox',
      checked: app.getLoginItemSettings().openAtLogin,
      click: (item) => {
        app.setLoginItemSettings({ openAtLogin: item.checked, path: process.execPath })
        boot(`开机自启 -> ${item.checked}`)
      },
    },
    { type: 'separator' },
    {
      label: '退出',
      click: () => {
        quitting = true
        app.quit()
      },
    },
  ])
  tray.setContextMenu(menu)

  // 左键点托盘 = 显示窗口
  tray.on('click', () => {
    if (!mainWindow) return createWindow()
    mainWindow.show()
    mainWindow.focus()
  })
}

// ── 生命周期 ──────────────────────────────────────────
if (!app.requestSingleInstanceLock()) {
  // 已有实例在跑：静默退出。把原因写进日志，避免"双击没反应"查不到线索。
  boot('已有实例在运行，本次启动退出（从托盘菜单「退出」后再启动即可）')
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return
    mainWindow.show()
    mainWindow.focus()
  })

  app.whenReady().then(async () => {
    try {
      boot('whenReady 开始')
      const port = await startStaticServer()
      boot(`静态服务器已就绪，端口 ${port}`)
      createWindow()
      boot('窗口已创建')
      createTray()
      boot('托盘已创建')

      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow()
      })
    } catch (error) {
      boot('whenReady 内异常: ' + (error?.stack ?? error))
    }
  })

  // 托盘常驻：窗口全关也不退出
  app.on('window-all-closed', () => {
    // 保持运行；退出由托盘菜单触发
  })

  app.on('before-quit', () => {
    quitting = true
    server?.close()
    server = null
  })
}
