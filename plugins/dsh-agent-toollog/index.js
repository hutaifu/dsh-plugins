// dsh-agent-toollog —— VCP「工具结果分层」的最小可落版（VCP.md §1.4 的「摘要 user 数组」那一格）。
//
// ── VCP 那一层是什么 ──
//   工具返回不是一个东西，被拆成四类：同步 user（正式结果）/ 异步 user（看完即抛）/
//   摘要 user（只留时间戳+状态，几乎不耗 token）/ 通知栏 user。
//   判据：**结果、状态、通知** 是三种上下文对象，不该挤在一个 tool 结果里。
//
// ── DSH 里能落哪一半 ──
//   ✗ 不动工具正文（那是宿主的 tool/result，改了要动 surface）。
//   ✓ 只加那条「摘要行」：每次工具执行后，往上下文追加一行
//     `[工具] pwsh ok 1.8s 1240字符（已裁）`
//   挂在官方 `tools/post-execute` waterfall 上，返回 `{kind:'allow', additionalContexts:[消息对象]}`。
//
// ── 边界 ──
//   ✗ 不改 result.content、不判 block。
//   ✗ 拿不到 exec/result 的形状就**不写那行**（宁可少一行，不许写错的）。
//   ✗ 失败必须记成 err，不许因为「没抛异常」就写 ok —— 这正是 VCP 那条「状态要分四档」的要害。

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-agent-toollog'
export const Config = undefined

const DEFAULT_DIR = 'D:/AI/soul/toollog'
let LOG = path.join(DEFAULT_DIR, 'toollog.log') // apply() 按 cfg.dataDir 覆写；默认与其余九个插件同处一地

const DEFAULT_CFG = { enabled: true, maxPerTurn: 40, debug: false, dataDir: DEFAULT_DIR, onlyNotable: true, bigChars: 4000, slowMs: 20000 }

function audit(line) {
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true })
    fs.appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    /* 审计失败不冒泡 */
  }
}

// ───────────────────── 纯函数（可单测） ─────────────────────

/** 从各种可能的消息内容里取纯文本长度。 */
export function charsOf(content) {
  if (typeof content === 'string') return content.length
  if (Array.isArray(content)) {
    let n = 0
    for (const p of content) {
      if (p && typeof p.text === 'string') n += p.text.length
      else if (p && p.type) n += 1
    }
    return n
  }
  if (content && typeof content.text === 'string') return content.text.length
  return 0
}

// 桥包装名：宿主给的 exec.name 就是它（线上 wrap-shape.jsonl 实测 name:"dsh_ntr__acp_tool_call"）。
// 拿它写摘要行等于白写一行，所以这里要往载荷里找真名。
const WRAPPER_RE = /acp_tool_call|nuphus|_tool_call$|^mcp__|^tool_(call|execute)$/i

/** 剥「名字\n{json}」这种裸串载荷。门槛同 trajectory：JSON 必须到串尾，头部带 shell 语法就不是名字。 */
export function parseBridge(v) {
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
  if (end < 0 || s.slice(end + 1).trim()) return null
  try { p = JSON.parse(s.slice(i, end + 1)) } catch { return null }
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null
  const between = s.slice(0, i)
  const first = between.trim().split(/\s+/)[0] || ''
  const okShape = /\n\s*$/.test(between) || between.trim() === first
  const shellish = /[;|&`'"$(\[]/.test(between)
  return { args: p, head: okShape && !shellish && /^[A-Za-z][A-Za-z0-9_.\-]{0,40}$/.test(first) ? first : '' }
}

/**
 * 摘要行用的名字：桥名不解到真名就不配占一行。
 * 判据用正面证据（载荷里有 command/cmd 键 ⇒ shell），不用「首字母大写」这类猜法。
 * 全都解不出 ⇒ 空串，调用方跳过这行（宁可少一行，不许写错的）。
 */
export function realName(exec) {
  const cands = [exec?.tool?.name, exec?.toolName, exec?.name, exec?.call?.name, exec?.request?.name]
    .map(v => (typeof v === 'string' ? v.trim() : '')).filter(Boolean)
  const plain = cands.find(v => !WRAPPER_RE.test(v))
  if (plain) return plain
  if (!cands.length) return ''
  const pb = parseBridge(exec?.arguments ?? exec?.params ?? exec?.input)
  if (pb) {
    const a = pb.args
    // 载荷自己报了内层工具名优先于 command/cmd（`{"toolName":"pwsh","command":"ls"}` 是 pwsh 在跑命令）
    const k = [a.toolName, a.tool, a.name].find(v => typeof v === 'string' && v.trim() && !WRAPPER_RE.test(v.trim()))
    if (k) return k.trim()
    if (typeof a.command === 'string' || typeof a.cmd === 'string') return 'Bash'
    if (pb.head) return pb.head
  }
  // 命令行里带 `{` 时上面的解析会整串失败（node -e "…{…}"），退一格用同样的正面证据：
  // 串里出现 "command": / "cmd": ⇒ shell。没有这两个键就不猜。
  const shellRaw = [exec?.arguments, exec?.params, exec?.input].find(v => typeof v === 'string') || ''
  if (/"(?:command|cmd)"\s*:/.test(shellRaw)) return 'Bash'
  return ''
}

/**
 * 结果形状取证（0.2.4）。我连猜带修地写了退出码判据，结果 15:10 那三条探针全打空：
 * 空输出记 19 字符、`exit 5` 记 29 字符，跟我看见的正文（"(Bash completed with no output)" /
 * "Exit code 5"）都对不上 —— 也就是**我并不知道 result 长什么样**。
 * 判据不能建在猜的形状上，所以前 3 步把裸形状写进自己的日志（只写日志、不进任何账本）。
 * 只留键名/类型/头部，不写正文全文，免得把用户数据抄进日志。
 */
const RSHAPE_MAX = 3
let rshapeCount = 0
export function resetShapeCount() { rshapeCount = 0 }
export function shapeLine(exec, result) {
  if (rshapeCount >= RSHAPE_MAX) return ''
  rshapeCount++
  const keys = result && typeof result === 'object' ? Object.keys(result).sort().slice(0, 12).join('+') : typeof result
  const ie = result && 'isError' in result ? String(result.isError) : 'absent'
  const c = result?.content
  const ctype = typeof c === 'string' ? 'string' : Array.isArray(c) ? 'array[' + c.length + ']' : typeof c
  const ptypes = Array.isArray(c) ? c.slice(0, 4).map((p) => p && typeof p === 'object' ? (p.type || Object.keys(p).slice(0, 4).join('&')) : typeof p).join('/') : ''
  let head = ''
  try { head = JSON.stringify(c ?? null).replace(/\s+/g, ' ').slice(0, 120) } catch { head = '<unstringifiable>' }
  let vdesc = 'absent'
  if (result && typeof result === 'object' && 'value' in result) {
    const v = result.value
    vdesc = (v && typeof v === 'object') ? 'obj{' + Object.keys(v).slice(0, 8).join(',') + '}' : (typeof v) + ':' + String(v).slice(0, 24)
  }
  const nm = realName(exec) || '?'
  return `rshape#${rshapeCount} tool=${nm} keys=${keys} isError=${ie} value=${vdesc} ctype=${ctype} ptypes=${ptypes || '-'} chars=${charsOf(c)} head=${head}`
}

/** 结果末尾那行「Exit code N」——宿主自己给 shell 步骤加的收尾。取不到就返回 0。 */
export function exitCodeOf(content) {
  const t = typeof content === 'string' ? content
    : Array.isArray(content) ? content.map((p) => p?.text ?? '').join('\n') : ''
  const fh = FENCE_HEAD_RE.exec(t)
  if (!fh) return 0
  const rest = t.slice(fh[0].length)
  const first = (rest.split(/\r?\n/).find((l) => l.trim() !== '') || '').trim()
  const m = EXIT_LINE_RE.exec(first)
  if (!m) return 0
  const n = Number(m[1])
  return n === 0 ? 0 : n
}

// 只有 shell 类工具、且「Exit code N」处在宿主围栏头部，才算失败证据。
// 09:22:09 取证（rshape#2）拿到真实形状：content = array[1]，唯一那段 text 是
//   ```console\nExit code 5\n第一步取样\n```
// 退出码在**围栏内第一行**、不在末行，而 isError 明确是 false —— 0.2.3 只认末行所以三条探针全打空。
// 脱离这个信封的「Exit code 7」不算（我文档里就有这两个字，撞上就把正常步打成 err）。
const SHELL_NAMES = /^(bash|shell|pwsh|powershell|zsh|fish|cmd|terminal|exec)$/i
const FENCE_HEAD_RE = /^\s*`{3}[A-Za-z0-9_-]*\r?\n/
const EXIT_LINE_RE = /^Exit code (-?\d+)$/

/** 状态：ok / err / unknown。★ 只有明确 isError=false 才叫 ok。 */
export function statusOf(result, exec) {
  if (!result || typeof result !== 'object') return 'unknown'
  if (result.isError === true) return 'err'
  if (result.error && typeof result.error === 'object') return 'err'
  // 0.2.3：宿主对 shell 非零退出码**不设 isError**。15:06:26 探针实测：命令 `exit 7`，
  // 结果只有「Exit code 7」11 个字，isError 缺省 ⇒ statusOf 给 unknown、trajectory 记 ok=true。
  // 也就是我此前报的每一个 failures:0 都只数了抛异常的那类，跑挂的命令一次都没算进去。
  const shell = exec ? realName(exec) : ''
  if (shell && SHELL_NAMES.test(shell) && exitCodeOf(result.content)) return 'err'
  if (result.isError === false) return 'ok'
  return 'unknown'
}

/** 毫秒耗时（数值版），拿不到返回 null。 */
export function durMsOf(exec, result) {
  for (const c of [result?.durationMs, exec?.durationMs, exec?.elapsedMs]) {
    if (typeof c === 'number' && Number.isFinite(c) && c >= 0) return c
  }
  const a = exec?.startedAt ?? exec?.at
  const b = result?.finishedAt ?? result?.at
  if (typeof a === 'number' && typeof b === 'number' && b >= a) return b - a
  return null
}

/** 毫秒耗时 → `1.8s` / `240ms`。拿不到返回空串。 */
export function durOf(exec, result) {
  const c = durMsOf(exec, result)
  if (c !== null) return c >= 1000 ? `${(c / 1000).toFixed(1)}s` : `${Math.round(c)}ms`
  return ''
}

/**
 * 这次结果是不是被宿主裁过（官方 pruner 保留 head+tail、中间挖掉）。
 * 只认那句固定 marker —— 认不出来就当没裁。
 */
export function prunedOf(content) {
  const t = typeof content === 'string' ? content : Array.isArray(content) ? content.map((p) => p?.text ?? '').join('') : ''
  return t.includes('tool result middle pruned')
}

/**
 * 这一步值不值得占用上下文（0.2.2）。2026-11-23 你关掉 toollog 的理由写在宿主 patch 里：
 * 「每次工具执行都往上下文塞一条 user 消息，界面变成一串气泡，信息与 tool/result 重复」。
 * 那就别报正常步：只有出错 / 状态不明 / 结果超大 / 被宿主裁过 / 超慢 才说话。
 * 正常步 tool/result 已经在我眼前了，重复一遍纯吃 token。
 */
export function notableOf(exec, result, cfg = {}) {
  if (cfg.onlyNotable === false) return true
  // 0.2.6：出错不再是触发条件。12-05 那次 exit 5 实测说明它是冗余的 —— 宿主把
  // 「Exit code 5」写在工具结果正文首行，我本来就看得见；再包一条 role:'user' 的气泡
  // 报同一件事，只是往上下文灌一条假人消息。这一档只留「我看不见全貌」的三种：
  // 被裁 / 超大 / 超慢。err 仍然进 summaryLine 与 steps.jsonl，记账不受影响。
  if (prunedOf(result?.content)) return true
  if (charsOf(result?.content) >= (cfg.bigChars ?? 4000)) return true
  const ms = durMsOf(exec, result)
  if (ms !== null && ms >= (cfg.slowMs ?? 20000)) return true
  return false
}
export function summaryLine(exec, result) {
  const name = realName(exec)
  if (!name) return ''
  const st = statusOf(result, exec)
  const dur = durOf(exec, result)
  const chars = charsOf(result?.content)
  const pruned = prunedOf(result?.content)
  const bits = [`[工具] ${name}`, st]
  if (dur) bits.push(dur)
  bits.push(`${chars}字符`)
  if (pruned) bits.push('已裁')
  return bits.join(' ')
}

// ───────────────────── 宿主侧 ─────────────────────

export function apply(ctx, config) {
  const cfg = { ...DEFAULT_CFG, ...(config || {}) }
  // 日志落点必须在 boot 行之前就定下来：写在插件目录里时，测试的 apply() 会和真实启动
  // 混进同一个文件（线上 02:33:05 连着三条 boot 全是我跑测试留下的），而 boot 行是我判断
  // 「这份代码到底加载了没有」的唯一判据 —— 判据被自己的测试污染，验收就不可信了。
  const dir = String(cfg.dataDir || DEFAULT_DIR)
  LOG = path.join(dir, 'toollog.log')
  audit(`boot v0.2.6 dir=${dir} enabled=${cfg.enabled} maxPerTurn=${cfg.maxPerTurn} onlyNotable=${cfg.onlyNotable} bigChars=${cfg.bigChars} slowMs=${cfg.slowMs}`)
  let turnCount = 0
  let quietSkips = 0
  let shapeDoneLogged = false
  rshapeCount = 0

  // 每轮开始清零：maxPerTurn 说的是「一轮之内」，不接这个钩子它就成了「一个会话只报 40 条」。
  try {
    ctx.on('session/event', (session, event) => {
      try { if (event && event.type === 'turn/start') turnCount = 0 } catch { /* 事件钩子永不抛 */ }
    })
  } catch (e) {
    audit(`turn-reset=ERR ${e?.message ?? e}（退化成整会话计数）`)
  }

  // 官方 waterfall：postExecute(exec, result) → 返回 decision
  try {
    ctx.on('tools/post-execute', async (exec, result, next) => {
      if (!cfg.enabled) return next()
      // 0.2.2：正常步不说话。跳过的数量只记前 3 条，免得这个"降噪"改动自己变成新的刷屏。
      try {
        const sh = shapeLine(exec, result)
        if (sh) audit(sh)
        else if (rshapeCount >= RSHAPE_MAX && !shapeDoneLogged) { shapeDoneLogged = true; audit('rshape 取证已满 ' + RSHAPE_MAX + ' 条，本次启动不再取样') }
      } catch (e) { audit('rshape=ERR ' + (e && e.message)) }
      if (!notableOf(exec, result, cfg)) {
        if (quietSkips < 3) { quietSkips++; audit(`summary=QUIET 正常步（第 ${quietSkips} 次跳过，之后静默）`) }
        return next()
      }
      let line = ''
      try {
        line = summaryLine(exec, result)
      } catch (e) {
        audit(`summary=ERR ${e?.message ?? e}`)
        return next()
      }
      if (!line) {
        audit('summary=SKIP 解不出真名（只有桥名或形状不认识），不写行')
        return next()
      }
      if (turnCount >= cfg.maxPerTurn) {
        audit(`summary=CAP 已到 ${cfg.maxPerTurn} 条上限，这次不再追加`)
        return next()
      }
      turnCount++
      if (cfg.debug) audit(`summary=OK ${line}`)
      const base = await next()
      const prev = Array.isArray(base?.additionalContexts) ? base.additionalContexts : []
      // ★ additionalContexts 的元素必须是**消息对象**，不能是字符串。
      // 宿主会原样 inbox.splice() 进下一步，并写进 v4 会话日志；写字符串进去，
      // 下次加载就会 `agent/inbox/spliced requires message objects`（2026-11-23
      // 两次历史损坏的根因，seq 2421 / 2542 的 `[工具] pwsh ok …字符` 就是它）。
      // 契约见 @deepseek-ai/dsh-repeat-tool-reminder：createUserMessage({content,source})。
      const msg = {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: line }],
        source: { kind: 'user', rpcId: randomUUID(), clientTimeZone: 'Asia/Shanghai' },
      }
      return { ...(base && typeof base === 'object' ? base : { kind: 'allow' }), additionalContexts: [...prev, msg] }
    })
  } catch (e) {
    audit(`hook=ERR ${e?.message ?? e}（本包不生效，但不影响工具）`)
  }
}

export default { name, apply }