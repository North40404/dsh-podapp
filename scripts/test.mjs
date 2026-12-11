// 测试入口：先构建，再逐文件跑 node:test。
//
// 为什么逐文件：本机沙箱下 `node --test` 整目录会 EPERM（spawn 受限），
// 而逐文件调用是项目一直以来的验证方式；另外逐文件能精确定位失败文件。
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, ROOT, verifyFreshness } from './build.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TEST_DIR = path.join(ROOT, 'test')

function run(script, args) {
  return spawnSync(process.execPath, [script, ...args], { cwd: ROOT, stdio: 'inherit' })
}

const buildResult = run(path.join(HERE, 'build.mjs'), [])
if (buildResult.status !== 0) process.exit(1)
verifyFreshness()

const files = fs
  .readdirSync(TEST_DIR)
  .filter((name) => name.endsWith('.test.mjs'))
  .sort()

let failed = 0
for (const name of files) {
  const result = run(path.join(TEST_DIR, name), [])
  if (result.status !== 0) {
    failed += 1
    console.error(`✗ 失败：${name}`)
  }
}
console.log(`\n测试完成：${files.length} 个文件，失败 ${failed}`)
process.exit(failed === 0 ? 0 : 1)
