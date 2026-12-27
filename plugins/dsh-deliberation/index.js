/**
 * dsh-deliberation —— 多路径审议与自洽（2026-12-01 新建）
 *
 * 职责单一：给关键判断做**多视角推理 + 一致性检验**。
 * 同一个问题，让多个独立视角各自推理、各自下结论，然后看结论是否一致——
 * 一致（自洽）才当定案，不一致就暴露分歧、要求补证或降级为「未定案」。
 *
 * 它补的是什么（对齐 AGI 能力维度里的「推理」）：
 *   现有栈有世界模型（因果图）能推演，但那是**单条因果链**的推理。
 *   真正的稳健推理要**多路独立验证**：一条路径走通不算数，多路一致才算。
 *   没有这块，模型容易「一条思路走到底、自我确认」，把单一偏见当结论。
 *   本插件就是这套「多视角审议 + 自洽度检验」的底座。
 *
 * 设计要点：
 *   ✓ 一个 case = 一个问题 + 多条 voice（独立视角），每条 voice 带立场/结论/把握
 *   ✓ 自洽度 = 各视角立场与多数立场的一致比例；不足最低视角数不算定案
 *   ✓ 分歧显式暴露：不一致时列出各视角立场，不替模型掩盖
 *   ✓ 只增不删：case 与 voice 都写 jsonl，历史可追溯
 *   ✗ 不替模型推理、不改别家账本、不碰会话。
 */
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_DIR = 'D:/AI/soul/deliberation'

const DEFAULTS = {
  dataDir: DEFAULT_DIR,
  enabled: true,
  maxInjectBytes: 1000,
  order: 144,
  minVoicesForConsensus: 2,  // 至少几条独立视角才谈自洽
  maxVoices: 8,              // 一个 case 最多几条视角
  outcomesHub: 'D:/AI/memory/hub', // v0.2 决定核对账本目录
}

const CASES_FILE = 'cases.jsonl'

// 立场归一：把不同说法映射到统一判定，便于算一致
const STANCE_NORM = {
  agree: ['同意', '支持', '赞成', '成立', 'agree', 'yes', '支持成立'],
  oppose: ['反对', '不成立', '否决', '反对成立', 'oppose', 'no', '不成立'],
  conditional: ['有条件', '视情况', '需补充', 'conditional', '有条件同意', '存疑'],
}

function normStance(s) {
  const t = String(s || '').trim().toLowerCase()
  for (const [k, arr] of Object.entries(STANCE_NORM)) {
    if (arr.some(x => t.includes(x.toLowerCase()))) return k
  }
  return 'other'
}

function safe(s) { return String(s ?? '').replace(/[^\w一-龥.\-/]{1,}|[\s]{1,}/g, '_').replace(/_+/g, '_').slice(0, 80) }
function casesPath(dir) { return path.join(dir, CASES_FILE) }

function readJsonl(f) {
  try {
    return String(fs.readFileSync(f, 'utf8')).split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(x => x && typeof x === 'object')
  } catch { return [] }
}
function appendJsonl(f, o) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, JSON.stringify(o) + '\n', 'utf8') }

export function readCases(dir) {
  return readJsonl(casesPath(dir)).filter(c => typeof c.id === 'string' && Array.isArray(c.voices))
}

export function openCase(dir, question, note) {
  const id = `dl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const case_ = {
    id,
    question: String(question || '').trim().slice(0, 200),
    voices: [],
    note: String(note || '').slice(0, 200),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: 'open',   // open | closed
    decision: '',
  }
  if (!case_.question) return null
  appendJsonl(casesPath(dir), case_)
  return case_
}

export function addVoice(dir, caseId, perspective, stance, conclusion, confidence) {
  const cases = readCases(dir)
  const c = cases.find(x => x.id === caseId)
  if (!c) return null
  if (c.voices.length >= DEFAULTS.maxVoices) return { ok: false, error: '视角数已达上限' }
  const v = {
    id: `v-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    perspective: String(perspective || '').slice(0, 120),
    stance: String(stance || '').slice(0, 40),
    normStance: normStance(stance),
    conclusion: String(conclusion || '').slice(0, 400),
    confidence: Math.max(0, Math.min(1, Number(confidence) || 0.5)),
    at: new Date().toISOString(),
  }
  c.voices.push(v)
  c.updatedAt = new Date().toISOString()
  fs.writeFileSync(casesPath(dir), cases.map(x => JSON.stringify(x)).join('\n') + '\n', 'utf8')
  return v
}

/** 算自洽度：各视角立场与多数立场的一致比例。 */
export function selfConsistency(voices) {
  if (!voices.length) return { voices: 0, agreement: null, majority: 'other', verdict: 'no-voice' }
  const counts = new Map()
  for (const v of voices) {
    const k = v.normStance || 'other'
    counts.set(k, (counts.get(k) || 0) + 1)
  }
  let majority = 'other', max = 0
  for (const [k, n] of counts) if (n > max) { max = n; majority = k }
  const agree = voices.filter(v => (v.normStance || 'other') === majority).length
  const agreement = voices.length ? agree / voices.length : null
  let verdict = 'insufficient'
  if (voices.length >= DEFAULTS.minVoicesForConsensus) {
    verdict = agreement >= 0.8 ? 'consensus' : (agreement >= 0.5 ? 'split' : 'conflict')
  }
  return { voices: voices.length, agreement, majority, verdict }
}

export function closeCase(dir, caseId, decision, verdict, hub) {
  const cases = readCases(dir)
  const c = cases.find(x => x.id === caseId)
  if (!c) return null
  c.status = 'closed'
  c.decision = String(decision || '').slice(0, 400)
  c.updatedAt = new Date().toISOString()
  fs.writeFileSync(casesPath(dir), cases.map(x => JSON.stringify(x)).join('\n') + '\n', 'utf8')
  if (['correct', 'partial', 'wrong'].includes(verdict)) {
    try {
      const f = path.join(String(hub || DEFAULTS.outcomesHub), 'deliberation-outcomes.jsonl')
      fs.mkdirSync(path.dirname(f), { recursive: true })
      fs.appendFileSync(f, JSON.stringify({ caseId, decision: c.decision, verdict, selfConsistency: selfConsistency(c.voices).agreement, at: c.updatedAt }) + '\n', 'utf8')
    } catch {}
  }
  return c
}

const VERDICT_LABEL = { consensus: '自洽', split: '有分歧', conflict: '冲突', insufficient: '视角不足', 'no-voice': '无视角' }

/** 渲染注入段：最近一个 open case 的自洽度。 */
export function renderDeliberation(cases, cfg) {
  const open = cases.filter(c => c.status === 'open')
  if (!open.length) return '【审议】当前没有进行中的审议 —— 对关键判断拿不准时，用 delib_open 开一个 case，让多个独立视角各自下结论，看是否自洽再定案。\n'
  const lines = ['【审议·进行中】']
  for (const c of open.slice(0, 2)) {
    const sc = selfConsistency(c.voices)
    lines.push(`- ${c.question}`)
    lines.push(`  视角 ${sc.voices} 条 · 自洽度 ${sc.agreement !== null ? (sc.agreement * 100).toFixed(0) + '%' : '—'} · 判定：${VERDICT_LABEL[sc.verdict]}`)
    for (const v of c.voices.slice(-4)) {
      lines.push(`    · [${v.perspective}] ${v.stance}（把握 ${(v.confidence * 100).toFixed(0)}%）`)
    }
  }
  const text = lines.join('\n') + '\n'
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > cfg.maxInjectBytes) return text.slice(0, cfg.maxInjectBytes) + '\n…（审议按预算折叠，全量在 case 账本里）\n'
  return text
}

export const name = 'dsh-deliberation'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const dir = String(cfg.dataDir || DEFAULT_DIR)
  const log = m => { try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'delib.log'), `[${new Date().toISOString()}] ${m}\n`, 'utf8') } catch {} }

  log(`boot v0.1.0 dir=${dir} enabled=${cfg.enabled}`)

  const reg = (n, desc, props, req, schema, renderText, exec) => ctx.tools.register({
    name: n, description: desc,
    parameters: { type: 'object', properties: props, required: req },
    output: { schema: { type: 'object', properties: schema, required: ['ok'] }, render: renderText },
    execute: exec,
  })

  reg('delib_open', '对一个关键判断开一个审议 case：question 问题。之后用 delib_voice 让多个独立视角各自下结论，看是否自洽。', {
    question: { type: 'string' }, note: { type: 'string' },
  }, ['question'],
    { ok: { type: 'boolean' }, id: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.ok ? `开了审议 ${v.id}` : '没开成（问题为空）' }],
    async a => { const c = openCase(dir, a.question, a.note); if (c) log(`open ${c.id}`); return c ? { ok: true, id: c.id } : { ok: false, id: '' } })

  reg('delib_voice', '给审议 case 记录一条独立视角的推理结论：case_id、perspective 视角（如"乐观方/悲观方/工程方"）、stance 立场（同意/反对/有条件）、conclusion 结论、confidence 把握 0~1。多条视角各自独立记录，不要互相看。', {
    case_id: { type: 'string' }, perspective: { type: 'string' }, stance: { type: 'string' },
    conclusion: { type: 'string' }, confidence: { type: 'number' },
  }, ['case_id', 'perspective', 'stance'],
    { ok: { type: 'boolean' }, id: { type: 'string' }, error: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.ok ? `记下视角 ${v.id}` : `没记成：${v.error || ''}` }],
    async a => { const v = addVoice(dir, a.case_id, a.perspective, a.stance, a.conclusion, a.confidence); if (v && v.ok === false) return { ok: false, id: '', error: v.error }; if (v) log(`voice ${v.id} ${a.case_id}`); return v ? { ok: true, id: v.id } : { ok: false, id: '', error: 'case 不存在' } })

  reg('delib_status', '查看一个审议 case 的自洽度：case_id 可选，不带列出全部。显示各视角立场、多数立场、自洽比例与判定（自洽/有分歧/冲突/视角不足）。只读。', {
    case_id: { type: 'string' },
  }, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      let cases = readCases(dir)
      if (a.case_id) cases = cases.filter(c => c.id === a.case_id)
      if (!cases.length) return { ok: true, text: '没有审议记录' }
      const lines = cases.map(c => {
        const sc = selfConsistency(c.voices)
        const voices = c.voices.map(v => `[${v.perspective}·${v.stance}]`).join(' ')
        return `- ${c.question}（${c.status}）\n  自洽度 ${sc.agreement !== null ? (sc.agreement * 100).toFixed(0) + '%' : '—'} · ${VERDICT_LABEL[sc.verdict]}\n  视角：${voices || '（无）'}`
      })
      return { ok: true, text: lines.join('\n') }
    })

  reg('delib_close', '关闭一个审议 case 并记下最终决定：case_id、decision 决定。关闭后不再计入进行中。', {
    case_id: { type: 'string' }, decision: { type: 'string' }, verdict: { type: 'string' },
  }, ['case_id'],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const c = closeCase(dir, a.case_id, a.decision, a.verdict, cfg.outcomesHub)
      if (!c) return { ok: false, text: '没关闭（case 不存在）' }
      log(`close ${c.id}`)
      return { ok: true, text: `审议 ${c.id} 已关闭，决定：${String(a.decision || '').slice(0, 60)}` }
    })

  if (cfg.enabled) {
    ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
      const out = await next()
      try {
        const block = renderDeliberation(readCases(dir), cfg)
        if (block && out && Array.isArray(out.contexts)) {
          out.contexts.push({ name: 'deliberation:self', order: cfg.order, text: block })
        }
      } catch (e) { log('assemble failed: ' + (e && e.message)) }
      return out
    })
    log('hooks registered')
  }
}

export default { name, inject, apply }
