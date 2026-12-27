/**
 * dsh-agent-people —— 她认识的人（按人归在一起的人物档案）
 *
 * 一句话：把散在对话里的「谁说的、说过什么、她怎么想他」按人归到一起，
 *        只写发生过什么，不给好感度/熟悉度打分。
 *
 * 它补的是什么：
 *   dsh-fish 1.0.9 让账本记住「谁说的」，1.1.0 把判断按人归成一份自己的档案。
 *   现有体系里 dsh-agent-memory 注入静态 SELF、dsh-agent-stance 管立场长成，
 *   但「她认识谁、对每个人记了什么」这一块没有宿主 —— 本插件就是这一块，独立成包。
 *
 * 设计要点（对应 dsh-fish 1.1.0 的「每人记六样，不给分数」）：
 *   每人只记六样：① 第一次说话 ② 最近一次 ③ 记着的一句原话 ④ 她最后一句判断
 *                ⑤ 几句话没对上 ⑥ 为这个人改过几次口。
 *   ✗ 不写「好感度」「熟悉度」这类数字 —— 判断不够厚时「只数不写」，不硬下结论。
 *   ✗ 判断必须有锚点：judge 可带 anchor 指向本人名下的 heard/quote 事件 id。
 *   ✗ 事件流只增不删：改口、纠正都是再记一条，不改写旧行。
 *   ✗ 谁都不给摆进判断的门槛靠行为：听过 ≥5 次且跨 ≥7 天，才在身份段写判断。
 *
 * 与 stance 的分工：
 *   stance = 她对「事」长出的立场（绝不做/认下）；people = 她对「人」记下的档案。
 *   两者独立账本、独立注入段（people:self order 135，紧跟 stance:self 134），互不改写。
 *   若一条立场是针对某人的，agent 自己会在对话里把两段关联 —— 靠认知，不靠硬编码。
 *
 * 边界（免得当 bug）：
 *   ✗ 不改 SELF.md / 不做清单（dsh-agent-memory 领地）
 *   ✗ 不写行为规则（dsh-self-evolve 领地）
 *   ✗ 不写立场账本（dsh-agent-stance 领地）
 *   ✗ 不写会话、不 followup、不 steer
 */
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_DIR = 'D:/AI/soul/people'
const EVENTS_FILE = 'events.jsonl'
const BOOK_FILE = '她认识的人.md'

const DEFAULTS = {
  dataDir: DEFAULT_DIR,
  enabled: true,
  maxInjectBytes: 1800,
  order: 135,
  maxPeopleInIdentity: 3,   // 身份段最多摆几个人
  minHeardForJudge: 5,      // 只数不写：至少听过几次
  minSpanDaysForJudge: 7,   // 只数不写：跨多少天
  maxBookChars: 3000,
}

const EVENT_KINDS = ['heard', 'quote', 'judge', 'change', 'mismatch']

// ── 账本 I/O ──────────────────────────────────────────────
function eventsPath(dir) { return path.join(dir, EVENTS_FILE) }

export function readEvents(dir) {
  try {
    return String(fs.readFileSync(eventsPath(dir), 'utf8'))
      .split('\n').filter(Boolean)
      .map(line => { try { return JSON.parse(line) } catch { return null } })
      .filter(e => e && typeof e === 'object' && typeof e.id === 'string'
        && typeof e.kind === 'string' && typeof e.who === 'string')
  } catch { return [] }
}

export function appendEvent(dir, ev) {
  fs.mkdirSync(dir, { recursive: true })
  const e = {
    id: ev.id || `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    kind: ev.kind,
    who: String(ev.who || '').slice(0, 120),
    text: String(ev.text || '').slice(0, 2000),
    at: new Date().toISOString(),
  }
  if (ev.anchor) e.anchor = String(ev.anchor).slice(0, 120)
  if (ev.target) e.target = String(ev.target).slice(0, 120)
  if (ev.verdict) e.verdict = String(ev.verdict).slice(0, 20)
  fs.appendFileSync(eventsPath(dir), JSON.stringify(e) + '\n', 'utf8')
  return e
}

// ── 按人聚合 ──────────────────────────────────────────────
export function aggregate(events) {
  const map = new Map()
  for (const e of events) {
    if (!map.has(e.who)) {
      map.set(e.who, { who: e.who, firstAt: null, lastAt: null,
        heard: [], quotes: [], judges: [], changes: [], mismatches: [], verifies: [] })
    }
    const p = map.get(e.who)
    if (e.at) {
      if (!p.firstAt || e.at < p.firstAt) p.firstAt = e.at
      if (!p.lastAt || e.at > p.lastAt) p.lastAt = e.at
    }
    if (e.kind === 'heard') p.heard.push(e)
    else if (e.kind === 'quote') p.quotes.push(e)
    else if (e.kind === 'judge') p.judges.push(e)
    else if (e.kind === 'change') p.changes.push(e)
    else if (e.kind === 'mismatch') p.mismatches.push(e)
    else if (e.kind === 'verify') p.verifies.push(e)
  }
  return map
}

/** 只数不写：听过 ≥N 次且跨 ≥M 天，才允许在身份段摆这个人的判断。 */
export function canWriteJudge(p, cfg) {
  if (!p || !p.firstAt || !p.lastAt) return false
  if (p.heard.length < cfg.minHeardForJudge) return false
  const span = (new Date(p.lastAt).getTime() - new Date(p.firstAt).getTime()) / 86400000
  return span >= cfg.minSpanDaysForJudge
}

function fmtDate(iso) { return iso ? String(iso).slice(0, 10) : '—' }
function last(arr) { return arr.length ? arr[arr.length - 1].text : '' }

// ── 渲染 ──────────────────────────────────────────────────
/** 身份段：最多 N 人，按最近说话排序；判断不够厚就只数不写。 */
export function renderIdentity(map, cfg) {
  const people = [...map.values()].sort((a, b) => (b.lastAt || '').localeCompare(a.lastAt || ''))
  const lines = []
  lines.push(`【她认识的人】${people.length} 人`)
  if (!people.length) { lines.push('还没有认识的人 —— 她没听见谁开口。'); return lines.join('\n') + '\n' }

  for (const p of people.slice(0, cfg.maxPeopleInIdentity)) {
    const bits = []
    bits.push(`${fmtDate(p.firstAt)}初见`)
    const q = last(p.quotes)
    if (q) bits.push(`记着他说「${q.slice(0, 40)}」`)
    if (canWriteJudge(p, cfg)) {
      const j = last(p.judges)
      bits.push(j ? `判断「${j.slice(0, 60)}」` : '还没写下判断')
    } else {
      bits.push(`听过 ${p.heard.length} 次 · ${Math.round((new Date(p.lastAt).getTime() - new Date(p.firstAt).getTime()) / 86400000)} 天，还不够写判断`)
    }
    if (p.judges.length) {
      const ids = new Set(p.judges.map(j => j.id))
      const vs = (p.verifies || []).filter(v => ids.has(v.target))
      if (vs.length) {
        const c = vs.filter(v => v.verdict === 'confirm').length
        bits.push(`判断验证 ${c} 成立 / ${vs.length - c} 推翻`)
      }
    }
    if (p.mismatches.length) bits.push(`${p.mismatches.length} 句没对上`)
    if (p.changes.length) bits.push(`改口 ${p.changes.length} 次`)
    lines.push(`- ${p.who}：${bits.join('；')}`)
  }
  if (people.length > cfg.maxPeopleInIdentity) lines.push(`（另有 ${people.length - cfg.maxPeopleInIdentity} 人记在抄本里）`)
  return lines.join('\n') + '\n'
}

/** 抄本：全量、可重复生成，删了下次写入会补回。 */
export function renderBook(map, cfg) {
  const people = [...map.values()].sort((a, b) => (b.lastAt || '').localeCompare(a.lastAt || ''))
  const lines = ['# 她认识的人', '', '> 由 dsh-agent-people 自动生成，可重复生成；只写发生过什么，不给分数。', '']
  if (!people.length) { lines.push('（还没有认识的人）'); return lines.join('\n') + '\n' }
  for (const p of people) {
    lines.push(`## ${p.who}`, '')
    lines.push(`- 第一次说话：${fmtDate(p.firstAt)}`)
    lines.push(`- 最近一次：${fmtDate(p.lastAt)}`)
    lines.push(`- 记着他说：${last(p.quotes) || '（还没记下）'}`)
    lines.push(`- 她的判断：${canWriteJudge(p, cfg) ? (last(p.judges) || '（还没写下）') : `（听过 ${p.heard.length} 次，跨 ${Math.round((new Date(p.lastAt).getTime() - new Date(p.firstAt).getTime()) / 86400000)} 天，还不够写）`}`)
    lines.push(`- 没对上：${p.mismatches.length} 句`)
    lines.push(`- 为他改口：${p.changes.length} 次`)
    lines.push('')
  }
  let text = lines.join('\n') + '\n'
  if (text.length > cfg.maxBookChars) text = text.slice(0, cfg.maxBookChars) + '\n…（已按预算截断）\n'
  return text
}

export function writeBook(dir, map, cfg) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, BOOK_FILE), renderBook(map, cfg), 'utf8')
}

/** 按 UTF-8 字节裁剪。slice 数字符，中文一字 3 字节，会放行 3 倍预算。 */
function clampBytes(s, max) {
  if (Buffer.byteLength(s, 'utf8') <= max) return s
  let out = ''
  let n = 0
  for (const ch of s) {
    const b = Buffer.byteLength(ch, 'utf8')
    if (n + b > max) break
    out += ch
    n += b
  }
  return out
}

function enforceBudget(text, cfg) {
  if (Buffer.byteLength(text, 'utf8') <= cfg.maxInjectBytes) return text
  const tail = '\n（其余按预算折叠，原文在 events.jsonl 与抄本里）\n'
  const lines = text.trimEnd().split('\n')
  for (let keep = Math.max(1, lines.length - 1); keep >= 1; keep--) {
    const out = lines.slice(0, keep).join('\n') + tail
    if (Buffer.byteLength(out, 'utf8') <= cfg.maxInjectBytes) return out
  }
  const cut = cfg.maxInjectBytes - Buffer.byteLength(tail, 'utf8')
  return cut > 0 ? clampBytes(lines[0], cut) + tail : clampBytes(lines[0], cfg.maxInjectBytes)
}

// ── 宿主钩子 ──────────────────────────────────────────────
export const name = 'dsh-agent-people'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const dir = String(cfg.dataDir || DEFAULT_DIR)
  const log = msg => { try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'people.log'), `[${new Date().toISOString()}] ${msg}\n`, 'utf8') } catch {} }

  log(`boot v0.1.0 dir=${dir} enabled=${cfg.enabled}`)

  const refreshBook = () => { try { writeBook(dir, aggregate(readEvents(dir)), cfg) } catch (e) { log('book failed: ' + (e && e.message)) } }
  refreshBook() // 启动就把抄本补回来（删了也能自愈）

  ctx.tools.register({
    name: 'people_heard',
    description: '记下某人开口了（第一次见面从这里算）。who 是对方的名字或 id，text 是他说的原话。',
    parameters: {
      type: 'object',
      properties: { who: { type: 'string' }, text: { type: 'string' } },
      required: ['who', 'text'],
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, id: { type: 'string' } }, required: ['ok', 'id'] },
      render: (_a, v) => [{ type: 'text', text: v.ok ? `记下 ${v.id}：${v.who} 来过` : '没记成' }],
    },
    execute: async args => {
      if (!args.who) return { ok: false, id: '' }
      const e = appendEvent(dir, { kind: 'heard', who: args.who, text: args.text })
      refreshBook()
      log(`heard ${e.id} ${e.who}`)
      return { ok: true, id: e.id }
    },
  })

  ctx.tools.register({
    name: 'people_quote',
    description: '记着某人说过的一句原话（会进他的档案）。who + text。',
    parameters: {
      type: 'object',
      properties: { who: { type: 'string' }, text: { type: 'string' } },
      required: ['who', 'text'],
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, id: { type: 'string' } }, required: ['ok', 'id'] },
      render: (_a, v) => [{ type: 'text', text: v.ok ? `记下他说的一句 ${v.id}` : '没记成' }],
    },
    execute: async args => {
      if (!args.who) return { ok: false, id: '' }
      const e = appendEvent(dir, { kind: 'quote', who: args.who, text: args.text })
      refreshBook()
      log(`quote ${e.id} ${e.who}`)
      return { ok: true, id: e.id }
    },
  })

  ctx.tools.register({
    name: 'people_judge',
    description: '写下一句关于某人的判断。anchor 可引用本人在 events 里的 heard/quote 事件 id，把判断钉在材料上。听过≥5次且跨≥7天才会摆进身份段，否则只数不写。',
    parameters: {
      type: 'object',
      properties: { who: { type: 'string' }, text: { type: 'string' }, anchor: { type: 'string' } },
      required: ['who', 'text'],
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, id: { type: 'string' }, note: { type: 'string' } }, required: ['ok', 'id'] },
      render: (_a, v) => [{ type: 'text', text: v.ok ? `记下判断 ${v.id}${v.note ? '（' + v.note + '）' : ''}` : '没记成' }],
    },
    execute: async args => {
      if (!args.who) return { ok: false, id: '', note: '' }
      const events = readEvents(dir)
      const p = aggregate(events).get(args.who)
      const e = appendEvent(dir, { kind: 'judge', who: args.who, text: args.text, anchor: args.anchor })
      refreshBook()
      log(`judge ${e.id} ${args.who}`)
      return { ok: true, id: e.id, note: canWriteJudge(p, cfg) ? '' : '只数不写：听到够多才摆进身份段' }
    },
  })

  ctx.tools.register({
    name: 'people_change',
    description: '为某人的事改口（推翻之前给他的判断）。target 填被推翻的判断事件 id，text 写新的说法。改口次数会记进档案。',
    parameters: {
      type: 'object',
      properties: { who: { type: 'string' }, text: { type: 'string' }, target: { type: 'string' } },
      required: ['who', 'text'],
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, id: { type: 'string' } }, required: ['ok', 'id'] },
      render: (_a, v) => [{ type: 'text', text: v.ok ? `改口记下 ${v.id}` : '没记成' }],
    },
    execute: async args => {
      if (!args.who) return { ok: false, id: '' }
      const e = appendEvent(dir, { kind: 'change', who: args.who, text: args.text, target: args.target })
      refreshBook()
      log(`change ${e.id} ${args.who}`)
      return { ok: true, id: e.id }
    },
  })

  ctx.tools.register({
    name: 'people_mismatch',
    description: '记一句某人的话和之前对不上（只记证据，不替她裁决）。who + text。',
    parameters: {
      type: 'object',
      properties: { who: { type: 'string' }, text: { type: 'string' } },
      required: ['who', 'text'],
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, id: { type: 'string' } }, required: ['ok', 'id'] },
      render: (_a, v) => [{ type: 'text', text: v.ok ? `记下没对上的一句 ${v.id}` : '没记成' }],
    },
    execute: async args => {
      if (!args.who) return { ok: false, id: '' }
      const e = appendEvent(dir, { kind: 'mismatch', who: args.who, text: args.text })
      refreshBook()
      log(`mismatch ${e.id} ${args.who}`)
      return { ok: true, id: e.id }
    },
  })

  ctx.tools.register({
    name: 'people_read',
    description: '只读核对她认识的人。带 who 只看一个人，不带列出全部。长篇全文在「她认识的人.md」抄本里。',
    parameters: { type: 'object', properties: { who: { type: 'string' } } },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } }, required: ['ok', 'text'] },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    execute: async args => {
      let events = readEvents(dir)
      if (args.who) events = events.filter(e => e.who === args.who)
      const map = aggregate(events)
      const text = enforceBudget(renderBook(map, cfg), cfg)
      return { ok: true, text: text || '（还没有认识的人）' }
    },
  })

  ctx.tools.register({
    name: 'people_verify',
    description: '给一条关于某人的判断记事后验证：who 对方、target 那条判断的事件 id、verdict（confirm 成立 / refute 推翻）、note 可选说明。判断被验证过才会显示「验证 N 成立/M 推翻」，只记事实不打分。',
    parameters: { type: 'object', properties: { who: { type: 'string' }, target: { type: 'string' }, verdict: { type: 'string' }, note: { type: 'string' } }, required: ['who', 'target', 'verdict'] },
    output: { schema: { type: 'object', properties: { ok: { type: 'boolean' }, id: { type: 'string' } }, required: ['ok', 'id'] },
      render: (_a, v) => [{ type: 'text', text: v.ok ? `记下验证 ${v.id}` : '没记成' }] },
    execute: async args => {
      if (!args.who || !args.target) return { ok: false, id: '' }
      const v = ['confirm', 'refute'].includes(args.verdict) ? args.verdict : 'confirm'
      const e = appendEvent(dir, { kind: 'verify', who: args.who, target: args.target, verdict: v, text: String(args.note || '').slice(0, 300) })
      refreshBook(); log(`verify ${e.id} ${v}`)
      return { ok: true, id: e.id }
    },
  })

  if (cfg.enabled) {
    ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
      const out = await next()
      try {
        const block = enforceBudget(renderIdentity(aggregate(readEvents(dir)), cfg), cfg)
        if (block && out && Array.isArray(out.contexts)) {
          out.contexts.push({ name: 'people:self', order: cfg.order, text: block })
        }
      } catch (e) { log('assemble failed: ' + (e && e.message)) }
      return out
    })
    log('hooks registered')
  }
}

export default { name, inject, apply }
