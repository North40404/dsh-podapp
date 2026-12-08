// Pod 图标绘制库：纯 Node 实现，不依赖图形库。
//
// 设计：蓝紫渐变圆角方块 + 白色对话气泡（三个圆点是透明挖空，
// 让背景渐变透出来）。同一份几何同时用于：
//   - Android 传统 mipmap 图标（带圆角背景）
//   - Android 自适应图标前景（只有白色气泡，背景由 drawable 提供）
//   - Windows 托盘小图标
//   - 网页 favicon
//
// 用 4× 超采样做抗锯齿；所有坐标都是 0~1 的归一化值，按尺寸缩放。

import zlib from 'node:zlib'

const SS = 4
const START = [91, 155, 255] // 左上，浅蓝
const END = [37, 99, 235] // 右下，深蓝

// 背景：圆角方块
const SQUARE = { radius: 0.226 }
// 气泡主体
const BUBBLE = { x0: 0.235, y0: 0.285, x1: 0.765, y1: 0.635, r: 0.112 }
// 气泡尾巴（三角形）
const TAIL = [
  [0.315, 0.6],
  [0.285, 0.745],
  [0.455, 0.625],
]
// 三个点
const DOTS = [
  { x: 0.385, y: 0.462, r: 0.034 },
  { x: 0.5, y: 0.462, r: 0.034 },
  { x: 0.615, y: 0.462, r: 0.034 },
]

function lerp(a, b, t) {
  return a + (b - a) * t
}

function clamp01(value) {
  return Math.min(1, Math.max(0, value))
}

function inRoundedRect(x, y, { x0, y0, x1, y1, r }) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false
  const cx = Math.min(Math.max(x, x0 + r), x1 - r)
  const cy = Math.min(Math.max(y, y0 + r), y1 - r)
  return Math.hypot(x - cx, y - cy) <= r
}

function inRoundedSquare(x, y) {
  return inRoundedRect(x, y, {
    x0: 0,
    y0: 0,
    x1: 1,
    y1: 1,
    r: SQUARE.radius,
  })
}

function inTriangle(x, y, points) {
  const [a, b, c] = points
  const d1 = (x - b[0]) * (a[1] - b[1]) - (a[0] - b[0]) * (y - b[1])
  const d2 = (x - c[0]) * (b[1] - c[1]) - (b[0] - c[0]) * (y - c[1])
  const d3 = (x - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (y - a[1])
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0
  return !(hasNeg && hasPos)
}

function inCircle(x, y, circle) {
  return Math.hypot(x - circle.x, y - circle.y) <= circle.r
}

function inBubble(x, y) {
  return inRoundedRect(x, y, BUBBLE) || inTriangle(x, y, TAIL)
}

/** 气泡加上三个点：返回 [r, g, b, a]，点是要挖空的。 */
function glyphAt(x, y) {
  if (!inBubble(x, y)) return null
  for (const dot of DOTS) {
    if (inCircle(x, y, dot)) return null
  }
  return [255, 255, 255, 255]
}

function backgroundAt(x, y) {
  if (!inRoundedSquare(x, y)) return [0, 0, 0, 0]
  const t = clamp01((x + y) / 2)
  return [
    Math.round(lerp(START[0], END[0], t)),
    Math.round(lerp(START[1], END[1], t)),
    Math.round(lerp(START[2], END[2], t)),
    255,
  ]
}

// ── PNG 编码 ─────────────────────────────────────────
function crcTable() {
  const table = []
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
}
const TABLE = crcTable()

function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  let crc = 0xffffffff
  for (const byte of Buffer.concat([typeBuf, data])) crc = TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0)
  return Buffer.concat([length, typeBuf, data, crcBuf])
}

function encodePng(width, height, rgba) {
  const stride = width * 4
  const raw = Buffer.alloc(height * (stride + 1))
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1)
    raw[rowStart] = 0
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/**
 * 画一张 Pod 图标。
 *
 * @param {number} size 输出边长（px）
 * @param {{ background?: boolean }} [options]
 *   background=true  → 传统图标（圆角渐变底 + 白气泡）
 *   background=false → 自适应图标前景（透明底，只有白气泡）
 * @returns {Buffer} PNG 字节
 */
export function renderIconPng(size, { background = true } = {}) {
  const hi = size * SS
  const pixels = new Uint8Array(hi * hi * 4)
  for (let y = 0; y < hi; y += 1) {
    const ny = (y + 0.5) / hi
    for (let x = 0; x < hi; x += 1) {
      const nx = (x + 0.5) / hi
      const glyph = glyphAt(nx, ny)
      const color = glyph || (background ? backgroundAt(nx, ny) : [0, 0, 0, 0])
      const offset = (y * hi + x) * 4
      pixels[offset] = color[0]
      pixels[offset + 1] = color[1]
      pixels[offset + 2] = color[2]
      pixels[offset + 3] = color[3]
    }
  }

  // 超采样降采样：按 alpha 加权，避免边缘发黑
  const out = Buffer.alloc(size * size * 4)
  const samples = SS * SS
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      for (let sy = 0; sy < SS; sy += 1) {
        for (let sx = 0; sx < SS; sx += 1) {
          const offset = ((y * SS + sy) * hi + (x * SS + sx)) * 4
          const alpha = pixels[offset + 3] / 255
          r += pixels[offset] * alpha
          g += pixels[offset + 1] * alpha
          b += pixels[offset + 2] * alpha
          a += alpha
        }
      }
      const outOffset = (y * size + x) * 4
      if (a === 0) {
        out[outOffset] = 0
        out[outOffset + 1] = 0
        out[outOffset + 2] = 0
        out[outOffset + 3] = 0
      } else {
        out[outOffset] = Math.round(r / a)
        out[outOffset + 1] = Math.round(g / a)
        out[outOffset + 2] = Math.round(b / a)
        out[outOffset + 3] = Math.round((a / samples) * 255)
      }
    }
  }
  return encodePng(size, size, out)
}

/** 自适应图标前景：内容要落在 66/108 的安全区内，这里按画布比例原样绘制。 */
export function renderAdaptiveForegroundPng(size) {
  return renderIconPng(size, { background: false })
}
