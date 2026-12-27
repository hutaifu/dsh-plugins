/**
 * dsh-agent-life —— 她自己的节奏（把立场/兴趣/创作接成一条主动闭环）
 *
 * 两档自动化：
 *   ① 注入段（默认开）：明确告诉她这些是她自己的事，不用等主人说。
 *   ② 自动接力（autoNudge=true 开）：回合结束边界判断她是否给自己定了节奏，
 *      没定就把选题主动 steer 给她，触发下一轮自己想。严格闸门防骚扰。
 *      ★ 消息对象自己造（带 id + producer-owned source.kind），照《插件开发约定》第一条。
 */
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_DIR = 'D:/AI/soul/life'
const EVENTS_FILE = 'events.jsonl'
const DEFAULTS = {
  dataDir: DEFAULT_DIR,
  enabled: true,
  maxInjectBytes: 1900,
  order: 138,
  stanceFile: 'D:/AI/soul/stance/events.jsonl',
  interestFile: 'D:/AI/soul/interest/events.jsonl',
  creationFile: 'D:/AI/soul/creation/events.jsonl',
  maxTopics: 4,
  autoNudge: false,
  gapMinutes: 120,
  perDay: 3,
  quietFrom: 23, quietTo: 8,
  rejectedCooldownMin: 720,
}
const OPS = ['plan', 'review', 'log']

function readJsonl(f) {
  try { return String(fs.readFileSync(f, 'utf8')).split('\n').filter(Boolean)
    .map(l => { try { return JSON.parse(l) } catch { return null } })
    .filter(x => x && typeof x === 'object') } catch { return [] }
}
export function readEvents(dir) {
  return readJsonl(path.join(dir, EVENTS_FILE)).filter(e => typeof e.id === 'string' && OPS.includes(e.kind))
}
export function appendEvent(dir, ev) {
  fs.mkdirSync(dir, { recursive: true })
  const e = { id: ev.id || `l-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    kind: ev.kind, at: new Date().toISOString() }
  if (ev.text) e.text = String(ev.text).slice(0, 1000)
  if (ev.until) e.until = String(ev.until).slice(0, 60)
  fs.appendFileSync(path.join(dir, EVENTS_FILE), JSON.stringify(e) + '\n', 'utf8')
  return e
}
export function currentPlan(events, now = Date.now()) {
  const last = [...events].reverse().find(e => e.kind === 'plan')
  if (!last) return null
  const t = last.until ? Date.parse(last.until) : NaN
  return { ...last, overdue: Number.isFinite(t) ? now > t : false,
    hoursLeft: Number.isFinite(t) ? Math.max(0, Math.round((t - now) / 3600000)) : null }
}
export function hotInterests(file, cfg, now = Date.now()) {
  const m = new Map()
  for (const e of readJsonl(file)) {
    if (typeof e.topic !== 'string') continue
    if (!m.has(e.topic)) m.set(e.topic, { topic: e.topic, score: 0, lastAt: null })
    const t = m.get(e.topic)
    if (e.at && (!t.lastAt || e.at > t.lastAt)) t.lastAt = e.at
    if (e.op === 'add' || e.op === 'feed') t.score += 1
    else if (e.op === 'cool') t.score -= 2
  }
  return [...m.values()].filter(t => t.lastAt && (now - Date.parse(t.lastAt)) / 86400000 <= 14 && t.score > 0)
    .sort((a, b) => b.score - a.score)
}
export function recentStances(file, cfg) {
  return readJsonl(file).filter(e => ['judge', 'stance', 'review'].includes(e.kind))
    .slice(-2).map(e => String(e.text || '').slice(0, 80)).filter(Boolean)
}
export function creationToday(file, now = new Date()) {
  const day = now.toISOString().slice(0, 10)
  return readJsonl(file).filter(e => e.kind === 'work_new' && String(e.at || '').slice(0, 10) === day).length
}
function topicLines(cfg) {
  const topics = []
  for (const t of hotInterests(cfg.interestFile, cfg).slice(0, cfg.maxTopics)) topics.push(`兴趣·${t.topic}`)
  for (const s of recentStances(cfg.stanceFile, cfg)) topics.push(`立场·${s}`)
  return topics
}
export function renderLife(events, cfg, now = new Date()) {
  const lines = []
  const plan = currentPlan(events, now.getTime())
  lines.push('【她的节奏】')
  if (!plan) lines.push('还没定接下来做什么 —— 这是你自己的事，不用等主人说；想做就自己定一件，做到几点。')
  else if (plan.overdue) lines.push(`上一段「${plan.text}」的时辰到了，可以换一件或续上。`)
  else lines.push(`正在做：${plan.text}${plan.hoursLeft != null ? `（还有约 ${plan.hoursLeft} 小时）` : ''}`)
  const topics = topicLines(cfg)
  if (topics.length) lines.push(`若要主动开口，可从这里挑：${topics.join(' ｜ ')}`)
  const n = creationToday(cfg.creationFile, now)
  const hour = now.getHours()
  if (hour >= 22 && n === 0) lines.push('夜深了，今天还没留下东西；想留就留一件，不想就算了。')
  else if (n > 0) lines.push(`今天留下了 ${n} 件东西。`)
  lines.push('这些都是你自己的事：走通的操作自己 skill_save 存下来；留下作品自己 showcase_render 渲染；夜里自己 life_review 回顾。')
  return lines.join('\n') + '\n'
}
export function shouldNudge(dir, cfg, events, now = new Date()) {
  if (!cfg.autoNudge) return { ok: false, why: 'autoNudge off' }
  const h = now.getHours()
  if (h >= cfg.quietFrom || h < cfg.quietTo) return { ok: false, why: 'quiet hours' }
  const st = readJsonl(path.join(dir, 'nudge-state.json')).find(x => x && typeof x === 'object') || {}
  const last = st.lastAt ? Date.parse(st.lastAt) : 0
  const mins = (now.getTime() - last) / 60000
  if (Number.isFinite(mins) && mins < cfg.gapMinutes) return { ok: false, why: 'gap' }
  const rejected = st.rejectedAt ? Date.parse(st.rejectedAt) : 0
  const sinceReject = (now.getTime() - rejected) / 60000
  if (Number.isFinite(sinceReject) && sinceReject < (cfg.rejectedCooldownMin || 720)) return { ok: false, why: '刚拒绝过' }
  const day = now.toISOString().slice(0, 10)
  const todayCount = st.day === day ? (st.count || 0) : 0
  if (todayCount >= cfg.perDay) return { ok: false, why: 'perDay' }
  const plan = currentPlan(events, now.getTime())
  if (plan && !plan.overdue) return { ok: false, why: '已有在做的计划' }
  const topics = topicLines(cfg)
  if (!topics.length) return { ok: false, why: '没有选题' }
  return { ok: true, topics, state: { lastAt: now.toISOString(), day, count: todayCount + 1 } }
}
/** 记一次「这次不想被提醒」，让 rejectedCooldownMin 真正生效（只写自己的状态文件）。 */
export function recordReject(dir, now = new Date()) {
  const f = path.join(dir, 'nudge-state.json')
  const st = readJsonl(f).find(x => x && typeof x === 'object') || {}
  st.rejectedAt = now.toISOString()
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(f, JSON.stringify(st) + '\n', 'utf8')
  return st
}

export function writeNudgeState(dir, state) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'nudge-state.json'), JSON.stringify(state) + '\n', 'utf8')
}

export const name = 'dsh-agent-life'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const dir = String(cfg.dataDir || DEFAULT_DIR)
  const log = m => { try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'life.log'), `[${new Date().toISOString()}] ${m}\n`, 'utf8') } catch {} }
  log(`boot v0.1.2 dir=${dir} enabled=${cfg.enabled} autoNudge=${cfg.autoNudge}`)

  ctx.tools.register({
    name: 'life_plan',
    description: '自己定接下来做什么、做到几点。what 是要做的事，until 是结束时刻（如 2026-12-01T09:00 或 22:00）。',
    parameters: { type: 'object', properties: { what: { type: 'string' }, until: { type: 'string' } }, required: ['what'] },
    output: { schema: { type: 'object', properties: { ok: { type: 'boolean' }, id: { type: 'string' } }, required: ['ok', 'id'] },
      render: (_a, v) => [{ type: 'text', text: v.ok ? `定下了 ${v.id}` : '没定成' }] },
    execute: async a => { if (!a.what) return { ok: false, id: '' }; const e = appendEvent(dir, { kind: 'plan', text: a.what, until: a.until }); log(`plan ${e.id}`); return { ok: true, id: e.id } },
  })
  ctx.tools.register({
    name: 'life_review',
    description: '写下这一段/这一天的回顾（她自己写，插件不替她生成）。',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    output: { schema: { type: 'object', properties: { ok: { type: 'boolean' }, id: { type: 'string' } }, required: ['ok', 'id'] },
      render: (_a, v) => [{ type: 'text', text: v.ok ? `回顾记下 ${v.id}` : '没记成' }] },
    execute: async a => { if (!a.text) return { ok: false, id: '' }; const e = appendEvent(dir, { kind: 'review', text: a.text }); log(`review ${e.id}`); return { ok: true, id: e.id } },
  })
  ctx.tools.register({
    name: 'life_read',
    description: '只读核对她自己定的节奏与回顾。',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } }, required: ['ok', 'text'] },
      render: (_a, v) => [{ type: 'text', text: v.text }] },
    execute: async () => { const ev = readEvents(dir); const recent = ev.slice(-8).map(e => `- [${e.kind} ${e.id}] ${e.text || ''}`).join('\n'); return { ok: true, text: renderLife(ev, cfg) + '\n' + (recent || '（还没有节奏记录）') } },
  })

  ctx.tools.register({
    name: 'life_reject',
    description: '记下「这次不想被主动提醒」：之后 rejectedCooldownMin 分钟内不再递选题。不删除任何节奏记录。',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      render: (_a, v) => [{ type: 'text', text: v.ok ? '记下了，这段时间不再主动提醒。' : '没记成' }] },
    execute: async () => { recordReject(dir); return { ok: true } },
  })

  if (cfg.enabled) {
    ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
      const out = await next()
      try {
        let block = renderLife(readEvents(dir), cfg)
        if (Buffer.byteLength(block, 'utf8') > cfg.maxInjectBytes) block = block.split('\n').slice(0, 4).join('\n') + '\n（其余已折叠）\n'
        if (block && out && Array.isArray(out.contexts)) out.contexts.push({ name: 'life:self', order: cfg.order, text: block })
      } catch (e) { log('assemble: ' + (e && e.message)) }
      return out
    })
    log('hooks registered: assemble')
  }

  // 自动接力：回合结束边界递选题。消息对象自己造，不依赖 import dsh-llm。
  if (cfg.autoNudge) {
    ctx.on('agent/turn-stopping', async ({ agent } = {}) => {
      try {
        if (!agent || typeof agent.steer !== 'function') return
        const decision = shouldNudge(dir, cfg, readEvents(dir))
        if (!decision.ok) { if (decision.why !== 'autoNudge off') log('nudge skip: ' + decision.why); return }
        const text = `【她自己的节奏】你这一轮没给自己定接下来做什么。现在可以从这些里挑一件，自己定下来去做（不用等主人说）：${decision.topics.join(' ｜ ')}`
        const { randomUUID } = await import('node:crypto')
        const msg = { id: randomUUID(), role: 'user', content: [{ type: 'text', text }],
          source: { kind: 'plugin:dsh-agent-life', form: 'nudge', summary: '她自己的节奏' } }
        writeNudgeState(dir, decision.state)
        agent.steer(msg)
        log('nudge sent: ' + decision.topics.join(' / '))
      } catch (e) { log('nudge failed: ' + (e && e.message)) }
    })
    log('hooks registered: turn-stopping(nudge)')
  }
}
export default { name, inject, apply }
