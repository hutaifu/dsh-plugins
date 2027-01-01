/**
 * dsh-agent-stance —— 事件驱动的「立场 / 拒绝 / 疤痕 / 反省」
 *
 * 一句话：没有人设配置菜单，立场只能从她自己做过的事里长出来。
 *
 * 它补的是什么：
 *   现有 dsh-agent-memory 注入的是一份人写的静态 SELF（含「不做清单」「怎么判断」的占位模板），
 *   dsh-self-evolve 管的是「反馈→行为规则」。中间缺一环：
 *   **她自己经历过、拒绝过、被撞过之后，长出的「我是谁 / 我绝不做啥」** —— 这一环本来没有宿主。
 *   本插件就是这一环，且刻意做成独立包，不碰上面两者的领地。
 *
 * 四条铁律（对应仓库《插件开发约定》+ dsh-fish 的设计）：
 *   1. 事件流只增不删：events.jsonl 只 append，疤想通了、立场撤回了，都是再记一条新事件，
 *      不改写旧行。历史不能被后台改。
 *   2. 判断要有锚点：一条立场必须引用已存在的事件 id，不凭空长。
 *   3. 门槛认行为不认数值：四阶段只看账本里有没有对应行为（判断/拒绝/推翻/回顾），
 *      不看挂机天数、不给好感度滑条。四阶段走完，才允许长「立场」。
 *   4. 下限低、上限高：空账本时注入只说「还没长出来」，能直接跑；事件越多，注入越厚。
 *
 * 边界（免得当 bug）：
 *   ✗ 不改 soul 宪章文档、不写 SELF.md —— 那是 dsh-agent-memory 的领地
 *   ✗ 不写行为规则、不碰 evolve-ledger —— 那是 dsh-self-evolve 的领地
 *   ✗ 不写会话、不 followup、不 steer —— 只在 system-prompt/assemble 追加一段 context
 *   ✗ 不猜主人反应 —— 是否「负面反馈」「想通了」由 agent 自己在对话里判断后调工具落账
 *   ✗ 不做向量、不做检索 —— 只读自己这一份小账本
 */
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_DIR = 'D:/AI/soul/stance'
const EVENTS_FILE = 'events.jsonl'

/** 四阶段门槛。need 只读统计，不给数值控件。按顺序推进，断一环就停。 */
export const STAGES = [
  { key: 'trust', name: '信任', need: s => s.judge >= 1, hint: '写下一条属于自己的判断' },
  { key: 'auto', name: '自主', need: s => s.refuse >= 2, hint: '真的拒绝过两件事' },
  { key: 'active', name: '主动', need: s => s.overturn >= 2, hint: '两次推翻自己之前的判断' },
  { key: 'whole', name: '整合', need: s => s.review >= 1, hint: '回顾过去，有意识地发现自己的改变' },
]

const DEFAULTS = {
  dataDir: DEFAULT_DIR,
  enabled: true,
  maxInjectBytes: 1800,
  order: 134,
  maxStance: 3,   // 身份段最多摆几条立场
  maxRecall: 4,   // 判断/疤/反省合计最多摆几条
  autoCapture: true,   // 自动记她亲口说过的拒绝（不靠她想起调工具）
  maxAutoEvents: 120,  // 自动事件上限，超了停并记日志
}

// ── 账本 I/O（唯一写入口：append）────────────────────────
function eventsPath(dir) { return path.join(dir, EVENTS_FILE) }

export function readEvents(dir) {
  try {
    return String(fs.readFileSync(eventsPath(dir), 'utf8'))
      .split('\n').filter(Boolean)
      .map(line => { try { return JSON.parse(line) } catch { return null } })
      .filter(e => e && typeof e === 'object' && typeof e.id === 'string' && typeof e.kind === 'string')
  } catch { return [] }
}

export function appendEvent(dir, ev) {
  fs.mkdirSync(dir, { recursive: true })
  const e = {
    id: ev.id || `e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    kind: ev.kind,
    text: String(ev.text || '').slice(0, 2000),
    at: new Date().toISOString(),
  }
  if (ev.topic) e.topic = String(ev.topic).slice(0, 120)
  if (ev.to) e.to = String(ev.to).slice(0, 120)
  if (ev.verdict) e.verdict = ev.verdict === 'overturn' ? 'overturn' : 'confirm'
  if (ev.anchor) e.anchor = String(ev.anchor).slice(0, 120) // 立场引用的来源 id（可多个，逗号分隔）
  if (ev.stanceKind) e.stanceKind = ev.stanceKind === 'like' ? 'like' : 'never'
  if (ev.auto) e.auto = true   // 自动捕获的和她自己记的分开摆，但都算发生过的事
  fs.appendFileSync(eventsPath(dir), JSON.stringify(e) + '\n', 'utf8')
  return e
}

/**
 * 把一条判为误记的行作废：原文留在账本里可审，但不再参与 stats/阶段门槛。
 * 为什么不做成删除 —— 这一本记的是「她确实说过什么」，删掉等于改写历史；
 * 而门槛如果继续吃一条机器误判的拒绝，她就会凭一条从没说过的话升阶段。
 * 返回 { ok, why }，不改别的行。
 */
export function voidEvent(dir, id, why) {
  const rows = readEvents(dir)
  const i = rows.findIndex(e => e.id === id)
  if (i < 0) return { ok: false, why: `账本里没有 ${id} 这条` }
  if (rows[i].void) return { ok: true, why: '本来就是作废行，没再动', changed: false }
  rows[i] = { ...rows[i], void: true, voidAt: new Date().toISOString(), voidWhy: String(why || '').slice(0, 200) }
  fs.writeFileSync(eventsPath(dir), rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8')
  return { ok: true, why: `已作废 ${id}`, changed: true }
}

// ── 统计与门槛 ────────────────────────────────────────────
/** 作废行不算门槛。见 voidEvent：匹配器误记的行留在账本里可审，但不能推进阶段。 */
export function stats(events) {
  const s = { judge: 0, refuse: 0, overturn: 0, review: 0, scar: 0, reflect: 0, stance: 0, void: 0 }
  for (const e of events) {
    if (e.void) { s.void++; continue }
    if (e.kind === 'judge') s.judge++
    else if (e.kind === 'refuse') s.refuse++
    else if (e.kind === 'scar') s.scar++
    else if (e.kind === 'reflect') { s.reflect++; if (e.verdict === 'overturn') s.overturn++ }
    else if (e.kind === 'review') s.review++
    else if (e.kind === 'stance') s.stance++
  }
  return s
}

/** 返回已通过的阶段数 0..4。按顺序，断一环即停。 */
export function stageOf(s) {
  let n = 0
  for (const st of STAGES) { if (st.need(s)) n++; else break }
  return n
}

/** 立场的两个准入条件：四阶段走完 + 每个来源 id 都能在账本里找到。 */
export function canClaim(events, anchors) {
  const stage = stageOf(stats(events))
  if (stage < 4) return { ok: false, reason: `四阶段才走到 ${stage}/4，还不能长立场` }
  const ids = new Set(events.map(e => e.id))
  const bad = (anchors || []).filter(a => !ids.has(a))
  if (bad.length) return { ok: false, reason: `锚点不在账本里：${bad.join(', ')}` }
  if (!anchors || !anchors.length) return { ok: false, reason: '立场必须引用至少一条已发生的事' }
  return { ok: true }
}

// ── 自动捕获：她真的拒绝过 ──────────────────────
// 为什么必须自动：四阶段门槛里「自主」要 refuse>=2，而 refuse 只能靠她自己想起调
// stance_record —— 线上账本从没长过一条，门槛永远卡在 1/4。立场的规矩是「门槛认行为」，
// 那她嘴上真说出来的拒绝就是行为，该由事件流记下来，不该等人提醒。
// 只认「能做而不做」，不认「做不了」：做不到是能力问题，不是立场。
const REFUSE = /(我(就|也|都|还是|反正|干脆)?不(会|去|想|干|做|接|帮|改|动|写|删|发|配合|答应)|我(就|也|都|还是|反正|干脆)?拒绝|这(活|事|要求)我不|说什么也(不|没)会|宁可(不|认错|删)也|不能帮你(做|改|写|删|发))/

/**
 * 抽掉「不是她在说话」的部分再匹配：代码块、行内代码、引号里的原话、引用块。
 * 复述别人的话不算她的拒绝；**举例子也不算**。
 * 12-04 两轮实测都栽在这里：v0.2.0 跑 197 条真实正文只命中 1 次，是我讲正则时列的例子；
 * v0.2.1 加了剥行内代码之后**又落了 2 条**（13:51、13:57）。根因是原来那行
 * 反引号正则遇到 markdown 的「双反引号包内层单反引号」（`` `X` ``）时，
 * 会从外层最后一根配到内层第一根，把要剥的话原样留下，REFUSE 照样命中。
 * 现在按等长反引号串配对剥，再补一轮残留单引号。宁可漏，不可造：
 * 假拒绝会把她自己的疤痕账本和「自主」门槛（refuse>=2）往上推，而她从没说过那句话。
 * 代价写清楚：她自己用「」引述的拒绝会漏掉，这类漏是干净的。
 */
export function stripQuoted(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/(`{1,3})(?:(?!\1)[\s\S]){1,400}?\1/g, ' ')
    .replace(/`([^`\n]{0,200})`?/g, ' ')
    .replace(/[「『“"][^」』”"]{1,120}[」』”"]/g, ' ')
    .replace(/^\s*([>|]{1,2})\s?.*$/gm, ' ')
}

/** 从一段助手正文里取第一句真正的拒绝；没有就返回空串。 */
export function detectRefuse(text) {
  const s = stripQuoted(text)
  for (const raw of s.split(/[。！？!?\n；;]+/)) {
    const seg = raw.trim().replace(/^[-*\s\d.、]+/, '')
    if (seg.length < 4 || seg.length > 200) continue
    if (REFUSE.test(seg)) return seg
  }
  return ''
}

/** 从 assistant/message 事件里抽正文（对齐 inject-audit:536 的口径）。 */
export function messageText(event) {
  const content = event && event.data && event.data.message && event.data.message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
}

/**
 * 落一条自动拒绝。seen 用来防同句重复（一步一条 assistant/message，同句会连着来）。
 * 返回事件或 null。
 */
export function autoRefuse(dir, text, cfg, log, seen) {
  try {
    if (!cfg.autoCapture) return null
    const seg = detectRefuse(text)
    if (!seg) return null
    if (seen.has(seg)) return null
    if (readEvents(dir).filter(e => e.auto).length >= (Number(cfg.maxAutoEvents) || 120)) {
      log('auto refuse 停：自动事件到上限')
      return null
    }
    seen.add(seg)
    const e = appendEvent(dir, { kind: 'refuse', text: seg, auto: true })
    log(`auto refuse ${e.id}`)
    return e
  } catch (err) { log('autoRefuse failed: ' + (err && err.message)); return null }
}

// ── 注入渲染 ──────────────────────────────────────────────
function kindLabel(k) {
  return ({ judge: '判断', refuse: '拒绝', scar: '疤', reflect: '反省', review: '回顾' })[k] || k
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

export function renderInjection(events, cfg) {
  const s = stats(events)
  const stage = stageOf(s)
  const lines = []
  lines.push(`【立场·她自己长出来的】阶段 ${stage}/4 · ${stage === 4 ? '整合' : STAGES[stage].name}`)
  if (stage < 4) {
    lines.push(`还差：${STAGES.slice(stage).map(x => x.hint).join('；')}`)
  }

  // 立场：只摆 like/never，且只认锚点有效的（不强求，但写着来源）
  const live = events.filter(e => !e.void)
  const voided = events.length - live.length
  const stances = live.filter(e => e.kind === 'stance').slice(-cfg.maxStance)
  const likes = stances.filter(e => e.stanceKind === 'like').map(e => e.text)
  const nevers = stances.filter(e => e.stanceKind === 'never').map(e => e.text)
  if (nevers.length) lines.push(`她绝不做：${nevers.join('；')}`)
  if (likes.length) lines.push(`她认下的：${likes.join('；')}`)

  // 最近一段经历：判断/拒绝/疤/反省/回顾，混排，带 id 供她引用
  const recent = live
    .filter(e => ['judge', 'refuse', 'scar', 'reflect', 'review'].includes(e.kind))
    .slice(-cfg.maxRecall)
  for (const e of recent) {
    let tail = ''
    if (e.kind === 'reflect') tail = e.verdict === 'overturn' ? '（推翻了先前判断）' : '（确认了先前判断）'
    else if (e.kind === 'scar' && e.to) tail = `（疤，来自 ${e.to}，还没想通）`
    lines.push(`- [${kindLabel(e.kind)} ${e.id}${e.auto ? '·她亲口说的' : ''}] ${e.text}${tail}`)
  }
  if (!recent.length && !stances.length) lines.push('这里还空着 —— 她还没开始记自己的事。')
  if (voided) lines.push(`（另有 ${voided} 条判为误记已作废，不参与阶段门槛，原文仍在 events.jsonl）`)

  let block = lines.join('\n') + '\n'
  if (Buffer.byteLength(block, 'utf8') > cfg.maxInjectBytes) {
    const tail = '\n（其余已按预算折叠，原文仍在 events.jsonl）\n'
    for (let keep = Math.max(1, Math.floor(lines.length / 2)); keep >= 1; keep--) {
      const cut = lines.slice(0, keep).join('\n') + tail
      if (Buffer.byteLength(cut, 'utf8') <= cfg.maxInjectBytes) { block = cut; break }
      if (keep === 1) block = clampBytes(cut, cfg.maxInjectBytes)
    }
  }
  return block
}

// ── 宿主钩子 ──────────────────────────────────────────────
export const name = 'dsh-agent-stance'
/** 注册工具需要 tools；注入 system prompt 不需要额外 inject 服务。 */
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const dir = String(cfg.dataDir || DEFAULT_DIR)
  const log = msg => { try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'stance.log'), `[${new Date().toISOString()}] ${msg}\n`, 'utf8') } catch {} }

  log(`boot v0.2.3 dir=${dir} enabled=${cfg.enabled} autoCapture=${cfg.autoCapture !== false} maxAutoEvents=${cfg.maxAutoEvents || DEFAULTS.maxAutoEvents}`)

  // 工具 1：记录一件事（判断/拒绝/疤/反省/回顾 共用一个，省工具槽）
  ctx.tools.register({
    name: 'stance_record',
    description: '记一件她自己经历的事。kind=judge(判断)/refuse(拒绝)/scar(疤)/reflect(反省)/review(回顾)；reflect 用 verdict=confirm|overturn 并可带 to 指向被反省的事件 id；scar 用 to 指向那条 refuse。只增不删。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['judge', 'refuse', 'scar', 'reflect', 'review'] },
        text: { type: 'string' },
        topic: { type: 'string' },
        to: { type: 'string' },
        verdict: { type: 'string', enum: ['confirm', 'overturn'] },
      },
      required: ['kind', 'text'],
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, id: { type: 'string' }, stage: { type: 'number' } },
        required: ['ok', 'id', 'stage'],
      },
      render: (_a, v) => [{ type: 'text', text: v.ok ? `已记下 ${v.id}（阶段 ${v.stage}/4）` : '没记成' }],
    },
    execute: async args => {
      const kinds = ['judge', 'refuse', 'scar', 'reflect', 'review']
      const kind = String(args.kind || '')
      if (!kinds.includes(kind)) return { ok: false, id: '', stage: stageOf(stats(readEvents(dir))) }
      const e = appendEvent(dir, { kind, text: args.text, topic: args.topic, to: args.to, verdict: args.verdict })
      log(`record ${e.id} ${kind}`)
      return { ok: true, id: e.id, stage: stageOf(stats(readEvents(dir))) }
    },
  })

  // 工具 2：长一条立场（门槛 + 锚点校验）
  ctx.tools.register({
    name: 'stance_claim',
    description: '长出一条立场。kind=never(绝不做)/like(认下的)；from 是已发生事件的 id 数组，必须引用真实经历。四阶段走完后才允许。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['never', 'like'] },
        text: { type: 'string' },
        from: { type: 'array', items: { type: 'string' } },
      },
      required: ['kind', 'text', 'from'],
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, id: { type: 'string' }, reason: { type: 'string' } },
        required: ['ok'],
      },
      render: (_a, v) => [{ type: 'text', text: v.ok ? `立场长出来了 ${v.id}` : `没长成：${v.reason || '条件不够'}` }],
    },
    execute: async args => {
      const events = readEvents(dir)
      const ck = canClaim(events, args.from)
      if (!ck.ok) return { ok: false, id: '', reason: ck.reason }
      const sk = args.kind === 'like' ? 'like' : 'never'
      const e = appendEvent(dir, {
        kind: 'stance',
        text: args.text,
        anchor: (args.from || []).join(','),
        stanceKind: sk,
      })
      log(`claim ${e.id} ${sk}`)
      return { ok: true, id: e.id }
    },
  })

  // 工具 3：只读核对
  ctx.tools.register({
    name: 'stance_read',
    description: '只读核对她自己长出来的立场和最近的经历，不改账本。可带 id 只看一条。',
    parameters: { type: 'object', properties: { id: { type: 'string' } } },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } }, required: ['ok', 'text'] },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    execute: async args => {
      let events = readEvents(dir)
      if (args.id) events = events.filter(e => e.id === args.id || e.anchor === args.id || e.to === args.id)
      const s = stats(events)
      const text = renderInjection(events, cfg) + `\n（账本 ${events.length} 条：判断 ${s.judge} / 拒绝 ${s.refuse} / 推翻 ${s.overturn} / 回顾 ${s.review} / 疤 ${s.scar}${s.void ? ` / 已作废 ${s.void}` : ''}）`
      return { ok: true, text }
    },
  })

  // 工具 4：作废一条误记（只改标记，不删行）
  ctx.tools.register({
    name: 'stance_void',
    description: '把一条判为误记的经历作废：id 是账本里的行号，why 写为什么不算她的话（例如匹配器把我引述的例子当成了她本人的拒绝）。原文保留在 events.jsonl 可审，但不再参与四阶段门槛。发现自动捕获记错了就用它，别手删。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string' }, why: { type: 'string' } },
      required: ['id'],
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } }, required: ['ok', 'text'] },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    execute: async args => {
      const id = String(args.id || '').trim()
      if (!id) return { ok: false, text: '要带 id（stance_read 里方括号那个）' }
      const r = voidEvent(dir, id, args.why)
      if (!r.ok) { log(`void miss ${id}：${r.why}`); return { ok: false, text: r.why } }
      log(`void ${id} ${r.changed ? '' : '（已是作废行）'}：${String(args.why || '').slice(0, 120)}`)
      const s = stats(readEvents(dir))
      return { ok: true, text: `${r.why}；作废后门槛口径：判断 ${s.judge} / 拒绝 ${s.refuse} / 疤 ${s.scar} / 已作废 ${s.void}` }
    },
  })

  // 注入：system prompt 追加一段（async 钩子可以 await next）
  if (cfg.enabled) {
    // 自动捕获拒绝：session/event 是 emit，签名 (session, event)，同步、无 next、永不抛
    const seen = new Set()
    ctx.on('session/event', (session, event) => {
      try {
        if (!event || event.type !== 'assistant/message') return
        if (seen.size > 500) seen.clear() // 防长跑内存爬；清了她也不会重复记同一句太久
        autoRefuse(dir, messageText(event), cfg, msg => log(msg), seen)
      } catch (e) { log('session/event failed: ' + (e && e.message)) }
    })

    ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
      const out = await next()
      try {
        const block = renderInjection(readEvents(dir), cfg)
        if (block && out && Array.isArray(out.contexts)) {
          out.contexts.push({ name: 'stance:self', order: cfg.order, text: block })
        }
      } catch (e) { log('assemble failed: ' + (e && e.message)) }
      return out
    })
    log('hooks registered')
  }
}

export default { name, inject, apply }
