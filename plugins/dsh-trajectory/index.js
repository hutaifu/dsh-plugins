/**
 * dsh-trajectory —— 步级过程信号与执行监控（2026-12 新建）
 *
 * 职责单一：给长任务记**过程账**——每一步工具调用留一条确定性指纹，
 * 事中能看出「停滞/空转」「错误-恢复配对」「无进展」「漂移」，
 * 事后关闭时给出候选决定性步（关键步归因）。全程无 LLM 调用。
 *
 * 它补的是什么：
 *   现有栈的学习信号全是**结果级**的（calibration：判断→对错；prediction-feedback：
 *   预测→结果；self-evolve：反馈→规则）。几百步的任务里到底哪一步决定了结局、
 *   自己是不是在原地打转、有没有悄悄偏离目标——没有任何一块在记。
 *   长程任务研究显示：horizon 一长，只有结果信号就退化成噪声，
 *   缺的是更密的步级信号 + 执行监控。本插件就是这块。
 *
 * 设计要点：
 *   ✓ 只增不删：tasks.jsonl / steps.jsonl 追加式；关闭任务写终态行，不改原文。
 *   ✓ 无任务在办时步归到 taskId:null（孤儿桶），一条不丢。
 *   ✓ sig = 工具名 + 规范化关键参数的 sha1 前 10 位：不落参数全文、不落文件内容。
 *   ✓ 拿不到的字段记 null，不猜。
 *   ✓ tools/post-execute 是宿主 await 的 waterfall，async 可以；监听器内永不抛出。
 *   ✗ 不写宿主消息数组；只在 system-prompt/assemble 里 push out.contexts。
 *   ✗ 不替模型决策、不改别家账本。漂移与关键步归因是启发式，不是测量——渲染文案里明说。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const DEFAULT_DIR = 'D:/AI/soul/trajectory'

const DEFAULTS = {
  dataDir: DEFAULT_DIR,
  enabled: true,
  maxInjectBytes: 900,
  order: 151,
  thrashRepeat: 3,        // 同一 sig 在窗口内重复 >= N 次 → 空转
  noProgressSteps: 8,     // 连续 M 步无新工具且无新 sig → 无进展
  driftThreshold: 0.06,   // 目标词命中率低于此值 → 漂移提示（启发式）
}

const TASKS_FILE = 'tasks.jsonl'
const STEPS_FILE = 'steps.jsonl'
const LOG_FILE = 'trajectory.log'

function tasksPath(dir) { return path.join(dir, TASKS_FILE) }
function stepsPath(dir) { return path.join(dir, STEPS_FILE) }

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

function genId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

// ───────────────────── 词法（复用 dsh-workspace 的 termsOf 思路） ─────────────────────

const STOP = new Set(['的', '了', '是', '在', '和', '与', '把', '请', '我', '你', '他', '个',
  'a', 'an', 'the', 'and', 'or', 'to', 'of', 'in', 'on', 'is', 'for', 'with', 'from', 'this', 'that', 'it'])

/** 简单分词：小写、按非字词切、去停用词、去重。中文取 2+ 字连续段。 */
export function termsOf(q) {
  const raw = String(q || '').toLowerCase().match(/[\u4e00-\u9fa5]{2,}|[a-z0-9_]{2,}/g) || []
  const seen = new Set()
  const out = []
  for (const t of raw) {
    if (STOP.has(t)) continue
    if (!seen.has(t)) { seen.add(t); out.push(t) }
  }
  return out
}

// ───────────────────── 指纹 sig（确定性、不含参数原文） ─────────────────────

const ARG_KEYS = ['command', 'cmd', 'script', 'path', 'file_path', 'filePath', 'file',
  'url', 'pattern', 'query', 'pattern_str', 'directory', 'key', 'name', 'topic']

function normOne(v) {
  let t = String(v).trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 80)
  return t.replace(/[0-9a-f]{16,}/gi, '#')  // 长 token / id 折叠，别把秘密哈希进可对比空间
}

/** 规范化关键参数：先挑常见键，一个都没命中就把标量键全收（排序稳定）。 */
function normArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return ''
  const parts = []
  for (const k of ARG_KEYS) {
    const v = args[k]
    if (typeof v !== 'string' || !v.trim()) continue
    parts.push(`${k}=${normOne(v)}`)
    if (parts.length >= 3) break
  }
  if (!parts.length) {
    for (const k of Object.keys(args).sort()) {
      const v = args[k]
      if (typeof v === 'string' && v.trim()) parts.push(`${k}=${normOne(v)}`)
      else if (typeof v === 'number' || typeof v === 'boolean') parts.push(`${k}=${v}`)
      else if (v && typeof v === 'object') parts.push(`${k}{${Object.keys(v).sort().join(',')}}`)
      if (parts.length >= 3) break
    }
  }
  return parts.join('|').slice(0, 200)
}

/** sig = 工具名:sha1(规范化关键参数)[0..10)。取不到参数时打 `:?`，不冒充「参数相同」。 */
export function sigOf(tool, args) {
  const name = String(tool || 'unknown').trim() || 'unknown'
  const norm = normArgs(args)
  if (!norm) return `${name}:?`
  const h = crypto.createHash('sha1').update(norm, 'utf8').digest('hex').slice(0, 10)
  return `${name}:${h}`
}

/** 这条指纹没有证据支撑（参数没取到），任何「重复/停滞」判定都不能拿它说话。 */
export function noEvidence(sig) { return String(sig || '').endsWith(':?') }

/** 自身无可枚举键时，补取原型 getter 与非枚举键（宿主对象常是类实例）。 */
function harvest(obj) {
  if (!obj || typeof obj !== 'object') return obj
  if (Object.keys(obj).length) return obj
  const out = {}
  let proto = Object.getPrototypeOf(obj)
  for (let depth = 0; proto && depth < 3; depth++) {
    for (const k of Object.getOwnPropertyNames(proto)) {
      if (k === 'constructor') continue
      const d = Object.getOwnPropertyDescriptor(proto, k)
      if (d && typeof d.get === 'function') { try { const v = obj[k]; if (v !== undefined) out[k] = v } catch { /* getter 不许读就跳过 */ } }
    }
    proto = Object.getPrototypeOf(proto)
  }
  for (const k of Reflect.ownKeys(obj)) {
    if (typeof k !== 'string' || k in out) continue
    try { const v = obj[k]; if (v !== undefined) out[k] = v } catch {}
  }
  return Object.keys(out).length ? out : obj
}

function argsOf(exec) {
  const cands = [exec?.arguments, exec?.params, exec?.parameters, exec?.input, exec?.args,
    exec?.call?.arguments, exec?.request?.arguments, exec?.tool?.arguments, exec?.tool?.input]
  for (const c of cands) {
    // 空对象不算拿到参数：桥包装的 exec.arguments 实测是 {}，接住它就再也兜不下去
    if (c && typeof c === 'object' && !Array.isArray(c)) { if (Object.keys(c).length) return harvest(c) ; continue }
    if (typeof c === 'string' && c.trim()) { try { const p = JSON.parse(c); if (p && typeof p === 'object' && !Array.isArray(p)) return p } catch {} }
  }
  return null
}

/**
 * 工具名：exec 形状没有文档保证，多路兜，拿不到返回空串（调用方跳过这步）。
 * 先命中的是包装名时**继续找裸名**：实测桥调用的 exec 同时带 tool.name（=dsh_ntr__acp_tool_call）
 * 和 name（内容未证），谁先返回就把内层名丢了 —— 421/475 步因此全记成同一个名字。
 */
function toolNameOf(exec) {
  const cands = [exec?.tool?.name, exec?.toolName, exec?.name, exec?.call?.name, exec?.request?.name]
  let outer = ''
  for (const c of cands) {
    if (typeof c !== 'string' || !c.trim()) continue
    const s = c.trim()
    if (!outer) outer = s
    if (WRAPPER_RE.test(outer) && !WRAPPER_RE.test(s)) return s
  }
  return outer
}

/**
 * MCP/ACP 桥会把真实工具名藏在**参数**里，宿主只报一个包装名。
 * 不解开的话：所有 MCP 调用同名同指纹 —— 空转检测全是假信号，
 * 而且 `traj_` 自排除也一起失效（实测：自检那轮的 3 步全是自己的工具）。
 */
const WRAPPER_RE = /acp_tool_call|nuphus|_tool_call$|^mcp__|^tool_(call|execute)$/i
const SELF_TOOL_RE = /(^|[^a-z0-9])traj_(open|close|now|explain|stats)([^a-z0-9]|$)/i
/** 桥步载荷取样：每次 boot 无条件取前 8 个，另加不同形状（总上限 10），只写自己的 wrap-shape.jsonl。 */
const SHAPE_SEEN = new Set()
const SHAPE_MAX = 10
const SHAPE_BOOTSAMPLE = 8
let SHAPE_SAMPLED = 0
/** 每次 apply（= 每次 boot）归零，好让重启后一定能看到 write/edit 的载荷形状；测试也用这个。 */
export function resetShapeProbe() { SHAPE_SEEN.clear(); SHAPE_SAMPLED = 0; RENAMED_SAMPLED = 0 }

/**
 * 名字取证（v0.3.3）：12-04 线上 steps.jsonl 有 18 条像命令词的工具名（cd/ls/node/tail/date），
 * 其中 3 条在 v0.3.2 之后。我离线复跑 7 种真实 bash 载荷，parseBridgeArgs 一种都没产出 head
 * ⇒ 这些名字**可能**根本不是解包代码造的，而是宿主在 exec.name 里就这么报了。
 * 「可能」不够，所以每条可疑名字留一行：outer（桥名还是别的）、nameAt（哪个候选键给的这个名字）、
 * renamed（是我改的还是宿主给的）、载荷前 160 字。下次不用猜。
 * 上限 12 行：这是诊断件，不该变成第二本账（载荷里可能带路径，见 README 的隐私说明）。
 */
const RENAMED_MAX = 12
let RENAMED_SAMPLED = 0
const SHELLISH_RE = /^[a-z][a-z0-9_.-]{0,15}$/
const NAME_CANDS = exec => [['tool.name', exec?.tool?.name], ['toolName', exec?.toolName], ['name', exec?.name], ['call.name', exec?.call?.name], ['request.name', exec?.request?.name]]
function nameAt(exec, tool) {
  for (const [k, v] of NAME_CANDS(exec)) if (typeof v === 'string' && v.trim() === tool) return k
  return ''
}
/** 这个名字是谁给的：host=候选键里本来就有；payload-head=我按「名字 {json}」剥的；payload-key=参数对象里的 name 类键。 */
export function nameSourceOf(exec, tool) {
  if (nameAt(exec, tool)) return 'host'
  const pb = parseBridgeArgs(exec?.arguments ?? exec?.params ?? exec?.input)
  if (pb && pb.head === tool) return 'payload-head'
  if (pb && innerNameOf(pb.args) === tool) return 'payload-key'
  const raw = parseObj(argsOf(exec))
  if (raw && [raw.toolName, raw.tool, raw.name, raw.input?.name].some(v => typeof v === 'string' && v.trim() === tool)) return 'payload-key'
  return 'other'
}
function payloadPreview(exec) {
  const raw = exec?.arguments ?? exec?.params ?? exec?.input
  if (typeof raw === 'string') return raw.slice(0, 160)
  if (raw && typeof raw === 'object') return 'obj{' + Object.keys(raw).slice(0, 8).join(',') + '}'
  return ''
}
function shapeKey(exec) {
  let a = exec?.arguments
  if (a === undefined) return 'undef'
  if (a === null) return 'null'
  if (typeof a === 'object') return Array.isArray(a) ? 'arr' : `obj{${Object.keys(a).slice(0, 5).sort().join(',')}}`
  const s = String(a)
  let p = null
  try { p = JSON.parse(s) } catch {}
  if (p && typeof p === 'object' && !Array.isArray(p)) return `json-str{${Object.keys(p).slice(0, 5).sort().join(',')}}`
  return 'raw-str' // bash 那种裸命令行
}

function parseObj(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v
  if (typeof v === 'string') { try { const p = JSON.parse(v); return p && typeof p === 'object' && !Array.isArray(p) ? p : null } catch { return null } }
  return null
}

/**
 * 桥载荷的真实形状（线上 wrap-shape.jsonl 第 3 行抓的，不是我推测的）：
 *   `Edit D:/ai模型探索/xxx.md\n{"file_path":"D:/…","old_string":"…","new_string":"…"}`
 * 整串不是合法 JSON —— 开头是**内层工具名**，后面才是参数对象。老代码只 JSON.parse 整串，
 * 于是 89% 的桥步既解不出真名也解不出参数（steps.jsonl 里 akeys 全是空串）。
 */
export function parseBridgeArgs(v) {
  const s = typeof v === 'string' ? v.trim() : ''
  if (!s || s.indexOf('{') < 0) return null
  const whole = parseObj(s)
  if (whole) return { args: whole, head: '' }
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
  const obj = parseObj(s.slice(i, end + 1))
  if (!obj) return null
  // 两道硬门槛，否则 bash 的 `cd x && node -e "…{…}…"` 会被认成「工具叫 cd」：
  // ① 这段 JSON 必须是串的**结尾**（后面只剩空白）；② `{` 必须自起一行（或紧跟头部名）。
  if (s.slice(end + 1).trim()) return null
  const between = s.slice(0, i)
  const first = between.trim().split(/\s+/)[0] || ''
  // 三道门槛。线上翻过车：bash 的 `cd … && node -e "…{…}…"` 被认成「工具叫 cd」，
  // 于是 421 步里混进 cd/date 这种假工具名，空转检测又被污染一次。
  // ① JSON 必须到串尾（后面只剩空白）；② `{` 自起一行或紧跟头部名；
  // ③ 头部那段不许有 shell 语法（; && | 引号 反引号 $ 括号）—— 真工具名的头部只有名字和路径。
  if (s.slice(end + 1).trim()) return null
  const okShape = /\n\s*$/.test(between) || between.trim() === first
  const shellish = /[;|&`'"$(\[]/.test(between)
  return { args: obj, head: okShape && !shellish && /^[A-Za-z][A-Za-z0-9_.\-]{0,40}$/.test(first) ? first : '' }
}

/** 返回 {tool, args}：包装名换成内层真名，参数换成内层参数。 */
export function unwrapCall(exec) {
  const outer = toolNameOf(exec)
  if (!outer || !WRAPPER_RE.test(outer)) return { tool: outer, args: parseObj(argsOf(exec)), wrapped: false }
  // 先按「名字 {json}」这种裸串载荷剥一次；剥不出来再走原来的对象/整串 JSON 路径
  const pb = parseBridgeArgs(exec?.arguments ?? exec?.params ?? exec?.input)
  const isShell = !!(pb && (typeof pb.args.command === 'string' || typeof pb.args.cmd === 'string'))
  if (pb && (isShell || pb.head || innerNameOf(pb.args))) {
    // 载荷对象里带 command/cmd ⇒ 这是 shell 调用，头部那行是**命令行**不是工具名。
    // 12-04 rename-audit.jsonl 实测：`node /d/tmp/x.mjs\n{"command":"node /d/tmp/x.mjs…"}`，
    // 旧代码把命令行第一个词当成了工具名，于是 steps.jsonl 长出 18 条 cd/ls/node/tail/date 假名。
    // 判据用参数键这种正面证据，不用「首字母大写」之类的猜法（dsh 自己的内层名是小写的，如 reflex_status）。
    const named = innerNameOf(pb.args)
    // 统一优先序（12-04 二十九节 29.6 的教训）：载荷自报内层名 > command/cmd ⇒ Bash > 头部 token。
    if (named) {
      const nested = parseObj(pb.args.arguments ?? pb.args.args ?? pb.args.params ?? pb.args.input)
      return { tool: named, args: nested || pb.args, wrapped: named === outer }
    }
    if (isShell) return { tool: 'Bash', args: pb.args, wrapped: false, shell: true }
    const real = pb.head
    const nested = parseObj(pb.args.arguments ?? pb.args.args ?? pb.args.params ?? pb.args.input)
    return { tool: real || outer, args: nested || pb.args, wrapped: real === outer }
  }
  // 命令行里自带 `{` 时（`node -e "…{…}"`、`awk '{print $2}'`），上面「名字 + JSON 尾」会整串解析失败 ——
  // 15:08:07 / 15:10:40 / 15:12:20 三步就退回记了桥名。退一格的证据仍是正面的：
  // 串里出现 "command": / "cmd": ⇒ 这是 shell 载荷，名字记 Bash。（不猜：没有这两个键就不说。）
  const shellRaw = [exec?.arguments, exec?.params, exec?.input].find(v => typeof v === 'string') || ''
  if (/"(?:command|cmd)"\s*:/.test(shellRaw)) return { tool: 'Bash', args: null, wrapped: false, shell: true }
  const raw = parseObj(argsOf(exec))
  if (!raw) return { tool: outer, args: null, wrapped: true } // 名字是桥、参数取不到：待诊断
  const inner = raw.toolName || raw.tool_name || raw.tool
    || (raw.input && raw.input.toolName)
    || (raw.params && raw.params.toolName)
  const real = typeof inner === 'string' && inner.trim() ? inner.trim() : outer
  const nested = parseObj(raw.arguments ?? raw.args ?? raw.params ?? raw.input)
  return { tool: real, args: nested || raw, wrapped: real === outer }
}
function innerNameOf(args) {
  if (!args || typeof args !== 'object') return ''
  // 只认「载荷自报的调用名」。`name` 不能算：它是参数值（ImageGen 的 name 是图片名、
  // addCandidate 的 name 是技能名），拿它当工具名就造出了第二类假记录。
  const c = args.toolName || args.tool_name || args.tool
  return typeof c === 'string' && c.trim() && !WRAPPER_RE.test(c.trim()) ? c.trim() : ''
}

// 宿主对 shell 的非零退出码**不设 isError**，而是把结果包在 ```console 围栏里、
// 把「Exit code N」放在**围栏内第一行**。09:22:09 由 toollog 0.2.4 的 rshape 取证拿到原样：
//   keys=content+isError+value / isError=false / ctype=array[1] /
//   text=```console\nExit code 5\n第一步取样\n```
// 上一版（0.3.9）按「末行」匹配，三条线上探针全打空 —— 判据得建在取证过的形状上，不是建在假设上。
// 脱离这个围栏、或非 shell 工具出现「Exit code 7」都不算：那可能只是我文档里的两个字。
const FENCE_HEAD_RE = /^\s*`{3}[A-Za-z0-9_-]*\r?\n/
const EXIT_LINE_RE = /^Exit code (-?\d+)$/
const SHELL_TOOL_RE = /^(bash|shell|pwsh|powershell|zsh|fish|cmd|terminal)$/i
export function exitCodeOf(content) {
  const t = typeof content === 'string' ? content
    : Array.isArray(content) ? content.map((p) => p?.text ?? '').join('\n') : ''
  const fh = FENCE_HEAD_RE.exec(t)
  if (!fh) return 0
  const first = (t.slice(fh[0].length).split(/\r?\n/).find((l) => l.trim() !== '') || '').trim()
  const m = EXIT_LINE_RE.exec(first)
  if (!m) return 0
  const n = Number(m[1])
  return n === 0 ? 0 : n
}

/** ok：只有明确成功/失败才是 true/false，其余 null（不猜）。 */
export function okOf(result, tool) {
  if (!result || typeof result !== 'object') return null
  if (result.isError === true) return false
  if (result.error && (typeof result.error === 'object' || (typeof result.error === 'string' && result.error.trim()))) return false
  if (typeof tool === 'string' && SHELL_TOOL_RE.test(tool) && exitCodeOf(result.content)) return false
  if (result.isError === false) return true
  return null
}

function charsOf(content) {
  if (typeof content === 'string') return content.length
  if (Array.isArray(content)) {
    let n = 0
    for (const p of content) { if (typeof p?.text === 'string') n += p.text.length }
    return n
  }
  return null
}

function msOf(exec, result) {
  const cands = [result?.durationMs, exec?.durationMs, exec?.elapsedMs]
  for (const c of cands) if (typeof c === 'number' && Number.isFinite(c) && c >= 0) return Math.round(c)
  const a = exec?.startedAt ?? exec?.at
  const b = result?.finishedAt ?? result?.at
  if (typeof a === 'number' && typeof b === 'number' && b >= a) return Math.round(b - a)
  return null
}

// ───────────────────── 账本读写 ─────────────────────

/** 任务：按 id 合并（后写的行覆盖先写的字段），返回每 id 的最新态。 */
export function readTasks(dir) {
  const rows = readJsonl(tasksPath(dir)).filter(t => typeof t.id === 'string')
  const byId = new Map()
  for (const r of rows) byId.set(r.id, { ...(byId.get(r.id) || {}), ...r })
  return [...byId.values()]
}

export function readSteps(dir) {
  return readJsonl(stepsPath(dir)).filter(s => typeof s.id === 'string')
}

/** 在办任务 = 最新态里没有 endedAt 的，按 startedAt 排序取最后开的。 */
export function openTasks(dir) {
  return readTasks(dir).filter(t => !t.endedAt)
    .sort((a, b) => String(a.startedAt || '').localeCompare(String(b.startedAt || '')))
}

export function stepsOfTask(dir, taskId) {
  return readSteps(dir).filter(s => s.taskId === taskId)
}

function currentOpenTaskId(dir) {
  const open = openTasks(dir)
  return open.length ? open[open.length - 1].id : null
}

/** 从 post-execute 载荷抽一条步并落账。任何字段拿不到 → null。返回步记录或 null。 */
export function captureStep(dir, exec, result) {
  const { tool, args, wrapped, shell } = unwrapCall(exec)
  if (!tool) return null
  if (SELF_TOOL_RE.test(tool)) return null // 不记自己，避免自反馈噪声（含经 MCP 包装的 mcp__*__traj_*）
  const step = {
    id: genId('s'),
    taskId: currentOpenTaskId(dir),
    at: new Date().toISOString(),
    tool,
    ok: okOf(result, tool),
    chars: charsOf(result?.content),
    ms: msOf(exec, result),
    sig: sigOf(tool, args),
  }
  // 解不出真名时把参数键名记下来：下次排障不用再猜 exec 形状
  if (wrapped) {
    step.akeys = Object.keys(args || {}).sort().slice(0, 8).join(',')
    step.ekeys = Object.keys(exec || {}).sort().slice(0, 10).join(',')
    // 一次性的形状取样：**每次 boot 前 8 个桥步无条件留样本**（不再按形状去重）。
    // 上一版按形状去重害死了我自己：bash 先占掉 `raw-str` 那一格，之后的 write/edit
    // 也全是 raw-str，于是永远不再写第二行 —— 「写盘载荷到底长什么样」这个关键问题
    // 一条证据都没留下，我只能对着猜。形状不同的样本再多给几格（上限 10）。
    const key = shapeKey(exec)
    const byCount = SHAPE_SAMPLED < SHAPE_BOOTSAMPLE
    const byShape = !SHAPE_SEEN.has(key) && SHAPE_SEEN.size < SHAPE_MAX
    if (byCount || byShape) {
      SHAPE_SAMPLED++
      SHAPE_SEEN.add(key)
      try { appendJsonl(path.join(dir, 'wrap-shape.jsonl'), { at: step.at, seq: SHAPE_SAMPLED, outer: tool, argShape: key, byCount, byShape, shape: dumpExecShape(exec, result) }) } catch {}
    }
  }
  // 名字取证（0.3.7 收紧）：只留「可疑名」——小写命令词形状的工具名。
  // 大写的正确改名（Write/Edit/WebFetch）不再占额度：这 12 格本来是用来抓我编出来的假名字
  // （cd / tail / date），结果被正常改名白白烧光，线上 04:40 那条 Write 就是例子。
  const outerName = toolNameOf(exec)
  const renamed = !!outerName && outerName !== tool
  if (!shell && SHELLISH_RE.test(tool) && !WRAPPER_RE.test(tool) && RENAMED_SAMPLED < RENAMED_MAX) {
    RENAMED_SAMPLED++
    try {
      appendJsonl(path.join(dir, 'rename-audit.jsonl'), {
        at: step.at, seq: RENAMED_SAMPLED, tool, outer: outerName, renamed,
        nameAt: nameAt(exec, tool), src: nameSourceOf(exec, tool), preview: payloadPreview(exec),
      })
    } catch {}
  }
  appendJsonl(stepsPath(dir), step)
  return step
}

/** exec 的可疑位置逐个描述成短字符串（只看类型/键名/前 60 字），绝不带 signal、token 的内容。 */
export function dumpExecShape(exec, result) {
  const brief = v => {
    if (v === undefined) return '缺'
    if (v === null) return 'null'
    if (typeof v === 'object') return Array.isArray(v) ? `arr[${v.length}]` : `obj{${Object.keys(v).slice(0, 12).join(',')}}`
    if (typeof v === 'function') return 'fn'
    return `${typeof v}:${String(v).slice(0, 60)}`
  }
  const out = {}
  for (const [k, v] of [
    ['tool.name', exec?.tool?.name], ['toolName', exec?.toolName], ['name', exec?.name],
    ['call.name', exec?.call?.name], ['request.name', exec?.request?.name],
    ['arguments', exec?.arguments], ['params', exec?.params], ['parameters', exec?.parameters],
    ['input', exec?.input], ['args', exec?.args], ['toolSet', exec?.toolSet], ['callId', exec?.callId],
  ]) out[k] = brief(v)
  // 整张 exec 的顶层形状也留一份：内层名要是藏在候选表之外的键里，靠这段才看得见。
  // signal/token 是宿主句柄，只记类型不记内容。
  const SKIP = new Set(['signal', 'token'])
  out['*top'] = Object.entries(exec || {}).slice(0, 24)
    .map(([k, v]) => `${k}=${SKIP.has(k) ? typeof v : brief(v)}`).join(' | ').slice(0, 1200)
  // 结果正文的头 60 字：写盘类工具常在里面直接印出路径，这是「参数取不到时唯一的证据源」
  const rt = Array.isArray(result?.content)
    ? result.content.map(b => (b && typeof b.text === 'string' ? b.text : '')).join('')
    : (typeof result?.content === 'string' ? result.content : '')
  out['*res'] = rt.replace(/\s+/g, ' ').slice(0, 60)
  return out
}

export function openTask(dir, goal, note) {
  const g = String(goal || '').trim().slice(0, 300)
  if (!g) return null
  const task = {
    id: genId('t'),
    goal: g,
    note: String(note || '').slice(0, 200),
    startedAt: new Date().toISOString(),
  }
  appendJsonl(tasksPath(dir), task)
  return task
}

// ───────────────────── 确定性分析（无 LLM） ─────────────────────

/** 空转：窗口内同一 sig 重复 >= repeat 次。返回按次数降序的 [{sig,count,tool}]。 */
export function detectThrash(steps, repeat = 3, window = 30) {
  const recent = steps.slice(-window)
  const counts = new Map()
  for (const s of recent) {
    if (!s.sig || noEvidence(s.sig)) continue
    counts.set(s.sig, (counts.get(s.sig) || 0) + 1)
  }
  return [...counts.entries()].filter(([, c]) => c >= repeat)
    .map(([sig, count]) => ({ sig, count, tool: String(sig).split(':')[0] }))
    .sort((a, b) => b.count - a.count)
}

/** 错误-恢复配对：失败步之后 recoverWindow 步内出现成功步，sig 相同=强配对，仅工具相同=弱配对。 */
export function detectRecoveries(steps, recoverWindow = 3) {
  const pairs = []
  for (let i = 0; i < steps.length; i++) {
    const f = steps[i]
    if (f.ok !== false) continue
    let near = null
    for (let j = i + 1; j <= Math.min(i + recoverWindow, steps.length - 1); j++) {
      const s = steps[j]
      if (s.ok !== true) continue
      if (s.sig && s.sig === f.sig) { near = { failId: f.id, okId: s.id, failIndex: i + 1, okIndex: j + 1, strength: 'same', tool: s.tool ?? null }; break }
      if (!near && s.tool && s.tool === f.tool) near = { failId: f.id, okId: s.id, failIndex: i + 1, okIndex: j + 1, strength: 'near', tool: s.tool }
    }
    if (near) pairs.push(near)
  }
  return pairs
}

/** 无进展：连续 M 步既没新工具也没新 sig（即没摸到新目标、没使新手段）。 */
export function detectNoProgress(steps, m = 8) {
  const seenSig = new Set()
  const seenTool = new Set()
  let run = 0, maxRun = 0
  for (const s of steps) {
    if (noEvidence(s.sig)) continue // 参数没取到 = 不知道，既不算新也不算停滞
    const isNew = (s.sig && !seenSig.has(s.sig)) || (s.tool && !seenTool.has(s.tool))
    if (s.sig) seenSig.add(s.sig)
    if (s.tool) seenTool.add(s.tool)
    if (isNew) run = 0
    else { run++; if (run > maxRun) maxRun = run }
  }
  return { maxRun, fired: maxRun >= m }
}

/**
 * 漂移（启发式，不是测量）：任务 goal 的词在近期步的 sig/工具词里命中的比例。
 * 返回 0~1 或 null（样本不足）。低 = 可能偏了，只作提示。
 */
export function driftScore(goal, steps, window = 15) {
  const gt = termsOf(goal)
  if (!gt.length || !steps.length) return null
  const recent = steps.slice(-window)
  const st = new Set()
  for (const s of recent) {
    for (const t of termsOf(`${s.tool || ''} ${s.sig || ''}`)) st.add(t)
  }
  let hit = 0
  for (const t of gt) if (st.has(t)) hit++
  return hit / gt.length
}

/** 关键步归因（候选，非因果认定）：恢复成功方 > 错后首个成功 > 新工具 > 新目标。 */
export function rankKeySteps(steps, limit = 3) {
  const recMap = new Map(detectRecoveries(steps).map(p => [p.okId, p]))
  const seenSig = new Set()
  const seenTool = new Set()
  const scored = steps.map((s, i) => {
    let score = 0
    const why = []
    const r = recMap.get(s.id)
    if (r) { score += 3; why.push(r.strength === 'same' ? '错误-恢复成功方(同指纹)' : '错误-恢复成功方(同工具)') }
    else if (s.ok === true && steps[i - 1] && steps[i - 1].ok === false) { score += 2; why.push('出错后第一个成功步') }
    const newTool = s.tool && !seenTool.has(s.tool)
    const newSig = s.sig && !seenSig.has(s.sig)
    if (newTool) { score += 1; why.push('新工具首现') }
    else if (newSig) { score += 0.5; why.push('新目标首现') }
    if (s.sig) seenSig.add(s.sig)
    if (s.tool) seenTool.add(s.tool)
    return { id: s.id, index: i + 1, tool: s.tool ?? null, sig: s.sig ?? null, score, why }
  })
  scored.sort((a, b) => b.score - a.score || a.index - b.index)
  return scored.filter(x => x.score > 0 && x.why.length).slice(0, limit)
}

/** 汇总一份诊断（关闭时落进任务终态行，事中也可用）。 */
export function buildDiagnosis(dir, task, cfg) {
  const steps = stepsOfTask(dir, task.id)
  const toolCount = new Map()
  for (const s of steps) if (s.tool) toolCount.set(s.tool, (toolCount.get(s.tool) || 0) + 1)
  const known = steps.filter(s => s.ok === true || s.ok === false)
  const fails = steps.filter(s => s.ok === false)
  const drift = driftScore(task.goal, steps)
  const diag = {
    steps: steps.length,
    distinctTools: toolCount.size,
    toolDist: [...toolCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([tool, n]) => `${tool}×${n}`),
    failRate: known.length ? +(fails.length / known.length).toFixed(3) : null,
    unknownOk: steps.length - known.length,
    thrash: detectThrash(steps, cfg.thrashRepeat).slice(0, 3),
    recoveries: detectRecoveries(steps).slice(0, 10),
    noProgress: detectNoProgress(steps, cfg.noProgressSteps),
    drift,
    driftThreshold: cfg.driftThreshold,
    driftWarning: drift !== null && drift < cfg.driftThreshold,
    keySteps: rankKeySteps(steps, 3),
    wrapKeys: [...new Set(steps
      .filter(s => s.akeys !== undefined || s.ekeys !== undefined)
      .map(s => s.akeys ? `参数键 ${s.akeys}` : `参数对象为空 · exec 键 ${s.ekeys || '?'}`))].slice(0, 3),
    orphansNearby: readSteps(dir).filter(s => s.taskId == null
      && String(s.at || '') >= String(task.startedAt || '')
      && (!task.endedAt || String(s.at || '') <= String(task.endedAt))).length,
  }
  return diag
}

// ───────────────────── 渲染 ─────────────────────

/** 按行拼装并保证 UTF-8 字节数 ≤ max。超了先丢行、再逐字裁，绝不溢出。 */
function fitLines(lines, max) {
  let text = lines.join('\n') + '\n'
  if (Buffer.byteLength(text, 'utf8') <= max) return text
  const suffix = '\n…（轨迹按预算折叠，全量在账本）'
  const arr = lines.slice()
  while (arr.length && Buffer.byteLength(arr.join('\n') + '\n' + suffix, 'utf8') > max) arr.pop()
  let out = arr.join('\n') + '\n' + suffix
  while (out.length && Buffer.byteLength(out, 'utf8') > max) out = out.slice(0, -1)
  return out
}

export function renderNow(task, steps, cfg) {
  const lines = []
  lines.push(`【轨迹监控·在办】${task.id} 目标：${String(task.goal || '').slice(0, 40)}`)
  const known = steps.filter(s => s.ok === true || s.ok === false)
  const fails = steps.filter(s => s.ok === false).length
  lines.push(`步数 ${steps.length} · 工具 ${new Set(steps.map(s => s.tool).filter(Boolean)).size} 种 · 失败 ${fails}/${known.length || 0}`)
  const thrash = detectThrash(steps, cfg.thrashRepeat)
  if (thrash.length) {
    lines.push(`★ 空转：同一操作指纹重复 —— ${thrash.slice(0, 2).map(t => `${t.tool} ×${t.count}`).join('、')}。换手段或确认是否在收敛。`)
  }
  const np = detectNoProgress(steps, cfg.noProgressSteps)
  if (np.fired) lines.push(`★ 无进展：连续 ${np.maxRun} 步既无新工具也无新目标。`)
  const drift = driftScore(task.goal, steps)
  if (drift === null) lines.push('漂移：样本不足，暂不评估。')
  else if (drift < cfg.driftThreshold) lines.push(`★ 漂移嫌疑（启发式）：目标词命中率 ${(drift * 100).toFixed(0)}%，近期动作和目标字面几乎无关，核对一下还做不做这个。`)
  else lines.push(`漂移（启发式）：目标词命中 ${(drift * 100).toFixed(0)}%。`)
  lines.push('（过程读数，非测量；归因见 traj_explain）')
  return fitLines(lines, cfg.maxInjectBytes)
}

export function renderExplain(task, diag, limit) {
  const lines = [`任务 ${task.id}：${String(task.goal || '').slice(0, 60)}`]
  lines.push(task.endedAt ? `已结束（${task.verdict || '未判定'}，共 ${diag.steps} 步）` : `在办（共 ${diag.steps} 步）`)
  lines.push(`工具分布：${diag.toolDist.length ? diag.toolDist.join('、') : '—'} · 失败率 ${diag.failRate === null ? '—' : (diag.failRate * 100).toFixed(0) + '%'}（状态未知 ${diag.unknownOk} 步不计）`)
  lines.push(`空转指纹 ${diag.thrash.length} 个${diag.thrash.length ? '：' + diag.thrash.map(t => `${t.tool}×${t.count}`).join('、') : ''} · 错误-恢复 ${diag.recoveries.length} 对 · 无进展最长连击 ${diag.noProgress.maxRun} 步`)
  if (diag.drift !== null) lines.push(`漂移 ${(diag.drift * 100).toFixed(0)}%（阈值 ${(diag.driftThreshold * 100).toFixed(0)}%${diag.driftWarning ? '，低于阈值——有漂移嫌疑，仅启发式' : ''}）`)
  lines.push('候选决定性步（启发式排名，非因果认定，供人工复核）：')
  if (diag.keySteps.length) {
    for (const k of diag.keySteps.slice(0, limit)) lines.push(`- 第 ${k.index} 步 ${k.tool ?? '?'}（分 ${k.score}）：${k.why.join('、')}`)
  } else lines.push('- （信号太弱，挑不出候选）')
  if (diag.orphansNearby) lines.push(`同期孤儿步 ${diag.orphansNearby} 条（当时无在办任务，未归属）`)
  if (diag.wrapKeys && diag.wrapKeys.length) {
    lines.push(`★ 有 ${diag.steps} 步走工具桥、真名解不出；抓到的参数键：${diag.wrapKeys.join(' / ')} —— 把键名补进 ARG_KEYS/unwrap 路径即可对准`)
  }
  return lines.join('\n') + '\n'
}

export function renderStats(dir, cfg, days) {
  const since = Date.now() - days * 86400000
  const tasks = readTasks(dir).filter(t => Date.parse(t.startedAt || 0) >= since || Date.parse(t.endedAt || 0) >= since)
  if (!tasks.length) return `近 ${days} 天没有被监控的任务（traj_open 开了才会有账）。\n`
  const rows = tasks.map(t => {
    const st = stepsOfTask(dir, t.id)
    const known = st.filter(s => s.ok === true || s.ok === false)
    return {
      id: t.id, at: Date.parse(t.startedAt || 0) || 0,
      steps: st.length,
      failRate: known.length ? known.filter(s => s.ok === false).length / known.length : null,
      thrash: detectThrash(st, cfg.thrashRepeat).length > 0,
    }
  })
  const n = rows.length
  const mean = rows.reduce((a, r) => a + r.steps, 0) / n
  const fr = rows.filter(r => r.failRate !== null)
  const failRate = fr.length ? fr.reduce((a, r) => a + r.failRate, 0) / fr.length : null
  const thrashRate = rows.filter(r => r.thrash).length / n
  const sorted = rows.slice().sort((a, b) => a.at - b.at)
  const half = Math.floor(sorted.length / 2)
  let trend = '样本不足，无趋势'
  if (half >= 1) {
    const old = sorted.slice(0, half), recent = sorted.slice(half)
    const avg = (xs) => xs.reduce((a, r) => a + r.steps, 0) / xs.length
    const thRate = (xs) => xs.filter(r => r.thrash).length / xs.length
    const d = avg(recent) - avg(old)
    const dt = thRate(recent) - thRate(old)
    const parts = []
    if (d > 2) parts.push('近期任务更长')
    else if (d < -2) parts.push('近期任务更短')
    else parts.push('任务长度持平')
    if (dt > 0.15) parts.push('空转率上升——按「需要更多人工介入」的信号看是变差')
    else if (dt < -0.15) parts.push('空转率下降——自主性在变好')
    else parts.push('空转率持平')
    trend = parts.join('；')
  }
  const lines = [
    `近 ${days} 天监控任务 ${n} 个 · 平均 ${mean.toFixed(1)} 步/任务`,
    `失败率 ${failRate === null ? '—' : (failRate * 100).toFixed(0) + '%'} · 有空转的任务占比 ${(thrashRate * 100).toFixed(0)}%`,
    `趋势：${trend}（步数/空转率是人工介入的代理指标，启发式）`,
  ]
  return lines.join('\n') + '\n'
}

const VERDICTS = ['success', 'failure', 'partial', 'abandoned', 'unknown']

/** 关闭任务：写终态行 + 诊断（追加，不改原行）。返回 { task, diag } 或 null。 */
export function closeTask(dir, cfg, taskId, verdict, note, log) {
  let task
  if (taskId) {
    task = readTasks(dir).find(t => t.id === String(taskId) && !t.endedAt)
    if (!task) return null
  } else {
    const open = openTasks(dir)
    if (!open.length) return null
    task = open[open.length - 1]
  }
  const v = VERDICTS.includes(verdict) ? verdict : 'unknown'
  const diag = buildDiagnosis(dir, task, cfg)
  const final = {
    id: task.id,
    endedAt: new Date().toISOString(),
    verdict: v,
    note: String(note || '').slice(0, 200),
    steps: diag.steps,
    closedBy: 'tool',
    diagnosis: {
      distinctTools: diag.distinctTools,
      failRate: diag.failRate,
      thrashCount: diag.thrash.length,
      recoveryCount: diag.recoveries.length,
      noProgressMaxRun: diag.noProgress.maxRun,
      drift: diag.drift,
      keyStepIds: diag.keySteps.map(k => k.id),
    },
  }
  appendJsonl(tasksPath(dir), final)
  if (log) log(`close ${task.id} verdict=${v} steps=${diag.steps} thrash=${diag.thrash.length} rec=${diag.recoveries.length}`)
  return { task: { ...task, ...final }, diag }
}

// ───────────────────── 插件装配 ─────────────────────

export const name = 'dsh-trajectory'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const dir = String(cfg.dataDir || DEFAULT_DIR)
  const log = m => { try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, LOG_FILE), `[${new Date().toISOString()}] ${m}\n`, 'utf8') } catch {} }

  log(`boot v0.3.10 dir=${dir} enabled=${cfg.enabled} shapeProbe=seq8+shapes${SHAPE_MAX}`)
  resetShapeProbe() // 重启后一定能重新取样，不被上一次 boot 的键挡住

  const reg = (n, desc, props, req, schema, renderText, exec) => ctx.tools.register({
    name: n, description: desc,
    parameters: { type: 'object', properties: props, required: req },
    output: { schema: { type: 'object', properties: schema, required: ['ok'] }, render: renderText },
    execute: exec,
  })

  reg('traj_open', '开启一个被监控的长任务：goal 一句话说清目标（会用于漂移对比），note 可选。开启后每次工具调用自动进步骤账本。', {
    goal: { type: 'string' }, note: { type: 'string' },
  }, ['goal'],
    { ok: { type: 'boolean' }, id: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.ok ? `轨迹任务已开启 ${v.id}` : '没开成（goal 为空）' }],
    async a => {
      try {
        const t = openTask(dir, a.goal, a.note)
        if (t) log(`open ${t.id} "${String(t.goal).slice(0, 40)}"`)
        return t ? { ok: true, id: t.id } : { ok: false, id: '' }
      } catch (e) { log('traj_open failed: ' + (e && e.message)); return { ok: false, id: '' } }
    })

  reg('traj_close', '关闭被监控的任务并落诊断：verdict（success/failure/partial/abandoned/unknown）、taskId 可选（默认最近一个在办任务）、note 可选。诊断含空转/恢复/无进展/漂移与候选决定性步。', {
    taskId: { type: 'string' }, verdict: { type: 'string' }, note: { type: 'string' },
  }, ['verdict'],
    { ok: { type: 'boolean' }, id: { type: 'string' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.ok ? v.text : '没关成（没有匹配的在办任务）' }],
    async a => {
      try {
        const r = closeTask(dir, cfg, a.taskId, a.verdict, a.note, log)
        if (!r) return { ok: false, id: '', text: '' }
        return { ok: true, id: r.task.id, text: renderExplain(r.task, r.diag, 3) }
      } catch (e) { log('traj_close failed: ' + (e && e.message)); return { ok: false, id: '', text: '' } }
    })

  reg('traj_now', '在办任务的实时体检：步数、工具种数、空转告警、无进展告警、漂移读数（启发式）。不写入。', {}, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async () => {
      try {
        const open = openTasks(dir)
        if (!open.length) return { ok: true, text: '当前没有在办轨迹任务（用 traj_open 开启监控）。' }
        const task = open[open.length - 1]
        const steps = stepsOfTask(dir, task.id)
        return { ok: true, text: renderNow(task, steps, cfg) }
      } catch (e) { log('traj_now failed: ' + (e && e.message)); return { ok: false, text: '读数失败：' + (e && e.message) } }
    })

  reg('traj_explain', '看某个任务的过程诊断：工具分布、错误/恢复计数、空转指纹、候选决定性步（前 limit 条，是启发式候选不是因果结论）。taskId 默认为最近一个在办、其次最近一个已结束的任务。', {
    taskId: { type: 'string' }, limit: { type: 'number' },
  }, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      try {
        const limit = Math.max(1, Math.min(10, Number(a.limit) || 3))
        let task
        if (a.taskId) task = readTasks(dir).find(t => t.id === String(a.taskId))
        if (!task) task = openTasks(dir).pop()
        if (!task) task = readTasks(dir).filter(t => t.endedAt).sort((x, y) => String(x.endedAt || '').localeCompare(String(y.endedAt || ''))).pop()
        if (!task) return { ok: true, text: '还没有被监控的任务。' }
        const diag = buildDiagnosis(dir, task, cfg)
        return { ok: true, text: renderExplain(task, diag, limit) }
      } catch (e) { log('traj_explain failed: ' + (e && e.message)); return { ok: false, text: '诊断失败：' + (e && e.message) } }
    })

  reg('traj_stats', '跨任务趋势：任务数、平均步数、失败率、空转率、近期是否需要更多人工介入（代理指标）。days 默认 14 天。', {
    days: { type: 'number' },
  }, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      try {
        const days = Math.max(1, Math.min(365, Number(a.days) || 14))
        return { ok: true, text: renderStats(dir, cfg, days) }
      } catch (e) { log('traj_stats failed: ' + (e && e.message)); return { ok: false, text: '统计失败：' + (e && e.message) } }
    })

  if (cfg.enabled) {
    // 步捕获：宿主 await 的 waterfall（(exec, result, next)），async 允许；这里绝不抛出。
    ctx.on('tools/post-execute', async (exec, result, next) => {
      try {
        const st = captureStep(dir, exec, result)
        if (st) log(`step ${st.id} ${st.tool} ok=${st.ok} task=${st.taskId ?? 'orphan'}`)
      } catch (e) { log('post-execute failed: ' + (e && e.message)) }
      return next()
    })

    // 注入：仅当有在办任务时推 trajectory:self 块，无任务什么都不推。
    ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
      const out = await next()
      try {
        const open = openTasks(dir)
        if (open.length && out && Array.isArray(out.contexts)) {
          const task = open[open.length - 1]
          const steps = stepsOfTask(dir, task.id)
          const block = renderNow(task, steps, cfg)
          if (block) out.contexts.push({ name: 'trajectory:self', order: cfg.order, text: block })
        }
      } catch (e) { log('assemble failed: ' + (e && e.message)) }
      return out
    })
    log('hooks registered')
  }
}

export default { name, inject, apply }
