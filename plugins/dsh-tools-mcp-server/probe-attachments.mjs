// 探针：在 DSH 进程里摸清 attachments 服务的真实接口。
// 目的：把 see-now 的 result.images（attachment 引用）变成 MCP 的 base64 image 块。
//
// ★ 为什么不能靠读源码定：DSH 的 attachments 服务在 app.asar 里，
//   外面读不到；而且这个接口的形状（返回什么、怎么取字节）必须实测。

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const url = process.argv[2] ?? 'http://127.0.0.1:8770/mcp'
const client = new Client({ name: 'probe', version: '1.0.0' })
await client.connect(new StreamableHTTPClientTransport(new URL(url)))

// 调 see_now 的 watch —— 它会把图交给宿主 attachments 服务，并在 meta 里留下线索
const r = await client.callTool({
  name: 'see_now',
  arguments: { action: 'watch', seconds: 2 },
})

console.log('=== MCP 返回的 content 块类型 ===')
for (const c of r.content ?? []) {
  console.log(`  type=${c.type} keys=${Object.keys(c).join(',')} textLen=${c.text?.length ?? '-'}`)
}
console.log('=== 整条结果的所有顶层字段 ===')
console.log('  ', Object.keys(r).join(', '))
console.log('=== 结构化内容（_meta / structuredContent）===')
if (r.structuredContent !== undefined) {
  console.log('  structuredContent =', JSON.stringify(r.structuredContent).slice(0, 1200))
}
if (r._meta !== undefined) {
  console.log('  _meta =', JSON.stringify(r._meta).slice(0, 1200))
}
await client.close()
