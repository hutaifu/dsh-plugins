// 决定性验证：起一个真 agent（codebuddy），选它报的模型，
// 发一句「用 see_now 看屏幕」，看它**真的**调了 MCP 的 see_now 工具。
//
// ★ 这一步测的是整条链路：
//   agent → (ACP) → MCP client → 我的 MCP server → DSH 的 ctx.tools → see-now → ffmpeg/OCR
// 之前只测到「MCP server 自己能用」，没测过「agent 真的调得动」。

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const ntrRoot = path.join(
  process.env.USERPROFILE,
  '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-ntr',
)
const { windowsShimLaunch } = await import(
  pathToFileURL(path.join(ntrRoot, 'lib', 'bridge', 'process.js')).href
)
const { toAcpMcpServers } = await import(
  pathToFileURL(path.join(ntrRoot, 'lib', 'bridge', 'mcp.js')).href
)

const home = process.env.USERPROFILE
const cfg = JSON.parse(fs.readFileSync(path.join(home, '.dsh', 'dsh-ntr', 'agents.json'), 'utf8'))
const agentId = process.argv[2] ?? 'codebuddy'
const model = process.argv[3] ?? 'hy4flash-free'
const prompt = process.argv[4] ?? '用 see_now 工具看一眼屏幕上的文字，只回答你看到了什么。'
const agent = cfg.agents.find(a => a.id === agentId)

const launch = windowsShimLaunch(agent.command, agent.args ?? [])
const child = spawn(launch.command, launch.args, {
  cwd: agent.cwd,
  env: { ...process.env, ...(agent.env ?? {}) },
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsVerbatimArguments: launch.verbatim,
  windowsHide: true,
})

let buf = ''
let sessionId
let sawToolCall = false
const toolCalls = []
const agentText = []
const stderr = []

const send = obj => { child.stdin.write(`${JSON.stringify(obj)}\n`) }

child.stdout.on('data', (d) => {
  buf += d.toString()
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim()
    buf = buf.slice(i + 1)
    if (line === '') continue
    let m
    try { m = JSON.parse(line) } catch { continue }

    if (m.id === 1) {
      send({
        jsonrpc: '2.0', id: 2, method: 'session/new',
        params: { cwd: agent.cwd, mcpServers: toAcpMcpServers(agent.mcpServers) },
      })
    }
    else if (m.id === 2) {
      if (m.error !== undefined) {
        console.log(`session/new ERROR ${JSON.stringify(m.error)}`)
        child.kill(); process.exit(1)
      }
      sessionId = m.result?.sessionId
      console.log(`session/new OK sessionId=${sessionId}  model=${model}`)
      send({
        jsonrpc: '2.0', id: 3, method: 'session/prompt',
        params: { sessionId, prompt: [{ type: 'text', text: prompt }] },
      })
    }
    else if (m.method === 'session/update') {
      const u = m.params?.update ?? {}
      // agent 的工具调用：kind=tool_call
      if (u.kind === 'tool_call' || u.sessionUpdate === 'tool_call') {
        sawToolCall = true
        toolCalls.push(`${u.title ?? u.kind} ${JSON.stringify(u.rawInput ?? u.toolCallId ?? '').slice(0, 160)}`)
      }
      // agent 的消息
      const c = u.content
      if (u.kind === 'agent_message' && c?.type === 'text' && typeof c.text === 'string') {
        agentText.push(c.text)
      }
    }
    else if (m.id === 3) {
      console.log(`session/prompt -> ${JSON.stringify(m.result ?? m.error).slice(0, 200)}`)
    }
  }
})
child.stderr.on('data', (d) => { stderr.push(d.toString().trim()) })

setTimeout(() => {
  console.log('\n===== 结果 =====')
  console.log(`看到 tool_call 通知: ${sawToolCall}`)
  for (const t of toolCalls) console.log(`  TOOL: ${t}`)
  console.log('agent 文本:')
  for (const t of agentText) console.log(`  ${t.slice(0, 400)}`)
  const se = stderr.filter(s => s !== '')
  if (se.length > 0) console.log(`stderr: ${se.join(' | ').slice(0, 300)}`)
  try { child.kill() } catch { /* 已死 */ }
  process.exit(0)
}, 120000)

send({
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
  },
})
