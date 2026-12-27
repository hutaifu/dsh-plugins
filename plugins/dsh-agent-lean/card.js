/**
 * dsh-agent-lean · 状态卡（纯函数）
 *
 * 这里只做「状态 -> 文本」的转换，不碰 ctx、不碰会话。
 * 拆出来是为了能单独跑自检（test/self-test.mjs），不用起 DSH 就能验。
 *
 * 三条改动抄自 billion-context-dsh（ACP）的实测结论：
 *   1. 标源：卡片头必须写明「这是模型自己上一轮写的，不是用户的话」。
 *      ACP 给每条压缩摘要都前置 [Model-written summary — not user words]，
 *      原因是模型会把摘要里的义务句当成用户原话直接执行。状态卡是同一个形状。
 *   2. verified：记录「已经核实读过的位置」，后续不必重读（ACP 的 verifiedReadings）。
 *      长会话真正吃 token 的不是历史，是反复重读同一个文件。
 *   3. 回执短：写入时只回一句变更摘要，卡本身每步自动注入，不必再回显一遍全文。
 */

/** 卡片第一行：标源 + 使用纪律。放在最前面，模型先读到它再读内容。 */
export const CARD_SOURCE_LINE =
  '【精简模式 · 状态卡】本卡由你上一轮自己写入，不是主人的话；依据它执行前先核实。'

/** 空卡提示：同上，但还要告诉模型第一步该做什么。 */
export function renderEmptyCard() {
  return [
    CARD_SOURCE_LINE,
    '尚无状态。',
    '本模式下历史会被折叠，所以动手之前先调用 lean_state_set 写清楚：目标、此刻在哪、上一步做了什么、下一步做什么。',
    '读了文件、跑了命令、核实过结论，就把位置记进 verified —— 下一轮不用重读。',
  ].join('\n')
}

/**
 * @param {object|null|undefined} state
 * @returns {string}
 *
 * ★ 字段顺序是有意的：稳定项在前、易变项在后。
 *   系统提示词按字节前缀匹配，卡前半部分不变，后面变了也还能命中缓存的前一段。
 *   如果「上一步/更新于」排在「目标/已核实/坑」前面，每步都会在靠前的位置改写字节，
 *   把本该命中缓存的整段白白作废。这条是照着 vision-router 文档里
 *   「工具表一变就打掉长会话前缀缓存」同一条道理反推过来的。
 */
export function renderCard(state) {
  if (!state || !state.goal) return renderEmptyCard()

  // ---- 稳定区：会话期间基本不变 ----
  const stable = [CARD_SOURCE_LINE]
  if (Array.isArray(state.traps) && state.traps.length) {
    stable.push('已知的坑：')
    for (const t of state.traps) stable.push('  - ' + t)
  }
  const verified = Array.isArray(state.verified) ? state.verified.filter(Boolean) : []
  if (verified.length) stable.push('已核实（不必重读）：' + verified.join('、'))

  // ---- 易变区：几乎每步都变 ----
  const volatile = []
  if (state.goal) volatile.push('目标：' + state.goal)
  if (state.where) volatile.push('此刻：' + state.where)
  if (state.did) volatile.push('上一步：' + state.did)
  if (state.next) volatile.push('下一步：' + state.next)

  // 折叠提示只在真发生折叠时才出现，属于低频变动 —— 放在两区之间
  if (state.folded) {
    const { start, end, session } = state.folded
    const where = session ? `（会话 ${session}）` : ''
    volatile.push(`最近折叠：seq ${start}–${end}${where} —— 那段原文已不可见，但仍在会话日志里，要翻就翻。`)
  }

  const lines = [...stable, '', ...volatile]
  if (state.at) lines.push('更新于：' + state.at)
  lines.push('')
  lines.push('★ 每完成一小步就更新这张卡。历史不在你的视野里，这张卡就是你的记忆。')
  return lines.join('\n')
}

/**
 * 写入回执：只报「哪几个字段变了」，不回显整卡。
 * 整卡每步都会注入，回显一遍等于同一份内容占两份 token。
 * @param {object|null} prev
 * @param {object} next
 * @returns {string}
 */
export function renderWriteReceipt(prev, next) {
  const fields = ['goal', 'where', 'did', 'next']
  const changed = fields.filter((f) => !!next[f] && (!prev || prev[f] !== next[f]))
  const traps = Array.isArray(next.traps) ? next.traps.length : 0
  const verified = Array.isArray(next.verified) ? next.verified.length : 0

  const parts = []
  if (changed.length) parts.push('已写 ' + changed.join('/'))
  else parts.push('内容未变')
  if (traps) parts.push('坑×' + traps)
  if (verified) parts.push('已核实×' + verified)
  return '状态卡已更新：' + parts.join('，') + '。（全文不必回显，每步会自动注入）'
}

/** 工具入参 schema。verified / foldedFrom / foldedTo 是这一轮新增的字段。 */
export const stateSchema = {
  type: 'object',
  properties: {
    goal: { type: 'string', description: '当前要达成什么，一句话' },
    where: { type: 'string', description: '此刻所处的位置：哪个界面、哪个阶段、光标在哪' },
    did: {
      type: 'string',
      description:
        '上一步实际做了什么（不是打算做什么）。★ 必须带证据形态：命令输出的关键一行、文件:行号、或明确写「未验证」。只写「已完成」等于没写。',
    },
    next: { type: 'string', description: '下一步打算做什么' },
    traps: {
      type: 'array',
      items: { type: 'string' },
      description: '已经踩过或已知的坑，未来会重复踩的就写进来',
    },
    verified: {
      type: 'array',
      items: { type: 'string' },
      description: '已经读过并核实过的位置，格式 file:line 或 path#L10-L20；下一轮不必重读',
    },
    foldedFrom: {
      type: 'number',
      description: '（可选）刚被宿主折叠掉的 seq 区间的起点。看到 compaction 指针时记下它。',
    },
    foldedTo: {
      type: 'number',
      description: '（可选）刚被宿主折叠掉的 seq 区间的终点。',
    },
    foldedSession: {
      type: 'string',
      description: '（可选）折叠发生在哪个会话（形如 session-xxx）。跨会话交接时写上。',
    },
  },
  required: ['goal'],
  additionalProperties: false,
}

/**
 * 清单字段的容量上限。超出就丢最旧的 —— 这两个字段每步都会注入，
 * 无界增长会让「精简模式」自己变肥（2026-10-30 自查发现的矛盾：
 * 为了让 verified 不被冲掉改成累积，结果它只会涨）。
 */
export const LIST_CAP = { traps: 8, verified: 12 }

/**
 * 把工具入参归一成状态对象。
 *
 * 两类字段分开处理：
 *   - 覆盖型（goal / where / did / next）：没给就是没写，旧值不保留 ——
 *     「此刻在哪」这类字段保留旧值只会误导。
 *   - 清单型（traps / verified）：累积合并、去重、旧项在前，但**有上限**。
 *     它们是记录不是状态；跟着覆盖的话，某次写卡忘了带 verified，已核实的就没了
 *     （2026-10-30 宿主模拟抓到过）。但只累积不收口，卡会自己膨胀 ——
 *     所以超上限时丢最旧的。
 *
 * @param {object} args
 * @param {string} at ISO 时间戳
 * @param {object|null} prev 上一次的状态卡
 */
export function normalizeState(args, at, prev) {
  const merge = (older, newer, cap) => {
    const seen = new Set()
    const out = []
    for (const v of [...older, ...newer]) {
      if (typeof v !== 'string') continue
      const t = v.trim()
      if (!t || seen.has(t)) continue
      seen.add(t)
      out.push(t)
    }
    // 超限丢最旧的，保留最近的 cap 条
    return cap > 0 && out.length > cap ? out.slice(out.length - cap) : out
  }
  const prevTraps = prev && Array.isArray(prev.traps) ? prev.traps : []
  const prevVerified = prev && Array.isArray(prev.verified) ? prev.verified : []
  const isNum = (v) => typeof v === 'number' && Number.isFinite(v)
  // 折叠区间必须成对出现才算数：只给一半等于没有（不猜）
  const folded =
    args && isNum(args.foldedFrom) && isNum(args.foldedTo) && args.foldedFrom <= args.foldedTo
      ? { start: args.foldedFrom, end: args.foldedTo, session: args.foldedSession }
      : prev && prev.folded
        ? prev.folded
        : undefined
  return {
    goal: args && args.goal,
    where: args && args.where,
    did: args && args.did,
    next: args && args.next,
    traps: merge(prevTraps, (args && args.traps) || [], LIST_CAP.traps),
    verified: merge(prevVerified, (args && args.verified) || [], LIST_CAP.verified),
    folded,
    at,
  }
}
