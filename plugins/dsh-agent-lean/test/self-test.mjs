/**
 * 精简模式 · 自检
 *
 * 不起 DSH、不碰 ctx，只验纯函数。跑法：
 *   node test/self-test.mjs
 *
 * 每条都配一个「反向用例」：给一个已知必须不成立的输入，看它是不是真的不成立。
 * 只验真命题的测试会给假绿 —— 2026-10-29 在 gate 上吃过一次。
 */

import assert from 'node:assert/strict'
import {
  CARD_SOURCE_LINE,
  renderCard,
  renderEmptyCard,
  renderWriteReceipt,
  normalizeState,
  stateSchema,
} from '../card.js'
import {
  foldBlockReason,
  foldPlan,
  FOLD_BLOCK,
  NODE_CLASS,
  classifyNode,
  toolBalances,
  planFold,
  renderFoldMarker,
} from '../fold.js'

const results = []
function check(name, fn) {
  try {
    fn()
    results.push(['PASS', name])
  } catch (err) {
    results.push(['FAIL', name + ' :: ' + (err && err.message ? err.message : String(err))])
  }
}

const sample = {
  goal: '把精简模式第二阶段折叠写完',
  where: 'dsh-agent-lean/agent.js',
  did: '拆出 card.js',
  next: '写 pre-step 折叠',
  traps: ['折叠后原文要能回取'],
  verified: ['agent.js:80', 'README.md#L12-L23'],
  at: '2026-10-30T22:20:00.000Z',
}

// ---- 卡片渲染 ----

check('空卡带标源行', () => {
  const text = renderEmptyCard()
  assert.ok(text.startsWith(CARD_SOURCE_LINE), '第一行必须是标源行')
  assert.ok(text.includes('不是主人的话'))
})

check('有卡带标源行且在目标之前', () => {
  const text = renderCard(sample)
  assert.ok(text.startsWith(CARD_SOURCE_LINE))
  assert.ok(text.indexOf('不是主人的话') < text.indexOf('目标：'))
})

check('verified 渲染成一行', () => {
  const text = renderCard(sample)
  assert.ok(text.includes('已核实（不必重读）：agent.js:80、README.md#L12-L23'))
})

check('反向：没有 verified 时不得出现该行', () => {
  const text = renderCard({ ...sample, verified: [] })
  assert.ok(!text.includes('已核实'), '不该空造一行')
})

check('反向：空对象按空卡处理', () => {
  assert.equal(renderCard({}), renderEmptyCard())
})

// ---- 写入回执 ----

check('回执不重印整卡', () => {
  const prev = { goal: '旧目标' }
  const next = normalizeState(sample, sample.at)
  const receipt = renderWriteReceipt(prev, next)
  assert.ok(receipt.startsWith('状态卡已更新：'))
  assert.ok(!receipt.includes('目标：'), '回执里不能出现整卡字段行')
  assert.ok(!receipt.includes(sample.goal), '回执不能复制内容')
  assert.ok(receipt.length < 120, '回执应短，实际 ' + receipt.length + ' 字')
})

check('回执报出变更字段', () => {
  const prev = { goal: sample.goal, where: '旧位置', did: '旧动作' }
  const next = normalizeState(sample, sample.at)
  const receipt = renderWriteReceipt(prev, next)
  assert.ok(receipt.includes('where'), 'where 变了要报')
  assert.ok(receipt.includes('did'), 'did 变了要报')
  assert.ok(!receipt.includes('goal'), 'goal 没变不该报')
})

// ---- 入参归一 ----

check('schema 收 verified 且 required 只有 goal', () => {
  assert.ok(stateSchema.properties.verified)
  assert.deepEqual(stateSchema.required, ['goal'])
})

check('normalizeState 缺省给空数组', () => {
  const s = normalizeState({ goal: 'x' }, 't')
  assert.deepEqual(s.traps, [])
  assert.deepEqual(s.verified, [])
})

check('清单字段累积：新写不冲掉旧的 verified', () => {
  const prev = { goal: 'a', verified: ['agent.js:1', 'card.js:2'], traps: ['坑1'] }
  const s = normalizeState({ goal: 'a', where: 'w', verified: ['fold.js:3'] }, 't', prev)
  assert.deepEqual(s.verified, ['agent.js:1', 'card.js:2', 'fold.js:3'], '旧项要保留、新项追加')
  assert.deepEqual(s.traps, ['坑1'], '没给 traps 也不能清空')
})

check('清单字段去重', () => {
  const prev = { verified: ['a:1'] }
  const s = normalizeState({ goal: 'x', verified: ['a:1', 'b:2', 'b:2'] }, 't', prev)
  assert.deepEqual(s.verified, ['a:1', 'b:2'])
})

check('覆盖字段不保留旧值', () => {
  const prev = { goal: 'old', where: '旧位置' }
  const s = normalizeState({ goal: 'new' }, 't', prev)
  assert.equal(s.where, undefined, 'where 没给就是没写')
})

check('清单字段有上限：超了丢最旧的', () => {
  const prev = { verified: Array.from({ length: 20 }, (_, i) => 'old' + i) }
  const s = normalizeState({ goal: 'x', verified: ['newest'] }, 't', prev)
  assert.equal(s.verified.length, 12, 'verified 应被截到 12 条，实际 ' + s.verified.length)
  assert.equal(s.verified[s.verified.length - 1], 'newest', '最新的必须留下')
  assert.ok(!s.verified.includes('old0'), '最旧的应被丢掉')
})

check('反向：上限不误伤，未超限时必须全留', () => {
  const prev = { verified: ['a:1', 'b:2'] }
  const s = normalizeState({ goal: 'x', verified: ['c:3'] }, 't', prev)
  assert.deepEqual(s.verified, ['a:1', 'b:2', 'c:3'], '没超限不该丢任何一条')
})

check('卡渲染体积有界：塞 50 条 verified 也不膨胀', () => {
  const fat = {
    goal: 'g',
    verified: Array.from({ length: 50 }, (_, i) => 'file' + i + '.js:1'),
    traps: Array.from({ length: 20 }, (_, i) => '坑' + i),
    at: 't',
  }
  const merged = normalizeState({ goal: 'g', verified: fat.verified, traps: fat.traps }, 't')
  const text = renderCard(merged)
  assert.ok(merged.verified.length <= 12 && merged.traps.length <= 8, '入参再多也要被裁')
  assert.ok(text.length < 900, '卡应保持紧凑，实际 ' + text.length + ' 字')
})

// ---- 折叠提示（把「刚折过」推进视野）----

check('给了 seq 区间就渲染折叠提示', () => {
  const s = normalizeState({ goal: 'g', foldedFrom: 12, foldedTo: 87 }, 't')
  const text = renderCard(s)
  assert.ok(text.includes('最近折叠：seq 12–87'), '应渲染区间：' + text)
  assert.ok(text.includes('要翻就翻'), '应提示原文可回取')
})

check('反向：只给一半不渲染（不猜）', () => {
  const s = normalizeState({ goal: 'g', foldedFrom: 12 }, 't')
  assert.ok(!s.folded, '只有起点不能算折叠区间')
  assert.ok(!renderCard(s).includes('最近折叠'), '半个区间不得渲染')
})

check('反向：区间反了也不渲染', () => {
  const s = normalizeState({ goal: 'g', foldedFrom: 87, foldedTo: 12 }, 't')
  assert.ok(!s.folded, 'start>end 不成立，应丢弃')
})

check('折叠提示会在后续写卡中保留（除非给新区间）', () => {
  const prev = { goal: 'a', folded: { start: 12, end: 87 } }
  const keep = normalizeState({ goal: 'a', where: 'w' }, 't', prev)
  assert.deepEqual(keep.folded, { start: 12, end: 87 }, '没给新区间就保住旧的')
  const replaced = normalizeState({ goal: 'a', foldedFrom: 90, foldedTo: 120 }, 't', prev)
  assert.equal(replaced.folded.start, 90, '给了新区间就换')
})

check('折叠提示带上会话号', () => {
  const s = normalizeState(
    { goal: 'g', foldedFrom: 12, foldedTo: 87, foldedSession: 'session-abc' },
    't',
  )
  assert.ok(renderCard(s).includes('会话 session-abc'))
})

check('did 的说明要求带证据形态', () => {
  const d = stateSchema.properties.did.description
  assert.ok(d.includes('证据'), 'did 的 description 要写明证据要求')
  assert.ok(d.includes('未验证'), '要给「未验证」留一个诚实的出口')
})

// ---- 折叠保护区 ----

check('活动用户回合受保护', () => {
  const reason = foldBlockReason({ role: 'user', seq: 7, text: '开始吧' }, { activeSeq: 7 })
  assert.equal(reason, FOLD_BLOCK.ACTIVE_USER)
})

check('反向：非活动用户回合可折叠', () => {
  const reason = foldBlockReason({ role: 'user', seq: 3, text: '早先的提问' }, { activeSeq: 7 })
  assert.equal(reason, null)
})

check('反向：不给 activeSeq 时用户回合不再被误判为活动', () => {
  const reason = foldBlockReason({ role: 'user', seq: 7, text: '开始吧' })
  assert.equal(reason, null, '没有活动 seq 就没有「活动回合」这回事')
})

check('注入内容受保护', () => {
  const reason = foldBlockReason({ role: 'user', seq: 2, text: 'AGENTS.md', injected: true })
  assert.equal(reason, FOLD_BLOCK.INJECTED)
  const bySource = foldBlockReason({ role: 'user', seq: 2, text: 'x', source: { kind: 'injection' } })
  assert.equal(bySource, FOLD_BLOCK.INJECTED)
})

check('skill 目录受保护', () => {
  const reason = foldBlockReason({ role: 'user', seq: 5, text: '<available_skills>…</available_skills>' })
  assert.equal(reason, FOLD_BLOCK.SKILL_CATALOG)
})

check('普通助手消息可折叠', () => {
  const reason = foldBlockReason({ role: 'assistant', seq: 6, text: '干完了' })
  assert.equal(reason, null)
})

check('foldPlan 分类计数正确', () => {
  const events = [
    { role: 'user', seq: 1, text: 'a' },
    { role: 'assistant', seq: 2, text: 'b' },
    { role: 'user', seq: 3, text: 'c' },
    { role: 'user', seq: 4, text: 'AGENTS', injected: true },
  ]
  const plan = foldPlan(events, { activeSeq: 3 })
  assert.deepEqual(plan.foldable, [1, 2])
  assert.deepEqual(plan.blocked.map((b) => b.seq), [3, 4])
  assert.equal(plan.unknown, 0)
})

// ---- 第二阶段：折叠计划（真折叠） ----

const mk = (seq, type, data) => ({ seq, type, data })
const userMsg = (seq, kind = 'user', text = 'x') =>
  mk(seq, 'user/message', { role: 'user', source: { kind }, content: [{ type: 'text', text }] })
const rt = (seq) => userMsg(seq, 'runtime-context', 'Current runtime context...')
const asst = (seq, calls) =>
  mk(seq, 'assistant/message', {
    message: {
      role: 'assistant',
      content: calls ? Array.from({ length: calls }, () => ({ type: 'tool-call' })) : [{ type: 'text', text: 'ok' }],
    },
  })
const tool = (seq) => mk(seq, 'tool/result', { message: { role: 'tool', content: [{ type: 'text', text: 'out' }] } })
const sys = (seq) => mk(seq, 'system/message', {})

check('分类：真实用户消息永不折', () => {
  assert.equal(classifyNode(userMsg(1, 'user', '帮我把这个装好')), NODE_CLASS.USER)
})

check('分类：skill 目录永不折', () => {
  assert.equal(classifyNode(userMsg(1, 'skill-catalog', '<available_skills>…')), NODE_CLASS.SKILL)
  assert.equal(classifyNode(userMsg(1, 'runtime-context', '<available_skills>…')), NODE_CLASS.SKILL)
})

check('分类：旧的 runtime-context 注入可折', () => {
  assert.equal(classifyNode(rt(1)), NODE_CLASS.FOLDABLE)
})

check('分类：工具结果与助手正文可折', () => {
  assert.equal(classifyNode(asst(1, 0)), NODE_CLASS.FOLDABLE)
  assert.equal(classifyNode(tool(1)), NODE_CLASS.FOLDABLE)
})

check('分类：system 节点不动', () => {
  assert.equal(classifyNode(sys(1)), NODE_CLASS.SYSTEM)
})

check('工具配对平衡：assistant(2 call) + 2 个 result 后回到 0', () => {
  const b = toolBalances([asst(1, 2), tool(2), tool(3), asst(4, 0)])
  assert.deepEqual(b, [0, 2, 1, 0, 0])
})

check('planFold：保留尾巴、折中间一段', () => {
  const events = new Map([
    [1, sys(1)],
    [2, userMsg(2, 'user', 'go')],
    [3, rt(3)],
    [4, asst(4, 1)],
    [5, tool(5)],
    [6, rt(6)],
    [7, asst(7, 0)],
    [8, rt(8)],
    [9, asst(9, 0)],
    [10, rt(10)],
  ])
  const tokens = new Map([[1, 100], [2, 500], [3, 1000], [4, 200], [5, 3000], [6, 1000], [7, 100], [8, 1000], [9, 100], [10, 1000]])
  const plan = planFold([...events.keys()], (s) => events.get(s), (s) => tokens.get(s), {
    retainTokens: 2500,
    minFoldTokens: 1000,
  })
  assert.ok(plan, '应该能折')
  assert.equal(plan.start, 3)
  // 尾巴从 seq 6 起保留（seq6..10 共 3200 tokens，>= retain 2500），所以区间到 seq5 为止
  assert.equal(plan.end, 5)
  assert.equal(plan.count, 3)
  assert.ok(plan.tokens >= 4200)
})

check('planFold 反向：真实用户消息所在位置不折', () => {
  const events = new Map([
    [1, sys(1)],
    [2, rt(2)],
    [3, asst(3, 1)],
    [4, tool(4)],
    [5, userMsg(5, 'user', '真实的用户话')],
    [6, rt(6)],
    [7, asst(7, 0)],
    [8, rt(8)],
  ])
  const tokens = new Map([[1, 10], [2, 1000], [3, 100], [4, 1000], [5, 500], [6, 1000], [7, 100], [8, 1000]])
  const plan = planFold([...events.keys()], (s) => events.get(s), (s) => tokens.get(s), {
    retainTokens: 1500,
    minFoldTokens: 100,
  })
  assert.ok(plan, '应该能折前半段')
  assert.ok(plan.end < 5, '不能把真实用户消息折进去：' + JSON.stringify(plan))
  assert.ok(!plan.seqs.includes(5), '区间里出现了用户消息 seq')
})

check('planFold 反向：可折部分太小就不折', () => {
  const events = new Map([
    [1, sys(1)],
    [2, rt(2)],
    [3, asst(3, 0)],
    [4, rt(4)],
    [5, asst(5, 0)],
    [6, rt(6)],
  ])
  const tokens = new Map([[1, 10], [2, 10], [3, 10], [4, 10], [5, 10], [6, 10]])
  const plan = planFold([...events.keys()], (s) => events.get(s), (s) => tokens.get(s), {
    retainTokens: 0,
    minFoldTokens: 1000,
  })
  assert.equal(plan, null)
})

check('planFold 反向：工具调用未配对处不切', () => {
  const events = new Map([
    [1, sys(1)],
    [2, rt(2)],
    [3, asst(3, 1)],
    [4, rt(4)],
    [5, asst(5, 1)],
    [6, tool(6)],
  ])
  const tokens = new Map([[1, 10], [2, 100], [3, 100], [4, 100], [5, 100], [6, 100]])
  const plan = planFold([...events.keys()], (s) => events.get(s), (s) => tokens.get(s), {
    retainTokens: 0,
    minFoldTokens: 0,
  })
  assert.equal(plan, null, '切点会劈开工具调用，必须返回 null')
})

check('路牌带 seq 区间和回取指针', () => {
  const text = renderFoldMarker({ start: 41, end: 120, count: 12, tokens: 3456, session: 'session-abc' })
  assert.ok(text.includes('seq 41–120'))
  assert.ok(text.includes('log:session-session-abc#seq=41'))
  assert.ok(text.includes('不要凭空补全'))
})

// ---- 汇总 ----

const failed = results.filter((r) => r[0] === 'FAIL')
for (const [status, name] of results) console.log(status + '  ' + name)
console.log('')
console.log(failed.length ? `✗ ${failed.length} 条失败 / 共 ${results.length} 条` : `✓ 全部通过（${results.length} 条）`)
process.exit(failed.length ? 1 : 0)
