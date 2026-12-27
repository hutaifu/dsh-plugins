# dsh-tools-mcp-server

把 DeepSeek Harness 自己的工具，通过 MCP（Model Context Protocol）暴露给外部 agent。

一句话：**在 NTR 的 agent 里用别的模型，同时能用上 DSH 的工具。**

## 它做什么

这个插件在 **DSH 进程内部**起一个 MCP server（HTTP，路径 `/mcp`），
把宿主的 `ctx.tools`（工具注册表）翻译成 MCP 的 `tools/list` 和 `tools/call`。

于是任何一个会讲 MCP 的客户端（比如 NTR 里那些 ACP agent），
只要把它配成 MCP client，就能列出并调用 DSH 的全部工具：
看屏幕、读文件、跑命令、刷 B 站、查记忆……

## 为什么是 MCP，不是 ACP

ACP 的 client 侧方法集是封闭的：
`terminal/create|output|release|wait_for_exit|kill`、`fs/read_text_file`、`fs/write_text_file`、
`session/request_permission`。

没有「按名字调用任意工具」这条通道 ——
所以「NTR 的 agent 直接调 DSH 的工具」在协议层就做不到。

MCP 是唯一可行的桥：**DSH 当 server，agent 当 client。**

## 为什么是 HTTP，不是 stdio

MCP server 必须活在 **DSH 自己的进程里**，才能直接拿到 `ctx.tools`。

走 stdio 就意味着 server 是个**独立进程** —— 独立进程拿不到 `ctx.tools`，
工具调用就得再开一条 IPC 通道绕回 DSH，那不如直接用 HTTP。

## 装

```bash
# profile 里注册（DSH 的 bundle 机制）
pnpm add --dir <profile>/node_modules D:/dsh-workspace/dsh-tools-mcp-server
```

或者用插件管理器：安装本目录后，`dsh.profile.bundles` 里会出现 `dsh-tools-mcp-server`。

## 接上 NTR 的 agent

插件启动后会把实际 URL 写进：

```
~/.dsh/dsh-tools-mcp-server/server.json
```

把这个 url 填进 NTR 的 agent 配置（`~/.dsh/dsh-ntr/agents.json`）：

```json
{
  "agents": [
    {
      "id": "codebuddy",
      "command": "...",
      "mcpServers": [
        { "name": "dsh", "transport": "http", "url": "http://127.0.0.1:8770/mcp" }
      ]
    }
  ]
}
```

### ★ 三个会让它「静默不生效」的坑

1. **插件配置里不要写 `type`。**
   NTR 的 `mcpServers` 用的是**归一化形状**，`transport` 才是判别符。
   ACP wire 形状上的 `type` 由 `dsh-ntr/src/bridge/mcp.ts` 的 `toAcpMcpServers()` 自己加 ——
   你手写 `type:'http'` 反而可能触发校验失败。

2. **stdio 变体不带 `type`，http/sse 带。**
   这条不对称是 ACP 协议自己的，不是本插件的；
   `dsh-ntr/src/bridge/mcp.ts:7-23` 有完整说明（作者实测：stdio 条目带上 `type` 会被静默丢弃，
   agent 只报「工具缺失」）。

3. **端口会变。**
   插件重载时旧实例的 keep-alive 连接不释放，`httpServer.close()` 放不掉端口，
   而旧实例活在 DSH 自己的进程里 —— 不重启 DSH 就杀不掉。
   所以本插件：**优先复用上次记下的端口**（记在 server.json 里），被占才往后找。

## 配置项

| 项 | 默认 | 说明 |
|---|---|---|
| `port` | `8766` | 首选端口。被占则顺延，实际端口写进 server.json |
| `host` | `127.0.0.1` | 绑地址。默认只听本机 |
| `allowPrefixes` | `[]` | 只暴露这些前缀的工具（空 = 全部） |
| `denyNames` | `[]` | 精确拒绝这些工具名（在 allowPrefixes 之后生效） |
| `toolCallTimeoutMs` | `120000` | 单次工具调用超时 |
| `stateFile` | `~/.dsh/dsh-tools-mcp-server/server.json` | 端口记在哪 |

## 图片怎么过桥（两步）

DSH 的图片是**引用**，不是内联字节：

```json
{ "type": "image",
  "attachment": { "attachmentId": "…", "mediaType": "image/png",
                  "width": 798, "height": 237, "bytes": 146669, "name": "see-now-….png" } }
```

字节在宿主的 attachments 服务里（内容寻址存放在 `~/.dsh/attachments/v1/objects/<xx>/<hash>`）。
MCP 客户端只认 base64 内联，所以桥要做两件事：

1. 从 `ctx.get('attachments')` 取回字节 —— 关键是**要传完整引用对象**：
   `svc.readImage(ref)` 才行。只传 `attachmentId` 会得到
   `Attachment reference is invalid` /
   `Stored attachment metadata does not match its reference`
   （服务要拿引用跟存的元数据比对）。
2. 包成 MCP 的 `{type:'image', data:<base64>, mimeType}`。

**实测**：see-now 的 `watch` 交一张 798×237 的 PNG，过桥后
base64 194992 字符 / 解码 146242 字节 / PNG magic `89-50-4E-47` —— 内容是当时的真实屏幕截图。

## 已知边界

- **调用不带 agent 作用域。**
  `ctx.tools.execute()` 不带 `agent` 时走 DSH 的独立服务调用路径
  （`@deepseek-ai/dsh-tools` README:28），
  因此拿不到 per-agent 的 `restrict()` / `guard()` 限制。
  想按 agent 绑定作用域是另一件事（还没做）。

  ★ 副作用：像 see-now 这种**靠调用者身份**决定归属的工具
  （`src/index.js:696-703` 的 `callerSessionOf(run)` 从 `run.agent.session` 取会话 id）
  在这条路上拿不到会话 id —— 图能正常交付，只是「这是谁的会话」是空的。

- **悬浮窗唤醒在 ntr 模式下达不到。**
  see-now 的「在悬浮窗说话 → 叫醒模型」走
  `sessionController.resolveAgent(sessionId)` → `agent.followup()`
  （`src/timer.js:146-169`），需要一个 **DSH 会话**。
  ntr 跑的是外部 ACP agent，没有可 resolve 的 DSH 会话 —— 这条路在 ntr 下是断的。
  （`watch` / `text` 那条路不受影响。）

## 自测

```bash
# 协议层（假 ctx.tools，含两个反向测试）
node test-standalone.mjs
# 期望：ALL PASS —— MCP server 协议层正确

# 对着活的实例跑（要 DSH 已经加载本插件）
node test-live.mjs http://127.0.0.1:8770/mcp
# 期望：E2E PASS —— DSH 的工具已通过 MCP 暴露给外部 agent，且真调用成功
```

`test-live.mjs` 会：
1. `tools/list` 列出真实工具（当前 81 个）
2. 真调一个无参只读工具（`load_workspace_dependencies`），确认拿到真输出
3. 调一个不存在的工具 → 必须报错
4. 给参数必填的工具传空参 → 必须被拒

## 写这个插件踩到的坑（都写在代码注释里了）

1. **只能命名导出，不能有 default 导出。**
   default 会遮住 loader 元数据 ——
   `dsh-ntr/src/index.ts` 头注原文：*"Named exports only (a default export would hide the loader metadata — see harness postmortem 0001)"*。

2. **必须 `export const inject = ['tools']`。**
   不声明就抛 `cannot get property "tools" without inject`。

3. **不要 `export const Config = {...}`。**
   加载器会对导出的 `Config` 调 `.validate()`，普通对象没这个方法 →
   `TypeError: Cannot read properties of undefined (reading 'validate')`。
   配置自己在 `apply` 里校验。

4. **`ctx.effect(body)` 的 body 立即执行，返回的函数才是 disposer。**
   把 close 写在 body 里 → 启动瞬间服务器就被关了
   （日志已经打了 listening，但端口已死）。

5. **用低层 `Server` 而不是 `McpServer`。**
   `McpServer` 只收 zod schema；DSH 给的是已编译好的 JSON Schema。

6. **每个 HTTP 请求一个 `Server` 实例。**
   Protocol 实例只能 connect 一个 transport，复用会抛
   `Already connected to a transport`。

7. **状态目录用 `homedir()/.dsh/<插件名>/`。**
   DSH 进程里没有 `DSH_PROFILE_DIR` 环境变量。
   这个位置是 DSH 插件的惯例 —— `dsh-ntr/src/bridge/state-paths.ts:78-81` 就是这么找 agents.json 的。
