/**
 * dsh-agent-lean · 折叠保护区
 *
 * 第二阶段（agent/pre-step 折叠历史）还没写，但「哪些东西不许折」必须先定下来。
 * 抄自 billion-context-dsh 的硬拒绝清单，它踩过的三个坑都在这：
 *
 *   1. 活动用户回合 —— 压掉正在回答的那条提问，模型会答到上一件事上去。
 *   2. 注入文件的当前副本 —— AGENTS.md / SELF.md 这类策略文件被宿主每轮重贴；
 *      压掉当前副本，宿主立刻重贴一份，于是「压 → 重贴 → 再压」死循环。
 *   3. 当前 skill 目录 —— 它靠 digest 判定要不要重发，感知不到「可见副本已被折叠」，
 *      压掉之后永不重发，模型永久失去 skill 发现能力。
 *
 * 这里的判定故意写得很宽松：字段缺失一律当作「不可折叠」，宁可少折一次。
 * 接真实会话事件时，按宿主实际的 shape 补字段即可，判定顺序不用改。
 */

export const FOLD_BLOCK = {
  ACTIVE_USER: 'active_user',
  NOT_CURRENT_COPY: 'injected_not_current',
  SKILL_CATALOG: 'skill_catalog',
  INJECTED: 'injected',
}

/** 人话版，用于日志与自检输出 */
export const FOLD_BLOCK_REASON = {
  [FOLD_BLOCK.ACTIVE_USER]: '活动用户回合：正在回答的提问不能离开视野',
  [FOLD_BLOCK.SKILL_CATALOG]: '当前 skill 目录：压掉后宿主不会重发，模型永久丢失发现能力',
  [FOLD_BLOCK.INJECTED]: '注入内容的当前副本：压掉会触发重复注入死循环',
  [FOLD_BLOCK.NOT_CURRENT_COPY]: '注入内容（判定不确定，按不可折叠处理）',
}

/**
 * 判断一条会话事件能不能折叠。
 * @param {object} entry 会话事件（宽松形状）
 * @param {object} [ctx]  { activeSeq: 当前活动用户回合的 seq }
 * @returns {null | string}  null = 可折叠；否则返回 FOLD_BLOCK 里的原因码
 */
export function foldBlockReason(entry, ctx) {
  if (!entry || typeof entry !== 'object') return FOLD_BLOCK.INJECTED

  const text = typeof entry.text === 'string' ? entry.text : ''
  const source = entry.source && typeof entry.source === 'object' ? entry.source : null
  const injected =
    entry.injected === true ||
    (source && (source.kind === 'injection' || source.injected === true)) ||
    (Array.isArray(source && source.changes) && source.changes.length > 0)

  // 1. 活动用户回合
  const activeSeq = ctx && typeof ctx.activeSeq === 'number' ? ctx.activeSeq : undefined
  if (entry.role === 'user' && activeSeq !== undefined && entry.seq === activeSeq) {
    return FOLD_BLOCK.ACTIVE_USER
  }

  // 2. skill 目录（可能在注入内容里，也可能作为普通工具结果出现）
  if (text.includes('<available_skills>')) return FOLD_BLOCK.SKILL_CATALOG

  // 3. 注入内容
  if (injected) return FOLD_BLOCK.INJECTED

  return null
}

/**
 * 给一批事件分类，验证「保护区」真的生效。
 * @param {Array<object>} events
 * @param {object} [ctx]
 * @returns {{ foldable: number[], blocked: Array<{seq:number|undefined, reason:string}>, unknown: number }}
 */
export function foldPlan(events, ctx) {
  const list = Array.isArray(events) ? events : []
  const foldable = []
  const blocked = []
  let unknown = 0
  for (const e of list) {
    const reason = foldBlockReason(e, ctx)
    const seq = e && typeof e.seq === 'number' ? e.seq : undefined
    if (reason === null) foldable.push(seq ?? -1)
    else {
      blocked.push({ seq, reason })
      if (seq === undefined) unknown += 1
    }
  }
  return { foldable, blocked, unknown }
}

/* ------------------------------------------------------------------ *
 * 第二阶段：真正的折叠（纯逻辑，可单测）
 *
 * 折叠 = 把 surface 上一段连续事件替换成一条带 seq 路牌的用户消息。
 * 这里只负责「折哪一段」，不负责 append —— IO 在 agent.js。
 * ------------------------------------------------------------------ */

export const NODE_CLASS = {
  FOLDABLE: 'foldable',
  USER: 'user',
  SKILL: 'skill',
  SYSTEM: 'system',
}

/** 取事件里所有文本块的正文（纯函数，容忍坏形状）。 */
function eventText(event) {
  const d = (event && event.data) || {}
  const content = Array.isArray(d.content) ? d.content : Array.isArray(d.message && d.message.content) ? d.message.content : []
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

/**
 * 一个 surface 节点能不能折。
 *
 * 与第一阶段的 foldBlockReason 不同：这里区分「当前副本」和「历史副本」。
 * 旧的 runtime-context / time-context 注入是历史快照，折掉不会触发宿主重贴；
 * 真实用户消息和 skill 目录永远保留。
 *
 * @param {object} event 会话事件（type + data）
 * @returns {string} NODE_CLASS 之一
 */
export function classifyNode(event) {
  if (!event || typeof event !== 'object') return NODE_CLASS.SYSTEM
  const type = event.type
  if (type === 'system/message') return NODE_CLASS.SYSTEM
  if (type === 'assistant/message' || type === 'tool/result') return NODE_CLASS.FOLDABLE
  if (type !== 'user/message') return NODE_CLASS.SYSTEM

  const d = event.data || {}
  const src = d && typeof d.source === 'object' ? d.source : {}
  const kind = String(src.kind || '')
  const text = eventText(event)

  // 真实用户的话一条不动
  if (kind === 'user') return NODE_CLASS.USER
  // skill 目录靠 digest 判重发，压掉就永久丢失
  if (kind === 'skill-catalog' || text.includes('<available_skills>')) return NODE_CLASS.SKILL
  // 其余注入（runtime-context / time-context / mnemon / tool-jobs / approval…）是历史快照
  return NODE_CLASS.FOLDABLE
}

/** 数一条 assistant 消息里有几个未结算的工具调用。 */
export function toolCallCount(event) {
  const d = (event && event.data) || {}
  const msg = d.message || d
  const content = Array.isArray(msg.content) ? msg.content : []
  return content.filter((b) => b && b.type === 'tool-call').length
}

/**
 * 按 surface 顺序算每个「切点」之前还有几个未配对的工具调用。
 *
 * balances[i] 表示「在位置 i 之前切开」时挂起的工具调用数；
 * 只有 balances[i] === 0 的位置才是安全切点。
 *
 * @param {Array<object>} events 与 surface 顺序一致的事件
 * @returns {number[]} 长度 = events.length + 1
 */
export function toolBalances(events) {
  const balances = [0]
  let pending = 0
  for (const e of events) {
    if (!e) {
      balances.push(pending)
      continue
    }
    if (e.type === 'assistant/message') pending += toolCallCount(e)
    else if (e.type === 'tool/result') pending -= 1
    if (pending < 0) pending = 0 // 坏 surface：按保守处理，不作为切点优势
    balances.push(pending)
  }
  return balances
}

/**
 * 选一段可折叠的区间。
 *
 * 规则：
 *   1. surface 第 0 个节点是 system/message 时永不动它；
 *   2. 从尾部往前累加 token，保留至少 retainTokens 的「原样尾巴」；
 *   3. 切点必须工具配对平衡；
 *   4. 区间内遇到真实用户消息 / skill 目录就缩到它前面；
 *   5. 可折部分不足 minFoldTokens 就不折（避免每步都写一条路牌）。
 *
 * @param {number[]} surfaceSeqs 当前 surface 的 seq 序列（顺序即位置）
 * @param {(seq:number) => object} eventAt
 * @param {(seq:number) => number} tokenAt
 * @param {{retainTokens?:number,minFoldTokens?:number}} [opts]
 * @returns {{start:number,end:number,seqs:number[],tokens:number,count:number}|null}
 */
export function planFold(surfaceSeqs, eventAt, tokenAt, opts = {}) {
  const seqs = Array.isArray(surfaceSeqs) ? surfaceSeqs : []
  const n = seqs.length
  if (n < 3 || typeof eventAt !== 'function' || typeof tokenAt !== 'function') return null

  const retainTokens = Number.isFinite(opts.retainTokens) ? opts.retainTokens : 30000
  const minFoldTokens = Number.isFinite(opts.minFoldTokens) ? opts.minFoldTokens : 8000

  const events = seqs.map((seq) => eventAt(seq))
  const balances = toolBalances(events)

  // 跳过开头的 system 节点（以及任何不可折节点）
  let first = 0
  while (first < n && classifyNode(events[first]) !== NODE_CLASS.FOLDABLE) first += 1
  if (first >= n - 1) return null

  // 保留尾部
  let keep = n
  let acc = 0
  for (let i = n - 1; i >= first; i -= 1) {
    acc += Math.max(0, Number(tokenAt(seqs[i])) || 0)
    keep = i
    if (acc >= retainTokens) break
  }
  // 切点必须平衡；不平衡就往尾巴里多留
  while (keep > first && balances[keep] !== 0) keep -= 1
  if (keep <= first + 1) return null

  let s = first
  let e = keep - 1

  // 区间内第一个不可折节点之后的部分不能一起折
  for (let i = s; i <= e; i += 1) {
    if (classifyNode(events[i]) !== NODE_CLASS.FOLDABLE) {
      e = i - 1
      break
    }
  }
  // 收尾切点也必须平衡
  while (e > s && balances[e + 1] !== 0) e -= 1
  if (e - s < 1) return null

  let tokens = 0
  for (let i = s; i <= e; i += 1) tokens += Math.max(0, Number(tokenAt(seqs[i])) || 0)
  if (tokens < minFoldTokens) return null

  return {
    start: seqs[s],
    end: seqs[e],
    seqs: seqs.slice(s, e + 1),
    tokens,
    count: e - s + 1,
  }
}

/**
 * 折叠路牌的正文。只给指针，不塞摘要 —— 摘要只能当索引，原文永远优先。
 * @param {{start:number,end:number,count:number,tokens:number,session?:string}} plan
 * @returns {string}
 */
export function renderFoldMarker(plan) {
  const { start, end, count, tokens } = plan
  const where = plan.session ? `log:session-${plan.session}#seq=${start}` : `log:session-<会话>#seq=${start}`
  return [
    '【精简模式 · 折叠路牌】',
    `seq ${start}–${end}（共 ${count} 条事件，约 ${tokens} tokens）的原文已折叠，不在你的视野里。`,
    `原文仍在会话日志：${where} —— 需要细节时用 memq 回取，不要凭空补全。`,
    '状态卡是这之后唯一的记忆来源；下一步动手前先更新它。',
  ].join('\n')
}
