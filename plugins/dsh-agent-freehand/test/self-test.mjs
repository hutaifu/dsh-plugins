/**
 * dsh-agent-freehand 自检（纯静态 + 纯函数，不连 Host）
 *
 * 跑法：node test/self-test.mjs
 * 它核对四件事：
 *   1. index.js 能 import，导出的插件表结构合法
 *   2. prompt.md 与 index.js 里的 PERSONA_PROMPT 一致（防两处漂移）
 *   3. 提示词词数在 FreeHand 量级（180–240 词）
 *   4. 插件表只有 persona + 一个 shell + 关闭的压缩组，没有多余工具
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')

let failures = 0
function check(ok, label, detail) {
  if (ok) {
    console.log('  ok   ' + label)
  } else {
    failures += 1
    console.log('  FAIL ' + label + (detail ? ' — ' + detail : ''))
  }
}

const mod = await import(pathToFileURL(join(root, 'index.js')).href)
const preset = mod.default
check(typeof preset?.name === 'string' && preset.name.length > 0, 'default export has a name')
check(Array.isArray(preset?.inject) && preset.inject.includes('agentPresets'), 'injects agentPresets')

const registered = []
const fakeCtx = {
  agentPresets: { register: (decl) => registered.push(decl) },
  logger: { warn: () => {} },
}
preset.apply(fakeCtx)
check(registered.length === 1, 'registers exactly one preset')

const decl = registered[0]
check(decl?.id === 'freehand', 'preset id is freehand', String(decl?.id))
check(typeof decl?.name === 'string' && decl.name.length > 0, 'preset has a display name')
check(Number.isInteger(decl?.order), 'preset has an order')

const plugins = Array.isArray(decl?.plugins) ? decl.plugins : []
const ids = plugins.map((p) => p.id)
console.log('  ..   plugins: ' + ids.join(', '))

check(plugins.length === 3, 'exactly 3 top-level rows (persona, shell, compaction)')

const persona = plugins.find((p) => p.id === 'persona')
check(persona?.config?.complete === true, 'persona.complete === true (suppresses every other section)')
check(persona?.config?.includeRuntimeContext === false, 'persona runtime context suppressed')

const shell = plugins.find((p) => p.id === 'persistent-shell')
const shellRows = Array.isArray(shell?.config) ? shell.config : []
const activeOnWindows = shellRows.filter((r) => r.disabled !== true)
const activeOnPosix = shellRows.filter(
  (r) => r.disabled !== true && !(typeof r.disabled === 'object'),
)
check(
  activeOnWindows.length === 3 || activeOnPosix.length === 3,
  'shell group resolves to pty + one shell tool + one terminal row',
  'win=' + activeOnWindows.length + ' posix=' + activeOnPosix.length,
)

/* 关键断言：整张表里只应有一个「模型可见的工具」，且必须是 shell。 */
const toolRows = shellRows.filter((r) => String(r.name).startsWith('@deepseek-ai/dsh-tool-'))
check(toolRows.length === 2, 'shell group declares exactly two tool rows (one per platform)', String(toolRows.length))
check(
  toolRows.every((r) => /dsh-tool-(bash|pwsh)-persistent$/.test(String(r.name))),
  'both tool rows are persistent shells',
  toolRows.map((r) => r.name).join(', '),
)

const compaction = plugins.find((p) => p.id === 'compaction')
check(compaction?.disabled === true, 'auto-compaction is off by default')

/* ---- 没有多余工具 ---- */
const banned = [
  'tool-fs',
  'tool-fs-search',
  'tool-jobs',
  'tool-skill',
  'tool-web',
  'tool-todo',
  'tool-subagent',
  'tool-workflow',
  'tool-schedule',
  'tool-ask-user',
  'tool-goal',
  'plan-mode',
  'agent-instructions',
  'time-context',
]
const flat = JSON.stringify(plugins)
const leaked = banned.filter((name) => flat.includes('"' + name + '"'))
check(leaked.length === 0, 'no extra tool rows', leaked.join(', '))

/* ---- 提示词与 prompt.md 对齐 ---- */
const promptFile = readFileSync(join(root, 'prompt.md'), 'utf8').trim()
const inJs = persona?.config?.prefix?.trim() ?? ''
const normalize = (s) => s.replace(/\s+/g, ' ').trim()
check(normalize(promptFile) === normalize(inJs), 'prompt.md and PERSONA_PROMPT agree')

const words = inJs.split(/\s+/).filter(Boolean).length
check(words >= 180 && words <= 240, 'prompt is FreeHand-sized (180–240 words)', words + ' words')
console.log('  ..   prompt words: ' + words + ', chars: ' + inJs.length)

if (failures > 0) {
  console.log('\n' + failures + ' check(s) failed')
  process.exit(1)
}
console.log('\nall checks passed')
