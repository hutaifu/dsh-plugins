// dsh-codex-contract 离线测试：不启 DSH，用假 ctx 验证 section 注册与内容。
import mod from './index.js'

let pass = 0
let fail = 0
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✔ ${name}`) }
  else { fail++; console.log(`  ✘ ${name}${extra ? ' — ' + extra : ''}`) }
}

console.log('=== 1. 模块契约 ===')
ok('导出 name', mod.name === 'dsh-codex-contract', String(mod.name))
ok('导出 inject 含 systemPrompt', Array.isArray(mod.inject) && mod.inject.includes('systemPrompt'), JSON.stringify(mod.inject))
ok('导出 apply 是函数', typeof mod.apply === 'function')

console.log('\n=== 2. 假宿主：effect + section 注册 ===')
const sections = []
let disposed = false
let effectLabel = ''
const ctx = {
  effect(fn, label) {
    effectLabel = label ?? ''
    const d = fn()
    return () => { disposed = true; d?.() }
  },
  systemPrompt: {
    section(spec) {
      sections.push(spec)
      return () => {}
    },
  },
}

const disposer = mod.apply(ctx)

ok('走了 ctx.effect 包装', effectLabel.length > 0, `label=${effectLabel}`)
ok('注册了 1 个 section', sections.length === 1, `实际 ${sections.length}`)
const s = sections[0] ?? {}
ok('section 名正确', s.name === 'codex:contract', String(s.name))
ok('order 是有限数字', typeof s.order === 'number' && Number.isFinite(s.order), String(s.order))
ok('order 落在人格(0)之后、计划(500)之前', s.order > 0 && s.order < 500, String(s.order))
ok('text 是函数（每轮求值）', typeof s.text === 'function', typeof s.text)
ok('interpolate 已关闭', s.interpolate === false, String(s.interpolate))
// ★ 卸载走 ctx.effect，apply 不需要自己返回 disposer。
//   对照 dsh-html-cards/lib/index.js L59-67：同样是 ctx.effect(...) 且 apply 无 return。

const BODY = typeof s.text === 'function' ? s.text() : (s.text ?? '')

console.log('\n=== 3. 内容：该有的都在 ===')
const MUST = [
  '# Personality',
  '## Writing style',
  '# Rules for getting work done',
  "# Completing the user's task",
  '# Autonomy and persistence',
  '# When to ask for permission',
  '# Working with the user',
  'Bias towards action',
  'Exercise independent judgment',
  'Persist until',
]
for (const k of MUST) ok(`含「${k}」`, BODY.includes(k))

console.log('\n=== 4. 内容：不该有的都清了 ===')
const MUST_NOT = [
  '`commentary` channel',
  '`final` channel',
  '`analysis` channel',
  'send_message_to_user_async',
  'request_user_input_async',
  '{{connector_id}}',
  '{{plugin_id}}',
  '# Using skills',
  '# Plugins and Apps',
  '### Visualizations',
]
for (const k of MUST_NOT) ok(`不含「${k}」`, !BODY.includes(k))

console.log('\n=== 5. 改写后的工具名是对的 ===')
ok('改用 ask_user_question', BODY.includes('ask_user_question'))

console.log('\n=== 6. 体积合理 ===')
const bytes = Buffer.byteLength(BODY, 'utf8')
ok('正文 < 12KB', bytes < 12000, `实际 ${bytes} B`)
ok('正文 > 4KB', bytes > 4000, `实际 ${bytes} B`)

console.log('\n=== 7. 卸载路径 ===')
// 卸载由 ctx.effect 负责，不靠 apply 返回值。这里验证 effect 拿到的函数确实产出可调用 disposer。
let innerDisposer = null
const ctx2 = {
  effect(fn) { innerDisposer = fn(); return () => {} },
  systemPrompt: { section: () => () => { disposed = true } },
}
mod.apply(ctx2)
try {
  innerDisposer?.()
  ok('effect 内层 disposer 可调用', disposed === true)
} catch (e) {
  ok('effect 内层 disposer 可调用', false, e?.message)
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
