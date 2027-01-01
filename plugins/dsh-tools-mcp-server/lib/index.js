// dsh-tools-mcp-server — 把 DSH 自己的工具暴露成 MCP server
//
// 目的：让 NTR（ACP 客户端）背后的那个外部 agent（Claude Code / Codex / CodeBuddy…）
//       也能调用 DSH 的工具（vision_*、bili_*、memq…）。
//
// 方向说明：NTR 的 agent 只认 MCP（`mcpServers` 配置，ACP 线格式），
//   而 ACP 的 client 方法集是封闭的（terminal/* + fs/read_text_file + fs/write_text_file +
//   session/request_permission），没有「任意命名工具」的通道。
//   ⇒ 唯一能打通的是 MCP：DSH 当 MCP server，NTR 的 agent 当 MCP client。
//
// 本插件为什么起在 DSH 进程里（而不是独立进程 + IPC）：
//   `ctx.tools` 是**进程内**、按 agent scope 分层的服务。起在同一个进程里，
//   工具调用可以直接落到 `ctx.tools.execute()`，不需要自己造 IPC 协议。
//
// 传输选 HTTP（不是 stdio）的原因：
//   stdio 需要一个独立进程 → 那个进程拿不到 DSH 的 ctx.tools。
//   HTTP 让 server 端活在 DSH 进程内，agent 侧只需一个 url。
//   NTR 的 `AcpMcpServerDef` 支持 `{ transport:'http', url }`（protocol.ts:136-143），
//   且 http/sse **必须带** `type` 字段（mcp.ts:7-23 的警告只针对 stdio）。
//
// 用的是 MCP SDK 的**低层** `Server` 而不是高层 `McpServer`：
//   `McpServer.registerTool()` 只收 zod schema（mcp.d.ts:161 的 `InputArgs` 约束），
//   而 DSH 的 `ctx.tools.schemas()` 给的是**已经编好的 JSON Schema**。
//   低层 `Server` 直接接原始 JSON Schema，不用再转一层 zod。

import { createServer } from 'node:http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'

export const name = 'dsh-tools-mcp-server'

/**
 * ★ 必须声明 inject：插件要读 `ctx.tools`（工具注册表），
 *   不声明就会在 apply 里抛 "cannot get property \"tools\" without inject"。
 *   dsh-tools 服务自己的 key 就是 'tools'（ToolsService extends Service，super(ctx,'tools')）。
 */
export const inject = ['tools', 'attachments']

/**
 * 配置默认值。
 *
 * ★ 不要 `export const Config = {...}`：DSH 的加载器会对导出的 `Config`
 *   调 `.validate(...)`，而普通对象没有这个方法 —— 插件会在这里炸掉：
 *   "TypeError: Cannot read properties of undefined (reading 'validate')"。
 *   正确做法像 dsh-ntr 那样：自己不导出 Config，在 apply 里自己校验。
 *   （对照：dsh-ntr/src/index.ts 只导出 name / inject / apply。）
 */
const DEFAULTS = {
  // 8766 而不是 8765：8765 曾被一个「先 listen 后抛错」的旧构建占住，
  // 而占住它的就是 DSH 自己的进程 —— 不重启 DSH 就放不掉那个端口。
  // 换端口比杀进程安全：这是本插件自己的端口，不该去动宿主的。
  port: 8766,
  host: '127.0.0.1',
  allowPrefixes: [],
  denyNames: [],
  toolCallTimeoutMs: 120000,
  /** 端口记在哪个文件。空 = 默认 ~/.dsh/dsh-tools-mcp-server/server.json。 */
  stateFile: '',
  /** 调试：把工具结果的形状写到这个文件。空 = 不写。 */
  debugDumpPath: '',
}

/** 校验并归一化配置。非法值退回默认值，不抛——插件不该因为配置写错就不加载。 */
function resolveConfig(raw) {
  const config = raw ?? {}
  const number = (value, fallback) =>
    (typeof value === 'number' && Number.isFinite(value) && value >= 0) ? value : fallback
  const strings = (value, fallback) =>
    Array.isArray(value) && value.every(entry => typeof entry === 'string') ? [...value] : fallback
  return {
    port: number(config.port, DEFAULTS.port),
    host: typeof config.host === 'string' && config.host !== '' ? config.host : DEFAULTS.host,
    allowPrefixes: strings(config.allowPrefixes, DEFAULTS.allowPrefixes),
    denyNames: strings(config.denyNames, DEFAULTS.denyNames),
    toolCallTimeoutMs: number(config.toolCallTimeoutMs, DEFAULTS.toolCallTimeoutMs),
    stateFile: typeof config.stateFile === 'string' ? config.stateFile : DEFAULTS.stateFile,
    debugDumpPath: typeof config.debugDumpPath === 'string' ? config.debugDumpPath : DEFAULTS.debugDumpPath,
  }
}

/**
 * 把工具结果的**形状**（不含大块字节）写进文件，用来定接口。
 * 只在 debugDumpPath 配了的时候才干这活。
 */
async function dumpResultShape(file, name, result, ctx) {
  try {
    const { writeFileSync } = await import('node:fs')
    const shape = (value, depth = 0) => {
      if (depth > 3) return '…'
      if (value === null) return null
      if (Array.isArray(value)) return value.map(v => shape(v, depth + 1))
      if (typeof value === 'object') {
        const out = {}
        for (const [k, v] of Object.entries(value)) out[k] = shape(v, depth + 1)
        return out
      }
      if (typeof value === 'string') {
        return value.length > 120
          ? `<string len=${value.length} head=${value.slice(0, 60)}>`
          : value
      }
      return value
    }
    // 顺便把 attachments 服务的方法名列出来 —— 图片字节要从那里取。
    let attachmentsApi
    try {
      const svc = ctx.get?.('attachments')
      if (svc !== undefined && svc !== null) {
        const proto = Object.getPrototypeOf(svc)
        const names = new Set([
          ...Object.keys(svc),
          ...(proto === undefined || proto === null ? [] : Object.getOwnPropertyNames(proto)),
        ])
        attachmentsApi = [...names].filter(n => typeof n === 'string' && !n.startsWith('_')).sort()
      }
      else {
        attachmentsApi = '(no attachments service)'
      }
    }
    catch (error) {
      attachmentsApi = `(error: ${error instanceof Error ? error.message : String(error)})`
    }
    writeFileSync(
      file,
      JSON.stringify({ tool: name, result: shape(result), attachmentsApi }, null, 2),
      'utf8',
    )
  }
  catch { /* 调试用，失败不影响主流程 */ }
}

/**
 * 把 DSH 的 ContentBlock[] 转成 MCP 的 content[]。
 *
 * ★ 图片要**两跳**才拿得到字节：
 *   1. 工具结果里是 `{type:'image', attachment:{attachmentId, mediaType, width, height, bytes, name}}`
 *      —— 这只是引用，字节不在 content 里。
 *   2. 字节在宿主 attachments 服务里，要用 attachmentId 去取
 *      （实测的服务方法：readImage / readImageRequest / readFileStream）。
 *   MCP 客户端只认 base64 内联的 image 块，所以这里必须把引用**解成字节**。
 *   —— 这就是之前「图片过不了桥」的原因：只映射 content 的话，image 块会被整个丢掉。
 */
function toMcpContent(content) {
  const out = []
  for (const block of content ?? []) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      out.push({ type: 'text', text: block.text })
    }
    // 图片块在这里被跳过 —— 它要异步取字节，由 toMcpContentAsync 处理。
  }
  return out
}

/**
 * 同上，但图片会真的取回字节并内联成 MCP 的 image 块。
 *
 * @param ctx DSH 的 Cordis Context（要拿 attachments 服务）
 * @param content DSH 的 ContentBlock[]
 * @returns {Promise<object[]>} MCP content[]
 */
async function toMcpContentAsync(ctx, content) {
  const out = toMcpContent(content)
  for (const block of content ?? []) {
    if (block?.type !== 'image') continue
    const ref = block.attachment
    if (ref === undefined || ref === null) continue
    const mediaType = typeof ref.mediaType === 'string' ? ref.mediaType : 'image/png'
    try {
      const bytes = await readAttachmentBytes(ctx, ref)
      if (bytes === undefined) {
        out.push({ type: 'text', text: `[image ${ref.name ?? ref.attachmentId ?? ''} could not be read]` })
        continue
      }
      out.push({ type: 'image', data: bytes.toString('base64'), mimeType: mediaType })
    }
    catch (error) {
      out.push({
        type: 'text',
        text: `[image ${ref.name ?? ref.attachmentId ?? ''} failed: ${error instanceof Error ? error.message : String(error)}]`,
      })
    }
  }
  return out
}

/**
 * 按 attachmentId 从宿主 attachments 服务取回图片字节。
 *
 * ★ 为什么不能靠猜：attachments 服务在不同 DSH 版本上方法名/签名不一样，
 *   这里按优先级试几种，拿到就返回。
 */
async function readAttachmentBytes(ctx, ref) {
  const svc = ctx.get?.('attachments')
  if (svc === undefined || svc === null) return undefined
  const id = ref.attachmentId
  if (typeof id !== 'string' || id === '') return undefined

  const attempts = []
  // 1) 传**完整引用对象**（最可能对）：服务要拿引用跟存的元数据比对，
  //    只给 id 会得到 "Attachment reference is invalid" /
  //    "Stored attachment metadata does not match its reference"。
  if (typeof svc.readImage === 'function') {
    for (const [label, arg] of [
      ['readImage(ref)', ref],
      ['readImage({attachment:ref})', { attachment: ref }],
      ['readImage({attachmentId,mediaType,width,height,bytes,name})', { ...ref }],
    ]) {
      try {
        const got = await svc.readImage.call(svc, arg)
        const bytes = pickBytes(got)
        attempts.push(`${label}->${bytes === undefined ? 'no-bytes' : `bytes(${bytes.length})`}`)
        if (bytes !== undefined) return bytes
      }
      catch (error) {
        attempts.push(`${label}->ERR ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  // 2) readImageRequest 的各种形态
  if (typeof svc.readImageRequest === 'function') {
    for (const [label, arg] of [
      ['readImageRequest(ref)', ref],
      ['readImageRequest({attachmentId})', { attachmentId: id }],
      ['readImageRequest({attachment:ref})', { attachment: ref }],
    ]) {
      try {
        const got = await svc.readImageRequest.call(svc, arg)
        const bytes = pickBytes(got)
        attempts.push(`${label}->${bytes === undefined ? 'no-bytes' : `bytes(${bytes.length})`}`)
        if (bytes !== undefined) return bytes
      }
      catch (error) {
        attempts.push(`${label}->ERR ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  // 3) readFileStream
  if (typeof svc.readFileStream === 'function') {
    for (const [label, arg] of [['readFileStream(ref)', ref], ['readFileStream(id)', id]]) {
      try {
        const got = await svc.readFileStream.call(svc, arg)
        const bytes = await pickBytesAsync(got)
        attempts.push(`${label}->${bytes === undefined ? 'no-bytes' : `bytes(${bytes.length})`}`)
        if (bytes !== undefined) return bytes
      }
      catch (error) {
        attempts.push(`${label}->ERR ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  // 4) 直接从磁盘读：服务把图存在 root/imageHostPath 下面
  try {
    const { readFileSync, existsSync, readdirSync } = await import('node:fs')
    const { join } = await import('node:path')
    const roots = [svc.root, svc.imageHostPath, svc.fileHostPath, svc.cacheRoot]
    for (const root of roots) {
      if (typeof root !== 'string' || root === '') continue
      for (const rel of [id, ref.name, join(id, ref.name ?? ''), join(id, 'data'), join(id, 'image')]) {
        if (typeof rel !== 'string' || rel === '') continue
        const p = join(root, rel)
        if (!existsSync(p)) continue
        const bytes = readFileSync(p)
        attempts.push(`disk(${p})->bytes(${bytes.length})`)
        if (bytes.length > 0) return bytes
      }
      // 目录里逐个找同名文件
      try {
        for (const entry of readdirSync(root, { withFileTypes: true })) {
          if (entry.name === ref.name || entry.name === id) {
            const p = join(root, entry.name)
            const bytes = readFileSync(p)
            attempts.push(`diskDir(${p})->bytes(${bytes.length})`)
            if (bytes.length > 0) return bytes
          }
        }
      }
      catch { /* 目录读不了就跳过 */ }
    }
    attempts.push(`disk->not-found roots=${JSON.stringify(roots)}`)
  }
  catch (error) {
    attempts.push(`disk->ERR ${error instanceof Error ? error.message : String(error)}`)
  }
  const note = `[image ${ref.name ?? id} could not be read] tries: ${attempts.join(' | ')}`
  if (process.env.DSH_MCP_DEBUG === '1') console.warn(note)
  throw new Error(note)
}

/** 从各种返回形态里挑出字节：Buffer / Uint8Array / ArrayBuffer / base64 字符串。 */
function pickBytes(got) {
  if (got === undefined || got === null) return undefined
  if (Buffer.isBuffer(got)) return got
  if (got instanceof Uint8Array) return Buffer.from(got)
  if (got instanceof ArrayBuffer) return Buffer.from(got)
  if (typeof got === 'string') {
    // base64（PNG 的头是 iVBOR）
    return Buffer.from(got, 'base64')
  }
  if (typeof got === 'object') {
    for (const key of ['data', 'bytes', 'buffer', 'content']) {
      if (key in got) {
        const inner = pickBytes(got[key])
        if (inner !== undefined) return inner
      }
    }
  }
  return undefined
}

/** pickBytes 的异步版（流要 await）。 */
async function pickBytesAsync(got) {
  if (got === undefined || got === null) return undefined
  if (typeof got[Symbol.asyncIterator] === 'function') {
    const chunks = []
    for await (const chunk of got) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    return Buffer.concat(chunks)
  }
  if (typeof got.arrayBuffer === 'function') {
    return Buffer.from(await got.arrayBuffer())
  }
  return pickBytes(got)
}

/**
 * 建一个 MCP server，把当前 scope 下可见的 DSH 工具全部注册进去。
 *
 * ★ 每个 HTTP 请求必须用**新的** Server 实例：一个 Protocol 实例只能
 *   connect 到一个 transport（protocol.js:221 的 "Already connected to a
 *   transport"），复用同一个实例接第二个 transport 会直接抛。
 *
 * @param ctx DSH 的 Cordis Context（提供 ctx.tools）
 * @param options 过滤与超时配置
 * @returns MCP Server 实例
 */
function createMcpServer(ctx, options) {
  const server = new Server(
    { name: 'dsh-tools', version: '0.1.0' },
    {
      capabilities: { tools: { listChanged: false } },
      instructions:
        'DSH 的工具。这些工具跑在宿主应用（DeepSeek Harness）进程内，'
        + '可以调用宿主的能力（看屏幕、查记忆、操作浏览器、跑命令等）。',
    },
  )

  // tools/list：把 DSH 的可见工具原样导出。
  server.setRequestHandler(
    ListToolsRequestSchema,
    async () => {
      // DSH 0.4+ exposes ToolDefinition[] through getAll(); older builds
      // exposed compiled JSON schemas through schemas(). Keep both paths so
      // this bridge works across the profile upgrade.
      const definitions = typeof ctx.tools.getAll === 'function'
        ? ctx.tools.getAll()
        : ctx.tools.schemas()
      const tools = []
      for (const definition of definitions) {
        if (!isAllowed(definition.name, options)) continue
        tools.push({
          name: definition.name,
          description: definition.description,
          inputSchema: definition.parameters ?? { type: 'object', properties: {} },
        })
      }
      return { tools }
    },
  )

  // tools/call：转回 DSH 的执行管线。
  server.setRequestHandler(
    CallToolRequestSchema,
    async (request) => {
      const name = request.params.name
      const args = request.params.arguments ?? {}
      if (!isAllowed(name, options)) {
        return {
          isError: true,
          content: [{ type: 'text', text: `tool "${name}" is not exposed by this MCP server` }],
        }
      }
      // 没有 agent：走 DSH 的独立服务调用路径（dsh-tools README:28 明确支持）。
      // 代价是失去 per-agent 的 restrict()/guard() 作用范围——这是已知的取舍。
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), options.toolCallTimeoutMs)
      try {
        const batch = await ctx.tools.execute({
          calls: [{ type: 'tool-call', id: `mcp-${Date.now()}`, name, arguments: JSON.stringify(args) }],
          signal: controller.signal,
        })
        const result = batch.results[0]?.result
        if (result === undefined) {
          return { isError: true, content: [{ type: 'text', text: `tool "${name}" produced no result` }] }
        }
        if (options.debugDumpPath !== undefined && options.debugDumpPath !== '') {
          await dumpResultShape(options.debugDumpPath, name, result, ctx)
        }
        if (result.isError) {
          return {
            isError: true,
            content: [{ type: 'text', text: result.error?.message ?? `tool "${name}" failed` }],
          }
        }
        return { content: await toMcpContentAsync(ctx, result.content) }
      }
      catch (error) {
        return {
          isError: true,
          content: [{ type: 'text', text: `tool "${name}" threw: ${error instanceof Error ? error.message : String(error)}` }],
        }
      }
      finally {
        clearTimeout(timer)
      }
    },
  )

  return server
}

/** 名字是否允许暴露。 */
function isAllowed(toolName, options) {
  for (const denied of options.denyNames ?? []) {
    if (toolName === denied) return false
  }
  const prefixes = options.allowPrefixes ?? []
  if (prefixes.length === 0) return true
  return prefixes.some(prefix => toolName.startsWith(prefix))
}

/**
 * 记下端口的文件路径。
 *
 * ★ 用 homedir()/.dsh/<插件名>/，不用 DSH_PROFILE_DIR：
 *   DSH 进程里没有这个环境变量（实测：DSH_PROFILE_DIR 未设置，文件没被写出来）。
 *   而这是 DSH 插件约定俗成的状态目录位置 —— dsh-ntr 就是这么找 agents.json 的
 *   （dsh-ntr/src/bridge/state-paths.ts:78-81: pluginStateDir() → join(home,'.dsh','dsh-ntr')）。
 *   同一个位置，NTR 的 agents.json 也在那儿，一眼能找到。
 */
async function resolveUrlFile(stateFile) {
  if (typeof stateFile === 'string' && stateFile !== '') return stateFile
  const { homedir } = await import('node:os')
  const { join } = await import('node:path')
  return join(homedir(), '.dsh', 'dsh-tools-mcp-server', 'server.json')
}

/** 读上次记下的端口；读不到或读坏了就返回 undefined（走默认端口）。 */
async function readRememberedPort(urlFile) {
  try {
    const { readFileSync } = await import('node:fs')
    const parsed = JSON.parse(readFileSync(urlFile, 'utf8'))
    return typeof parsed.port === 'number' && parsed.port > 0 ? parsed.port : undefined
  }
  catch {
    return undefined
  }
}

/**
 * Cordis 插件入口。起一个本地 HTTP server，承载 MCP server。
 */
export async function apply(ctx, config = {}) {
  const logger = ctx.logger(name)
  const options = resolveConfig(config)

  const httpServer = createServer(async (req, res) => {
    // 每个请求一个 Server 实例 + 一个 transport：无状态模式。
    // ★ 不能复用同一个 Server：Protocol 实例只能 connect 一个 transport
    //   （protocol.js:221 "Already connected to a transport"）。
    let transport
    try {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined, // 无状态模式：每次请求独立处理
      })
      const server = createMcpServer(ctx, options)
      res.on('close', () => { void transport.close() })
      await server.connect(transport)
      await transport.handleRequest(req, res)
    }
    catch (error) {
      logger.error(`request failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'text/plain' })
        res.end('internal error')
      }
    }
  })

  // 监听端口的选择：
  //  ① 优先用「上次记下的那个端口」——重启后端口不变，NTR 的 agents.json 不会失效；
  //  ② 否则用配置的端口；
  //  ③ 都被占就往后找空闲的（插件重载时旧实例的 keep-alive 连接可能还开着）。
  //
  // ★ 为什么必须记住端口：插件重载时 httpServer.close() 不会断开已有的 keep-alive
  //   连接，端口放不掉；而旧实例活在 **DSH 自己的进程**里，不重启 DSH 就杀不掉。
  //   所以「固定端口 + 热重载」必然 EADDRINUSE。
  //   记住端口 + 自动兜底，两个问题一起解。
  const urlFile = await resolveUrlFile(options.stateFile)
  let preferredPort = options.port
  if (urlFile !== undefined) {
    const remembered = await readRememberedPort(urlFile)
    if (remembered !== undefined) {
      preferredPort = remembered
      logger.info(`reusing remembered port ${preferredPort} from ${urlFile}`)
    }
  }

  const sockets = new Set()
  httpServer.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })

  let port = preferredPort
  for (let attempt = 0; attempt < 20; attempt++) {
    const candidate = preferredPort === 0 ? 0 : preferredPort + attempt
    try {
      await new Promise((resolve, reject) => {
        const onError = (error) => reject(error)
        httpServer.once('error', onError)
        httpServer.listen(candidate, options.host, () => {
          httpServer.removeListener('error', onError)
          resolve()
        })
      })
      port = candidate
      break
    }
    catch (error) {
      if (error?.code !== 'EADDRINUSE') throw error
      logger.warn(`port ${candidate} busy, trying ${candidate + 1}`)
    }
  }

  const address = httpServer.address()
  const actualPort = typeof address === 'object' && address !== null ? address.port : port
  const url = `http://${options.host}:${actualPort}/mcp`

  logger.info(`MCP server for DSH tools listening on ${url}`)

  // 把实际 URL 写进 profile 目录（用环境变量拿路径，不需要 ctx.state 的 inject）。
  // NTR 的 agents.json 里填这个 url；端口若被占用会自动换，这里写的就是真的那个。
  if (urlFile !== undefined) {
    try {
      const { writeFileSync, mkdirSync } = await import('node:fs')
      const { dirname } = await import('node:path')
      mkdirSync(dirname(urlFile), { recursive: true })
      writeFileSync(urlFile, JSON.stringify({ url, port: actualPort, host: options.host }, null, 2), 'utf8')
      logger.info(`MCP url written to ${urlFile}`)
    }
    catch (error) {
      logger.warn(`could not write MCP url file: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  logger.info(`NTR 的 agent 配置里加：mcpServers: [{ name: 'dsh', transport: 'http', url: '${url}' }]`)

  // 把清理挂到 fiber 卸载上。
  // ★ ctx.effect(body) 的 body **立即执行**，body 返回的函数才是 disposer。
  //   写成 ctx.effect(() => { close() }) 会让 close 在启动瞬间就跑掉——
  //   服务器当场死掉，但日志已经打了「listening」。这是本插件第一版的真 bug。
  ctx.effect(() => {
    return () => {
      // 拆掉所有 keep-alive 连接，否则 httpServer.close() 不会真正释放端口：
      // close() 只停收新连接，已有连接会一直挂着直到客户端自己关。
      for (const socket of sockets) {
        socket.destroy()
      }
      sockets.clear()
      httpServer.close()
    }
  })
}

// ★ 只用命名导出，**不要 default 导出**：
//   dsh-ntr/src/index.ts 的头注原文——"Named exports only (a default export
//   would hide the loader metadata — see harness postmortem 0001)"。
//   带 default 导出时加载器会读 default，named 的 inject 就被遮住了，
//   于是 apply 里访问 ctx.tools 抛 "cannot get property tools without inject"。
