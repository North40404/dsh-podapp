// TS 类型防线的静态测试：node test/ts-strict.test.mjs
//
// 背景：P1 为了行为零变化，15 个源文件全挂了 `// @ts-nocheck`，tsc 实际只做语法
// 转换——等于 anyscript。P2 起逐文件摘标记，本测试把"只减不增"锁成回归测试：
//
//   1) tsconfig 必须 strict，且不得用 extends / 单项开关把 strict 旁路掉；
//   2) core/ 已类型化的文件不许再出现 @ts-nocheck，且必须从 core/types.ts 取类型；
//   3) 全仓禁止显式 any / @ts-ignore；@ts-expect-error 必须写原因（—— 开头）；
//      检测先剥掉注释与字符串，注释里讨论 "any" 不会误报；
//   4) @ts-nocheck 白名单只减不增：当前剩余 12 个文件逐一列名，删掉一个必须
//      同步改本文件（这是一次有意识的决定），偷偷新增会直接失败；
//   5) core/types.ts 只放类型，不放运行时代码；瞬时字段清单与运行时数组同源。
//
// 只读源码文本，不跑浏览器；构建/类型检查本身由 scripts/build.mjs（tsc）负责。
import assert from 'node:assert/strict'
import test from 'node:test'
import { readdirSync, readFileSync } from 'node:fs'

const SRC = new URL('../src/', import.meta.url)
const read = (relative) => readFileSync(new URL(relative, new URL('../', import.meta.url)), 'utf8')

/** 递归收集 src/ 下所有 .ts（相对路径统一用 /，跨平台可比）。 */
function listTs(dir = SRC, prefix = '') {
  const files = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) files.push(...listTs(new URL(`${entry.name}/`, dir), `${prefix}${entry.name}/`))
    else if (entry.isFile() && entry.name.endsWith('.ts')) files.push(`${prefix}${entry.name}`)
  }
  return files.sort()
}

const SOURCES = listTs()
const sourceOf = (relative) => readFileSync(new URL(relative, SRC), 'utf8')

// 只匹配"指令位置"的 @ts-nocheck（行首注释/块注释开头），避免把文档里提到该标记的
// 说明性注释误判成标记。tsc 认行注释形式；块注释形式一并拦下，防工具链行为变化。
const NOCHECK = /^\s*(?:\/\/|\/\*)\s*@ts-nocheck/m

// P2 之后仍带 @ts-nocheck 的文件（P3/P4 继续摘）：新增即失败，删掉要同步改这里。
// 白名单是"债务清单"，不是许可：清单越短越好。
const LEGACY_NOCHECK = [
  'app/components/chat-view.ts',
  'app/components/message-rows.ts',
  'csp/policy.ts',
  'diagnostics/csp-report.ts',
  'main.ts',
  'render/markdown.ts',
  'render/md-highlight.ts',
  'render/md-hydrate.ts',
  'render/md-math.ts',
  'render/reader.ts',
  'voice/voice-session.ts',
  'voice/voice.ts',
]

// P2 已类型化的 core 文件：必须真按 strict 写，不许再挂标记。
const TYPED_CORE = ['core/messages/messages.ts', 'core/messages/chat-window.ts', 'core/store/archive.ts']

/**
 * 剥掉注释与字符串字面量，只留代码 token（换行保留，行号不漂）。
 *
 * 为什么需要：注释里会讨论 "any"（如 types.ts 说明为什么不用 any），
 * 直接 grep 会误报；反过来字符串/注释里藏 `any` 也不是类型用法。
 * 正则字面量里的 `\/\/` 不是裸 `//`，不会被误当注释。
 */
function codeOnly(source) {
  let out = ''
  let index = 0
  while (index < source.length) {
    const char = source[index]
    const next = source[index + 1]
    if (char === '/' && next === '/') {
      index += 2
      while (index < source.length && source[index] !== '\n') index += 1
      continue
    }
    if (char === '/' && next === '*') {
      index += 2
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) {
        if (source[index] === '\n') out += '\n'
        index += 1
      }
      index += 2
      continue
    }
    if (char === "'" || char === '"' || char === '`') {
      const quote = char
      index += 1
      while (index < source.length) {
        if (source[index] === '\\') {
          index += 2
          continue
        }
        if (source[index] === '\n') out += '\n'
        if (source[index] === quote) {
          index += 1
          break
        }
        index += 1
      }
      out += ' '
      continue
    }
    out += char
    index += 1
  }
  return out
}

/** 文件里所有静态 import 的模块说明符。 */
function importSpecifiers(code) {
  return [...code.matchAll(/\bfrom\s+'([^']+)'/g)].map((match) => match[1])
}

test('tsconfig 打开 strict，且没有 extends / 单项开关旁路', () => {
  const config = JSON.parse(read('tsconfig.json'))
  const options = config.compilerOptions ?? {}
  assert.equal(options.strict, true, 'tsconfig 必须 strict: true')
  assert.ok(!('extends' in config), '不允许 extends 别的配置：会绕过本测试对 strict 的检查')
  // strict 是一组开关的别名：任何一项显式 false 都等于把 strict 拆掉一角。
  const STRICT_FAMILY = [
    'noImplicitAny',
    'strictNullChecks',
    'strictFunctionTypes',
    'strictBindCallApply',
    'strictPropertyInitialization',
    'noImplicitThis',
    'alwaysStrict',
    'useUnknownInCatchVariables',
  ]
  for (const key of STRICT_FAMILY) {
    assert.notEqual(options[key], false, `${key}: false 会绕过 strict，禁止`)
  }
  assert.equal(options.noEmitOnError, true, 'noEmitOnError 必须开着：类型错了不能产出旧包')
  assert.equal(options.skipLibCheck, true, '保持 skipLibCheck（避免第三方声明拖慢构建）')
  assert.deepEqual(options.types, [], 'types: [] 保持：不引第三方全局类型')
})

test('core 已类型化文件不再带 @ts-nocheck', () => {
  for (const file of TYPED_CORE) {
    assert.ok(SOURCES.includes(file), `缺少 core 文件：${file}`)
    assert.doesNotMatch(sourceOf(file), NOCHECK, `${file} 仍是 @ts-nocheck（P2 应已类型化）`)
  }
})

test('core 类型化文件从 core/types.ts 取类型，且不反向依赖上层', () => {
  for (const file of TYPED_CORE) {
    const code = sourceOf(file)
    assert.match(code, /import\s+type\s+\{[^}]*\}\s+from\s+'\.\.\/types\.js'/, `${file} 没有从 ../types.js 导入类型`)
    // 依赖方向：core 只能 import core 内部（./x.js）或 ../types.js。
    for (const specifier of importSpecifiers(code)) {
      assert.ok(
        specifier === '../types.js' || specifier.startsWith('./'),
        `${file} 依赖方向错误：${specifier}（core 只能 import core 内部或 ../types.js）`,
      )
      assert.doesNotMatch(specifier, /\.\.\/(app|render|voice|diagnostics|csp)\//, `${file} 不应 import 上层模块：${specifier}`)
    }
  }
})

test('全仓没有显式 any', () => {
  const offenders = []
  for (const file of SOURCES) {
    const lines = codeOnly(sourceOf(file)).split('\n')
    lines.forEach((line, index) => {
      if (/\bany\b/.test(line)) offenders.push(`${file}:${index + 1} ${line.trim()}`)
    })
  }
  assert.deepEqual(offenders, [], `出现显式 any（请用 unknown + 类型守卫，或补类型）：\n${offenders.join('\n')}`)
})

test('全仓没有 @ts-ignore，@ts-expect-error 必须写原因', () => {
  for (const file of SOURCES) {
    const code = sourceOf(file)
    assert.doesNotMatch(code, /@ts-ignore/, `${file} 出现 @ts-ignore：改用能说明原因的类型断言/守卫`)
    for (const line of code.split('\n')) {
      if (/@ts-expect-error/.test(line)) {
        assert.match(line, /@ts-expect-error\s+\S+/, `${file} 的 @ts-expect-error 必须跟一句原因：${line.trim()}`)
      }
    }
  }
})

test('@ts-nocheck 白名单只减不增', () => {
  const actual = SOURCES.filter((file) => NOCHECK.test(sourceOf(file)))
  // 顺序无关比较：文件重排不算变化；新增/删除/改名都必须同步改白名单。
  assert.deepEqual(
    [...actual].sort(),
    [...LEGACY_NOCHECK].sort(),
    `@ts-nocheck 清单变化：更新 LEGACY_NOCHECK（只允许变短）`,
  )
  for (const file of TYPED_CORE) assert.ok(!actual.includes(file), `${file} 不该在债务清单里`)
})

test('core/types.ts 只放类型，且瞬时字段清单与运行时数组一致', () => {
  assert.ok(SOURCES.includes('core/types.ts'), '缺少 core/types.ts')
  const code = sourceOf('core/types.ts')
  assert.match(code, /export\s+(interface|type)\b/, 'core/types.ts 应导出 interface/type')
  assert.doesNotMatch(code, /export\s+(function|const|let|var|class|enum)\b/, 'core/types.ts 不应有运行时导出')

  // 两份定义（类型联合 / 运行时数组）必须同步：只改一边会在这里失败。
  const unionMatch = code.match(/export\s+type\s+TransientMessageField\s*=\s*([^\n]+)/)
  assert.ok(unionMatch, '缺少 TransientMessageField 类型')
  const unionFields = [...unionMatch[1].matchAll(/'([^']+)'/g)].map((match) => match[1]).sort()
  const runtimeCode = sourceOf('core/messages/messages.ts')
  const arrayMatch = runtimeCode.match(/const\s+TRANSIENT_FIELDS(?::\s*readonly\s+string\[\])?\s*=\s*\[([^\]]+)\]/)
  assert.ok(arrayMatch, '缺少 TRANSIENT_FIELDS 运行时数组')
  const runtimeFields = [...arrayMatch[1].matchAll(/'([^']+)'/g)].map((match) => match[1]).sort()
  assert.deepEqual(runtimeFields, unionFields, 'TRANSIENT_FIELDS 与 TransientMessageField 必须一致')
})
