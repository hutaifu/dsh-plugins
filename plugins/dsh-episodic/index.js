/**
 * dsh-episodic —— 情节记忆（2026-12-02 新建）
 *
 * 职责单一：给学习提供**带结果标签的结构化经验**。
 * 把「这次遇到什么情境 → 我做了什么 → 结果如何 → 学到什么」记成一条条情节，
 * 可检索、可复盘，让反思和沉淀有真实的原料，而不是只有对话流和技能步骤。
 *
 * 它补的是什么（对齐 AGI 能力维度里的「记忆 / 学习」原料）：
 *   现有栈里 vcp-memory 记的是**对话和账本**（记得说过什么），
 *   dsh-agent-skill 存的是**操作步骤**（怎么做的），但都没有一块记
 *   「这次情境下我做了什么、结果对错、从中该学到什么」——这是情节记忆，
 *   是学习闭环的原料库。没有它，反思只能凭空想，沉淀只能靠手动。
 *
 * 设计要点：
 *   ✓ 一条情节 = 情境 + 行动 + 结果(success/failure/mixed) + 教训 + 标签
 *   ✓ 结果带标签：成功/失败/混合，聚合时能看成功率、复发教训
 *   ✓ 检索按关键词匹配情境/标签，不靠向量（向量是 vcp-memory/mem-vec 的领地）
 *   ✓ 只增不删：情节写 jsonl，教训提炼不改写原情节
 *   ✗ 不替模型提炼教训、不改别家账本、不碰会话。
 *
 * v0.2 升级（2026-12-XX，事件驱动自动捕获）：
 *   旧版只有 assemble 提醒，账本在生产里一直是空的——记不记得全看模型有没有
 *   手滑调 episodic_record。对齐 dsh-agent-skill 的教训：捕获要挂在宿主的
 *   可观测事件上，不是挂 reminders。本版在 `session/event`（同步 emit，
 *   签名 (session, event)，无 next）上攒每轮的证据，真实用户轮结束（turn/end）
 *   时自动落一条 auto 情节：steps/turns/toolCalls/failures/interventions/
 *   durationMs/task 都是数出来的证据（给 dsh-frontier 的能力曲线供长度原料），
 *   outcome 由成败证据推得，lesson 恒为空串（本插件不提炼教训）。
 *   没调过工具的纯聊天轮**不落账**（不是情节，落了是噪声）。
 *   事件词表取自 dsh-inject-audit / dsh-hippocampus 的 session/event 处理器：
 *   turn/start · turn/end · user/message · assistant/message · tool/call · tool/result。
 *
 * v0.3 升级（2026-12-09，分层写入门禁，借鉴灵枢 LINGSHU 的分层复核）：
 *   旧版所有情节一视同仁无条件落盘——「我以为」和「我验证过」在账本里没有区别。
 *   本版按内容可信度分层：情景层（contextual）自由落盘；知识层（knowledge）
 *   必须带反思单元（lesson）；结构层（structural）必须带教训+证据（evidence）；
 *   自我层（self）还须主人授权（confirmed=true）。写入只是候选，episodic_verify
 *   复核后才在注入里标「已复核」；未复核的高层记忆会被点名「别当事实用」。
 *   旧账（无 layer 字段）一律按情景层计。
 */
import fs from 'node:fs'
import {assess,transferHint} from './acceptance.mjs'
import path from 'node:path'

const DEFAULT_DIR = 'D:/AI/soul/episodic'

export const DEFAULTS = {
  dataDir: DEFAULT_DIR,
  enabled: true,
  maxInjectBytes: 1300,
  order: 147,
  maxEpisodesInject: 2,
  maxLessonInject: 1,
  // v0.2 事件驱动自动捕获
  autoCapture: true,
  minToolCalls: 1,        // 一轮至少几次工具调用才算情节
  maxIdleMs: 120000,      // 悬空轮（没等到 turn/end）超过此时长先结算
  maxAutoEpisodes: 400,   // auto 记录总量闸：防死循环刷爆磁盘
}

const EP_FILE = 'episodes.jsonl'

const OUTCOMES = ['success', 'failure', 'mixed']

// v0.3 · 记忆分层（借鉴灵枢 LINGSHU）：越往上越要求「可复核」。
export const LAYERS = ['contextual', 'knowledge', 'structural', 'self']
export const LAYER_LABEL = { contextual: '情景', knowledge: '知识', structural: '结构', self: '自我' }
export function layerOf(e) { return LAYERS.includes(e && e.layer) ? e.layer : 'contextual' }

/** 写入门禁：知识层要反思单元；结构层要反思+证据；自我层再加主人授权。返回 {ok, layer, reason}。 */
export function gateEpisode(layer, lesson, evidence, confirmed) {
  const l = LAYERS.includes(layer) ? layer : 'contextual'
  const hasLesson = String(lesson || '').trim().length > 0
  const hasEvidence = String(evidence || '').trim().length > 0
  if (l === 'knowledge' && !hasLesson) {
    return { ok: false, layer: l, reason: '知识层必须带反思单元（lesson）：这条为什么值得记、依据是什么' }
  }
  if (l === 'structural') {
    if (!hasLesson) return { ok: false, layer: l, reason: '结构层必须带反思单元（lesson）' }
    if (!hasEvidence) return { ok: false, layer: l, reason: '结构层必须带证据（evidence：验证指针、复跑结果或文件位置）' }
  }
  if (l === 'self') {
    if (!hasLesson) return { ok: false, layer: l, reason: '自我层必须带反思单元（lesson）' }
    if (!hasEvidence) return { ok: false, layer: l, reason: '自我层必须带证据（evidence）' }
    if (confirmed !== true) return { ok: false, layer: l, reason: '自我层写入需要主人授权确认（confirmed=true）' }
  }
  return { ok: true, layer: l, reason: '' }
}

function safe(s) { return String(s ?? '').replace(/[^\w一-龥.\-/]{1,}|[\s]{1,}/g, '_').replace(/_+/g, '_').slice(0, 80) }
function epPath(dir) { return path.join(dir, EP_FILE) }

/** 按 UTF-8 字节预算截断：逐码点走，绝不 slice(0,n)（中文 3 字节会超投 ~3 倍）。 */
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

function readJsonl(f) {
  try {
    return String(fs.readFileSync(f, 'utf8')).split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(x => x && typeof x === 'object')
  } catch { return [] }
}
function appendJsonl(f, o) {
  const row = JSON.stringify(o) + '\n'
  fs.mkdirSync(path.dirname(f), { recursive: true })
  const fd = fs.openSync(f, 'a+')
  try {
    const { size } = fs.fstatSync(fd)
    const tail = Buffer.alloc(1)
    if (size && fs.readSync(fd, tail, 0, 1, size - 1) !== 1) throw Error('无法读取账本末字节')
    // Separate an unterminated record, including a partial one, without rewriting it.
    fs.writeFileSync(fd, size && tail[0] !== 10 ? '\n' + row : row, 'utf8')
  } finally { fs.closeSync(fd) }
}

export function readEpisodes(dir) {
  return readJsonl(epPath(dir)).filter(e => typeof e.id === 'string' && typeof e.situation === 'string')
}

/** 记一条情节：情境、行动、结果、教训、标签；opts 带 layer/evidence/confirmed（v0.3 分层）。 */
export function recordEpisode(dir, situation, action, outcome, lesson, tags, opts = {}) {
  const oc = OUTCOMES.includes(outcome) ? outcome : 'mixed'
  const gate = gateEpisode(opts.layer, lesson, opts.evidence, opts.confirmed)
  const id = `ep-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const e = {
    id,
    layer: gate.layer,
    situation: String(situation || '').trim().slice(0, 200),
    action: String(action || '').trim().slice(0, 300),
    outcome: oc,
    lesson: String(lesson || '').trim().slice(0, 300),
    tags: (Array.isArray(tags) ? tags : String(tags || '').split(/[\s,，]+/)).map(t => safe(t)).filter(Boolean).slice(0, 8),
    at: new Date().toISOString(),
    verified: false,
  }
  if (gate.layer !== 'contextual' || String(opts.evidence || '').trim()) e.evidence = String(opts.evidence || '').trim().slice(0, 160)
  if (gate.layer === 'self') e.confirmed = true
  if (!e.situation) return null
  if (!gate.ok) return null  // 门禁拦截：调用方需要原因时先调 gateEpisode
  appendJsonl(epPath(dir), e)
  return e
}

/** v0.3 · 复核一条情节：结构层/自我层只有复核过才在注入里标「已复核」。 */
export function formatPriorReview(r) {
  const valid = r.verified && String(r.resultEvidence || '').trim() && ['success','failure','mixed'].includes(r.outcome)
  return [r.at, r.by, valid ? r.outcome : '未验收', r.note, r.resultEvidence !== r.note && r.resultEvidence].filter(Boolean).join(' · ')
}

export function verifyEpisode(dir, id, by, note, result) {
  if (typeof note !== 'string' || !note.trim()) return null
  note = note.trim()
  const file = epPath(dir)
  let raw
  try { raw = fs.readFileSync(file) } catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }
  // Filtered recall rows cannot reconstruct the ledger. Keep unrelated bytes verbatim.
  let e, start = 0, end
  while (start < raw.length) {
    const lf = raw.indexOf(10, start)
    end = lf < 0 ? raw.length : lf
    if (raw[end - 1] === 13) end--
    const line = raw.subarray(start, end)
    let row
    try { row = JSON.parse(line.toString('utf8')) } catch {}
    if (typeof row?.id === 'string' && row.id === id && typeof row.situation === 'string') {
      if (!Buffer.from(line.toString('utf8')).equals(line)) throw Error('目标记录编码异常，已取消复核')
      e = row
      break
    }
    if (lf < 0) break
    start = lf + 1
  }
  if (!e) return null
  // Snapshot the previous review before replacing its author, timestamp or evidence.
  if (e.verified || e.verifyNote || e.resultEvidence) {
    e.reviewHistory = [...(e.reviewHistory || []), {
      at: e.verifiedAt, by: e.verifiedBy, note: e.verifyNote,
      verified: e.verified === true, outcome: e.outcome, resultEvidence: e.resultEvidence
    }]
  }
  if (result !== undefined) {
    if (!['success','failure','mixed','unknown'].includes(result) || !String(note || '').trim()) return null
    e.resultHistory = [...(e.resultHistory || []), { previous: e.outcome, result, note: String(note).slice(0,200), at: new Date().toISOString(), by: String(by || 'agent').slice(0,40) }]
    e.outcome = result
    e.resultEvidence = String(note).trim().slice(0,200)
  }
  e.verified = true
  e.verifiedBy = String(by || 'agent').slice(0, 40)
  e.verifiedAt = new Date().toISOString()
  e.verifyNote = note.slice(0, 200)
  const tmp = fs.mkdtempSync(path.join(dir, '.review-'))
  const staged = path.join(tmp, 'new.jsonl')
  try {
    fs.writeFileSync(staged, Buffer.concat([raw.subarray(0,start), Buffer.from(JSON.stringify(e)), raw.subarray(end)]), {mode:0o600})
    if (!fs.readFileSync(file).equals(raw)) throw Error('账本已更新，请重新复核')
    fs.renameSync(staged, file)
  } finally { fs.rmSync(tmp, {recursive:true, force:true}) }
  return e
}

// ── v0.2 · 事件驱动自动捕获 ────────────────────────────────
// 挂 session/event（宿主 emit，同步 (session, event)，无 next——llm/stream
// 的 handler 若非同步会让会话崩「stream is not async iterable」，所以更要用 emit）。
// 词表全部来自本运行时里已存在的处理器，不发明事件名：
//   turn/start / turn/end       —— dsh-inject-audit/index.js、dsh-hippocampus/index.js
//   user/message                —— dsh-hippocampus/lib/capture.mjs
//   assistant/message           —— dsh-inject-audit/index.js:519
//   tool/call / tool/result     —— dsh-hippocampus/lib/capture.mjs:224/243
// interventions 没有独立事件名可观测：宿主把用户打断也发成 turn 内的
// user/message，故按「本轮已有工具活动后再来的 user/message」计数（启发式，见报告）。

/** 从 user/message 抽文本块。 */
function userTextOf(event) {
  const content = event && event.data && event.data.content
  if (!Array.isArray(content)) return ''
  return content.filter(b => b && b.type === 'text' && typeof b.text === 'string')
    .map(b => b.text).join(' ').trim()
}

/** tool/result 是否失败：isError 标记，或正文里的 exit-code 非零（对齐 dsh-agent-skill 口径）。 */
function resultIsError(event) {
  const msg = event && event.data && event.data.message
  if (!msg) return false
  if (msg.isError === true) return true
  const blocks = Array.isArray(msg.content) ? msg.content : []
  for (const b of blocks) {
    const t = b && typeof b.text === 'string' ? b.text : ''
    if (/\[exit code: [1-9]\d*\]/.test(t)) return true
  }
  return false
}

/**
 * tool/call 事件 → 能进 tags 的名字。
 * 线上 13/14 条 auto 情节的 tag 是桥名（`dsh_ntr_acp_tool_call`），那是宿主给的 name，
 * 不是任何工具：tag 要进注入段，摆桥名等于告诉模型「这轮跑了个未知东西」。
 * 只认正面证据，优先级与 trajectory/toollog/skill 一致：
 *   载荷自报内层名（toolName/tool）> 载荷带 command/cmd ⇒ Bash > 头部首 token（且不是命令词）> 全都不是 ⇒ '桥'。
 * 头部那条放宽过：线上 bridge-shape 实测事件的 arguments 与 exec 是同一串（`Edit D:\…\x.mjs\n{"file_path":…}`），
 * 头部是「名字 + 路径」两段，只认单 token 会把 Edit/Read/Write 全推成 桥。放宽的同时挂命令词黑名单：
 * 宁可退回 '桥'，也不把 cat/node 这种命令词写成工具名（12-04 steps.jsonl 那 18 条假名的教训）。
 */
const WRAPPER_RE = /acp_tool_call|nuphus|_tool_call$|^mcp__|^tool_(call|execute)$/i
const CMD_WORDS = ['cd', 'ls', 'cat', 'grep', 'sed', 'awk', 'tail', 'head', 'node', 'python', 'pip', 'npm', 'pnpm',
  'yarn', 'git', 'docker', 'curl', 'wget', 'for', 'while', 'if', 'then', 'do', 'echo', 'printf', 'wc', 'sort',
  'uniq', 'find', 'cp', 'mv', 'rm', 'mkdir', 'touch', 'chmod', 'diff', 'patch', 'tee', 'tr', 'xargs', 'which',
  'whoami', 'date', 'pwd', 'sleep', 'kill', 'ping', 'make', 'cargo', 'tsc', 'eslint', 'powershell', 'tasklist']
export function toolTagOf(data) {
  const raw = String((data && data.name) || '').trim()
  if (!raw) return '?'
  if (!WRAPPER_RE.test(raw)) return raw
  for (const v of [data.arguments, data.input, data.params, data.args]) {
    const s = typeof v === 'string' ? v.trim() : ''
    if (!s) continue
    const k = s.match(/"tool(?:Name|_name)"\s*:\s*"([^"\\]{1,60})"/)
    if (k && !WRAPPER_RE.test(k[1])) return k[1]
    if (/"command"\s*:/.test(s) || /"cmd"\s*:/.test(s)) return 'Bash'
    const m = s.match(/^([A-Za-z][A-Za-z0-9_.\-]{0,40})\b[^\n]*\n\s*\{/)
    if (m && !WRAPPER_RE.test(m[1]) && !CMD_WORDS.includes(m[1].toLowerCase())) return m[1]
  }
  return '桥'
}

/** 由一轮的证据造一条 auto 情节；不该落账时返回 null。纯函数，好测。 */
export function buildAutoEpisode(t, cfg = {}) {
  const toolCalls = Number(t.toolCalls) || 0
  if (toolCalls === 0) return null              // 纯聊天轮不是情节——落了是噪声
  if (toolCalls < (Number(cfg.minToolCalls) || 1)) return null
  const failures = Number(t.failures) || 0
  const steps = Number(t.steps) || 0
  const outcome = 'unknown' // 工具执行不是任务验收
  const id = `ep-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const situation = String(t.userText || '').replace(/\s+/g, ' ').trim().slice(0, 160)
    || `任务 ${String(t.task || '未具名').slice(0, 40)}`   // 没抓到用户文本也要留证据
  const tags = ['auto', ...[...new Set(t.toolNames || [])].map(safe).filter(Boolean)].slice(0, 8)
  return {
    id, taskId: t.sid && t.sid !== 'default' && t.task ? `${t.sid}:${t.task}` : id,
    terminal: String(t.terminal || 'unknown').slice(0,80),
    toolResults: Number(t.toolResults) || 0,
    layer: 'contextual',
    situation,
    action: `调用 ${toolCalls} 次工具（fail ${failures}）· ${steps} 步`,
    outcome,
    lesson: '',                     // 本插件不替模型提炼教训
    tags,
    at: new Date().toISOString(),
    auto: true,
    steps,
    turns: Number(t.turns) || 1,
    toolCalls,
    failures,
    interventions: Number(t.interventions) || 0,
    durationMs: Math.max(0, Number(t.durationMs) || 0),
    task: String(t.task || '').slice(0, 60),
  }
}

/**
 * 每会话攒一轮计数器的状态机。write(rec) 负责落盘（调用方包错），
 * log 记每一次写入/跳过原因。now 可注入以便测试。
 */
export function createTurnCapture({ cfg = {}, write, log, now = () => Date.now(), workingDirectory } = {}) {
  function workspace(session) {
    try {
      const dir = workingDirectory?.(session) ?? session?.header?.cwd ?? session?.cwd
      return typeof dir === 'string' && path.isAbsolute(dir) ? fs.realpathSync(dir) : undefined
    } catch { return undefined }
  }
  const pending = new Map() // sid -> state
  function blankState(event) {
    const turn = event && event.data && event.data.turn
    return {
      startedAt: now(), lastAt: now(),
      task: turn !== undefined && turn !== null ? `t${turn}` : '',
      userText: '', steps: 0, turns: 0, toolCalls: 0, failures: 0,
      interventions: 0, lastCallOk: true, toolNames: [],
    }
  }
  function touch(p) { p.lastAt = now() }
  let shapeBoots = 0   // 桥载荷取证：每次 boot 只说 6 行，够下次判断真名在不在这个事件里
  function settle(sid, reason) {
    const p = pending.get(sid)
    if (!p) return null
    pending.delete(sid)
    const rec = buildAutoEpisode({ ...p, sid, terminal: p.terminal || reason, durationMs: now() - p.startedAt }, cfg)
    if (!rec) { log(`auto-skip sid=${String(sid).slice(0, 8)} ${reason}: ${p.toolCalls === 0 ? '无工具调用（纯聊天轮不落账）' : `工具调用 ${p.toolCalls} < minToolCalls ${cfg.minToolCalls || 1}`}${p.userText ? '' : ' · 且无用户文本'}`); return null }
    if (p.contract && rec.taskId === p.contract.taskId && p.terminal === 'completed') {
      const receipts = readJsonl(path.join(cfg.dataDir, 'test-receipts.jsonl'))
      const assessment = assess(p.contract, receipts.filter(r => Number.isFinite(r?.atMs) && r.atMs >= p.startedAt && r.atMs <= now()))
      Object.assign(rec, assessment, {contract:p.contract})
      if (assessment.verified) {
        rec.verifiedBy = 'local-test-feed'
        rec.verifiedAt = rec.at
        rec.action = p.contract.strategy
        rec.domain = p.contract.domain
      }
    }
    const q=p.request
    if(q && !p.contract && p.terminal==='completed' && p.endTurn===p.startTurn && p.endRoot===q.root && rec.taskId===q.taskId && !p.failures && p.toolResults===p.toolCalls){
      const v=inspectRequest(q,sid,p.endTurn,p.endRoot,now())
      rec.snapshot={taskId:q.taskId,count:q.rules.length,standard:q.standard,runId:q.runId,at:q.at,results:v.results}
      if(v.verified){
        rec.outcome=v.outcome
        rec.verified=true
        rec.verifiedAt=rec.at
        rec.verifiedBy='direct-artifact-check'
        rec.resultEvidence=snapshotEvidence(rec.taskId,rec.snapshot)
        if(!validSnapshot(rec)){rec.verified=false;rec.outcome='unknown';delete rec.resultEvidence}
        rec.action='按直接请求核对文件快照（不评价回复质量）'
        if(v.replan)rec.replan=v.replan
      }
    }
    write(rec)
    return rec
  }
  /** session/event 处理器本体：同步，无 next，永不抛。 */
  function onEvent(session, event) {
    try {
      if (!cfg.autoCapture || !event || !event.type) return
      const sid = String((session && session.id) || 'default')
      const type = event.type
      if (type === 'turn/start') {
        settle(sid, 'turn/start 前先结算悬空轮')  // 上一轮没等到 turn/end
        const state = blankState(event)
        state.startTurn=event.data?.turn
        state.root=workspace(session)
        pending.set(sid, state)
        if (cfg.dataDir && state.task && sid !== 'default') {
          const contracts = readJsonl(path.join(cfg.dataDir,'test-contracts.jsonl')).filter(c => c?.sessionId === sid && c.taskId === `${sid}:${state.task}` && Number.isFinite(c.atMs) && c.atMs <= state.startedAt && state.startedAt-c.atMs < 3600000)
          state.external=contracts.length>0
          if (contracts.length === 1) {
            const {taskId,runId,checks,strategy,domain} = contracts[0]
            if (typeof strategy === 'string' && strategy.trim().length >= 4 && strategy.length <= 160 && Array.isArray(checks) && checks.length <= 64 && checks.every(s=>typeof s==='string' && s.length<=256) && typeof runId==='string' && runId.length<=128)
              state.contract = {sessionId:sid,taskId,runId,checks,strategy,domain:typeof domain==='string'?domain.slice(0,60):''}
          }
        }
        return
      }
      let p = pending.get(sid)
      if (!p) { p = blankState(event); pending.set(sid, p) }
      touch(p)
      if (type === 'user/message') {
        const src = event.data && event.data.source && event.data.source.kind
        if(src!=='runtime-context'){
          p.request=null
          if(!p.seenInput && !p.external && !p.steps && !p.toolCalls && !p.toolResults && p.root && p.root===workspace(session)){
            p.request=freezeRequest(event.data,sid,p.startTurn,p.root,p.startedAt)
          }
          p.seenInput=true
        }
        const text = userTextOf(event)
        if ((src === undefined || src === 'user' || src === 'relay') && text) {
          if (p.toolCalls > 0 || p.steps > 0) p.interventions += 1  // 轮中再来一条=打断/补话
          p.turns += 1
          if (!p.userText) p.userText = text
        }
      } else if (type === 'assistant/message') {
        p.steps += 1
      } else if (type === 'tool/call') {
        p.toolCalls += 1
        const raw = String((event.data && event.data.name) || '').trim()
        const name = toolTagOf(event && event.data)
        if (p.toolNames.length < 16 && !p.toolNames.includes(name)) p.toolNames.push(name)
        // 取证：桥名进了事件时，把载荷形状说 6 行——下次就知道真名到底在不在这个事件里
        if (WRAPPER_RE.test(raw) && shapeBoots < 6) {
          shapeBoots++
          const d = (event && event.data) || {}
          log(`bridge-shape ${shapeBoots}/6 keys=${Object.keys(d).join(',')} argType=${typeof d.arguments} ` +
            `cmdTail=${/"(?:command|cmd)"\s*:/.test(String(d.arguments ?? ''))} ` +
            `head=${String(d.arguments ?? d.input ?? '').replace(/\s+/g, ' ').slice(0, 160)}`)
        }
      } else if (type === 'tool/result') {
        p.toolResults = (p.toolResults || 0) + 1
        p.lastCallOk = !resultIsError(event)
        if (!p.lastCallOk) p.failures += 1
      } else if (type === 'turn/end') {
        p.endTurn=event.data?.turn
        if(p.request) p.endRoot=workspace(session)
        p.terminal = event.data?.reason?.kind || event.data?.reason || 'unknown'
        settle(sid, 'turn/end')
        return
      }
    } catch (e) { try { log('session/event failed: ' + (e && e.message)) } catch {} }
  }
  /** maxIdleMs 清扫：宿主崩/漏 turn/end 时把悬空轮结算掉。 */
  function sweep() {
    try {
      const idle = Number(cfg.maxIdleMs) || 120000
      for (const [sid, p] of [...pending.entries()]) {
        if (now() - p.lastAt > idle) settle(sid, `idle>${idle}ms 兜底结算`)
      }
    } catch (e) { try { log('sweep failed: ' + (e && e.message)) } catch {} }
  }
  return { onEvent, settle, sweep, pending }
}

/** 检索情节：按关键词匹配情境/行动/教训/标签。 */
export function emptyRecallText(key) {
  const miss = '没有匹配的情节记录'
  const q = key.replace(/\s+/g,'').replace(/[?？。]+$/,'')
  if (!/^(?:请问)?(?:情节记忆(?:如何|怎么|怎样)复核|(?:如何|怎么|怎样)复核情节记忆|情节记忆复核(?:流程|步骤|方法)|episodic_verify怎么用)$/i.test(q)) return miss
  return miss + '。\n【工具说明】episodic_recall 用关键词找 ID，再用完整 ID 查证据。核实后用 episodic_verify(id, by, note) 记录依据；仅验收任务时填 result，note 须附回执。'
}

let wordSegmenter
export function recallEpisodes(episodes, query, limit) {
  const q = String(query || '').trim().toLowerCase()
  if (!q) return episodes.slice(-limit)
  const left = /^\d/.test(q), right = /\d$/.test(q)
  const rejected = new Set()
  function matches(value, row) {
    const text = String(value ?? '').toLowerCase()
    if (!left && !right) return text.includes(q)
    for (let i = text.indexOf(q); i >= 0; i = text.indexOf(q, i + 1)) {
      const end = i + q.length
      if ((left && /(?:[a-z0-9_]|\d\.)$/.test(text.slice(Math.max(0,i-2),i))) ||
          (right && /^(?:[a-z0-9_]|\.\d)/.test(text.slice(end,end+2)))) {
        rejected.add(row)
        continue
      }
      return true
    }
    return false
  }
  const exact = episodes.filter(e => matches(e.situation,e) || matches(e.action,e) ||
    matches(e.lesson,e) || (e.tags || []).some(t => matches(t,e))).slice(-limit)
  if (exact.length || q.length > 120 || /^ep-/.test(q) || !Intl.Segmenter) return exact
  wordSegmenter ??= new Intl.Segmenter('zh', { granularity: 'word' })
  const terms = new Set()
  for (const {segment,isWordLike} of wordSegmenter.segment(q)) {
    if (isWordLike && !/^(怎么|如何|请问|怎样|后|的|了|吗|呢)$/.test(segment)) terms.add(segment)
  }
  if (terms.size < 2 || terms.size > 8) return exact
  // Keep identifiers and dotted versions whole: 2 must not match 12 or 2.1.
  const identifiers = s => s.match(/[a-z0-9_]+(?:\.[a-z0-9_]+)*/g) || []
  const required = identifiers(q)
  return episodes.filter(e => {
    if (rejected.has(e)) return false
    const body = [e.situation,e.action,e.lesson,...(e.tags || [])].join('\n').toLowerCase()
    for (const term of terms) if (!body.includes(term)) return false
    if (required.length) {
      const found = new Set(identifiers(body))
      if (!required.every(id => found.has(id))) return false
    }
    return true
  }).slice(-Math.min(limit ?? 2,2))
}

/** 聚合：成功率、按标签分组的成败、复发教训、v0.3 分层与复核状态。 */
export function aggregateEpisodes(episodes) {
  const total = episodes.length
  const byOutcome = { success: 0, failure: 0, mixed: 0, unknown: 0 }
  for (const e of episodes) {
    const valid = e.verified === true && String(e.resultEvidence || '').trim() && ['success','failure','mixed'].includes(e.outcome)
    byOutcome[valid ? e.outcome : 'unknown']++
  }
  const known = total - byOutcome.unknown
  const successRate = known ? byOutcome.success / known : null
  const byLayer = { contextual: 0, knowledge: 0, structural: 0, self: 0 }
  for (const e of episodes) byLayer[layerOf(e)] += 1
  const verifiedCount = episodes.filter(e => e.verified).length
  const unverifiedHigh = episodes.filter(e => layerOf(e) !== 'contextual' && !e.verified)
  // 复发教训：相同教训文本出现多次
  const lessonCount = new Map()
  for (const e of episodes) {
    if (!e.lesson) continue
    lessonCount.set(e.lesson, (lessonCount.get(e.lesson) || 0) + 1)
  }
  const recurring = [...lessonCount.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1])
  return { total, byOutcome, successRate, byLayer, verifiedCount, unverifiedHigh, recurring }
}

/** 渲染注入段：最近情节 + 复发教训 + v0.3 分层与未复核预警。 */
export function renderEpisodic(episodes, cfg) {
  if (!episodes.length) {
    return '【情节记忆】还没有记录 —— 做完一件事后，用 episodic_record 记下「情境→行动→结果→教训」；带教训的进知识层、有证据的进结构层，用 episodic_verify 复核，带结果的经验库才会长出来。\n'
  }
  const agg = aggregateEpisodes(episodes)
  const lines = [`【情节】${agg.total}条 未验收${agg.byOutcome.unknown} 成功${agg.byOutcome.success} 失败${agg.byOutcome.failure} 混合${agg.byOutcome.mixed}`]
  // Show a rate only with enough outcome-tagged samples; small samples already
  // appear as raw success/failure/mixed counts in the first line.
  if (agg.successRate !== null && agg.total - agg.byOutcome.unknown >= 10) lines.push(`成功率 ${(agg.successRate * 100).toFixed(0)}%`)
  lines.push(`层 情景${agg.byLayer.contextual} 知识${agg.byLayer.knowledge} 结构${agg.byLayer.structural} 自我${agg.byLayer.self} 已复核${agg.verifiedCount}`)
  // v0.3 · 未复核的高层记忆点名：别当事实用
  if (agg.unverifiedHigh.length) {
    lines.push(`未复核高层 ${agg.unverifiedHigh.length} 条（勿当事实；引用先说明依据）：`)
    for (const e of agg.unverifiedHigh.slice(-cfg.maxLessonInject)) {
      lines.push(`- [${LAYER_LABEL[layerOf(e)]}·未复核] ${e.situation.slice(0, 24)} → ${e.id}（episodic_verify 复核）`)
    }
  }
  // 复发教训
  if (agg.recurring.length) {
    lines.push('反复出现的教训（优先记住）：')
    for (const [lesson, n] of agg.recurring.slice(0, cfg.maxLessonInject)) lines.push(`- ${lesson}（出现 ${n} 次）`)
  }
  // 最近情节：auto 记录带证据数字（步/工具/失败），让账本里的数真正被用起来
  // 占位型自动记录只保留在账本里，不拿来占每轮注入预算。
  const placeholderAuto = /^(?:任务\s*(?:未具名|t\d+)|继续(?:优化)?[吧啊]?|重启了|(?:你)?(?:看看|查下)?进度(?:到哪了|到啥了|如何|怎么样了))[。！？!?]*$/i
  const recent = episodes
    .slice(-cfg.maxEpisodesInject)
    .filter(e => !(e.auto && placeholderAuto.test(String(e.situation || '').trim())))
  if (recent.length) {
    lines.push('近事：')
    for (const e of recent) {
      const oc = e.outcome === 'success' ? '✅' : e.outcome === 'failure' ? '❌' : '⚠️'
      const ev = e.auto ? ` （${Number(e.steps) || 0} 步 · ${Number(e.toolCalls) || 0} 工具${Number(e.failures) > 0 ? ` · ${e.failures} 失败` : ''}）` : ''
      lines.push(`- [${LAYER_LABEL[layerOf(e)]}${e.verified ? '·已复核' : ''}] ${e.outcome} ${oc} ${e.situation.slice(0, 40)}${ev}${e.lesson ? ' · 教训：' + e.lesson.slice(0, 40) : ''}`)
    }
  }
  const text = lines.join('\n') + '\n'
  // 折叠按 UTF-8 字节走码点（旧版 text.slice 对中文会超投 ~3 倍）
  if (Buffer.byteLength(text, 'utf8') > cfg.maxInjectBytes) {
    const note = '…（情节记忆按预算折叠，全量在账本里）\n'
    return clampBytes(text, Math.max(0, cfg.maxInjectBytes - Buffer.byteLength(note, 'utf8'))) + note
  }
  return text
}

export const name = 'dsh-episodic'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const dir = String(cfg.dataDir || DEFAULT_DIR)
  const log = m => { try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'episodic.log'), `[${new Date().toISOString()}] ${m}\n`, 'utf8') } catch {} }

  log('boot v0.3.0 dir=' + dir + ' enabled=' + cfg.enabled + ' autoCapture=' + cfg.autoCapture)

  const reg = (n, desc, props, req, schema, renderText, exec) => ctx.tools.register({
    name: n, description: desc,
    parameters: { type: 'object', properties: props, required: req },
    output: { schema: { type: 'object', properties: schema, required: ['ok'] }, render: renderText },
    execute: exec,
  })

  reg('episodic_record', '记一条带结果的情节经验：situation 情境、action 我做了什么、outcome 结果（success/failure/mixed）、lesson 学到什么、tags 标签。可选 layer 分层（contextual 情景 直接落盘 / knowledge 知识 必须带 lesson / structural 结构 必须带 lesson+evidence / self 自我 还需 confirmed=true 主人授权）；结构层及以上的 evidence 是验证指针或复跑结果。知识/结构/自我层的记录未经 episodic_verify 复核前只算候选，别当事实用。', {
    situation: { type: 'string' }, action: { type: 'string' }, outcome: { type: 'string' },
    lesson: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } },
    layer: { type: 'string' }, evidence: { type: 'string' }, confirmed: { type: 'boolean' },
  }, ['situation', 'outcome'],
    { ok: { type: 'boolean' }, id: { type: 'string' }, layer: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.ok ? `记下情节 ${v.id}（${v.layer}）` : v.reason || '没记成' }],
    async a => {
      const gate = gateEpisode(a.layer, a.lesson, a.evidence, a.confirmed)
      if (!gate.ok) return { ok: false, id: '', layer: '', reason: gate.reason }
      const e = recordEpisode(dir, a.situation, a.action, a.outcome, a.lesson, a.tags, { layer: gate.layer, evidence: a.evidence, confirmed: a.confirmed })
      if (e) log(`ep ${e.id} ${e.outcome} layer=${e.layer}`)
      return e ? { ok: true, id: e.id, layer: e.layer } : { ok: false, id: '', layer: '', reason: 'situation 为空' }
    })

  reg('episodic_verify', '复核一条情节（结构层/自我层复核后才在注入里算已复核）：id 情节 id、by 复核者（如 owner/agent）、note 复核说明（依据或复跑结果）。未复核的高层记忆在注入里会被点名。', {
    id: { type: 'string' }, by: { type: 'string' }, note: { type: 'string' },
    result: { type: 'string', enum: ['success','failure','mixed','unknown'], description: '可选：验收任务结果，必须在 note 附测试回执或用户反馈依据；不填只复核记忆。' },
  }, ['id','note'],
    { ok: { type: 'boolean' }, id: { type: 'string' }, verified: { type: 'boolean' } },
    (_a, v) => [{ type: 'text', text: v.ok ? `复核完成 ${v.id}（${v.verified}）` : '没复核成（id 不存在）' }],
    async a => {
      if (!a.note?.trim()) throw new Error('复核或验收必须填写 note 依据')
      const e = verifyEpisode(dir, a.id, a.by, a.note, a.result)
      if (e) log(`verify ${e.id} by=${a.by || 'agent'}`)
      return e ? { ok: true, id: e.id, verified: true } : { ok: false, id: '', verified: false }
    })

  reg('episodic_recall', 'query 填关键词查情节摘要，填完整 ep- ID 查单条教训和证据。', {
    query: { type: 'string' }, limit: { type: 'number' },
  }, ['query'],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const n = Math.max(1, Math.min(10, Number(a.limit) || 5))
      const rows = readEpisodes(dir)
      const key = String(a.query || '').trim()
      if (/^ep-[\w-]+$/i.test(key)) {
        const e = rows.find(x => x.id === key)
        if (!e) return { ok: true, text: '没有匹配的情节 ID' }
        const accepted = e.verified === true && String(e.resultEvidence || '').trim() && ['success','failure','mixed'].includes(e.outcome)
        return { ok: true, text: [
          `${e.id} [${LAYER_LABEL[layerOf(e)]}·${e.verified ? '已复核' : '未复核'}] ${accepted ? e.outcome : '未验收'}`,
          `情境：${e.situation}`, `行动：${e.action}`, `教训：${e.lesson || '无'}`,
          e.evidence && `证据：${e.evidence}`, e.verifyNote && `复核：${e.verifyNote}`,
          e.resultEvidence && e.resultEvidence !== e.verifyNote && `结果依据：${e.resultEvidence}`,
          e.reviewHistory?.length && `历史快照 ${e.reviewHistory.length} 条，上一版：${formatPriorReview(e.reviewHistory.at(-1))}`,
          e.replan && `复测：${e.replan}`
        ].filter(Boolean).join('\n') }
      }
      const hint = transferHint(rows,a.query)
      const list = recallEpisodes(rows, a.query, n)
      if (!list.length) return { ok: true, text: hint || emptyRecallText(key) }
      const lines = list.map(e => {
        const oc = e.verified !== true || !e.resultEvidence?.trim?.() || !['success','failure','mixed'].includes(e.outcome) ? '未验收' : e.outcome === 'success' ? '✅' : e.outcome === 'failure' ? '❌' : '⚠️'
        const tag = `[${LAYER_LABEL[layerOf(e)]}${e.verified ? '·已复核' : ''}]`
        return `- ${e.id} ${tag} ${oc} ${e.situation.slice(0, 50)}${e.lesson ? ' · 教训：' + e.lesson.slice(0, 50) + (e.lesson.length > 50 ? '…' : '') : ''}${oc==='❌' && e.replan ? ' · 复测：'+e.replan : ''}`
      })
      if(hint) lines.unshift(hint)
      return { ok: true, text: lines.join('\n') }
    })

  reg('episodic_status', '只读查看情节记忆统计：总条数、成功率、按结果分布、反复出现的教训。不写入。', {}, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async () => {
      const episodes = readEpisodes(dir)
      if (!episodes.length) return { ok: true, text: '还没有情节记录' }
      const agg = aggregateEpisodes(episodes)
      const lines = [`情节 ${agg.total} 条 · 未验收 ${agg.byOutcome.unknown} · 成功 ${agg.byOutcome.success} · 失败 ${agg.byOutcome.failure} · 混合 ${agg.byOutcome.mixed}`]
      if (agg.successRate !== null) lines.push(`已验收样本成功率 ${(agg.successRate * 100).toFixed(0)}%（n=${agg.total-agg.byOutcome.unknown}，不代表总体）`)
      lines.push(`分层：情景 ${agg.byLayer.contextual} · 知识 ${agg.byLayer.knowledge} · 结构 ${agg.byLayer.structural} · 自我 ${agg.byLayer.self} · 已复核 ${agg.verifiedCount}`)
      if (agg.unverifiedHigh.length) lines.push(`未复核高层记忆 ${agg.unverifiedHigh.length} 条（episodic_verify 复核）`)
      if (agg.recurring.length) {
        lines.push('反复出现的教训：')
        for (const [lesson, n] of agg.recurring) lines.push(`- ${lesson}（${n} 次）`)
      }
      return { ok: true, text: lines.join('\n') }
    })

  reg('episodic_review', '复盘情节记忆：列出最近 N 条情节的完整内容（情境/行动/结果/教训），用于回看自己做过的事和学到的东西。', { limit: { type: 'number' } }, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const n = Math.max(1, Math.min(15, Number(a.limit) || 8))
      const list = readEpisodes(dir).slice(-n)
      if (!list.length) return { ok: true, text: '还没有情节记录' }
      const lines = list.map(e => {
        const oc = e.outcome === 'success' ? '✅' : e.outcome === 'failure' ? '❌' : '⚠️'
        return `- [${LAYER_LABEL[layerOf(e)]}${e.verified ? '·已复核' : ''}] ${oc} 情境：${e.situation.slice(0, 60)}\n  行动：${e.action.slice(0, 80)}\n  教训：${e.lesson || '（无）'}`
      })
      return { ok: true, text: lines.join('\n') }
    })

  if (cfg.enabled) {
    ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
      const out = await next()
      try {
        const block = renderEpisodic(readEpisodes(dir), cfg)
        if (block && out && Array.isArray(out.contexts)) {
          out.contexts.push({ name: 'episodic:self', order: cfg.order, text: block })
        }
      } catch (e) { log('assemble failed: ' + (e && e.message)) }
      return out
    })

    // ── v0.2 · 事件驱动自动捕获（对齐 dsh-agent-skill：挂事件不挂提醒）──
    // session/event 是同步 emit：签名 (session, event)，无 next，不许返回 promise。
    if (cfg.autoCapture) {
      const history = readJsonl(epPath(dir))
      let totalRecords = history.length
      let recent = history.filter(e => e.auto === true).map(e => Date.parse(e.at)).filter(Number.isFinite)
      const writeAuto = rec => {
        try {
          const now = Date.now()
          recent = recent.filter(ts => ts > now - 86400000 && ts <= now)
          if (cfg.maxAutoEpisodes && recent.length >= cfg.maxAutoEpisodes) {
            log(`auto-skip ${rec.id}: 24h auto limit ${recent.length}/${cfg.maxAutoEpisodes}`)
            return
          }
          appendJsonl(epPath(dir), rec)
          recent.push(now)
          totalRecords += 1
          log(`auto-ep ${rec.id} ${rec.outcome} steps=${rec.steps} tools=${rec.toolCalls} fail=${rec.failures} int=${rec.interventions} dur=${rec.durationMs}ms total=${totalRecords}`)
        } catch (e) { log('auto write failed: ' + (e && e.message)) }
      }
      const cap = createTurnCapture({ cfg, write: writeAuto, log,
        workingDirectory: session => ctx.get?.('workingDirectory')?.get(session) })
      ctx.on('session/event', cap.onEvent)
      // 悬空轮兜底：漏收 turn/end（重启/中断异常）时 maxIdleMs 后结算。定时器失败不影响主路径。
      try {
        const timer = setInterval(() => cap.sweep(), Math.max(10000, Math.min(60000, Number(cfg.maxIdleMs) || 120000)))
        if (timer && typeof timer.unref === 'function') timer.unref()
      } catch (e) { log('sweep timer failed: ' + (e && e.message)) }
      log(`autoCapture on: hooks registered: assemble + session/event (minToolCalls=${cfg.minToolCalls} maxIdleMs=${cfg.maxIdleMs} cap=${cfg.maxAutoEpisodes})`)
    } else {
      log('hooks registered: assemble only (autoCapture off)')
    }
  }
}

export default { name, inject, apply }
import {freezeRequest,inspectRequest,snapshotEvidence,validSnapshot} from './decision.mjs'
