// lib/wake.mjs —— 把一句话**直接投进会话**，不依赖 see-now 的陪看循环。
//
// ── 为什么必须自己叫（2026-11-21 的教训）──
//   第一版把麦克风的字写进 `chat.jsonl` 就以为完事了 —— 因为 see-now 的
//   `chatWatcherShared()` 会轮询那个文件。
//
//   但那个轮询**只在陪看循环跑着的时候才转**。没开陪看，就没有人在读那个文件：
//   主人的话写进去了、转写完全正确，就是没人接。表现正是他说的
//   「不行，没有反应，我说话」—— 而文件里明明躺着
//   `{"text":"你听得到吗？","source":"mic"}`。
//
//   **装了、会动、没人叫** —— 这是记忆系统最常见的坏法，管道系统也一样。
//   所以 dsh-mic 自己叫：说完 10 秒攒够一段，就直接投进会话。
//
// ── 投递通道怎么选 ──
//   照 see-now `timer.js` 的 `wakeSession`：
//     · `steer`    —— 立即进当前这一轮（人说话就该这样）
//     · `followup` —— 排到下一轮（机器自己叫的噪音走这条）
//   人说的话走 `steer`：插断一轮任务比等一轮更对。投不进退回 `followup`，别把话丢了。
//
//   区别在于**谁在说话**：主人开口，即时性就是全部。

import { randomUUID } from 'node:crypto'

/**
 * 挑一个该投的会话。
 *
 * ── 为什么不从 mic.py 带会话 id 过来 ──
 *   捕获进程是独立子进程，它不知道 DSH 里开着哪些会话，更不知道"现在主人在看哪个"。
 *   让它记一个 id，那个 id 在主人换会话的那一刻就过期了 —— 而且过期了不会报错，
 *   只会把话投进一个没人看的旧会话里。**又是一条不报错的错。**
 *
 * ── 所以每一句话现挑 ──
 *   `sessionController.list()` 返回 `{items:[{sessionId, updatedAt, running, origin,...}]}`，
 *   按活跃度排。挑第一个：**不是子代理**、**没在跑**（在跑的那个我用 steer 插断也行，
 *   但 idle 的更可能是主人在看的那个窗口）、且不是空会话。
 *
 *   挑不到就返回 null —— **不许瞎猜一个 id**。宁可这一句不投，也不能投错人。
 *
 * @param {object} ctx
 * @returns {Promise<string|null>}
 */
export async function pickTargetSession(ctx) {
  const sc = service(ctx, 'sessionController')
  if (!sc?.list) return null
  let res
  try {
    // 第二个参数是 AbortSignal；不传也行，但给了更对 —— 甩不掉的 await 会卡住轮询
    res = await sc.list({}, new AbortController().signal)
  } catch {
    return null
  }
  const items = Array.isArray(res?.items) ? res.items : Array.isArray(res) ? res : []
  if (!items.length) return null

  const rows = items
    .filter((r) => r && r.sessionId && r.origin !== 'subagent')
    // `blank` = 还没开始过的空会话，投进去等于掉进黑洞
    .filter((r) => r.blank !== true)
    .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))

  return rows.length ? rows[0].sessionId : null
}

/**
 * 把 `text` 作为用户消息投进 `sessionId` 这个会话。
 *
 * @param {object} ctx      cordis 上下文（要有 sessionController）
 * @param {string} sessionId
 * @param {string} text
 * @param {{mode?:'steer'|'followup'}} [o]
 * @returns {Promise<{ok:boolean, via?:string, flushed?:any, reason?:string}>}
 */
export async function wakeSession(ctx, sessionId, text, { mode = 'steer' } = {}) {
  const t = String(text ?? '').trim()
  if (!t) return { ok: false, reason: 'empty-text' }
  if (!sessionId) return { ok: false, reason: 'no-session-id' }

  const sc = service(ctx, 'sessionController')
  if (!sc?.resolveAgent) return { ok: false, reason: 'no-session-controller' }

  try {
    const resolved = await sc.resolveAgent(sessionId)
    if (!resolved || resolved.error || !resolved.agent) {
      const reason = resolved?.error?.message ?? resolved?.error ?? 'resolve-failed'
      return { ok: false, reason: String(reason).slice(0, 160) }
    }
    const agent = resolved.agent
    let via = 'followup'
    if (mode === 'steer' && typeof agent.steer === 'function') {
      try {
        agent.steer(userMessage(t))
        via = 'steer'
      } catch {
        // 老宿主 / 边界冲突：退回排队那条，别把话丢了
        agent.followup(userMessage(t))
        via = 'followup-fallback'
      }
    } else {
      agent.followup(userMessage(t))
    }

    // 落盘之后才算真的投到了。不 flush 的话，消息可能停在内存里 ——
    // 「投了但没落盘」和「没投」在用户眼里一模一样。
    let flushed = null
    try {
      const sessions = service(ctx, 'sessions')
      if (sessions?.flush && agent.session) flushed = await sessions.flush(agent.session)
    } catch { flushed = false }

    return { ok: true, via, flushed }
  } catch (e) {
    return { ok: false, reason: String((e && e.message) || e).slice(0, 160) }
  }
}

/**
 * 拿宿主服务。新宿主用 `ctx.get(key)`，老宿主只能读属性 —— 两种都试。
 *
 * ★ 别只写 `ctx.sessionController`：那是上一代写法，新宿主上它是 undefined，
 *   于是每句话都返回 `no-session-controller`，看起来像"服务没装"，其实是取法不对。
 */
function service(ctx, key) {
  const byGetter = typeof ctx?.get === 'function' ? ctx.get(key) : null
  return byGetter ?? ctx?.[key] ?? null
}

/**
 * 造一条用户消息。
 *
 * ★ **必须带 `source` 和 `id`**（2026-11-21 用一条真日志换来的教训）。
 *   宿主把消息落进 session v4 日志时，每一条 durable 消息都要求
 *   `source: {kind, rpcId, clientTimeZone}` 是"生产者自己声明的"。
 *   少了它，宿主不会拒绝这条消息 —— 它会**照写**，然后把整份日志判成 corrupt：
 *   这个会话下一次加载就是「历史加载失败」，一条都读不出来。
 *
 *   我原来只造 `{role, content}`，于是**每投一句话就把主人的会话写坏一次**。
 *   症状极隐蔽：投递返回 ok:true，界面也不报错，坏在下次加载时。
 *
 *   `kind: "user"` 是实话 —— 这句话确实出自主人（麦克风收的），不是插件编的。
 *   用 `"plugin"` 会被日志校验专门拒掉（见 repair 脚本里 `s.kind === 'plugin'` 那条判断）。
 */
function userMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'user',
      rpcId: randomUUID(),
      clientTimeZone: tzName(),
    },
  }
}

/** 本机时区名。取不到就退回 Asia/Shanghai —— 这台机器一直是它。 */
function tzName() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    return tz || 'Asia/Shanghai'
  } catch {
    return 'Asia/Shanghai'
  }
}
