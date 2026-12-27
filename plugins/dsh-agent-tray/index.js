// dsh-agent-tray —— VCP「记忆思维托盘」在 DSH 里的移植。
//
// ── VCP 那一层是什么 ──
//   Plugin/MemoryThinkingTray/MemoryThinkingTray.js:160：
//   把 system 消息里 `<---VCP记忆思维区Start--->…End--->` 包住的那一段**剪出来**，
//   改插到**倒数第 N 条消息之前**，前面加 `[系统提示:]`。
//   理由：塞在长 system 提示里的记忆会被当背景忽略；挪到近处才读得进去。
//
// ── DSH 里怎么落 ──
//   ✗ 不去改 dsh-vcp-memory（它是别的包，改了就绑死）。
//   ✓ 本包在 `system-prompt/assemble` 里**给指定段落打标记**（不改内容），
//     再在 `llm/stream` 里把标记段搬到消息流尾部。
//   于是「谁生产内容」和「内容放哪儿」解耦 —— 任何 contexts（vcp:now / recall /
//   toolfold:list）都能被搬，只要名字在 cfg.moveNames 里。
//
// ── 已知边界（说清，不当 bug）──
//   ✗ 只搬 system 里的标记段。普通 user/assistant 文本永不提升。
//   ✗ 标记不闭合 / 嵌套 → **整轮原样返回**（原子回滚，绝不吞内容）。
//   ✗ `next(options)` 能不能生效**没在真宿主里验过**：dsh-vcp-memory 的
//     llm/stream 钩子只观察（见其 lib/index.js:481 注释「只观察，不碰流」），
//     所以「改 options 之后 next 认不认」是这一包最大的未验证点。
//     → 插件自带自检：第一次 llm/stream 把 `{messages: n, mutated: ?}` 写进
//       tray.log，重启后读那一行就知道该不该继续这条路。

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-agent-tray'
export const Config = undefined

const HERE = path.dirname(fileURLToPath(import.meta.url))
const LOG = path.join(HERE, 'tray.log')

export const START = '<---VCP记忆思维区Start--->'
export const END = '<---VCP记忆思维区End--->'

const DEFAULT_CFG = {
  enabled: true,
  // 只搬这些 contexts（名字来自 dsh-vcp-memory / toolfold 的 push({name})）
  moveNames: ['vcp:now', 'vcp:recall', 'toolfold:list'],
  depth: 1, // 插在倒数第 N 条之前
  tagOrder: 180, // 打标记那一步在 system prompt 里的排序
}

function log1(line) {
  try {
    fs.appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    /* 日志失败不冒泡 */
  }
}

// ───────────────────── 纯函数（可单测） ─────────────────────

/** 给一段文本套标记。已经套过就不重复套。 */
export function tag(text) {
  const s = String(text ?? '')
  if (!s.trim()) return s
  if (s.includes(START)) return s
  return `${START}\n${s}\n${END}`
}

/**
 * 从一个字符串里剪出所有托盘段，返回 { clean, bodies, ok }。
 * ok=false 表示标记坏了（未闭合/嵌套/只有 END）—— 调用方必须**原样返回**。
 */
export function extractTray(text) {
  const s = String(text ?? '')
  if (!s.includes(START) && !s.includes(END)) return { clean: s, bodies: [], ok: true }

  const bodies = []
  let clean = ''
  let cursor = 0
  while (cursor < s.length) {
    const start = s.indexOf(START, cursor)
    const strayEnd = s.indexOf(END, cursor)
    if (start === -1 && strayEnd === -1) break
    if (start === -1 || (strayEnd !== -1 && strayEnd < start)) {
      return { clean: s, bodies: [], ok: false } // 结束标记前缺起始标记
    }
    const bodyStart = start + START.length
    const end = s.indexOf(END, bodyStart)
    const nested = s.indexOf(START, bodyStart)
    if (end === -1 || (nested !== -1 && nested < end)) {
      return { clean: s, bodies: [], ok: false } // 未闭合或嵌套
    }
    clean += s.slice(cursor, start)
    bodies.push(s.slice(bodyStart, end))
    cursor = end + END.length
  }
  clean += s.slice(cursor)
  return { clean: clean.replace(/\n{3,}/g, '\n\n').trim(), bodies, ok: true }
}

/** 消息内容 → 纯文本（支持 string / parts[] / {text}）。 */
export function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && p.type === 'text' && typeof p.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n')
  }
  if (content && typeof content.text === 'string') return content.text
  return ''
}

/**
 * 规划搬运：把 system 里的标记段搬成一条 user 消息，插在倒数第 depth 条之前。
 * 不修改入参；返回新数组。任何异常都返回 { messages: 原样, moved: 0, why }
 */
export function planMove(messages, depth = 1) {
  if (!Array.isArray(messages)) return { messages, moved: 0, why: 'messages 不是数组' }

  const bodies = []
  const nextMessages = messages.map((m) => {
    if (!m || m.role !== 'system') return m
    const t = textOf(m.content)
    const r = extractTray(t)
    if (!r.ok) throw new Error('tray marker broken')
    if (r.bodies.length === 0) return m
    bodies.push(...r.bodies)
    if (Array.isArray(m.content)) {
      // 数组形态：把剩下的非空文本拼回一个 text part，其余 parts 保留
      const kept = m.content.filter((p) => !(p && p.type === 'text' && String(p.text || '').includes(START)))
      return { ...m, content: r.clean ? [{ type: 'text', text: r.clean }, ...kept.filter((p) => p?.type !== 'text')] : kept.filter((p) => p?.type !== 'text') }
    }
    return { ...m, content: r.clean }
  })

  const body = bodies.map((b) => String(b).trim()).filter(Boolean).join('\n\n')
  if (!body) return { messages, moved: 0, why: '没有可搬的托盘段' }

  // 不拆开「leading system 群」；也不把 user 消息插进 tool 结果序列中间
  let lead = 0
  while (nextMessages[lead]?.role === 'system') lead++
  let at = Math.max(lead, nextMessages.length - Math.max(0, depth))
  while (at > lead && nextMessages[at]?.role === 'tool') at--

  const out = nextMessages.slice()
  // ★ 这一条必须是**完整消息对象**，不是 `{role,content}` 的简写。
  //   2026-11-23 两次会话历史被判损坏（`agent/inbox/spliced requires message objects`、
  //   `format v4 message requires a producer-owned source kind`）都是这个形状漏了。
  //   搬出来的东西最终也会落进会话，必须有 id 和 source，否则整份日志打不开。
  const msg = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: `[系统提示:]\n${body}` }],
    source: { kind: 'user', rpcId: randomUUID(), clientTimeZone: 'Asia/Shanghai' },
  }
  out.splice(at, 0, msg)
  return { messages: out, moved: bodies.length, at }
}

// ───────────────────── 宿主侧 ─────────────────────

export function apply(ctx, config) {
  const cfg = { ...DEFAULT_CFG, ...(config || {}) }
  // ★ 启动即记账：没有这一行，就分不清「插件没装上」和「钩子没触发」。
  log1(`boot moveNames=${(cfg.moveNames || []).join('|')} depth=${cfg.depth} enabled=${cfg.enabled}`)
  const moveNames = new Set(cfg.moveNames || [])
  let sawOnce = false

  // ① 打标记：只对指定 contexts 的文本套标记，内容一个字不改。
  ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
    const out = await next()
    if (!cfg.enabled) return out
    try {
      const list = Array.isArray(out?.contexts) ? out.contexts : []
      for (const c of list) {
        if (!c || typeof c.text !== 'string') continue
        if (!moveNames.has(c.name)) continue
        c.text = tag(c.text)
      }
    } catch (e) {
      log1(`tag=ERR ${e?.message ?? e}`)
    }
    return out
  })

  // ② 搬运：在真发给模型之前改消息数组。
  // ★ 这个监听器必须保持**同步**（不要写 async）。`llm/stream` 的瀑布是同步调用，
  //   监听器若声明成 async，返回值会变成 Promise，宿主拿到后 `for await` 直接抛
  //   `stream is not async iterable` —— 2026-11-23 16:42 每一轮都这样失败，
  //   排查一整天，根因就是这一个 async 关键字。函数体内本来也没有 await。
  const streamHook = (options, next) => {
    if (!cfg.enabled) return next()
    const msgs = options?.messages
    if (!Array.isArray(msgs)) {
      if (!sawOnce) { sawOnce = true; log1(`stream=SHAPE_NO_MESSAGES keys=${Object.keys(options || {}).join(',')}`) }
      return next()
    }
    let plan
    try {
      plan = planMove(msgs, cfg.depth)
    } catch (e) {
      log1(`move=ABORT ${e?.message ?? e}（整轮原样返回）`)
      return next()
    }
    if (!plan.moved) {
      if (!sawOnce) { sawOnce = true; log1(`stream=OK_NO_TRAY msgs=${msgs.length}`) }
      return next()
    }
    const mutated = { ...options, messages: plan.messages }
    log1(`move=OK bodies=${plan.moved} at=${plan.at} msgs=${msgs.length}→${plan.messages.length}`)
    // ★ 这一行是「next(options) 认不认」的实地测试：认 → 提示里那段在末尾；
    //   不认 → 它仍在 system 里（原文没丢，只是没搬动）。
    return next(mutated)
  }
  // ★ 注册这一条**必须带 `{ global: true }`**（2026-11-23 17:31 定位）：
  //   宿主在 `dsh-llm/index.js:911` 用 `this.ctx.waterfall(this, 'llm/stream', …)` 派发，
  //   target 是 llm 服务自己；普通 `ctx.on` 只收同一条 scope 链上的事件，
  //   插件根 ctx 不在那条链上 —— 17:29 那次重启的实测就是：标记打上了、搬运一次没跑。
  //   旁证：官方校验器自己注册时带了 `{ global: true, prepend: true }`（dsh-llm/invariant.js:75）。
  ctx.on('llm/stream', streamHook, { global: true })
}

export default { name, apply }