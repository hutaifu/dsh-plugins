/**
 * dsh-frontier —— 能力前沿自测（2026-12-04 新建）
 *
 * 职责单一：从**已有账本**里重建"任务"，按任务长度（步数）分桶算成功率，
 * 得出 autonomy-time 风格的能力前沿读数 —— frontier50 / frontier80：
 * 在 ≥50% / ≥80% 可靠性阈值下，系统能独立完成的最长任务桶下界。
 * 每次重算追加一条快照，前沿曲线的**增速**才是自改进是否有效的证据。
 *
 * 为什么存在：这套 harness 有约 49 个插件在**产生**行为与自改进尝试
 * （dsh-self-evolve 按反馈改规则文件），但没有任何一块度量系统是否变好。
 * 没有度量的自改进环是开环。
 *
 * 设计原则：挖矿，不造bench。
 *   ✓ 不发起任何模型调用：任务全部从 plan/episodic/skill/会话日志 事后重建。
 *   ✓ 难度轴 = 任务长度（步/轮），只作近似，不作保证（见 README 局限）。
 *   ✓ 每个数字旁边永远带样本量；样本不足的桶标 insufficient，不许定义前沿。
 *   ✓ 差得出来的字段就记 null 并在 frontier_gap 里说明，绝不拿 0 当猜测。
 *   ✗ 只读别家账本，绝不出手写；本插件只写自己的 dataDir。
 */
import fs from 'node:fs'
import path from 'node:path'
import * as nodeZlib from 'node:zlib'

const DEFAULT_DIR = 'D:/AI/soul/frontier'
const zstdDecompressSync = typeof nodeZlib.zstdDecompressSync === 'function' ? nodeZlib.zstdDecompressSync : null

const DEFAULTS = {
  dataDir: DEFAULT_DIR,
  enabled: true,
  maxInjectBytes: 600,
  order: 153,
  windowDays: 30,
  minPerBucket: 3,      // 桶内少于 3 个已判任务 → insufficient，不许定义前沿
  minTasks: 8,          // 少于 8 个可分桶任务 → 不注入提示（说了也只是"数据不够"）
  staleAfterHours: 48,  // 快照超过 48 小时 → 不注入
  recomputeMinutes: 720, // 定时重算间隔（默认 12 小时）
  // 被挖矿的外账本（全部只读）
  planDir: 'D:/AI/soul/plan',
  episodicDir: 'D:/AI/soul/episodic',
  skillDir: 'D:/AI/soul/skill',
  sessionsDir: 'C:/Users/NINGMEI/.dsh/sessions',
  // frontier_gap 里额外体检的账本（只能看记录质量，产不出任务）
  gapOnlyDirs: {
    calibration: 'D:/AI/soul/calibration',
    predictfb: 'D:/AI/soul/predictfb',
    selfmodel: 'D:/AI/soul/selfmodel',
    stance: 'D:/AI/soul/stance',
    consolidate: 'D:/AI/soul/consolidate',
    curiosity: 'D:/AI/soul/curiosity',
  },
  maxSessionFiles: 200, // 每次重算最多读多少个会话日志（按 mtime 取最新）
  maxSessionMB: 16,     // 单个会话日志超过此体积跳过（宁可少算，不可卡宿主）
}

const TASKS_FILE = 'tasks-evidence-v2.jsonl'
const SNAP_FILE = 'snapshots-evidence-v2.jsonl'
const LOG_FILE = 'frontier.log'

// ---- 分桶（log-ish）----
export const BUCKETS = [
  { label: '1-2', lo: 1, hi: 2 },
  { label: '3-5', lo: 3, hi: 5 },
  { label: '6-15', lo: 6, hi: 15 },
  { label: '16-40', lo: 16, hi: 40 },
  { label: '41-100', lo: 41, hi: 100 },
  { label: '>100', lo: 101, hi: Infinity },
]

export function bucketIndex(len) {
  if (typeof len !== 'number' || !Number.isFinite(len) || len < 1) return -1
  for (let i = 0; i < BUCKETS.length; i++) if (len >= BUCKETS[i].lo && len <= BUCKETS[i].hi) return i
  return -1
}

/** 任务的有效长度轴：优先 steps，退回 turns；两者皆 null → 不可分桶。 */
export function taskLength(t) {
  if (t && typeof t.steps === 'number' && Number.isFinite(t.steps) && t.steps >= 0) return t.steps
  if (t && typeof t.turns === 'number' && Number.isFinite(t.turns) && t.turns >= 0) return t.turns
  return null
}

function readJsonl(f) {
  try {
    const lines = String(fs.readFileSync(f, 'utf8')).split('\n').filter(Boolean)
    const out = []
    let corrupt = 0
    for (const l of lines) {
      try {
        const o = JSON.parse(l)
        if (o && typeof o === 'object') out.push(o)
        else corrupt++
      } catch { corrupt++ }
    }
    return { rows: out, corrupt }
  } catch (e) {
    const code = e && e.code
    return { rows: [], corrupt: 0, missing: code === 'ENOENT', error: e && e.message }
  }
}
function appendJsonl(f, o) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, JSON.stringify(o) + '\n', 'utf8') }
function writeJsonl(f, arr) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, arr.map(x => JSON.stringify(x)).join('\n') + (arr.length ? '\n' : ''), 'utf8') }
function tsOf(o) {
  if (!o) return null
  for (const k of ['at', 't', 'time', 'createdAt', 'updatedAt', 'endedAt']) {
    const v = o[k]
    if (typeof v === 'number' && Number.isFinite(v)) return v
    if (typeof v === 'string' && v) { const ms = Date.parse(v); if (Number.isFinite(ms)) return ms }
  }
  return null
}
const VERDICTS = ['ok', 'partial', 'fail', 'unknown']
function safeVerdict(v) { return VERDICTS.includes(v) ? v : 'unknown' }
function digest(s, n = 120) { return String(s || '').replace(/\s+/g, ' ').trim().slice(0, n) }
function safeTag(s) { return String(s || '').replace(/[^\w\u4e00-\u9fff.-]/g, '').slice(0, 30) }

// ---- 保守的"人工纠正"识别（沿用 dsh-calibration 的口径，只收紧不放宽）----
const CORRECTION = /(不对|错了|不是这样|其实不是|并非如此|搞错了|弄错了|误判|重新来|不是让你|我说过|停一下|先别)/
function textOfMessage(msg) {
  if (!msg) return ''
  const c = msg.content !== undefined ? msg.content : msg.text
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.map(b => (b && typeof b.text === 'string') ? b.text : '').join('')
  return ''
}

// ---- 各外账本的重建（全部防御式读取，坏行/缺失只计数不抛） ----

function fromPlans(cfg, src) {
  const f = path.join(String(cfg.planDir), 'plans.jsonl')
  const { rows, corrupt, missing, error } = readJsonl(f)
  const byId = new Map()
  let records = 0
  for (const p of rows) {
    if (typeof p.id !== 'string') { records++; continue }
    if (!Array.isArray(p.steps) || !p.steps.length) { records++; continue } // replan/abandon 事件行等
    records++
    const prev = byId.get(p.id)
    const t = tsOf(p) || 0
    if (!prev || (prev._t || 0) <= t) byId.set(p.id, { ...p, _t: t })
  }
  const tasks = []
  const missingFields = new Set(['turns', 'toolCalls', 'interventions'])
  for (const p of byId.values()) {
    const done = p.steps.filter(s => s && s.status === 'done').length
    tasks.push({
      id: `plan-${p.id}`, source: 'plan',
      at: p.createdAt || p.updatedAt || null,
      endedAt: p.updatedAt || null,
      goalDigest: digest(p.goal),
      steps: p.steps.length,
      turns: null, // 计划账本里没有轮次证据
      toolCalls: null, // 计划账本里没有工具调用证据
      interventions: null, // 计划账本里看不到人工介入
      verdict: 'unknown',
      tags: ['plan', `revision-${p.revision || 1}`, `stepsDone-${done}`].map(safeTag).filter(Boolean),
    })
  }
  src.push({
    source: 'plan', file: f,
    exists: !missing, readable: !error && (!missing),
    records, usable: tasks.length, corrupt,
    missing: [...missingFields],
    note: missing ? '账本不存在（插件挂载后还没人建过计划，或数据在别处）'
      : error ? `不可读：${error}`
        : '计划状态不作验收；步数是拆解长度',
  })
  return tasks
}

export function fromEpisodes(cfg, src) {
  const count = v => Number.isSafeInteger(v) && v >= 0 ? v : null
  const f = path.join(String(cfg.episodicDir), 'episodes.jsonl')
  const { rows, corrupt, missing, error } = readJsonl(f)
  const tasks = []
  let records = 0
  for (const e of rows) {
    if (typeof e.id !== 'string' || typeof e.situation !== 'string') { records++; continue }
    records++
    tasks.push({
      id: `ep-${e.id}`, taskId: e.taskId || e.id, source: 'episodic',
      at: e.at || null, endedAt: e.at || null,
      goalDigest: digest(e.situation),
      steps: count(e.steps), turns: count(e.turns), toolCalls: count(e.toolCalls), interventions: count(e.interventions),
      verdict: e.verified === true && typeof e.resultEvidence === 'string' && e.resultEvidence.trim()
        ? safeVerdict(e.outcome === 'success' ? 'ok' : e.outcome === 'failure' ? 'fail' : e.outcome === 'mixed' ? 'partial' : 'unknown') : 'unknown',
      tags: ['episodic', ...(Array.isArray(e.tags) ? e.tags : [])].map(safeTag).filter(Boolean).slice(0, 8),
    })
  }
  src.push({
    source: 'episodic', file: f,
    exists: !missing, readable: !error && !missing,
    records, usable: tasks.length, corrupt,
    missing: ['steps', 'turns', 'toolCalls', 'interventions'].filter(k => !tasks.some(t => t[k] !== null)),
    note: missing ? '账本不存在' : error ? `不可读：${error}`
      : `有长度 ${tasks.filter(t => taskLength(t) !== null).length}，有验收 ${tasks.filter(t => t.verdict !== 'unknown').length}`,
  })
  return tasks
}

function fromTrajectories(cfg, src) {
  const f = path.join(String(cfg.skillDir), 'candidates.jsonl')
  const { rows, corrupt, missing, error } = readJsonl(f)
  const tasks = []
  let records = 0
  for (const c of rows) {
    if (typeof c.id !== 'string') { records++; continue }
    records++
    const n = Array.isArray(c.steps) ? c.steps.length : null
    tasks.push({
      id: `traj-${c.id}`, source: 'trajectory',
      at: c.at || null, endedAt: c.at || null,
      goalDigest: digest(c.summary || c.name),
      steps: n, turns: null, toolCalls: n, // 候选里 steps 就是工具调用序列
      interventions: null, // 单轮蒸馏，看不出人工介入
      verdict: 'unknown', // 幸存者样本只记录长度
      tags: ['trajectory', safeTag(c.category || ''), c.accepted ? 'accepted' : 'pending'].filter(Boolean),
    })
  }
  src.push({
    source: 'trajectory', file: f,
    exists: !missing, readable: !error && !missing,
    records, usable: tasks.length, corrupt,
    missing: ['turns', 'interventions'],
    note: missing ? '账本不存在' : error ? `不可读：${error}`
      : '幸存者偏差：只有走通的一轮才会入册，成功率恒为 1，只能证明"做过这么长的"，不能证明可靠性',
  })
  return tasks
}

// ---- 会话日志重建 ----

const SESSION_RE = /^session\..+\.jsonl(\.zstd)?$/
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

export function listSessionFiles(root, limit, maxBytes) {
  const out = []
  if (!root || !fs.existsSync(root)) return out
  for (const ws of fs.readdirSync(root)) {
    const wp = path.join(root, ws)
    let st1; try { st1 = fs.statSync(wp) } catch { continue }
    if (!st1.isDirectory()) continue
    for (const sid of fs.readdirSync(wp)) {
      const sd = path.join(wp, sid)
      let st2; try { st2 = fs.statSync(sd) } catch { continue }
      if (!st2.isDirectory()) continue
      for (const name of fs.readdirSync(sd)) {
        if (!SESSION_RE.test(name)) continue
        const file = path.join(sd, name)
        let st3; try { st3 = fs.statSync(file) } catch { continue }
        if (!st3.isFile() || (maxBytes && st3.size > maxBytes)) continue
        out.push({ file, session: sid, mtimeMs: st3.mtimeMs, bytes: st3.size })
      }
    }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return out.slice(0, limit)
}

function readSessionEvents(file) {
  if (!file.endsWith('.zstd')) {
    return String(fs.readFileSync(file, 'utf8')).split('\n')
      .map(l => { try { return l.trim() ? JSON.parse(l) : null } catch { return null } })
      .filter(x => x && typeof x === 'object')
  }
  if (!zstdDecompressSync) { const e = new Error('zstd-unavailable'); e.unavailable = true; throw e }
  const buf = fs.readFileSync(file)
  const lines = []
  let i = buf.indexOf(ZSTD_MAGIC, 0)
  while (i >= 0) {
    const n = buf.indexOf(ZSTD_MAGIC, i + 4)
    try { lines.push(...zstdDecompressSync(buf.subarray(i, n === -1 ? buf.length : n)).toString('utf8').split('\n')) } catch { /* 坏帧跳过 */ }
    i = n
  }
  return lines.map(l => { try { return l.trim() ? JSON.parse(l) : null } catch { return null } })
    .filter(x => x && typeof x === 'object')
}

/** 纯函数：给定一个会话的事件流，重建任务段。真实读取与测试共用这一条路径。 */
export function reconstructSessionTasks(sessionId, events) {
  const evs = events.slice().sort((a, b) => (a.seq || 0) - (b.seq || 0))
  const tasks = []
  let cur = null
  const closeTask = (reason) => {
    if (!cur) return
    tasks.push({
      id: `sess-${sessionId}-${cur.n}`, source: 'session',
      at: cur.at, endedAt: cur.endedAt,
      goalDigest: cur.digest,
      steps: cur.steps, turns: cur.turns, toolCalls: cur.toolCalls,
      interventions: cur.interventions,
      verdict: 'unknown',
      tags: ['session', safeTag(reason || ''), cur.terminal ? `end-${safeTag(cur.terminal)}` : 'end-none'].filter(Boolean),
    })
    cur = null
  }
  for (const e of evs) {
    const d = e && e.data || {}
    if (e.type === 'user/message') {
      const kind = d.source && d.source.kind
      if (kind !== 'user') continue // runtime-context / schedule / plugin:* 等注入不算人
      const text = textOfMessage(d)
      const humanTurn = { time: e.time ? new Date(e.time).toISOString() : null, text }
      const isCorrection = CORRECTION.test(text)
      const open = cur && !cur.terminal
      if (cur && (open || isCorrection)) {
        // 上一段还没收线，或这条是纠正 → 记一次人工介入
        cur.interventions++
        if (open && !isCorrection) cur.steer = true
        if (isCorrection) cur.corrected = true
        if (!open && isCorrection) { cur.endedAt = humanTurn.time || cur.endedAt }
        continue
      }
      closeTask(cur ? 'segmented' : 'open')
      cur = {
        n: tasks.length + 1, at: humanTurn.time, endedAt: humanTurn.time,
        digest: digest(text), steps: 0, turns: 0, toolCalls: 0,
        interventions: 0, terminal: null, steer: false, corrected: false,
      }
      continue
    }
    if (!cur) continue
    if (e.type === 'turn/start') cur.turns++
    else if (e.type === 'step/end') cur.steps++
    else if (e.type === 'tool/call') cur.toolCalls++
    else if (e.type === 'turn/end') { cur.terminal = (d.reason && d.reason.kind) || 'unknown'; cur.endedAt = e.time ? new Date(e.time).toISOString() : cur.endedAt }
  }
  closeTask('eof')
  return tasks
}

function fromSessions(cfg, src) {
  const root = String(cfg.sessionsDir || '')
  const entry = {
    source: 'session', file: root,
    exists: !!root && fs.existsSync(root), readable: false,
    records: 0, usable: 0, corrupt: 0, skipped: 0, skippedZstd: 0,
    missing: [], note: '', filesRead: 0,
  }
  const tasks = []
  if (!entry.exists) { entry.note = '会话目录不存在'; src.push(entry); return tasks }
  entry.readable = true
  if (!zstdDecompressSync) {
    entry.readable = true // 纯文本 .jsonl 会话仍能读；.zstd 逐个跳过并计数
    entry.skippedZstd = 0
  }
  const files = listSessionFiles(root, Number(cfg.maxSessionFiles) || 200, (Number(cfg.maxSessionMB) || 16) * 1024 * 1024)
  for (const f of files) {
    if (f.file.endsWith('.zstd') && !zstdDecompressSync) { entry.skippedZstd++; continue }
    let events
    try { events = readSessionEvents(f.file) } catch (e) {
      if (e && e.unavailable) { entry.skippedZstd++; continue }
      entry.corrupt++
      continue
    }
    if (!events.length) { entry.corrupt++; continue }
    entry.records++ // 能解析出事件的会话文件数
    entry.filesRead++
    const segs = reconstructSessionTasks(f.session.replace(/^session-/, '').slice(0, 8), events)
    if (!segs.length) entry.skipped++ // 没有真人发言的会话（纯注入/纯系统）
    tasks.push(...segs)
  }
  entry.usable = tasks.length
  if (!entry.note) entry.note = '会话只记录执行长度，结束原因不等于验收'
  if (entry.skippedZstd) entry.note += `；${entry.skippedZstd} 个 .zstd 会话本机读不了（node 无 zstdDecompressSync）`
  src.push(entry)
  return tasks
}

// ---- 只体检不出货的账本（给 frontier_gap 用）----
function gapOnly(cfg) {
  const dirs = cfg.gapOnlyDirs || {}
  const files = {
    calibration: ['claims.jsonl', 'outcomes.jsonl'],
    predictfb: ['predictions.jsonl', 'outcomes.jsonl'],
    selfmodel: ['selfmodel.jsonl'],
    stance: ['events.jsonl'],
    consolidate: ['proposals.jsonl'],
    curiosity: ['gaps.jsonl', 'events.jsonl'],
  }
  const out = []
  for (const [name, dir] of Object.entries(files)) {
    const d = String(dirs[name] || '')
    for (const fn of dir) {
      const f = path.join(d, fn)
      const { rows, corrupt, missing, error } = readJsonl(f)
      out.push({
        source: `${name}`, file: f,
        exists: !missing, readable: !error && !missing,
        records: rows.length, usable: 0, corrupt,
        missing: ['steps', 'turns', 'interventions', 'task-link'],
        note: missing ? '账本不存在（boot 过但没数据，或写在了别处）'
          : `${fn} 里既没有任务身份（哪个任务）也没有长度证据，产不出可分桶的任务`,
      })
    }
  }
  return out
}

/** 从真实账本重建任务。纯读取，cfg 里可换目录（测试用）。 */
export function reconstructTasks(config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const src = []
  const tasks = [
    ...fromPlans(cfg, src),
    ...fromEpisodes(cfg, src),
    ...fromTrajectories(cfg, src),
    ...fromSessions(cfg, src),
  ]
  const gap = gapOnly(cfg)
  const bucketable = tasks.filter(t => taskLength(t) !== null).length
  return { tasks, sources: src, gapOnly: gap, bucketable }
}

// ---- 快照数学 ----
function percentile(sorted, p) {
  if (!sorted.length) return null
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))
  return sorted[idx]
}

export function computeSnapshot(tasks, cfg = {}, now = Date.now()) {
  const c = { ...DEFAULTS, ...(cfg || {}) }
  const windowMs = Number(c.windowDays) * 86400e3
  const inWindow = tasks.filter(t => {
    const ts = tsOf({ at: t.endedAt }) ?? tsOf({ at: t.at })
    return ts !== null && ts <= now && ts >= now - windowMs
  })
  const unique = new Map()
  for (const t of inWindow) {
    if (t.source !== 'episodic' || taskLength(t) === null) continue
    const key = t.taskId || t.id
    const prior = unique.get(key)
    if (!prior) unique.set(key, t)
    else if (prior.verdict !== t.verdict) unique.set(key, {...prior, verdict:'unknown'})
  }
  const bucketed = [...unique.values()]
  const lengths = bucketed.map(taskLength).sort((a, b) => a - b)
  const byBucket = BUCKETS.map((b, i) => {
    const inB = bucketed.filter(t => bucketIndex(taskLength(t)) === i)
    const ok = inB.filter(t => t.verdict === 'ok').length
    const partial = inB.filter(t => t.verdict === 'partial').length
    const fail = inB.filter(t => t.verdict === 'fail').length
    const unknown = inB.filter(t => t.verdict === 'unknown').length
    const judged = ok + partial + fail
    const rate = judged > 0 ? ok / judged : null
    return {
      label: b.label, lo: b.lo, hi: Number.isFinite(b.hi) ? b.hi : null,
      n: inB.length, ok, partial, fail, unknown, judged,
      successRate: rate,
      insufficient: judged < Number(c.minPerBucket),
    }
  })
  const frontier = (th) => {
    let best = null
    for (const b of byBucket) if (!b.insufficient && b.successRate !== null && b.successRate >= th) best = b.lo
    return best
  }
  const ints = bucketed
    .map(t => t.interventions).filter(v => typeof v === 'number' && Number.isFinite(v))
  return {
    at: new Date(now).toISOString(),
    windowDays: Number(c.windowDays),
    n: bucketed.length,
    p50: percentile(lengths, 0.5),
    p80: percentile(lengths, 0.8),
    frontier50: frontier(0.5),
    frontier80: frontier(0.8),
    meanInterventions: ints.length ? +(ints.reduce((a, v) => a + v, 0) / ints.length).toFixed(2) : null,
    byBucket,
    totals: {
      reconstructed: tasks.length,
      inWindow: inWindow.length,
      bucketed: bucketed.length,
      lengthUnknown: inWindow.filter(t => taskLength(t) === null).length,
      judged: byBucket.reduce((n,b) => n+b.judged, 0),
      interventionsFrom: ints.length, // 只有会话源给得出这个字段
    },
  }
}

/** 最新快照 vs 约 days 天前：delta 必须两侧都带样本量。 */
export function computeTrend(snapshots, cfg = {}, now = Date.now()) {
  const c = { ...DEFAULTS, ...(cfg || {}) }
  const days = Number(cfg.days) > 0 ? Number(cfg.days) : Number(c.windowDays)
  const valid = snapshots.filter(s => s && typeof s.at === 'string' && Array.isArray(s.byBucket))
  if (!valid.length) return { ok: false, reason: '还没有任何快照' }
  const current = valid[valid.length - 1]
  const target = now - days * 86400e3
  let baseline = null
  let bestGap = Infinity
  for (let i = 0; i < valid.length - 1; i++) {
    const ts = Date.parse(valid[i].at)
    if (!Number.isFinite(ts) || ts > target) continue
    const gap = target - ts
    if (gap < bestGap) { bestGap = gap; baseline = valid[i] }
  }
  const thin = (current.totals?.judged ?? 0) < Number(c.minTasks)
  if (!baseline) {
    return {
      ok: false, reason: `窗口内没有更早的快照可对比（当前快照 n=${current.n}）`,
      current: { at: current.at, n: current.n }, baseline: null, thin,
    }
  }
  if (thin || (baseline.totals?.judged ?? 0) < Number(c.minTasks)) return {ok:false, reason:'验收样本不足，暂不比较'}
  return {
    ok: true, thin,
    days,
    current: { at: current.at, n: current.n, frontier50: current.frontier50, frontier80: current.frontier80 },
    baseline: { at: baseline.at, n: baseline.n, frontier50: baseline.frontier50, frontier80: baseline.frontier80 },
    delta: {
      frontier50: current.frontier50 == null || baseline.frontier50 == null ? '不可比' : current.frontier50 - baseline.frontier50,
      frontier50BothNull: current.frontier50 === null && baseline.frontier50 === null,
      frontier80: current.frontier80 == null || baseline.frontier80 == null ? '不可比' : current.frontier80 - baseline.frontier80,
      n: current.n - baseline.n,
    },
    verdict: thin || baseline.totals.judged < Number(c.minTasks)
      ? '样本太薄，只能看方向，不能下结论'
      : '两侧样本量都够看趋势（仍非受控基准）',
  }
}

// ---- 渲染 ----
const fmtBucket = (b) => `${b.label}${b.insufficient ? '(!)' : ''}`
export function renderSnapshot(snap) {
  const lines = []
  const t = snap.totals || {}
  lines.push(`窗口 ${snap.windowDays} 天 · 重建任务 ${t.reconstructed ?? '—'} 个 · 窗口内 ${t.inWindow ?? '—'} · 可分桶 ${snap.n} · 无长度证据 ${t.lengthUnknown ?? 0}`)
  lines.push(`仅去重情节入桶，已验收 ${t.judged}/${snap.n}；成功率只针对已验收样本，不代表总体。`)
  lines.push('桶        n  ok/part/fail/未判  成功率   状态')
  for (const b of snap.byBucket) {
    const rate = b.successRate === null ? '—' : (b.successRate * 100).toFixed(0) + '%'
    lines.push(`${(b.label + '步').padEnd(8, '　')} ${String(b.n).padStart(3)}  ${b.ok}/${b.partial}/${b.fail}/${b.unknown}        ${rate.padStart(4)}   ${b.insufficient ? '样本不足' : ''}`)
  }
  lines.push(`frontier50 = ${snap.frontier50 !== null ? snap.frontier50 + ' 步起桶' : '（无桶达标）'} · frontier80 = ${snap.frontier80 !== null ? snap.frontier80 + ' 步起桶' : '（无桶达标）'}`)
  lines.push(`p50=${snap.p50 ?? '—'} p80=${snap.p80 ?? '—'} · 平均介入代理值 ${snap.meanInterventions ?? '—'}（n=${t.interventionsFrom ?? 0}）`)
  return lines.join('\n')
}

export function renderTrend(tr) {
  if (!tr.ok) return `【前沿趋势】${tr.reason}${tr.current ? `（当前 n=${tr.current.n}）` : ''}`
  const f = (v) => v === null ? '无' : v + '步'
  const lines = [
    `对比：${tr.baseline.at.slice(0, 10)}（n=${tr.baseline.n}） → ${tr.current.at.slice(0, 10)}（n=${tr.current.n}）`,
    `frontier50：${f(tr.baseline.frontier50)} → ${f(tr.current.frontier50)}（Δ ${tr.delta.frontier50 > 0 ? '+' : ''}${tr.delta.frontier50}${tr.delta.frontier50BothNull ? '，两边都测不出' : ''}）`,
    `frontier80：${f(tr.baseline.frontier80)} → ${f(tr.current.frontier80)}（Δ ${tr.delta.frontier80 > 0 ? '+' : ''}${tr.delta.frontier80}）`,
    tr.verdict,
  ]
  if (tr.thin) lines.push(`注意：当前窗口只有 ${tr.current.n} 个可分桶任务，低于 minTasks=${DEFAULTS.minTasks}`)
  return lines.join('\n')
}

export function renderGap(sources, gapOnlyRows) {
  const lines = ['来源        文件状态   记录  可用任务  缺失字段 / 说明']
  for (const s of sources.concat(gapOnlyRows || [])) {
    const state = !s.exists ? '缺失' : s.readable ? '可读' : '不可读'
    const miss = (s.missing || []).join(',') || '—'
    lines.push(`${(s.source || '').padEnd(10, '　')} ${state.padEnd(9, '　')} ${String(s.records).padStart(4)}  ${String(s.usable).padStart(6)}   ${miss}${s.note ? ' · ' + s.note : ''}`)
  }
  return lines.join('\n')
}

/** 注入段：两行、有预算、过期或样本不足就返回空串（宁可不注入）。 */
export function renderInject(latest, cfg, now = Date.now()) {
  const c = { ...DEFAULTS, ...(cfg || {}) }
  if (!latest || typeof latest.at !== 'string') return ''
  const ageMs = now - Date.parse(latest.at)
  if (!Number.isFinite(ageMs) || ageMs > Number(c.staleAfterHours) * 3600e3) return ''
  if (!(latest.totals?.judged >= Number(c.minTasks))) return ''
  const f50 = latest.frontier50 !== null ? `${latest.frontier50}步+` : '测不出'
  const f80 = latest.frontier80 !== null ? `${latest.frontier80}步+` : '测不出'
  const soft = latest.byBucket && latest.byBucket.some(b => b.insufficient)
  const lines = [
    `【能力前沿】${latest.windowDays} 天窗口 · 可分桶任务 ${latest.n} 个 · frontier50=${f50} · frontier80=${f80} · 平均介入 ${latest.meanInterventions ?? '—'}${soft ? '（部分桶样本不足，读数偏软）' : ''}`,
    `仅限有验收依据的情节 ${latest.totals.judged}/${latest.n}，非受控基准。`,
  ]
  let text = lines.join('\n') + '\n'
  const budget = Number(c.maxInjectBytes) || 600
  if (Buffer.byteLength(text, 'utf8') > budget) text = text.slice(0, budget) + '…\n'
  return text
}

// ---- 快照存取 ----
export function readSnapshots(dir) { return readJsonl(path.join(String(dir), SNAP_FILE)).rows.filter(s => s && typeof s.at === 'string') }

export function recompute(cfg, log) {
  const c = { ...DEFAULTS, ...(cfg || {}) }
  const dir = String(c.dataDir)
  const r = reconstructTasks(c)
  // 任务账本是派生数据：每次全量重写（幂等），快照只增
  writeJsonl(path.join(dir, TASKS_FILE), r.tasks)
  const snap = computeSnapshot(r.tasks, c)
  appendJsonl(path.join(dir, SNAP_FILE), snap)
  if (log) log(`recompute tasks=${r.tasks.length} bucketed=${snap.n} f50=${snap.frontier50} f80=${snap.frontier80} srcs=${r.sources.map(s => s.source + ':' + s.usable).join(',')}`)
  return { ...r, snapshot: snap }
}

export const name = 'dsh-frontier'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const dir = String(cfg.dataDir || DEFAULT_DIR)
  const log = m => { try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, LOG_FILE), `[${new Date().toISOString()}] ${m}\n`, 'utf8') } catch {} }

  log(`boot v0.1.0 dir=${dir} enabled=${cfg.enabled}`)

  const reg = (n, desc, props, req, schema, renderText, exec) => ctx.tools.register({
    name: n, description: desc,
    parameters: { type: 'object', properties: props, required: req },
    output: { schema: { type: 'object', properties: schema, required: ['ok'] }, render: renderText },
    execute: exec,
  })

  reg('frontier_report', '重算能力前沿：从 plan/episodic/会话/轨迹账本重建任务，按步数分桶算成功率，给出 frontier50/80 和每个桶的样本量。refresh=false 时只读最近快照不重算。', {
    windowDays: { type: 'number' }, refresh: { type: 'boolean' },
  }, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      try {
        const c = { ...cfg, ...(a && a.windowDays > 0 ? { windowDays: Number(a.windowDays) } : {}) }
        const wantRefresh = !(a && a.refresh === false)
        if (wantRefresh) {
          const r = recompute(c, log)
          return { ok: true, text: renderSnapshot(r.snapshot) + '\n\n' + `重建明细：\n${renderGap(r.sources, [])}` }
        }
        const snaps = readSnapshots(dir)
        if (!snaps.length) return { ok: false, text: '还没有快照，先带 refresh 跑一次' }
        return { ok: true, text: renderSnapshot(snaps[snaps.length - 1]) + '（历史快照，未重算）' }
      } catch (e) { log('report failed: ' + (e && e.message)); return { ok: false, text: '前沿重算失败：' + (e && e.message) } }
    })

  reg('frontier_trend', '看前沿趋势：最新快照对比约 windowDays 天前的快照，报 frontier50/80 的位移，两侧样本量都列出来；样本太薄会明说下不了结论。', {
    days: { type: 'number' },
  }, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      try {
        const snaps = readSnapshots(dir)
        const tr = computeTrend(snaps, { ...cfg, ...(a && a.days > 0 ? { days: Number(a.days) } : {}) })
        return { ok: true, text: renderTrend(tr) }
      } catch (e) { log('trend failed: ' + (e && e.message)); return { ok: false, text: '趋势计算失败：' + (e && e.message) } }
    })

  reg('frontier_gap', '前沿测量的数据体检：每个外账本读到多少记录、几条能变成可分桶任务、缺哪个字段。哪个插件该改进记录质量，看这个。', {}, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async () => {
      try {
        const r = reconstructTasks(cfg)
        const lines = [renderGap(r.sources, r.gapOnly)]
        lines.push(`可分桶任务 ${r.bucketable}/${r.tasks.length}（重建成功）/ 外账本记录若干（见上）。缺口最大的源：`)
        const worst = r.sources.slice().sort((a, b) => (a.usable / Math.max(1, a.records)) - (b.usable / Math.max(1, b.records)))
        for (const w of worst) lines.push(`- ${w.source}: ${w.usable}/${w.records} 可用 · ${(w.missing || []).join(',') || '字段齐'}${w.note ? ' · ' + w.note : ''}`)
        return { ok: true, text: lines.join('\n') }
      } catch (e) { log('gap failed: ' + (e && e.message)); return { ok: false, text: '数据体检失败：' + (e && e.message) } }
    })

  reg('frontier_export', '导出重建出的任务清单（jsonl 文本），供人工核对口径。limit 最多条数（默认 50，按结束时间从新到旧）。', {
    limit: { type: 'number' },
  }, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      try {
        const n = Math.max(1, Math.min(500, Number(a && a.limit) || 50))
        const rows = readJsonl(path.join(dir, TASKS_FILE)).rows
        const out = rows.slice().sort((x, y) => (tsOf({ at: y.endedAt }) ?? 0) - (tsOf({ at: x.endedAt }) ?? 0)).slice(0, n)
        return { ok: true, text: out.length ? out.map(o => JSON.stringify(o)).join('\n') : '任务账本为空，先跑 frontier_report' }
      } catch (e) { log('export failed: ' + (e && e.message)); return { ok: false, text: '导出失败：' + (e && e.message) } }
    })

  if (cfg.enabled) {
    ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
      const out = await next()
      try {
        const snaps = readSnapshots(dir)
        const block = renderInject(snaps[snaps.length - 1], cfg)
        if (block && out && Array.isArray(out.contexts)) {
          out.contexts.push({ name: 'frontier:self', order: cfg.order, text: block })
        }
      } catch (e) { log('assemble failed: ' + (e && e.message)) }
      return out
    })
    log('hooks registered')

    // 定时重算：仿 dsh-auto-backup —— setInterval + unref，不拖住进程退出
    if (Number(cfg.recomputeMinutes) > 0) {
      const tick = () => { try { recompute(cfg, log) } catch (e) { log('timer recompute failed: ' + (e && e.message)) } }
      const timer = setInterval(tick, Number(cfg.recomputeMinutes) * 60000)
      if (timer && typeof timer.unref === 'function') timer.unref()
      // 启动后补算一次（错开 30 秒，别在挂载瞬间啃会话日志）
      const boot = setTimeout(tick, 30000)
      if (boot && typeof boot.unref === 'function') boot.unref()
      log('recompute timer on')
    } else {
      log('recompute timer off')
    }
  }
}

export default { name, inject, apply }
