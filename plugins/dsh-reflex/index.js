/**
 * dsh-reflex —— 能力接线与服从率（2026-12-03 新建）
 *
 * 一句话职责：把**挂上却从没被调用过**的认知能力接回行为上，并量「提醒 → 真去做」的比例。
 *
 * 为什么要有这一块（2026-12-03 实测，不是推测）：
 *   D:/AI/soul 下 18 个认知账本，只有 skill 有数据（12 条），其余
 *   calibration / plan / episodic / deliberation / curiosity / consolidate /
 *   selfmodel / worldmodel / stance / predictfb / interest / life / people /
 *   memory-map / showcase / workspace **全是空目录，只有一个 boot 日志**。
 *   日志里几百行 boot，零行工具调用记录 —— 插件都装上了、钩子都挂了、
 *   工具也在列表里，但**一次都没被调用过**。
 *   唯一活着的 dsh-agent-skill 恰好说明了原因：它不等人决定，它在
 *   「一轮走通的工具序列」这个事件上**自动蒸馏**（candidates.jsonl 里
 *   why 字段写着「自动蒸馏：一轮走通的工具序列」）。
 *
 *   所以缺的不是第 50 个能力，是**把能力接在事件上的那根线**。
 *
 * 本插件做什么：
 *   ① 扫每个能力的账本 → 判死活（从没长过 / 凉了 / 在长）。
 *   ② 每轮最多推**一条**具体动作，带实证理由（「plan 账本空 2 天」），
 *      不是一句「你可以多用用」的口号。
 *   ③ 推完核对账本有没有多一条 —— 记下**服从率**。
 *   ④ 提醒三次还不动的能力，判为「提醒对它没用」，自动停推，
 *      在状态里明说：这个能力要的是代码侧自动触发，不是又一次提醒。
 *
 * 边界（重要）：
 *   ✗ 只读别家账本，**绝不往别家的 jsonl 里写一个字节**。
 *   ✗ 不自动调用别家的工具（那会替模型做决定，也会把错误写进别人的账本）。
 *   ✗ 不做长文报告，注入预算默认 460 字节；宁可不说，不说废话。
 */
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_DIR = 'D:/AI/soul/reflex'

const DEFAULTS = {
  dataDir: DEFAULT_DIR,
  soulDir: 'D:/AI/soul',
  enabled: true,
  maxInjectBytes: 460,
  order: 154,
  staleDays: 3,          // 账本超过这么多天没新记录 ⇒ 算凉了
  nudgeCap: 3,           // 同一能力连推这么多轮还不动 ⇒ 停推，判为提醒无效
  maxNudgesPerTurn: 1,   // 每轮最多推几条。1 是刻意的：多了就是壁纸
  minRecordsLive: 1,     // 有几条记录就算「在长」
}

/**
 * 观察表。files = 判定死活看的账本（任一有记录即算活）；
 * tool = 该做而没被调用的那个动作；say = 推它时说的具体做法。
 * hooked = 该能力已挂上代码侧事件钩子（有确定性事件签名就自动落账）。
 *   提醒无效时，hooked 的只能说「那类事件还没发生」，没 hooked 的才真是要接代码。
 *   判据来自各插件 boot 日志与账本实测，不是看有没有工具。
 * 全部按 2026-12-03 实测的目录与文件名核对，不是猜的。
 */
const WATCH = {
  plan: { label: '规划', dir: 'plan', files: ['plans.jsonl'], tool: 'plan_create', prio: 9,
    say: '把这轮要做的事拆成 3-6 步建个计划，并写清 doneWhen 完成判据' },
  calibration: { hooked: true, label: '判断校准', dir: 'calibration', files: ['claims.jsonl'], tool: 'calib_record', prio: 7,
    say: '说出「搞定了/测试全绿」这类完成声明会自动记成判断（v0.2 已接事件），你只补事后核对 calib_outcome；主动下的判断仍用 calib_record 标把握' },
  episodic: { hooked: true, label: '情节经验', dir: 'episodic', files: ['episodes.jsonl'], tool: 'episodic_record', prio: 8,
    say: '每个带工具调用的真实用户轮会自动落一条情节（含步数/工具数/失败数/时长），不用手动 episodic_record；只有要写教训时才补记一条' },
  worldmodel: { label: '世界模型', dir: 'worldmodel', files: ['edges.jsonl'], tool: 'world_link', prio: 6,
    say: '把刚确认的一条因果关系写进世界模型 world_link（A 导致 B，带证据）' },
  selfmodel: { label: '能力自画像', dir: 'selfmodel', files: ['selfmodel.jsonl'], tool: 'self_model_record', prio: 5,
    say: '给 self_model_record 补一条有证据支撑的能力判断（做到了什么/没做到什么）' },
  deliberation: { label: '多视角审议', dir: 'deliberation', files: ['cases.jsonl'], tool: 'delib_open', prio: 4,
    say: '遇到要权衡的岔路，用 delib_open 开一次两三个视角的审议再定' },
  curiosity: { hooked: true, label: '好奇缺口', dir: 'curiosity', files: ['gaps.jsonl'], tool: 'curiosity_gap', prio: 4,
    say: '联网检索成功会自动落一条缺口、失败或载荷里取不到 query 会留一行 skip（v0.3.2 已接事件）；观测不出来的只有「这轮我没弄懂的那个点」，那才用 curiosity_gap 手记' },
  consolidate: { label: '经验沉淀', dir: 'consolidate', files: ['proposals.jsonl'], tool: 'consolidate_scan', prio: 6,
    say: '跑一次 consolidate_scan，把重复出现的经验提成规则候选' },
  predictfb: { label: '预测核对', dir: 'predictfb', files: ['predictions.jsonl'], tool: 'predict_fb_record', prio: 5,
    say: '做之前先 predict_fb_record 写下预期，做完 predict_fb_outcome 核对' },
  stance: { hooked: true, label: '立场与疤痕', dir: 'stance', files: ['events.jsonl'], tool: 'stance_record', prio: 3,
    say: '拒绝已经由事件流自动记账（她嘴上说的「这个我不做」会落盘）；阶段卡在「信任」是因为缺 judge —— 有把握的判断用 stance_record(kind=judge) 写一条，那件事观测不出来' },
  interest: { label: '兴趣', dir: 'interest', files: ['events.jsonl'], tool: 'interest_add', prio: 3,
    say: '遇到值得长期追的话题用 interest_add 记一条' },
  life: { label: '自主节奏', dir: 'life', files: ['events.jsonl'], tool: 'life_plan', prio: 5,
    say: '用 life_plan 定一段自己主动要做的事，不要只等消息' },
  people: { label: '人物档案', dir: 'people', files: ['events.jsonl'], tool: 'people_heard', prio: 2,
    say: '提到某人的事，用 people_heard 记进人物档案' },
  creation: { hooked: true, label: '作品账本', dir: 'creation', files: ['events.jsonl'], tool: 'work_version', prio: 2,
    say: '作品登记有两路证据：载荷里的路径+内容，或宿主正文那句「Successfully modified file: X」（都要过分类和 mtime 新鲜度）；登记不全自动时 creation 手记一条补上' },
  skill: { label: '技能蒸馏', dir: 'skill', files: ['candidates.jsonl'], tool: 'skill_save', prio: 1,
    say: '走通的多步流程用 skill_save 存成可回放技能' },
  // 自我迭代的账本不在 soul 下，在 hub 里；11-28 装载至今 ledger 一直 0 字节。
  // 根因不是「没人说这条有用」，而是它只在账本已有待验证规则时才落信号，
  // 而规则又只能人手动 evolve_rule_add 才有 —— 先有鸡还是先有蛋。
  // self-evolve v0.3 起：每次执行类工具成败无条件写 evolve-events.jsonl，反复失败自己长出候选。
  evolve: { hooked: true, root: 'D:/AI/memory/hub', label: '自我迭代', dir: 'self-evolve', files: ['evolve-events.jsonl', 'evolve-ledger.jsonl'], tool: 'evolve_rule_add', prio: 8,
    say: '反复失败会自动长出规则候选（v0.3），不用等谁说「这条有用」；想让某条规则立刻进验证池才用 evolve_rule_add' },
}

const SCAN_FILE = 'scan.jsonl'
const NUDGE_FILE = 'nudges.jsonl'
const STATE_FILE = 'state.json'

function readJsonl(f) {
  try {
    return String(fs.readFileSync(f, 'utf8')).split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(x => x && typeof x === 'object')
  } catch { return [] }
}
function appendJsonl(f, o) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, JSON.stringify(o) + '\n', 'utf8') }
function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return {} } }
function writeJson(f, o) {
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true })
    const tmp = f + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(o, null, 2), 'utf8')
    fs.renameSync(tmp, f)   // 原子换，避免半截 state
  } catch { /* 写不进就算了，记账不能拖垮对话 */ }
}

function countRecords(soulDir, cap) {
  let n = 0, newest = 0
  for (const rel of cap.files) {
    const f = cap.root ? path.join(cap.root, rel) : path.join(soulDir, cap.dir, rel)
    try {
      const st = fs.statSync(f)
      if (st.mtimeMs > newest) newest = st.mtimeMs
      const rows = String(fs.readFileSync(f, 'utf8')).split('\n').filter(Boolean)
      n += rows.length
    } catch { /* 文件不存在 = 这条账本还没长出来 */ }
  }
  return { n, newest }
}

/** 判死活：never 从没长过 / stale 凉了 / live 在长。 */
export function liveness(soulDir, cap, cfg, now = Date.now()) {
  const { n, newest } = countRecords(soulDir, cap)
  if (!n) return { status: 'never', n, ageDays: null }
  const ageDays = newest ? Math.max(0, (now - newest) / 86400000) : null
  return { status: ageDays !== null && ageDays > cfg.staleDays ? 'stale' : 'live', n, ageDays }
}

/** 扫全表，按「越该推越靠前」排：死掉的权重高，其次凉了，在长的排最后。 */
export function scanAll(cfg, now = Date.now()) {
  const watch = (cfg && cfg.watch) || WATCH
  const soulDir = (cfg && cfg.soulDir) || DEFAULTS.soulDir
  const c = { ...DEFAULTS, ...(cfg || {}) }
  const out = []
  for (const [id, cap] of Object.entries(watch)) {
    const l = liveness(soulDir, cap, c, now)
    out.push({ id, label: cap.label, tool: cap.tool, prio: cap.prio ?? 3, say: cap.say, hooked: !!cap.hooked, ...l })
  }
  const rank = { never: 0, stale: 1, live: 2 }
  return out.sort((a, b) => rank[a.status] - rank[b.status]
    || (b.prio - a.prio)
    || (a.ageDays ?? 1e9) - (b.ageDays ?? 1e9))
}

/**
 * 选本轮推哪几条。
 * 规则：在长的不推；提醒无效（连续 nudgeCap 轮没动）的不推；已关的不推。
 * 排序：先按「越没长出来 + 越重要」。
 */
export function pickNudges(scanned, state, cfg) {
  const off = state.off || {}
  const stubborn = state.stubborn || {}
  const cand = scanned.filter(c => c.status !== 'live' && !off[c.id] && !stubborn[c.id])
    .sort((a, b) => (b.prio - a.prio) || (a.status === 'never' ? -1 : 1))
  return cand.slice(0, cfg.maxNudgesPerTurn)
}

/** 把待核的提醒和最新扫描对一遍：账本长了 ⇒ 提醒生效。 */
export function settleNudges(pending, scanned, now = Date.now()) {
  const byId = Object.fromEntries(scanned.map(c => [c.id, c]))
  const acted = [], still = []
  for (const n of pending) {
    const c = byId[n.cap]
    if (c && (c.n > (n.n0 ?? 0))) { acted.push({ ...n, actedAt: now }); continue }
    still.push(n)
  }
  return { acted, still }
}

/** 按字节硬截：中文一字 3 字节，切字符会超预算，所以逐行量、不够就砍。 */
function clampBytes(lines, max, tail) {
  const out = []
  let used = 0
  for (const l of lines) {
    const add = Buffer.byteLength(l, 'utf8') + (out.length ? 1 : 0)
    if (used + add > max) break
    out.push(l); used += add
  }
  if (!out.length) out.push('')
  let text = out.join('\n')
  if (tail && Buffer.byteLength(text + tail, 'utf8') <= max) text += tail
  while (Buffer.byteLength(text, 'utf8') > max && text.length > 1) text = text.slice(0, -8)
  return text + '\n'
}

/** 渲染注入段：只一条建议 + 一句实证理由。 */
export function renderNudge(picks, cfg) {
  if (!picks.length) return ''
  const lines = ['【一动】']
  for (const p of picks) {
    const why = p.status === 'never'
      ? `${p.label}账本一条记录都没有`
      : `${p.label}账本已经 ${Math.round(p.ageDays ?? 0)} 天没长新记录`
    lines.push(`- ${p.say}（${why}，${p.tool}）`)
  }
  return clampBytes(lines, cfg.maxInjectBytes, '\n（做了就好，不用回报；连着跳过说明该改自动触发）')
}

export const name = 'dsh-reflex'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}), watch: { ...WATCH, ...((config || {}).watch || {}) } }
  const dir = String(cfg.dataDir || DEFAULT_DIR)
  const log = m => { try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'reflex.log'), `[${new Date().toISOString()}] ${m}\n`, 'utf8') } catch {} }

  log(`boot v0.1.1 dir=${dir} enabled=${cfg.enabled} staleDays=${cfg.staleDays} cap=${cfg.nudgeCap}`)

  const statePath = path.join(dir, STATE_FILE)
  const nudgePath = path.join(dir, NUDGE_FILE)
  const scanPath = path.join(dir, SCAN_FILE)

  const reg = (n, desc, props, req, schema, renderText, exec) => ctx.tools.register({
    name: n, description: desc,
    parameters: { type: 'object', properties: props, required: req },
    output: { schema: { type: 'object', properties: schema, required: ['ok'] }, render: renderText },
    execute: exec,
  })

  /** 全表 + 服从率，一次算清。 */
  function report() {
    const st = readJson(statePath)
    const scanned = scanAll(cfg)
    const nudged = readJsonl(nudgePath)
    const rows = scanned.map(c => {
      const mine = nudged.filter(x => x.cap === c.id)
      const did = mine.filter(x => x.acted).length
      const rate = mine.length ? did / mine.length : null
      return { ...c, nudged: mine.length, acted: did, rate, off: !!(st.off || {})[c.id], stubborn: !!(st.stubborn || {})[c.id] }
    })
    return { rows, scanned, st }
  }

  reg('reflex_status', '看能力接线总表：每个认知能力的账本有没有记录、最近多久没长、提醒过几次、提醒后真去做了的比率（服从率）、以及该转成自动触发的有哪几个。想知道「哪块能力是摆设」就用它。', {
    only_dead: { type: 'boolean' },
  }, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const { rows } = report()
      const list = a.only_dead ? rows.filter(r => r.status !== 'live') : rows
      const lines = [`能力接线 ${rows.length} 项（凉了阈值 ${cfg.staleDays} 天，提醒上限 ${cfg.nudgeCap} 轮）`]
      for (const r of list) {
        const age = r.ageDays === null ? '从没长过' : `${Math.round(r.ageDays)} 天前`
        const rate = r.rate === null ? '没推过' : `${(r.rate * 100).toFixed(0)}%(${r.acted}/${r.nudged})`
        const flag = r.off ? ' [已关]' : r.stubborn ? ' [提醒无效]' : ''
        lines.push(`- ${r.label}｜${r.status === 'live' ? '在长' : r.status === 'stale' ? '凉了' : '空'}｜${r.n} 条·${age}｜服从 ${rate}${flag}`)
      }
      const useless = rows.filter(r => r.stubborn)
      const needHook = useless.filter(r => !r.hooked).map(r => r.label)
      const hookedWait = useless.filter(r => r.hooked).map(r => r.label)
      if (needHook.length) lines.push(`要接代码侧自动触发的（提醒对它没用）：${needHook.join('、')}`)
      if (hookedWait.length) lines.push(`钩子已挂、只等那类事件发生的：${hookedWait.join('、')}（再催也没用，账本空不等于没接）`)
      return { ok: true, text: lines.join('\n') }
    })

  reg('reflex_scan', '立刻重扫一遍所有认知账本（不等节拍），返回每条的死活判定。', {}, [],
    { ok: { type: 'boolean' }, text: { type: 'string' }, never: { type: 'number' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async () => {
      const scanned = scanAll(cfg)
      appendJsonl(scanPath, { at: new Date().toISOString(), caps: scanned.map(c => ({ id: c.id, status: c.status, n: c.n, ageDays: c.ageDays === null ? null : Math.round(c.ageDays) })) })
      const never = scanned.filter(c => c.status === 'never').length
      log(`scan never=${never}/${scanned.length}`)
      return { ok: true, never, text: `扫了 ${scanned.length} 项：${never} 项从没长过，${scanned.filter(c => c.status === 'stale').length} 项凉了` }
    })

  reg('reflex_ack', '刚按提醒做了、或本来就不该推它 —— 手动补一笔。cap 能力 id、did 是否真做了（默认 true）、note 说明。用来修正服从率的漏判。', {
    cap: { type: 'string' }, did: { type: 'boolean' }, note: { type: 'string' },
  }, ['cap'],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const st = readJson(statePath)
      const pending = readJsonl(nudgePath).filter(x => x.cap === a.cap && !x.acted)
      if (!pending.length) return { ok: false, text: `没有待核的 ${a.cap} 提醒` }
      const last = pending[pending.length - 1]
      if (a.did !== false) {
        const rows = readJsonl(nudgePath).map(r => r.id === last.id ? { ...r, acted: true, actedAt: new Date().toISOString(), by: 'ack', note: String(a.note || '').slice(0, 120) } : r)
        fs.writeFileSync(nudgePath, rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8')
        st.stubborn = { ...(st.stubborn || {}), [a.cap]: false }
        writeJson(statePath, st)
        log(`ack acted ${a.cap}`)
        return { ok: true, text: `${a.cap} 记为已做到，提醒无效判定清零` }
      }
      st.off = { ...(st.off || {}), [a.cap]: { at: new Date().toISOString(), reason: String(a.note || '人工判定不该推').slice(0, 120) } }
      writeJson(statePath, st)
      log(`ack skip ${a.cap}`)
      return { ok: true, text: `${a.cap} 的提醒已关掉：${a.note || ''}` }
    })

  reg('reflex_off', '关掉/恢复某个能力的提醒。cap 能力 id、off 布尔（true 关，false 开）、reason 原因。', {
    cap: { type: 'string' }, off: { type: 'boolean' }, reason: { type: 'string' },
  }, ['cap'],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const st = readJson(statePath)
      st.off = st.off || {}
      if (a.off === false) delete st.off[a.cap]
      else st.off[a.cap] = { at: new Date().toISOString(), reason: String(a.reason || '').slice(0, 120) }
      writeJson(statePath, st)
      log(`${a.off === false ? 'on' : 'off'} ${a.cap}`)
      return { ok: true, text: `${a.cap} 提醒已${a.off === false ? '恢复' : '关掉'}` }
    })

  reg('reflex_why', '某个能力为什么没长出来：账本路径、该调的工具、条数、以及它自己日志的最后几行（只读）。', {
    cap: { type: 'string' },
  }, ['cap'],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    async a => {
      const cap = cfg.watch[a.cap]
      if (!cap) return { ok: false, text: `不认识的能力 ${a.cap}（reflex_status 可看全部）` }
      const l = liveness(cfg.soulDir, cap, cfg)
      const base = cap.root || path.join(cfg.soulDir, cap.dir)
      const lines = [`${cap.label}（${a.cap}）`, `账本：${base} · ${cap.files.join(', ')}`, `记录：${l.n} 条 · 状态 ${l.status}`, `该调的工具：${cap.tool}`, `建议做法：${cap.say}`]
      for (const f of cap.files) {
        try {
          const tail = String(fs.readFileSync(path.join(base, f.replace('.jsonl', '.log')), 'utf8')).split('\n').filter(Boolean).slice(-3)
          if (tail.length) lines.push(`它自己的日志尾巴：${tail.join(' ⏎ ').slice(0, 260)}`)
        } catch { /* 没日志就不说 */ }
      }
      return { ok: true, text: lines.join('\n') }
    })

  if (!cfg.enabled) { log('disabled by config'); return }

  ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
    const out = await next()
    try {
      const st = readJson(statePath)
      const scanned = scanAll(cfg)
      st.turn = (st.turn || 0) + 1
      // 先把上几轮欠的提醒核掉：账本长了就算做到
      const pending = readJsonl(nudgePath).filter(x => !x.acted)
      const { acted, still } = settleNudges(pending, scanned)
      if (acted.length) {
        const ids = new Set(acted.map(x => x.id))
        const rows = readJsonl(nudgePath).map(r => ids.has(r.id) ? { ...r, acted: true, actedAt: new Date().toISOString() } : r)
        fs.writeFileSync(nudgePath, rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8')
        st.stubborn = st.stubborn || {}
        for (const a of acted) st.stubborn[a.cap] = false
        log(`acted ${acted.map(x => x.cap).join(',')}`)
      }
      // 挂了这么多轮还没动的：判提醒无效，停推
      for (const s of still) {
        if (st.turn - (s.turn || st.turn) >= cfg.nudgeCap) {
          st.stubborn = st.stubborn || {}
          const hooked = !!scanned.find(c => c.id === s.cap)?.hooked
          st.stubborn[s.cap] = { at: new Date().toISOString(), after: cfg.nudgeCap, sinceTurn: s.turn, hooked }
          log(`stubborn ${s.cap} 推了 ${cfg.nudgeCap} 轮没动 —— ${hooked
            ? '钩子已挂，是那类事件没发生（停推是对的，接代码是错的）'
            : '提醒对它没用，该接自动触发'}`)
        }
      }
      const open = still.filter(s => !((st.stubborn || {})[s.cap])).map(s => s.cap)
      const picks = pickNudges(scanned, { ...st, open }, cfg)
        .filter(c => !open.includes(c.id))
      for (const c of picks) {
        appendJsonl(nudgePath, { id: `nu-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`, cap: c.id, at: new Date().toISOString(), turn: st.turn, n0: c.n, status0: c.status, acted: false, turns: 0 })
      }
      const all = readJsonl(nudgePath).filter(x => x.cap)
      st.nudgeTotal = all.length
      writeJson(statePath, st)
      if (picks.length) {
        const block = renderNudge(picks, cfg)
        if (block && out && Array.isArray(out.contexts)) {
          out.contexts.push({ name: 'reflex:self', order: cfg.order, text: block })
        }
        log(`nudge turn=${st.turn} ${picks.map(x => x.id).join(',')}`)
      }
    } catch (e) { log('assemble failed: ' + (e && e.message)) }
    return out
  })

  log('hooks registered')
}

export default { name, inject, apply, WATCH }
