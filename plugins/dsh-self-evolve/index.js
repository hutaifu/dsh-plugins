/**
 * dsh-self-evolve —— 自我迭代闭环（2026-11-28 新建）
 *
 * 职责单一：把「反馈」经过验证/淘汰后，落成可审计、可回滚、会收敛的规则文件。
 * 这是 agent 层的自我迭代（改规则/技能文件），不碰模型权重、不改 vcp-memory 的召回算法。
 *
 * 六步闭环：
 *   1. 观察    —— 每轮捕获验证信号：用户显式反馈 + **工具真实成败**（结果驱动）
 *   2. 提炼    —— 从反馈生成规则候选 cand（带来源指针）
 *   3. 写入    —— cand 分级；只有 committed 级进账本
 *   4. 加载    —— system-prompt/assemble 注入少量高置信规则（有预算）
 *   5. 验证    —— 规则被命中后，用下一轮信号判成功/失败，记 evolve-stats.jsonl
 *   6. 淘汰/改写 —— 零命中或负面的降入冷层；反复有效的升级置信度
 *
 * v0.2 升级（2026-12-01，AGI 方向·结果驱动学习）：
 *   旧版只认用户嘴上的"有用/没用"。但真正的自我进化要吃**执行结果**——
 *   一条规则说"改完要跑测试"，那测试跑绿/跑红就是最硬的验证信号，不靠人评价。
 *   本版新增：
 *     · tools/result 钩子：捕获工具调用成败（isError / [exit code: N]），写 evolve-signals.jsonl
 *     · evolve_outcome 工具：把一次真实结果（help/hurt/neutral）绑到某条规则上
 *     · verify() 同时统计显式反馈与工具信号，规则被真实结果验证后才升级
 *   边界不变：不改 vcp-memory、不做向量、不写别家账本、不硬删记忆。
 *
 * v0.3 升级（2026-12-04，修「先有规则还是先有验证」的死循环）：
 *   v0.2 的 tools/result 只在**账本里已经有待验证规则**时才落信号，否则只往 debug 日志
 *   写一行 `signal unbound` 就丢弃。而规则又只能由人手动调 evolve_rule_add 或用户口头反馈
 *   才产生——于是线上从 11-28 起 evolve-ledger/stats 一直是 0 字节：观测永远进不来。
 *   本版把「观测」和「归因」拆开：
 *     · 每次执行类工具的成败**无条件**写 evolve-events.jsonl（原始事实，不带规则字段）
 *     · 同一工具在窗口内反复失败（≥minRecurrence）→ 自动长一条 cand 规则（证据驱动，
 *       带 src 去重，不重复长）——这是「结果驱动」真正的起点，不等人提醒
 *     · 之后同工具的成败继续按原逻辑绑到待验证规则上
 *   规则正文仍是模板化的「反复失败先做什么」，kind 只到 cand：它必须被后续真实成败
 *   验证够 minHitsToPromote 次才升 committed，插件不替它编造已验证的置信度。
 */
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const HUB = process.env.DSH_EVOLVE_HUB || 'D:/AI/memory/hub'
const LEDGER = path.join(HUB, 'evolve-ledger.jsonl')      // 规则候选/正式
const STATS = path.join(HUB, 'evolve-stats.jsonl')        // 验证记录
const AUDIT = path.join(HUB, 'audit-self.jsonl')          // hash 链审计
const COLD = path.join(HUB, 'evolve-cold.jsonl')          // 淘汰冷层
const STATE = path.join(HUB, 'evolve-state.json')         // 会话级待验证队列
const SIGNALS = path.join(HUB, 'evolve-signals.jsonl')    // v0.2：工具真实成败信号
const EVENTS = path.join(HUB, 'evolve-events.jsonl')      // v0.3：无条件原始成败事实

const DEFAULTS = {
  maxInjectBytes: 1536,     // 每轮注入规则的最大字节（省 token）
  minHitsToPromote: 2,      // 被验证成功几次才升 committed
  maxMissesToDemote: 3,     // 连续失败几次降冷层
  coldAfterDays: 30,        // 零命中多少天降冷层
  top: 5,                   // 最多注入几条规则
  signalMinExec: 1,         // v0.2：至少几次真实执行才作为规则验证信号
  autoCand: true,           // v0.3：允许从反复失败里自动长候选规则（关掉就只记事实）
  minRecurrence: 3,         // v0.3：同一工具在窗口内失败几次才值得长一条规则
  recurrenceWindowMin: 120, // v0.3：回看窗口（分钟）
  maxEvents: 20000,         // v0.3：原始事实流上限，超了不再写（防跑飞吃磁盘）
}
let cfg = { ...DEFAULTS }

function dbg(msg) { try { fs.appendFileSync(path.join(HUB, 'evolve-debug.log'), `[${new Date().toISOString()}] ${msg}\n`) } catch {} }
function ensure(p) { try { fs.mkdirSync(path.dirname(p), { recursive: true }) } catch {} }
function readJsonl(p) {
  try { return String(fs.readFileSync(p, 'utf8')).split('\n').filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) }
  catch { return [] }
}
function appendJsonl(p, obj) { ensure(p); fs.appendFileSync(p, JSON.stringify(obj) + '\n', 'utf8') }

// ── 显式反馈识别（只认明确的话，不猜）────────────
const FEEDBACK_POS = /(这条|刚才|这个|以上).{0,12}(有用|对|记住|记下来|说得对|正是)/i
const FEEDBACK_NEG = /(这条|刚才|这个|以上).{0,12}(没用|错了|不对|别记|删掉|胡说)/i

function detectFeedback(text) {
  const s = String(text || '')
  if (FEEDBACK_NEG.test(s)) return 'neg'
  if (FEEDBACK_POS.test(s)) return 'pos'
  return null
}

// ── 提炼：从反馈生成规则候选 ────────────────────
function distill(prevText, feedback) {
  const t = String(prevText || '').trim()
  if (!t || t.length < 6) return null
  // 取上一句 assistant 的核心断言当规则正文（不塞全文，省 token）
  const core = t.split('\n').map(x => x.trim()).filter(x => x && !x.startsWith('#') && !x.startsWith('```')).slice(0, 1)[0] || t.slice(0, 160)
  return {
    id: `r-${Date.now().toString(36)}`,
    text: core.slice(0, 200),
    kind: 'cand',
    feedback,
    hits: 0,
    misses: 0,
    at: new Date().toISOString(),
  }
}

// ── 校验：规则被命中后，用下一轮反馈判定 ─────────
function verify(pending, match) {
  // 全局队列可能来自不同会话。只接受单独点名一条规则的明确评价。
  if (!match || pending.filter(r => r.id === match[1]).length !== 1) return
  const id = match[1]
  const ledger = readJsonl(LEDGER)
  if (ledger.filter(r => r.id === id).length !== 1) return
  const rule = ledger.find(r => r.id === id)
  const verdict = ['有用','说得对'].includes(match[2]) ? 'pos' : 'neg'
  appendJsonl(STATS, { rule:id, verdict, at:new Date().toISOString(), from:'explicit-feedback', detail:match[2] })
  const stats = readJsonl(STATS).filter(s => s.rule === id)
  rule.hits = stats.filter(s => s.verdict === 'pos').length
  rule.misses = stats.filter(s => s.verdict === 'neg').length
  const signals = readSignals().filter(s => s.rule === id && ['pos','neg'].includes(s.verdict))
  if (signals.length) {
    rule.signalHits = signals.filter(s => s.verdict === 'pos').length
    rule.signalMisses = signals.length - rule.signalHits
  }
  if (rule.kind === 'cand' && rule.hits + (rule.signalHits || 0) >= cfg.minHitsToPromote) rule.kind = 'committed'
  const ageD = (Date.now() - Date.parse(rule.at)) / 86400000
  const demote = rule.misses + (rule.signalMisses || 0) >= cfg.maxMissesToDemote || (!rule.hits && !rule.signalHits && ageD > cfg.coldAfterDays)
  if (demote) appendJsonl(COLD,{...rule,demotedAt:new Date().toISOString(),why:rule.misses?'neg-feedback':'stale-zero-hit'})
  for (const file of [LEDGER, STATE]) {
    const raw = fs.readFileSync(file,'utf8')
    let count = 0
    const updated = raw.replace(/[^\r\n]+/g, line => {
      try { if (JSON.parse(line)?.id !== id) return line } catch { return line }
      count++
      return file === STATE || demote ? '' : JSON.stringify(rule)
    })
    if (count !== 1) throw new Error('rule changed during feedback')
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp,updated,{flag:'wx'})
    try {
      if (fs.readFileSync(file,'utf8') !== raw) throw new Error('concurrent feedback')
      fs.renameSync(tmp,file)
    } finally { fs.rmSync(tmp,{force:true}) }
  }
}

// ── v0.2 结果驱动：工具真实成败信号 ────────────────
// 只记「执行过」的信号（工具真的跑了），不猜。失败判定对齐 claim-gate 的口径：
//   · result 正文带 [exit code: N]（N≠0）
//   · 或 message.content 里有 isError=true
export function readSignals(dir = HUB) {
  return readJsonl(SIGNALS).filter(s => typeof s.rule === 'string' && typeof s.verdict === 'string')
}

export function recordSignal(ruleId, verdict, detail) {
  if (!['pos', 'neg', 'neutral'].includes(verdict)) throw new TypeError('invalid rule verdict')
  appendJsonl(SIGNALS, {
    rule: ruleId,
    verdict,
    detail: String(detail || '').slice(0, 200),
    at: new Date().toISOString(),
    from: 'tool-result',
  })
}

/** 把工具信号并入规则的 hits/misses（不改显式反馈的判定，只做加权）。 */
export function applySignals() {
  const ledger = readJsonl(LEDGER)
  const signals = readSignals()
  if (!signals.length) return
  const byRule = new Map()
  for (const s of signals) {
    if (s.verdict !== 'pos' && s.verdict !== 'neg') continue
    if (!byRule.has(s.rule)) byRule.set(s.rule, { pos: 0, neg: 0 })
    const b = byRule.get(s.rule)
    if (s.verdict === 'pos') b.pos += 1; else b.neg += 1
  }
  let changed = false
  for (const rule of ledger) {
    const b = byRule.get(rule.id)
    if (!b) continue
    // SIGNALS 是完整历史，重复回放不能再次累加。
    if (rule.signalHits === b.pos && rule.signalMisses === b.neg) continue
    rule.signalHits = b.pos
    rule.signalMisses = b.neg
    // v0.3：升级/降级也吃真实结果。旧版只在 verify()（要人嘴评价）里重算 hits，
    // 于是"被真实结果验证后才升级"那句注释从来没兑现过。
    const hits = (rule.hits || 0) + rule.signalHits
    const misses = (rule.misses || 0) + rule.signalMisses
    if (rule.kind === 'cand' && hits >= cfg.minHitsToPromote) rule.kind = 'committed'
    if (misses >= cfg.maxMissesToDemote) {
      appendJsonl(COLD, { ...rule, kind: 'cold', demotedAt: new Date().toISOString(), why: 'result-driven-neg' })
      rule.__drop = true
    }
    changed = true
  }
  const keep = ledger.filter(r => !r.__drop)
  if (changed) fs.writeFileSync(LEDGER, keep.map(r => { delete r.__drop; return JSON.stringify(r) }).join('\n') + '\n', 'utf8')
}

// ── v0.2 辅助：判定一次工具结果是否失败、是否属于"执行类" ─
// 只把"执行类"工具（会真正改状态/跑命令）的成败当作规则验证信号：
// 读文件/列目录/查目录的成功，不能证明规则有用，记了全是噪声。
const EXEC_TOOLS = /^(pwsh|bash|shell|exec|run|npm|pnpm|yarn|node|python|pip|git|docker|deploy|build|test|apply_patch|edit|write|delete|move|copy|install|uninstall|configure|restart|stop|start|kill|curl|wget|ssh|scp|make|cargo|go|rustc|tsc|eslint|prettier)$/

/** 从 tool/result 事件里抽正文（对齐 claim-gate 的 resultBody 口径）。 */
function extractResultBody(result) {
  if (!result) return ''
  if (typeof result === 'string') return result
  const direct = result.result
  if (typeof direct === 'string') return direct
  if (direct && typeof direct === 'object') return JSON.stringify(direct)
  const m = result.message
  if (!m) return ''
  const blocks = Array.isArray(m.content) ? m.content : []
  const out = []
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue
    if (typeof b.text === 'string') out.push(b.text)
    else if (Array.isArray(b.content)) {
      for (const c of b.content) if (c && typeof c.text === 'string') out.push(c.text)
    }
  }
  return out.join('\n')
}

/** 该 tool/result 是否失败：宿主失败标记或 isError。 */
function isResultError(result) {
  if (!result) return false
  const m = result.message
  const blocks = Array.isArray(m && m.content) ? m.content : []
  return blocks.some(b => b && b.isError === true)
}

// ── v0.3 地基：无条件记事实，再从反复失败里自动长候选 ──────────
// 为什么必须有这一段：v0.2 只在「账本里已经有待验证规则」时才落信号，
// 而规则又只能人手调 evolve_rule_add 才产生 —— 观测永远进不来，
// 线上 evolve-ledger/stats 从 11-28 起一直是 0 字节。这里把「记事实」和
// 「归因到规则」拆开：事实先攒着，攒够了证据自己长出第一条候选。

/** 工具名里带桥痕迹（acp_tool_call / mcp__ 前缀等），真名解不出来。 */
const WRAPPER_RE = /acp_tool_call|nuphus|_tool_call$|^mcp__|^tool_(call|execute)$/i

/** 该不该记：执行类才记；桥调用也记（成败是真的，只是不知道是哪个工具）。 */
export function isObservable(name) {
  const s = String(name || '')
  if (!s) return false
  if (EXEC_TOOLS.test(s)) return true
  return WRAPPER_RE.test(s) ? true : /\b(bash|pwsh|npm|pytest|git|docker|tsc)\b/i.test(s)
}

/** 归一化工具名：桥就标成 bridge，不假装知道真名。 */
export function normTool(name) {
  const s = String(name || 'unknown').trim() || 'unknown'
  return WRAPPER_RE.test(s) ? 'bridge' : s
}

export function recordEvent(tool, ok, detail) {
  try {
    if (readJsonl(EVENTS).length > cfg.maxEvents) { dbg(`events capped (${cfg.maxEvents})`); return false }
    appendJsonl(EVENTS, { tool, ok: !!ok, detail: String(detail || '').slice(0, 160), at: new Date().toISOString() })
    return true
  } catch (e) { dbg('recordEvent failed: ' + (e && e.message)); return false }
}

/** 回看窗口内该工具失败了几次。 */
export function recentFailures(tool, events) {
  const since = Date.now() - cfg.recurrenceWindowMin * 60000
  return (events || readJsonl(EVENTS))
    .filter(e => e && e.tool === tool && e.ok === false && new Date(e.at).getTime() >= since).length
}

/** 反复失败 → 长一条候选规则，并放进待验证队列让后续成败绑上来。 */
export function autoCand(tool, events) {
  if (!cfg.autoCand) return null
  if (tool === 'bridge') return null // 不知道是哪个工具，长出来的规则没法执行
  const fails = recentFailures(tool, events)
  if (fails < cfg.minRecurrence) return null
  const src = `fail:${tool}`
  const ledger = readJsonl(LEDGER)
  if (ledger.some(r => r.src === src)) return null // 同一条摩擦只长一次
  const rule = {
    id: `r-${Date.now().toString(36)}`,
    text: `${tool} 在 ${cfg.recurrenceWindowMin} 分钟内失败 ${fails} 次：先读错误正文再换做法，别原样重试`,
    kind: 'cand',
    feedback: 'result',
    hits: 0,
    misses: 0,
    src,
    at: new Date().toISOString(),
  }
  appendJsonl(LEDGER, rule)
  appendJsonl(STATE, rule) // 进待验证队列 —— 这一步才是环闭上的地方
  dbg(`autoCand ${rule.id} from ${src} (${fails} fails)`)
  return rule
}

// ── 注入：少量高置信规则 ────────────────────────
function renderRules() {
  const rules = readJsonl(LEDGER)
    .filter(r => r.kind === 'committed' && Number.isSafeInteger(r.hits) && r.hits > 0 && r.hits >= cfg.minHitsToPromote)
    .sort((a, b) => ((b.hits + (b.signalHits || 0)) - (b.misses + (b.signalMisses || 0))) - ((a.hits + (a.signalHits || 0)) - (a.misses + (a.signalMisses || 0))))
    .slice(0, cfg.top)
  if (!rules.length) return ''
  const head = '【自迭代·已验证规则】\n'
  const body = rules.map(r => {
    const hits = r.hits + (r.signalHits || 0)
    const tag = hits ? `（验证 ${hits} 次）` : ''
    return `- ${r.text}${tag}`
  }).join('\n')
  const block = head + body + '\n'
  return Buffer.byteLength(block, 'utf8') <= cfg.maxInjectBytes ? block : ''
}

export const name = 'dsh-self-evolve'
/** 宿主服务声明：注册工具需要 tools；注入 system prompt 不需要额外 inject。 */
export const inject = ['tools']

export function apply(ctx, config = {}) {
  cfg = { ...DEFAULTS, ...(config || {}) }
  dbg(`APPLY CALLED v0.3.0 autoCand=${cfg.autoCand} minRecurrence=${cfg.minRecurrence}`)
    // hook 1: llm/stream —— 捕获用户显式反馈，触发验证/提炼
    // ★ 签名 (options, next) 且必须调用 next()——cordis 靠 next 放行，不调会阻塞对话流。
    // ★ 必须是同步函数：宿主同步调用瀑布并直接 for await 返回值，
    //   声明成 async 会让返回值变成 Promise，抛 `stream is not async iterable`。
    //   函数体内无 await，去掉 async 即可。
    ctx.on('llm/stream', (options, next) => {
      try {
        const msgs = options && (options.messages || (options.input && options.input.messages))
        if (Array.isArray(msgs)) {
          const last = msgs[msgs.length - 1]
          const content = last?.content ?? last?.text
          const text = last?.role !== 'user' ? '' : typeof content === 'string' ? content :
            Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' ? String(content[0].text || '') : ''
          const match = /^(?:这条规则|规则)?\s*(r-[\w-]+)[\s，,:：]+(有用|说得对|没用|错了|不对)[。！!]*$/u.exec(text.trim())
          if (match) verify(readJsonl(STATE), match)
          else {
            const feedback = detectFeedback(text)
            if (feedback && !readJsonl(STATE).length && msgs.at(-2)?.role === 'assistant') {
              const prev = msgs[msgs.length - 2]
              const cand = distill(prev && (prev.content || prev.text), feedback)
              if (cand) { appendJsonl(LEDGER, cand); dbg(`cand ${cand.id} from ${feedback}`) }
            }
          }
        }
      } catch (e) { dbg('llm/stream failed: ' + (e && e.message)) }
      return next()
    })

    // hook 1b: tools/result —— v0.2 结果驱动：捕获工具真实成败，作为规则验证信号
    // ★ tools/result 是 emit（非瀑布），签名 (exec, result)，无 next 可调用。
    //   只读不改：把成败写进信号账本，真正的 hits/misses 由 verify/applySignals 汇总。
    ctx.on('tools/result', (exec, result) => {
      try {
        if (!exec || !result) return
        const raw = exec && (exec.tool || exec.name)
        if (!isObservable(raw)) return
        const body = extractResultBody(result)
        const failed = /\[exit code: [1-9]\d*\]/.test(body) || isResultError(result)
        const tool = normTool(raw)
        // ① 事实先无条件落盘 —— 这是 v0.2 缺的那一环
        recordEvent(tool, !failed, failed ? String(body).slice(-120) : '')
        // 队列顺序不能证明本次工具使用了哪条规则。归因由 evolve_outcome 显式绑定。
        if (failed) autoCand(tool)
        else dbg(`signal unbound ${tool} pos`)
      } catch (e) { dbg('tools/result failed: ' + (e && e.message)) }
    })

    // hook 2: system-prompt/assemble —— 注入已验证规则（有预算）
    // ★ 签名 (assembly, aCtx, next)，先 await next() 拿结果，再往 contexts 加。
    ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
      const out = await next()
      try {
        const block = renderRules()
        if (block && out && Array.isArray(out.contexts)) {
          out.contexts.push({ name: 'evolve:rules', order: 133, text: block })
        }
      } catch (e) { dbg('assemble failed: ' + (e && e.message)) }
      return out
    })

    // 工具：手动记一条规则（显式，便于用户主动喂）
    ctx.tools.register({
      name: 'evolve_rule_add',
      description: '手动记一条自我迭代规则（经过你确认的规则才会进验证池）。',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      // ★ dsh-tools 强制每个 tool 声明 output{schema,render}，漏了会在加载期抛
      //   `tool "evolve_rule_add" must declare output {...}` → 插件加载失败。
      //   render 必须返回 ContentBlock[]（不是 string）。
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            id: { type: 'string' },
          },
          required: ['ok', 'id'],
        },
        render: (_args, value) => [
          { type: 'text', text: value.ok ? `待验证 ${value.id}` : '规则内容不能为空' },
        ],
      },
      execute: async (args) => {
        const text = String(args.text || '').trim().slice(0, 200)
        if (!text) return { ok: false, id: '' }
        const r = { id: `r-${Date.now().toString(36)}-${randomUUID().slice(0,8)}`, text, kind: 'cand', hits: 0, misses: 0, at: new Date().toISOString(), from: 'manual' }
        appendJsonl(LEDGER, r)
        appendJsonl(STATE, r)
        return { ok: true, id: r.id }
      },
    })

    // 工具（v0.2）：把一次真实执行结果绑到某条规则上，作为结果驱动的验证信号
    ctx.tools.register({
      name: 'evolve_outcome',
      description: '结果驱动验证：把一次真实执行结果（help 帮助了/hurt 有害/neutral 无关）绑到某条规则上。rule_id 规则 id，verdict 判定，note 可选说明。用于让规则被真实结果验证/淘汰，不靠人嘴上评价。',
      parameters: {
        type: 'object',
        properties: {
          rule_id: { type: 'string' }, verdict: { type: 'string', enum: ['help', 'hurt', 'neutral'] }, note: { type: 'string' },
        },
        required: ['rule_id', 'verdict'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            id: { type: 'string' },
            verdict: { type: 'string' },
          },
          required: ['ok', 'id'],
        },
        render: (_args, value) => [
          { type: 'text', text: value.ok ? `记下结果信号 ${value.id}（${value.verdict}）` : '没记成（规则 id 或判定无效）' },
        ],
      },
      execute: async (args) => {
        const ledger = readJsonl(LEDGER)
        const rule = ledger.find(r => r.id === args.rule_id)
        if (!rule) return { ok: false, id: '', verdict: '' }
        if (!['help', 'hurt', 'neutral'].includes(args.verdict)) return { ok: false, id: '', verdict: '' }
        const v = args.verdict === 'hurt' ? 'neg' : args.verdict === 'help' ? 'pos' : 'neutral'
        recordSignal(rule.id, v, String(args.note || '').slice(0, 200))
        if (v !== 'neutral') applySignals()
        dbg(`outcome ${rule.id} ${v}`)
        return { ok: true, id: `${rule.id}:${Date.now().toString(36)}`, verdict: args.verdict }
      },
    })

  dbg('self-evolve loaded')
}

// 兼容 default 形式的加载器
export default { name, inject, apply }
