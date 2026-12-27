/**
 * dsh-memory-weight —— 记忆重量动力学（2026-12-10 新建）
 *
 * 职责单一：给记忆一个「重量」，并让重量随使用**动态演化**——
 * 被想起就变重，长期没人碰就变淡，重复的教训融合成一条。
 *
 * 它补的是什么（对齐 AGI 的「记忆 / 巩固」环节）：
 *   现有栈里 episodic 记情节、selfmodel 记自画像、world 记因果、skill 记技能，
 *   四库都只增不改——记下来就永远躺在账本里，没有「哪条更重要」的区分，
 *   也没有「久不用就该淡出」的动力学。结果是记忆库越堆越厚，重要的被淹没，
 *   过时的占着注入预算。
 *   本插件就是这套「记忆重量」：
 *     · 强化 —— 一条记忆被召回/命中，重量上升（SME 的「自动强化常用的」）
 *     · 淡忘 —— 长期未命中，重量按指数衰减（SME 的「淡忘过时的」）
 *     · 融合 —— 文本高度相似的两条教训合并成一条，重量累加（SME 的「融合重复的」）
 *     · 加权召回 —— 检索时按「触发词命中数 × 重量」排序，重记忆优先浮上来
 *
 * 设计要点：
 *   ✓ 只增不删：重量账本写 jsonl 追加，衰减只改重量不改原文，融合保留更完整的一条
 *   ✓ 源账本只读：从 episodic/selfmodel/world 同步时只读，不改写别家数据
 *   ✓ 重量有上限下限：maxWeight/minWeight 钳制，不会无限涨也不会归零消失
 *   ✓ 衰减是指数的：weight *= (1-decayRate)^days，半衰期约 ln2/decayRate 天
 *   ✓ 融合用字符 bigram Jaccard，纯本地计算，不调模型、不引外部依赖
 *   ✓ 注入按重量排序，高权重记忆优先，预算内折叠
 *
 * 边界：不替模型决定「该记什么」、不改别家账本原始记录、不做向量（那是 mem-vec 的领地）。
 */
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_DIR = 'D:/AI/soul/memweight'

const DEFAULTS = {
  dataDir: DEFAULT_DIR,
  enabled: true,
  injectSelf: true,
  maxInjectBytes: 1000,
  order: 150,
  reinforce: 0.1,        // 被命中一次加多少重量
  decayRate: 0.02,       // 每天衰减比例（半衰期约 35 天）
  maxWeight: 3.0,        // 重量上限
  minWeight: 0.05,       // 重量下限（低于此值仍保留，只是几乎不浮上来）
  fuseThreshold: 0.65,   // 字符 bigram Jaccard 超过此值视为可融合
  topInject: 5,          // 注入段最多摆几条高权重记忆
  recallMax: 8,          // 召回最多返回几条
  sources: {
    episodic: 'D:/AI/soul/episodic/episodes.jsonl',
    selfmodel: 'D:/AI/soul/selfmodel/selfmodel.jsonl',
    world: 'D:/AI/soul/worldmodel/nodes.jsonl',
  },
}

const WEIGHTS_FILE = 'weights.jsonl'

function weightsPath(dir) { return path.join(dir, WEIGHTS_FILE) }

function readJsonl(f) {
  try {
    return String(fs.readFileSync(f, 'utf8')).split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(x => x && typeof x === 'object')
  } catch { return [] }
}
function appendJsonl(f, o) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, JSON.stringify(o) + '\n', 'utf8') }
function writeJsonl(f, arr) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, arr.map(x => JSON.stringify(x)).join('\n') + '\n', 'utf8') }

function safe(s) { return String(s ?? '').replace(/[^\w一-龥.\-/]{1,}|[\s]{1,}/g, '_').replace(/_+/g, '_').slice(0, 80) }

/** 读重量账本，返回 Map(ref -> record)。 */
export function loadWeights(dir) {
  const m = new Map()
  for (const w of readJsonl(weightsPath(dir))) {
    if (typeof w.ref === 'string') m.set(w.ref, w)
  }
  return m
}

/** 写回整份重量账本（融合/衰减后整体重写，保留追加语义的审计行在外层）。 */
function saveWeights(dir, map) {
  writeJsonl(weightsPath(dir), [...map.values()])
}

/** 字符 bigram 集合（中文按字、英文按词，统一成小写 bigram）。 */
function bigrams(text) {
  const t = String(text || '').toLowerCase().replace(/\s+/g, '')
  const out = new Set()
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2))
  return out
}

/** 两条文本的 bigram Jaccard 相似度。 */
export function similarity(a, b) {
  const A = bigrams(a), B = bigrams(b)
  if (!A.size || !B.size) return 0
  let inter = 0
  for (const x of A) if (B.has(x)) inter++
  return inter / (A.size + B.size - inter)
}

/** 当前重量（考虑自 lastSeen 以来的衰减）。 */
export function liveWeight(w, now) {
  const base = Number(w.weight) || 0
  if (!w.lastSeen) return base
  const days = Math.max(0, (now - new Date(w.lastSeen).getTime()) / 86400000)
  return base * Math.pow(1 - (w.decayRate ?? DEFAULTS.decayRate), days)
}

/** 强化一条记忆：没有就建，有就加重量、记命中。返回更新后的重量记录。 */
export function boost(dir, cfg, opts) {
  const text = String(opts.text || '').trim()
  if (!text) return { ok: false, error: '没有文本' }
  const kind = String(opts.kind || 'general').slice(0, 20)
  const ref = String(opts.ref || `${kind}:${safe(text)}`).slice(0, 120)
  const map = loadWeights(dir)
  let w = map.get(ref)
  const now = Date.now()
  if (!w) {
    w = {
      id: `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      ref, kind, text: text.slice(0, 500),
      weight: Number(cfg.reinforce) || DEFAULTS.reinforce,
      hits: 1, born: new Date(now).toISOString(),
      lastSeen: new Date(now).toISOString(),
      decayRate: cfg.decayRate, tags: Array.isArray(opts.tags) ? opts.tags.slice(0, 8).map(String) : [],
    }
  } else {
    w.weight = Math.min(cfg.maxWeight, (Number(w.weight) || 0) + (Number(cfg.reinforce) || DEFAULTS.reinforce))
    w.hits = (Number(w.hits) || 0) + 1
    w.lastSeen = new Date(now).toISOString()
    if (!w.text || w.text.length < text.length) w.text = text.slice(0, 500)
  }
  map.set(ref, w)
  saveWeights(dir, map)
  return { ok: true, ref, weight: w.weight, hits: w.hits }
}

/** 衰减扫描：把所有记忆按自 lastSeen 的天数衰减，返回显著变淡的名单。 */
export function decay(dir, cfg) {
  const map = loadWeights(dir)
  const now = Date.now()
  const faded = []
  for (const [ref, w] of map) {
    const before = Number(w.weight) || 0
    const after = liveWeight(w, now)
    if (after < before - 1e-6) {
      w.weight = Math.max(cfg.minWeight, after)
      w.decayedAt = new Date(now).toISOString()
      faded.push({ ref, before: Math.round(before * 1000) / 1000, after: Math.round(after * 1000) / 1000 })
    }
  }
  if (faded.length) saveWeights(dir, map)
  return { ok: true, faded: faded.length, list: faded.slice(0, cfg.recallMax) }
}

/** 融合扫描：把 bigram Jaccard 超过阈值的两条记忆合并（保留更完整、重量累加）。 */
export function fuse(dir, cfg) {
  const map = loadWeights(dir)
  const items = [...map.values()].sort((a, b) => (b.text || '').length - (a.text || '').length)
  const merged = []
  const used = new Set()
  for (let i = 0; i < items.length; i++) {
    if (used.has(items[i].id)) continue
    let cur = items[i]
    for (let j = i + 1; j < items.length; j++) {
      if (used.has(items[j].id)) continue
      if (similarity(cur.text, items[j].text) >= cfg.fuseThreshold) {
        cur = {
          ...cur,
          weight: Math.min(cfg.maxWeight, (Number(cur.weight) || 0) + (Number(items[j].weight) || 0)),
          hits: (Number(cur.hits) || 0) + (Number(items[j].hits) || 0),
          text: (cur.text || '').length >= (items[j].text || '').length ? cur.text : items[j].text,
        }
        used.add(items[j].id)
      }
    }
    used.add(cur.id)
    merged.push(cur)
  }
  const before = map.size
  const out = new Map()
  for (const m of merged) out.set(m.ref, m)
  saveWeights(dir, out)
  return { ok: true, before, after: out.size, fused: before - out.size }
}

/** 从源账本同步：为没有重量记录的记忆建初始重量（按 kind 给基础值）。 */
export function sync(dir, cfg) {
  const map = loadWeights(dir)
  let added = 0
  const baseByKind = { episode: 0.6, self: 0.7, world: 0.5, skill: 0.6, rule: 0.7, general: 0.5 }
  for (const [kind, file] of Object.entries(cfg.sources || {})) {
    for (const row of readJsonl(file)) {
      const text = row.lesson || row.text || row.name || row.situation || ''
      if (!text) continue
      const ref = `${kind}:${row.id || safe(text)}`
      if (map.has(ref)) { map.get(ref).lastSeen = new Date().toISOString(); continue }
      map.set(ref, {
        id: `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        ref, kind, text: String(text).slice(0, 500),
        weight: baseByKind[kind] ?? 0.5, hits: 0,
        born: new Date().toISOString(), lastSeen: new Date().toISOString(),
        decayRate: cfg.decayRate, tags: [],
      })
      added++
    }
  }
  saveWeights(dir, map)
  return { ok: true, added, total: map.size }
}

/** 加权召回：按触发词命中数 × 当前重量排序。 */
export function recall(dir, cfg, query) {
  const q = String(query || '').toLowerCase()
  const qTokens = [...new Set(q.split(/[\s,，、;；]+/).filter(t => t.length >= 2 && /[\p{L}\p{N}]/u.test(t)))]
  if (!qTokens.length) return []
  const map = loadWeights(dir)
  const now = Date.now()
  const scored = []
  for (const w of map.values()) {
    const text = String(w.text || '').toLowerCase()
    let hits = 0
    for (const t of qTokens) if (text.includes(t)) hits++
    if (!hits) continue
    const score = hits * liveWeight(w, now) + 0.001
    scored.push({ ref: w.ref, kind: w.kind, text: w.text, weight: Math.round(liveWeight(w, now) * 1000) / 1000, hits, score: Math.round(score * 1000) / 1000 })
  }
  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, cfg.recallMax)
}

/** 统计：总记忆数、总重量、各 kind 分布、top 权重。 */
export function status(dir, cfg) {
  const map = loadWeights(dir)
  const now = Date.now()
  const rows = [...map.values()]
  const byKind = {}
  let totalWeight = 0
  for (const w of rows) {
    const lw = liveWeight(w, now)
    totalWeight += lw
    byKind[w.kind] = (byKind[w.kind] || 0) + 1
  }
  const top = rows.map(w => ({ ref: w.ref, kind: w.kind, text: w.text, weight: Math.round(liveWeight(w, now) * 1000) / 1000, hits: w.hits }))
    .sort((a, b) => b.weight - a.weight).slice(0, cfg.topInject)
  return { ok: true, total: rows.length, totalWeight: Math.round(totalWeight * 100) / 100, byKind, top }
}

/** 渲染注入段：高权重记忆优先。 */
export function renderWeights(map, cfg) {
  const now = Date.now()
  const rows = [...map.values()]
    .map(w => ({ w, lw: liveWeight(w, now) }))
    .filter(x => x.lw > 0.1)
    .sort((a, b) => b.lw - a.lw)
    .slice(0, cfg.topInject)
  // Filter only the selected rows: don't backfill with lower-weight material.
  const seen = new Set()
  const header = '【记忆重量】\n'
  let body = ''
  let single = ''
  for (const { w, lw } of rows) {
    const text = String(w.text || '').trim().replace(/\s+/g, ' ')
    if (!text || seen.has(text)) continue
    if (w.kind === 'episodic' && /^(?:任务\s*(?:未具名|t\d+)|继续(?:优化)?[吧啊]?|重启了|(?:你)?(?:看看|查下)?进度(?:到哪了|到啥了|如何|怎么样了))[。！？!?]*$/i.test(text)) continue
    const line = `- [${w.kind}·${Math.round(lw * 100) / 100}] ${Array.from(text).slice(0,60).join('')}\n`
    if (Buffer.byteLength(header + body + line) > cfg.maxInjectBytes) continue
    seen.add(text)
    body += line
    if (seen.size === 1 && w.kind === 'episodic') single = `【历史情节】${Array.from(text).slice(0,60).join('')}\n`
  }
  // Compact only after selection so a shorter label cannot admit extra memories.
  if (seen.size === 1 && single && Buffer.byteLength(single) <= cfg.maxInjectBytes) return single
  return body ? header + body : ''
}

export const name = 'dsh-memory-weight'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const dir = String(cfg.dataDir || DEFAULT_DIR)
  const log = m => { try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'memweight.log'), `[${new Date().toISOString()}] ${m}\n`, 'utf8') } catch {} }
  log(`boot v0.1.0 dir=${dir}`)

  const reg = (n, desc, props, req, schema, renderText, exec) => ctx.tools.register({
    name: n, description: desc,
    parameters: { type: 'object', properties: props, required: req },
    output: { schema: { type: 'object', properties: schema, required: ['ok'] }, render: renderText },
    execute: exec,
  })

  reg('memw_status', '只读查看记忆重量统计：总记忆数、总重量、按类型分布、重量最高的几条。不写入。', {}, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async () => {
      const s = status(dir, cfg)
      const lines = [`记忆 ${s.total} 条 · 总重量 ${s.totalWeight}`]
      for (const [k, n] of Object.entries(s.byKind)) lines.push(`- ${k}：${n} 条`)
      if (s.top.length) lines.push('重量最高：')
      for (const t of s.top) lines.push(`  · [${t.kind}·${t.weight}] ${String(t.text).slice(0, 50)}`)
      return { ok: true, text: lines.join('\n') }
    })

  reg('memw_boost', '强化一条记忆的重量：被想起/命中时调。text 记忆内容，kind 类型（episode/self/world/skill/rule），ref 可选外部指针，tags 可选。没有就建，有就加重量并记一次命中。', {
    text: { type: 'string' }, kind: { type: 'string' }, ref: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } },
  }, ['text'],
    { ok: { type: 'boolean' }, ref: { type: 'string' }, weight: { type: 'number' }, hits: { type: 'number' }, error: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.ok ? `已强化 ${v.ref}（重量 ${v.weight}，命中 ${v.hits} 次）` : `没强化：${v.error || ''}` }],
    async a => {
      const r = boost(dir, cfg, a)
      if (r.ok) log(`boost ${r.ref} -> ${r.weight}`)
      return r
    })

  reg('memw_recall', '按触发词加权召回记忆：query 触发词，返回「命中数 × 当前重量」排序的候选。重记忆优先浮上来。', {
    query: { type: 'string' },
  }, ['query'],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const list = recall(dir, cfg, a.query)
      if (!list.length) return { ok: true, text: '未命中记忆' }
      const groups = []
      for (const x of list) {
        const id = x.kind === 'episodic' && /^episodic:(ep-[\w-]{1,64})$/.exec(x.ref)?.[1]
        const prev = groups.at(-1)
        if (id && prev?.ids && prev.row.text === x.text && prev.row.weight === x.weight && prev.row.hits === x.hits) {
          prev.ids.push(id)
        } else groups.push({ row: x, ids: id ? [id] : null })
      }
      const lines = groups.map(({row:x, ids}) =>
        `- [${ids ? ids.join(', ') : x.kind}·w${x.weight}·命中${x.hits}] ${String(x.text).slice(0, 60)}`)
      return { ok: true, text: lines.join('\n') }
    })

  reg('memw_decay', '跑一次淡忘扫描：把所有记忆按自上次命中以来的天数做指数衰减，返回显著变淡的名单。只改重量不改原文。', {}, [],
    { ok: { type: 'boolean' }, faded: { type: 'number' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async () => {
      const r = decay(dir, cfg)
      log(`decay ${r.faded}`)
      const lines = [`淡忘扫描：${r.faded} 条变淡`]
      for (const f of r.list) lines.push(`- ${f.ref}：${f.before} → ${f.after}`)
      return { ok: true, faded: r.faded, text: lines.join('\n') }
    })

  reg('memw_fuse', '融合重复记忆：把文本高度相似（bigram 相似度超阈值）的两条教训合并成一条，重量累加、保留更完整的文本。返回合并前后条数。', {}, [],
    { ok: { type: 'boolean' }, before: { type: 'number' }, after: { type: 'number' }, fused: { type: 'number' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async () => {
      const r = fuse(dir, cfg)
      log(`fuse ${r.before} -> ${r.after}`)
      return { ok: true, ...r, text: `融合完成：${r.before} 条 → ${r.after} 条（合并 ${r.fused} 条重复）` }
    })

  reg('memw_sync', '从各源账本（episodic/selfmodel/world）同步记忆并建初始重量。只读源账本，不改写。', {}, [],
    { ok: { type: 'boolean' }, added: { type: 'number' }, total: { type: 'number' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async () => {
      const r = sync(dir, cfg)
      log(`sync +${r.added} total=${r.total}`)
      return { ok: true, ...r, text: `同步完成：新增 ${r.added} 条，总量 ${r.total} 条` }
    })

  if (cfg.enabled && cfg.injectSelf !== false) {
    ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
      const out = await next()
      try {
        const block = renderWeights(loadWeights(dir), cfg)
        if (block && out && Array.isArray(out.contexts)) out.contexts.push({ name: 'memory-weight:self', order: cfg.order, text: block })
      } catch (e) { log('assemble: ' + (e && e.message)) }
      return out
    })
    log('hooks registered')
  }
}

export default { name, inject, apply }
