/**
 * dsh-inject-audit —— 注入块的出处审计与「按成本回收」度量（2026-12 新建）
 *
 * 职责单一：记录每一轮有哪些插件往 system prompt 里塞了块（谁、多少字节、内容指纹），
 * 事后用**免费的字面判据**核对回答到底有没有用上，攒成账本，供工具查询排名。
 * 它只度量，不折叠、不裁剪——折叠是 dsh-workspace 的事，边界清楚。
 *
 * 补的是什么：
 *   ~30 个插件各自每轮往提示里塞一块，各有预算、各有 order，但没有任何人知道
 *   哪一块**真的影响过回答**。历次瘦身靠目测和猜，还出过「装了但从不加载」的事。
 *   本插件把猜换成证据：每块有 sha1 指纹（重复注入可查）、有 usage 判定（字面命中可查）、
 *   有 wasted bytes 排名（谁最该先下线一目了然）。
 *
 * 设计要点：
 *   ✓ 捕获在 system-prompt/assemble：先 await next()，再防御性遍历 out.contexts 记账。
 *   ✓ 判用在 session/event（宿主实打实发的钩子）：攒 assistant/message 的正文，
 *     turn/end 时对本轮块做 tokenization 判定；answer 没来就在**下一轮 assemble 开头**补判。
 *   ✓ 判定便宜且确定：不调 LLM。distinctive-token 命中 >= minDistinctHits，
 *     或块里的专名/数字在回答里逐字出现。用户 query 里就有的词不算信号。
 *   ✓ 默认安静：injectEnabled 默认 false，审计插件自己加噪音是笑话；开注入也只报最差一家。
 *   ✓ 只增账本（jsonl 追加），blocks.jsonl 超 maxRows 用临时文件+rename 原子截尾。
 *   ✗ 不写宿主消息数组、不挂 llm/stream、不折叠别人的块、不猜没见过的钩子。
 *
 * 钩子证据（写码前实地 grep 到的，不是发明的）：
 *   - ctx.on('session/event', (session, event))：宿主 dsh-session/lib/index.js 里
 *     callbackArgs = [this, event]，经 collectSessionCallbacks('session/event', ...) 派发；
 *     dsh-hippocampus/index.js:204 就是这么用的，且 event.type === 'assistant/message'
 *     时读 event.data.message（SessionEventMap：{ turn, step, message, ... }）。
 *   - 'agent/turn-stopping' 存在（dsh-agent-loop/lib/index.js:967 dispatch.serial，
 *     payload { turn, signal }），但**不带回答文本**，所以不用它判用。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const DEFAULT_DIR = 'D:/AI/soul/injectaudit'

const DEFAULTS = {
  dataDir: DEFAULT_DIR,
  enabled: true,
  injectEnabled: false,      // 默认关：审计者先闭嘴，按需再开口
  maxInjectBytes: 500,       // 注入开启时最多塞这么多字节
  order: 152,
  maxRows: 20000,            // blocks.jsonl 行数上限，超了截尾
  minDistinctHits: 2,        // 判 used 需要的 distinctive token 命中数
  staleTurns: 20,            // 同一 hash 连续 >= N 轮不变 → stale（几乎肯定是死重）
  deadMaxAgeHours: 48,       // 某源超过 N 小时没有新块记录 → dead
  aggDays: 30,               // 聚合窗口默认天数
}

const BLOCKS_FILE = 'blocks.jsonl'
const USES_FILE = 'uses.jsonl'
const STATE_FILE = 'state.json'
const LOG_FILE = 'injectaudit.log'

function blocksPath(dir) { return path.join(dir, BLOCKS_FILE) }
function usesPath(dir) { return path.join(dir, USES_FILE) }
function statePath(dir) { return path.join(dir, STATE_FILE) }

/** 一切读都容忍缺文件：账本没建 = 空表，绝不抛。 */
export function readJsonl(f) {
  try {
    return String(fs.readFileSync(f, 'utf8')).split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(x => x && typeof x === 'object')
  } catch { return [] }
}
export function appendJsonl(f, o) {
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.appendFileSync(f, JSON.stringify(o) + '\n', 'utf8')
}
export function readState(dir) {
  try { return JSON.parse(fs.readFileSync(statePath(dir), 'utf8')) } catch { return {} }
}
export function writeState(dir, s) {
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(statePath(dir), JSON.stringify(s, null, 2), 'utf8')
  } catch {}
}
export function readBlocks(dir) { return readJsonl(blocksPath(dir)).filter(b => typeof b.id === 'string') }
export function readUses(dir) { return readJsonl(usesPath(dir)).filter(u => typeof u.id === 'string') }

/** 短 sha1 指纹：同内容跨轮重复一眼可查。 */
export function shortHash(text) {
  return crypto.createHash('sha1').update(String(text || ''), 'utf8').digest('hex').slice(0, 12)
}

/**
 * 原子截尾：行数达到 maxRows 时，留尾部一半，临时文件写好后 rename 覆盖。
 * 崩在 rename 前 → 原文件原样；崩在 rename 后 → 新文件已就位。不会写出半截账本。
 */
export function rotateIfNeeded(dir, cfg, log) {
  const st = readState(dir)
  const cap = Math.max(10, Number(cfg.maxRows) || DEFAULTS.maxRows)
  if ((Number(st.blockRows) || 0) < cap) return false
  const f = blocksPath(dir)
  const tmp = f + '.tmp'
  try {
    const lines = String(fs.readFileSync(f, 'utf8')).split('\n').filter(Boolean)
    const keep = lines.slice(-Math.max(1, Math.floor(lines.length / 2)))
    fs.writeFileSync(tmp, keep.length ? keep.join('\n') + '\n' : '', 'utf8')
    fs.renameSync(tmp, f)
    st.blockRows = keep.length
    writeState(dir, st)
    if (log) log(`rotate blocks ${lines.length} -> ${keep.length}`)
    return true
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }) } catch {}
    if (log) log('rotate failed: ' + (e && e.message))
    return false
  }
}

// ---------- 分词与判据（便宜、确定、零 LLM） ----------

/** 中英混合分词：CJK 串拆二字组，拉丁取 >=3 字符词，数字取 >=2 位串。全小写。 */
export function tokenize(text) {
  const s = String(text || '').toLowerCase()
  const out = new Set()
  for (const m of s.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = m[0]
    for (let i = 0; i + 2 <= run.length; i++) out.add(run.slice(i, i + 2))
  }
  for (const m of s.matchAll(/[a-z][a-z0-9_-]{2,}|\d{2,}/g)) out.add(m[0])
  return out
}

/** 逐字核验的候选：首字母大写的拉丁词（专名样貌）与数字串（含小数/千分位）。 */
export function verbatims(text) {
  const s = String(text || '')
  const out = new Set()
  for (const m of s.matchAll(/[A-Z][A-Za-z][\w-]+/g)) out.add(m[0])
  for (const m of s.matchAll(/\d[\d.,]{1,}\d/g)) out.add(m[0])
  return [...out]
}

/**
 * 判一个 turn 内每块是否「被用上」。
 * distinctive = 本轮里出现块数 <= max(1, floor(n/3)) 的 token —— 到处都有的词没信号；
 * 用户 query 里就有的 token 也不算 —— 那叫回显，不叫用上。
 * used 条件：distinctive 命中 >= minHits，或专名/数字在回答里逐字出现。
 */
export function judgeTurn(rows, answer, query, minHits = 2) {
  const ansToks = tokenize(answer)
  const qToks = tokenize(query)
  const ansStr = String(answer || '')
  const qStr = String(query || '')
  const n = Array.isArray(rows) ? rows.length : 0
  if (!n) return []
  const sharedMax = Math.max(1, Math.floor(n / 3))
  const tokSets = rows.map(r => tokenize(r && r._text))
  const freq = new Map()
  for (const set of tokSets) for (const t of set) freq.set(t, (freq.get(t) || 0) + 1)
  const judged = []
  for (let i = 0; i < n; i++) {
    const row = rows[i]
    if (!row || typeof row.id !== 'string') continue
    const matched = []
    for (const t of tokSets[i]) {
      if ((freq.get(t) || 0) > sharedMax) continue     // 多块共享 → 没区分度
      if (qToks.has(t)) continue                        // 用户自己说的 → 回显
      if (ansToks.has(t)) matched.push(t)
    }
    const vb = []
    for (const v of (Array.isArray(row._verbatims) ? row._verbatims : [])) {
      if (ansStr.includes(v) && !qStr.includes(v)) vb.push(v)
    }
    if (matched.length >= Math.max(1, Number(minHits) || 2) || vb.length) {
      judged.push({ id: row.id, matched: [...new Set([...matched, ...vb])].slice(0, 12) })
    }
  }
  return judged
}

// ---------- 聚合（纯函数，测试直接喂行） ----------

function inWindow(at, cutoff) {
  const t = Date.parse(at || '')
  return Number.isFinite(t) ? t >= cutoff : true // 没时间戳的行放行，不误丢
}

/** 按源聚合：turns/bytes/使用率/浪费字节/一词判语。按浪费字节降序。 */
export function aggregate(blocks, uses, { days = 30, now = Date.now(), lastJudgedTurn = 0 } = {}) {
  const cutoff = now - days * 86400000
  const usedKeys = new Set()
  for (const u of uses || []) {
    if (!u || typeof u.id !== 'string' || !inWindow(u.at, cutoff)) continue
    usedKeys.add(u.turn + ':' + u.id)
  }
  const byName = new Map()
  for (const b of blocks || []) {
    if (!b || typeof b.name !== 'string' || typeof b.id !== 'string') continue
    if (!inWindow(b.at, cutoff)) continue
    let e = byName.get(b.name)
    if (!e) { e = { turns: new Set(), usedTurns: new Set(), bytes: 0, wasted: 0 }; byName.set(b.name, e) }
    e.turns.add(Number(b.turn) || 0)
    const bytes = Number(b.bytes) || 0
    e.bytes += bytes
    if (usedKeys.has(b.turn + ':' + b.id)) e.usedTurns.add(Number(b.turn) || 0)
    else if ((Number(b.turn) || 0) <= lastJudgedTurn) e.wasted += bytes // 已判过且没命中才算浪费
  }
  const out = []
  for (const [name, e] of byName) {
    const judged = [...e.turns].filter(t => t <= lastJudgedTurn).length
    const usedRate = judged > 0 ? e.usedTurns.size / judged : null
    let verdict
    if (judged === 0) verdict = '待观察'
    else if (usedRate >= 0.5) verdict = '核心'
    else if (usedRate >= 0.2) verdict = '有用'
    else if (usedRate > 0) verdict = '边缘'
    else verdict = '死重'
    out.push({
      name, turns: e.turns.size, bytes: e.bytes, wasted: e.wasted,
      judgedTurns: judged, usedTurns: e.usedTurns.size, usedRate, verdict,
    })
  }
  return out.sort((a, b) => b.wasted - a.wasted || b.bytes - a.bytes)
}

/** stale：同一 (name, hash) 在 >= staleTurns 个不同 turn 出现——每轮注入同一坨文本。 */
export function detectStale(blocks, staleTurns = 20) {
  const g = new Map()
  for (const b of blocks || []) {
    if (!b || typeof b.hash !== 'string' || typeof b.name !== 'string') continue
    const k = b.name + '|' + b.hash
    let e = g.get(k)
    if (!e) { e = { name: b.name, hash: b.hash, turns: new Set(), bytes: 0, head: String(b.head || '') }; g.set(k, e) }
    e.turns.add(Number(b.turn) || 0)
    e.bytes = Number(b.bytes) || e.bytes
  }
  const out = []
  for (const e of g.values()) {
    if (e.turns.size >= Math.max(2, Number(staleTurns) || 20)) {
      out.push({ name: e.name, hash: e.hash, turns: e.turns.size, bytes: e.bytes, head: e.head })
    }
  }
  return out.sort((a, b) => b.turns - a.turns)
}

/** dead：账本里出现过、但超过 maxAgeHours 没再产出任何块的源（装上了却没挂载/加载也会落在这）。 */
export function detectDead(blocks, { now = Date.now(), hours = 48 } = {}) {
  const last = new Map()
  const count = new Map()
  for (const b of blocks || []) {
    if (!b || typeof b.name !== 'string') continue
    const t = Date.parse(b.at || '')
    const v = Number.isFinite(t) ? t : 0
    if (!last.has(b.name) || v > last.get(b.name)) last.set(b.name, v)
    count.set(b.name, (count.get(b.name) || 0) + 1)
  }
  const out = []
  for (const [name, t] of last) {
    const ageHours = t > 0 ? (now - t) / 3600000 : Infinity
    if (ageHours >= Math.max(1, Number(hours) || 48)) {
      out.push({ name, lastAt: t > 0 ? new Date(t).toISOString() : '', ageHours: Number.isFinite(ageHours) ? Math.round(ageHours) : null, blocks: count.get(name) || 0 })
    }
  }
  return out.sort((a, b) => (b.ageHours ?? Infinity) - (a.ageHours ?? Infinity))
}

/** 日趋势：每天注入字节、判过字节、命中字节、命中率。 */
export function trend(blocks, uses, { days = 7, now = Date.now(), lastJudgedTurn = 0 } = {}) {
  const cutoff = now - days * 86400000
  const usedKeys = new Set()
  for (const u of uses || []) if (u && typeof u.id === 'string') usedKeys.add(u.turn + ':' + u.id)
  const byDay = new Map()
  for (const b of blocks || []) {
    if (!b || typeof b.at !== 'string') continue
    const t = Date.parse(b.at)
    if (!Number.isFinite(t) || t < cutoff) continue
    const day = b.at.slice(0, 10)
    let e = byDay.get(day)
    if (!e) { e = { day, bytes: 0, blocks: 0, judgedBytes: 0, usedBytes: 0 }; byDay.set(day, e) }
    const bytes = Number(b.bytes) || 0
    e.bytes += bytes; e.blocks += 1
    if ((Number(b.turn) || 0) <= lastJudgedTurn) {
      e.judgedBytes += bytes
      if (usedKeys.has(b.turn + ':' + b.id)) e.usedBytes += bytes
    }
  }
  return [...byDay.values()]
    .sort((a, b) => (a.day < b.day ? -1 : 1))
    .map(e => ({ ...e, usedRate: e.judgedBytes > 0 ? e.usedBytes / e.judgedBytes : null }))
}

// ---------- 用户输入提取（与 dsh-workspace/extractQuery 同一路数，本包不跨目录 import） ----------

function textOf(c) {
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.map(x => (typeof x === 'string' ? x : x && typeof x.text === 'string' ? x.text : '')).join(' ').trim()
  if (c && typeof c === 'object' && typeof c.text === 'string') return c.text
  return ''
}
function isNoise(s) {
  return /SCHEDULE REMINDER|runtime context|Time sampled while preparing|^\s*#\s*SELF|\[WATCH|\[TIMER/i.test(String(s || ''))
}
/** 递归挖当前轮用户消息（照搬 dsh-workspace extractQuery 的思路）。挖不到返回空串。 */
export function extractQuery(assembly, aCtx) {
  const seen = new Set()
  let best = ''
  const KEYS = ['messages', 'message', 'input', 'latest', 'last', 'turns', 'history',
    'session', 'agent', 'context', 'state', 'conversation', 'thread', 'transcript']
  const visit = (node, depth) => {
    if (!node || depth > 5 || typeof node !== 'object' || seen.has(node)) return
    seen.add(node)
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) visit(node[i], depth + 1)
      return
    }
    const role = node.role || node.kind || node.author
    const content = node.content !== undefined ? node.content : (node.parts !== undefined ? node.parts : undefined)
    if ((role === 'user' || role === 'human') && content !== undefined) {
      const s = textOf(content)
      if (s && !isNoise(s) && s.length > best.length) best = s
      return
    }
    for (const k of KEYS) if (k in node) visit(node[k], depth + 1)
  }
  try { visit(assembly, 0); visit(aCtx, 0) } catch {}
  return best.slice(0, 300)
}

// ---------- 渲染 ----------

function fmtBytes(n) {
  const v = Number(n) || 0
  return v >= 1024 ? (v / 1024).toFixed(1) + 'KB' : v + 'B'
}
function fmtRate(r) { return r === null || r === undefined ? '—' : (r * 100).toFixed(0) + '%' }

/** 按 UTF-8 字节裁剪。slice 数字符，中文一字 3 字节，会放进行 3 倍预算。 */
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

/** 注入开启时的唯一一句话：最差一家 + 浪费字节。 */
export function renderWorst(agg, cfg) {
  if (!agg || !agg.length) return ''
  const w = agg[0]
  if (w.verdict === '待观察') return ''
  const lines = [
    `【注入审计】近${cfg.aggDays}天最大浪费源：${w.name}`,
    `注入 ${w.turns} 轮 / ${fmtBytes(w.bytes)}，使用率 ${fmtRate(w.usedRate)}，浪费 ${fmtBytes(w.wasted)}（${w.verdict}）`,
    '详情跑 audit_show / audit_dead；本插件默认不注入。',
  ]
  let text = lines.join('\n') + '\n'
  if (Buffer.byteLength(text, 'utf8') > cfg.maxInjectBytes) text = clampBytes(text, cfg.maxInjectBytes)
  return text
}

export const name = 'dsh-inject-audit'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const dir = String(cfg.dataDir || DEFAULT_DIR)
  const log = m => {
    try {
      fs.mkdirSync(dir, { recursive: true })
      fs.appendFileSync(path.join(dir, LOG_FILE), `[${new Date().toISOString()}] ${m}\n`, 'utf8')
    } catch {}
  }

  log(`boot v0.1.0 dir=${dir} enabled=${cfg.enabled} injectEnabled=${cfg.injectEnabled}`)

  const reg = (n, desc, props, req, schema, renderText, exec) => ctx.tools.register({
    name: n, description: desc,
    parameters: { type: 'object', properties: props, required: req },
    output: { schema: { type: 'object', properties: schema, required: ['ok'] }, render: renderText },
    execute: exec,
  })

  // ---- 工具 ----

  reg('audit_show', '注入审计总表（只读）：近 N 天每个注入源的注入轮数、总字节、被用上轮次占比、浪费字节（从未被命中的块），按浪费降序——最大的问题排最前。', {
    days: { type: 'number' }, limit: { type: 'number' },
  }, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const days = Math.max(1, Math.min(365, Number(a.days) || cfg.aggDays))
      const limit = Math.max(1, Math.min(60, Number(a.limit) || 15))
      const st = readState(dir)
      const agg = aggregate(readBlocks(dir), readUses(dir), { days, lastJudgedTurn: Number(st.lastJudgedTurn) || 0 })
      if (!agg.length) return { ok: true, text: '账本还是空的——插件挂载后每轮 assemble 都会记块。' }
      const lines = [`注入审计（近 ${days} 天，共 ${agg.length} 个源，取前 ${Math.min(limit, agg.length)}）：`,
        '源 | 轮数 | 注入 | 使用率 | 浪费 | 判语']
      for (const e of agg.slice(0, limit)) {
        lines.push(`${e.name} | ${e.turns} | ${fmtBytes(e.bytes)} | ${fmtRate(e.usedRate)} | ${fmtBytes(e.wasted)} | ${e.verdict}`)
      }
      lines.push(`（判据=字面命中，量「有没有被提及」不是因果贡献；已判 ${Number(st.lastJudgedTurn) || 0} 轮）`)
      return { ok: true, text: lines.join('\n') }
    })

  reg('audit_source', '查看某个注入源最近记录的块首句（head），眼验它到底往提示里塞了什么。（只读）', {
    name: { type: 'string' }, limit: { type: 'number' },
  }, ['name'],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const n = Math.max(1, Math.min(50, Number(a.limit) || 8))
      const name = String(a.name || '')
      const rows = readBlocks(dir).filter(b => b.name === name).slice(-n)
      if (!rows.length) return { ok: true, text: `源「${name}」没有记录（名字要总表里的原样）。` }
      const lines = [`【${name}】最近 ${rows.length} 条：`]
      for (const b of rows) lines.push(`- t${b.turn} ${fmtBytes(b.bytes || 0)} hash=${b.hash}：${b.head || ''}`)
      return { ok: true, text: lines.join('\n') }
    })

  reg('audit_dead', '找死重（只读）：一是超过 N 小时没再产出任何块的源（挂了不干活的那种），二是同一内容指纹连续多轮不变、每轮都注入同一句话的 stale 块。', {
    maxAgeHours: { type: 'number' },
  }, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const hours = Math.max(1, Number(a.maxAgeHours) || cfg.deadMaxAgeHours)
      const rows = readBlocks(dir)
      const dead = detectDead(rows, { hours })
      const stale = detectStale(rows, cfg.staleTurns)
      const lines = []
      lines.push(`静默源（${hours}h 无新块）：${dead.length ? '' : '无'}`)
      for (const d of dead.slice(0, 20)) lines.push(`- ${d.name}：最后记录 ${d.lastAt || '没时间戳'}（${d.ageHours === null ? '很久' : d.ageHours + 'h'} 前），共 ${d.blocks} 块`)
      lines.push(`stale 块（同 hash 不变 >= ${cfg.staleTurns} 轮）：${stale.length ? '' : '无'}`)
      for (const s of stale.slice(0, 20)) lines.push(`- ${s.name} hash=${s.hash} 连续 ${s.turns} 轮 · ${fmtBytes(s.bytes)}/轮：${s.head}`)
      if (!dead.length && !stale.length) lines.push('（没有明显死重——或者样本还太少，先看 audit_show。）')
      return { ok: true, text: lines.join('\n') }
    })

  reg('audit_trend', '注入量与命中率的日趋势（只读）：每天注入多少字节、判过多少、命中多少，看瘦身是不是真的在起效。', {
    days: { type: 'number' },
  }, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const days = Math.max(1, Math.min(90, Number(a.days) || 7))
      const st = readState(dir)
      const t = trend(readBlocks(dir), readUses(dir), { days, lastJudgedTurn: Number(st.lastJudgedTurn) || 0 })
      if (!t.length) return { ok: true, text: `近 ${days} 天没有记录。` }
      const lines = [`近 ${days} 天注入趋势：`, '日期 | 注入 | 块数 | 命中率']
      for (const e of t) lines.push(`${e.day} | ${fmtBytes(e.bytes)} | ${e.blocks} | ${fmtRate(e.usedRate)}`)
      return { ok: true, text: lines.join('\n') }
    })

  if (!cfg.enabled) { log('disabled: no hooks'); return }

  // ---- 捕获 + 判用 ----
  // pending：本轮 assemble 记下的块，等 session/event 攒回答，turn/end 时判。
  let pending = null

  const markJudged = (turn, rows, answer, query, reason) => {
    try {
      const hits = judgeTurn(rows, answer, query, cfg.minDistinctHits)
      const f = usesPath(dir)
      const at = new Date().toISOString()
      for (const h of hits) appendJsonl(f, { id: h.id, turn, at, matched: h.matched })
      const st = readState(dir)
      st.lastJudgedTurn = Math.max(Number(st.lastJudgedTurn) || 0, turn)
      st.useRows = (Number(st.useRows) || 0) + hits.length
      st.updatedAt = at
      writeState(dir, st)
      log(`judge t${turn} used=${hits.length}/${rows.length} (${reason})`)
    } catch (e) { log('judge failed: ' + (e && e.message)) }
  }
  const doJudge = reason => {
    if (!pending || pending.judged) return
    const { turn, rows, query, answer } = pending
    pending = null
    if (!rows.length) return
    if (!String(answer || '').trim()) {
      log(`judge t${turn} skip：没攒到回答（${reason}），本轮不计`)
      return
    }
    markJudged(turn, rows, answer, query, reason)
  }

  ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
    const out = await next()
    try {
      // 兜底：上一轮 turn/end 没赶上（回答缺失/进程重启）→ 在本轮开头补判。
      if (pending) doJudge('lazy-next-assemble')
      const st = readState(dir)
      const turn = (Number(st.lastTurn) || 0) + 1
      const contexts = out && Array.isArray(out.contexts) ? out.contexts : []
      const query = extractQuery(assembly, aCtx)
      const rows = []
      let i = 0
      for (const c of contexts) {
        const text = c && typeof c.text === 'string' ? c.text : ''
        if (!text.trim()) continue
        const row = {
          id: `t${turn}#${i}`, turn, at: new Date().toISOString(),
          name: String((c && c.name) || '未署名'),
          order: Number(c && c.order) || 0,
          bytes: Buffer.byteLength(text, 'utf8'),
          hash: shortHash(text),
          chars: text.length,
          head: text.replace(/\s+/g, ' ').trim().slice(0, 80),
        }
        appendJsonl(blocksPath(dir), row)
        rows.push({ ...row, _text: text, _verbatims: verbatims(text) })
        i++
      }
      st.lastTurn = turn
      st.blockRows = (Number(st.blockRows) || 0) + rows.length
      st.updatedAt = new Date().toISOString()
      writeState(dir, st)
      pending = { turn, rows, query, answer: '', judged: false }
      rotateIfNeeded(dir, cfg, log)
      if (cfg.injectEnabled) {
        const agg = aggregate(readBlocks(dir), readUses(dir), { days: cfg.aggDays, lastJudgedTurn: Number(st.lastJudgedTurn) || 0 })
        const block = renderWorst(agg, cfg)
        // 规则一：只推 {name, order, text} 对象进 out.contexts，永不碰宿主消息数组。
        if (block && out && Array.isArray(out.contexts)) {
          out.contexts.push({ name: 'injectaudit:self', order: cfg.order, text: block })
        }
      }
      log(`assemble t${turn} blocks=${rows.length} query=${query ? '有' : '无'}`)
    } catch (e) { log('assemble failed: ' + (e && e.message)) }
    return out
  })

  // session/event 是宿主 emit（dsh-session: callbackArgs=[session,event]），同步、无 next。
  ctx.on('session/event', (session, event) => {
    try {
      if (!pending || !event) return
      if (event.type === 'assistant/message') {
        const content = event.data && event.data.message && event.data.message.content
        if (Array.isArray(content)) {
          for (const b of content) {
            if (b && b.type === 'text' && typeof b.text === 'string') pending.answer += b.text
          }
        }
      } else if (event.type === 'turn/end') {
        doJudge('turn/end')
      }
    } catch (e) { log('session/event failed: ' + (e && e.message)) }
  })

  log('hooks registered: assemble + session/event')
}

export default { name, inject, apply }
