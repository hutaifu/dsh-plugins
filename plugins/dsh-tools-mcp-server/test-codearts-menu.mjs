// 真跑一遍垫片：ACP initialize + session/new，看它报出来的 configOptions。
// 这是「改完必须让它真跑一遍」—— 看文件不算数。
import { spawn } from 'node:child_process'

const SHIM = 'C:/Users/NINGMEI/.dsh/dsh-ntr/codearts-web/acp-codearts-web.mjs'
const child = spawn(process.execPath, [SHIM], { stdio: ['pipe', 'pipe', 'pipe'] })

let buf = ''
const replies = []
child.stdout.on('data', d => {
  buf += d.toString()
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim()
    buf = buf.slice(i + 1)
    if (line) {
      try { replies.push(JSON.parse(line)) } catch { /* ignore */ }
    }
  }
})
let err = ''
child.stderr.on('data', d => { err += d.toString() })

const send = obj => child.stdin.write(JSON.stringify(obj) + '\n')

send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } })
await new Promise(r => setTimeout(r, 400))
send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: process.cwd(), mcpServers: [] } })
await new Promise(r => setTimeout(r, 1200))
child.kill()

const init = replies.find(r => r.id === 1)
const sess = replies.find(r => r.id === 2)

console.log('initialize ->', JSON.stringify(init?.result ?? init?.error))
console.log('')
const opts = sess?.result?.configOptions ?? []
console.log('session/new configOptions:')
for (const o of opts) {
  console.log(`  configId=${o.configId}  name=${o.name}`)
  for (const c of o.options ?? []) console.log(`     [${c.value}] ${c.name}`)
}

console.log('\n=== 判定 ===')
const flat = JSON.stringify(opts)
const checks = [
  ['initialize 有应答', !!init?.result],
  ['session/new 有 configOptions', opts.length > 0],
  ['options 里没有 relogin', !flat.includes('relogin')],
  ['options 里没有「重新登录」', !flat.includes('重新登录')],
  ['仍保留 show（打开页面看一眼）', flat.includes('"value":"show"')],
  ['仍保留 hide（收回去）', flat.includes('"value":"hide"')],
  ['仍保留 idle（平时选这个）', flat.includes('"value":"idle"')],
]
let ok = true
for (const [name, pass] of checks) {
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}`)
  if (!pass) ok = false
}
if (err.trim()) console.log('\nstderr:', err.trim().slice(0, 400))
console.log(`\n摸到的对象：${checks.length} 项检查，其中 ${checks.filter(c => c[1]).length} 项通过`)
process.exit(ok ? 0 : 1)
