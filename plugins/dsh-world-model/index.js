/**
 * dsh-world-model —— 因果世界模型（2026-12-01 新建）
 *
 * 职责单一：给智能体一块「可推理的世界模型」底座。
 * 把实体/概念/事件存成节点、因果/条件关系存成有向边，然后支持四件事：
 *   ① 预测  —— 从某个前提出发，沿因果边外推「会发生什么」
 *   ② 反事实 —— 假设某个节点改变，哪些下游会跟着变、哪些被阻断
 *   ③ 影响评估 —— 改一个东西，影响面有多大、波及哪些节点
 *   ④ 归因解释 —— 某个结果是怎么被一串原因链推出来的（可回放路径）
 *
 * 它补的是什么（对齐 AGI 能力维度里的「世界模型 / 推理」）：
 *   现有栈里记忆是「记发生过的事」（vcp-memory/hippocampus），
 *   行动是「会用工具」（tools/subagent），但没有一块能做**因果推演**的底座 ——
 *   模型只能靠自身参数里的知识猜，无法在本地图上做可审计的推理。本插件就是这块。
 *
 * 设计要点：
 *   ✓ 只增不删：节点/边都写 jsonl 追加账本，改口=再记一条反向边，不改写历史。
 *   ✓ 边带类型与置信度：causes / enables / prevents / requires，confidence ∈ [0,1]。
 *   ✓ 查询是**本地图遍历**，不调模型 —— 结果可复现、可审计、零 token。
 *   ✓ 预测/反事实都是有限深度 BFS，深度与宽度有预算，绝不无限展开。
 *   ✓ v0.2：只读预测反馈账本，把核对结果折算成有效置信度（原始边账本不改）。
 *   ✗ 不写别家账本、不碰会话、不注册 llm/stream 钩子。
 *   ✗ 不做向量（那是 mem-vec/vcp-memory 的领地），本插件是**符号因果图**。
 */
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_DIR = 'D:/AI/soul/worldmodel'

const DEFAULTS = {
  dataDir: DEFAULT_DIR,
  enabled: true,
  maxInjectBytes: 1400,
  order: 141,
  maxChains: 6,          // 注入段最多摆几条因果链
  maxDepth: 4,           // 预测/反事实遍历的最大深度
  maxWidth: 12,          // 每层最多展开的节点数
  maxNodes: 4000,        // 图规模上限，超了查询自动降级
  maxInjectNodes: 24,    // 注入段最多摆几个节点
  feedbackDir: 'D:/AI/memory/hub',  // v0.2 预测反馈中性账本目录（只读）
  feedbackEnabled: true,
  minFeedbackSamples: 2, // 至少几条核对才调整置信度
  maxConfidenceDelta: 0.3,
  // v0.3 world_sync：从结构层情节自动入图
  episodicDir: 'D:/AI/soul/episodic/episodes.jsonl',
  syncMaxEpisodes: 200,   // 每次同步最多处理多少条结构层情节
  syncConfidence: { success: 0.8, mixed: 0.5, failure: 0.2 }, // 结果 → 边置信度
}

const NODES_FILE = 'nodes.jsonl'
const EDGES_FILE = 'edges.jsonl'

// 边类型：causes 直接导致 / enables 使可能 / prevents 阻断 / requires 是前提
const EDGE_TYPES = ['causes', 'enables', 'prevents', 'requires']

function safe(s) { return String(s ?? '').replace(/[^\w一-龥.\-/]{1,}|[\s]{1,}/g, '_').replace(/_+/g, '_').slice(0, 80) }
function nodesPath(dir) { return path.join(dir, NODES_FILE) }
function edgesPath(dir) { return path.join(dir, EDGES_FILE) }

function readJsonl(f) {
  try {
    return String(fs.readFileSync(f, 'utf8')).split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(x => x && typeof x === 'object')
  } catch { return [] }
}
function appendJsonl(f, o) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, JSON.stringify(o) + '\n', 'utf8') }

/** 只读：预测反馈插件写出的中性账本（edge-feedback.jsonl）。 */
export function readEdgeFeedback(dir) {
  return readJsonl(path.join(String(dir || DEFAULTS.feedbackDir), 'edge-feedback.jsonl'))
    .filter(x => typeof x.edge === 'string' && ['correct', 'partial', 'wrong'].includes(x.verdict))
}

/** 把核对结果折算成有效置信度：correct +、wrong −、partial 不动；样本不足不动。原边记录不变。 */
export function effectiveConfidence(edge, fb, cfg) {
  const base = Math.max(0, Math.min(1, Number(edge && edge.confidence) || 0.5))
  if (!Array.isArray(fb) || !fb.length || !edge) return base
  const pair = String(edge.from) + '→' + String(edge.to)
  const hits = fb.filter(x => {
    const ef = String(x.edge || '')
    return ef === pair || (ef.includes(edge.from) && ef.includes(edge.to))
  })
  const min = (cfg && cfg.minFeedbackSamples) || 2
  if (hits.length < min) return base
  const score = hits.reduce((s, x) => s + (x.verdict === 'correct' ? 1 : x.verdict === 'wrong' ? -1 : 0), 0) / hits.length
  const cap = (cfg && cfg.maxConfidenceDelta) || 0.3
  const delta = Math.max(-cap, Math.min(cap, score * 0.2))
  return Math.max(0.05, Math.min(0.99, base + delta))
}

export function readNodes(dir) {
  return readJsonl(nodesPath(dir)).filter(n => typeof n.id === 'string' && typeof n.name === 'string')
}
export function readEdges(dir) {
  return readJsonl(edgesPath(dir)).filter(e => typeof e.id === 'string' && typeof e.from === 'string' && typeof e.to === 'string')
}

export function addNode(dir, name, kind, note) {
  const id = `n-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const node = {
    id, name: String(name || '').trim().slice(0, 80),
    kind: String(kind || 'concept').slice(0, 20),
    note: String(note || '').slice(0, 300),
    at: new Date().toISOString(),
  }
  if (!node.name) return null
  appendJsonl(nodesPath(dir), node)
  return node
}

export function addEdge(dir, from, to, type, confidence, note) {
  const t = EDGE_TYPES.includes(type) ? type : 'causes'
  const id = `e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const edge = {
    id,
    from: String(from || '').trim().slice(0, 80),
    to: String(to || '').trim().slice(0, 80),
    type: t,
    confidence: Math.max(0, Math.min(1, Number(confidence) || 0.5)),
    note: String(note || '').slice(0, 300),
    at: new Date().toISOString(),
  }
  if (!edge.from || !edge.to || edge.from === edge.to) return null
  appendJsonl(edgesPath(dir), edge)
  return edge
}

// ── 图遍历 ──────────────────────────────────────────────
function indexGraph(nodes, edges, fb, cfg) {
  const byName = new Map()
  for (const n of nodes) if (!byName.has(n.name)) byName.set(n.name, n)
  const out = new Map()   // from -> [{to, edge}]
  const inn = new Map()   // to -> [{from, edge}]
  for (const e of edges) {
    if (!out.has(e.from)) out.set(e.from, [])
    out.get(e.from).push({ to: e.to, edge: { ...e, effective: effectiveConfidence(e, fb, cfg) } })
    if (!inn.has(e.to)) inn.set(e.to, [])
    inn.get(e.to).push({ from: e.from, edge: { ...e, effective: effectiveConfidence(e, fb, cfg) } })
  }
  return { byName, out, inn }
}

function matchNodes(nodes, query) {
  const q = String(query || '').trim().toLowerCase()
  if (!q) return nodes.slice(0, DEFAULTS.maxWidth)
  return nodes.filter(n => n.name.toLowerCase().includes(q) || (n.note || '').toLowerCase().includes(q))
}

/** 正向预测：从种子节点沿因果边外推，返回链（每条链是节点名 + 边类型）。 */
export function predict(dir, seedQuery, cfg) {
  const fb = cfg.feedbackEnabled === false ? [] : readEdgeFeedback(cfg.feedbackDir)
  const nodes = readNodes(dir)
  const edges = readEdges(dir)
  const g = indexGraph(nodes, edges, fb, cfg)
  const seeds = matchNodes(nodes, seedQuery)
  if (!seeds.length) return { ok: true, chains: [], note: '图里没有匹配的节点' }

  const maxDepth = Math.min(cfg.maxDepth ?? DEFAULTS.maxDepth, 6)
  const maxWidth = cfg.maxWidth ?? DEFAULTS.maxWidth
  const chains = []
  const seen = new Set()

  for (const seed of seeds.slice(0, 4)) {
    // BFS：记录路径
    const queue = [{ name: seed.name, path: [{ name: seed.name, kind: 'seed' }] }]
    const localSeen = new Set([seed.name])
    while (queue.length && chains.length < cfg.maxChains * 4) {
      const cur = queue.shift()
      if (cur.path.length - 1 >= maxDepth) continue
      const neighbors = (g.out.get(cur.name) || [])
        .filter(x => !localSeen.has(x.to) || x.to === cur.name)
        .slice(0, maxWidth)
      for (const nb of neighbors) {
        if (nb.to === cur.name) continue
        const nextPath = [...cur.path, { name: nb.to, edge: nb.edge.type, conf: nb.edge.effective ?? nb.edge.confidence }]
        // 只在叶子或达到深度时记一条链，避免路径爆炸
        if (nextPath.length >= 2) chains.push(nextPath)
        if (!localSeen.has(nb.to)) {
          localSeen.add(nb.to)
          queue.push({ name: nb.to, path: nextPath })
        }
        if (chains.length >= cfg.maxChains * 6) break
      }
    }
  }
  // 去重 + 截断
  const uniq = []
  const keySet = new Set()
  for (const c of chains) {
    const k = c.map(x => x.name).join('>')
    if (keySet.has(k)) continue
    keySet.add(k); uniq.push(c)
  }
  return { ok: true, chains: uniq.slice(0, cfg.maxChains), seeds: seeds.map(s => s.name), note: uniq.length ? '' : '从该节点出发没有可外推的因果边' }
}

/** 反事实：假设某个节点「被撤销/反转」，沿反向边找上游，再沿正向边看哪些下游被阻断。 */
export function counterfactual(dir, nodeQuery, cfg) {
  const fb = cfg.feedbackEnabled === false ? [] : readEdgeFeedback(cfg.feedbackDir)
  const nodes = readNodes(dir)
  const edges = readEdges(dir)
  const g = indexGraph(nodes, edges, fb, cfg)
  const seeds = matchNodes(nodes, nodeQuery)
  if (!seeds.length) return { ok: true, upstream: [], downstream: [], note: '图里没有匹配的节点' }

  const maxDepth = Math.min(cfg.maxDepth ?? DEFAULTS.maxDepth, 6)
  const maxWidth = cfg.maxWidth ?? DEFAULTS.maxWidth
  const upstream = []
  const downstream = []

  for (const seed of seeds.slice(0, 3)) {
    // 上游：谁导致它（反向 BFS）
    const uq = [{ name: seed.name, path: [seed.name] }]
    const uSeen = new Set([seed.name])
    while (uq.length && upstream.length < cfg.maxChains * 3) {
      const cur = uq.shift()
      if (cur.path.length - 1 >= maxDepth) continue
      for (const nb of (g.inn.get(cur.name) || []).slice(0, maxWidth)) {
        if (uSeen.has(nb.from)) continue
        uSeen.add(nb.from)
        uq.push({ name: nb.from, path: [...cur.path, nb.from] })
        upstream.push({ node: nb.from, via: nb.edge.type, target: seed.name, conf: nb.edge.effective ?? nb.edge.confidence })
      }
    }
    // 下游：它导致什么（正向 BFS）
    const dq = [{ name: seed.name, path: [seed.name] }]
    const dSeen = new Set([seed.name])
    while (dq.length && downstream.length < cfg.maxChains * 3) {
      const cur = dq.shift()
      if (cur.path.length - 1 >= maxDepth) continue
      for (const nb of (g.out.get(cur.name) || []).slice(0, maxWidth)) {
        if (dSeen.has(nb.to)) continue
        dSeen.add(nb.to)
        dq.push({ name: nb.to, path: [...cur.path, nb.to] })
        downstream.push({ node: nb.to, via: nb.edge.type, from: seed.name, conf: nb.edge.effective ?? nb.edge.confidence })
      }
    }
  }
  return {
    ok: true,
    upstream: upstream.slice(0, cfg.maxChains * 3),
    downstream: downstream.slice(0, cfg.maxChains * 3),
    note: upstream.length || downstream.length ? '' : '该节点在图里没有连边，撤销它不会波及其他节点',
  }
}

/** 影响评估：改一个节点，聚合波及的上游+下游规模，给出影响面等级。 */
export function impact(dir, nodeQuery, cfg) {
  const cf = counterfactual(dir, nodeQuery, cfg)
  const total = (cf.upstream ? cf.upstream.length : 0) + (cf.downstream ? cf.downstream.length : 0)
  let level = '小'
  if (total >= 12) level = '大'
  else if (total >= 5) level = '中'
  return { ok: true, level, total, upstream: cf.upstream, downstream: cf.downstream, note: cf.note }
}

/** 归因解释：某个结果节点，回放它被哪些原因链推出来的。 */
export function explain(dir, targetQuery, cfg) {
  const fb = cfg.feedbackEnabled === false ? [] : readEdgeFeedback(cfg.feedbackDir)
  const nodes = readNodes(dir)
  const edges = readEdges(dir)
  const g = indexGraph(nodes, edges, fb, cfg)
  const seeds = matchNodes(nodes, targetQuery)
  if (!seeds.length) return { ok: true, paths: [], note: '图里没有匹配的结果节点' }

  const maxDepth = Math.min(cfg.maxDepth ?? DEFAULTS.maxDepth, 6)
  const maxWidth = cfg.maxWidth ?? DEFAULTS.maxWidth
  const paths = []
  for (const seed of seeds.slice(0, 3)) {
    const queue = [{ name: seed.name, path: [{ name: seed.name, role: 'effect' }] }]
    const seen = new Set([seed.name])
    while (queue.length && paths.length < cfg.maxChains * 3) {
      const cur = queue.shift()
      if (cur.path.length - 1 >= maxDepth) continue
      for (const nb of (g.inn.get(cur.name) || []).slice(0, maxWidth)) {
        if (seen.has(nb.from)) continue
        seen.add(nb.from)
        const nextPath = [...cur.path, { name: nb.from, edge: nb.edge.type, conf: nb.edge.effective ?? nb.edge.confidence, role: 'cause' }]
        paths.push(nextPath)
        queue.push({ name: nb.from, path: nextPath })
      }
    }
  }
  return { ok: true, paths: paths.slice(0, cfg.maxChains * 3), note: paths.length ? '' : '没有找到指向该结果的原因链' }
}

/** v0.3 world_sync：从结构层情节（已复核、带证据的因果经验）自动入因果图。
 *  读 episodic 账本里的 structural 层情节，把「行动 → 结果」连成一条 causes 边，
 *  行动和结果各自建节点（已存在则不重复建）。边置信度按结果折算。
 *  只增不删：已存在的边不重复连，节点不重复建，改写历史。 */
export function syncFromEpisodic(dir, cfg) {
  const eps = readJsonl(cfg.episodicDir || 'D:/AI/soul/episodic/episodes.jsonl')
    .filter(e => e.layer === 'structural' && e.action && e.outcome)
    .slice(-cfg.syncMaxEpisodes)
  if (!eps.length) return { ok: true, nodes: 0, edges: 0, processed: 0, note: '没有可入图的结构层情节' }
  const existingNodes = new Set(readNodes(dir).map(n => n.name))
  const existingEdges = new Set(readEdges(dir).map(e => `${e.from}->${e.to}`))
  let nodes = 0, edges = 0
  for (const e of eps) {
    const act = String(e.action).trim().slice(0, 80)
    const result = String(e.outcome === 'success' ? '成功结果' : e.outcome === 'failure' ? '失败结果' : '混合结果').slice(0, 80)
    // 建节点（去重）
    if (!existingNodes.has(act)) { addNode(dir, act, 'action', '由结构层情节自动入图'); existingNodes.add(act); nodes++ }
    if (!existingNodes.has(result)) { addNode(dir, result, 'event', '由结构层情节自动入图'); existingNodes.add(result); nodes++ }
    // 连边（去重）
    const key = `${act}->${result}`
    if (existingEdges.has(key)) continue
    const conf = (cfg.syncConfidence || {})[e.outcome] ?? 0.5
    addEdge(dir, act, result, 'causes', conf, `由结构层情节 ${e.id || ''} 自动入图`)
    existingEdges.add(key); edges++
  }
  return { ok: true, nodes, edges, processed: eps.length }
}

/** 渲染注入段：把图的规模 + 最近几条因果链摆进提示，省 token 但给模型一个可推理的抓手。 */
export function renderGraph(nodes, edges, cfg, fb) {
  if (!nodes.length) return '【世界模型】还没有因果节点 —— 用 world_add / world_link 搭起第一块因果图。\n'
  const lines = [`【世界模型】节点 ${nodes.length} · 因果边 ${edges.length}`]
  // 取有效置信度最高的几条边当「已知因果」（反馈已折算进来）
  const adj = edges.map(e => ({ ...e, effective: effectiveConfidence(e, fb, cfg) }))
  const top = [...adj].sort((a, b) => b.effective - a.effective).slice(0, cfg.maxChains)
  for (const e of top) {
    const arrow = e.type === 'prevents' ? '✗' : e.type === 'requires' ? '⇐' : '→'
    const mark = Math.abs(e.effective - e.confidence) > 0.005 ? '（已被现实校准）' : ''
    lines.push(`- ${e.from} ${arrow} ${e.to}（${e.type}·置信 ${(e.effective * 100).toFixed(0)}%）${mark}`)
  }
  const text = lines.join('\n') + '\n'
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > cfg.maxInjectBytes) {
    return text.slice(0, cfg.maxInjectBytes) + '\n…（世界模型按预算折叠，全量在节点/边账本里）\n'
  }
  return text
}

export const name = 'dsh-world-model'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const dir = String(cfg.dataDir || DEFAULT_DIR)
  const log = m => { try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'world.log'), `[${new Date().toISOString()}] ${m}\n`, 'utf8') } catch {} }

  log(`boot v0.3.0 dir=${dir} enabled=${cfg.enabled}`)

  const reg = (n, desc, props, req, schema, renderText, exec) => ctx.tools.register({
    name: n, description: desc,
    parameters: { type: 'object', properties: props, required: req },
    output: { schema: { type: 'object', properties: schema, required: ['ok'] }, render: renderText },
    execute: exec,
  })

  reg('world_add', '向因果世界模型加入一个节点（实体/概念/事件）。name 节点名，kind 类型（entity/concept/event/action），note 一句话说明。', {
    name: { type: 'string' }, kind: { type: 'string' }, note: { type: 'string' },
  }, ['name'],
    { ok: { type: 'boolean' }, id: { type: 'string' }, name: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.ok ? `世界模型加了节点「${v.name}」（${v.id}）` : '没加成' }],
    async a => { const n = addNode(dir, a.name, a.kind, a.note); if (n) log(`node ${n.id} ${n.name}`); return n ? { ok: true, id: n.id, name: n.name } : { ok: false, id: '', name: '' } })

  reg('world_link', '在因果世界模型里连一条有向边：from 起点、to 终点、type 关系（causes/enables/prevents/requires）、confidence 置信度 0~1、note 说明。', {
    from: { type: 'string' }, to: { type: 'string' }, type: { type: 'string' },
    confidence: { type: 'number' }, note: { type: 'string' },
  }, ['from', 'to'],
    { ok: { type: 'boolean' }, id: { type: 'string' }, type: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.ok ? `世界模型连边 ${v.id}（${v.type}）` : '没连成（两端为空或相同）' }],
    async a => { const e = addEdge(dir, a.from, a.to, a.type, a.confidence, a.note); if (e) log(`edge ${e.id} ${e.from}->${e.to}`); return e ? { ok: true, id: e.id, type: e.type } : { ok: false, id: '', type: '' } })

  reg('world_predict', '从某个前提做因果预测：沿因果边外推「会发生什么」。query 匹配节点的关键词，返回有限深度的因果链。纯本地图遍历，不调模型。', {
    query: { type: 'string' },
  }, ['query'],
    { ok: { type: 'boolean' }, text: { type: 'string' }, chains: { type: 'array', items: { type: 'array', items: { type: 'string' } } } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const r = predict(dir, a.query, cfg)
      const lines = r.chains.length ? r.chains.map(c => c.map(x => (x.edge ? `${x.name}(${x.edge})` : x.name)).join(' → ')) : [r.note || '没有可外推的因果链']
      return { ok: true, text: lines.join('\n'), chains: r.chains.map(c => c.map(x => x.name)) }
    })

  reg('world_counterfactual', '做反事实推理：假设某个节点改变/被撤销，找出会受影响的上游（谁导致它）和下游（它导致什么）。query 匹配节点关键词。', {
    query: { type: 'string' },
  }, ['query'],
    { ok: { type: 'boolean' }, text: { type: 'string' }, upstream: { type: 'array', items: { type: 'string' } }, downstream: { type: 'array', items: { type: 'string' } } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const r = counterfactual(dir, a.query, cfg)
      const up = r.upstream.map(u => `↑ ${u.node}（${u.via}·${(u.conf * 100).toFixed(0)}%）`)
      const dn = r.downstream.map(d => `↓ ${d.node}（${d.via}·${(d.conf * 100).toFixed(0)}%）`)
      const text = [up.length ? `上游受影响：\n${up.join('\n')}` : '', dn.length ? `下游受影响：\n${dn.join('\n')}` : '', r.note].filter(Boolean).join('\n')
      return { ok: true, text, upstream: r.upstream.map(u => u.node), downstream: r.downstream.map(d => d.node) }
    })

  reg('world_impact', '影响评估：改一个节点，聚合波及规模并给出影响面等级（小/中/大）。query 匹配节点关键词。', {
    query: { type: 'string' },
  }, ['query'],
    { ok: { type: 'boolean' }, text: { type: 'string' }, level: { type: 'string' }, total: { type: 'number' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const r = impact(dir, a.query, cfg)
      const text = `影响面：${r.level}（波及 ${r.total} 个节点）${r.note ? ' · ' + r.note : ''}`
      return { ok: true, text, level: r.level, total: r.total }
    })

  reg('world_explain', '归因解释：某个结果是怎么被原因链推出来的，回放指向它的因果路径。query 匹配结果节点关键词。', {
    query: { type: 'string' },
  }, ['query'],
    { ok: { type: 'boolean' }, text: { type: 'string' }, paths: { type: 'array', items: { type: 'array', items: { type: 'string' } } } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const r = explain(dir, a.query, cfg)
      const lines = r.paths.length ? r.paths.map(p => p.map(x => (x.edge ? `${x.name}(${x.edge})` : x.name)).join(' ← ')) : [r.note || '没有找到原因链']
      return { ok: true, text: lines.join('\n'), paths: r.paths.map(p => p.map(x => x.name)) }
    })

  reg('world_read', '只读查看因果世界模型：列出节点与因果边（可带关键词过滤）。全量数据在节点/边账本里。', {
    query: { type: 'string' },
  }, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const nodes = readNodes(dir)
      const edges = readEdges(dir)
      const fb = cfg.feedbackEnabled === false ? [] : readEdgeFeedback(cfg.feedbackDir)
      const q = String(a.query || '').trim().toLowerCase()
      const ns = q ? nodes.filter(n => n.name.toLowerCase().includes(q)) : nodes
      const es = q ? edges.filter(e => (e.from + e.to).toLowerCase().includes(q)) : edges
      const lines = [`节点 ${ns.length} · 边 ${es.length}`]
      for (const n of ns.slice(0, cfg.maxInjectNodes)) lines.push(`- 节点 ${n.name}（${n.kind}）`)
      for (const e of es.slice(0, cfg.maxChains * 2)) lines.push(`- ${e.from} → ${e.to}（${e.type}·有效置信 ${(effectiveConfidence(e, fb, cfg) * 100).toFixed(0)}%）`)
      return { ok: true, text: lines.join('\n') }
    })

  reg('world_evidence', '只读查看因果边的预测反馈：哪些边被现实核对过、置信度被调整了多少。反馈由 predict_fb_outcome 写入中性账本，本工具不改任何数据。', {}, [],
    { ok: { type: 'boolean' }, text: { type: 'string' }, count: { type: 'number' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async () => {
      const fb = readEdgeFeedback(cfg.feedbackDir)
      const edges = readEdges(dir)
      const byKey = new Map()
      for (const f of fb) {
        const k = String(f.edge || '')
        if (!byKey.has(k)) byKey.set(k, { n: 0 })
        byKey.get(k).n += 1
      }
      const lines = [`【证据回流】反馈 ${fb.length} 条 · 涉及 ${byKey.size} 条边`]
      for (const e of edges.slice(0, cfg.maxChains * 3)) {
        const n = [...byKey.entries()].filter(([k]) => k.includes(e.from) && k.includes(e.to)).reduce((s, [, v]) => s + v.n, 0)
        if (!n) continue
        const eff = effectiveConfidence(e, fb, cfg)
        lines.push(`- ${e.from} → ${e.to}：核对 ${n} 次 · 原 ${(e.confidence * 100).toFixed(0)}% → 现 ${(eff * 100).toFixed(0)}%`)
      }
      if (lines.length === 1) lines.push('还没有预测反馈，先用 world_predict + predict_fb_record + predict_fb_outcome 跑一轮')
      return { ok: true, text: lines.join('\n'), count: fb.length }
    })

  reg('world_sync', '从结构层情节（已复核、带证据的因果经验）自动入因果图：读 episodic 账本里的 structural 层情节，把「行动 → 结果」连成一条 causes 边，行动和结果各自建节点（已存在不重复建）。只增不删，不改写历史。', {}, [],
    { ok: { type: 'boolean' }, nodes: { type: 'number' }, edges: { type: 'number' }, processed: { type: 'number' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async () => {
      const r = syncFromEpisodic(dir, cfg)
      if (r.ok) log(`sync nodes=${r.nodes} edges=${r.edges} processed=${r.processed}`)
      return { ok: true, ...r, text: r.note ? r.note : `同步完成：处理 ${r.processed} 条结构层情节，新建节点 ${r.nodes} 个、因果边 ${r.edges} 条` }
    })

  if (cfg.enabled) {
    ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
      const out = await next()
      try {
        const fb = cfg.feedbackEnabled === false ? [] : readEdgeFeedback(cfg.feedbackDir)
        const block = renderGraph(readNodes(dir), readEdges(dir), cfg, fb)
        if (block && out && Array.isArray(out.contexts)) {
          out.contexts.push({ name: 'world-model:self', order: cfg.order, text: block })
        }
      } catch (e) { log('assemble failed: ' + (e && e.message)) }
      return out
    })
    log('hooks registered')
  }
}

export default { name, inject, apply }
