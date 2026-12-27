/**
 * 用 profile 里真正装好的链接包，模拟 Host 调 apply()，
 * 确认 preset 声明能被 agentPresets.register 接受、且插件表完整。
 * 跑法：node test/integration.mjs
 */
const root = 'C:/Users/NINGMEI/.dsh/profiles/desktop/node_modules/dsh-agent-freehand/index.js'

const { pathToFileURL } = await import('node:url')
const entry = pathToFileURL(root).href

const mod = await import(entry).catch((e) => {
  console.log('IMPORT FAILED: ' + e.message)
  process.exit(1)
})

let reg = null
const ctx = {
  agentPresets: { register: (d) => { reg = d; return { dispose() {} } } },
  logger: { warn: (m) => console.log('WARN ' + m) },
  get: () => null,
}
try {
  mod.default.apply(ctx)
} catch (e) {
  console.log('APPLY THREW: ' + (e && e.message))
  process.exit(1)
}

if (!reg) {
  console.log('NOT REGISTERED')
  process.exit(1)
}

console.log('registered id   : ' + reg.id)
console.log('registered name : ' + reg.name)
console.log('order           : ' + reg.order)
console.log('plugins         : ' + reg.plugins.map((p) => p.id).join(', '))
const persona = reg.plugins.find((p) => p.id === 'persona')
console.log('complete        : ' + persona.config.complete)
console.log('runtimeCtx      : ' + persona.config.includeRuntimeContext)
const win = process.platform === 'win32'
const shell = reg.plugins.find((p) => p.id === 'persistent-shell')
for (const row of shell.config) {
  console.log('  shell row ' + row.id + ' disabled=' + String(row.disabled) + ' active=' + (row.disabled !== win) + ' (win=' + win + ')')
}
console.log('prompt chars    : ' + persona.config.prefix.length)
console.log('PROMPT-MARKER-END-OF-LINE ' + JSON.stringify(persona.config.prefix.slice(0, 60)))
