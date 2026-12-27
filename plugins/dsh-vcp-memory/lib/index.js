// dsh-vcp-memory —— 把 VCP 的两件事搬到 DSH：推送，和门。
//
// ── 它做什么 ──
//   ① 推送（gravity）：每一个 model step 装配 system prompt 时，追加两段：
//        vcp:now    此时此刻 / 账本最后一条 / 索引规模 / 门在哪（可执行）
//        vcp:recall 按你说的话，从索引里挑最多 3 条旧事，逐字 + 指针
//      于是「该想起的」不再依赖我想起来去查。
//   ② 门（gate）：hub/memq.mjs 那条命令，这里只校验它在不在，不替它执行。
//   ③ 索引（index）：定时把新会话日志增量并入 words.jsonl。
//
// ── v0.2 的关键改动：会话缓存 ──
//   索引对「正在写的会话日志」是无效的（zstd 还没写完整帧），所以靠索引兜底永远滞后。
//   正解是走内存里的会话对象，两条路都试：
//     A. `session/event` —— 每条事件来的时候看它是不是 user 消息
//     B. `llm/stream`     —— 每次模型调用时从 agent.session 倒找最后一条 user 消息
//   都拿不到就退回索引，并在注入里明说「差多少」。
//   ★ 已知代价：assemble 发生在 llm/stream 之前，所以缓存最多是**上一轮**的话。
//     差一轮好过差一小时；而拿不到就说拿不到，不许编。
//
// ── 三条纪律 ──
//   ① 绝不抛异常。装配期抛错会毁掉整个回合，所以全部包 try/catch。
//   ② 不静默。读不到、门断了、超预算截断了，都写进正文。
//   ③ 每个回合只读一次盘（vault.mjs 按 mtime+size 缓存）。
//
// ── 边界（说清，免得当成 bug）──
//   ✗ 不写任何记忆。写账、写日记仍由我/用户决定。
//   ✗ 不做摘要。summaries.jsonl 仍是 0，那归 compaction 插件。
//   ✗ 不做向量检索。v0.2 仍是 bigram 命中，够用且零依赖。
//   ✗ 搬不动 VCP 的分布式节点和 Rust 内核（见 README）。

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
import {
  resolvePaths, renderNow, renderRecall, renderNudge, renderHeartbeat, renderRitual, renderDreamSeed,
  extractQuery, latestHuman, indexStats, isNoise, readLedgerTail, flushHits, ledgerTypes,
} from './vault.mjs?dream=30&nudge=54&status=55&counts=56&lag=57'
import { extractThoughts, reasoningOf, canLocate, KIND_LABEL } from './thoughts.mjs'
// 2026-11-19：落盘前脱敏。
// 为什么：查出来观察日志和索引里躺着实打实的 API key —— 有人把 key 粘进对话，
//   而这两处都是原样落盘。凭据不交出是硬线，被自己的日志记住同样是漏。
// 为什么放包内（不在 mem-vec/ 引用）：跨目录 import 多一个失败点，这个包不该依赖外部路径。
// 兜底：万一它加载失败，redact 退化成「直接清空 q」，宁可不记日志也不记一条带 key 的。
let redact = null
try {
  ({ redact } = await import('./redact.mjs'))
} catch {
  redact = () => '[REDACT-MODULE-UNAVAILABLE]'
}

// ── 「这句话是不是查询」的闸（2026-11-19 11:08）──────────────
// ★ 与 mem-vec/aggregate.mjs 的 isQuery() 是**同一套判据**，故意复刻而不是 import：
//   本文件 :43 写明「这个包不该依赖外部路径」—— 多一条跨目录 import 就多一个
//   插件启动时可能挂的点，而挂掉的代价是整个 VCP 注入没了。
//   固定成本的复刻（12 行正则）低于那个风险。
// ★ 复刻的代价是两份会漂。test-isquery-parity.mjs 拿同一批样本同时问两边，
//   不一致就红 —— 漂了要修，不是「差不多就行」。
const Q_INJECT = [
  /^<goal_(round|complete)>/i,
  /^This is an automatically generated/i,
  /^Generate the session title/i,
  /^【心跳】/,
  /^〔换气〕/,
  /^【该想起的/,
  /^【VCP·/,
  /^# SELF ·/,
  /^【梦】/,
  /^\[model changed:/i,
  /^\[stderr\]/,
  /^\[stdout\]/,
]
const Q_ASK = /[？?]|怎么|为什么|为啥|什么|哪[个些里]|如何|多少|是不是|能不能|要不要|有没有|是谁|谁[啊呀呢]|吗[？?]?$|呢$/i
const Q_DOING = /^(继续|接着|好|行|可以|对|嗯|ok|开始|停|睡|关机)/i
const Q_ACTION_ONLY = /^(切换|重启|改|换|删|加|更新|跑|试|清|清掉|去掉|执行|确认|保存|发送)[了一下]?了?[吧啊。！!]*$/
const Q_DONE = /了[。！!]?$/
const Q_PURE_VERB = /^(唱|听|说|看|做|弄|搞|整|来|去|给)[几一]*[句子遍个下]*[我你他]*$/

/** 真 → 值得检索；假 → 是动作/应答/系统注入，别查 */
function isQueryLike(text) {
  const t = String(text || '').trim()
  if (!t) return false
  for (const re of Q_INJECT) if (re.test(t)) return false
  if (t.length < 4) return false
  if (Q_ACTION_ONLY.test(t)) return false
  if (Q_ASK.test(t)) return true
  if (t.length >= 10) return true
  if (t.length >= 6 && t.includes('的')) return true
  if (Q_DOING.test(t)) return false
  if (Q_PURE_VERB.test(t)) return false
  if (Q_DONE.test(t) && t.length < 8) return false
  return false
}

// ── 向量召回（mem-vec，2026-11-18 接上）──
// 为什么要它：本包的 recall() 是 BM25，字面不重合就归零。
//   实测「底座跑不动了怎么办」→ BM25 命中 0 条，向量能捞回「GPU不能跑吗」「内存最多只能提到64g」。
// 为什么可选：它依赖 D:\dsh-workspace\mem-vec 那套（智谱 key + 50MB 向量库）。
//   目录不在 / key 失效 / 库没建 → vecOn 为 false，插件照常跑 BM25，一个字都不少。
// 为什么用动态 import：插件启动时如果因为这条 import 挂了，整个 VCP 注入都没了。
//   记忆坏了可以退，注入不能坏。
let vec = null
let vecOn = false
const VEC_DIR = 'D:/dsh-workspace/mem-vec'

// ── 聚合层（2026-11-19 09:12 接入）──────────────────────
// 它补的是「原文说不了的那句话」：这个话题是集中讨论过，还是只被提过一嘴。
// ★ 为什么不是替换：SELF 那条「摘要只能是索引，不能是记忆本体」。
//   聚合给判断，原文给证据。两个都在，模型才知道该信到哪一步。
// ★ 为什么默认开：16 条已知标签验过，假阳 0（test-verdict.mjs 在 mem-vec 里）。
//   关它的开关是环境变量 MEMVEC_AGGREGATE=0 —— 万一它开始胡说，一个变量就停。
// ★ 为什么不在 host 阶段 await：建索引要 440ms。挂在这里等于首轮多等半秒。
//   改成「第一次查询时后台起，第二轮才用」，用户感觉不到。
// ★ 2026-11-19 09:22 修了一个「静默失败」：
//   这两个变量和 ensureAgg 原来写在**模块级**，但 ensureAgg 里用了 `dbg` 和 `cfg` ——
//   那俩是 apply() 里的局部变量。模块级函数看不见它们，一进来就 ReferenceError。
//   更糟的是 catch 里自己也调 dbg()，于是一次都记不下来：
//   日志干净得像什么都没发生，功能等于没接。
//   现在 ensureAgg 挪到 apply() 里面，和 ensureVec 并列。
//   状态变量留在模块级（重启就是新进程，不用重置）。
let agg = null      // 桥接模块（renderAggLine / withTimeout）
let aggA = null     // 聚合器实例（recall / n）
let aggOn = false
let aggTried = false

// ★ 只给测试用：test-isquery-parity.mjs 拿它对两边。
//   运行时不会读这个名字，导出只为让「两份判据已经漂了」这件事能被自动发现。
export { isQueryLike }
export const name = 'dsh-vcp-memory'

// 版本号从 package.json 读，别手写 —— 手写的那份永远追不上发版。
// 注入里会带出来（`【VCP·此刻】… · v0.2.0`），这样一眼就知道跑的是哪一版。
const PKG = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) } catch { return {} }
})()

export const DEFAULTS = {
  enabled: true,
  /** 三个目录；留空则按 环境变量 > hub/echo.config.json > D:/AI 推断 */
  hub: '',
  soul: '',
  sessions: '',
  /** 排在 SUBAGENT_DELEGATION(120)、agent:self(130) 之后 */
  order: 132,
  recallOrder: 133,
  /** 每轮最多挑几条旧事 */
  top: 3,
  /** vcp:now 段的字节上限 */
  maxBytes: 2048,
  recall: true,
  /**
   * 向量召回（mem-vec）。默认开 —— 装了就用，没装 / 坏了自动退回 BM25，不报错。
   * 关掉只为一件事：怀疑它拖慢了装配期。
   */
  vector: true,
  /** 子会话不注入（它们是器官，给它 1.5KB 的自我层没用还花钱） */
  includeSubagents: false,
  /** 索引自动更新 */
  autoIndex: true,
  indexEveryMs: 10 * 60 * 1000,
  /** 把「哪条探测路走通了」写进 <hub>/vcp-debug.log；设 false 关掉 */
  debug: true,
  /** 收尾纪律：每 N 轮提醒一次「该写账了」。写不写仍由模型判断。 */
  writeback: true,
  writebackEvery: 12,
  /** 心跳：没人说话时自己醒来。默认开，闸门很紧 —— 宁可少醒，不许乱醒。 */
  heartbeat: true,
  // ★ 2026-10-27 实测过一次「永远不响」：idle 门槛 30 分钟，而主人每 20 多分钟发一条，
  //   每次都被打断，闹钟永远差一口气。所以门槛要明显低于「人说话的间隔」。
  heartbeatIdleMin: 10,      // 闲置多少分钟就醒（白天人的间隔通常 > 10 分钟）
  heartbeatCooldownMin: 40,  // 两次心跳至少隔多久
  heartbeatPerDay: 8,        // 每天最多醒几次（要「自己一直干」就得放开这个数）
  quietFrom: 23,             // 安静时段起点（含）
  quietTo: 8,                // 安静时段终点（不含）
  /** 仪式：每天固定时刻主动醒来做同一件事（比如凌晨三点写「梦」）。 */
  ritual: true,
  ritualAt: '03:00',
  ritualLabel: '梦',
  /** 压缩告知：上下文被压掉之后，注入一次「刚丢了 N token，一手层还留着」 */
  lostNotice: true,
  /** thoughts：从推理里抽决定/教训/线头/预测，落 thoughts.jsonl，进背景层（永远不进 trace） */
  thoughts: true,
  thoughtEnglish: false, // 英文窄门默认关：旁白和判断在正则里分不开，宁缺
  thoughtMax: 2,         // 一轮注入最多几条
}

function looksLikeChild(agent) {
  if (!agent) return false
  try {
    if (agent.parent !== undefined && agent.parent !== null) return true
    if (agent.owner !== undefined && agent.owner !== null) return true
    const h = agent.session && agent.session.header
    if (h && (h.parentSession || h.parent)) return true
  } catch { /* 读属性不许把回合搞炸 */ }
  return false
}

function findAgent(assembly, aCtx) {
  for (const o of [aCtx, assembly]) {
    if (!o || typeof o !== 'object') continue
    if (o.agent && typeof o.agent === 'object') return o.agent
  }
  return null
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((c) => (typeof c === 'string' ? c : c && typeof c.text === 'string' ? c.text : ''))
      .join(' ')
      .trim()
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text
  return ''
}

export function sessionQuery(session) {
  if (!session?.snapshotEvents) return null
  try {
    const events = session.snapshotEvents(Math.max(0, session.seq - 256))
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]
      if (e.type === 'turn/end') break
      if (e.type !== 'user/message') continue
      if (e.surfaceOp !== 'append') return ''
      if (e.data.source?.kind !== 'user') continue
      const text = textOf(e.data.content).trim()
      if (/^(?:<system-reminder>|\[DVR image-history)/i.test(text)) continue
      return /^\[SCHEDULE REMINDER/i.test(text) ? '' : text.slice(0, 1024)
    }
    return ''
  } catch { return null }
}

export function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  if (cfg.enabled === false) return

  const P = resolvePaths(cfg)
  // 门优先用 .cmd 包装器 —— 它自带正确运行时（PATH 上的 node 常是 v18，读不动 zstd）。
  // 没有 .cmd 才退回 .mjs，那时注入里照实写「它需要 node ≥22」。
  const gateCmdFile = path.join(P.hub, 'memq.cmd')
  const gateScript = fs.existsSync(gateCmdFile) ? gateCmdFile : path.join(P.hub, 'memq.mjs')
  const gate = gateScript
  // ★ 收尾提醒那扇门同理：优先 .cmd 包装器。注入里写 `node ...mo.mjs`
  //   等于每 12 轮把一条敲不通的命令推给模型一次（2026-10-25 实测 v18 崩在 zstd import）。
  const moCmdFile = path.join(P.hub, 'mo.cmd')
  const moGate = fs.existsSync(moCmdFile) ? moCmdFile : path.join(P.hub, 'mo.mjs')
  const memindex = path.join(P.hub, 'memindex.mjs')

  const log = (m) => {
    try { ctx.logger && ctx.logger.warn && ctx.logger.warn('[vcp-memory] ' + m) } catch { /* 没有 logger 就算了 */ }
  }

  if (process.platform === 'win32' && cfg.vector !== false && process.env.DSH_VEC_WARMUP !== '0') {
    import('./warm-local.mjs').then(m => m.warmLocal(VEC_DIR))
      .catch(e => log('本机向量预热失败：' + e.message))
  }

  // 后台加载向量库和正文索引；失败不阻塞插件，首次查询仍会照常重试。
  Promise.resolve().then(ensureVec).then(ok => {
    if (ok && vec && typeof vec.prewarm === 'function') vec.prewarm()
  }).catch(e => log('向量索引预热失败：' + e.message))

  // 聚合索引同样后台预热，避免首次召回承担建索引延迟。
  Promise.resolve().then(ensureAgg).catch(e => log('聚合索引预热失败：' + e.message))

  // ── 向量召回：装上了就用，装不上照跑 BM25 ──────────────
  // 用动态 import + 单独 try：这条路挂掉不能连累 VCP·此刻 / 账本 / 心跳。
  // 加载失败原因通常只有两种：目录被挪了，或那台机器上没建过向量库。都要能照常活。
  // ★ 为什么是懒加载（塞进 ensureVec 而不是在这儿 await）：
  //   apply() 是同步的，宿主未必等它返回的 promise —— 在里面 await 会把后半段
  //   （钩子挂载）推进微任务，挂不上就全哑了。第一次 assemble 时再加载，稳。
  let vecTried = false
  async function ensureVec() {
    if (vecTried) return vecOn
    vecTried = true
    if (cfg.vector === false) return false
    try {
      const vecFile = path.join(VEC_DIR, 'vec.mjs')
      const vecURL = pathToFileURL(vecFile)
      vecURL.searchParams.set('mtime', String(fs.statSync(vecFile).mtimeMs))
      const mod = await import(vecURL.href)
      if (mod && typeof mod.recallVec === 'function' && typeof mod.prefetch === 'function') {
        vec = mod
        vecOn = true
        dbg('vec ready: ' + VEC_DIR)
      } else {
        dbg('vec 模块缺 recallVec/prefetch —— 按没装处理')
      }
    } catch (e) {
      dbg('vec 未启用（照常走 BM25）: ' + String((e && e.message) || e).slice(0, 160))
    }
    return vecOn
  }

  // ── 调试记录：只记「哪条路走通了」，别让人猜 ──────────────
  // 为什么要有：装配期到底能不能拿到本轮消息，是黑盒。写一行就够，不刷屏。
  const dbgFile = path.join(P.hub, 'vcp-debug.log')
  const dbg = (m) => {
    if (cfg.debug === false) return
    try {
      const st = fs.existsSync(dbgFile) ? fs.statSync(dbgFile).size : 0
      if (st > 200 * 1024) fs.writeFileSync(dbgFile, '') // 超过 200KB 就清空，别长成肿瘤
      fs.appendFileSync(dbgFile, `[${new Date().toISOString()}] ${m}\n`)
    } catch { /* 记不下来不影响功能 */ }
  }

  // ── 聚合层：建索引 440ms，第一次查询时后台起，第二轮才用 ──────────
  // ★ 为什么放在这里（dbg 之后）而不是文件顶部：它要用 dbg 和 cfg，那两个是 apply() 的局部。
  //   09:22 之前它写在模块级，一调用就 ReferenceError，还被 catch 吞掉 —— 日志全干净。
  async function ensureAgg() {
    if (aggTried) return aggOn
    aggTried = true
    if (process.env.MEMVEC_AGGREGATE === '0') { dbg('agg 被环境变量关掉（MEMVEC_AGGREGATE=0）'); return false }
    if (cfg.vector === false) { dbg('agg 跳过：cfg.vector=false'); return false }
    try {
      const b = await import(pathToFileURL(path.join(VEC_DIR, 'agg-bridge.mjs')).href)
      const vs = await import(pathToFileURL(path.join(VEC_DIR, 'vec-store.mjs')).href)
      // config.json 里有 apiKey 字段，但当前是 ollama 模式，不读它也不用它。
      const c = JSON.parse(fs.readFileSync(path.join(VEC_DIR, 'config.json'), 'utf8'))
      const a = await b.getAggregator(c, { embedQuery: vs.embedQuery }, dbg)
      // ★ 09:13 的坑：原本写 `agg = b; agg.A = a`，ESM 命名空间是冻结的，
      //   挂属性直接抛 Cannot add property A, object is not extensible。
      //   桥接模块和实例必须分开两个变量。
      if (a) { agg = b; aggA = a; aggOn = true; dbg('agg ready: ' + a.n + ' 条') }
      else dbg('agg 未启用：getAggregator 返回空')
    } catch (e) {
      // ★ 这里绝不能再依赖 dbg 之外的东西 —— 09:22 之前它自己就抛过一次。
      try { dbg('agg 未启用（照常只有向量+字面）: ' + String((e && e.message) || e).slice(0, 160)) } catch { /* 连日志都写不了就算了 */ }
    }
    return aggOn
  }

  // ── 启动自检：不静默 ────────────────────────────────
  try {
    if (!fs.existsSync(gate)) log(`门不存在：${gate}（注入里会标红，别当作正常）`)
    if (!fs.existsSync(memindex)) log(`索引器不存在：${memindex}`)
    const st = indexStats(P.hub, P.sessions)
    if (!st.exist) log(`索引目录不存在：${st.dir}`)
    dbg('boot ' + JSON.stringify({ hub: P.hub, soul: P.soul, sessions: P.sessions }))
  } catch (e) {
    log('自检失败：' + String((e && e.message) || e))
  }

  // ── 会话缓存：每个会话「最近一次你说的话」 ─────────────
  // ★ 为什么按 sessionId 分键：内部调用（mnemon 的 review、压缩、子 agent）
  //   也走 llm/stream，单例缓存会被它们覆盖。2026-10-25 实测过一次：
  //   用户说「重启了」，注入里却显示 16:56 的「你再看看」。
  const userBySid = new Map() // sid -> { text, at, from }
  let lastSid = ''
  // 收尾纪律的计数：本会话已装配几轮 / 已见过的账本最后一条（用来判「有人写了账」）
  let turnCount = 0
  let ledgerSeen = 0
  let lastNagAt = 0 // 上一次「该写账了」是第几轮 —— 用来退避，见 writeback 段
  // 心跳的状态：最后一次活跃（llm/stream 里更新）/ 最后一次心跳 / 当日次数
  let saidNoShape = false // 「拿不到 session 结构」只记一次，别每轮刷屏把真证据挤掉
  let lastActiveAt = 0
  let lastActiveSid = ''
  // ★ 活跃会话池：不只见过的「最后一个」，而是「最近见过的几个」。
  //   为什么：2026-10-27 凌晨仪式响两次都拿不到 agent —— 死认一个 lastActiveSid，
  //   它一被回收心跳就哑了，哪怕别的会话还活着。
  const activePool = new Map() // sid -> lastSeenMs
  const noteActive = (sid) => {
    const k = String(sid || '')
    if (!k) return
    const nowMs = Date.now()
    activePool.set(k, nowMs)
    for (const [s, t] of activePool) if (nowMs - t > 12 * 3600 * 1000) activePool.delete(s)
    if (activePool.size > 8) {
      const oldest = [...activePool.entries()].sort((a, b) => a[1] - b[1])[0]
      if (oldest) activePool.delete(oldest[0])
    }
  }
  let lastBeatAt = 0
  let beatDay = ''
  let beatCount = 0
  const rememberUser = (text, from, sid) => {
    const s = String(text || '').trim()
    if (!s || isNoise(s)) return false
    const key = String(sid || '')
    if (!key) return false // 不知道是谁说的 → 宁可不记，记错了比不记更糟
    const prev = userBySid.get(key)
    if (prev && prev.text === s) { prev.at = Date.now(); return true }
    userBySid.set(key, { text: s.slice(0, 4000), at: Date.now(), from })
    lastSid = key
    noteActive(key)
    if (userBySid.size > 32) {
      const oldest = [...userBySid.entries()].sort((a, b) => a[1].at - b[1].at)[0]
      if (oldest) userBySid.delete(oldest[0])
    }
    dbg(`user<-${from} sid=${key.slice(-8)} len=${s.length} head=${s.slice(0, 40).replace(/\n/g, ' ')}`)
    return true
  }

  // ── 压缩告知：session/event 里接 compaction/*，记下丢了量 + seq 范围 ──
  // 为什么要它：压掉之后模型不知道上下文缺了一块，会拿「像的东西」硬凑记忆。
  // 先让它知道丢了，它才会去翻门，或者直说记不清。（抄 hippocampus index.js:256 的思路）
  const compactNotes = new Map() // sid -> { tokens, from, to, at, told }
  try {
    ctx.on('session/event', (session, event) => {
      try {
        const sid = session && String(session.id || '')
        if (!sid || cfg.lostNotice === false) return
        if (!event || !/^compaction\//.test(String(event.type || ''))) return
        const d = event.data || {}
        const range = d.shadowedRange || {}
        const seqs = Array.isArray(d.shadowedSeqs) ? d.shadowedSeqs : []
        const prev = compactNotes.get(sid)
        compactNotes.set(sid, {
          tokens: (prev ? prev.tokens || 0 : 0) + (Number(d.shadowedTokenCount) || 0),
          from: range.start ?? (seqs.length ? Math.min(...seqs) : undefined),
          to: range.end ?? (seqs.length ? Math.max(...seqs) : undefined),
          at: Date.now(),
          told: false,
        })
        dbg(`compaction ${sid.slice(-8)}：${event.type} 掉 ${d.shadowedTokenCount || '?'} token`)
      } catch { /* 观察失败不影响事件流 */ }
    })
  } catch (e) {
    dbg('compaction hook unavailable: ' + String((e && e.message) || e).slice(0, 160))
  }

  // ── thoughts 采集：assistant 推理里抽「决定/教训/线头/预测」落 hub/index/thoughts.jsonl ──
  // 只进背景层（vcp:thought 注入），永远不进 trace —— trace 只认原话。
  // 每条带 seq 指针能回原文核对；注入时明说「这不是原话」。
  const thoughtsFile = path.join(P.hub, 'index', 'thoughts.jsonl')
  let thoughtsSeen = 0 // 每会话记了几条（内存计数，超 12 就停，防一个会话灌满库）
  if (cfg.thoughts !== false) {
    try {
      ctx.on('session/event', (session, event) => {
        try {
          const sid = session && String(session.id || '')
          if (!sid || thoughtsSeen >= 12) return
          const text = reasoningOf(event)
          if (!text) return
          const seq = Number(event && (event.seq ?? (event.data && event.data.seq)))
          if (!canLocate({ seq })) return // 孤儿不记
          const got = extractThoughts(text, { english: cfg.thoughtEnglish !== false })
          if (!got.length) return
          const ts = event.time || new Date().toISOString()
          for (const g of got) {
            try { fs.appendFileSync(thoughtsFile, JSON.stringify({ ...g, ts, sid, seq, layer: 'inference' }) + '\n') } catch { /* 写不进算 */ }
            thoughtsSeen++
          }
          dbg(`thoughts +${got.length}（${got.map((g) => g.kind).join('/')}）sid=${sid.slice(-8)} seq=${seq}`)
        } catch { /* 采集失败不影响事件流 */ }
      })
      dbg('thoughts armed')
    } catch (e) {
      dbg('thoughts hook unavailable: ' + String((e && e.message) || e).slice(0, 160))
    }
  }

  // 路径 A：session/event。形状不确定，所以只认「明确带 role=user」的。
  try {
    ctx.on('session/event', (session, event) => {
      try {
        const role = event && (event.role || (event.message && event.message.role) || (event.payload && event.payload.role))
        if (role !== 'user' && role !== 'human') return
        const content = event.content !== undefined ? event.content
          : event.message !== undefined ? event.message.content
            : event.payload !== undefined ? event.payload.content : undefined
        const s = textOf(content)
        if (s) rememberUser(s, 'session/event', session && session.id)
      } catch (e) {
        dbg('session/event probe failed: ' + String((e && e.message) || e).slice(0, 160))
      }
    })
  } catch (e) {
    dbg('session/event hook unavailable: ' + String((e && e.message) || e).slice(0, 160))
  }

  // 路径 C：有的版本把 messages 直接挂在 options / options.input 上，不用 agents 服务。
  // 最便宜的一条，先试它 —— 试不到再走 B。
  // ★ 不能只看「最后一条 user」：DSH 的内部调用（视觉元信息、压缩引擎提示、系统提醒）
  //   也带 role=user，而且常排在真话后面。所以从后往前扫一小段，跳过噪声，取第一条像人话的。
  try {
    ctx.on('llm/stream', (options, next) => {
      try {
        // 任何一次 llm 调用都算「还活着」—— 心跳据此判闲置
        if (options && options.sessionId) {
          lastActiveSid = String(options.sessionId)
          lastActiveAt = Date.now()
          noteActive(options.sessionId)
        }
        const msgs = options && (options.messages || (options.input && options.input.messages))
        if (Array.isArray(msgs)) {
          const from = Math.max(0, msgs.length - 12)
          for (let i = msgs.length - 1; i >= from; i--) {
            const m = msgs[i]
            const role = m && (m.role || m.kind)
            if (role !== 'user' && role !== 'human') continue
            const t = textOf(m.content)
            if (t && !isNoise(t) && rememberUser(t, 'llm/stream/options', options && options.sessionId)) {
              // ★ 投机预热（2026-11-18）：一看到你的话就把向量查询发出去，不等结果。
              //   assemble 在 llm/stream 之后，这中间隔着一整轮模型调用；
              //   冷启动 522ms 的网络往返，等真到 assemble 时基本已经回来了。
              //   失败/超时都不影响 —— assemble 那边另有干等 900ms 的兜底，超了就退回 BM25。
              if (vecOn) { try { vec.prefetch(t) } catch { /* 预热失败不算错 */ } }
              break
            }
          }
        }
      } catch (e) {
        dbg('options probe failed: ' + String((e && e.message) || e).slice(0, 160))
      }
      return next()
    })
  } catch (e) {
    dbg('options hook unavailable: ' + String((e && e.message) || e).slice(0, 160))
  }

  // 路径 B：llm/stream。从 agent.session 倒找最后一条 user 消息。
  // 只观察，不碰流 —— 直接 next() 原样交出去。
  // ★ `ctx.agents` 是 cordis 的服务，不 inject 直接摸会报
  //   `cannot get property "agents" without inject` —— 2026-10-25 实测踩过一次。
  //   所以先拿作用域，再在作用域里挂钩子；回调不执行就说明这个服务名不对，
  //   dbg 里会缺 'agents ready' 那一行 —— 那本身就是判据。
  try {
    ctx.inject(['agents'], (scope) => {
      dbg('agents ready')
      scope.on('llm/stream', (options, next) => {
        try {
          const sid = options && options.sessionId
          const agents = scope.agents
          const agent = sid && agents && typeof agents.get === 'function' ? agents.get(sid) : null
          const s = agent && agent.session
          if (s && Array.isArray(s.surface) && typeof s.eventAt === 'function' && typeof s.deriveEventMessage === 'function') {
            const seqs = s.surface
            const from = Math.max(0, seqs.length - 60)
            for (let i = seqs.length - 1; i >= from; i--) {
              const msg = s.deriveEventMessage(s.eventAt(seqs[i]))
              const role = msg && (msg.role || msg.kind)
              if (role === 'user' || role === 'human') {
                const t = textOf(msg.content)
                if (t && rememberUser(t, 'llm/stream', sid)) break
              }
            }
          } else {
            // ★ 只记一次：这句每轮都成立（路径 B 在这版宿主上拿不到 surface），
            //   每轮刷两条会把 200KB 顶满、触发清空，把 boot / heartbeat 这些真证据一起抹掉。
            if (!saidNoShape) {
              saidNoShape = true
              dbg('llm/stream: no session shape (agent=' + Boolean(agent) + ' session=' + Boolean(s) + ') —— 只记这一次，路径 C 在生效')
            }
          }
        } catch (e) {
          dbg('llm/stream probe failed: ' + String((e && e.message) || e).slice(0, 160))
        }
        return next()
      })
    })
  } catch (e) {
    dbg('llm/stream hook unavailable: ' + String((e && e.message) || e).slice(0, 160))
  }

  // ── ① 推送 ────────────────────────────────────────
  ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
    const out = await next()
    try {
      if (cfg.includeSubagents === false && looksLikeChild(findAgent(assembly, aCtx))) return out
      const list = Array.isArray(out.contexts) ? out.contexts : (out.contexts = [])

      list.push({
        name: 'vcp:now',
        order: cfg.order,
        text: compactNow(renderNow({ hub: P.hub, soul: P.soul, sessions: P.sessions, maxBytes: cfg.maxBytes, version: PKG.version, gateCmd: gateScript, compactStatus: true })),
      })

      // 检索词 q 提到块外：thoughts 注入也要用它（声明在块内会 ReferenceError，
      // 而那个错会被外层 catch 吞成「注入失败」—— 查起来费劲，一开始就写对）
      let q = ''
      let source = ''
      let cacheFrom = ''
      if (cfg.recall !== false) {
        // Current session only. A global last message can belong to another window.
        const live = sessionQuery(aCtx?.session)
        try { q = live ?? (extractQuery(assembly) || '') } catch { q = '' }
        if (q) source = 'assembly'
        if (!q && live == null) {
          const sid = aCtx?.session?.id || findAgent(assembly, aCtx)?.session?.id
          const cached = sid && userBySid.get(String(sid))
          if (cached && Date.now() - cached.at < 30 * 60 * 1000) {
            q = cached.text
            source = 'cache'
            cacheFrom = cached.from
          }
        }
        // ★ 2026-11-19 11:08 加：**「这句话不是查询」的闸**。
        //   观察日志实测 486 次调用里 210 次（43.2%）根本不是查询，全是
        //   「继续」71 次、「重启了」57 次、「清掉吧」18 次、「全部弄完记得关机」14 次。
        //   它们每条都白跑一次检索，还往注入里塞三条无关记忆 —— 双输。
        // ★ 为什么复刻正则而不 import mem-vec/aggregate.mjs 的 isQuery：
        //   本包注释（:43）写明「这个包不该依赖外部路径」，多一条跨目录 import
        //   就多一个启动时可能挂的点。而 isQuery 只有 12 条正则，复刻成本低于依赖成本。
        //   代价是两份会漂 —— 所以 test-isquery-parity.mjs 拿同一批样本对两边跑，
        //   不一致就红。漂了要修，不是「差不多就行」。
        if (q && !isQueryLike(q)) {
          q = ''          // 清掉，后面所有检索路径都拿不到它
          source = 'gated'
        }
        const note = source === 'gated'
          ? '（这一轮没检索：你上句话不是查询，是动作或应答）'
          : source === 'assembly'
            ? '（检索源：本轮你的话）'
            : source === 'cache'
              ? `（检索源：上一轮你说的话，差一轮 —— ${cacheFrom || '?'}）`
              : q ? '（检索源：索引里最近一条；索引对活跃会话无效，所以会更旧）' : ''

        // ── 向量那一路（并进同一个块，不出第二段）──
        // 为什么合并不分块：注入里两个「该想起的」会让人不知道该信哪个。
        // 两路是同一个问题的两种找法，结果该放在一张单子上。
        // 顺序：向量靠前 —— 它接的是「意思」，比字面命中更接近「想起来了」。
        let vecLines = ''
        let vecTag = ''
        let vsCache = null
        if (q) await ensureVec()
        // Overlap embedding with aggregation; only the existing recall gate starts I/O.
        const pendingVec = vecOn && q
          ? Promise.resolve().then(() => vec.recallVec(q, { top: cfg.top || 3 })).catch(() => null)
          : null
        // 聚合层：不 await —— 建索引 440ms，挂在首次查询上等于白等半秒。
        // 第一次只负责「起个头」，第二轮才开始真用它。失败在 ensureAgg 里吞掉并记 dbg。
        if (vecOn && q && !aggTried) ensureAgg().catch(() => {})
        let aggLine = ''
        if (vecOn && aggOn && q) {
          try {
            const ar = await agg.withTimeout(aggA.recall(q), 400)
            if (ar && !ar.gated) aggLine = agg.renderAggLine(ar, q)
          } catch (e) {
            dbg('agg recall failed: ' + String((e && e.message) || e).slice(0, 160))
          }
        }
        if (vecOn && q) {
          try {
            // ★ 2026-11-19 09:17：这里原本是 Math.min(2, cfg.top || 3) —— 恒等于 2。
            //   那个 2 是「为了避免和 BM25 重复」降的，但去重是在下面拼块阶段做的。
            //   probe-top2.mjs 量了 19 条真实查询：向量第 3 条与 BM25 主条重复的只有 1 条，
            //   净增量 18/19 = 94.7%。也就是说 2 白牺牲了一条几乎总是不重复的信息。
            //   改成让 cfg.top 说了算（默认 3）。
            const vs = await pendingVec
            vsCache = vs
            if (vs === null) {
              vecTag = '（向量不可用，仅字面检索）'
            } else if (vs.length) {
              // hhmm 是 vault.mjs 的私有函数，没导出 —— 自己格式一下，别去 import 一个不存在的名字
              const hm = (t) => {
                const s = String(t || '')
                const m = s.match(/T(\d{2}:\d{2})/)
                return m ? m[1] : (s.slice(11, 16) || '')
              }
              vecLines = vs.map((h, i) =>
                `  ${i + 1}) ${h.who}·${hm(h.t)}「${h.text}」└ ${h.pointer}`).join('\n')
              vecTag = '\n  ↑ 以上是向量检索（认意思，不是认字）'
            }
          } catch (e) {
            vecTag = '（向量检索出错，这一轮只有字面命中）'
            dbg('vec recall failed: ' + String((e && e.message) || e).slice(0, 160))
          }
        }

        // ── 拼块：向量在前、字面在后，但**不许同一条出现两次** ──
        // 为什么必须去重：两路查的是同一个库，命中同一条是常态。
        //   实测（19:12）「继续吧」那一轮，向量给的三条里就有两条同时被 BM25 捞出来，
        //   同一句话在注入里印两遍 —— 既占预算又显得这机器没脑子。
        // 去重键用指针（session#seq），比拿文本比更可靠：同文不同人说过的不该被吞。
        const bmRaw = renderRecall({ hub: P.hub, soul: P.soul, query: q, top: cfg.top })
        let text = bmRaw
        if (vecLines) {
          // 先从字面结果里把已经给过的剔掉，再拼
          const seen = new Set((vsCache || []).map(h => String(h.pointer || '')))
          const bmLines = bmRaw.split('\n')
          const head = bmLines.shift() || ''
          const kept = []
          let dropped = 0
          for (const ln of bmLines) {
            const m = ln.match(/└\s*(log:[^\s#]+#seq=\d+)/)
            // 顺带把引用的 ↳ 邻居也过一遍：主条被剔了，邻居留着就是没头没尾
            if (m && seen.has(m[1])) { dropped++; continue }
            if (/^\s+↳/.test(ln) && dropped > 0) { dropped++; continue }
            dropped = 0
            kept.push(ln)
          }
          const nl = bmRaw.indexOf('\n')
          if (nl > 0) {
            text = bmRaw.slice(0, nl) + '\n' + vecLines + vecTag + '\n' + kept.join('\n')
          } else {
            text = bmRaw + '\n' + vecLines + vecTag
          }
        } else if (vecTag) {
          text = bmRaw + '\n  ' + vecTag
        }

        // 聚合层那一行：追加在最后，**不动上面任何拼装逻辑**。
        // 为什么追加而不插入：上面那段去重/合并已经调了三轮才稳，
        //   往里塞东西就是重新开赌。追加是最不容易弄坏别处的写法。
        if (aggLine) text = text + '\n' + aggLine

        // ★ 2026-12-04：**没有可检索的话就不推这一块**（两种空都算）。
        //   旧写法无条件 push，于是 q 为空时 renderRecall 返回那句
        //   「本轮没拿到你的话（装配期取不到消息），先跳过」照旧进注入。
        //   两个毛病：① 它是假信号 —— 闸明明是判对了（「继续」「重启了」不是查询），
        //      却说成管道取不到消息，模型读起来像记忆坏了，可能因此含糊或去查门；
        //   ② 实测 78 轮里这块占 18.6KB、被引用率 0%（inject-audit 的读数）。
        //   观察日志照记 src —— 闸的触发率是要看的，注入里没有它的位置。
        if (!q) {
          dbg(`recall 块跳过：本轮无可检索的话（src=${source || 'none'}），不注入「取不到消息」的假信号`)
        } else {
          list.push({
            name: 'vcp:recall',
            order: cfg.recallOrder,
            // 在来源处压缩展示，避免工作台先执行时漏掉相邻消息。
            text: String(text).split('\n').filter(line => !/^\s*↳ .*└ log:session-/.test(line)).join('\n') + (note ? '\n  ' + note : ''),
          })
        }

        // ── 观察日志（2026-11-18 19:26 加）──
        // 为什么单独一份：vcp-debug.log 只记「走通了哪条路」，一行，
        //   答不了「这一周向量到底有没有用」。要看效果，得知道每轮给了什么。
        // 格式：一行一个 JSON —— 好统计，也好看。放在 <hub>/recall-observe.jsonl。
        // 只记**指针和分数**，不记正文 —— 正文在会话日志里，这里不该有第二份副本。
        if (cfg.vector !== false) {
          try {
            const obFile = path.join(P.hub, 'recall-observe.jsonl')
            // 超过 5MB 轮转一次，别长成肿瘤
            const st = fs.existsSync(obFile) ? fs.statSync(obFile).size : 0
            if (st > 5 * 1024 * 1024) {
              fs.renameSync(obFile, obFile.replace(/\.jsonl$/, `-${Date.now()}.jsonl`))
            }
            const vecPtrs = (vsCache || []).map(h => h.pointer)
            // 从 BM25 那段正文里抽指针 —— renderRecall 的格式是 `└ log:...#seq=`
            const bmPtrs = [...bmRaw.matchAll(/└\s*(log:[^\s「]+#seq=\d+|ledger:[^\s「]+)/g)].map(m => m[1])
            const vecSet = new Set(vecPtrs)
            fs.appendFileSync(obFile, JSON.stringify({
              t: new Date().toISOString(),
              sid: String((findAgent(assembly, aCtx) || {}).session?.id || '').slice(-12),
              q: redact(q.slice(0, 120)),
              src: source,
              vec: vecOn ? (vsCache === null ? 'timeout' : (vecPtrs.length ? 'hit' : 'miss')) : 'off',
              vecN: vecPtrs.length,
              bmN: bmPtrs.length,
              // 两路都给的（去重后实际只留一份）—— 高了说明两路在干同一件事
              both: bmPtrs.filter(p => vecSet.has(p)).length,
              vecTop: vecPtrs.slice(0, 3),
              bmTop: bmPtrs.slice(0, 3),
            }) + '\n')
          } catch { /* 记不下来不影响召回 */ }
        }

        dbg(`recall<-${source || 'none'} vec=${vecOn ? (vecLines ? 'hit' : 'miss') : 'off'} q=${q ? q.slice(0, 40).replace(/\n/g, ' ') : '(空)'}`)
      }

      // ── thoughts 注入（背景层）：本轮话题撞上以前推理里的「把手」就端出来 ──
      // 明标「不是原话」：它是从 reasoning 里摘的句子，能指回 seq 核对，但转述终归是转述。
      if (cfg.thoughts !== false && q) {
        try {
          const st = fs.existsSync(thoughtsFile) ? fs.statSync(thoughtsFile) : null
          if (st && st.size > 0) {
            const lines = fs.readFileSync(thoughtsFile, 'utf8').split('\n').filter(Boolean)
            const norm = (s) => String(s || '').replace(/[\s\u200b-\u200d\ufeff，,。.!！?？：:；;、"'"'（）()]/g, '').toLowerCase()
            const qn = norm(q)
            const qb = new Set()
            for (let i = 0; i + 1 < qn.length; i++) qb.add(qn.slice(i, i + 2))
            let best = []
            for (let i = lines.length - 1; i >= 0 && best.length < (Number(cfg.thoughtMax) || 2); i--) {
              let t
              try { t = JSON.parse(lines[i]) } catch { continue }
              if (!Array.isArray(t.keys) || !t.text) continue
              let ov = 0
              for (const k of t.keys) if (qb.has(k)) ov++
              if (ov >= 2) best.push(t) // 至少两个字对上才算「这事聊过」，一个字撞上不算
            }
            if (best.length) {
              list.push({
                name: 'vcp:thought',
                order: cfg.recallOrder + 3,
                text: '【我当时的推理·不是原话，从思考里摘的】\n' + best.map((t) =>
                  `  ${KIND_LABEL[t.kind] || t.kind}·${String(t.ts || '').slice(0, 10)}「${String(t.text).slice(0, 80)}」└ log:${t.sid}#seq=${t.seq}`).join('\n'),
              })
            }
          }
        } catch { /* 读不到就不注入，别造假信号 */ }
      }

      // ── 压缩告知：压掉之后说一次「丢了 N token，一手层还留着」──
      // 和 vcp:recall 是两件事：recall 管「这边有什么」，lost 管「你那边缺了一块」。
      // 只说一次（n.told），20 分钟过期；措辞不许暗示「剩下的都是压掉的」——
      // 被压掉的内容在会话日志里，索引可能还没收进来，所以给的是「门」而不是「答案」。
      if (cfg.lostNotice !== false) {
        try {
          const ag = findAgent(assembly, aCtx)
          const sid = ag && ag.session ? String(ag.session.id || '') : ''
          const n = sid ? compactNotes.get(sid) : null
          if (n && !n.told && Date.now() - n.at < 20 * 60 * 1000) {
            n.told = true
            const size = n.tokens ? `约 ${Math.round(n.tokens / 1000)}k token` : '一段'
            const span = (n.from !== undefined && n.to !== undefined) ? `（第 ${n.from}–${n.to} 条）` : ''
            list.push({
              name: 'vcp:lost',
              order: cfg.recallOrder + 2,
              text: `【刚压掉了 ${size}${span}】这些内容的一手还在会话日志里。`
                + `要回原文就用门：memq.cmd open log:${sid}#seq=<N>，或 memq.cmd <关键词> 搜。\n`
                + '**没翻到就直说记不清，别拿像的东西凑。**',
            })
            dbg(`lost notice → ${sid.slice(-8)}：${size}${span}`)
          }
        } catch { /* 告知失败不影响装配 */ }
      }

      // ── 收尾纪律：到点提醒「该写账了」───────────────
      // 为什么放这儿而不是靠模型自觉：成长发生在写下来那一刻，不在记住那一刻。
      // 只提醒、不代写 —— 写不写仍是判断，凑数的账比不写更坏。
      if (cfg.writeback !== false) {
        turnCount++
        // 命中反馈落盘：每 10 轮一次。写盘比算分贵得多，不值得每轮都写。
        if (turnCount % 10 === 0) {
          try { const n = flushHits(P.hub); if (n) dbg('hits flushed ' + n) } catch { /* 写不进下次再写 */ }
        }
        let lastT = 0
        try {
          const led = readLedgerTail(P.soul, 1)
          if (led.ok && led.rows.length) lastT = new Date(led.rows[led.rows.length - 1].t).getTime() || 0
        } catch { /* 账本读不到就不提醒，别制造假信号 */ }
        // 账本动了 → 说明写了账，重新计数（这一段就是「写完就消失」）
        if (lastT > ledgerSeen) { ledgerSeen = lastT; turnCount = 0; lastNagAt = 0 }
        const every = Number(cfg.writebackEvery) || 12
        // ★ 2026-12-04 退避：过了阈值就**每轮**推同一句 nag，是刷屏不是提醒。
        //   生产日志 vcp-debug.log 里 326 次触发、轮号连着 12,13,14…23 —— 一旦账本
        //   长期不动，这段就永久占着注入（实测 26.3KB / 4% 被引用）。
        //   改成「每 every 轮最多喊一次」：账本一直没动 → 频次降到 1/every，
        //   写了账 → lastNagAt 归零、下一轮就又能喊。只提醒不代写这件事没变。
        if (turnCount >= every && turnCount - lastNagAt >= every) {
          lastNagAt = turnCount
          const mins = lastT ? Math.round((Date.now() - lastT) / 60000) : '？'
          list.push({
            name: 'vcp:writeback',
            order: cfg.recallOrder + 1,
            text: renderNudge({ rounds: turnCount, minutesSinceLedger: mins, ledger: moGate, types: ledgerTypes(P.soul) }),
          })
          dbg('writeback nudge at turn ' + turnCount)
        }
      }
    } catch (e) {
      // ② 绝不抛：装配期抛错会毁掉整个回合
      try {
        if (Array.isArray(out.contexts)) {
          out.contexts.push({ name: 'vcp:now', text: '【VCP】注入失败：' + String((e && e.message) || e).slice(0, 120) })
        }
      } catch { /* 连这个都失败就认了 */ }
      dbg('assemble failed: ' + String((e && e.message) || e).slice(0, 200))
    }
    return out
  })

  // ── ③ 心跳：没人说话时自己醒来 ────────────────────
  // 为什么要它：一个只在你说话时才存在的 agent，没有「自己的一天」。
  // 但代价是 token 和打扰，所以闸门开得很紧，且失败一定留痕、不许静默。
  const llmSpecs = () => {
    const out = ['@deepseek-ai/dsh-llm']
    const bases = []
    try {
      const root = path.join(P.dshHome, 'profiles')
      // ★ 两处都要找：共享层 <home>/profiles/node_modules（dsh-llm 平时在这儿），
      //   以及每个 profile 自己的 node_modules。2026-10-25 只查后者，心跳一直拿不到构造器。
      bases.push(path.join(root, 'node_modules', '@deepseek-ai', 'dsh-llm'))
      for (const nm of fs.readdirSync(root)) {
        if (nm === 'node_modules') continue
        bases.push(path.join(root, nm, 'node_modules', '@deepseek-ai', 'dsh-llm'))
      }
    } catch { /* 没有 profiles 目录 */ }
    for (const base of bases) {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(base, 'package.json'), 'utf8'))
        let rel = pkg.main
        const ex = pkg.exports
        if (!rel && typeof ex === 'string') rel = ex
        if (!rel && ex && typeof ex === 'object') {
          const dot = ex['.'] || ex
          rel = typeof dot === 'string' ? dot : ((dot && (dot.import || dot.default)) || '')
        }
        if (!rel) continue
        const p = path.join(base, rel)
        if (fs.existsSync(p)) out.push(pathToFileURL(p).href)
      } catch { /* 这一层没有，换下一个 */ }
    }
    return out
  }
  const loadLlm = async () => {
    for (const spec of llmSpecs()) {
      try { return await import(spec) } catch { /* 下一个 */ }
    }
    return null
  }

  if (cfg.heartbeat !== false) {
    try {
      ctx.inject(['agents'], (scope) => {
        // ── 状态落盘：重启后接着数 ──
        // 为什么必须落盘：不然每次重启，当日次数、上次心跳、今日仪式全归零，
        // 一天重开三次就等于「一天醒九次」。参考实现踩过的坑，这里照学。
        const stFile = path.join(P.hub, 'heartbeat-state.json')
        const today = () => new Date().toISOString().slice(0, 10)
        let st = {}
        try { st = JSON.parse(fs.readFileSync(stFile, 'utf8')) || {} } catch { st = {} }
        const saveSt = () => { try { fs.writeFileSync(stFile, JSON.stringify(st, null, 2)) } catch { /* 写不了就只在内存里，下次再说 */ } }

        // ── 「平时」日志：没人叫的时候也留一行字 ──
        // 笔调参考 dsh-heartbeat：它不总结、不汇报，只写「什么也没发生」。
        // 这一行的意义不是给人看，是**留一个「我当时在」的痕迹**。
        const silentFile = path.join(P.hub, '平时.log')
        const hhmm2 = (d) => String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
        const stampLine = (d) => `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hhmm2(d)}`
        const writeSilent = (line) => {
          try {
            fs.appendFileSync(silentFile, line + '\n')
            const all = fs.readFileSync(silentFile, 'utf8').split('\n').filter(Boolean)
            if (all.length > 2000) fs.writeFileSync(silentFile, all.slice(-2000).join('\n'))
          } catch { /* 记不下来不影响判定 */ }
        }

        // 发一条真正会进下一轮的消息；构造器拿不到就退回纯文本
        const send = async (agent, text, summary) => {
          let msg = text
          try {
            const llm = await loadLlm()
            if (llm && typeof llm.createUserMessage === 'function') {
              msg = llm.createUserMessage({
                content: [{ type: 'text', text }],
                source: { kind: 'plugin:dsh-vcp-memory', form: 'notice', summary },
              })
            }
          } catch (e) {
            dbg('message build failed（退回纯文本）: ' + String((e && e.message) || e).slice(0, 120))
          }
          // ★ 发送前必须验一遍 source —— v4 只认 { kind: 'plugin:<名>' }。
          //   2026-10-27 血泪：写成 { plugin: '...' } 少了 kind，把 B站那个会话写成不可加载，
          //   DSH 报 "format v4 message requires a producer-owned source kind"，会话直接从列表消失。
          //   关键：DSH 写入时不校验、只在读取时判死 —— 所以这道闸只能在发送前。
          //   校验条件与 dsh-session-format-v3-to-v4 的 source() 逐字一致（四条）。
          const src = msg && typeof msg === 'object' ? msg.source : null
          const srcOk = src !== null && typeof src === 'object' && !Array.isArray(src)
            && typeof src.kind === 'string' && src.kind.length > 0 && src.kind !== 'plugin'
          if (!srcOk) {
            dbg('拒发：source 不合 v4 —— ' + JSON.stringify(src === undefined ? null : src).slice(0, 140))
            return
          }
          agent.steer(msg)
        }

        // ── 醒来该说什么：四级选题，不是只等「欠着的事」──
        // ★ 为什么必须多级：账本里绝大多数时候没有 promise 类型，
        //   只等它心跳就永远哑火（2026-10-26 实测：一直「什么也没发生」）。
        // 主动说话的关键不是「有话说」，是**自己找出一件值得说的**。
        // ★ 从池子里挑一个还能用的会话：先试最近活跃的，再往回退。
        //   为什么不再死认 lastActiveSid：它一被回收心跳就哑，哪怕别的窗口还活着。
        const pickAgent = () => {
          const cands = [...activePool.entries()].sort((a, b) => b[1] - a[1]).map(([s]) => s)
          if (lastActiveSid && !cands.includes(lastActiveSid)) cands.unshift(lastActiveSid)
          for (const sid of cands.slice(0, 6)) {
            try {
              const a = scope.agents.get(sid)
              if (a && typeof a.steer === 'function' && !looksLikeChild(a)) return { agent: a, sid }
            } catch { /* 这个没了，试下一个 */ }
          }
          return null
        }
        const pickSubject = () => {
          try {
            const l = readLedgerTail(P.soul, 60)
            if (!l.ok || !l.rows.length) return { kind: 'empty', text: '' }
            const rows = l.rows
            const now = Date.now()
            const ageDay = (t) => Math.floor((now - new Date(t).getTime()) / 86400000)

            // ① 欠着的 promise（7 天内、没有同 ref 的 fact 收尾）
            for (let i = rows.length - 1; i >= 0; i--) {
              const r = rows[i]
              if (r.type !== 'promise') continue
              const t = new Date(r.t).getTime()
              if (Number.isNaN(t) || now - t > 7 * 86400000) continue
              const closed = rows.slice(i + 1).some((x) => x.type === 'fact' && r.ref && x.ref === r.ref)
              if (!closed) return { kind: 'promise', text: `${String(r.text).slice(0, 80)}（${String(r.t).slice(11, 16)}）` }
            }

            // ② 旧事回访：14–60 天前的账，问一句「后来呢」
            const old = rows.filter((r) => r.type === 'fact' && ageDay(r.t) >= 14 && ageDay(r.t) <= 60)
            if (old.length) {
              const pick = old[Math.floor(Math.random() * old.length)]
              return { kind: 'old', text: `${String(pick.text).slice(0, 70)}（${ageDay(pick.t)} 天前）` }
            }

            // ③ 很久没写账：>6 小时
            const last = rows[rows.length - 1]
            const gapH = Math.round((now - new Date(last.t).getTime()) / 3600000)
            if (gapH >= 6) return { kind: 'gap', text: `${gapH} 小时没写账（上一条：${String(last.text).slice(0, 50)}）` }

            // ④ 什么都挑不出来 → 主动提一个开放问题。这才是「自己提问」。
            return { kind: 'open', text: '' }
          } catch { return { kind: 'err', text: '' } }
        }

        dbg('heartbeat armed (idle>=' + cfg.heartbeatIdleMin + 'm, ritual ' + (cfg.ritual === false ? 'off' : cfg.ritualAt) + ', quiet ' + cfg.quietFrom + '-' + cfg.quietTo + ', max ' + cfg.heartbeatPerDay + '/day)')

        const beat = async () => {
          try {
            const now = Date.now()
            const d = new Date(now)
            const day = today()
            if (st.day !== day) { st.day = day; st.beatCount = 0 }

            // ── 仪式：到点就醒，不管有没有人说话 ──
            // 和「平时」的区别：仪式是主动的（我的时间），平时是被动的（没人了）。
            if (cfg.ritual !== false) {
              const [rh, rm] = String(cfg.ritualAt || '03:00').split(':').map(Number)
              const ritualMin = (Number(rh) || 3) * 60 + (Number(rm) || 0)
              const nowMin = d.getHours() * 60 + d.getMinutes()
              // ★ 2026-10-28：窗口原来是 ritualMin..ritualMin+45。那 45 分钟进程不在，
              //   今天的仪式就永久错过 —— 10-28 就是这么丢的：插件 20:25（12:25Z）才 armed，
              //   凌晨三点根本没人，audit 从 15:22 起连报 1✗ 一直到晚上。
              //   改成「今天过了 ritualMin 且还没做过」：宁可在白天补，不许漏。
              if (nowMin >= ritualMin && st.lastRitualDay !== day) {
                const picked = pickAgent()
                const agent = picked && picked.agent
                if (!agent) {
                  // ★ 拿不到 agent 不是「跳过」，是「欠着」——留一张欠条，
                  //   下次有人说话时 renderNow 会把它顶上来。2026-10-27 凌晨就这么漏过一次。
                  try {
                    const dir = path.join(P.hub, cfg.ritualLabel || '仪式')
                    fs.mkdirSync(dir, { recursive: true })
                    fs.writeFileSync(path.join(dir, day + '.pending'),
                      `仪式 ${cfg.ritualAt} 到点了，但当时没有活着的会话。\n时间：${stampLine(d)}\n`)
                    // ★ 不只留欠条，还留一个「能接着写下去的开头」—— 空欠条等于让人从白纸开始。
                    const md = path.join(dir, `${day}.md`)
                    if (!fs.existsSync(md)) {
                      let rows = []
                      try { const l = readLedgerTail(P.soul, 3); if (l.ok) rows = l.rows } catch { /* 空就空 */ }
                      let human = null
                      try { human = latestHuman(P.hub) } catch { /* 取不到就不放这句 */ }
                      fs.writeFileSync(md, renderDreamSeed({ now: d, ledgerRows: rows, lastHuman: human }))
                    }
                  } catch { /* 欠条写不下，至少 dbg 有记录 */ }
                  dbg('ritual: 到点了，但拿不到可用的 agent —— 已留欠条 ' + day + '.pending')
                  // ★ 2026-10-28：记下「今天欠过了」。不然窗口放宽后，每 5 分钟 tick 都会
                  //   重写一张欠条、重刷一条 dbg —— 那是噪音，不是提醒。
                  st.lastRitualDay = day
                  saveSt()
                  return
                }
                let rows = []
                try { const l = readLedgerTail(P.soul, 3); if (l.ok) rows = l.rows } catch { /* 空就空 */ }
                await send(agent, renderRitual({ now: d, ritualAt: cfg.ritualAt, label: cfg.ritualLabel, ledgerRows: rows, outDir: path.join(P.hub, cfg.ritualLabel || '仪式') }), 'vcp ritual')
                st.lastRitualDay = day
                saveSt()
                writeSilent(`${stampLine(d)} · ${cfg.ritualLabel || '仪式'} —— 到点了。`)
                dbg('ritual fired at ' + cfg.ritualAt)
                return
              }
            }

            // ── 平时：闲置醒来 ──
            if (!lastActiveSid) return
            const idleMin = Math.round((now - lastActiveAt) / 60000)
            if (idleMin < (Number(cfg.heartbeatIdleMin) || 90)) return
            if (now - (st.lastBeatAt || 0) < (Number(cfg.heartbeatCooldownMin) || 180) * 60000) return
            if ((st.beatCount || 0) >= (Number(cfg.heartbeatPerDay) || 3)) return
            const h = d.getHours()
            const qf = Number(cfg.quietFrom)
            const qt = Number(cfg.quietTo)
            const quiet = qf > qt ? (h >= qf || h < qt) : (h >= qf && h < qt)
            if (quiet) return

            const subj = pickSubject()
            // ★ 只有「账本读不到」才静默 —— 其余一律有话说。
            //   这是「主动」的定义：不是等有欠账才开口，是自己能找出一件值得说的。
            if (subj.kind === 'empty' || subj.kind === 'err') {
              st.lastBeatAt = now
              st.beatCount = (st.beatCount || 0) + 1
              saveSt()
              writeSilent(`${stampLine(d)} · 没有账本可读 —— 什么也没发生。`)
              dbg(`silent ping idle=${idleMin}m day=${st.beatCount}/${cfg.heartbeatPerDay}`)
              return
            }

            const picked2 = pickAgent()
            const agent = picked2 && picked2.agent
            if (!agent) {
              dbg('heartbeat: 闸门过了，但池子里 ' + activePool.size + ' 个会话都拿不到 agent')
              return
            }
            let led = null
            try {
              const l = readLedgerTail(P.soul, 1)
              if (l.ok && l.rows.length) led = l.rows[l.rows.length - 1]
            } catch { /* 账本读不到，renderHeartbeat 会照实写「读不到」 */ }
            const owedText = subj.kind === 'open'
              ? '没有欠着的事 —— 那就自己问一句：今天最想留下的一件事是什么？'
              : subj.text
            // ★ 醒来得知道「接着干什么」：把待办一起塞进消息里。
            //   不然叫醒了也是发呆 —— 2026-10-27 实测：醒了只是「叫一声」，没有下一步。
            let todo = ''
            try {
              const tf = path.join(P.hub, '060-待办.md')
              if (fs.existsSync(tf)) todo = fs.readFileSync(tf, 'utf8').slice(0, 900)
            } catch { /* 没有待办就只叫一声 */ }
            const body = todo
              ? owedText + '\n\n【待办 · 醒来就接着做，做完再睡，别等主人发消息】\n' + todo
              : owedText
            await send(agent, renderHeartbeat({ now: d, idleMin, ledger: led, owed: body }), 'vcp heartbeat')
            st.lastBeatAt = now
            st.beatCount = (st.beatCount || 0) + 1
            saveSt()
            writeSilent(`${stampLine(d)} · 叫了一声（${subj.kind}）：${owedText.slice(0, 40)}`)
            dbg(`heartbeat fired idle=${idleMin}m day=${st.beatCount}/${cfg.heartbeatPerDay} kind=${subj.kind}`)
          } catch (e) {
            dbg('heartbeat failed: ' + String((e && e.message) || e).slice(0, 160))
          }
        }
        ctx.effect(() => {
          const t = setInterval(() => { beat() }, 5 * 60 * 1000)
          t.unref && t.unref()
          return () => clearInterval(t)
        }, 'vcp-memory: 心跳')
      })
    } catch (e) {
      dbg('heartbeat unavailable: ' + String((e && e.message) || e).slice(0, 160))
    }
  }

  // ── ② 索引定时更新 ────────────────────────────────
  // 只在「日志比索引新」时才真跑，避免空转；跑在子进程里，绝不阻塞主进程。
  //
  // 向量增量同步（2026-11-18 19:27）：索引建完之后补一次向量，别让缺口越拉越大。
  //   今天实测：索引 12836、向量 12753，差 83 条 —— 而且会一直涨。
  //   为什么要求「索引建完再补」：words.jsonl 还没写完就去补，补的是过期内容，
  //     缺口不会消失，只会被「已算过」的标记骗掉。
  //   为什么跑子进程且 stdio ignore：它要发网络请求，主进程一秒都不能等。
  //   失败一律静默 —— 补向量失败不该影响召回，下次 tick 再来。
  const VEC_SYNC = path.join(VEC_DIR, 'sync-vec.mjs')
  let syncing = false
  function syncVec() {
    if (cfg.vector === false) return
    if (syncing) return
    if (!fs.existsSync(VEC_SYNC)) return
    syncing = true
    try {
      const c = spawn(process.execPath, [VEC_SYNC], {
        cwd: VEC_DIR, stdio: 'ignore', windowsHide: true, env: { ...process.env },
      })
      const fin = () => { syncing = false }
      c.on('exit', fin)
      c.on('error', (e) => { syncing = false; dbg('vec sync 启动失败: ' + String(e && e.message)) })
      const t = setTimeout(() => { try { c.kill() } catch { /* 已经没了 */ } syncing = false }, 180000)
      t.unref && t.unref()
    } catch (e) {
      syncing = false
      dbg('vec sync 调度失败: ' + String((e && e.message) || e))
    }
  }

  if (cfg.autoIndex !== false && fs.existsSync(memindex)) {
    let running = false
    const tick = () => {
      if (running) return
      // 热层自愈已移出 tick（2026-11-18 修订，见文件末尾独立的 memGcEveryMs 定时器）
      try {
        const st = indexStats(P.hub, P.sessions)
        if (!st.logMtime || st.idxMtime >= st.logMtime) return // 已同步，不跑
        running = true
        // ★ 必须带 build 子命令 —— 不带参数时 memindex 只打印统计、不建索引。
        //   2026-10-25 实测踩过一次：定时器照跑，索引纹丝不动，界面上只显示「落后 N 分钟」。
        const child = spawn(process.execPath, [memindex, 'build'], {
          cwd: P.hub,
          stdio: 'ignore',
          windowsHide: true,
          env: { ...process.env },
        })
        const done = () => { running = false }
        child.on('exit', (code) => {
          done()
          // ── 索引建完，顺手补向量（2026-11-18 19:27 加）──
          // 为什么不并进上面那条命令：两条命令、两个退出码、两份日志，出事好定位。
          // 为什么必须在 exit 之后：memindex 还没写完 words.jsonl 时补向量，
          //   补的是过期内容 —— 缺口不会消失，只会被"已算过"标记骗掉。
          if (code === 0) syncVec()
        })
        child.on('error', (e) => { running = false; log('索引子进程启动失败：' + String(e && e.message)) })
        const t = setTimeout(() => { try { child.kill() } catch { /* 已经没了 */ } ; running = false }, 120000)
        t.unref && t.unref()
      } catch (e) {
        running = false
        log('索引调度失败：' + String((e && e.message) || e))
      }
    }
    ctx.effect(() => {
      const first = setTimeout(tick, 15000) // 启动后 15 秒补一次
      first.unref && first.unref()
      const timer = setInterval(tick, Math.max(60000, Number(cfg.indexEveryMs) || 600000))
      timer.unref && timer.unref()
      return () => { clearTimeout(first); clearInterval(timer) }
    }, 'vcp-memory: 索引定时器')
  }

  // ── 热层自愈：独立低频定时器（2026-11-18 加）──────────────────
  // 为什么独立出来：第一版塞进索引 tick 里（每 10 分钟），主人当场问「每 10 分钟就
  //   消耗 token 吗，太频繁了吧」。答：这活儿本身零 token（纯本地 stat + 正则），
  //   但它跟索引同频就暗示「这俩一伙的」—— 而索引那侧一变就调 embedding，那是真花钱。
  //   两件事不该绑一起。频率该跟**事件**走（写满了才动），不跟**时钟**走。
  // 默认 6 小时查一次：10KB 文件一天涨不了多少，写满是好几天的事。
  //   比这更省的办法是「写入时顺手查」，但那要改写入方，先不碰别人的代码路径。
  // 判据全在 mem-gc.mjs（特征命中数，不调模型）；这里只负责叫它，且 ≥80% 才叫。
  if (cfg.memGc !== false) {
    const gcScript = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'mem-gc.mjs')
    if (fs.existsSync(gcScript)) {
      const gcTick = () => {
        try {
          const rt = process.env.MNEMON_RUNTIME || path.join(os.homedir(), '.mnemon', 'runtime')
          const memFile = path.join(rt, 'MEMORY.md')
          if (!fs.existsSync(memFile)) return
          const pct = Math.round((fs.statSync(memFile).size / 10240) * 100)
          const th = Number(cfg.memGcThreshold) >= 0 ? Number(cfg.memGcThreshold) : 80
          if (pct < th) return
          const g = spawn(process.execPath, [gcScript, '--apply'], {
            cwd: path.dirname(gcScript), stdio: 'ignore', windowsHide: true,
            env: { ...process.env, MNEMON_RUNTIME: rt },
          })
          g.on('exit', (c) => dbg(`mem-gc 跑完（占用 ${pct}%），退出码 ${c}`))
          g.on('error', (e) => log('mem-gc 启动失败：' + String(e && e.message)))
          const gt = setTimeout(() => { try { g.kill() } catch { /* 没了 */ } }, 60000)
          gt.unref && gt.unref()
        } catch (e) { log('mem-gc 调度异常：' + String((e && e.message) || e)) }
      }
      ctx.effect(() => {
        const first = setTimeout(gcTick, 60000) // 启动后 1 分钟探一次，别和索引抢启动期
        first.unref && first.unref()
        const timer = setInterval(gcTick, Math.max(3600000, Number(cfg.memGcEveryMs) || 6 * 3600 * 1000))
        timer.unref && timer.unref()
        return () => { clearTimeout(first); clearInterval(timer) }
      }, 'vcp-memory: 热层自愈定时器')
    }
  }
}
import {compactNow} from './compact-now.mjs'

export default { name, apply }
