/**
 * dsh-consolidate —— 经验整合器（2026-12-02 新建）
 *
 * 职责单一：把**原始经验自动长成持久知识**。
 * 前三轮把输入都备齐了——情节记忆（带结果的经验）、预测反馈（推理对错）、
 * 校准（判断准不准）——但没有一个机制把它们定期「整合」成持久知识。
 * 没有整合，经验库只是越堆越厚的流水账。本插件就是这道整合工序：
 *   ① 扫描 —— 读情节记忆、预测反馈、校准、星图体检四库，找反复确认的信号
 *   ② 提炼 —— 把反复出现的教训、高准确率的边、稳定的偏差，提成本提升候选
 *   ③ 落账 —— 接受候选后，写入自画像（selfmodel.jsonl）或规则（evolve-ledger.jsonl）
 *
 * 它补的是什么（对齐 AGI 学习闭环的「整合 / 做梦」环节）：
 *   学习闭环 = 经验输入 → 整合 → 持久知识。前两环（输入）已齐，这环是收口。
 *   相当于人睡觉时的「做梦整合」：把白天攒的零散经验，提炼成长期记住的东西。
 *
 * 设计要点：
 *   ✓ 只读扫描四库（情节/预测/校准/星图体检），不替它们改数据；整合结果写自己的提案账本 + 目标账本
 *   ✓ 提案带来源指针（哪条经验、什么信号），可追溯，不凭空捏造
 *   ✓ 去重：同一条教训已提过就不重复提，避免知识库膨胀
 *   ✓ 接受才落账：提案是「候选」，不自动写入，由她审过再 accept
 *   ✗ 不碰会话、不改别家账本的原始记录（只追加，不改写）。
 *
 * v0.2 升级（2026-12-10，AGI 方向·结果驱动的三分类蒸馏）：
 *   v0.1 只把「反复出现的教训」原样提成规则，分不清这条教训是「该照做」还是
 *   「该避开」，也没有跨领域迁移。本版对齐 V8 经验库的三分类蒸馏：
 *   从情节记忆的**结果标签**（成功/失败/混合）出发，按行动聚合算成功率，
 *   按阈值分三档提炼——
 *     · ACCEPT     —— 成功率 ≥ acceptThreshold，提炼成「正向模式，优先采用」
 *     · AVOID      —— 成功率 ≤ avoidThreshold，提炼成「负向模式，规避这条路径」
 *     · GENERALIZE —— 同一规律跨多个领域（标签）都成立，提炼成「跨域策略」
 *   门槛是**最小支持数**（minSupport）：样本不够不提炼，避免凭一两次成败下结论。
 *   三档都带来源指针与支持数，可追溯；提案仍是候选，接受才落账，插件不编造已验证的置信度。
 */
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_DIR = 'D:/AI/soul/consolidate'

const DEFAULTS = {
  dataDir: DEFAULT_DIR,
  enabled: true,
  maxInjectBytes: 1100,
  order: 148,
  episodicDir: 'D:/AI/soul/episodic',
  predictfbDir: 'D:/AI/soul/predictfb',
  calibrationDir: 'D:/AI/soul/calibration',
  selfModelDir: 'D:/AI/soul/selfmodel',
  evolveHub: 'D:/AI/memory/hub',
  recurringThreshold: 2,       // 教训出现几次才算「反复确认」
  accurateEdgeThreshold: 0.8,  // 边预测命中率到多少算「靠谱」
  inaccurateEdgeThreshold: 0.4, // 低于多少算「常错」
  // v0.2 三分类蒸馏（结果驱动）
  acceptThreshold: 0.75,       // 行动成功率 ≥ 此值 → ACCEPT 正向模式
  avoidThreshold: 0.30,        // 行动成功率 ≤ 此值 → AVOID 负向模式
  minSupport: 4,               // 最小支持数：样本不够不提炼，避免凭一两次成败下结论
  generalizeMinDomains: 2,     // GENERALIZE：同一规律跨多少个领域（标签）才算跨域策略
  memoryMapSources: {
    stance: 'D:/AI/soul/stance/events.jsonl',
    people: 'D:/AI/soul/people/events.jsonl',
    creation: 'D:/AI/soul/creation/events.jsonl',
    interest: 'D:/AI/soul/interest/events.jsonl',
  },
  staleDays: 30,                 // 星图体检：多少天没提起算「快忘了」
  deliberationHub: 'D:/AI/memory/hub',
  maxProposals: 8,
}

const PROPOSALS_FILE = 'proposals.jsonl'

function safe(s) { return String(s ?? '').replace(/[^\w一-龥.\-/]{1,}|[\s]{1,}/g, '_').replace(/_+/g, '_').slice(0, 80) }
function propPath(dir) { return path.join(dir, PROPOSALS_FILE) }

function readJsonl(f) {
  try {
    return String(fs.readFileSync(f, 'utf8')).split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(x => x && typeof x === 'object')
  } catch { return [] }
}
function appendJsonl(f, o) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, JSON.stringify(o) + '\n', 'utf8') }

export function readProposals(dir) { return readJsonl(propPath(dir)).filter(p => typeof p.id === 'string') }

// ── 扫描三库，提炼提升候选 ───────────────────────────

/** 从情节记忆提炼：反复出现的教训 → 规则候选。 */
function reviewedTasks(epDir) {
  const tasks = new Map()
  for (const e of readJsonl(path.join(epDir,'episodes.jsonl'))) {
    const id = e?.taskId || e?.id
    if (typeof id !== 'string' || !id.trim()) continue
    if (e.conflict || e.verified !== true || typeof e.resultEvidence !== 'string' || !e.resultEvidence.trim() || !['success','failure'].includes(e.outcome)) {
      tasks.set(id,null); continue
    }
    if (!tasks.has(id)) tasks.set(id,e)
    else if (['action','domain','outcome','lesson'].some(k=>tasks.get(id)?.[k] !== e[k])) tasks.set(id,null)
  }
  return [...tasks.values()].filter(Boolean)
}
function scanEpisodic(epDir, cfg) {
  const eps = reviewedTasks(epDir)
  const lessonCount = new Map()
  for (const e of eps) {
    if (!e.lesson) continue
    lessonCount.set(e.lesson, (lessonCount.get(e.lesson) || 0) + 1)
  }
  const proposals = []
  for (const [lesson, n] of lessonCount) {
    if (n < cfg.recurringThreshold) continue
    proposals.push({
      target: 'rule',
      kind: 'rule',
      text: lesson,
      evidence: `情节记忆里出现 ${n} 次`,
      source: 'episodic',
    })
  }
  return proposals
}

/** 从预测反馈提炼：高准确率边 → 自画像「擅长」；常错边 → 自画像「该避开」。 */
function scanPredictions(pfDir, cfg) {
  const preds = readJsonl(path.join(pfDir, 'predictions.jsonl'))
  const outcomes = readJsonl(path.join(pfDir, 'outcomes.jsonl'))
  const byId = new Map(preds.map(p => [p.id, p]))
  const edgeStats = new Map()
  for (const o of outcomes) {
    const p = byId.get(o.predId)
    if (!p) continue
    const score = o.verdict === 'correct' ? 1 : o.verdict === 'wrong' ? 0 : 0.5
    for (const e of (p.edgesUsed || [])) {
      if (!edgeStats.has(e)) edgeStats.set(e, { hits: 0, count: 0 })
      const s = edgeStats.get(e); s.count += 1; s.hits += score
    }
  }
  const proposals = []
  for (const [edge, s] of edgeStats) {
    const acc = s.count ? s.hits / s.count : 0
    if (s.count >= cfg.recurringThreshold) {
      if (acc >= cfg.accurateEdgeThreshold) {
        proposals.push({ target: 'self-model', kind: 'strong', text: `擅长沿因果边「${edge}」推理（预测命中 ${(acc * 100).toFixed(0)}%）`, evidence: `${s.count} 次预测，命中 ${acc * 100}%`, source: 'predictfb' })
      } else if (acc <= cfg.inaccurateEdgeThreshold) {
        proposals.push({ target: 'self-model', kind: 'avoid', text: `该避开沿因果边「${edge}」推理（预测命中仅 ${(acc * 100).toFixed(0)}%）`, evidence: `${s.count} 次预测，命中 ${acc * 100}%`, source: 'predictfb' })
      }
    }
  }
  return proposals
}

/** 从校准提炼：稳定高估 → 规则「收敛把握」。 */
function scanCalibration(calDir, cfg) {
  const claims = readJsonl(path.join(calDir, 'claims.jsonl'))
  const outcomes = readJsonl(path.join(calDir, 'outcomes.jsonl'))
  const byId = new Map(claims.map(c => [c.id, c]))
  const resolved = []
  for (const o of outcomes) {
    const c = byId.get(o.claimId)
    if (!c) continue
    resolved.push({ conf: c.confidence, verdict: o.verdict })
  }
  const scored = resolved.filter(r => r.verdict !== 'unknown')
  if (scored.length < cfg.recurringThreshold) return []
  const acc = scored.filter(r => r.verdict === 'correct').length / scored.length
  const avgConf = scored.reduce((a, r) => a + r.conf, 0) / scored.length
  const bias = avgConf - acc
  if (bias > 0.15) {
    return [{ target: 'rule', kind: 'rule', text: `下判断时收敛把握（当前平均高估 ${(bias * 100).toFixed(0)} 个百分点）`, evidence: `校准 ${scored.length} 条，命中率 ${(acc * 100).toFixed(0)}%`, source: 'calibration' }]
  }
  if (bias < -0.15) {
    return [{ target: 'rule', kind: 'rule', text: `下判断时可以更果断（当前平均低估 ${(Math.abs(bias) * 100).toFixed(0)} 个百分点）`, evidence: `校准 ${scored.length} 条，命中率 ${(acc * 100).toFixed(0)}%`, source: 'calibration' }]
  }
  return []
}

/** 第四源：记忆星图体检（与 dsh-agent-memory-map health 同款判定，只读四份账本）。 */
export function scanMemoryMap(cfg) {
  const now = Date.now()
  const nodes = []
  for (const [name, file] of Object.entries(cfg.memoryMapSources || {})) {
    for (const e of readJsonl(file)) {
      if (typeof e.id === 'string') nodes.push({ ...e, _ledger: name })
    }
  }
  const stale = nodes.filter(n => n.at && (now - new Date(n.at).getTime()) / 86400000 >= (cfg.staleDays || 30))
  const overturned = nodes.filter(n =>
    (n.kind === 'reflect' && n.verdict === 'overturn') || n.kind === 'work_drop' || n.kind === 'stance')
  const contradictions = nodes.filter(n => n.kind === 'mismatch')
  const out = []
  if (stale.length >= 2) out.push({
    target: 'rule', kind: 'rule',
    text: `定期回看超过 ${cfg.staleDays || 30} 天没再提起的立场/兴趣/人物，确认是否仍成立`,
    evidence: `星图体检：${stale.length} 条快忘了，例：${stale.slice(-2).map(n => String(n.text || n.name || '').slice(0, 30)).join(' / ')}`,
    source: 'memory-map',
  })
  if (contradictions.length) out.push({
    target: 'rule', kind: 'rule',
    text: '遇到人物说法矛盾时先核对材料再下判断，不凭印象翻脸',
    evidence: `星图体检：${contradictions.length} 条矛盾，例：${contradictions.slice(-2).map(n => `${n.who || '?'}: ${String(n.text || '').slice(0, 24)}`).join(' / ')}`,
    source: 'memory-map',
  })
  if (overturned.length >= 2) out.push({
    target: 'rule', kind: 'rule',
    text: '立场被推翻或作品放下后，主动留一句为什么，别让结论悬空',
    evidence: `星图体检：${overturned.length} 条被推翻/放下，例：${overturned.slice(-2).map(n => String(n.text || n.name || '').slice(0, 30)).join(' / ')}`,
    source: 'memory-map',
  })
  return out
}

/** 第五源：审议决策的事后核对（closeCase 带 verdict 时写出）。 */
export function scanDeliberation(cfg) {
  const rows = readJsonl(path.join(String(cfg.deliberationHub || 'D:/AI/memory/hub'), 'deliberation-outcomes.jsonl'))
    .filter(r => ['correct', 'partial', 'wrong'].includes(r.verdict))
  if (rows.length < 2) return []
  const wrong = rows.filter(r => r.verdict === 'wrong').length
  if (wrong / rows.length < 0.34) return []
  return [{
    target: 'rule', kind: 'rule',
    text: '多视角自洽不等于正确：自洽的结论也留一个反例检查再定案',
    evidence: `审议核对 ${rows.length} 次，错 ${wrong} 次（${(wrong / rows.length * 100).toFixed(0)}%）`,
    source: 'deliberation',
  }]
}

/** 第六源（v0.2）：从情节记忆的**结果标签**做三分类蒸馏。
 *  对齐 V8 经验库：按「行动」聚合，算成功率，按阈值分 ACCEPT / AVOID / GENERALIZE 三档。
 *  最小支持数不够不提炼——避免凭一两次成败就下「该照做/该避开」的结论。 */
const telemetry = /调用\s*\d+\s*次工具\s*[（(]\s*fail/i
const eligible = p => !p.accepted && !telemetry.test(p.text)
export function scanOutcomes(epDir, cfg) {
  const eps = reviewedTasks(epDir)
  // 按行动聚合：action 为空或太短的跳过
  const byAction = new Map()
  for (const e of eps) {
    const act = String(e.action || '').trim()
    if (act.length < 4 || telemetry.test(act) || !['success','failure'].includes(e.outcome)) continue
    const outcome = Number(e.outcome === 'success')
    if (!byAction.has(act)) byAction.set(act, { n: 0, sum: 0, domains: new Map(), ids: new Set(), lesson: e.lesson || '' })
    const g = byAction.get(act)
    const id = e.taskId || e.id
    if (!id || g.ids.has(id)) continue
    g.ids.add(id)
    g.n += 1; g.sum += outcome
    const domain = typeof e.domain === 'string' ? e.domain.trim() : ''
    if (domain) {
      const d = g.domains.get(domain) || { n: 0, hits: 0 }
      d.n++; d.hits += outcome; g.domains.set(domain, d)
    }
    if (g.lesson.length < (e.lesson || '').length) g.lesson = e.lesson
  }
  const out = []
  for (const [act, g] of byAction) {
    if (g.n < cfg.minSupport) continue
    const rate = g.sum / g.n
    if (rate >= cfg.acceptThreshold) {
      out.push({
        target: 'rule', kind: 'accept',
        text: `正向模式：行动「${act.slice(0, 40)}」成功率 ${(rate * 100).toFixed(0)}%，同类情境优先采用`,
        evidence: `${g.n} 次情节，成功率 ${(rate * 100).toFixed(0)}%（≥ ${(cfg.acceptThreshold * 100).toFixed(0)}%）`,
        source: 'episodic-outcome',
      })
    } else if (rate <= cfg.avoidThreshold) {
      out.push({
        target: 'rule', kind: 'avoid',
        text: `负向模式：行动「${act.slice(0, 40)}」成功率仅 ${(rate * 100).toFixed(0)}%，同类情境规避这条路径`,
        evidence: `${g.n} 次情节，成功率 ${(rate * 100).toFixed(0)}%（≤ ${(cfg.avoidThreshold * 100).toFixed(0)}%）`,
        source: 'episodic-outcome',
      })
    }
    // GENERIZE：同一行动在多个领域都成立（成功率达标且跨域）
    const supported = [...g.domains].filter(([,d]) => d.n >= cfg.minSupport && d.hits / d.n >= cfg.acceptThreshold).map(([k]) => k)
    if (supported.length >= cfg.generalizeMinDomains && rate >= cfg.acceptThreshold) {
      out.push({
        target: 'rule', kind: 'generalize',
        text: `迁移候选：「${act.slice(0, 40)}」在 ${supported.length} 域达标，新领域仍需验证`,
        evidence: supported.map(k => `${k}:${g.domains.get(k).hits}/${g.domains.get(k).n}`).join('；'),
        source: 'episodic-outcome',
      })
    }
  }
  return out
}

/** 跑一次整合扫描，返回新提案（去重）。 */
export function scan(dir, cfg) {
  const existing = readProposals(dir)
  const existingTexts = new Set(existing.map(p => p.text))
  const raw = [
    ...scanEpisodic(cfg.episodicDir, cfg),
    ...scanOutcomes(cfg.episodicDir, cfg),
    ...scanPredictions(cfg.predictfbDir, cfg),
    ...scanCalibration(cfg.calibrationDir, cfg),
    ...scanMemoryMap(cfg),
    ...scanDeliberation(cfg),
  ]
  const fresh = []
  for (const r of raw) {
    if (!eligible(r) || existingTexts.has(r.text)) continue
    fresh.push({
      id: `cp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      ...r,
      at: new Date().toISOString(),
      accepted: false,
    })
  }
  return fresh
}

/** 接受提案，写入目标账本。返回落账结果。 */
export function accept(dir, cfg, proposalId) {
  const list = readProposals(dir)
  const p = list.find(x => x.id === proposalId)
  if (!p) return { ok: false, error: '没有这个提案' }
  if (p.accepted) return { ok: false, error: '这个提案已经接受过了' }
  if (!eligible(p)) return { ok: false, error: '工具计数不能作为策略证据' }
  if (p.source?.startsWith('episodic')) {
    const fresh = [...scanEpisodic(cfg.episodicDir,cfg), ...scanOutcomes(cfg.episodicDir,cfg)]
    if (!fresh.some(x=>x.source===p.source && x.text===p.text)) return {ok:false,error:'当前验收证据不足或有冲突，需重新扫描'}
  }
  let written = ''
  try {
    if (p.target === 'self-model') {
      const smFile = path.join(cfg.selfModelDir, 'selfmodel.jsonl')
      appendJsonl(smFile, {
        id: `sm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        kind: p.kind, text: p.text, evidence: `整合自 ${p.source}：${p.evidence}`, hits: 1, misses: 0,
        at: new Date().toISOString(),
      })
      written = 'self-model'
    } else if (p.target === 'rule') {
      const ledger = path.join(cfg.evolveHub, 'evolve-ledger.jsonl')
      appendJsonl(ledger, {
        id: `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        text: p.text, kind: 'cand', hits: 0, misses: 0,
        at: new Date().toISOString(), from: 'consolidate',
      })
      written = 'rule'
    }
    p.accepted = true
    p.acceptedAt = new Date().toISOString()
    fs.writeFileSync(propPath(dir), list.map(x => JSON.stringify(x)).join('\n') + '\n', 'utf8')
    return { ok: true, target: written, text: p.text }
  } catch (e) {
    return { ok: false, error: '落账失败：' + (e && e.message) }
  }
}

/** 渲染注入段：待审提案。 */
export function renderConsolidate(proposals, cfg) {
  const pending = proposals.filter(eligible)
  if (!pending.length) {
    return '【经验整合】没有待审提案 —— 情节记忆、预测反馈、校准、星图体检攒够反复确认的信号后，用 consolidate_scan 跑整合，反复确认的教训会自动长成自画像/规则候选。\n'
  }
  const KIND_LABEL = { accept: '正向ACCEPT', avoid: '负向AVOID', generalize: '跨域GENERALIZE', strong: '擅长', avoid2: '避开', rule: '规则' }
  const lines = [`【经验整合】待审提案 ${pending.length} 条（反复确认的教训，接受后长成持久知识）`]
  for (const p of pending.slice(0, cfg.maxProposals)) {
    const target = p.target === 'self-model' ? `自画像[${p.kind}]` : '规则'
    const kindTag = KIND_LABEL[p.kind] ? `[${KIND_LABEL[p.kind]}]` : ''
    lines.push(`- [${target}${kindTag}] ${p.text}（${p.evidence}）`)
  }
  const text = lines.join('\n') + '\n'
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > cfg.maxInjectBytes) return text.slice(0, cfg.maxInjectBytes) + '\n…（整合提案按预算折叠，全量在账本里）\n'
  return text
}

export const name = 'dsh-consolidate'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const dir = String(cfg.dataDir || DEFAULT_DIR)
  const log = m => { try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'consolidate.log'), `[${new Date().toISOString()}] ${m}\n`, 'utf8') } catch {} }

  log(`boot v0.2.0 dir=${dir} enabled=${cfg.enabled}`)

  const reg = (n, desc, props, req, schema, renderText, exec) => ctx.tools.register({
    name: n, description: desc,
    parameters: { type: 'object', properties: props, required: req },
    output: { schema: { type: 'object', properties: schema, required: ['ok'] }, render: renderText },
    execute: exec,
  })

  reg('consolidate_scan', '跑一次经验整合扫描：读情节记忆、预测反馈、校准、星图体检等库，把反复确认的教训、高准确率的边、稳定的偏差，以及按结果成功率分三档（ACCEPT 正向/AVOID 负向/GENERALIZE 跨域）蒸馏出的模式，提成本提升候选。去重后写入提案账本，返回新增数。', {}, [],
    { ok: { type: 'boolean' }, added: { type: 'number' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async () => {
      const fresh = scan(dir, cfg)
      for (const p of fresh) appendJsonl(propPath(dir), p)
      log(`scan +${fresh.length}`)
      return { ok: true, added: fresh.length, text: fresh.length ? `整合扫描新增 ${fresh.length} 条提案（用 consolidate_proposals 查看、consolidate_accept 落账）` : '没有新的反复确认信号，暂无新提案' }
    })

  reg('consolidate_proposals', '列出待审的整合提案（反复确认的教训，接受后长成自画像/规则）。觉得有用就用 consolidate_accept 落账。', {}, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async () => {
      const pending = readProposals(dir).filter(eligible)
      if (!pending.length) return { ok: true, text: '没有待审提案' }
      const KIND_LABEL = { accept: '正向ACCEPT', avoid: '负向AVOID', generalize: '跨域GENERALIZE' }
      const lines = pending.map(p => {
        const target = p.target === 'self-model' ? `自画像[${p.kind}]` : '规则'
        const kindTag = KIND_LABEL[p.kind] ? `[${KIND_LABEL[p.kind]}]` : ''
        return `- [${p.id}] ${target}${kindTag}：${p.text}（${p.evidence}）`
      })
      return { ok: true, text: lines.join('\n') }
    })

  reg('consolidate_accept', '接受一条整合提案并落账：id 提案 id。self-model 类写进自画像账本，rule 类写进自我迭代规则账本。落账后才算长成持久知识。', {
    id: { type: 'string' },
  }, ['id'],
    { ok: { type: 'boolean' }, target: { type: 'string' }, text: { type: 'string' }, error: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.ok ? `已落账到 ${v.target}：${v.text}` : `没落账：${v.error || ''}` }],
    async a => {
      const r = accept(dir, cfg, a.id)
      if (r.ok) log(`accept ${a.id} -> ${r.target}`)
      return r
    })

  reg('consolidate_status', '只读查看整合状态：已扫描次数、待审提案数、已落账数、各来源统计。不写入。', {}, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async () => {
      const all = readProposals(dir)
      const pending = all.filter(eligible)
      const accepted = all.filter(p => p.accepted)
      const bySource = {}
      for (const p of all) bySource[p.source] = (bySource[p.source] || 0) + 1
      const lines = [`提案 ${all.length} · 待审 ${pending.length} · 已落账 ${accepted.length}`]
      for (const [src, n] of Object.entries(bySource)) lines.push(`- 来源 ${src}：${n} 条`)
      return { ok: true, text: lines.join('\n') }
    })

  if (cfg.enabled) {
    ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
      const out = await next()
      try {
        const block = renderConsolidate(readProposals(dir), cfg)
        if (block && out && Array.isArray(out.contexts)) {
          out.contexts.push({ name: 'consolidate:self', order: cfg.order, text: block })
        }
      } catch (e) { log('assemble failed: ' + (e && e.message)) }
      return out
    })
    log('hooks registered')
  }
}

export default { name, inject, apply }
