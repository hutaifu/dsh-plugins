// 调 DSH 的 MCP server，把 see_now status 的中文正确打出来（PowerShell 会乱码）。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const st = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.dsh', 'dsh-tools-mcp-server', 'server.json'), 'utf8'))

const body = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  // 参数从环境变量来：PowerShell 传 JSON 字面量会被引号吃掉。
  params: {
    name: process.env.DSH_CALL_TOOL ?? 'see_now',
    arguments: JSON.parse(process.env.DSH_CALL_ARGS ?? '{"action":"status"}'),
  },
})

const res = await fetch(st.url, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body,
})
const raw = await res.text()
const line = raw.split('\n').find(l => l.startsWith('data: '))
if (line === undefined) { console.log('NO DATA LINE:', raw.slice(0, 500)); process.exit(1) }
const obj = JSON.parse(line.slice(6))
for (const c of obj.result?.content ?? []) {
  if (c.type === 'text') console.log(c.text)
  else console.log(`[${c.type} block]`)
}
if (obj.result?.isError) console.log('isError=true')
