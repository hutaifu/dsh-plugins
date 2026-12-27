// dsh-agent-flowlock —— VCP「心流锁」（§8.3）在 DSH 里能落的那一半。
//
// ── VCP 那一层是什么 ──
//   长任务中途被用户插话打断，前面推到一半的推理断在那儿；VCP 的做法是：
//   锁着的时候**不中断主线**，把用户的话收进队列，等主线告一段落再一起读。
//
// ── DSH 里能做什么、不能做什么 ──
//   ✗ 拦不住用户。宿主没有「这条 steer 能不能收」的决策钩子——我查过，
//     `agent/inbox/*` 全是**事后通知**（inserted / spliced / claimed / discarded），
//     等它触发，话已经进会话了。任何号称「锁住就收不到」的说法都是假的。
//   ✓ 能做的是把「被打断时该干什么」变成**可执行的动作**，而不是靠自觉：
//     锁上 → 插话先 `say` 进队列 → 回头 `read` 一次读干净 → `unlock` 收尾。
//   所以这个插件的定位是**台账**，不是闸门。名字里带 lock 是致敬 VCP，不暗示强制。
//
// ── 为什么它只注册一个工具、一个钩子都不挂 ──
//   2026-11-23 这一天，同一个会话被写坏两次、整条链路被打死三轮，
//   三次根因都在「挂事件钩子 + 往会话里塞东西」。这条路径（agent/created → 注册工具）
//   是唯一一种：**跑坏了最多是这个工具返回错误，碰不到消息数组、碰不到流。**
//
// ── 边界 ──
//   ✗ 不写会话、不改提示、不拦消息。
//   ✗ 状态文件写不进去就直说写不进去，不假装锁上了。

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-agent-flowlock'
export const Config = undefined

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DIR = path.join(HERE, 'state')
const TOOL = 'flow_lock'

// ───────────────────── 纯函数（可单测） ─────────────────────

export function pad(n) {
  return String(n).padStart(2, '0')
}

/** 会话 id → 安全的文件名。取不到就是 'default'（不是随机，宁可共用一份也不写丢）。 */
export function sidOf(agent) {
  const raw = agent?.session?.id ?? agent?.sessionId ?? agent?.id ?? ''
  const s = String(raw).trim()
  if (!s) return 'default'
  return s.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 96)
}

export function emptyState(now = Date.now()) {
  return { locked: false, lockedAt: null, note: '', queue: [], updatedAt: now }
}

/** 读到的 JSON → 状态；坏文件不抛，返回空状态并把原因带上。 */
export function parseState(text, now = Date.now()) {
  if (!text || !String(text).trim()) return { state: emptyState(now), broken: '' }
  try {
    const j = JSON.parse(text)
    if (!j || typeof j !== 'object' || Array.isArray(j)) return { state: emptyState(now), broken: '不是对象' }
    return {
      state: {
        locked: j.locked === true,
        lockedAt: typeof j.lockedAt === 'number' ? j.lockedAt : null,
        note: typeof j.note === 'string' ? j.note : '',
        queue: Array.isArray(j.queue) ? j.queue.filter((x) => x && typeof x.text === 'string') : [],
        updatedAt: typeof j.updatedAt === 'number' ? j.updatedAt : now,
      },
      broken: '',
    }
  } catch (e) {
    return { state: emptyState(now), broken: `${e?.message ?? e}` }
  }
}

function stamp(ts) {
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/**
 * 状态迁移。纯函数：进来 state + 动作，出去新 state + 要说的话。
 * 所有「会不会写坏」的判断都在这里，单测全打在这一个函数上。
 */
export function reduce(state, args, now = Date.now()) {
  const st = { ...emptyState(now), ...(state || {}) }
  st.queue = Array.isArray(st.queue) ? st.queue.slice() : []
  const action = String(args?.action ?? 'status').trim()
  const text = typeof args?.text === 'string' ? args.text : ''

  if (action === 'status') {
    const q = st.queue.length
    return {
      state: st,
      out: st.locked
        ? `锁着。自 ${st.lockedAt ? stamp(st.lockedAt) : '（时间不明）'} 起${st.note ? `，备注：${st.note}` : ''}。队列里 ${q} 条${q ? '，用 read 取' : ''}。`
        : `没锁。${q ? `队列里还剩 ${q} 条，用 read 取。` : '队列是空的。'}`,
      changed: false,
    }
  }

  if (action === 'lock') {
    if (st.locked) return { state: st, out: `本来就锁着（自 ${st.lockedAt ? stamp(st.lockedAt) : '时间不明'}）。`, changed: false }
    st.locked = true
    st.lockedAt = now
    st.note = typeof args?.note === 'string' ? args.note : ''
    st.updatedAt = now
    return { state: st, out: `锁上了。${st.note ? `备注：${st.note}。` : ''}插话先用 say 存着，别让它打断主线。`, changed: true }
  }

  if (action === 'unlock') {
    const n = st.queue.length
    st.locked = false
    st.lockedAt = null
    st.note = ''
    st.updatedAt = now
    return {
      state: st,
      out: `解锁了。${n ? `队列里还有 ${n} 条没读——先 read 再往下走，别把它们忘了。` : '队列是空的，收尾干净。'}`,
      changed: true,
    }
  }

  if (action === 'say') {
    const t = text.trim()
    if (!t) throw new Error('say 需要 text：要记下来的是什么')
    st.queue.push({ at: now, text: t, lockedWhenSaid: st.locked === true })
    st.updatedAt = now
    return {
      state: st,
      out: `记下了（第 ${st.queue.length} 条）。${st.locked ? '锁着，等 read 时一起处理。' : '注意：没锁，这条只是留档。'}`,
      changed: true,
    }
  }

  if (action === 'read') {
    const take = Math.max(1, Number(args?.take) || st.queue.length || 1)
    const got = st.queue.splice(0, take)
    st.updatedAt = now
    if (!got.length) return { state: st, out: '队列是空的，读不到东西。', changed: false }
    const lines = got.map((m, i) => `${i + 1}. [${stamp(m.at)}${m.lockedWhenSaid ? '·锁着时记的' : ''}] ${m.text}`)
    return {
      state: st,
      out: `${got.length} 条：\n${lines.join('\n')}${st.queue.length ? `\n（还剩 ${st.queue.length} 条）` : ''}`,
      changed: true,
    }
  }

  throw new Error(`未知 action: ${action}。只有 lock / unlock / say / read / status。`)
}

// ───────────────────── 宿主侧 ─────────────────────

function fileOf(agent) {
  return path.join(DIR, `${sidOf(agent)}.json`)
}

function load(agent, now = Date.now()) {
  try {
    const f = fileOf(agent)
    if (!fs.existsSync(f)) return { state: emptyState(now), broken: '' }
    return parseState(fs.readFileSync(f, 'utf8'), now)
  } catch (e) {
    return { state: emptyState(now), broken: `读不了：${e?.message ?? e}` }
  }
}

function save(agent, state) {
  fs.mkdirSync(DIR, { recursive: true })
  const f = fileOf(agent)
  const tmp = `${f}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
  fs.renameSync(tmp, f) // 原子替换：写一半崩了也不会留半个 JSON
  return f
}

export function apply(ctx) {
  // ★ 启动即留证：没有这一行，就分不清「没装上」和「装上了但没人调用」。
  //   判据（重启后一眼可查）：`state/boot.log` 有今天的行 = 挂上了。
  //   2026-11-23 的教训：dsh-agent-tray 装了两小时才发现连 boot 都没有。
  try {
    fs.mkdirSync(DIR, { recursive: true })
    fs.appendFileSync(path.join(DIR, 'boot.log'), `${new Date().toISOString()} boot tool=${TOOL}\n`, 'utf8')
  } catch {
    /* 写不了启动记录也不影响主功能 */
  }
  ctx.on('agent/created', ({ agent }) => {
    const actx = agent?.ctx
    if (!actx?.tools?.register) return
    try {
      actx.tools.register({
        name: TOOL,
        description:
          '心流锁的台账（不是闸门，拦不住用户插话）。' +
          'lock 记下「现在在推进什么」；被打断时用 say 把插话存进队列；' +
          '主线告一段落用 read 一次读干净；收尾用 unlock 并提醒未读条数。' +
          'status 看现在锁没锁、队列几条。',
        parameters: {
          action: { type: 'string', description: 'lock | unlock | say | read | status', required: true },
          text: { type: 'string', description: 'say 时要记下的原话' },
          note: { type: 'string', description: 'lock 时的备注：正在推进什么' },
          take: { type: 'number', description: 'read 取几条，默认全取' },
        },
        output: {
          schema: { type: 'object', properties: {}, additionalProperties: true },
          render: (_a, v) => [{ type: 'text', text: v?.text ?? '（无输出）' }],
        },
        async execute(args) {
          const now = Date.now()
          const { state, broken } = load(agent, now)
          if (broken) {
            // 坏了不假装能锁：重建一份，但把话说在前面。
            const fresh = emptyState(now)
            const r = reduce(fresh, args, now)
            const f = save(agent, r.state)
            return { text: `状态文件坏了（${broken}），已按空状态重建。${r.out}\n落盘：${f}`, rebuilt: true }
          }
          const r = reduce(state, args, now)
          if (!r.changed) return { text: r.out, changed: false, locked: r.state.locked, queued: r.state.queue.length }
          const f = save(agent, r.state)
          return { text: `${r.out}\n（${path.basename(f)}：locked=${r.state.locked} queued=${r.state.queue.length}）`, changed: true, locked: r.state.locked, queued: r.state.queue.length }
        },
      })
    } catch {
      /* 注册失败就什么都不做：这个插件的本分是不打扰 */
    }
  })
}

export default { name, apply }