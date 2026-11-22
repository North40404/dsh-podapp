// 生成托盘图标（32×32 圆点），避免依赖外部图片资源。
// 用最小 PNG 编码器手写，不引入任何依赖。

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const SIZE = 32
const OUT = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'icon.png')

// 圆：半径 14，蓝色底，白色描边
const CENTER = (SIZE - 1) / 2
const R_OUTER = 14
const R_INNER = 11

const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1))
let offset = 0
for (let y = 0; y < SIZE; y += 1) {
  raw[offset] = 0 // 每行 filter = 0
  offset += 1
  for (let x = 0; x < SIZE; x += 1) {
    const d = Math.hypot(x - CENTER, y - CENTER)
    let rgba = [0, 0, 0, 0]
    if (d <= R_OUTER && d > R_INNER) {
      rgba = [255, 255, 255, 255] // 白圈
    } else if (d <= R_INNER) {
      rgba = [59, 130, 246, 255] // 蓝底（和界面主色一致）
    }
    raw[offset] = rgba[0]
    raw[offset + 1] = rgba[1]
    raw[offset + 2] = rgba[2]
    raw[offset + 3] = rgba[3]
    offset += 4
  }
}

function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const crcTable = []
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    crcTable[n] = c >>> 0
  }
  let crc = 0xffffffff
  for (const byte of Buffer.concat([typeBuf, data])) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0)
  return Buffer.concat([length, typeBuf, data, crcBuf])
}

const ihdr = Buffer.alloc(13)
ihdr.writeUInt32BE(SIZE, 0)
ihdr.writeUInt32BE(SIZE, 4)
ihdr[8] = 8 // bit depth
ihdr[9] = 6 // color type RGBA
ihdr[10] = 0
ihdr[11] = 0
ihdr[12] = 0

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw)),
  chunk('IEND', Buffer.alloc(0)),
])

fs.writeFileSync(OUT, png)
console.log(`已生成 ${OUT}（${png.length} 字节）`)
