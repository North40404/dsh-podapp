// 生成安卓启动图标：与桌面端同一设计（蓝底白圈），按各密度输出。
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const RES = path.join(HERE, 'app', 'src', 'main', 'res')

const SIZES = [
  ['mipmap-mdpi', 48],
  ['mipmap-hdpi', 72],
  ['mipmap-xhdpi', 96],
  ['mipmap-xxhdpi', 144],
  ['mipmap-xxxhdpi', 192],
]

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

function makeIcon(size) {
  const center = (size - 1) / 2
  const outer = size * 0.44
  const inner = size * 0.34
  const raw = Buffer.alloc(size * (size * 4 + 1))
  let offset = 0
  for (let y = 0; y < size; y += 1) {
    raw[offset] = 0
    offset += 1
    for (let x = 0; x < size; x += 1) {
      const d = Math.hypot(x - center, y - center)
      let rgba = [0, 0, 0, 0]
      if (d <= outer && d > inner) rgba = [255, 255, 255, 255]
      else if (d <= inner) rgba = [59, 130, 246, 255]
      raw[offset] = rgba[0]
      raw[offset + 1] = rgba[1]
      raw[offset + 2] = rgba[2]
      raw[offset + 3] = rgba[3]
      offset += 4
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

for (const [dir, size] of SIZES) {
  const target = path.join(RES, dir)
  fs.mkdirSync(target, { recursive: true })
  fs.writeFileSync(path.join(target, 'ic_launcher.png'), makeIcon(size))
  console.log(`✔ ${dir}/ic_launcher.png (${size}px)`)
}
