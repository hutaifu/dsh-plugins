// 测 codearts-web 垫子：起它、发一句话、看它到底有没有反应。
// 它是 ntr 自带的 acp-codearts-web.mjs，走 stdio JSON-RPC。
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const shim = path.join(os.homedir(), '.dsh', 'dsh-ntr', 'codearts-web', 'acp-codearts-web.mjs')
const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.dsh', 'dsh-ntr', 'agents.json'), 'utf8'))
const agent = cfg.agents.find(a => a.id === 'codearts-web')

console.log(`command: ${agent.command} ${JSON.stringify(agent.args)}`)
console.log(`cwd: ${agent.cwd}`)
console.log(`env: ${JSON.stringify(agent.env ?? {})}`)

const child = spawn(agent.command, agent.args ?? [], {
  cwd: agent.cwd,
  env: { ...process.env, ...(agent.env ?? {}) },
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
})

let buf = ''
const seen = []
child.stdout.on('data', (d) => {
  buf += d.toString()
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim()
    buf = buf.slice(i + 1)
    if (line === '') continue
    seen.push(line.slice(0, 200))
    console.log(`<< ${line.slice(0, 300)}`)
  }
})
child.stderr.on('data', (d) => { console.log(`!! ${d.toString().trim().slice(0, 300)}`) })
child.on('exit', (code) => { console.log(`EXIT code=${code}`) })

const send = o => { const s = JSON.stringify(o); console.log(`>> ${s.slice(0, 200)}`); child.stdin.write(`${s}\n`) }

send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } })
setTimeout(() => {
  send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: agent.cwd, mcpServers: [] } })
}, 800)
setTimeout(() => {
  console.log('--- 发问题（最长等 90s）---')
  send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'codearts-web-1', prompt: [{ type: 'text', text: '说一句话证明你能响应' }] } })
}, 1600)

setTimeout(() => {
  console.log(`\n=== 收到 ${seen.length} 条 ===`)
  try { child.kill() } catch { /* 已死 */ }
  process.exit(0)
}, 95000)
