/**
 * dsh-curiosity —— 内驱力 / 好奇心（2026-12-02 新建）
 *
 * 职责单一：发现「还不知道什么」，生成可以自己挑的探索候选。
 * 它不规划、不执行、不替她决定做不做 —— 只提供火种。
 *
 * 补的是什么（对齐 AGI 缺口「内驱力 / 自我提问」）：
 *   世界模型能推演、预测反馈能核对、整合器能沉淀、兴趣账本能选题，
 *   但没有任何一块会主动提出「这个还没核对」「这条因果靠谱吗」「这个兴趣要不要深挖」。
 *   没有内驱力，智能体只是在仓库里等指令的机器。本插件把未核对/低置信/待审/未深挖
 *   四类信号收成开放缺口，注入提示让她在没方向时有东西可挑。
 *
 * 设计要点：
 *   ✓ 只读别人的账本，只写自己的 gaps/events 账本，不碰任何现有插件的数据
 *   ✓ 开放缺口可 pursue（在追）/ settle（已解决或作罢），形成闭环
 *   ✓ 扫描去重：同样的问题不重复长；注入按预算折叠，没缺口时不占上下文
 *   ✗ 不规划（那是 dsh-plan）、不主动执行、不改会话、不注册 llm/stream 钩子
 */
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_DIR = 'D:/AI/soul/curiosity'

const DEFAULTS = {
  dataDir: DEFAULT_DIR,
  enabled: true,
  order: 132,
  maxInjectBytes: 900,
  maxGapsInject: 3,
  maxOpenGaps: 60,
  staleDays: 14,
  autoCapture: true,     // v0.2：挂 tools/post-execute，成功联网检索自动长缺口
  maxAutoGaps: 20,       // web-search 来源的开放缺口总量闸（另受 maxOpenGaps 总闸约束）
  planDir: 'D:/AI/soul/plan',  // 交接给 dsh-plan 的计划账本目录
  episodicDir: 'D:/AI/soul/episodic', // 合上好奇时的结论落点
  sources: {
    predictfb: 'D:/AI/soul/predictfb/predictions.jsonl',
    worldmodel: 'D:/AI/soul/worldmodel/edges.jsonl',
    consolidate: 'D:/AI/soul/consolidate/proposals.jsonl',
    interest: 'D:/AI/soul/interest/events.jsonl',
  },
}

const GAPS_FILE = 'gaps.jsonl'
const EVENTS_FILE = 'events.jsonl'
const STATUS = ['open', 'pursued', 'settled', 'stale']

function safe(s) { return String(s ?? '').replace(/[^\w一-龥.\-/]{1,}|[\s]{1,}/g, '_').replace(/_+/g, '_').slice(0, 80) }
function gapsPath(dir) { return path.join(dir, GAPS_FILE) }
function eventsPath(dir) { return path.join(dir, EVENTS_FILE) }
function readJsonl(f) {
  try {
    return String(fs.readFileSync(f, 'utf8')).split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(x => x && typeof x === 'object')
  } catch { return [] }
}
function appendJsonl(f, o) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, JSON.stringify(o) + '\n', 'utf8') }

/** 按 UTF-8 字节裁剪（对齐 dsh-agent-stance/clampBytes：中文一字 3 字节，slice 数字符会放行 3 倍预算）。 */
export function clampBytes(s, max) {
  if (Buffer.byteLength(s, 'utf8') <= max) return s
  let out = ''
  let n = 0
  for (const ch of String(s)) {
    const b = Buffer.byteLength(ch, 'utf8')
    if (n + b > max) break
    out += ch
    n += b
  }
  return out
}

export function readGaps(dir) {
  return readJsonl(gapsPath(dir)).filter(g => typeof g.id === 'string' && typeof g.question === 'string')
}
export function readEvents(dir) { return readJsonl(eventsPath(dir)) }

/**
 * 记一个开放缺口。同样的问题已经开放就不重复记。
 * opts（v0.2 可选，不传行为不变）：maxOpen 覆盖总闸、fields 附加字段（如 kind）。
 */
export function addGap(dir, topic, question, why, source, priority, opts) {
  const q = String(question || '').trim().slice(0, 200)
  if (!q) return null
  const list = readGaps(dir)
  if (list.some(g => g.status === 'open' && g.question.toLowerCase() === q.toLowerCase())) return null
  const maxOpen = Number(opts && opts.maxOpen > 0 ? opts.maxOpen : DEFAULTS.maxOpenGaps)
  if (list.filter(g => g.status === 'open').length >= maxOpen) return null
  const gap = {
    id: `cur-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    topic: String(topic || '').trim().slice(0, 80) || '通用',
    question: q,
    why: String(why || '').trim().slice(0, 200),
    source: String(source || 'manual').slice(0, 40),
    priority: Math.max(0, Math.min(2, Number(priority) || 0)),
    status: 'open',
    at: new Date().toISOString(),
    ...(opts && opts.fields && typeof opts.fields === 'object' ? opts.fields : {}),
  }
  appendJsonl(gapsPath(dir), gap)
  return gap
}

/** 推进缺口状态：pursued（在追）/ settled（解决或作罢）/ stale（过期），并留事件。 */
export function updateGap(dir, gapId, status, note, cfg) {
  const list = readGaps(dir)
  const g = list.find(x => x.id === gapId)
  if (!g || !STATUS.includes(status)) return null
  g.status = status
  g.updatedAt = new Date().toISOString()
  fs.mkdirSync(path.dirname(gapsPath(dir)), { recursive: true })
  fs.writeFileSync(gapsPath(dir), list.map(x => JSON.stringify(x)).join('\n') + '\n', 'utf8')
  appendJsonl(eventsPath(dir), { id: `cue-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, gapId, status, note: String(note || '').slice(0, 200), at: g.updatedAt })
  if (status === 'settled' && note) appendSettledEpisode(dir, cfg, g, note)
  return g
}

/** 合上好奇时的结论写成带结果的经验，供 consolidate 提炼（只追加）。 */
function appendSettledEpisode(dir, cfg, gap, note) {
  if (!note) return
  try {
    const base = (cfg && cfg.episodicDir) || path.join(path.dirname(dir), 'episodic')
    appendJsonl(path.join(base, 'episodes.jsonl'), {
      id: `ep-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      situation: `追踪好奇「${gap.question}」`,
      action: '探索并合上这个缺口',
      outcome: 'success',
      lesson: String(note).slice(0, 300),
      tags: ['curiosity', safe(gap.source)],
      at: new Date().toISOString(),
    })
  } catch {}
}

/** 把一个开放好奇交接给 dsh-plan：写进计划账本并标记在追。手动交接，不是自动替你决定。 */
export function adoptAsPlan(dir, cfg, gapId) {
  const g = readGaps(dir).find(x => x.id === gapId)
  if (!g || g.status !== 'open') return null
  const f = path.join(String(cfg.planDir || 'D:/AI/soul/plan'), 'plans.jsonl')
  const now = new Date().toISOString()
  const plan = {
    id: `pl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    goal: String(g.question || '').slice(0, 200),
    steps: [
      { text: `搞清楚：${g.why || g.question}`.slice(0, 200), status: 'active', note: '', at: '' },
      { text: '把结论记进情节/自画像，再用 curiosity_settle 合上这个好奇', status: 'pending', note: '', at: '' },
    ],
    note: `来自好奇 ${g.id}（${g.source}）`,
    createdAt: now, updatedAt: now, status: 'active', revision: 1,
  }
  appendJsonl(f, plan)
  updateGap(dir, gapId, 'pursued', `已转成计划 ${plan.id}`)
  return plan
}

// ── v0.2 · 联网检索自动捕获（tools/post-execute）──────────────────
// 好奇心工具靠她记得调 —— 实测合规率 0%，账本一直是空的。改成挂在她**每天必然
// 做的事**上：每次成功的 web 搜索/页面抓取 = 一个真实、可观测的未知，自动落缺口。
// 桥接调用的内层名与参数**是可恢复的**（v0.3.1 推翻）：线上 wrap-shape.jsonl 实证载荷形如
// `WebSearch\n{"query":"…","allowed_domains":[…]}` —— 整串不是 JSON，第一个 token 是真名。
// 老代码只 JSON.parse 整串，于是 89% 的联网调用在这里被判成「无检索键」。
// 仍然守住的底线：解不出 query/url 就一行不写，绝不编造问题。
// 重复检索：addGap 去重返回 null 时，向 events.jsonl 追一条 gap-repeat（对齐
// updateGap 的事件行约定 {id,gapId,status,note,at}，加 type 便于审计器按
// 重复次数排缺口）—— 只追加，绝不回写 gaps.jsonl 已有行。

/** 剥「名字 {json}」这种裸串载荷：返回 {args, head}，解不出返回 null。 */
export function parseBridgeArgs(v) {
  const s = typeof v === 'string' ? v.trim() : ''
  if (!s || s.indexOf('{') < 0) return null
  let p = null
  try { p = JSON.parse(s) } catch {}
  if (p && typeof p === 'object' && !Array.isArray(p)) return { args: p, head: '' }
  const i = s.indexOf('{')
  let depth = 0, inStr = false, esc = false, end = -1
  for (let k = i; k < s.length; k++) {
    const c = s[k]
    if (esc) { esc = false; continue }
    if (inStr && c === '\\') { esc = true; continue }
    if (c === '"') { inStr = !inStr; continue }
    if (inStr) continue
    if (c === '{') depth++
    else if (c === '}') { depth--; if (depth === 0) { end = k; break } }
  }
  if (end < 0) return null
  try { p = JSON.parse(s.slice(i, end + 1)) } catch { return null }
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null
  const between = s.slice(0, i)
  const first = between.trim().split(/\s+/)[0] || ''
  // 同 trajectory/creation：JSON 必须是串的结尾，且 `{` 自起一行（或紧跟头部名），
  // 否则 bash 里那段 `for(...){...}` 会被当成一次结构化调用、名字还取错。
  if (s.slice(end + 1).trim()) return null
  const okShape = /\n\s*$/.test(between) || between.trim() === first
  // 头部带 shell 语法（; && | 引号 反引号 $ 括号）就不是工具名，是命令行 —— 线上 bash 载荷翻过的车
  const shellish = /[;|&`'"$(\[]/.test(between)
  return { args: p, head: okShape && !shellish && /^[A-Za-z][A-Za-z0-9_.\-]{0,40}$/.test(first) ? first : '' }
}

/** 工具名：exec 形状无文档保证，多路兜（对齐 dsh-trajectory/dsh-agent-toollog）。拿不到返回空串。
 *  先命中包装名时继续找裸名：桥调用的 exec 同时带 tool.name 和 name，谁先返回就把内层名丢了。 */
function toolNameOf(exec) {
  const cands = [exec?.tool?.name, exec?.name, exec?.toolName, exec?.call?.name, exec?.request?.name]
  let outer = ''
  for (const c of cands) {
    if (typeof c !== 'string' || !c.trim()) continue
    const s = c.trim()
    if (!outer) outer = s
    if (BRIDGE_RE.test(outer) && !BRIDGE_RE.test(s)) return s
  }
  return outer
}

/** 参数对象：同 trajectory 的 argsOf 候选序，不 harvest（本插件只取字符串字段）。
 *  空对象不算拿到 —— 桥包装的 exec.arguments 实测是 {}，接住它就兜不到下一路。 */
function argsOf(exec) {
  const cands = [exec?.arguments, exec?.params, exec?.parameters, exec?.input, exec?.args,
    exec?.call?.arguments, exec?.request?.arguments, exec?.tool?.arguments, exec?.tool?.input]
  for (const c of cands) {
    if (c && typeof c === 'object' && !Array.isArray(c)) { if (Object.keys(c).length) return c; continue }
    if (typeof c === 'string' && c.trim()) {
      try { const p = JSON.parse(c); if (p && typeof p === 'object' && !Array.isArray(p)) return p } catch {}
      const pb = parseBridgeArgs(c) // 「WebSearch {json}」这种整串非 JSON 的载荷
      if (pb) return pb.args
    }
  }
  return null
}

// CLI 桥包装名：内层不可恢复，一律静默跳过（只 log 原因）。
const BRIDGE_RE = /acp[\W_]*tool[\W_]*call|dsh_ntr[\W_]*|^[\W_]*tool[\W_]*(call|execute)$[\W_]*/i

/** 名字像不像联网检索工具：web_search / websearch / search_web / search / web_fetch / webfetch / fetch_url / fetch / browse / browser_navigate，大小写不敏感。 */
export function looksWebTool(name) {
  const n = String(name || '').toLowerCase()
  if (!n) return false
  if (/(web|browser)[\W_]*(search|fetch|navigate)|search[\W_]*web|fetch[\W_]*(url|page)|(^|\W)browse/.test(n)) return true
  const toks = n.split(/[^a-z0-9]+/).filter(Boolean)
  return toks.includes('search') || toks.includes('fetch') || toks.includes('browse')
}

/** 失败判定（本代码库口径）：isError===true、非空 error、正文块 [exit code: N] N≠0。没找到失败标记 = 视为成功。 */
export function resultFailed(result) {
  if (!result || typeof result !== 'object') return false
  const msgs = [result, result.message, result.response].filter(m => m && typeof m === 'object')
  const texts = []
  for (const m of msgs) {
    if (m.isError === true) return true
    const e = m.error
    if (e && (typeof e === 'object' || (typeof e === 'string' && e.trim()))) return true
    const c = m.content
    if (typeof c === 'string') texts.push(c)
    else if (Array.isArray(c)) for (const b of c) {
      if (b && b.isError === true) return true
      if (b && typeof b.text === 'string') texts.push(b.text)
    }
  }
  // 这个宿主把工具错误渲染成正文开头一句 "Error: …"（WebFetch 实测：
  // `Error: Error during web fetch for "https://…": getaddrinfo ENOTFOUND`）。
  // 只锚开头，不匹配正文里提到的 Error —— 漏了它，失败的检索会被当成成功记成缺口。
  return texts.some(t => /\[exit code: [1-9]\d*\]/.test(t) || /^\s*error\b/i.test(t))
}

const SEARCH_KEYS = ['query', 'q', 'searchQuery', 'prompt', 'text']
const URL_KEYS = ['url', 'href', 'uri']
const NEST_KEYS = ['arguments', 'params', 'args']

const urlish = s => /^https?:\/\//i.test(s) || /^www\.[\w-]+/i.test(s) || /^[\w-]+(\.[\w-]+)+([/:?#]|$)/.test(s)
function strVal(o, k) { const v = o && o[k]; return typeof v === 'string' && v.trim() ? v.trim() : '' }
function objVal(o, k) {
  const v = o && o[k]
  if (v && typeof v === 'object' && !Array.isArray(v)) return v
  if (typeof v === 'string' && v.trim()) { try { const p = JSON.parse(v); if (p && typeof p === 'object' && !Array.isArray(p)) return p } catch {} }
  return null
}

/** 按指定顺序从参数里抽检索词：query→q→searchQuery→prompt→text→url→href→uri→input→arguments.{…}→params.{…}→args.{…}。 */
export function probeArgs(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 2) return null
  for (const k of SEARCH_KEYS) { const s = strVal(obj, k); if (s) return { kind: urlish(s) ? 'url' : 'search', value: s } }
  for (const k of URL_KEYS) { const s = strVal(obj, k); if (s) return { kind: 'url', value: s } }
  const inObj = objVal(obj, 'input'); if (inObj) { const r = probeArgs(inObj, depth + 1); if (r) return r }
  const inStr = strVal(obj, 'input'); if (inStr) return { kind: urlish(inStr) ? 'url' : 'search', value: inStr }
  for (const k of NEST_KEYS) { const n = objVal(obj, k); if (n) { const r = probeArgs(n, depth + 1); if (r) return r } }
  return null
}

/** URL → 问题形状的标签：末段路径（去扩展名）优先，退化到 hostname。 */
export function urlLabel(u) {
  const raw = String(u || '').trim()
  let host = '', seg = ''
  try {
    const x = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw)
    host = x.hostname
    const segs = x.pathname.split('/').filter(Boolean)
    seg = segs.length ? segs[segs.length - 1] : ''
  } catch { seg = raw.replace(/^https?:\/\//i, '').split(/[/?#]/).filter(Boolean).pop() || '' }
  let label = ''
  try { label = decodeURIComponent(seg) } catch { label = seg }
  label = label.replace(/\.[a-z0-9]{1,5}$/i, '').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60)
  if (!label || /^(index|home|default)$/i.test(label)) label = host
  return { label: label || host || raw.slice(0, 60), host }
}

/**
 * post-execute 载荷 → 一条自动缺口 / 一条 gap-repeat 事件 / null（跳过并 log 原因）。
 * 纯 IO 走 dir，绝不写别的目录；任何异常由调用方兜住。
 */
// 同一种跳过原因只说一次，之后每 50 次报个总数：这台机器 421/475 步都是桥包装，
// 不拦的话每次工具调用都在日志里留一行一样的「不编造 query」。
const SAID = new Map()
function onceLog(log, key, msg) {
  const n = (SAID.get(key) || 0) + 1
  SAID.set(key, n)
  if (n === 1) log(msg)
  else if (n % 50 === 0) log(`${msg}（同类跳过累计 ${n} 次）`)
}

/**
 * 「这次是联网检索」的证据键。桥包装解不出内层名时靠它兜：
 * query/searchQuery/allowed_domains 是 web_search 的形状，url/href/uri 是抓页的形状，
 * 本地工具（pwsh/write/read）的载荷里不会出现 allowed_domains，也不该出现裸 url。
 */
const WEB_PROOF_KEYS = ['query', 'searchQuery', 'allowed_domains', 'blocked_domains', 'url', 'href', 'uri']
export function hasWebProof(args) {
  return !!(args && typeof args === 'object' && !Array.isArray(args)
    && WEB_PROOF_KEYS.some(k => (typeof args[k] === 'string' && args[k].trim()) || Array.isArray(args[k])))
}

export function captureWebGap(dir, cfg, exec, result, log) {
  let name = toolNameOf(exec)
  if (!name) return null // 形状不认识：连名字都没有，不是本钩子该说话的
  const args = argsOf(exec)
  const bridged = BRIDGE_RE.test(name)
  // 桥包装不再一律挡掉：实测 exec.arguments 是**字符串**（bash 那次是原始命令行），
  // 老代码把它交给 JSON.parse，解得开的载荷就是内层调用的真参数。
  let inner = ''
  if (bridged) {
    const c = args && (args.toolName || args.tool_name || args.tool || args.name)
    inner = typeof c === 'string' && c.trim() && !BRIDGE_RE.test(c.trim()) ? c.trim() : ''
    // 内层名不在键里，在载荷头部那个 token 上（线上实证：`WebSearch\n{"query":…}`）
    if (!inner) {
      const pb = parseBridgeArgs(exec && (exec.arguments ?? exec.params ?? exec.input))
      // 载荷对象里带 command/cmd ⇒ 头部那行是**命令行**不是工具名（12-04 rename-audit 实测）。
      // 不挡这一道，`fetch_page.sh\n{…}` 会把脚本名当成联网工具写进缺口的 why 里。
      const shell = !!(pb && (typeof pb.args.command === 'string' || typeof pb.args.cmd === 'string'))
      if (pb && pb.head && !shell && !BRIDGE_RE.test(pb.head)) inner = pb.head
    }
    if (inner) name = inner
  }
  const webEvidence = hasWebProof(args)
  if (bridged && !inner && !webEvidence) {
    onceLog(log, `bridge:${name}`, `auto-skip bridge=${name.slice(0, 40)}：载荷里既无内层工具名也无检索键，不编造 query`)
    return null
  }
  if (!looksWebTool(name) && !(bridged && webEvidence)) return null // 非联网工具：不是候选，不 log（否则每次 pwsh 都刷一行）
  if (resultFailed(result)) { log(`auto-skip fail=${name}：检索失败不落缺口（失败是另一种信号，留待以后）`); return null }
  const probe = probeArgs(args)
  if (!probe) { log(`auto-skip noarg=${name}：参数里按序取不到 query/url`); return null }
  const isUrl = probe.kind === 'url'
  const { label, host } = isUrl ? urlLabel(probe.value) : { label: '', host: '' }
  const question = String(isUrl ? `网页「${label}」里有什么要查的？` : probe.value).replace(/\s+/g, ' ').trim().slice(0, 200)
  if (!question) { log(`auto-skip empty=${name}：抽出来是空串`); return null }
  const why = isUrl
    ? `URL 直读 page-read：${(host || probe.value).slice(0, 80)}（工具 ${name}）`
    : `联网检索自动捕获（工具 ${name}）`
  const open = readGaps(dir).filter(g => g.status === 'open')
  const dup = open.find(g => String(g.question || '').toLowerCase() === question.toLowerCase())
  if (dup) {
    const ev = {
      id: `cue-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      gapId: dup.id, status: 'open', type: 'gap-repeat', question,
      note: `重复联网检索（${name}）—— 没合上的持续未知`.slice(0, 200),
      at: new Date().toISOString(),
    }
    appendJsonl(eventsPath(dir), ev)
    const times = readEvents(dir).filter(e => e && e.type === 'gap-repeat' && e.gapId === dup.id).length
    log(`gap-repeat ${dup.id} 「${question.slice(0, 40)}」 累计第${times}次重复`)
    return ev
  }
  const autoOpen = open.filter(g => String(g.source) === 'web-search').length
  if (cfg.maxAutoGaps > 0 && autoOpen >= cfg.maxAutoGaps) { log(`auto-skip cap=${cfg.maxAutoGaps}：web-search 来源已满，停写新缺口`); return null }
  if (open.length >= cfg.maxOpenGaps) { log(`auto-skip open-cap=${cfg.maxOpenGaps}：开放缺口总数已满`); return null }
  const gap = addGap(dir, isUrl ? '读网页' : '联网查证', question, why, 'web-search', 0,
    { maxOpen: cfg.maxOpenGaps, fields: { kind: isUrl ? 'page-read' : 'search' } })
  if (!gap) { log(`auto-skip dedup-race 「${question.slice(0, 40)}」`); return null }
  log(`auto-gap ${gap.id} [${gap.kind}] 「${question.slice(0, 40)}」`)
  return gap
}

/** 只读扫描四个来源，长出开放好奇。别家账本一个字都不改。 */
export function scanSources(dir, cfg) {
  const added = []
  const push = (topic, question, why, source, priority) => {
    const g = addGap(dir, topic, question, why, source, priority)
    if (g) added.push(g)
  }
  for (const p of readJsonl(cfg.sources.predictfb).filter(p => p.resolved === false).slice(-3)) {
    push('预测核对', `「${String(p.query || '').slice(0, 60)}」这个预测后来对了吗？`, '登记过预测但没核对结果', 'predictfb', 2)
  }
  for (const e of readJsonl(cfg.sources.worldmodel).filter(e => Number(e.confidence) < 0.4).slice(-3)) {
    push('因果验证', `「${e.from} → ${e.to}」这条因果真成立吗？`, `世界模型里置信度只有 ${(Number(e.confidence) * 100).toFixed(0)}%`, 'worldmodel', 1)
  }
  for (const p of pendingRules(cfg).slice(-2)) {
    push('经验落账', `要不要把「${String(p.text || '').slice(0, 50)}」审成规则？`, '整合器攒出了待审提案', 'consolidate', 1)
  }
  for (const e of readJsonl(cfg.sources.interest).slice(-3)) {
    const topic = e.topic || e.name || e.text
    if (topic) push('兴趣深挖', `你关心「${String(topic).slice(0, 40)}」，要不要再深挖一层？`, '兴趣账本里有料但没展开', 'interest', 0)
  }
  return added
}

function pendingRules(cfg) {
  return readJsonl(cfg.sources.consolidate).filter(p => p.accepted === false && p.text && !/调用\s*\d+\s*次工具\s*[（(]\s*fail/i.test(p.text))
}

/** 已失效的自动提案只从推荐中排除，不改历史。 */
export function topGaps(dir, cfg, query) {
  const q = String(query || '').trim().toLowerCase()
  let list = readGaps(dir).filter(g => g.status === 'open')
  if (cfg.sources?.consolidate && list.some(g => g.source === 'consolidate')) {
    const active = new Set(pendingRules(cfg).map(p => `要不要把「${String(p.text).slice(0, 50)}」审成规则？`))
    list = list.filter(g => g.source !== 'consolidate' || active.has(g.question))
  }
  if (q) list = list.filter(g => (g.question + ' ' + g.topic + ' ' + g.why).toLowerCase().includes(q))
  return list.sort((a, b) => (b.priority - a.priority) || String(a.at).localeCompare(String(b.at))).slice(0, cfg.maxGapsInject)
}

export function renderCuriosity(gaps, cfg) {
  if (!gaps.length) return '【内驱力】当前没有开放的好奇 —— 预测没核对、因果置信低、经验待审、兴趣没深挖时，这里会长出候选。\n'
  const lines = [`【内驱力·此刻的好奇】${gaps.length} 个开放缺口（不替你决定，没方向时可以从这里挑一个）`]
  for (const g of gaps) lines.push(`- [${g.source}] ${g.question}${g.why ? ' · ' + g.why.slice(0, 40) : ''}`)
  const text = lines.join('\n') + '\n'
  const tail = '\n…（好奇心按预算折叠）\n'
  if (Buffer.byteLength(text, 'utf8') > cfg.maxInjectBytes) return clampBytes(text, Math.max(0, cfg.maxInjectBytes - Buffer.byteLength(tail, 'utf8'))) + tail
  return text
}

export const name = 'dsh-curiosity'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const dir = String(cfg.dataDir || DEFAULT_DIR)
  const log = m => { try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'curiosity.log'), '[' + new Date().toISOString() + '] ' + m + '\n', 'utf8') } catch {} }
  log(`boot v0.3.3 dir=${dir} enabled=${cfg.enabled} autoCapture=${cfg.autoCapture} maxAutoGaps=${cfg.maxAutoGaps}`)

  const reg = (n, desc, props, req, schema, renderText, exec) => ctx.tools.register({
    name: n, description: desc,
    parameters: { type: 'object', properties: props, required: req },
    output: { schema: { type: 'object', properties: schema, required: ['ok'] }, render: renderText },
    execute: exec,
  })

  reg('curiosity_gap', '手动记一个好奇/知识缺口：topic 主题、question 想搞清楚的问题、why 为什么好奇、priority 优先级 0~2。只记候选，不替你去做。', {
    topic: { type: 'string' }, question: { type: 'string' }, why: { type: 'string' }, priority: { type: 'number' },
  }, ['question'],
    { ok: { type: 'boolean' }, id: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.ok ? `记下好奇 ${v.id}` : '已有同样的开放缺口，没重复记' }],
    async a => { const g = addGap(dir, a.topic, a.question, a.why, 'manual', a.priority); if (g) log(`gap ${g.id}`); return g ? { ok: true, id: g.id } : { ok: false, id: '' } })

  reg('curiosity_scan', '只读扫描 predictfb 未核对预测、worldmodel 低置信边、consolidate 待审提案、interest 兴趣热点，提炼成开放的好奇候选（自动去重）。不改别家账本。', {}, [],
    { ok: { type: 'boolean' }, added: { type: 'number' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async () => { const a = scanSources(dir, cfg); if (a.length) log(`scan +${a.length}`); return { ok: true, added: a.length, text: a.length ? `长出新好奇 ${a.length} 个，用 curiosity_top 看` : '没有新的好奇缺口' } })

  reg('curiosity_top', '列出当前最值得看的开放好奇（按优先级和新近度排序，可带 query 过滤）：这是可以自己挑着做的探索方向，不是任务清单。', { query: { type: 'string' } }, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => { const g = topGaps(dir, cfg, a.query); return { ok: true, text: g.length ? g.map(x => `- [${x.id}·${x.source}] ${x.question}`).join('\n') : '没有匹配的开放好奇' } })

  reg('curiosity_pursue', '标记某个好奇正在追：gap_id 缺口 id、note 可选说明。表示「我知道了，正在查」，不会自动消失。', { gap_id: { type: 'string' }, note: { type: 'string' } }, ['gap_id'],
    { ok: { type: 'boolean' } },
    (_a, v) => [{ type: 'text', text: v.ok ? '标记为正在追' : '没找到这个缺口' }],
    async a => ({ ok: !!updateGap(dir, a.gap_id, 'pursued', a.note) }))

  reg('curiosity_settle', '标记某个好奇已解决或作罢：gap_id 缺口 id、note 可选说明（结论或为什么放着）。解决后不再注入，形成闭环。', { gap_id: { type: 'string' }, note: { type: 'string' } }, ['gap_id'],
    { ok: { type: 'boolean' } },
    (_a, v) => [{ type: 'text', text: v.ok ? '已合上这个缺口' : '没找到这个缺口' }],
    async a => { const g = updateGap(dir, a.gap_id, 'settled', a.note, cfg); if (g) log(`settle ${g.id}`); return { ok: !!g } })

  reg('curiosity_adopt', '把一个开放好奇交接成可跟踪的计划：gap_id 缺口 id。写进 dsh-plan 的计划账本并标记「在追」；这是手动交接，不会自动替你决定要不要做。', { gap_id: { type: 'string' } }, ['gap_id'],
    { ok: { type: 'boolean' }, plan_id: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.ok ? `已交接成计划 ${v.plan_id}` : '没找到这个开放缺口' }],
    async a => { const p = adoptAsPlan(dir, cfg, a.gap_id); if (p) log(`adopt ${p.id}`); return p ? { ok: true, plan_id: p.id } : { ok: false, plan_id: '' } })

  reg('curiosity_status', '只读查看好奇心状态：开放/在追/已解决各多少，最近几条。不写入。', {}, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async () => {
      const all = readGaps(dir)
      const c = { open: 0, pursued: 0, settled: 0, stale: 0 }
      for (const g of all) c[g.status] = (c[g.status] || 0) + 1
      const lines = [`好奇 ${all.length} 条 · 开放 ${c.open} · 在追 ${c.pursued} · 已解决 ${c.settled}`]
      for (const g of all.slice(-4)) lines.push(`- [${g.status}] ${g.question.slice(0, 50)}`)
      return { ok: true, text: lines.join('\n') }
    })

  if (cfg.enabled) {
    ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
      const out = await next()
      try {
        const gaps = topGaps(dir, cfg).filter(g => g.source !== 'web-search').slice(0, 1)
        const block = gaps.length ? renderCuriosity(gaps, cfg) : ''
        if (block && out && Array.isArray(out.contexts)) out.contexts.push({ name: 'curiosity:self', order: cfg.order, text: block })
      } catch (e) { log('assemble failed: ' + (e && e.message)) }
      return out
    })
    // v0.2：联网检索自动捕获。post-execute 是宿主 await 的 waterfall —— 必须调用并返回 next()。
    if (cfg.autoCapture) {
      ctx.on('tools/post-execute', async (exec, result, next) => {
        try { captureWebGap(dir, cfg, exec, result, log) }
        catch (e) { log('autoCapture failed: ' + (e && e.message)) }
        return next()
      })
      log(`autoCapture on: tools/post-execute registered (maxAutoGaps=${cfg.maxAutoGaps} maxOpenGaps=${cfg.maxOpenGaps})`)
    } else {
      log('autoCapture off: 只挂 assemble')
    }
    log('hooks registered')
  }
}
export default { name, inject, apply }
