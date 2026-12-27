/**
 * dsh-tool-switch —— 会话级工具可见性开关（Host 半侧）
 *
 * 用户/模型在某个会话里决定「这一轮对话中模型能用哪些工具」。关掉的工具从
 * 提示词清单、PTC 绑定、执行集合三处同时消失（调用返回 UNKNOWN_TOOL），下一条消息生效。
 *
 * 机制：ctx.tools.restrict({ allow }) 是 DSH 官方的按 agent 遮罩 API。只在 agent.ctx
 * 作用域里调用，遮罩才只作用于该 agent。记「关闭集合」而非「开启集合」：
 * allow = restrictableNames − disabled，所以后到的 MCP 工具默认可见，不会被悄悄吞掉。
 *
 * 三个入口写同一份 state.json、走同一重装逻辑：
 *   1) ⚙工具按钮（客户端 bundle，挂在 conversation.composer.dock）
 *   2) /tools 斜杠命令（有命令适配器的入口）
 *   3) tool_switch 工具（任何入口，含 headless/QQ；自己永远不会被关掉）
 *
 * 与 dsh-tool-trim 的关系：trim 用 deny 静态裁「从未调用」的工具，本插件按会话动态开关。
 * 两者都走 restrict，限制相交；trim 的 allow 集合已排除它隐藏的工具，因此不会冲突。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-tool-switch'
/** cordis：这两个服务不存在时插件不激活。 */
export const inject = ['tools', 'agents']
export const ROUTE = '/tool-switch/state'
const MAX_BODY_BYTES = 64 * 1024
const MAX_NAME_LENGTH = 200
const SWITCH_TOOL_NAME = 'tool_switch'

// 分组规则
const CORE_GROUPS = [
  { id: 'session', label: '会话与计划', order: 0, test: (name) => /^(todo_write|create_goal|get_goal|update_goal|ask_user_question|present|skill|exit_plan_mode)$/.test(name) || /^schedule_/.test(name) },
  { id: 'shell', label: '终端与执行', order: 1, test: (name) => /^(pwsh|bash|run_code|shell|terminal|exec)$/.test(name) || /^job_/.test(name) },
  { id: 'fs', label: '文件与检索', order: 2, test: (name) => /^(read|write|edit|glob|grep|read_image|read_animation)$/.test(name) || /^(ls|list_dir|list_files|move|copy|remove|mkdir)/.test(name) || name === 'load_workspace_dependencies' },
  { id: 'web', label: '网络检索', order: 3, test: (name) => /^(web_search|web_fetch)$/.test(name) },
  { id: 'agent', label: '子代理与编排', order: 4, test: (name) => /^(subagent|subagent_fork|send_message|list_agents|interrupt_agent|workflow)$/.test(name) || /^list_subagent_/.test(name) },
  { id: 'office', label: '文档与演示', order: 5, test: (name) => /^(office_|ppt)/.test(name) },
  { id: 'media', label: '图像与音视频', order: 6, test: (name) => /^(comfyui_|image_generate)/.test(name) },
  { id: 'mcp-resource', label: 'MCP 资源', order: 7, test: (name) => /^(list_mcp_resource|list_mcp_resources|list_mcp_resource_templates|read_mcp_resource)$/.test(name) },
  { id: 'social', label: '社交与发布', order: 8, test: (name) => /^x_(post|delete|search|timeline|thread|status|probe)$/.test(name) },
  { id: 'toolchain', label: '工具链与维护', order: 9, test: (name) => /^(purge_|install_local_workbench|plugin_manager|working_directory|gain_qq_tools|ops_)/.test(name) },
]
const MCP_PATTERN = /^mcp__([A-Za-z0-9_.-]+)__/
function groupOf(name) {
  const mcp = MCP_PATTERN.exec(name)
  if (mcp !== null) return { id: `mcp:${mcp[1]}`, label: `${mcp[1]} · MCP`, order: 100, tool: name.slice(mcp[0].length) }
  for (const group of CORE_GROUPS) if (group.test(name)) return { id: group.id, label: group.label, order: group.order, tool: name }
  const underscore = name.indexOf('_')
  if (underscore > 0) return { id: `x:${name.slice(0, underscore)}`, label: name.slice(0, underscore), order: 800, tool: name }
  return { id: 'other', label: '其他', order: 900, tool: name }
}

function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback } }
function sessionIdOf(agent) { const id = agent?.session?.id ?? agent?.id; return typeof id === 'string' ? id : undefined }

class SelectionStore {
  constructor(file) {
    this.file = file
    const loaded = readJson(file, undefined)
    this.data = loaded !== null && typeof loaded === 'object' && typeof loaded.sessions === 'object' && loaded.sessions !== null
      ? loaded : { version: 1, sessions: {} }
    if (this.data.version !== 1) this.data.version = 1
  }
  disabled(sessionId) {
    const list = Array.isArray(this.data.sessions[sessionId]?.disabled) ? this.data.sessions[sessionId].disabled : []
    const out = new Set()
    for (const n of list) { if (typeof n !== 'string' || n.length === 0 || n.length > MAX_NAME_LENGTH) continue; out.add(n) }
    return out
  }
  set(sessionId, disabled) {
    const cleaned = new Set()
    for (const n of disabled) { if (typeof n !== 'string' || n.length === 0 || n.length > MAX_NAME_LENGTH) continue; cleaned.add(n) }
    const list = [...cleaned].sort()
    if (list.length === 0) delete this.data.sessions[sessionId]
    else this.data.sessions[sessionId] = { disabled: list, updatedAt: new Date().toISOString() }
    this.flush()
    return cleaned
  }
  flush() { try { fs.mkdirSync(path.dirname(this.file), { recursive: true }); fs.writeFileSync(this.file, `${JSON.stringify(this.data, null, 2)}\n`, 'utf8') } catch {} }
}

/** 导出纯逻辑，便于单测 */
export function classify(name) { return groupOf(name) }
export function resolveTargetsFromTools(tools, spec) {
  const needle = String(spec ?? '').trim()
  if (needle.length === 0) return { error: '缺少目标' }
  const restrictable = tools.filter((t) => !t.locked)
  if (restrictable.length === 0) return { error: '这个会话没有可开关的工具' }
  if (/^(all|全部)$/i.test(needle)) return { names: restrictable.map((t) => t.name), label: '全部可关闭工具' }
  const byName = restrictable.filter((t) => t.name === needle)
  if (byName.length > 0) return { names: [needle], label: needle }
  const byGroup = restrictable.filter((t) => t.group === needle || t.label === needle ||
    needle === `mcp:${t.group}` || t.group === `mcp:${needle}` || t.label.startsWith(needle + ' ·'))
  if (byGroup.length > 0) return { names: byGroup.map((t) => t.name), label: needle }
  const byPrefix = restrictable.filter((t) => t.name.startsWith(needle.replace(/\*$/, '')))
  if (byPrefix.length > 0) return { names: byPrefix.map((t) => t.name), label: `${needle}*` }
  return { error: `找不到目标「${needle}」` }
}

export function apply(ctx, config = {}) {
  const settings = config ?? {}
  const stateDir = settings.stateDir ? String(settings.stateDir) : path.join(os.homedir(), '.dsh-tool-switch')
  const store = new SelectionStore(path.join(stateDir, 'state.json'))
  const logPath = path.join(stateDir, 'host.log')
  const log = (m) => { try { fs.mkdirSync(stateDir, { recursive: true }); fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${m}\n`, 'utf8') } catch {} }
  const warn = (message, cause) => { try { ctx.logger?.warn?.(`[tool-switch] ${message}${cause === undefined ? '' : `: ${String(cause?.message ?? cause)}`}`) } catch {} }
  log('boot v0.2.1 (local port)')

  const live = new Map()
  const installed = new Map()

  function viewOf(agent) { try { return ctx.tools.view(agent) } catch (e) { warn('tools.view() failed', e); return undefined } }
  function restrictableOf(agent) { const v = viewOf(agent); return v?.restrictableNames instanceof Set ? v.restrictableNames : new Set() }

  function syncSession(sessionId) {
    const agent = live.get(sessionId)
    if (!agent) { installed.delete(sessionId); return }
    const disabled = store.disabled(sessionId)
    const restrictable = restrictableOf(agent)
    const allow = [...restrictable].filter((n) => !disabled.has(n))
    const signature = disabled.size === 0 ? 'all' : `allow:${allow.slice().sort().join('\u0000')}`
    const current = installed.get(sessionId)
    if (current && current.signature === signature) return
    if (current) { try { current.dispose() } catch (e) { warn(`lifting previous restriction failed (${sessionId})`, e) } installed.delete(sessionId) }
    if (disabled.size === 0) return
    try {
      const dispose = agent.ctx.tools.restrict({ allow })
      installed.set(sessionId, { signature, dispose })
      log(`session=${sessionId} disabled=${disabled.size} allow=${allow.length}/${restrictable.size}`)
    } catch (e) { warn(`restrict() failed (${sessionId})`, e) }
  }

  function track(agent) { const sid = sessionIdOf(agent); if (!sid) return; live.set(sid, agent); syncSession(sid) }
  function forget(agent) { const sid = sessionIdOf(agent); if (!sid) return; live.delete(sid); installed.delete(sid) }

  ctx.on('agent/created', (p) => { const a = p?.agent ?? p; if (a != null) try { track(a) } catch (e) { warn('tracking a created agent failed', e) } })
  ctx.on('agent/disposed', (p) => { const a = p?.agent ?? p; if (a != null) try { forget(a) } catch (e) { warn('forgetting a disposed agent failed', e) } })

  let resyncTimer
  ctx.effect(() => () => clearTimeout(resyncTimer), 'tool-switch: resync timer')
  ctx.on('tools/change', () => {
    clearTimeout(resyncTimer)
    resyncTimer = setTimeout(() => { for (const sid of [...live.keys()]) try { syncSession(sid) } catch (e) { warn(`resync failed (${sid})`, e) } }, 250)
    resyncTimer.unref?.()
  })
  ctx.effect(() => () => {
    for (const [, rec] of installed) try { rec.dispose() } catch {}
    installed.clear(); live.clear()
  }, 'tool-switch: restrictions')
  try { for (const agent of ctx.agents?.list?.() ?? []) track(agent) } catch (e) { warn('enumerating live agents failed', e) }

  function descriptionOf(name, fallback) {
    const firstLine = String(typeof fallback === 'string' ? fallback : '').split(/\r?\n/, 1)[0]?.trim() ?? ''
    return firstLine.length > 160 ? `${firstLine.slice(0, 157)}…` : firstLine
  }
  function buildState(sessionId) {
    const agent = live.get(sessionId)
    const view = agent ? viewOf(agent) : undefined
    const descriptions = new Map()
    let globalNames = []
    try {
      const defs = ctx.tools.definitions()
      if (Array.isArray(defs)) {
        globalNames = defs.map((d) => d?.name).filter((n) => typeof n === 'string')
        for (const d of defs) if (typeof d?.name === 'string') descriptions.set(d.name, d.description ?? '')
      }
    } catch (e) { warn('reading the tool catalog failed', e) }
    const knownNames = view?.knownNames instanceof Set ? [...view.knownNames] : globalNames
    const restrictable = view?.restrictableNames instanceof Set ? view.restrictableNames : new Set(globalNames)
    const disabled = store.disabled(sessionId)
    const groups = new Map()
    let enabledCount = 0, fixedCount = 0
    for (const name of [...knownNames].sort()) {
      const isRestrictable = restrictable.has(name)
      const enabled = !isRestrictable || !disabled.has(name)
      if (enabled) enabledCount++
      if (!isRestrictable) fixedCount++
      const g = groupOf(name)
      let bucket = groups.get(g.id)
      if (!bucket) { bucket = { id: g.id, label: g.label, order: g.order, tools: [] }; groups.set(g.id, bucket) }
      bucket.tools.push({ name, label: g.tool, description: descriptionOf(name, descriptions.get(name)), enabled, locked: !isRestrictable })
    }
    const ordered = [...groups.values()].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label))
    for (const g of ordered) g.tools.sort((a, b) => a.label.localeCompare(b.label))
    const missing = [...disabled].filter((n) => !knownNames.includes(n))
    return { ok: true, session: sessionId, live: !!agent, mode: disabled.size === 0 ? 'all' : 'custom',
      disabled: [...disabled].sort(), missing,
      counts: { total: knownNames.length, enabled: enabledCount, disabled: knownNames.length - enabledCount, fixed: fixedCount },
      groups: ordered, updatedAt: new Date().toISOString() }
  }

  function resolveTargets(sessionId, spec) {
    const state = buildState(sessionId)
    const tools = []
    for (const g of state.groups) for (const t of g.tools) tools.push({ name: t.name, group: g.id, label: g.label, locked: t.locked })
    return resolveTargetsFromTools(tools, spec)
  }
  function applySelection(sessionId, disabled) {
    const next = new Set()
    for (const n of disabled) if (n !== SWITCH_TOOL_NAME) next.add(n)
    store.set(sessionId, next)
    syncSession(sessionId)
    return buildState(sessionId)
  }
  function summaryText(sessionId) {
    const state = buildState(sessionId)
    const lines = []
    for (const g of state.groups) {
      const closeable = g.tools.filter((t) => !t.locked)
      const off = closeable.filter((t) => !t.enabled).length
      lines.push(` ${closeable.length > 0 && off === closeable.length ? '✕' : '·'} ${g.label} ${g.tools.length - off}/${g.tools.length}`)
    }
    return [`工具：${state.counts.enabled}/${state.counts.total} 可用${state.mode === 'custom' ? '（有工具被关）' : ''}`,
      ...lines, '用法：/tools off <分组|工具|前缀> ｜ /tools on <…> ｜ /tools all on ｜ /tools all off'].join('\n')
  }
  function agentOf(exec) {
    if (exec?.agent != null) return exec.agent
    try { return ctx.agents.currentInitiator?.() } catch { return undefined }
  }
  function runAction(sessionId, action, target) {
    const verb = String(action ?? '').trim().toLowerCase()
    if (verb === '' || verb === 'list') return { ok: true, state: buildState(sessionId), text: summaryText(sessionId) }
    const disabled = store.disabled(sessionId)
    if (verb === 'reset') { const state = applySelection(sessionId, []); return { ok: true, state, text: `已恢复全部启用（${state.counts.total}/${state.counts.total}）` } }
    if (verb !== 'off' && verb !== 'on') return { ok: false, text: `不认识的动作「${action}」（用 list/off/on/reset）` }
    const specs = String(target ?? '').trim().split(/[\s,]+/).filter(Boolean)
    if (specs.length === 0) return { ok: false, text: `要 ${verb} 什么？例如 /tools ${verb} rea` }
    const applied = []
    for (const spec of specs) {
      const r = resolveTargets(sessionId, spec)
      if (r.error) return { ok: false, text: r.error }
      for (const n of r.names) { if (verb === 'off') disabled.add(n); else disabled.delete(n) }
      applied.push(`${r.label}（${r.names.length}）`)
    }
    const state = applySelection(sessionId, disabled)
    return { ok: true, state, text: `${verb === 'off' ? '已关闭' : '已启用'}：${applied.join('、')} → 现在 ${state.counts.enabled}/${state.counts.total} 可用（下一条消息生效）` }
  }

  // HTTP 路由
  function send(res, status, payload) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    res.end(`${JSON.stringify(payload)}\n`)
  }
  async function readBody(req) {
    const chunks = []; let size = 0
    for await (const chunk of req) { size += chunk.length; if (size > MAX_BODY_BYTES) throw new Error('请求体过大'); chunks.push(chunk) }
    const text = Buffer.concat(chunks).toString('utf8').trim()
    if (!text) return {}
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object') throw new Error('请求体必须是 JSON 对象')
    return parsed
  }
  const handler = async (req, res) => {
    try {
      const url = new URL(req.url ?? ROUTE, 'http://localhost')
      if (req.method === 'GET' || req.method === 'HEAD') {
        const sid = url.searchParams.get('session') ?? ''
        if (!sid) return send(res, 400, { ok: false, error: 'missing ?session=' })
        return send(res, 200, buildState(sid))
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'GET, HEAD, POST', 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        return res.end(`${JSON.stringify({ ok: false, error: `method not allowed: ${req.method}` })}\n`)
      }
      const body = await readBody(req)
      const sid = typeof body.session === 'string' ? body.session : ''
      if (!sid) return send(res, 400, { ok: false, error: 'missing session' })
      if (!Array.isArray(body.disabled)) return send(res, 400, { ok: false, error: 'missing disabled[]' })
      return send(res, 200, applySelection(sid, body.disabled))
    } catch (e) { try { send(res, 500, { ok: false, error: String(e?.message ?? e) }) } catch {} }
  }
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({ kind: 'exact', path: ROUTE, handler }), 'tool-switch: state route')
    try { log(`route ready ${ROUTE} on ${webCtx.webServer.getOrigin?.() ?? 'webServer'}`) } catch {}
  })

  // /tools 斜杠命令
  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.effect(() => commandCtx.commands.register({
      name: 'tools',
      description: '查看或开关本会话里模型可用的工具',
      input: { hint: '[off|on] <分组|工具名|前缀> | all on|all off | reset' },
      handler: ({ agent, rawInput }) => {
        const sid = sessionIdOf(agent)
        if (!sid) return { kind: 'error', text: '拿不到会话 id' }
        const input = String(rawInput ?? '').trim()
        const allFirst = /^(all|全部)\s+(on|off|启用|关闭)$/i.exec(input)
        const [word, ...rest] = input.split(/\s+/)
        const r = allFirst
          ? runAction(sid, allFirst[2].toLowerCase().replace('启用', 'on').replace('关闭', 'off'), 'all')
          : runAction(sid, word ?? 'list', rest.join(' '))
        return { kind: r.ok ? 'success' : 'error', text: r.text }
      },
    }), 'tool-switch: /tools command')
  })

  // tool_switch 工具（永远不可被关）
  try {
    ctx.effect(() => ctx.tools.register({
      name: SWITCH_TOOL_NAME,
      description: '查看或开关当前会话里模型可用的工具。用户说「把 XX 类工具关掉/打开」时用它；关掉的工具会从工具清单里消失，下一条消息生效。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'off', 'on', 'reset'], description: 'list 只看；off 关闭；on 启用；reset 全部启用' },
          target: { type: 'string', description: '分组名（如 rea、终端与执行、mcp:rea）、精确工具名、前缀（mcp__rea__）或 all；list/reset 可省略' },
        },
        required: ['action'], additionalProperties: false,
      },
      output: {
        schema: { type: 'object', properties: {
          ok: { type: 'boolean' }, action: { type: 'string' }, enabled: { type: 'number' }, total: { type: 'number' }, message: { type: 'string' },
        }, required: ['ok', 'message'], additionalProperties: false },
        render: (_a, v) => [{ type: 'text', text: String(v?.message ?? '') }],
      },
      execute: async (args, exec) => {
        const sid = sessionIdOf(agentOf(exec) ?? {})
        if (!sid) return { ok: false, action: String(args?.action ?? ''), message: '拿不到当前会话，无法改工具开关' }
        const r = runAction(sid, args?.action, args?.target)
        return { ok: r.ok, action: String(args?.action ?? ''), enabled: r.state?.counts?.enabled ?? 0, total: r.state?.counts?.total ?? 0, message: r.text }
      },
    }), 'tool-switch: tool_switch tool')
  } catch (e) { warn('registering tool_switch failed', e) }

  log('ready')
}
export default { name, inject, apply }
