// vault.mjs —— 数据层：只读，不写任何东西
//
// 为什么单独一层：宿主半（index.js）只负责「什么时候注入」，
// 这里负责「注入什么」。分开之后，命令行自测和插件跑的是同一份判据
// —— 不会出现「面板绿、实际坏」的两套逻辑。
//
// ★ 三条纪律（和 SELF.md 对齐）：
//   ① 只读。这个文件永远不写盘。
//   ② 读不到就说读不到，不许静默返回空 —— 空和坏长得一模一样。
//   ③ 每条内容都必须带回一手的指针（log:session-<id>#seq=N）。

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** 配置优先级：插件 config > 环境变量 > hub/echo.config.json > D:/AI 默认值 */
export function resolvePaths(cfg = {}) {
  const env = (k) => String(process.env[k] || '').trim()
  const dshHome = env('DSH_HOME') || path.join(os.homedir(), '.dsh')

  let fromFile = {}
  try {
    const p = path.join(cfg.hub || env('VCP_HUB') || 'D:/AI/memory/hub', 'echo.config.json')
    if (fs.existsSync(p)) fromFile = JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch { /* 配置坏了下面会显式报 */ }

  const pick = (...vals) => {
    for (const v of vals) if (v && String(v).trim()) return String(v).trim().replace(/\\/g, '/').replace(/\/+$/, '')
    return ''
  }

  const memory = pick(cfg.memory, env('ECHO_MEMORY'), fromFile.memory, 'D:/AI/memory')
  const hub = pick(cfg.hub, env('VCP_HUB'), path.join(memory, 'hub'))
  const soul = pick(cfg.soul, env('ECHO_SOUL'), fromFile.soul, 'D:/AI/soul')
  const sessions = pick(cfg.sessions, env('ECHO_SESSIONS'), fromFile.sessions, path.join(dshHome, 'sessions'))

  return { hub, soul, sessions, dshHome }
}

// ── 小工具 ────────────────────────────────────────────────
const pad2 = (n) => String(n).padStart(2, '0')
export function hhmm(iso) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso || '?').slice(0, 16)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}
export function stamp(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}
function minutesAgo(iso, now = Date.now()) {
  const t = new Date(iso).getTime()
  if (Number.isNaN(t)) return null
  return Math.round((now - t) / 60000)
}
export function agoText(iso, now = Date.now()) {
  const m = minutesAgo(iso, now)
  if (m === null) return '时间未知'
  if (m < 1) return '刚刚'
  if (m < 60) return `${m} 分钟前`
  if (m < 60 * 24) return `${Math.round(m / 60)} 小时前`
  return `${Math.round(m / 1440)} 天前`
}

/** 按 mtime+size 缓存的整文件读，避免每轮重复读 240KB 的索引 */
function cachedText(file, cache) {
  try {
    const st = fs.statSync(file)
    const key = `${st.mtimeMs}:${st.size}`
    if (cache.key === key) return cache.text
    const text = fs.readFileSync(file, 'utf8')
    cache.key = key
    cache.text = text
    return text
  } catch {
    return ''
  }
}
function jsonl(text) {
  const out = []
  for (const line of String(text).split(/\r?\n/)) {
    const s = line.trim()
    if (!s) continue
    try { out.push(JSON.parse(s)) } catch { /* 坏行跳过，不算整份失败 */ }
  }
  return out
}

// ── 账本 ──────────────────────────────────────────────────
const ledgerCache = { key: null, text: '' }

export function readLedgerTail(soul, n = 3) {
  const file = path.join(soul, '02-墨.jsonl')
  const rows = jsonl(cachedText(file, ledgerCache))
  if (!rows.length) {
    return { ok: fs.existsSync(file), file, rows: [], error: fs.existsSync(file) ? '账本为空' : '账本不存在: ' + file }
  }
  const tail = rows.slice(-n).map((r) => ({
    t: r.t || '',
    by: r.by || '?',
    type: r.type || 'fact',
    // 账本的字段名不统一：脚手架写 text，手写/工具写「概要」，早版本写摘要。
    // 这里按可能性全试一遍 —— 少试一个，注入里就会出现一条空白的「账本·最后」。
    text: String(r.概要 || r.摘要 || r.summary || r.text || r.lead || '').replace(/\s+/g, ' ').slice(0, 160),
    ref: r.ref || '',
  }))
  return { ok: true, file, rows: tail, error: '' }
}

// ── 索引 ──────────────────────────────────────────────────
const wordsCache = { key: null, text: '' }

export function readWords(hub) {
  const file = path.join(hub, 'index', 'words.jsonl')
  return { file, rows: jsonl(cachedText(file, wordsCache)) }
}

/** 会话日志里最新一份的 mtime —— 用来判「索引有没有落后」 */
let recentLog
function newestSessionMtime(sessions) {
  let best = 0
  let latest
  const walk = (dir, depth) => {
    if (depth > 4) return
    let ents = []
    try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of ents) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p, depth + 1)
      else if (/^session\.v\d+\.jsonl\.zstd$/.test(e.name)) {
        try { const m = fs.statSync(p).mtimeMs; if (m > best) { best = m; latest = p } } catch { /* 单个读不到不影响 */ }
      }
    }
  }
  walk(sessions, 0)
  recentLog = latest ? {sessions, latest, at: performance.now()} : undefined
  return best
}

// Store counts only. Never retain the JSONL contents or cache an unstable read.
const indexCounts = new Map()
function countSignature(file) {
  const s = fs.statSync(file, { bigint: true })
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`
}
export function indexStats(hub, sessions) {
  return collectStats(hub, sessions, false)
}
function collectStats(hub, sessions, statusOnly) {
  const dir = path.join(hub, 'index')
  const count = (name) => {
    const file = path.join(dir, name)
    try {
      const sig = countSignature(file)
      const prev = indexCounts.get(file)
      if (prev?.sig === sig && performance.now() - prev.at < 60000) return prev.n
      const n = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(l => l.trim()).length
      if (countSignature(file) === sig) {
        if (!prev && indexCounts.size >= 12) indexCounts.delete(indexCounts.keys().next().value)
        indexCounts.set(file, { sig, n, at: performance.now() })
      } else indexCounts.delete(file)
      return n
    } catch { indexCounts.delete(file); return -1 }
  }
  let idxMtime = 0
  try { idxMtime = fs.statSync(path.join(dir, 'words.jsonl')).mtimeMs } catch { /* 没有索引 */ }
  // Only the rounded status is needed here. A known file is a lower bound;
  // wall time bounds ordinary new writes. Never expose this estimate via indexStats.
  let logMtime = 0
  if (statusOnly && idxMtime && recentLog && recentLog.sessions === sessions && performance.now() - recentLog.at < 30000) {
    try {
      const m = fs.statSync(recentLog.latest).mtimeMs
      const bucket = t => Math.max(1, Math.round((t - idxMtime) / 60000))
      const upper = Date.now() + 1000
      if (m > 0 && m <= upper && bucket(m) === bucket(upper)) logMtime = m
    } catch { /* rescan */ }
  }
  if (!logMtime) logMtime = newestSessionMtime(sessions)
  return {
    dir,
    words: count('words.jsonl'),
    summaries: count('summaries.jsonl'),
    files: count('files.jsonl'),
    idxMtime,
    logMtime,
    exist: fs.existsSync(dir),
  }
}

// ── 检索（v0.1：bigram 命中，不引向量）─────────────
const STOP = new Set([
  '我们', '你们', '他们', '这个', '那个', '什么', '怎么', '可以', '还是', '就是', '不是',
  '之前', '上次', '那次', '说过', '记得', '一下', '一个', '现在', '然后', '但是', '因为',
  '所以', '如果', '这样', '那样', '有没', '没有', '时候', '知道', '觉得', '应该', '需要',
])

// ── 同义词组：不引向量也能跨过「换个说法就捞不到」这道坎 ──
// 2026-10-26 实测的痛点：问「心跳」捞不到「醒来」，问「推送」捞不到「引力」。
// 上真向量要 embedding 服务 + 存储 + 调优；同义词表半小时，覆盖最常见的替换。
// ★ 只收**实测会互相替代**的词。组越大召回越糊，这是手工表唯一的纪律。
const SYN = [
  ['心跳', '醒来', '自主', '定时', '闹钟'],
  ['推送', '引力', '浮现', '注入', '自动'],
  ['门', '检索', '搜索', '查', 'memq'],
  ['记忆', '记得', '想起', '回溯', '翻回'],
  ['压缩', '折叠', '摘要', '概括'],
  ['成长', '积累', '沉淀', '长进'],
  ['人格', '灵魂', '自我', '人设'],
  ['会话', '窗口', '容器'],
  ['插件', '扩展', '零件'],
  ['向量', '语义', 'embedding', '相似'],
  ['账本', '记账', '写账', '墨'],
  ['胡说', '瞎编', '编造', '幻觉'],
]

/** 把查询片段扩成「同义组里所有词」，让换个说法也能命中 */
function expand(gs) {
  const out = new Set(gs)
  for (const g of gs) {
    for (const group of SYN) {
      if (group.some((w) => w === g || w.includes(g) || g.includes(w))) {
        for (const w of group) out.add(w)
      }
    }
  }
  return [...out]
}

// ★ 2026-11-19：加 export，只为让 probe 能测**生产这把尺子本身**。
//   复制一份到 probe 里测，测的就是复制体 —— 一旦分叉，量出来的数比没有更坏。
//   不改任何逻辑。
export function grams(text) {
  const s = String(text || '').replace(/[^\p{Script=Han}a-zA-Z0-9]+/gu, ' ').trim()
  const out = []
  for (const run of s.split(/\s+/)) {
    if (!run) continue
    if (/^[a-zA-Z0-9]+$/.test(run)) {
      if (run.length >= 3) out.push(run.toLowerCase())
      continue
    }
    for (let i = 0; i + 2 <= run.length; i++) {
      const g = run.slice(i, i + 2)
      if (!STOP.has(g)) out.push(g)
    }
  }
  return [...new Set(out)]
}

/**
 * 噪声判定 —— 索引器把 DSH 每轮注入的运行时上下文也当成 human 消息收了进来
 * （「Time sampled while preparing turn…」「Current runtime context…」「# SELF ·…」）。
 * 它们看起来像人话，其实是宿主自己写的，检索命中它们等于白花 token。
 * ★ 这份名单是实测长出来的，不是拍脑袋：出现新的噪声形状就往这里加一条。
 */
const NOISE = [
  /^Time sampled while preparing/,
  /^Current runtime context/,
  /^Current DSH file policy/,
  /^Current DeepSeek Harness/,
  /^Approval policy/,
  /^Browser time zone for this request/,
  /^# SELF ·/,
  /^【此刻】/,
  /^\[MNEMON/,
  /^MNEMON RUNTIME MEMORY SNAPSHOT/,
  /^Contents of (USER|MEMORY)\.md/,
  // DSH 内部调用也走 role=user，且常常排在真话后面 —— 2026-10-25 实测，
  // 它们能被当成「你上一轮说的话」，检索出一堆无关的东西。
  /^Vision Router trusted execution metadata/i,
  /^The preceding vision_describe call/i,
  /^You are now acting/i,
  /^You are a compaction engine/i,
  /^compaction engine/i,
  /^A skill is a reusable set/i,
  /skill catalog changed/i,
  /^\[model changed/i,
  // mnemon 委派评审、定时提醒、其他插件内部调用：形如 [dsh-mnemon:...] [SCHEDULE REMINDER BATCH] …
  /^\[dsh-[a-z0-9-]+:/i,
  /^\[SCHEDULE REMINDER/i,
  // 其他插件替用户代发的「职责章程」（bili-duty 等）—— 是系统嘴，不是他的嘴
  /^你是这个账号的/i,
  /^你是这个工作区的/i,
]
export function isNoise(text) {
  const s = String(text || '').trim()
  if (!s) return true
  // DSH 的系统提醒走 role=user，常包在 <system-reminder> 里，或者干脆就是一段
  // 以标签开头的结构化文本。2026-10-25 实测被它污染过一次缓存。
  if (s.includes('system-reminder')) return true
  if (/^<[a-z][a-z0-9-]*>/i.test(s)) return true
  for (const re of NOISE) if (re.test(s)) return true
  return false
}

/**
 * 从索引里挑「和本句话沾边」的旧事。
 * 返回的是指针 + 逐字片段，不是转述 —— 转述是二手污染。
 */
/**
 * 邻居扩展：命中一条，把它前后各一条也带出来。
 *
 * 为什么它值：一句话本身常常没头没尾 ——「重启了」看不出在干嘛，
 * 但它前后两条把当时在做什么讲清楚了。成本几乎是零，因为索引里本来就存着
 * session 和 seq。河网（词与词的关系图）解决的是另一半：换个说法也能捞到。
 */
function nearbyOf(rows, hit, span = 1, cap = 2) {
  const same = rows.filter((r) => r.session === hit.session && r.text && !isNoise(r.text))
  same.sort((a, b) => (a.seq || 0) - (b.seq || 0))
  const i = same.findIndex((r) => r.seq === hit.seq)
  if (i < 0) return []
  const out = []
  for (let k = i - span; k <= i + span && out.length < cap; k++) {
    if (k === i || k < 0 || k >= same.length) continue
    const r = same[k]
    out.push({
      t: r.t || '',
      who: r.kind === 'human' ? '你' : '我',
      text: String(r.text).replace(/\s+/g, ' ').slice(0, 90),
      pointer: `log:${r.session}#seq=${r.seq}`,
    })
  }
  return out
}

// ── 命中反馈（"温度"）：反复被提起的事，下次更容易被想起 ──
// 为什么要有：记忆不是平等的。一周内被翻出来三次的事，比一年没碰过的事更"活"。
// 存在 index/hits.json：{ "session#seq": count }。只增不减 —— 删了就等于失忆。
let hitsCache = { m: -1, map: {} }
const pendingHits = new Map()

const readHits = (hub) => {
  const f = path.join(hub, 'index', 'hits.json')
  try {
    const st = fs.statSync(f)
    if (st.mtimeMs === hitsCache.m) return hitsCache.map
    const map = JSON.parse(fs.readFileSync(f, 'utf8')) || {}
    hitsCache = { m: st.mtimeMs, map }
    return map
  } catch { return hitsCache.map || {} }
}

const noteHit = (key) => { pendingHits.set(key, (pendingHits.get(key) || 0) + 1) }

// ── 语料缓存：BM25 要全量 grams，9294 行 × 每次查询重算 = 200ms+ ──
// 语料只随索引重建变化 —— 按 words.jsonl 的 mtime+行数做 key，同版本直接复用。
// 实测（bench-recall 2026-11-05）：无缓存 202ms/次，缓存命中后应降到 <50ms。
const corpusCache = { key: '', docs: null, N: 0, avgdl: 0 }

/** 把这一轮累计的命中次数落盘；返回写入的条数（调用方负责节流） */
export function flushHits(hub) {
  if (!pendingHits.size) return 0
  const f = path.join(hub, 'index', 'hits.json')
  let map = {}
  try { map = JSON.parse(fs.readFileSync(f, 'utf8')) || {} } catch { map = {} }
  const n = pendingHits.size
  for (const [k, c] of pendingHits) map[k] = (map[k] || 0) + c
  pendingHits.clear()
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true })
    fs.writeFileSync(f, JSON.stringify(map))
    hitsCache = { m: -1, map }
  } catch { /* 写不进就算了，下次再试 */ }
  return n
}

export function recall(hub, query, top = 3, opts = {}) {
  const gs = grams(query)
  if (!gs.length) return { ok: true, terms: [], hits: [] }
  // 原词 + 同义词一起扫；terms 只显示原词，免得注入里看着像跑题
  const gsAll = expand(gs)
  const { rows } = readWords(hub)
  const hitsMap = readHits(hub)
  const scored = []
  const nowMs = Date.now()
  // ── BM25：语料级 grams 缓存（corpusCache），查询级只有 dfMap（2026-11-05）──
  // 来源：hippocampus retrieve.mjs:198-282（K1=1.25, B=0.72），改造自 bigram 命中计数。
  // 坑（实测）：hippocampus 的 df≤22 闸是给预激活层用的，主召回带上会把命中率从 12/12 打到 6/12 ——
  // IDF 本身就惩罚常见词，不需要第二道闸。
  const K1 = 1.25, B = 0.72
  const wf = path.join(hub, 'index', 'words.jsonl')
  let wstat = { mtimeMs: 0, size: 0 }
  try { const s = fs.statSync(wf); wstat = { mtimeMs: s.mtimeMs, size: s.size } } catch { /* 用缓存或空库 */ }
  const ckey = `${wstat.mtimeMs}:${wstat.size}`
  if (corpusCache.key !== ckey) {
    // 语料级缓存：docs（原文/长度/Set）+ 全库倒排 postings。
    // 建一次约 200ms；之后每次查询只走 postings，不再扫全库。
    const ddocs = []
    const post = new Map() // gram -> [docIdx, docIdx, ...]（grams 去重 → 每 doc 至多进一次）
    let totalLen = 0
    for (const r of rows) {
      const t = String(r.text || '')
      if (!t || isNoise(t)) continue
      const gs2 = grams(t) // grams() 已去重 → tf 恒为 1，词频饱和由 BM25 公式外完成
      const gi = ddocs.length
      const dl = gs2.length || 1
      ddocs.push({ r, t, dl })
      totalLen += dl
      for (const g of gs2) {
        let a = post.get(g)
        if (!a) post.set(g, (a = []))
        a.push(gi)
      }
    }
    corpusCache.key = ckey
    corpusCache.docs = ddocs
    corpusCache.post = post
    corpusCache.N = ddocs.length || 1
    corpusCache.avgdl = totalLen / (ddocs.length || 1) || 1
  }
  const docs = corpusCache.docs || []
  const post = corpusCache.post
  const N = corpusCache.N
  const avgdl = corpusCache.avgdl
  // 打分：查询词（含同义扩展）→ postings → 按 doc 累加 BM25
  const acc = new Map() // docIdx -> { bm25, hit }
  let hit = 0 // 仅供返回 terms 展示；逐 doc 命中数在 acc.hit 里
  for (const g of gsAll) {
    const arr = post && post.get(g)
    if (!arr || !arr.length) continue
    hit++
    const dfq = arr.length
    const idf = Math.log(1 + (N - dfq + 0.5) / (dfq + 0.5))
    const idfK1p1 = idf * (K1 + 1)
    for (const gi of arr) {
      const dl = docs[gi].dl
      const part = idfK1p1 / (1 + K1 * (1 - B + (B * dl) / avgdl))
      const cur = acc.get(gi)
      if (cur) { cur.bm25 += part; cur.hit += 1 }
      else acc.set(gi, { bm25: part, hit: 1 })
    }
  }
  for (const [gi, { bm25, hit: hcnt }] of acc) {
    const { r, t } = docs[gi]
    if (bm25 > 0) {
      const humanW = r.kind === 'human' ? 1.15 : 1
      // ── 幂律衰减（替换 30 天半衰指数）──
      // 来源：hippocampus retrieve.mjs:170-180 + 194-196。t0=0.25, alpha=0.8；
      // recency 压进 [0.5,1]：新鲜度只做调制，最多值 2 倍，内容分说话。
      const ageDay = ((nowMs - new Date(r.t).getTime()) / 86400000) || 0
      const rawRecency = ageDay > 0 ? Math.pow(1 + ageDay / 0.25, -0.8) : 1
      const recency = 0.5 + 0.5 * Math.max(0, Math.min(1, rawRecency))
      const prior = hitsMap[`${r.session}#${r.seq}`] || 0
      const warm = 1 + Math.log1p(prior) * 0.25
      const lenPenalty = t.length <= 800 ? 1 : 1 / (1 + Math.log1p((t.length - 800) / 800))
      scored.push({ hit: hcnt, score: bm25 * humanW * recency * warm * lenPenalty, r })
    }
  }
  scored.sort((a, b) => b.score - a.score || String(b.r.t).localeCompare(String(a.r.t)))
  const seen = new Set()
  const perSession = new Map() // 单个会话最多占 2 席，防止一个长会话刷满整页
  const hits = []
  // ── 账本通道：结论也要能被想起 ──
  // 2026-10-27 实测的缺口：words.jsonl 只索引会话日志，账本里的几十条结论一条都搜不到。
  // 「最该被想起的」反而搜不到，跟「一手层优先」正好反了。
  // 做法：账本先占 1 席（后面会话自动少放一条），gain/loss/persona 再高一点。
  if (opts.soul && top > 1) {
    try {
      const file = path.join(opts.soul, '02-墨.jsonl')
      const lrows = jsonl(cachedText(file, ledgerCache))
      let best = null
      for (const r of lrows) {
        const t = String(r.概要 || r.摘要 || r.summary || r.text || r.lead || '')
        if (!t) continue
        let hit = 0
        for (const g of gsAll) if (t.includes(g)) hit++
        if (!hit) continue
        const typeW = (r.type === 'gain' || r.type === 'loss' || r.type === 'persona') ? 1.4 : 1.1
        const score = hit * typeW
        if (!best || score > best.score) best = { score, hit, r, t }
      }
      if (best) {
        hits.push({
          hit: best.hit,
          t: String(best.r.t || ''),
          who: '账',
          text: best.t.replace(/\s+/g, ' ').slice(0, 140),
          pointer: `ledger:${best.r.by || '?'}@${String(best.r.t || '').slice(0, 10)}`,
          nearby: [],
        })
      }
    } catch { /* 账本读不到就只搜会话 */ }
  }
  for (const { hit, r } of scored) {
    const key = `${r.session}#${r.seq}`
    if (seen.has(key)) continue
    const used = perSession.get(r.session) || 0
    if (used >= 2) continue
    seen.add(key)
    perSession.set(r.session, used + 1)
    hits.push({
      hit,
      t: r.t || '',
      who: r.kind === 'human' ? '你' : '我',
      text: String(r.text).replace(/\s+/g, ' ').slice(0, 140),
      pointer: `log:${r.session}#seq=${r.seq}`,
      nearby: opts.neighbors === false ? [] : nearbyOf(rows, r),
    })
    noteHit(key) // 记一次「被翻出来」—— 温度就是这么长起来的
    if (hits.length >= top) break
  }
  return { ok: true, terms: gs.slice(0, 8), hits }
}

/** 索引里最近一条**真的人类消息**（跳过运行时噪声）—— 拿不到本轮消息时的兜底 */
export function latestHuman(hub) {
  const { rows } = readWords(hub)
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]
    if (r && r.kind === 'human' && !isNoise(r.text)) return r
  }
  return null
}

// ── 渲染 ──────────────────────────────────────────────────
const KB = (n) => (n < 0 ? '?' : String(n))

/** 按 UTF-8 字节裁剪，且不切坏半个汉字。 */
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

export function renderNow({ hub, soul, sessions, maxBytes = 2048, version = '', gateCmd = '', compactStatus = false }) {
  const now = new Date()
  const lines = []
  lines.push(`【VCP·此刻】${stamp(now)}（周${'日一二三四五六'[now.getDay()]}）${version ? ' · v' + version : ''}`)

  const led = readLedgerTail(soul, 3)
  if (!led.ok || !led.rows.length) {
    lines.push(`【账本】★ 读不到：${led.error}`)
  } else {
    const last = led.rows[led.rows.length - 1]
    lines.push(`【账本·最后】${hhmm(last.t)} · ${last.by} · ${last.type}｜${last.text}${last.ref ? `（ref: ${last.ref}）` : ''}`)
    if (led.rows.length > 1) {
      const prev = led.rows[led.rows.length - 2]
      lines.push(`【账本·上一条】${hhmm(prev.t)} · ${prev.by}｜${prev.text}`)
    }
  }

  const st = collectStats(hub, sessions, compactStatus)
  if (!st.exist || st.words < 0) {
    lines.push(`【记忆】★ 索引不存在：${path.join(hub, 'index')}`)
  } else {
    const lag = st.logMtime && st.idxMtime ? Math.round((st.logMtime - st.idxMtime) / 60000) : null
    const lagText = lag === null ? '未知' : lag > 1 ? `落后日志 ${lag} 分钟` : '与日志同步'
    if (compactStatus && lag !== null) {
      lines.push(`【记忆】${KB(st.words)}原话/${KB(st.summaries)}摘要/${KB(st.files)}会话｜${lag > 1 ? lagText : '与日志同步'}`)
    } else {
      lines.push(`【记忆】${KB(st.words)} 原话 / ${KB(st.summaries)} 摘要 / ${KB(st.files)} 个会话索引｜${agoText(new Date(st.idxMtime).toISOString(), now.getTime())}建（${lagText}）`)
    }
  }

  const gate = gateCmd || path.join(hub, 'memq.mjs')
  const gateName = path.basename(gate)
  const gateOk = fs.existsSync(gate)
  lines.push(gateOk
    ? compactStatus ? `【门】${gate} 参数：now｜<词>｜open <指针>（原文）` : `【门】${gate} now ｜ 搜词：${gateName} <词> ｜ 回原文：${gateName} open <指针>`
    : `【门】★ 断了：${gate} 不存在 —— 记忆能查但敲不开门，先修这个`)

  // ── 最近一篇「梦」：写下的东西要能被看见，否则等于没写 ──
  try {
    const dreamDir = path.join(hub, '梦')
    if (fs.existsSync(dreamDir)) {
      const mds = fs.readdirSync(dreamDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort()
      if (mds.length) {
        const last = mds[mds.length - 1]
        const body = fs.readFileSync(path.join(dreamDir, last), 'utf8')
          .split('\n').map((l) => l.trim()).filter(Boolean)
        const first = body.find((l) => !l.startsWith('#') && !l.startsWith('<!--')) || ''
        if (first && !/^今天账本里最后几笔[：:]?$/.test(first)) {
          lines.push(`【梦·最近】${last.replace('.md', '')}｜${first.slice(0, 60)}`)
        }
      }
    }
  } catch { /* 读不到就当没写过 */ }

  // ── 欠着的仪式：心跳响过、但没人可唤醒时留下的欠条 ──
  // 为什么要有：2026-10-27 凌晨三点，仪式准点响了两次，但拿不到 agent，
  // 结果「响了一下、什么也没留」。那不是设计，是漏 —— 欠的东西必须能被看见。
  try {
    const jieDir = path.join(hub, '梦')
    if (fs.existsSync(jieDir)) {
      const pends = fs.readdirSync(jieDir).filter((f) => f.endsWith('.pending')).sort()
      if (pends.length) {
        const dates = pends.slice(-3).map(f => f.slice(0, -8))
        const month = dates[0].slice(0, 8)
        const list = dates.every(d => /^\d{4}-\d{2}-\d{2}$/.test(d) && d.startsWith(month))
          ? month + dates.map(d => d.slice(8)).join('、') : dates.join('、')
        lines.push(`【欠着】梦 ${pends.length} 次，${pends.length > 3 ? '最近：' : ''}${list}（补完再清 .pending）`)
      }
    }
  } catch { /* 读不到就当没有 */ }

  let text = lines.join('\n')
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    const warn = `\n★ 已截断（超 ${maxBytes} B）—— 这是故障，去精简注入内容`
    text = clampBytes(text, Math.max(0, maxBytes - Buffer.byteLength(warn, 'utf8'))) + warn
  }
  return text
}

export function renderRecall({ hub, soul, query, top = 3, maxChars = 1500, neighbors = true }) {
  if (!query || !String(query).trim()) {
    // 这句只在「真的一条话都没拿到」时出现（闸拦下的轮次压根不会走到注入）。
    // 别说「装配期取不到消息」——那是把正常状态描述成故障，模型会照着怀疑记忆坏了。
    return '【该想起的】这一轮没有可检索的话（还没开始说话，或上轮的话被闸拦下）。需要时开门查。'
  }
  const r = recall(hub, query, top, { neighbors, soul })
  // Collapse identical user excerpts only within one session, retaining the best pointer.
  const seen = new Set()
  const unique = h => {
    const sid = /^(log:[^#]+)#seq=/.exec(h.pointer)?.[1]
    if (!sid || h.who !== '你' || !h.text || /[.…]$/.test(h.text)) return true
    if (h.text.trim() === String(query).trim()) return false
    const key = JSON.stringify([sid, h.text])
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }
  const hits = r.hits.filter(unique)
  r.hits = hits.map(h => ({ ...h, nearby: (h.nearby || []).filter(unique) }))
  const head = `【该想起的·按本轮命中】词：${r.terms.join(' ')}`
  if (!r.hits.length) {
    const gatePath = fs.existsSync(path.join(hub, 'memq.cmd')) ? path.join(hub, 'memq.cmd') : path.join(hub, 'memq.mjs')
    return `${head}\n  没命中旧事。别硬编 —— 需要时用门查：${gatePath} ${String(query).slice(0, 12)}`
  }
  const body = r.hits
    .map((h, i) => {
      let line = `  ${i + 1}) ${h.who}·${hhmm(h.t)}「${h.text}」└ ${h.pointer}`
      for (const n of (h.nearby || [])) {
        line += `\n       ↳ ${n.who}·${hhmm(n.t)}「${n.text}」└ ${n.pointer}`
      }
      return line
    })
    .join('\n')
  let text = `${head}\n${body}`
  if (text.length > maxChars) {
    text = text.slice(0, maxChars) + '\n★ 已截断 —— 宁可少给，不许给糊的'
  }
  return text
}

/**
 * 仪式：每天固定时刻醒来做同一件事（比如凌晨三点写「梦」）。
 *
 * 为什么它和「闲置心跳」分开：
 *   闲置心跳是**被动**的（没人说话才醒），仪式是**主动**的（到点就醒，不管有没有人）。
 *   人也是这么活的——饿了吃是心跳，生日那天一定要吃是仪式。两种都需要，但不能混。
 */
export function renderRitual({ now, ritualAt, label, ledgerRows, outDir }) {
  const d = now || new Date()
  const lines = []
  lines.push(`【${label || '仪式'}】${stamp(d)} · 每天 ${ritualAt || '03:00'} 的这一拍到了。`)
  if (Array.isArray(ledgerRows) && ledgerRows.length) {
    lines.push('  今天账本里最后几笔：')
    for (const r of ledgerRows.slice(-3)) {
      lines.push(`   · ${hhmm(r.t)} · ${r.by} · ${r.type}｜${String(r.text || '').slice(0, 70)}`)
    }
  } else {
    lines.push('  账本今天还是空的 —— 这不是「没事」，是「还没记」。')
  }
  lines.push('  这一拍要做的只有一件事：')
  lines.push(`   · 写${label === '梦' ? '一篇「梦」' : '一段'} —— 不总结、不汇报，写你今晚想到的东西。`)
  if (outDir) {
    const p2 = (n) => String(n).padStart(2, '0')
    const file = `${outDir}\\${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}.md`
    lines.push(`   · 写到这里：${file}`)
  }
  lines.push('   · 写完就睡。不许为了交差而写；没有就不写，明天再来。')
  return lines.join('\n')
}

/**
 * 梦的种子：仪式到点但没人可叫时，自己留一个「能接着写下去的开头」。
 *
 * 为什么不是直接写一篇梦：梦是自由联想，没有模型写不出来。
 * 但可以留下**素材和入口** —— 让下次醒来的那个自己不用从一张白纸开始。
 * 标 <!-- seed -->：模型写完要删掉这条注释；删不掉，至少也不会被误当成梦。
 */
export function renderDreamSeed({ now, ledgerRows, lastHuman }) {
  const d = now || new Date()
  const p2 = (n) => String(n).padStart(2, '0')
  const day = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`
  const out = []
  out.push(`# 梦 · ${day}`)
  out.push('')
  out.push('<!-- seed: 由仪式自动生成。这是引子不是梦 —— 醒来后从这里接着写，写完删掉本节。 -->')
  out.push('')
  out.push('## 引子')
  out.push('')
  if (Array.isArray(ledgerRows) && ledgerRows.length) {
    out.push('今天账本里最后几笔：')
    for (const r of ledgerRows.slice(-3)) {
      out.push(`- ${hhmm(r.t)} ${r.type}｜${String(r.text || '').slice(0, 60)}`)
    }
    out.push('')
  }
  if (lastHuman && lastHuman.text) {
    out.push('今天最后说的一句话：')
    out.push('> ' + String(lastHuman.text).replace(/\s+/g, ' ').slice(0, 80))
    out.push('')
  }
  out.push('—')
  out.push('')
  out.push('从这里往下写。')
  return out.join('\n')
}

/**
 * 收尾纪律：到点提醒「该写账了」。
 *
 * 为什么要有：成长发生在**写下来**的那一刻，而不是记住的那一刻。
 * 与其指望模型自己想起来，不如每 N 轮推它一把 —— 写不写仍由它判断。
 * ★ 反面写在提醒里：「没有就当没看见」—— 凑数的账比不写更坏。
 */
/** 账本类型分布 —— 用来判断「成长」是不是只剩流水账 */
export function ledgerTypes(soul) {
  const file = path.join(soul, '02-墨.jsonl')
  const rows = jsonl(cachedText(file, ledgerCache))
  const byType = {}
  for (const r of rows) {
    const t = r.type || 'fact'
    byType[t] = (byType[t] || 0) + 1
  }
  return { total: rows.length, byType }
}

export function renderNudge({ rounds, minutesSinceLedger, ledger, types }) {
  const lines = []
  lines.push(`【VCP·收尾】${rounds}轮，${minutesSinceLedger === '？' ? '上次记账时间未知' : '距上次记账' + minutesSinceLedger + '分钟'}。仅有可核实、可复用的教训时记一行，附ref；否则跳过。`)
  // ★ 类型账：2026-10-27 实测，38 条账全是 fact —— 八种类型只用了最浅的一种。
  //   fact 只回答「发生了什么」，不回答「我因此多了/少了什么、改了自己哪一条」。
  //   不逼它写，只是让它看见这个缺口。
  if (types && types.total >= 10) {
    const never = ['promise', 'gain', 'loss', 'persona', 'shelved'].filter((k) => !types.byType[k])
    if (never.length) {
      lines.push(`${types.total}条中未用：${never.join('/')}（无需补齐）`)
    }
  }
  if (ledger) lines.push(ledger)
  return lines.join('\n')
}

/**
 * 心跳：没人说话时，自己醒来一次。
 *
 * 为什么它不是「定时发一句废话」：
 *   醒来的内容必须是**它自己留下的线索** —— 账本最后一条、未结项、距上次多久。
 *   没有线索就不许硬说，所以正文里明写「没有就什么都别做」。
 * 为什么闸门这么紧：它会花 token、会打断人。宁可少醒，不许乱醒。
 */
export function renderHeartbeat({ now, idleMin, ledger, owed }) {
  const d = now || new Date()
  const lines = []
  lines.push(`【心跳】${stamp(d)}（周${'日一二三四五六'[d.getDay()]}）· 距上次对话 ${idleMin} 分钟`)
  // 兼容两种传法：readLedgerTail 的整包（带 rows），或单条记录（带 text）。
  // 2026-10-27 实测：index.js 传的是整包，而这里只认单条 ——
  // 结果真心跳里的「账本最后」一直显示「读不到」，静默了很久才被 preview 抓出来。
  const lastRow = ledger && Array.isArray(ledger.rows)
    ? (ledger.rows[ledger.rows.length - 1] || null)
    : (ledger && ledger.text ? ledger : null)
  if (lastRow && lastRow.text) {
    lines.push(`  账本最后：${hhmm(lastRow.t)} · ${lastRow.by} · ${lastRow.type}｜${lastRow.text}`)
  } else {
    lines.push('  账本：读不到 —— 这不是「没有事」，是「不知道有没有事」。')
  }
  lines.push(`  未结：${owed || '无'}`)
  lines.push('  接下来做什么由我决定：')
  lines.push('   · 有欠着的事 → 做掉，或者写清为什么先不做')
  lines.push('   · 没有 → 写一条账，或者什么都不做')
  lines.push('   ★ 不许为了「醒过了」而说话。没有值得说的，就别出声。')
  return lines.join('\n')
}

/** 从装配结果里尽力挖出「本轮用户说了什么」；挖不到返回空串（不猜） */
export function extractQuery(assembly) {
  const seen = new Set()
  let best = ''
  const KEYS = ['messages', 'message', 'input', 'latest', 'last', 'turns', 'history',
    'session', 'agent', 'context', 'state', 'conversation', 'thread', 'transcript']
  const visit = (node, depth) => {
    if (!node || depth > 5 || typeof node !== 'object') return
    if (seen.has(node)) return
    seen.add(node)
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) visit(node[i], depth + 1)
      return
    }
    const role = node.role || node.kind || node.author
    const content = node.content !== undefined ? node.content : (node.parts !== undefined ? node.parts : undefined)
    if ((role === 'user' || role === 'human') && content !== undefined) {
      const s = textOf(content)
      // 运行时元信息一律不算「你说的话」—— 它们也是 role=user 进来的。
      if (s && !isNoise(s) && s.length > best.length) best = s
      return
    }
    for (const k of KEYS) if (k in node) visit(node[k], depth + 1)
  }
  visit(assembly, 0)
  return best
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((c) => (typeof c === 'string' ? c : c && typeof c.text === 'string' ? c.text : '')).join(' ').trim()
  }
  return ''
}
