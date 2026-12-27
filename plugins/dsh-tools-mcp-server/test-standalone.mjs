// 独立测试：用一个假的 ctx.tools 驱动插件的 MCP server，验证协议层正确。
// 不依赖 DSH 运行时——纯粹验「MCP server 会不会正确地 list / call」。
//
// 用法：Electron-as-node 跑本文件。
//   ELECTRON_RUN_AS_NODE=1 "DeepSeek Harness.exe" test-standalone.mjs

import { createServer } from 'node:http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

// ★ 先把状态文件指到临时目录再导入插件：
//   插件会把实际 URL 写进 stateFile，并**记住端口**（下次启动优先复用）。
//   不改的话，这个独立测试会污染真实状态文件（把测试端口记成「上次用的端口」，
//   下次启动就会去抢那个端口），还会把测试端口留在真实目录里。
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempProfile = mkdtempSync(join(tmpdir(), 'dsh-mcp-test-'))
const stateFile = join(tempProfile, 'server.json')

const { apply } = await import('./lib/index.js')

// ── 假的 DSH 工具注册表 ──
// 只实现插件真正用到的那几个方法：schemas() / execute()。
//
// ★ execute() 必须**像 DSH 那样校验参数**：
//   DSH 的 defineTool 在工具体里先 validate(args)，违规就抛 ToolArgsError
//   （dsh-tools/src/schema.ts:598-602），由执行管线归一化成失败结果。
//   MCP 的低层 Server 只校验请求信封，**不校验工具参数**——
//   所以参数校验的唯一权威在 DSH 侧。
//   这个假实现照抄那个契约，否则测的就不是真东西。
const SCHEMAS = {
  echo_test: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
  },
  add_test: {
    type: 'object',
    properties: { a: { type: 'number' }, b: { type: 'number' } },
    required: ['a', 'b'],
  },
}

/** 照 DSH 的口径校验参数，违规就抛（模拟 ToolArgsError）。 */
function validateArgs(schema, args) {
  const violations = []
  for (const key of schema.required ?? []) {
    if (args[key] === undefined) violations.push(`missing required property "${key}"`)
  }
  for (const [key, value] of Object.entries(args)) {
    const prop = schema.properties?.[key]
    if (prop === undefined) continue
    if (prop.type === 'string' && typeof value !== 'string') {
      violations.push(`"${key}" must be a string`)
    }
    if (prop.type === 'number' && typeof value !== 'number') {
      violations.push(`"${key}" must be a number`)
    }
  }
  if (violations.length > 0) {
    const error = new Error(`invalid arguments: ${violations.join('; ')}`)
    error.name = 'ToolArgsError'
    throw error
  }
}

const fakeTools = {
  schemas() {
    return [
      { name: 'echo_test', description: '回显传入的文本', parameters: SCHEMAS.echo_test },
      { name: 'add_test', description: '两个数相加', parameters: SCHEMAS.add_test },
    ]
  },
  async execute(input) {
    const call = input.calls[0]
    const args = JSON.parse(call.arguments)
    try {
      validateArgs(SCHEMAS[call.name] ?? { properties: {} }, args)
    }
    catch (error) {
      // DSH 的执行管线会把工具体抛出的错误归一化成失败结果。
      return {
        results: [{
          callId: call.id,
          result: {
            isError: true,
            error: { message: error instanceof Error ? error.message : String(error) },
            content: [],
          },
        }],
        additionalContexts: [],
        concluded: false,
      }
    }
    if (call.name === 'echo_test') {
      return {
        results: [{
          callId: call.id,
          result: { isError: false, content: [{ type: 'text', text: `echo:${args.text}` }] },
        }],
        additionalContexts: [],
        concluded: false,
      }
    }
    if (call.name === 'add_test') {
      return {
        results: [{
          callId: call.id,
          result: { isError: false, content: [{ type: 'text', text: String(args.a + args.b) }] },
        }],
        additionalContexts: [],
        concluded: false,
      }
    }
    return {
      results: [{
        callId: call.id,
        result: { isError: true, error: { message: `unknown tool ${call.name}` }, content: [] },
      }],
      additionalContexts: [],
      concluded: false,
    }
  },
}

// 假的 Cordis context。
// ★ ctx.effect 的真实语义（cordis/src/fiber.ts:408-424）：
//   body **立即执行**，body 返回的函数才是 disposer。
//   所以这个假实现必须是：调用 body，把返回值存成 disposer，**不立刻调用它**。
//   （第一版这里写成了 `effect: (fn) => { fn(); return () => {} }`——
//     立刻执行了 body，导致服务器在启动瞬间就被关掉，
//     但日志已经打了「listening」：正是「在跑，但报假信」那个形状。）
const disposers = []
const fakeCtx = {
  tools: fakeTools,
  logger: () => ({ info: console.log, warn: console.warn, error: console.error }),
  effect: (body) => {
    const disposer = body()
    disposers.push(disposer)
    return () => {
      const index = disposers.indexOf(disposer)
      if (index >= 0) disposers.splice(index, 1)
      disposer()
    }
  },
  state: { statePath: 'D:/dsh-workspace/dsh-tools-mcp-server/.state.json' },
}

// ── 起服务 ──
await apply(fakeCtx, { port: 8799, host: '127.0.0.1', stateFile })

const url = 'http://127.0.0.1:8799/mcp'

// ── 当作 MCP client 连上去 ──
const client = new Client({ name: 'test-client', version: '1.0.0' })
const transport = new StreamableHTTPClientTransport(new URL(url))
await client.connect(transport)

const failures = []
function check(label, condition, detail) {
  if (condition) {
    console.log(`PASS  ${label}`)
  }
  else {
    console.log(`FAIL  ${label}${detail !== undefined ? ` — ${detail}` : ''}`)
    failures.push(label)
  }
}

// 1) tools/list 必须非空
const listed = await client.listTools()
check('tools/list 返回非空列表', listed.tools.length > 0, `got ${listed.tools.length}`)
console.log('      工具名:', listed.tools.map(t => t.name).join(', '))
check('工具名正确', listed.tools.some(t => t.name === 'echo_test'))
const echoTool = listed.tools.find(t => t.name === 'echo_test')
check('inputSchema 带上了', echoTool?.inputSchema?.properties?.text !== undefined)
console.log('      inputSchema:', JSON.stringify(echoTool?.inputSchema))

// 2) tools/call 必须真的落到 ctx.tools.execute
const called = await client.callTool({ name: 'echo_test', arguments: { text: '你好' } })
check('tools/call 返回文本', called.content?.[0]?.text === 'echo:你好', JSON.stringify(called.content))
check('tools/call 未标记为错误', called.isError !== true)

// 3) 数值参数
const added = await client.callTool({ name: 'add_test', arguments: { a: 2, b: 3 } })
check('tools/call 数值参数', added.content?.[0]?.text === '5', JSON.stringify(added.content))

// 4) 反向测试：不存在的工具必须报错，不能静默返回空
try {
  const bad = await client.callTool({ name: 'no_such_tool_xyz', arguments: {} })
  check('未知工具必须报错', bad.isError === true, `isError=${bad.isError}`)
}
catch (error) {
  check('未知工具必须报错（抛异常）', true)
}

// 5) 反向测试：schema 不匹配必须被拒（不能静默通过）
try {
  const bad = await client.callTool({ name: 'echo_test', arguments: { wrong: 1 } })
  const failed = bad.isError === true
  check('参数不匹配被拒', failed, `isError=${bad.isError} content=${JSON.stringify(bad.content)}`)
}
catch (error) {
  check('参数不匹配被拒（抛异常）', true)
}

await client.close()
console.log('')
if (failures.length === 0) {
  console.log('ALL PASS —— MCP server 协议层正确')
  process.exit(0)
}
else {
  console.log(`FAILED: ${failures.join(', ')}`)
  process.exit(1)
}
