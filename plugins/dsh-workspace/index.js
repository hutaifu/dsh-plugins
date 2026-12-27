/**
 * dsh-workspace —— 全局工作台 / 注意力仲裁（2026-12-02 新建）
 *
 * 职责单一：给本轮的众多上下文信号排个主次，并广播一个很短的焦点。
 * 它不删改任何别的插件注入 —— 只增一块，安全优先。
 *
 * 补的是什么（对齐 AGI 缺口「全局工作空间 / 动态注意力」）：
 *   现在有 ~10 个插件各自往 system-prompt/assemble 里塞块，order 固定、预算固定，
 *   没人判断「这一轮到底哪个更重要」。Sophia 的 System 3 / UMM 的中央工作空间
 *   做的就是这个：把各模块信号聚到一个工作台，按当前输入排序后广播。
 *
 * 设计要点：
 *   ✓ 只读各账本最近条目，按「关键词重合 + 新近度 + 来源权重」打分
 *   ✓ 只增不减：不 suppress 任何现有注入块，取不到当前输入时退化为按新近度排
 *   ✓ 结果带来源与指针（账本 + 文本），可追溯，不凭空捏造
 *   ✗ 不写别家账本、不改会话、不注册 llm/stream 钩子、不替模型做决定
 */
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_DIR = 'D:/AI/soul/workspace'

const SOURCES = {
  plan: { file: 'D:/AI/soul/plan/plans.jsonl', weight: 1.0, label: '计划' },
  episodic: { file: 'D:/AI/soul/episodic/episodes.jsonl', weight: 0.9, label: '情节' },
  world: { file: 'D:/AI/soul/worldmodel/nodes.jsonl', weight: 0.7, label: '因果' },
  selfmodel: { file: 'D:/AI/soul/selfmodel/selfmodel.jsonl', weight: 0.8, label: '自画像' },
  skill: { file: 'D:/AI/soul/skill/versions.jsonl', weight: 0.6, label: '技能' },
  people: { file: 'D:/AI/soul/people/events.jsonl', weight: 0.7, label: '人物' },
  stance: { file: 'D:/AI/soul/stance/events.jsonl', weight: 0.8, label: '立场' },
  interest: { file: 'D:/AI/soul/interest/events.jsonl', weight: 0.6, label: '兴趣' },
  curiosity: { file: 'D:/AI/soul/curiosity/gaps.jsonl', weight: 0.9, label: '好奇' },
  predictfb: { file: 'D:/AI/soul/predictfb/predictions.jsonl', weight: 0.9, label: '待核对' },
  vcp: { file: 'D:/AI/soul/02-墨.jsonl', weight: 0.9, label: '账本' },
  life: { file: 'D:/AI/soul/life/events.jsonl', weight: 0.7, label: '节奏' },
  evolve: { file: 'D:/AI/memory/hub/evolve-ledger.jsonl', weight: 0.8, label: '规则' },
  calibration: { file: 'D:/AI/soul/calibration/claims.jsonl', weight: 0.7, label: '校准' },
  deliberation: { file: 'D:/AI/soul/deliberation/cases.jsonl', weight: 0.6, label: '审议' },
}

const DEFAULTS = {
  dataDir: DEFAULT_DIR,
  enabled: true,
  order: 131,
  maxInjectBytes: 800,
  topN: 3,
  // 软裁剪：低相关注入块折叠成一行门牌（保留名字+首句+指针，不删数据）
  trimEnabled: false,        // 默认关：先 dry-run 观察一轮再开
  trimDryRun: true,          // true=只记日志不真裁
  trimMinKeep: 4,            // 至少保留几个块不裁
  trimMinBytes: 200,         // 只裁超过此字节数的块（短块省不了多少，不值得误伤）
  trimScoreThreshold: 0.18,  // 低于此相关度才裁
  trimWhitelist: ['vcp:now', 'workspace:self', 'curiosity:self'], // 永不裁的块
  perSource: 4,
  halfLifeDays: 7,
  sources: SOURCES,
}

function readJsonl(f) {
  try {
    return String(fs.readFileSync(f, 'utf8')).split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(x => x && typeof x === 'object')
  } catch { return [] }
}
function textOf(c) {
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.map(x => (typeof x === 'string' ? x : x && typeof x.text === 'string' ? x.text : '')).join(' ').trim()
  if (c && typeof c === 'object' && typeof c.text === 'string') return c.text
  return ''
}
function isNoise(s) {
  if (/^\s*(?:<system-reminder\b|<goal_round\b|\[DVR image-history|<skill_content\b)/i.test(s)) return true
  return /SCHEDULE REMINDER|runtime context|Time sampled while preparing|^\s*#\s*SELF|\[WATCH|\[TIMER/i.test(String(s || ''))
}
/**
 * 递归挖当前用户消息（照搬 vcp-memory lib/vault.mjs 的 extractQuery 思路，本包不跨目录 import）。
 * assemble 在 llm/stream 之前，最多差一轮；拿不到就返回空串，由 focus 退化为按新近度排。
 */
export function extractQuery(assembly, aCtx) {
  const session = aCtx?.session
  if (session?.snapshotEvents) {
    const events = session.snapshotEvents(Math.max(0, session.seq - 256))
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]
      if (e.type === 'turn/end') break
      if (e.type !== 'user/message' || e.data?.source?.kind !== 'user') continue
      const t = textOf(e.data.content).trim()
      if (/^<goal_round\b/.test(t)) return t.match(/Objective:\s*"([^"\n]+)/)?.[1]?.slice(0,300) || ''
      if (e.surfaceOp === 'append' && t && !isNoise(t)) return t.slice(0,300)
    }
    return ''
  }
  const seen = new Set()
  let best = ''
  const KEYS = ['messages', 'message', 'input', 'latest', 'last', 'turns', 'history',
    'session', 'agent', 'context', 'state', 'conversation', 'thread', 'transcript']
  const visit = (node, depth) => {
    if (!node || depth > 5 || typeof node !== 'object' || seen.has(node)) return
    seen.add(node)
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) visit(node[i], depth + 1)
      return
    }
    const role = node.role || node.kind || node.author
    const content = node.content !== undefined ? node.content : (node.parts !== undefined ? node.parts : undefined)
    if ((role === 'user' || role === 'human') && content !== undefined) {
      const s = textOf(content)
      if (s && !isNoise(s) && !best) best = s
      return
    }
    for (const k of KEYS) if (k in node) visit(node[k], depth + 1)
  }
  try { visit(assembly, 0); visit(aCtx, 0) } catch {}
  return best.slice(0, 300)
}

/** llm/stream 之后才拿得到用户消息：存进自己的状态文件，供下一轮 assemble 兜底（与 vcp 同策略）。 */
export function writeCachedQuery(dir, text, sessionId) {
  if (!sessionId || isNoise(text)) return
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'last-input.json'), JSON.stringify({ text: String(text || '').slice(0, 300), sessionId: String(sessionId || ''), at: new Date().toISOString() }) + '\n', 'utf8')
  } catch {}
}
/** 把焦点写进自己的状态文件：status 工具读磁盘，不受闭包实例/时序影响。 */
export function writeFocusState(dir, items, query, source) {
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'last-focus.json'), JSON.stringify({
      items: (items || []).map(c => ({ source: c.source, label: c.label, text: c.text, score: c.score })),
      query: String(query || '').slice(0, 120), source: String(source || ''), at: new Date().toISOString(),
    }) + '\n', 'utf8')
  } catch {}
}
export function readFocusState(dir) {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(dir, 'last-focus.json'), 'utf8'))
    return { items: Array.isArray(s.items) ? s.items : [], query: String(s.query || ''), source: String(s.source || '') }
  } catch { return { items: [], query: '', source: '' } }
}

export function readCachedQuery(dir, now = Date.now(), session) {
  if (!session?.id || session.snapshotEvents) return ''
  try {
    const c = JSON.parse(fs.readFileSync(path.join(dir, 'last-input.json'), 'utf8'))
    if (c.sessionId !== String(session.id) || isNoise(c.text) || Date.parse(c.at) > now) return ''
    if (c && typeof c.text === 'string' && c.text && now - Date.parse(c.at || 0) < 30 * 60 * 1000) return c.text
  } catch {}
  return ''
}

function termsOf(q) {
  return String(q || '').match(/[\u4e00-\u9fa5]{2,}|[a-zA-Z0-9_]{2,}/g) || []
}

/** 把一条账本记录压成工作台候选（文本 + 来源 + 时间）。 */
function toCandidate(src, e) {
  let text = ''
  if (src === 'plan' && e.status === 'active') text = `计划：${e.goal || ''}`
  else if (src === 'episodic') text = `${e.outcome === 'failure' ? '失败' : e.outcome === 'success' ? '成功' : '混合'}：${e.situation || ''}${e.lesson ? ' → ' + e.lesson : ''}`
  else if (src === 'world') text = `因果节点：${e.name || ''}`
  else if (src === 'selfmodel') text = `自画像：${e.text || ''}`
  else if (src === 'skill') text = `技能：${e.key || ''}`
  else if (src === 'people') text = `人物：${e.text || e.name || ''}`
  else if (src === 'stance') text = `立场：${e.text || ''}`
  else if (src === 'interest') text = `兴趣：${e.topic || e.name || e.text || ''}`
  else if (src === 'curiosity' && e.status === 'open') text = `好奇：${e.question || ''}`
  else if (src === 'predictfb' && e.resolved === false) text = `待核对预测：${e.query || ''}`
  else if (src === 'vcp') text = `账本：${e.概要 || e.text || ''}`
  else if (src === 'life') text = `节奏：${e.text || ''}`
  else if (src === 'evolve') text = `规则：${e.text || ''}`
  else if (src === 'calibration') text = `判断：${e.text || ''}`
  else if (src === 'deliberation' && e.status === 'open') text = `审议：${e.question || ''}`
  text = String(text || '').trim().slice(0, 120)
  if (!text) return null
  return { source: src, text, at: e.at || '', pointer: `${src}:${e.id || ''}` }
}

export function collect(cfg, now = Date.now()) {
  const out = []
  for (const [name, def] of Object.entries(cfg.sources || SOURCES)) {
    const rows = readJsonl(def.file).slice(-(cfg.perSource || 4))
    for (const e of rows) {
      const c = toCandidate(name, e)
      if (c) out.push({ ...c, weight: def.weight || 0.5, label: def.label || name })
    }
  }
  return out
}

/** 打分：关键词重合 0.6 + 新近度 0.3 + 来源权重 0.1。query 为空时重合项记 0.5。 */
export function score(c, query, cfg, now = Date.now()) {
  const ts = termsOf(query)
  const text = c.text.toLowerCase()
  const overlap = ts.length ? ts.filter(t => text.includes(t.toLowerCase())).length / ts.length : 0.5
  const age = c.at ? Math.max(0, (now - Date.parse(c.at)) / 86400000) : 30
  const half = cfg.halfLifeDays || 7
  const recency = Math.pow(0.5, age / half)
  return 0.6 * overlap + 0.3 * recency + 0.1 * (c.weight || 0.5)
}

export function focus(cfg, query, now = Date.now()) {
  const list = collect(cfg, now).map(c => ({ ...c, score: score(c, query, cfg, now) }))
  const seen = new Set()
  const terms = termsOf(query).map(t => t.toLowerCase())
  return list.sort((a, b) => b.score - a.score).filter(c => {
    const key = c.text.replace(/\s+/g, ' ').toLowerCase()
    if (seen.has(key) || /调用\s*\d+\s*次工具|：任务 t\d+$/.test(key)) return false
    if (query && !terms.some(t => key.includes(t))) return false
    seen.add(key)
    return true
  }).slice(0, cfg.topN || 3)
}

/** 给一个注入块打分：关键词重合 + 来源白名单加成。query 空时不裁（返回 1）。 */
export function scoreContext(ctx, query, cfg) {
  if (!ctx || typeof ctx.text !== 'string') return 1
  const name = String(ctx.name || '')
  if ((cfg.trimWhitelist || []).some(x => name.includes(x))) return 1
  const ts = termsOf(query)
  if (!ts.length) return 1
  const text = ctx.text.toLowerCase()
  return ts.filter(t => text.includes(t.toLowerCase())).length / ts.length
}

/** 把低相关块折叠成一行门牌：不删数据，只留名字+首句+指针，可追溯。 */
export function renderGate(ctx) {
  const name = String(ctx.name || '未命名')
  const text = String(ctx.text || '').replace(/\s+/g, ' ').trim()
  const head = text.split(/(?<=[。！？；.!?;])/)[0] || text
  if (/^(frontier|consolidate|memory-weight|episodic|calibration|world-model|life|creation|stance):self$/.test(name)) return '' // folded[] retains source and score; omit empty labels from the prompt
  return `【${name}】${head.slice(0, 60)}${head.length < text.length ? '…' : ''}`
}

export function compactHints(list) {
  return list.flatMap(c => {
    if (/^【(?:能力自画像】还没有记录|审议】当前没有进行中的审议|她认识的人】0 人\s*还没有认识的人)/.test(c.text)) return []
    if (c.name !== 'vcp:recall' || typeof c.text !== 'string') return [c]
    const seen = new Set()
    const lines = c.text.split('\n').filter(line => {
      if (/^\s*↳ .*└ log:session-/.test(line)) return false
      const key = line.match(/└ ((?:log:session-|ledger:)\S+)\s*$/)?.[1]
      if (!key) return true
      if (seen.has(key)) return false
      seen.add(key); return true
    })
    return [{...c, text: lines.join('\n')}]
  })
}

/** 软裁剪：返回 { kept, folded }。不改原数组，返回新数组。 */
export function trimContexts(contexts, query, cfg, log) {
  const list = Array.isArray(contexts) ? contexts : []
  if ((!query && !cfg.foldIdle) || list.length <= (cfg.trimMinKeep || 5)) return { kept: list.slice(), folded: [] }
  const scored = list.map((c, i) => {
    const protectedBlock = c.required || (cfg.trimWhitelist || []).some(x => String(c.name || '').includes(x))
    return { c, i, s: protectedBlock ? 1 : query ? scoreContext(c, query, cfg) : 0 }
  })
  const foldable = scored.filter(x => /^(frontier|consolidate|memory-weight|episodic|calibration|world-model|life|creation|stance|skill):self$/.test(x.c.name || '') && x.s < (cfg.trimScoreThreshold || 0.18)
    && x.i >= (cfg.trimMinKeep || 4)
    && Buffer.byteLength(String(x.c.text || ''), 'utf8') >= (cfg.trimMinBytes || 200))
  if (!foldable.length) return { kept: list.slice(), folded: [] }
  const foldSet = new Set(foldable.map(x => x.i))
  const kept = []
  const folded = []
  for (let i = 0; i < list.length; i++) {
    if (foldSet.has(i)) folded.push({ name: String(list[i].name || ''), chars: String(list[i].text || '').length, score: scored[i].s })
    else kept.push(list[i])
  }
  let saved = 0
  for (const f of foldable) saved += Buffer.byteLength(String(f.c.text || ''), 'utf8') - Buffer.byteLength(renderGate(f.c), 'utf8')
  if (log) log(`trim ${cfg.trimDryRun ? 'DRY' : 'ON'} query="${String(query).slice(0, 30)}" folded=${folded.length} saved≈${Math.max(0, saved)}B names=${folded.map(f => f.name).join('|')}`)
  if (!cfg.trimDryRun && !cfg.trimEnabled) return { kept: list.slice(), folded: [] }
  const out = []
  for (let i = 0; i < list.length; i++) {
    if (!foldSet.has(i)) { out.push(list[i]); continue }
    const text = renderGate(list[i])
    if (text) out.push({ name: `gate:${String(list[i].name || 'block')}`, order: list[i].order, text })
  }
  return { kept: out, folded }
}

export function renderFocus(items, cfg, source) {
  if (!items.length) return '【全局工作台】各账本还没有信号 —— 等计划、情节、好奇等长出内容后再看。\n'
  const tag = source === 'assembly' ? '（本轮输入）'
    : source === 'cache' ? '（检索源：上一轮你说的话，差一轮）'
    : '（没读到输入，按新近度排）'
  const lines = [`【全局工作台·焦点】本轮最值得看的 ${items.length} 项${tag}`]
  for (const c of items) lines.push(`- [${c.label}] ${c.text}`)
  lines.push('（只提示主次，不删任何现有注入）')
  const text = lines.join('\n') + '\n'
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > cfg.maxInjectBytes) return text.slice(0, cfg.maxInjectBytes) + '\n…（工作台按预算折叠）\n'
  return text
}

export const name = 'dsh-workspace'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const dir = String(cfg.dataDir || DEFAULT_DIR)
  const log = m => { try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'workspace.log'), '[' + new Date().toISOString() + '] ' + m + '\n', 'utf8') } catch {} }
  let lastFocus = []
  let lastQuery = ''
  log(`boot v0.1.0 dir=${dir} enabled=${cfg.enabled}`)

  const reg = (n, desc, props, req, schema, renderText, exec) => ctx.tools.register({
    name: n, description: desc,
    parameters: { type: 'object', properties: props, required: req },
    output: { schema: { type: 'object', properties: schema, required: ['ok'] }, render: renderText },
    execute: exec,
  })

  reg('workspace_focus', '只看这一轮：给各账本信号按「与本轮输入的相关度 + 新近度 + 来源权重」排序，返回最值得注意的几项及来源。query 可不填（退化为按新近度）。只排序不删改任何注入。', { query: { type: 'string' } }, [],
    { ok: { type: 'boolean' }, text: { type: 'string' }, count: { type: 'number' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const items = focus(cfg, String(a.query || ''))
      lastFocus = items
      return { ok: true, count: items.length, text: items.length ? items.map(c => `- [${c.label}] ${c.text}（${(c.score * 100).toFixed(0)}分）`).join('\n') : '各账本还没有信号' }
    })

  reg('workspace_status', '只读查看全局工作台：注册的各信号来源、每源最近条数、上次焦点。不写入、不排序、不改上下文。', {}, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async () => {
      const st = readFocusState(dir)
      const srcTxt = st.query ? `${st.source || '?'}:${st.query.slice(0, 50)}` : '（没读到）'
      const lines = [`工作台来源 ${Object.keys(cfg.sources || SOURCES).length} 个 · 上次焦点 ${st.items.length} 项 · 上次输入：${srcTxt}`]
      for (const [name, def] of Object.entries(cfg.sources || SOURCES)) {
        const n = readJsonl(def.file).slice(-(cfg.perSource || 4)).length
        lines.push(`- ${def.label || name}：${n} 条 · 权重 ${def.weight || 0.5}`)
      }
      return { ok: true, text: lines.join('\n') }
    })

  ctx.on('llm/stream', (options, next) => {
    try {
      const msgs = options && (options.messages || (options.input && options.input.messages))
      if (Array.isArray(msgs)) {
        for (let i = msgs.length - 1; i >= 0; i--) {
          const m = msgs[i]
          const role = m && (m.role || m.kind)
          if (role !== 'user' && role !== 'human') continue
          const t = textOf(m && m.content)
          if (t && !isNoise(t)) { writeCachedQuery(dir, t, options && options.sessionId); break }
        }
      }
    } catch (e) { log('llm/stream failed: ' + (e && e.message)) }
    return next()
  })

  if (cfg.enabled) {
    // ★ 外层 hook：先注册，await next() 后能看到所有其他插件加的块，才做裁剪。
    //   之前裁剪和注入放在同一个 hook 里，而 workspace 在 bundles 末尾=最内层，
    //   那时 out.contexts 里只有自己的块，所以 dry-run 从不触发 —— 实测发现的坑。
    ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
      const out = await next()
      try {
        let query = extractQuery(assembly, aCtx) || readCachedQuery(dir, Date.now(), aCtx?.session)
        if ((cfg.trimEnabled || cfg.trimDryRun) && out && Array.isArray(out.contexts)) {
          log(`trim outer: contexts=${out.contexts.length} query=${query ? 'yes' : 'no'}`)
          // No valid input: fold only the existing optional ledger categories, never borrow another session's query.
          const r = trimContexts(compactHints(out.contexts), query, { ...cfg, foldIdle: true }, log)
          if (cfg.trimEnabled && !cfg.trimDryRun) out.contexts = r.kept
        }
      } catch (e) { log('trim hook failed: ' + (e && e.message)) }
      return out
    }, { prepend: true })
    // 内层 hook：注入焦点块（后注册，先执行）。
    ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
      const out = await next()
      try {
        let query = extractQuery(assembly, aCtx)
        let source = query ? 'assembly' : ''
        if (!query) {
          const cached = readCachedQuery(dir, Date.now(), aCtx?.session)
          if (cached) { query = cached; source = 'cache' }
        }
        lastQuery = query ? `${source}:${String(query).slice(0, 50)}` : ''
        // 续办语只表示继续当前任务，不能单独作为历史情节的检索词。
        const topic = termsOf(query).filter(t => !/^(?:请)?(?:继续|接着|接着做|往下做)(?:吧|啊|呀)?$/.test(t)).join(' ')
        const items = source === 'assembly' && topic ? focus(cfg, topic) : []
        lastFocus = items
        writeFocusState(dir, items, query, source)
        const block = items.length ? renderFocus(items, cfg, source) : ''
        if (block && out && Array.isArray(out.contexts)) {
          out.contexts.push({ name: 'workspace:self', order: cfg.order, text: block })
        }
      } catch (e) { log('assemble failed: ' + (e && e.message)) }
      return out
    })
    log('hooks registered (trim outer + focus inner)')
  }
}
export default { name, inject, apply }
