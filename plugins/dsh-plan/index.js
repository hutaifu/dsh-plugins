/**
 * dsh-plan —— 规划引擎（2026-12-01 新建）
 *
 * 职责单一：给智能体一块**可跟踪的规划状态**。
 * 把目标分解成带状态的步骤，支持完成/阻塞/失败标记、失败后重规划，
 * 并把当前活跃计划注入提示，让它每一步都知道「现在在计划的第几步、下一步做什么」。
 *
 * 它补的是什么（对齐 AGI 能力维度里的「规划」）：
 *   现有栈里 superagent-desk 管「任务分配给谁跑」，goal 插件管「长期目标」，
 *   但没有一块管**计划本身的生命周期**——目标分解成哪几步、每步到哪了、
 *   哪步卡住了要不要重规划。模型只能靠对话记忆自己脑补计划，重启就丢。
 *   本插件就是这块「会持久化、会重规划的规划状态机」。
 *
 * v0.3（2026-12-03）加了三样东西，针对长任务的三个具体失败模式：
 *   ① 目标锚（doneWhen 完成判据 + 不做什么）→ 防「把半成品说成干完了」
 *   ② 决策账本（plan_decide）→ 防「忘了自己前面拍过什么板」
 *   ③ 漂移读数（步骤/说明 与锚的词汇重合度）→ 防「悄悄偏离目标」
 *   三条都是**提示层**的提醒，不做真假判定——判据是否满足仍要证据（见 claim-gate）。
 *
 * 设计要点：
 *   ✓ 计划 = 目标 + 步骤数组，每步带状态：pending / active / done / blocked / failed
 *   ✓ 失败/阻塞 ⇒ 可以开一条**重规划**记录（不删原计划，追加版本，可回看）
 *   ✓ 只增不删：计划与重规划都写 jsonl，历史可追溯
 *   ✓ 注入只放**活跃计划**的当前进度（有预算），不让提示被计划列表淹没
 *   ✗ 不替模型拆目标、不改别家账本、不碰会话。
 */
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_DIR = 'D:/AI/soul/plan'

const DEFAULTS = {
  dataDir: DEFAULT_DIR,
  enabled: true,
  maxInjectBytes: 1200,
  order: 143,
  maxActivePlans: 2,     // 注入最多摆几个活跃计划
  maxStepsInject: 8,     // 每个计划最多摆几步进度
  maxSteps: 60,          // 一个计划最多几步
  episodicDir: 'D:/AI/soul/episodic', // v0.2 失败步骤的情节经验落点
  maxDecisionsInject: 5,   // v0.3 注入最多摆几条仍生效的决策
  driftLow: 0.08,          // v0.3 与锚的词汇重合度低于此 ⇒ 提示可能漂移
  driftSteps: 3,           // v0.3 连续几步低重合才报警，单步不算
}

const PLANS_FILE = 'plans.jsonl'
const REVISIONS_FILE = 'revisions.jsonl'

function safe(s) { return String(s ?? '').replace(/[^\w一-龥.\-/]{1,}|[\s]{1,}/g, '_').replace(/_+/g, '_').slice(0, 80) }
function plansPath(dir) { return path.join(dir, PLANS_FILE) }

function readJsonl(f) {
  try {
    return String(fs.readFileSync(f, 'utf8')).split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(x => x && typeof x === 'object')
  } catch { return [] }
}
function appendJsonl(f, o) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, JSON.stringify(o) + '\n', 'utf8') }

/** 与 dsh-workspace 同一套切词：连续汉字串与英数串，长度 >= 2。 */
function termsOf(s) { return String(s || '').match(/[一-龥]{2,}|[a-zA-Z0-9_]{2,}/g) || [] }

/** 目标锚 = 目标 + 完成判据 + 不做什么，三样合起来才够定住方向。 */
function anchorText(plan) {
  const a = plan && plan.anchor
  return [plan && plan.goal, a && a.doneWhen, a && Array.isArray(a.outOfScope) ? a.outOfScope.join(' ') : ''].filter(Boolean).join(' ')
}

/** 一段文本对目标锚的重合度 0~1；锚为空返回 null（无从判漂移）。 */
export function driftOf(plan, text) {
  const at = [...new Set(termsOf(anchorText(plan)).map(t => t.toLowerCase()))]
  if (!at.length) return null
  const tt = new Set(termsOf(text).map(t => t.toLowerCase()))
  const hit = at.filter(t => tt.has(t)).length
  return hit / at.length
}

/** 把计划整体回写（只改内存里的这一条，其余原样）。 */
function writePlans(dir, plans) { fs.writeFileSync(plansPath(dir), plans.map(p => JSON.stringify(p)).join('\n') + '\n', 'utf8') }

/** v0.3 · 记一条拍板：绑定中的决策会在注入里重现，防「忘了自己前面说过要做 X」。 */
export function addDecision(dir, planId, text, binds, note) {
  const plans = readPlans(dir)
  const plan = plans.find(p => p.id === planId)
  if (!plan || !String(text || '').trim()) return null
  const d = {
    id: `de-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
    text: String(text).trim().slice(0, 200),
    note: String(note || '').slice(0, 120),
    binds: binds !== false,
    at: new Date().toISOString(),
  }
  if (!Array.isArray(plan.decisions)) plan.decisions = []
  plan.decisions.push(d)
  if (plan.decisions.length > 40) plan.decisions = plan.decisions.slice(-40)
  plan.updatedAt = d.at
  writePlans(dir, plans)
  return d
}

/** v0.3 · 解除一条决策的绑定（不删记录）。 */
export function releaseDecision(dir, planId, decisionId, note) {
  const plans = readPlans(dir)
  const plan = plans.find(p => p.id === planId)
  if (!plan) return null
  const d = (plan.decisions || []).find(x => x.id === decisionId)
  if (!d) return null
  d.binds = false
  d.releasedAt = new Date().toISOString()
  if (note) d.note = String(note).slice(0, 120)
  plan.updatedAt = d.releasedAt
  writePlans(dir, plans)
  return d
}

/** v0.2 · 失败/卡住的步骤自动留一条情节经验（只追加，不改原计划）。 */
export function appendFailureEpisode(dir, cfg, plan, stepIndex, status, note) {
  try {
    const f = path.join(String((cfg && cfg.episodicDir) || 'D:/AI/soul/episodic'), 'episodes.jsonl')
    const e = {
      id: `ep-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      situation: `计划「${plan.goal}」第 ${stepIndex + 1} 步：${plan.steps[stepIndex].text}`,
      action: '按计划执行该步骤',
      outcome: 'failure',
      lesson: String(note || '').slice(0, 300) || `步骤标记 ${status}，下次需重新规划或换做法`,
      tags: ['plan', 'failure', safe(status)],
      at: new Date().toISOString(),
    }
    appendJsonl(f, e)
    return e
  } catch { return null }
}

export function readPlans(dir) {
  return readJsonl(plansPath(dir)).filter(p => typeof p.id === 'string' && Array.isArray(p.steps))
}

/** 建一个计划：目标 + 步骤数组，全部初始 pending，第一步置 active。
 *  anchor 可选：{ doneWhen, outOfScope:[...] } —— 完成判据与不做项，用来定住方向。 */
export function createPlan(dir, goal, steps, note, anchor) {
  const list = (Array.isArray(steps) ? steps : []).slice(0, DEFAULTS.maxSteps)
    .map(s => String(s).trim().slice(0, 200)).filter(Boolean)
  if (!goal || !list.length) return null
  const id = `pl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const an = anchor && typeof anchor === 'object' ? anchor : {}
  const plan = {
    id,
    goal: String(goal).trim().slice(0, 200),
    anchor: {
      doneWhen: String(an.doneWhen || '').trim().slice(0, 200),
      outOfScope: (Array.isArray(an.outOfScope) ? an.outOfScope : []).map(s => String(s).trim().slice(0, 80)).filter(Boolean).slice(0, 8),
    },
    steps: list.map((s, i) => ({ text: s, status: i === 0 ? 'active' : 'pending', note: '', at: '', drift: null })),
    note: String(note || '').slice(0, 200),
    decisions: [],
    driftStreak: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: 'active',   // active | done | abandoned
    revision: 1,
  }
  appendJsonl(plansPath(dir), plan)
  return plan
}

/** 更新某一步的状态。返回更新后的计划（附 v0.3 的漂移读数与无证据收线提示）。 */
export function updateStep(dir, planId, stepIndex, status, note, cfg) {
  const c = { ...DEFAULTS, ...(cfg || {}) }
  const plans = readPlans(dir)
  const plan = plans.find(p => p.id === planId)
  if (!plan) return null
  const st = ['pending', 'active', 'done', 'blocked', 'failed'].includes(status) ? status : null
  if (st === null || stepIndex < 0 || stepIndex >= plan.steps.length) return null
  plan.steps[stepIndex].status = st
  plan.steps[stepIndex].note = String(note || '').slice(0, 200)
  plan.steps[stepIndex].at = new Date().toISOString()
  if (st === 'failed' || st === 'blocked') appendFailureEpisode(dir, c, plan, stepIndex, st, note)
  // v0.3 · 漂移读数：这一步在做/说了什么，跟目标锚还重合多少
  if (st === 'done' || st === 'active' || st === 'failed' || st === 'blocked') {
    const d = driftOf(plan, `${plan.steps[stepIndex].text} ${plan.steps[stepIndex].note}`)
    plan.steps[stepIndex].drift = d
    if (d !== null) plan.driftStreak = d < c.driftLow ? (plan.driftStreak || 0) + 1 : 0
  }
  // v0.3 · 收线没写依据 ⇒ 标出来，让注入里能看到「这步是凭感觉 done 的」
  plan.steps[stepIndex].evidenceless = st === 'done' && !String(note || '').trim()
  const allDone = plan.steps.every(s => s.status === 'done')
  if (allDone) plan.status = 'done'
  plan.updatedAt = new Date().toISOString()
  fs.writeFileSync(plansPath(dir), plans.map(p => JSON.stringify(p)).join('\n') + '\n', 'utf8')
  return plan
}

/** 重规划：不删原计划，追加一条 revision 记录，记录新步骤与原因。
 *  ★ v0.3 修正：改版本履历写进 revisions.jsonl。原先它 append 进 plans.jsonl，
 *    而 readPlans 会把没有 steps 的行滤掉、下一次整体回写就把履历抹了——
 *    「只增不删」当时是假的。 */
export function replan(dir, planId, reason, newSteps) {
  const plans = readPlans(dir)
  const plan = plans.find(p => p.id === planId)
  if (!plan) return null
  const list = (Array.isArray(newSteps) ? newSteps : []).slice(0, DEFAULTS.maxSteps)
    .map(s => String(s).trim().slice(0, 200)).filter(Boolean)
  if (!list.length) return null
  const before = plan.steps.map(s => s.text)
  plan.steps = list.map((s, i) => ({ text: s, status: i === 0 ? 'active' : 'pending', note: '', at: '', drift: null }))
  plan.revision += 1
  plan.status = 'active'
  plan.driftStreak = 0
  plan.updatedAt = new Date().toISOString()
  appendJsonl(path.join(dir, REVISIONS_FILE), {
    id: planId, revision: plan.revision, at: plan.updatedAt,
    reason: String(reason || '').slice(0, 200),
    dropped: before.filter(t => !list.includes(t)).slice(0, 6),
    added: list.filter(t => !before.includes(t)).slice(0, 6),
  })
  fs.writeFileSync(plansPath(dir), plans.map(p => JSON.stringify(p)).join('\n') + '\n', 'utf8')
  return plan
}

/** 放弃计划（只改状态，不删记录）。 */
export function abandonPlan(dir, planId, reason) {
  const plans = readPlans(dir)
  const plan = plans.find(p => p.id === planId)
  if (!plan) return null
  plan.status = 'abandoned'
  plan.updatedAt = new Date().toISOString()
  fs.writeFileSync(plansPath(dir), plans.map(p => JSON.stringify(p)).join('\n') + '\n', 'utf8')
  return plan
}

const STATUS_ICON = { pending: '○', active: '▶', done: '✅', blocked: '⛔', failed: '❌' }

/** 渲染注入段：活跃计划的当前进度 + 目标锚 + 仍生效的拍板 + 漂移读数。 */
export function renderPlans(plans, cfg, query = null) {
  const c = { ...DEFAULTS, ...(cfg || {}) }
  const active = plans.filter(p => p.status === 'active')
  if (!active.length) return ''
  const lines = ['【规划·当前计划】']
  for (const p of active.slice(0, c.maxActivePlans)) {
    const done = p.steps.filter(s => s.status === 'done').length
    lines.push(`- ${p.goal}（第 ${p.revision} 版 · ${done}/${p.steps.length} 步完成）`)
    const a = p.anchor || {}
    if (a.doneWhen) lines.push(`    判据：${a.doneWhen}`)
    if (Array.isArray(a.outOfScope) && a.outOfScope.length) lines.push(`    不做：${a.outOfScope.join('、')}`)
    const binding = (Array.isArray(p.decisions) ? p.decisions : []).filter(d => d.binds && d.text)
    for (const d of binding.slice(-c.maxDecisionsInject)) lines.push(`    ◆ 已拍板：${d.text}`)
    if (query !== null && Date.now()-Date.parse(p.updatedAt)>86400000) {
      const q=String(query).toLowerCase()
      const body=[p.goal,p.id,a.doneWhen,...p.steps.map(s=>s.text)].join(' ').toLowerCase()
      const related=/计划|继续|进度|plan_status/.test(q) || Array.from(q.matchAll(/([a-z0-9_-]{3,})|(?=([\u4e00-\u9fff]{2}))/g)).some(m=>body.includes(m[1]||m[2]))
      if (!related) { lines.push(`    步骤见 plan_status：${p.id}`); continue }
    }
    const shown = p.steps.slice(0, c.maxStepsInject)
    for (const s of shown) {
      const note = s.note ? `（${s.note.slice(0, 30)}）` : (s.status === 'done' ? '（无依据收线）' : '')
      lines.push(`    ${STATUS_ICON[s.status] || '○'} ${s.text}${note}`)
    }
    if (p.steps.length > shown.length) lines.push(`    …（另有 ${p.steps.length - shown.length} 步）`)
    if ((p.driftStreak || 0) >= c.driftSteps) {
      lines.push(`    ⚠ 连着 ${p.driftStreak} 步跟目标锚对不上词 —— 要么在做别的事，要么锚写窄了；先确认再继续。`)
    }
  }
  lines.push('（计划判据是否真满足仍要证据，本段只提醒方向，不替你收线）')
  // 按字节硬截：中文一字 3 字节，切字符会超预算
  let text = lines.join('\n') + '\n'
  const max = c.maxInjectBytes
  while (Buffer.byteLength(text, 'utf8') > max && lines.length > 2) {
    lines.splice(-2, 1)   // 先丢步骤行，保住标题与尾注
    text = lines.join('\n') + '\n'
  }
  while (Buffer.byteLength(text, 'utf8') > max && text.length > 1) text = text.slice(0, -8)
  return text
}

export const name = 'dsh-plan'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const dir = String(cfg.dataDir || DEFAULT_DIR)
  const log = m => { try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'plan.log'), `[${new Date().toISOString()}] ${m}\n`, 'utf8') } catch {} }

  log(`boot v0.3.0 dir=${dir} enabled=${cfg.enabled}`)

  const reg = (n, desc, props, req, schema, renderText, exec) => ctx.tools.register({
    name: n, description: desc,
    parameters: { type: 'object', properties: props, required: req },
    output: { schema: { type: 'object', properties: schema, required: ['ok'] }, render: renderText },
    execute: exec,
  })

  reg('plan_create', '建一个可跟踪的计划：goal 目标、steps 步骤数组、doneWhen 完成判据（怎样才算真做完，可验证的一句话）、out_of_scope 明确不做项。第一步自动置为进行中，其余待办。接到需要多步完成的目标时用它拆解，之后用 plan_step 推进。', {
    goal: { type: 'string' }, steps: { type: 'array', items: { type: 'string' } }, note: { type: 'string' },
    doneWhen: { type: 'string' }, out_of_scope: { type: 'array', items: { type: 'string' } },
  }, ['goal', 'steps'],
    { ok: { type: 'boolean' }, id: { type: 'string' }, steps: { type: 'number' } },
    (_a, v) => [{ type: 'text', text: v.ok ? `建了计划 ${v.id}（${v.steps} 步）` : '没建成（目标或步骤为空）' }],
    async a => {
      const p = createPlan(dir, a.goal, a.steps, a.note, { doneWhen: a.doneWhen, outOfScope: a.out_of_scope })
      if (p) log(`plan ${p.id} ${p.steps.length}步 anchor=${p.anchor.doneWhen ? '有' : '无'}`)
      return p ? { ok: true, id: p.id, steps: p.steps.length } : { ok: false, id: '', steps: 0 }
    })

  reg('plan_step', '更新计划某一步的状态：plan_id 计划 id、index 步骤序号（从 0 起）、status 状态（pending/active/done/blocked/failed）、note 依据/说明（标 done 时尽量写清凭什么，空着会被记成「无依据收线」）。推进计划或标记卡点用它。', {
    plan_id: { type: 'string' }, index: { type: 'number' }, status: { type: 'string' }, note: { type: 'string' },
  }, ['plan_id', 'index', 'status'],
    { ok: { type: 'boolean' }, text: { type: 'string' }, drift: { type: 'number' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const idx = Math.floor(Number(a.index) || 0)
      const p = updateStep(dir, a.plan_id, idx, a.status, a.note, cfg)
      if (!p) return { ok: false, text: '没更新（计划或步骤不存在）', drift: 0 }
      const s = p.steps[idx]
      const extra = []
      if (s.evidenceless) extra.push('这步没写依据就收线了')
      if ((p.driftStreak || 0) >= cfg.driftSteps) extra.push(`连着 ${p.driftStreak} 步和目标锚对不上词`)
      log(`step ${a.plan_id}#${idx}=${a.status} drift=${s.drift === null ? '—' : s.drift.toFixed(2)}`)
      return { ok: true, text: `计划 ${p.id} 第 ${idx + 1} 步 → ${a.status}${extra.length ? '（' + extra.join('；') + '）' : ''}`, drift: s.drift === null ? 0 : s.drift }
    })

  reg('plan_decide', '把中途拍下的板记进计划：plan_id、text 决定了什么、because 为什么（可选）、binds 是否仍然约束后续（默认 true）。之后用 plan_release 解除。用途是长任务里不把早先的承诺弄丢。', {
    plan_id: { type: 'string' }, text: { type: 'string' }, because: { type: 'string' }, binds: { type: 'boolean' },
  }, ['plan_id', 'text'],
    { ok: { type: 'boolean' }, id: { type: 'string' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const d = addDecision(dir, a.plan_id, a.text, a.binds, a.because)
      if (!d) return { ok: false, id: '', text: '没记成（计划不存在或内容为空）' }
      log(`decide ${a.plan_id} ${d.id}`)
      return { ok: true, id: d.id, text: `记下决策 ${d.id}${d.binds ? '（仍约束后续）' : '（仅存档）'}` }
    })

  reg('plan_release', '解除一条决策的约束（不删记录）：plan_id、decision_id、note 为什么作废。', {
    plan_id: { type: 'string' }, decision_id: { type: 'string' }, note: { type: 'string' },
  }, ['plan_id', 'decision_id'],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const d = releaseDecision(dir, a.plan_id, a.decision_id, a.note)
      if (!d) return { ok: false, text: '没找到那条决策' }
      log(`release ${a.plan_id} ${d.id}`)
      return { ok: true, text: `决策 ${d.id} 不再约束后续` }
    })

  reg('plan_replan', '失败或卡住时重规划：plan_id 计划 id、reason 原因、new_steps 新步骤数组。不删原计划，追加版本号，原记录保留可回看。', {
    plan_id: { type: 'string' }, reason: { type: 'string' }, new_steps: { type: 'array', items: { type: 'string' } },
  }, ['plan_id', 'new_steps'],
    { ok: { type: 'boolean' }, revision: { type: 'number' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const p = replan(dir, a.plan_id, a.reason, a.new_steps)
      if (!p) return { ok: false, revision: 0, text: '没重规划（计划不存在或新步骤为空）' }
      log(`replan ${p.id} v${p.revision}`)
      return { ok: true, revision: p.revision, text: `计划 ${p.id} 重规划到第 ${p.revision} 版（${p.steps.length} 步）` }
    })

  reg('plan_status', '查看计划状态：带 plan_id 看一个，不带列出全部（含已完成/已放弃）。只读。', {
    plan_id: { type: 'string' },
  }, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      let plans = readPlans(dir)
      if (a.plan_id) plans = plans.filter(p => p.id === a.plan_id)
      if (!plans.length) return { ok: true, text: '没有计划记录' }
      const lines = plans.map(p => {
        const done = p.steps.filter(s => s.status === 'done').length
        const dec = (Array.isArray(p.decisions) ? p.decisions : []).filter(d => d.binds).length
        const noEv = p.steps.filter(s => s.evidenceless).length
        const bits = [`- [${p.status}] ${p.goal}（v${p.revision} · ${done}/${p.steps.length}）`]
        if (dec) bits.push(`约束中决策 ${dec}`)
        if (noEv) bits.push(`${noEv} 步无依据收线`)
        if ((p.driftStreak || 0) >= cfg.driftSteps) bits.push(`漂移连续 ${p.driftStreak} 步`)
        const detail = [bits.join(' · ') + ` · ${p.id}`]
        if (a.plan_id) {
          if (p.anchor?.doneWhen) detail.push(`判据：${p.anchor.doneWhen}`)
          if (p.anchor?.outOfScope?.length) detail.push(`不做：${p.anchor.outOfScope.join('、')}`)
          for (const d of p.decisions || []) if (d.binds) detail.push(`约束：${d.text}`)
          p.steps.forEach((s,i)=>detail.push(`${i}. [${s.status}] ${s.text}${s.note ? ' — '+s.note : ''}`))
        }
        return detail.join('\n')
      })
      return { ok: true, text: lines.join('\n') }
    })

  reg('plan_abandon', '放弃一个计划（只改状态，不删记录）：plan_id 计划 id、reason 原因。', {
    plan_id: { type: 'string' }, reason: { type: 'string' },
  }, ['plan_id'],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const p = abandonPlan(dir, a.plan_id, a.reason)
      if (!p) return { ok: false, text: '没放弃（计划不存在）' }
      log(`abandon ${p.id}`)
      return { ok: true, text: `计划 ${p.id} 已放弃` }
    })

  if (cfg.enabled) {
    ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
      const out = await next()
      try {
        const msg = assembly?.messages?.findLast?.(m=>m.role==='user') ?? aCtx?.messages?.findLast?.(m=>m.role==='user')
        const query = Array.isArray(msg?.content) ? msg.content.map(b=>b.text||'').join(' ') : msg?.content || ''
        const block = renderPlans(readPlans(dir), cfg, query)
        if (block && out && Array.isArray(out.contexts)) {
          out.contexts.push({ name: 'plan:self', order: cfg.order, text: block })
        }
      } catch (e) { log('assemble failed: ' + (e && e.message)) }
      return out
    })
    log('hooks registered')
  }
}

export default { name, inject, apply }
