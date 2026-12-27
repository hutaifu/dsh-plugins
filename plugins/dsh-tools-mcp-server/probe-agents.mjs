// 逐个 agent 探测：能不能起来、报哪些模型、mcpServers 有没有被接受。
// 目的：给「能调用 see-now 吗」一个**实测**答案，而不是猜。
//
// 用 ntr 自己的实现起进程（windowsShimLaunch），
// mcpServers 走 ntr 自己的转换（toAcpMcpServers）—— 跟 ntr 实际走的是同一条路。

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
const only = process.argv[2]
const agents = only === undefined ? cfg.agents : cfg.agents.filter(a => a.id === only)

for (const agent of agents) {
  const result = await probe(agent)
  console.log(`\n===== ${agent.id} (${agent.title}) =====`)
  console.log(result)
}

async function probe(agent) {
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
  let models = []
  let stderr = ''
  const notes = []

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
        notes.push(`initialize OK protocolVersion=${m.result?.protocolVersion}`)
        notes.push(`mcpCapabilities=${JSON.stringify(m.result?.agentCapabilities?.mcpCapabilities)}`)
        notes.push(`authMethods=${JSON.stringify((m.result?.authMethods ?? []).map(a => a.id))}`)
        send({
          jsonrpc: '2.0', id: 2, method: 'session/new',
          params: {
            cwd: agent.cwd,
            mcpServers: toAcpMcpServers(agent.mcpServers),
          },
        })
      }
      else if (m.id === 2) {
        if (m.error !== undefined) {
          notes.push(`session/new ERROR ${JSON.stringify(m.error).slice(0, 200)}`)
        }
        else {
          sessionId = m.result?.sessionId
          const raw = m.result?.models ?? m.result?.availableModels ?? []
          const list = Array.isArray(raw)
            ? raw
            : Object.values(raw ?? {}).flat()
          models = list
          notes.push(`session/new OK sessionId=${sessionId}`)
          notes.push(`models=${JSON.stringify(list.map(x => (typeof x === 'string' ? x : x.modelId ?? x.id ?? x.name)).slice(0, 40))}`)
        }
      }
    }
  })
  child.stderr.on('data', (d) => { stderr += d.toString() })

  const result = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* 已经死了 */ }
      resolve({ notes, stderr, sessionId, models })
    }, 30000)
    child.on('exit', () => {
      clearTimeout(timer)
      resolve({ notes, stderr, sessionId, models })
    })
    child.on('error', (e) => {
      clearTimeout(timer)
      notes.push(`SPAWN ERROR ${e.message}`)
      resolve({ notes, stderr, sessionId, models })
    })
    send({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
      },
    })
  })

  const lines = [...result.notes]
  if (result.stderr.trim() !== '') lines.push(`stderr: ${result.stderr.trim().slice(0, 200)}`)
  return lines.join('\n')
}
