// 端到端验证：连**活的** DSH 内嵌 MCP server（http://127.0.0.1:8765/mcp），
// 列出 DSH 的真实工具，并真调一个。

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const url = process.argv[2] ?? 'http://127.0.0.1:8765/mcp'
const client = new Client({ name: 'dsh-mcp-e2e', version: '1.0.0' })
const transport = new StreamableHTTPClientTransport(new URL(url))
await client.connect(transport)

const listed = await client.listTools()
console.log(`tools/list -> ${listed.tools.length} 个工具`)
const names = listed.tools.map(t => t.name)
console.log('前 15 个:', names.slice(0, 15).join(', '))
console.log('含 vision_?', names.some(n => n.startsWith('vision_')))
console.log('含 bili_?', names.some(n => n.startsWith('bili_')))

// 真调一个**确实在列表里**的无参只读工具，证明 tools/call 真的落到了 ctx.tools.execute()。
// load_workspace_dependencies：无参、只读、返回一段路径信息。
const candidates = ['load_workspace_dependencies', 'read_file', 'pwsh']
let called = null
for (const c of candidates) {
  if (!names.includes(c)) continue
  const args = c === 'read_file' ? { path: 'D:/dsh-workspace/agent-strength/当前.md' } : {}
  try {
    const r = await client.callTool({ name: c, arguments: args })
    called = { name: c, isError: r.isError === true, text: JSON.stringify(r.content).slice(0, 300) }
    break
  }
  catch (e) {
    called = { name: c, isError: true, text: String(e).slice(0, 200) }
    break
  }
}

// 反向测试 1：调一个不存在的工具，必须报错
let unknownRejected = false
try {
  const r = await client.callTool({ name: 'definitely_not_a_tool_xyz', arguments: {} })
  unknownRejected = r.isError === true
}
catch { unknownRejected = true }

// 反向测试 2：给一个**参数必填**的工具传错参数，必须被拒（不能静默通过）
let badArgsRejected = false
const badArgsProbe = names.find(n => {
  const t = listed.tools.find(x => x.name === n)
  const props = t?.inputSchema?.properties
  return props && Object.keys(props).length > 0 && Array.isArray(t?.inputSchema?.required) && t.inputSchema.required.length > 0
})
if (badArgsProbe !== undefined) {
  try {
    const r = await client.callTool({ name: badArgsProbe, arguments: {} })
    badArgsRejected = r.isError === true
  }
  catch { badArgsRejected = true }
}

console.log('调用结果:', JSON.stringify(called))
console.log('未知工具被拒:', unknownRejected)
console.log(`参数不匹配被拒 (${badArgsProbe ?? 'n/a'}):`, badArgsRejected)
await client.close()

const ok = listed.tools.length > 0
  && called !== null && called.isError === false
  && unknownRejected
  && badArgsRejected
console.log(ok ? '\nE2E PASS —— DSH 的工具已通过 MCP 暴露给外部 agent，且真调用成功' : '\nE2E FAIL')
process.exit(ok ? 0 : 1)
