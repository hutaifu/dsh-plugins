/**
 * dsh-calibration —— 元认知置信度校准（2026-12-01 新建）
 *
 * 职责单一：让智能体**知道自己的判断到底准不准**。
 * 记录自己下的每个判断（claim）以及当时给出的置信度，事后核对对错，
 * 算出校准度（calibration）与 Brier 分，再把结论注入提示，让它据此调整表达。
 *
 * 它补的是什么（对齐 AGI 能力维度里的「元认知 / 反思」）：
 *   现有栈里 claim-gate 管「有没有证据支撑声明」，context-truth 管「上下文压力读数」，
 *   但没有任何一块度量**判断本身的质量**——模型对自己有多准没有数，于是
 *   要么过度自信（十次错三次还斩钉截铁），要么过度谦虚（明明很准也含糊）。
 *   本插件就是这块「自信的校准器」。
 *
 * 设计要点：
 *   ✓ 判断带置信度（0~1）：calib_record 记录「我认为 X，把握 p」。
 *   ✓ 事后核对：calib_outcome 把某条判断记为 correct / wrong / unknown。
 *   ✓ 校准度按置信度分桶：每个桶算准确率，看「说的把握」和「实际命中率」是否对得上。
 *   ✓ Brier 分：mean((p - outcome)^2)，越低越准，是概率预测的标准度量。
 *   ✓ 只增不删：判断与核对都写 jsonl，核对不改判断原文。
 *   ✗ 不替模型下判断、不改别家账本、不碰会话。
 *
 * v0.2 升级（2026-12-04，剪断「没有判断 ⇒ 校准永远空」的死循环）：
 *   v0.1 的 autoCapture 只给**已存在的未核对判断**补结局，而判断只能由模型主动调
 *   calib_record 才产生。线上 D:/AI/soul/calibration 只有 calib.log，claims.jsonl
 *   从来没生成过 —— 一个 0 判断的校准器。本版把「判断」也接到必然发生的宿主事件上：
 *     · session/event + assistant/message：说出「搞定了/已完成/测试全绿」这类
 *       **完成声明**就自动落一条判断（auto:true，把握按声明本身语气给 0.9）。
 *       这正是长任务研究里最硬的失败形态：把工作没做完的活宣布成做完了。
 *     · tools/result：判断之后、同一轮内**真的跑挂了** → 自动核对为 wrong。
 *       这是硬证据，不是猜。反过来"没挂"不构成 correct，所以不自动补正确 —— 宁可留着未核对。
 *     · 用户纠正 → wrong 的旧路径保留。
 *   边界不变：不碰别家账本，不替模型提炼教训，注入仍按 UTF-8 字节钳制。
 */
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_DIR = 'D:/AI/soul/calibration'

const DEFAULTS = {
  dataDir: DEFAULT_DIR,
  enabled: true,
  maxInjectBytes: 1200,
  order: 142,
  minSamples: 3,          // 至少核对几条才注入校准总结
  maxClaimsInject: 5,     // 注入段最多摆几条未核对/最近的判断
  buckets: 4,             // 置信度分桶数
  autoClaim: true,        // v0.2：从「完成声明」自动长判断（不靠模型主动调工具）
  autoClaimConfidence: 0.9, // 完成声明本身的语气就是高把握，默认按 0.9 记
  autoRefute: true,       // v0.2：声明之后同一轮内真的跑挂 → 自动核对为 wrong
  autoRefuteEvidence: false, // 见 autoRefuteByEvidence 上方注释：无证据不开
  autoRefuteWindowMin: 10, // 只在声明后这么几分钟内核对 —— 否则几小时后无关的失败会追斩旧判断
  autoCaptureWindowMin: 30, // 0.2.6：用户纠正也只追斩这么久之内的判断。线上 c-mx7rymd3-3shg 隔 19 小时被打掉
}

const CLAIMS_FILE = 'claims.jsonl'
const OUTCOMES_FILE = 'outcomes.jsonl'
const STATE_FILE = 'state.json'

function claimsPath(dir) { return path.join(dir, CLAIMS_FILE) }
function outcomesPath(dir) { return path.join(dir, OUTCOMES_FILE) }
function statePath(dir) { return path.join(dir, STATE_FILE) }

function readJsonl(f) {
  try {
    return String(fs.readFileSync(f, 'utf8')).split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(x => x && typeof x === 'object')
  } catch { return [] }
}
function appendJsonl(f, o) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, JSON.stringify(o) + '\n', 'utf8') }
function readState(dir) { try { return JSON.parse(fs.readFileSync(statePath(dir), 'utf8')) } catch { return {} } }
function writeState(dir, s) { try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(statePath(dir), JSON.stringify(s, null, 2), 'utf8') } catch {} }

export function readClaims(dir) { return readJsonl(claimsPath(dir)).filter(c => typeof c.id === 'string') }
export function readOutcomes(dir) { return readJsonl(outcomesPath(dir)).filter(o => typeof o.claimId === 'string') }

export function recordClaim(dir, text, confidence, note, auto) {
  const p = Math.max(0, Math.min(1, Number(confidence) || 0.5))
  const id = `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const claim = {
    id, text: String(text || '').trim().slice(0, 300),
    confidence: p,
    note: String(note || '').slice(0, 200),
    at: new Date().toISOString(),
    // 不写 resolved 字段：append-only 账本没法回填，每条都挂着 resolved:false，
    // 于是「谁核对过」只能去 outcomes.jsonl 连（openClaims 就是这么做的）。
    // 留着那个永远是 false 的字段，等于在每行里放一个陷阱 —— 06:25 我自己就照着它
    // 数出「0/10 闭环」，差点把这条假结论报出去。
  }
  if (auto) claim.auto = true   // 区分「自动捕获的判断」和「模型自己下的判断」，两者校准分开看
  if (!claim.text) return null
  appendJsonl(claimsPath(dir), claim)
  return claim
}

export function recordOutcome(dir, claimId, verdict, note) {
  const v = ['correct', 'wrong', 'unknown'].includes(verdict) ? verdict : 'unknown'
  const o = {
    id: `o-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    claimId: String(claimId || '').slice(0, 60),
    verdict: v,
    note: String(note || '').slice(0, 300),
    at: new Date().toISOString(),
  }
  if (!o.claimId) return null
  appendJsonl(outcomesPath(dir), o)
  return o
}

/** 同一条判断只算最后一次核对（outcomes 是 append-only，改判靠追加不靠删行）。 */
export function latestOutcomes(outcomes) {
  const byClaim = new Map()
  for (const o of outcomes || []) {
    if (!o || typeof o.claimId !== 'string') continue
    const prev = byClaim.get(o.claimId)
    if (!prev || String(o.at || '') >= String(prev.at || '')) byClaim.set(o.claimId, o)
  }
  return [...byClaim.values()]
}

/** 算校准度：按置信度分桶，每桶算准确率；返回整体统计。 */
export function computeCalibration(claims, outcomes) {
  const byId = new Map(claims.map(c => [c.id, c]))
  const resolved = []
  for (const o of latestOutcomes(outcomes)) {
    const c = byId.get(o.claimId)
    if (!c) continue
    resolved.push({ conf: c.confidence, verdict: o.verdict })
  }
  const correct = resolved.filter(r => r.verdict === 'correct').length
  const wrong = resolved.filter(r => r.verdict === 'wrong').length
  const unknown = resolved.filter(r => r.verdict === 'unknown').length
  const scored = correct + wrong
  const accuracy = scored > 0 ? correct / scored : null
  // Brier：把 correct=1 wrong=0，unknown 不计
  let brier = null
  if (scored > 0) {
    let sum = 0
    for (const r of resolved) {
      if (r.verdict === 'unknown') continue
      const o = r.verdict === 'correct' ? 1 : 0
      sum += (r.conf - o) ** 2
    }
    brier = sum / (correct + wrong)
  }
  // 分桶
  const bucketCount = 4
  const buckets = []
  for (let i = 0; i < bucketCount; i++) {
    const lo = i / bucketCount, hi = (i + 1) / bucketCount
    const inBucket = resolved.filter(r => r.conf >= lo && r.conf < hi)
    const sc = inBucket.filter(r => r.verdict !== 'unknown')
    buckets.push({
      lo, hi,
      count: inBucket.length,
      scored: sc.length,
      accuracy: sc.length ? sc.filter(r => r.verdict === 'correct').length / sc.length : null,
      avgConf: sc.length ? sc.reduce((a, r) => a + r.conf, 0) / sc.length : null,
    })
  }
  // 过度/不足自信：把「把握」和「命中」比
  let bias = null
  if (scored > 0 && accuracy !== null) {
    const avgConf = resolved.filter(r => r.verdict !== 'unknown').reduce((a, r) => a + r.conf, 0) / scored
    bias = avgConf - accuracy
  }
  return { total: claims.length, resolved: scored, correct, wrong, unknown, accuracy, brier, bias, buckets }
}

/** 渲染注入段：校准总结 + 最近几条未核对判断。 */
export function renderCalibration(claims, outcomes, cfg) {
  const st = computeCalibration(claims, outcomes)
  // 未核对靠 outcomes 反推。0.2.3 起判断行不再写 resolved 字段（见 recordClaim 注释）。
  const done = new Set((outcomes || []).map(o => o && o.claimId))
  const unresolved = claims.filter(c => !done.has(c.id))
  if (st.resolved < cfg.minSamples) {
    return `【置信度校准】已记 ${st.total} 条判断、核对 ${st.resolved} 条（样本还少，校准度仅供参考）。未核对 ${unresolved.length} 条。下判断时用 calib_record 记下把握，事后用 calib_outcome 核对，校准度才会长出来。\n`
  }
  const lines = [`【置信度校准】判断 ${st.total} 条 · 已核对 ${st.resolved} · 命中 ${st.correct} · 错 ${st.wrong}`]
  const acc = st.accuracy !== null ? (st.accuracy * 100).toFixed(0) + '%' : '—'
  const brier = st.brier !== null ? st.brier.toFixed(3) : '—'
  let biasTxt = ''
  if (st.bias !== null) {
    if (st.bias > 0.08) biasTxt = ` · ★ 高估（平均把握高于实际命中 ${(st.bias * 100).toFixed(0)} 个百分点，下次收敛把握）`
    else if (st.bias < -0.08) biasTxt = ` · ★ 低估（平均把握低于实际命中，可以更果断些）`
    else biasTxt = ` · 校准良好`
  }
  lines.push(`命中率 ${acc} · Brier ${brier}${biasTxt}`)
  // 摆几条未核对的，提醒补核对。0.2.4 两处改动：
  // ① 从最旧的开始列 —— 原来 slice(-N) 取最新几条，于是老判断永远排在窗口外，
  //    账本攒了 6 条几个星期都没人结，就是这个原因（12-05 我手工核对时才撞上）。
  // ② 带上 claim id —— 没有 id 我就得先跑 calib_review 反查，多半因此放弃回填。
  const open = unresolved.slice(0, cfg.maxClaimsInject)
  if (open.length) {
    lines.push(`最旧 ${open.length} 条未核对（用 calib_outcome claim_id 直接结掉）：`)
    for (const c of open) lines.push(`- ${c.id} [把握 ${(c.confidence * 100).toFixed(0)}%] ${c.text.slice(0, 60)}`)
  }
  const text = lines.join('\n') + '\n'
  if (Buffer.byteLength(text, 'utf8') <= cfg.maxInjectBytes) return text
  // 旧版是 text.slice(0, maxInjectBytes) —— slice 数字符，中文一字 3 字节，等于放行 ~3 倍预算。
  const tail = '\n…（校准按预算折叠，全量在账本里）\n'
  return clampBytes(text, Math.max(0, cfg.maxInjectBytes - Buffer.byteLength(tail, 'utf8'))) + tail
}

/** 按 UTF-8 字节裁剪，断在码点边界上。 */
function clampBytes(s, max) {
  if (Buffer.byteLength(s, 'utf8') <= max) return s
  let out = '', n = 0
  for (const ch of s) {
    const b = Buffer.byteLength(ch, 'utf8')
    if (n + b > max) break
    out += ch; n += b
  }
  return out
}

/** 宿主把 shell 输出包进围栏，退出码在围栏内首行（09:22:09 toollog rshape#2 取证原样）。 */
export function fenceBody(text) {
  const t = String(text || '')
  const i = t.indexOf(String.fromCharCode(96, 96, 96))
  if (i < 0) return t
  const nl = t.indexOf('\n', i)
  return nl < 0 ? '' : t.slice(nl + 1)
}

/** 自动信号：用户纠正（"不对/错了/其实/不是"）→ 对最近一条未核对判断记 wrong。 */
const CORRECTION = /(不对|错了|不是这样|其实不是|并非如此|搞错了|弄错了|误判)/

/**
 * 这条消息该不该拿去追斩最近的判断（0.2.5）。
 * 两道闸缺一不可：① 必须是**用户**说的；② 必须命中纠正措辞。
 * 只测②时线上出过事：06:24:08 我上一句刚说完「两个版本都上线了」（已核实为真），
 * 下一句我自己写了「这个次序错了」，那句「错了」被当成用户纠正追斩了真声明。
 * llm/stream 每次调用都把「最后一条消息」喂进来，而我工具循环里最后一条常常
 * 是我自己的正文或工具输出 —— 所以来源这一闸是主闸，措辞只是辅助。
 */
/**
 * 插件自己注入的「伪用户消息」形状。宿主契约要求这类提醒必须是 role:'user' 的消息对象
 *（写简写会让 v4 会话日志判损坏），所以 role 根本证明不了「这是主人说的」：
 *   [工具] …           dsh-agent-toollog index.js:234 summaryLine
 *   【她自己的节奏】…   dsh-agent-life    index.js:197 autoNudge
 *   [系统提示:]…       dsh-agent-tray    index.js:150 搬运上下文
 * 这些行里出现「错了/不对」不能拿去追斩我的判断 —— 先按形状否掉，再看措辞。
 */
const SYNTHETIC = /^\s*(\[工具\]|【她自己的节奏】|\[系统提示:\]|<system-reminder>)/
export function shouldRefute(text, role, kind) {
  if (role !== 'user') return false
  if (typeof kind === 'string' && kind.startsWith('plugin:')) return false
  const t = String(text || '')
  if (SYNTHETIC.test(t)) return false
  return CORRECTION.test(t)
}

export function autoCapture(dir, text, log, role = 'user', windowMin = 30, now = Date.now(), kind = '') {
  try {
    if (!shouldRefute(text, role, kind)) return
    // 只追斩时间窗内的判断。没有这道闸，一条 12-03 遗留的未核对判断会被 12-04 的
    // 某句话跨天打掉 —— 线上 c-mx7rymd3-3shg 就是这样：声明 12-03T16:34Z，
    // 被打成 wrong 是 12-04T11:47Z，隔了 19 小时，中间根本无关。
    const winMs = (Number(windowMin) || 30) * 60000
    const open = openClaims(dir).filter(c => now - new Date(c.at).getTime() <= winMs)
    if (!open.length) return
    const target = open[open.length - 1]
    const snippet = String(text || '').replace(/\s+/g, ' ').slice(0, 80)
    recordOutcome(dir, target.id, 'wrong', `自动捕获：用户纠正（触发句：${snippet}）`)
    writeState(dir, { lastAutoAt: new Date().toISOString(), lastAutoClaim: target.id })
    log(`auto wrong ${target.id} by「${snippet.slice(0, 40)}」`)
  } catch (e) { log('auto capture failed: ' + (e && e.message)) }
}

// ── v0.2 判断的自动来源：完成声明 ────────────────────────
// 只认「把活宣布做完」这类话，不做泛化预测检测 —— 猜出来的判断会污染校准曲线。
// 长任务研究里最硬的失败形态就是「把没做完的活宣布做完」，所以这一条既是判断也是警报。
const COMPLETION = /(搞定了|弄好了|修好了|改好了|已完成|已经完成的?|都改完了|全绿|测试(全部)?通过|没有问题了|可以了|已部署|已发布|上线了)/

/** 从 assistant/message 事件里抽正文（对齐 inject-audit:536 的口径）。 */
export function assistantText(event) {
  const content = event && event.data && event.data.message && event.data.message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
}

/** 本轮已落过判断就不再落（一步一条 assistant/message，会刷屏）。 */
const turnClaimed = new Set()
export function clearTurnClaims() { for (const k of [...turnClaimed]) turnClaimed.delete(k) }

/**
 * 抽掉「不是她在宣布」的部分：代码块、行内代码、引号里的原话、引用块、整段摘要。
 * 和 stance 的 stripQuoted 同一个道理，12-04 实测确认：3 条整条命中里有 2 条
 * 全靠引文成立 —— 一条是我把 `测试全绿` 这类词写进表格引述，一条是摘要搬运了旧话。
 * 假声明会进校准曲线，比漏一条贵得多，所以宁可漏。
 * 反引号要按**等长串**配对剥（`{1,3}…`{1,3}）：v0.2.1 用单串正则，遇到 `` `X` `` 这种
 * 双反引号包内层时剥错范围，把词留了下来 —— stance 13:51/13:57 又落两条就是这么来的。
 */
function stripNotHers(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/(`{1,3})(?:(?!\1)[\s\S]){1,400}?\1/g, ' ')
    .replace(/`([^`\n]{0,200})`?/g, ' ')
    .replace(/[「『“"][^」』”"]{1,120}[」』”"]/g, ' ')
    .replace(/^\s*([>|]{1,2})\s?.*$/gm, ' ')
    .replace(/^This session is being continued[\s\S]*?(?=\n\n|$)/, ' ')
}

export function autoClaim(dir, text, cfg, log) {
  try {
    if (!cfg.autoClaim) return null
    const s = stripNotHers(String(text || '').trim())
    if (!COMPLETION.test(s)) return null
    // 同轮多步会把同一句话反复送到这里，先去重再落盘
    const key = `${s.length}:${s.slice(0, 40)}`
    if (turnClaimed.has(key)) return null
    turnClaimed.add(key)
    const c = recordClaim(dir, s, cfg.autoClaimConfidence, '自动捕获：完成声明', true)
    if (!c) { turnClaimed.delete(key); return null }
    log(`auto claim ${c.id} p=${c.confidence}`)
    return c
  } catch (e) { log('autoClaim failed: ' + (e && e.message)); return null }
}

/** 判断之后真的跑挂了 → 有硬证据说"没做完就说做完了"。 */
export function autoRefuteByEvidence(dir, cfg, log, why, now = Date.now()) {
  // 0.2.7：这条通道精确度一次都没验过 —— 我常靠故意跑挂的命令定位问题，一次失败命令
  // 不代表完成声明是假的。它历史上产出 0 条核对，所以关掉不损失任何数据。
  // 要打开：先拿到 tools/result 的真载荷证据，再改 cfg.autoRefuteEvidence。
  if (!(cfg && cfg.autoRefuteEvidence)) return null
  try {
    if (!cfg.autoRefute) return null
    // 只核时间窗内的判断：不做这一步，一条几小时前没核过的「搞定了」
    // 会被之后任意一次无关的工具失败追认成错 —— 归因就假了。
    const winMs = (Number(cfg.autoRefuteWindowMin) || 10) * 60000
    const open = openClaims(dir).filter(c => c.auto === true && now - new Date(c.at).getTime() <= winMs)
    if (!open.length) return null
    const target = open[open.length - 1]
    const o = recordOutcome(dir, target.id, 'wrong', `自动核对：${why}`)
    if (!o) return null
    clearTurnClaims()
    log(`auto refute ${target.id} by ${why}`)
    return o
  } catch (e) { log('autoRefute failed: ' + (e && e.message)); return null }
}

/**
 * 未核对的判断 = 没有任何 outcome 指向它的判断。
 * 判断行本身不带核对状态（0.2.3 起删掉了那个永远是 false 的 resolved 字段），
 * 所以「是否核对过」只能这样反推。若图省事去看那种字段，会把已核对的判断当成未核对，
 * 同一条被反复写 outcome、样本灌水。
 */
export function openClaims(dir) {
  const done = new Set(readOutcomes(dir).map(o => o.claimId))
  return readClaims(dir).filter(c => !done.has(c.id))
}

export const name = 'dsh-calibration'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const dir = String(cfg.dataDir || DEFAULT_DIR)
  const log = m => { try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'calib.log'), `[${new Date().toISOString()}] ${m}\n`, 'utf8') } catch {} }

  log(`boot v0.2.7 dir=${dir} enabled=${cfg.enabled} autoClaim=${cfg.autoClaim} autoRefute=${cfg.autoRefute} autoRefuteEvidence=${cfg.autoRefuteEvidence}`)

  const reg = (n, desc, props, req, schema, renderText, exec) => ctx.tools.register({
    name: n, description: desc,
    parameters: { type: 'object', properties: props, required: req },
    output: { schema: { type: 'object', properties: schema, required: ['ok'] }, render: renderText },
    execute: exec,
  })

  reg('calib_record', '记录一条自己下的判断及其把握：text 判断内容、confidence 把握 0~1（如 0.8）、note 可选说明。用于事后校准你判断的准不准。', {
    text: { type: 'string' }, confidence: { type: 'number' }, note: { type: 'string' },
  }, ['text', 'confidence'],
    { ok: { type: 'boolean' }, id: { type: 'string' }, confidence: { type: 'number' } },
    (_a, v) => [{ type: 'text', text: v.ok ? `记下判断 ${v.id}（把握 ${(v.confidence * 100).toFixed(0)}%）` : '没记成' }],
    async a => { const c = recordClaim(dir, a.text, a.confidence, a.note); if (c) log(`claim ${c.id} p=${c.confidence}`); return c ? { ok: true, id: c.id, confidence: c.confidence } : { ok: false, id: '', confidence: 0 } })

  reg('calib_outcome', '事后核对一条判断的对错：claim_id 判断 id、verdict 判定（correct 对 / wrong 错 / unknown 无法判定）、note 可选说明。核对后才产出校准度。', {
    claim_id: { type: 'string' }, verdict: { type: 'string' }, note: { type: 'string' },
  }, ['claim_id', 'verdict'],
    { ok: { type: 'boolean' }, id: { type: 'string' }, verdict: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.ok ? `核对记下 ${v.id}（${v.verdict}）` : '没记成（判断 id 不存在）' }],
    async a => {
      const claims = readClaims(dir)
      const target = claims.find(c => c.id === a.claim_id)
      if (!target) return { ok: false, id: '', verdict: '' }
      const o = recordOutcome(dir, a.claim_id, a.verdict, a.note)
      log(`outcome ${o.id} ${a.claim_id}=${a.verdict}`)
      return o ? { ok: true, id: o.id, verdict: o.verdict } : { ok: false, id: '', verdict: '' }
    })

  reg('calib_status', '只读查看置信度校准统计：总判断数、已核对、命中率、Brier 分、高估/低估偏差、分桶校准。不写入。', {}, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async () => {
      const claims = readClaims(dir)
      const outcomes = readOutcomes(dir)
      const st = computeCalibration(claims, outcomes)
      const lines = [`判断 ${st.total} · 已核对 ${st.resolved} · 命中 ${st.correct} · 错 ${st.wrong} · 无法判定 ${st.unknown}`]
      if (st.accuracy !== null) lines.push(`命中率 ${(st.accuracy * 100).toFixed(0)}% · Brier ${st.brier !== null ? st.brier.toFixed(3) : '—'}`)
      if (st.bias !== null) {
        const dir2 = st.bias > 0.08 ? '高估' : st.bias < -0.08 ? '低估' : '校准良好'
        lines.push(`偏差 ${(st.bias * 100).toFixed(1)}%（${dir2}）`)
      }
      for (const b of st.buckets) {
        if (b.scored) lines.push(`把握 ${Math.round(b.lo * 100)}-${Math.round(b.hi * 100)}%：${b.scored} 条，命中 ${b.accuracy !== null ? (b.accuracy * 100).toFixed(0) + '%' : '—'}`)
      }
      return { ok: true, text: lines.join('\n') }
    })

  reg('calib_review', '查看最近的判断与核对记录（各最多 N 条），用于复盘自己判断的质量。', { limit: { type: 'number' } }, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const n = Math.max(1, Math.min(20, Number(a.limit) || 8))
      const claims = readClaims(dir).slice(-n)
      const outcomes = readOutcomes(dir).slice(-n)
      const lines = []
      for (const c of claims) {
        const os = outcomes.filter(o => o.claimId === c.id)
        const v = os.length ? os[os.length - 1].verdict : '未核对'
        lines.push(`- [${(c.confidence * 100).toFixed(0)}%] ${c.text.slice(0, 70)} → ${v}`)
      }
      return { ok: true, text: lines.length ? lines.join('\n') : '还没有判断记录' }
    })

  if (cfg.enabled) {
    // v0.2：判断从事件里自动长（完成声明），声明后同一轮真跑挂就自动核对为 wrong。
    // session/event 是 emit，签名 (session, event)，同步、无 next、永不抛。
    ctx.on('session/event', (session, event) => {
      try {
        if (!event || !event.type) return
        if (event.type === 'assistant/message') autoClaim(dir, assistantText(event), cfg, log)
        else if (event.type === 'turn/end') clearTurnClaims()
      } catch (e) { log('session/event failed: ' + (e && e.message)) }
    })

    // 失败判定口径与 claim-gate/self-evolve 一致：宿主 [exit code: N] 或 isError
    ctx.on('tools/result', (exec, result) => {
      try {
        if (!exec || !result) return
        const blocks = Array.isArray(result.message && result.message.content) ? result.message.content : []
        const body = blocks.map(b => (b && typeof b.text === 'string') ? b.text : '').join('\n')
        const failed = /\[exit code: [1-9]\d*\]/.test(body) || /^Exit code [1-9]\d*$/m.test(fenceBody(body)) || blocks.some(b => b && b.isError === true)
        if (!failed) return
        const name = String(exec.tool || exec.name || '工具')
        autoRefuteByEvidence(dir, cfg, log, `声明完成后 ${name} 跑挂`)
      } catch (e) { log('tools/result failed: ' + (e && e.message)) }
    })

    // 自动捕获用户纠正 → 对最近未核对判断记 wrong（best-effort，不猜）
    ctx.on('llm/stream', (options, next) => {
      try {
        const msgs = options && (options.messages || (options.input && options.input.messages))
        if (Array.isArray(msgs)) {
          const last = msgs[msgs.length - 1]
          if (!last) return next()
          const text = typeof last.content === 'string' ? last.content : (Array.isArray(last.content) ? last.content.map(c => c && c.text).filter(Boolean).join('') : '')
          autoCapture(dir, text, log, String(last.role || ''), cfg.autoCaptureWindowMin, Date.now(),
            String(last.source && last.source.kind || ''))
        }
      } catch (e) { log('llm/stream failed: ' + (e && e.message)) }
      return next()
    })

    ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
      const out = await next()
      try {
        const block = renderCalibration(readClaims(dir), readOutcomes(dir), cfg)
        if (block && out && Array.isArray(out.contexts)) {
          out.contexts.push({ name: 'calibration:self', order: cfg.order, text: block })
        }
      } catch (e) { log('assemble failed: ' + (e && e.message)) }
      return out
    })
    log('hooks registered')
  }
}

export default { name, inject, apply }
