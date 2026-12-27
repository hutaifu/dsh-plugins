/**
 * dsh-prediction-feedback —— 判断闭环（v0.2，2026-12-09 改造）
 *
 * 职责单一：让**推理层学会从自己的判断与行动成败中学习**。
 * v0.1 只服务世界模型（预测完从不核对，账本空转 0 条）。
 * v0.2 受 SurfCore「三态分账」启发：想一件事、做一件事、真发生了什么事，
 * 各有登记、各有回执——把「赌约」从世界预测泛化到 agent 自己的每类判断：
 *   kind=world  对世界的因果预测（配 world_predict，对错归到因果边）
 *   kind=action 对行动效果的赌约（动手前登记「我以为这会…」，做完认账）
 *   kind=self   对自我能力的赌约（「我能/我会」类判断，直接喂自我模型校准）
 * 闭环三步：
 *   ① 赌 —— predict_fb_commit / predict_fb_record 登记内容与把握
 *   ② 账 —— predict_fb_outcome 事后核对（correct/partial/wrong + 回执说明）
 *   ③ 学 —— 按 kind 与因果边聚合命中率、平均把握、校准偏差，注入提示；
 *           带 due 的赌约到期未核对会被点名催账。
 *
 * 设计要点：
 *   ✓ 只增不删：赌约与核对都写 jsonl，核对只在 outcome 追加（resolved 标记重写）
 *   ✓ 按类聚合：world 对错归因果边；action/self 对错归类型——「我哪类判断容易飘」
 *   ✓ 中性反馈：边反馈写 hub 的 edge-feedback.jsonl，由 world-model 自取，不写别家账本
 *   ✗ 不替模型判断对错、不碰会话。
 */
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_DIR = 'D:/AI/soul/predictfb'

const DEFAULTS = {
  dataDir: DEFAULT_DIR,
  enabled: true,
  maxInjectBytes: 1100,
  order: 146,
  minSamples: 2,          // 至少核对几条才出统计
  maxInjectPredictions: 4,
  feedbackHub: 'D:/AI/memory/hub',  // 中性反馈账本目录（不写 world-model 自己的文件）
  feedbackEnabled: true,
}

const PREDICT_FILE = 'predictions.jsonl'
const OUTCOME_FILE = 'outcomes.jsonl'
const EDGE_FEEDBACK_FILE = 'edge-feedback.jsonl'
const KINDS = ['world', 'action', 'self']
const KIND_LABEL = { world: '世界预测', action: '行动判断', self: '自我判断' }

function safe(s) { return String(s ?? '').replace(/[^\w一-龥.\-/]{1,}|[\s]{1,}/g, '_').replace(/_+/g, '_').slice(0, 80) }
function predictPath(dir) { return path.join(dir, PREDICT_FILE) }
function outcomePath(dir) { return path.join(dir, OUTCOME_FILE) }

function readJsonl(f) {
  try {
    return String(fs.readFileSync(f, 'utf8')).split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(x => x && typeof x === 'object')
  } catch { return [] }
}
function appendJsonl(f, o) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, JSON.stringify(o) + '\n', 'utf8') }

/** 把核对结果折算成中性反馈账本，交给 world-model 自己读取（不写它的 edges.jsonl）。 */
export function appendEdgeFeedback(hub, pred, verdict) {
  if (!pred || !Array.isArray(pred.edgesUsed) || !pred.edgesUsed.length) return 0
  const at = new Date().toISOString()
  for (const edge of pred.edgesUsed.slice(0, 20)) {
    appendJsonl(path.join(String(hub || DEFAULT_DIR), EDGE_FEEDBACK_FILE), { edge, verdict, confidence: pred.confidence, predId: pred.id, at })
  }
  return pred.edgesUsed.length
}

export function readPredictions(dir) { return readJsonl(predictPath(dir)).filter(p => typeof p.id === 'string') }
export function readOutcomes(dir) { return readJsonl(outcomePath(dir)).filter(o => typeof o.predId === 'string') }

/** 记一条赌约：query 内容、confidence 把握、kind 类型（v0.1 兼容签名，extra 扩展 kind/due/ref）。 */
export function recordPrediction(dir, query, edgesUsed, conclusion, confidence, extra = {}) {
  const id = `pf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const kind = KINDS.includes(extra.kind) ? extra.kind : 'world'
  const p = {
    id,
    kind,
    query: String(query || '').trim().slice(0, 200),
    edgesUsed: (Array.isArray(edgesUsed) ? edgesUsed : []).map(e => safe(e)).slice(0, 20),
    conclusion: String(conclusion || '').trim().slice(0, 300),
    confidence: Math.max(0, Math.min(1, Number(confidence) || 0.5)),
    due: String(extra.due || '').trim().slice(0, 32),
    ref: String(extra.ref || '').trim().slice(0, 160),
    at: new Date().toISOString(),
    resolved: false,
  }
  if (!p.query) return null
  appendJsonl(predictPath(dir), p)
  return p
}

/** 登记一次行动/自我/世界赌约（predict_fb_commit 的实现体）。 */
export function recordCommit(dir, { statement, confidence, kind, due, ref }) {
  const k = KINDS.includes(kind) ? kind : 'action'
  return recordPrediction(dir, statement, [], '', confidence, { kind: k, due, ref })
}

/** 核对一条赌约：pred_id、verdict（correct/partial/wrong）、note 回执。 */
export function recordOutcome(dir, predId, verdict, note, hub) {
  const v = ['correct', 'partial', 'wrong'].includes(verdict) ? verdict : 'partial'
  const preds = readPredictions(dir)
  const p = preds.find(x => x.id === predId)
  if (!p) return null
  const o = {
    id: `fo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    predId,
    verdict: v,
    note: String(note || '').slice(0, 300),
    at: new Date().toISOString(),
  }
  appendJsonl(outcomePath(dir), o)
  const reflected = appendEdgeFeedback(hub || dir, p, v)
  if (reflected) { try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'predictfb.log'), '[' + new Date().toISOString() + '] edge-feedback +' + reflected + '\n', 'utf8') } catch {} }
  p.resolved = true
  fs.writeFileSync(predictPath(dir), preds.map(x => JSON.stringify(x)).join('\n') + '\n', 'utf8')
  return o
}

// 回执按写入顺序追加；只聚合每条预测最后一次有效核对，原始记录保留。
function latestOutcomes(outcomes) {
  const latest = new Map()
  for (const o of outcomes) {
    if (['correct', 'partial', 'wrong'].includes(o.verdict)) latest.set(o.predId, o)
  }
  return latest
}

/** 算预测质量：world 按因果边聚合；全量按 kind 聚合命中率与校准偏差。 */
export function edgeAccuracy(predictions, outcomes) {
  const byId = new Map(predictions.map(p => [p.id, p]))
  const resolved = []
  for (const o of latestOutcomes(outcomes).values()) {
    const p = byId.get(o.predId)
    if (!p) continue
    resolved.push({ edges: p.edgesUsed || [], kind: KINDS.includes(p.kind) ? p.kind : 'world', verdict: o.verdict, conf: p.confidence })
  }
  const edgeStats = new Map()
  const kindStats = new Map()
  for (const r of resolved) {
    const score = r.verdict === 'correct' ? 1 : r.verdict === 'wrong' ? 0 : 0.5
    if (!kindStats.has(r.kind)) kindStats.set(r.kind, { hits: 0, count: 0, sumConf: 0 })
    const ks = kindStats.get(r.kind)
    ks.count += 1; ks.hits += score; ks.sumConf += r.conf
    // 每条预测用到的边都记一次对错（边是预测的载体，对错归到边）
    for (const e of new Set(r.edges)) {
      if (!edgeStats.has(e)) edgeStats.set(e, { hits: 0, count: 0, sumConf: 0, sumScore: 0 })
      const s = edgeStats.get(e)
      s.count += 1; s.hits += score; s.sumConf += r.conf; s.sumScore += score
    }
  }
  const edges = []
  for (const [name, s] of edgeStats) {
    edges.push({
      edge: name,
      count: s.count,
      accuracy: s.count ? s.hits / s.count : null,
      avgConf: s.count ? s.sumConf / s.count : null,
      bias: s.count && s.avgConf !== null && s.accuracy !== null ? s.avgConf - s.accuracy : null,
    })
  }
  const kinds = []
  for (const [k, s] of kindStats) {
    const accuracy = s.count ? s.hits / s.count : null
    const avgConf = s.count ? s.sumConf / s.count : null
    kinds.push({ kind: k, label: KIND_LABEL[k] || k, count: s.count, accuracy, avgConf, bias: accuracy !== null ? avgConf - accuracy : null })
  }
  // 整体
  const totalResolved = resolved.length
  const totalHits = resolved.reduce((a, r) => a + (r.verdict === 'correct' ? 1 : r.verdict === 'wrong' ? 0 : 0.5), 0)
  const overallAcc = totalResolved ? totalHits / totalResolved : null
  return { edges: edges.sort((a, b) => b.count - a.count), kinds: kinds.sort((a, b) => b.count - a.count), overall: { resolved: totalResolved, accuracy: overallAcc } }
}

/** 到期未核对：due 已过的赌约（due 取 YYYY-MM-DD，按 UTC 日粗比，够用）。 */
export function dueOverdue(predictions, todayIso) {
  const today = String(todayIso || new Date().toISOString().slice(0, 10))
  return predictions.filter(p => !p.resolved && p.due && p.due.slice(0, 10) <= today)
}

/** 渲染注入段：按类型的校准偏差 + 常错的边 + 到期催账 + 未核对清单。 */
export function renderFeedback(predictions, outcomes, cfg) {
  const st = edgeAccuracy(predictions, outcomes)
  const overdue = dueOverdue(predictions)
  const open = predictions.filter(p => !p.resolved)
  // Keep descriptive statistics available on demand. This is a prompt budget, not a significance test.
  const minAdvice = Math.max(10, cfg.minSamples || 2)
  if (!st.kinds.some(k => k.count >= minAdvice)) {
    const pending = [...overdue, ...open.filter(p => !p.due)]
    const shown = pending.slice(0, cfg.maxInjectPredictions ?? 3)
    if (!shown.length) return ''
    return `【判断闭环】待核对 ${pending.length} 条\n` + shown.map(p =>
      `- ${p.id} ${p.due ? '到期 ' + p.due.slice(0, 10) + ' ' : ''}${p.query.slice(0, 46)}\n`).join('')
  }
  const lines = [`【判断闭环】核对 ${st.overall.resolved} 条 · 总命中率 ${st.overall.accuracy !== null ? (st.overall.accuracy * 100).toFixed(0) + '%' : '—'}`]
  // 按类型的校准偏差：这是自我模型修正的直接材料
  for (const k of st.kinds) {
    const acc = k.accuracy !== null ? (k.accuracy * 100).toFixed(0) + '%' : '—'
    if (k.count >= minAdvice && k.bias !== null && Math.abs(k.bias) >= 0.1) {
      lines.push(`- ${k.label}：核对 ${k.count} · 命中 ${acc} · 把握偏差 ${k.bias > 0 ? '+' : ''}${(k.bias * 100).toFixed(0)}%（${k.bias > 0 ? '整体高估，下此类判断时压低把握' : '整体低估，可适度上调'}）`)
    } else {
      lines.push(`- ${k.label}：核对 ${k.count} · 命中 ${acc}`)
    }
  }
  // 摆最常错的因果边
  const risky = st.edges.filter(e => e.count >= minAdvice && e.bias !== null && e.bias > 0.15).slice(0, cfg.maxInjectPredictions)
  if (risky.length) {
    lines.push('常高估的边（推理时下调信任）：')
    for (const e of risky) lines.push(`- ${e.edge}：命中 ${(e.accuracy * 100).toFixed(0)}% · 偏差 +${(e.bias * 100).toFixed(0)}%`)
  }
  if (overdue.length) {
    lines.push(`到期未核对 ${overdue.length} 条（催账）：`)
    for (const p of overdue.slice(-cfg.maxInjectPredictions)) lines.push(`- [${p.kind} 截止${p.due.slice(0, 10)}] ${p.query.slice(0, 40)} → ${p.id}`)
  }
  const unresolved = open.filter(p => !p.due).slice(-Math.max(1, cfg.maxInjectPredictions - Math.min(overdue.length, cfg.maxInjectPredictions)))
  if (unresolved.length) {
    lines.push('待核对：')
    for (const p of unresolved) lines.push(`- [${p.kind} ${(p.confidence * 100).toFixed(0)}%] ${p.query.slice(0, 46)}`)
  }
  const text = lines.join('\n') + '\n'
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > cfg.maxInjectBytes) return text.slice(0, cfg.maxInjectBytes) + '\n…（判断闭环按预算折叠，全量在账本里）\n'
  return text
}

export const name = 'dsh-prediction-feedback'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const dir = String(cfg.dataDir || DEFAULT_DIR)
  const log = m => { try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'predictfb.log'), `[${new Date().toISOString()}] ${m}\n`, 'utf8') } catch {} }

  log('boot v0.2.0 dir=' + dir + ' enabled=' + cfg.enabled)

  const reg = (n, desc, props, req, schema, renderText, exec) => ctx.tools.register({
    name: n, description: desc,
    parameters: { type: 'object', properties: props, required: req },
    output: { schema: { type: 'object', properties: schema, required: ['ok'] }, render: renderText },
    execute: exec,
  })

  reg('predict_fb_commit', '动手或下判断前赌一把：statement「我以为会…」（具体可验证）、confidence 把握 0~1、kind 类型（action 行动效果 / self 自我能力 / world 世界）、due 最晚核对日 YYYY-MM-DD（可省）、ref 关联对象（任务/文件/会话指针，可省）。做完、事后用 predict_fb_outcome 认账。关键任务尤其值得赌——这是自我校准的地基。', {
    statement: { type: 'string' }, confidence: { type: 'number' }, kind: { type: 'string' }, due: { type: 'string' }, ref: { type: 'string' },
  }, ['statement', 'confidence'],
    { ok: { type: 'boolean' }, id: { type: 'string' }, kind: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.ok ? `赌约记下 ${v.id}（${v.kind}）` : '没记成（statement 为空）' }],
    async a => {
      const p = recordCommit(dir, { statement: a.statement, confidence: a.confidence, kind: a.kind, due: a.due, ref: a.ref })
      if (p) log(`commit ${p.id} kind=${p.kind} conf=${p.confidence}`)
      return p ? { ok: true, id: p.id, kind: p.kind } : { ok: false, id: '', kind: '' }
    })

  reg('predict_fb_record', '登记一次因果预测（kind=world）：query 预测的问题、edges_used 用到的因果边名数组、conclusion 预测结论、confidence 把握 0~1。与 world_predict 配合用，预测完就登记，事后核对对错、学出每条因果边的准确率。普通赌约请用 predict_fb_commit。', {
    query: { type: 'string' }, edges_used: { type: 'array', items: { type: 'string' } },
    conclusion: { type: 'string' }, confidence: { type: 'number' },
  }, ['query', 'confidence'],
    { ok: { type: 'boolean' }, id: { type: 'string' }, confidence: { type: 'number' } },
    (_a, v) => [{ type: 'text', text: v.ok ? `记下预测 ${v.id}（把握 ${(v.confidence * 100).toFixed(0)}%）` : '没记成' }],
    async a => { const p = recordPrediction(dir, a.query, a.edges_used, a.conclusion, a.confidence, { kind: 'world' }); if (p) log('predict ' + p.id); return p ? { ok: true, id: p.id, confidence: p.confidence } : { ok: false, id: '', confidence: 0 } })

  reg('predict_fb_outcome', '核对一次赌约/预测的对错：pred_id、verdict 判定（correct 对 / partial 部分对 / wrong 错）、note 回执（实际发生了什么、依据，≤300字）。三类赌约（world/action/self）都用它认账，核对后才产出分类型命中率与校准偏差。', {
    pred_id: { type: 'string' }, verdict: { type: 'string' }, note: { type: 'string' },
  }, ['pred_id', 'verdict'],
    { ok: { type: 'boolean' }, id: { type: 'string' }, verdict: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.ok ? `核对记下 ${v.id}（${v.verdict}）` : '没记成（预测 id 不存在）' }],
    async a => {
      const preds = readPredictions(dir)
      if (!preds.find(p => p.id === a.pred_id)) return { ok: false, id: '', verdict: '' }
      const o = recordOutcome(dir, a.pred_id, a.verdict, a.note, cfg.feedbackHub)
      if (o) log(`outcome ${o.id} ${a.pred_id}=${a.verdict}`)
      return o ? { ok: true, id: o.id, verdict: o.verdict } : { ok: false, id: '', verdict: '' }
    })

  reg('predict_fb_status', '只读查看判断闭环统计：总数、已核对、整体命中率、分类型（world/action/self）命中率与把握偏差、每条因果边的预测准确率。不写入。', {}, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async () => {
      const predictions = readPredictions(dir)
      const outcomes = readOutcomes(dir)
      const st = edgeAccuracy(predictions, outcomes)
      const overdue = dueOverdue(predictions)
      const lines = [`赌约 ${predictions.length} · 已核对 ${st.overall.resolved} · 未核对 ${predictions.filter(p => !p.resolved).length}${overdue.length ? '（到期 ' + overdue.length + '）' : ''}`]
      if (st.overall.accuracy !== null) lines.push(`整体命中率 ${(st.overall.accuracy * 100).toFixed(0)}%`)
      for (const k of st.kinds) {
        const bias = k.bias !== null ? (k.bias > 0 ? '+' : '') + (k.bias * 100).toFixed(0) + '%' : '—'
        lines.push(`- ${k.label}：${k.count} 次 · 命中 ${k.accuracy !== null ? (k.accuracy * 100).toFixed(0) + '%' : '—'} · 偏差 ${bias}`)
      }
      for (const e of st.edges.slice(0, 10)) {
        const bias = e.bias !== null ? (e.bias * 100).toFixed(1) + '%' : '—'
        lines.push(`- 边 ${e.edge}：${e.count} 次 · 命中 ${e.accuracy !== null ? (e.accuracy * 100).toFixed(0) + '%' : '—'} · 偏差 ${bias}`)
      }
      return { ok: true, text: lines.join('\n') }
    })

  reg('predict_fb_review', '查看最近的赌约与核对记录（各最多 N 条），含类型、截止日与回执，用于复盘判断质量。', { limit: { type: 'number' } }, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const n = Math.max(1, Math.min(20, Number(a.limit) || 8))
      const preds = readPredictions(dir).slice(-n)
      const latest = latestOutcomes(readOutcomes(dir))
      const lines = []
      for (const p of preds) {
        const last = latest.get(p.id)
        const v = last ? last.verdict : '未核对'
        const due = p.due ? ' 截止' + p.due.slice(0, 10) : ''
        const tag = KINDS.includes(p.kind) ? p.kind : 'world'
        lines.push(`- [${tag} ${(p.confidence * 100).toFixed(0)}%${due}] ${p.query.slice(0, 56)} → ${v}${last && last.note ? '（' + String(last.note).slice(0, 40) + '）' : ''}`)
      }
      return { ok: true, text: lines.length ? lines.join('\n') : '还没有赌约记录' }
    })

  if (cfg.enabled) {
    ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
      const out = await next()
      try {
        const block = renderFeedback(readPredictions(dir), readOutcomes(dir), cfg)
        if (block && out && Array.isArray(out.contexts)) {
          out.contexts.push({ name: 'predict-feedback:self', order: cfg.order, text: block })
        }
      } catch (e) { log('assemble failed: ' + (e && e.message)) }
      return out
    })
    log('hooks registered')
  }
}

export default { name, inject, apply }
