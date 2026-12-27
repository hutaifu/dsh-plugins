/**
 * 精简模式 · 宿主模拟
 *
 * 造一个最小的假 ctx，把 agent.js 真的 apply 一遍、真的调工具，
 * 验「重启之后新代码该有的行为」，而不只是「文件里写了什么」。
 *
 * 跑法：node test/host-sim.mjs
 */

import assert from 'node:assert/strict'

const registrations = new Map()
const handlers = new Map()
const contexts = []

const fakeSystemPrompt = {
  context(entry) {
    contexts.push(entry)
    return () => {}
  },
}

const fakeCtx = {
  tools: {
    register(def) {
      if (!def || !def.name) throw new Error('工具必须有 name')
      registrations.set(def.name, def)
    },
  },
  on(event, fn) {
    handlers.set(event, fn)
  },
  inject(names, fn) {
    fn({ systemPrompt: fakeSystemPrompt })
  },
  logger: { warn() {} },
  console,
}

const mod = await import('../agent.js')
mod.default.apply(fakeCtx)

const results = []
function check(name, fn) {
  try {
    fn()
    results.push(['PASS', name])
  } catch (err) {
    results.push(['FAIL', name + ' :: ' + (err && err.message ? err.message : String(err))])
  }
}
async function checkAsync(name, fn) {
  try {
    await fn()
    results.push(['PASS', name])
  } catch (err) {
    results.push(['FAIL', name + ' :: ' + (err && err.message ? err.message : String(err))])
  }
}

const agentRef = { agent: { id: 'S1' } }
const setTool = registrations.get('lean_state_set')
const getTool = registrations.get('lean_state_get')

check('两个工具都注册上了', () => {
  assert.ok(setTool, 'lean_state_set 没注册')
  assert.ok(getTool, 'lean_state_get 没注册')
})

check('set 的入参 schema 收了 verified', () => {
  assert.ok(setTool.parameters.properties.verified)
})

await checkAsync('第一次写入：回执短、不含正文', async () => {
  const r = await setTool.execute(
    {
      goal: '验证精简模式新代码',
      where: 'host-sim',
      did: '起假宿主',
      next: '写断言',
      verified: ['agent.js:1'],
    },
    agentRef,
  )
  assert.equal(r.ok, true)
  assert.ok(r.delta.startsWith('状态卡已更新：'), '回执格式不对：' + r.delta)
  assert.ok(!r.delta.includes('验证精简模式新代码'), '回执不能复制内容')
  assert.ok(r.delta.length < 120, '回执过长：' + r.delta.length)
})

await checkAsync('重复写同样内容报「内容未变」', async () => {
  const r = await setTool.execute({ goal: '验证精简模式新代码', where: 'host-sim' }, agentRef)
  assert.ok(r.delta.includes('内容未变') || r.delta.includes('已写'), '回执异常：' + r.delta)
})

await checkAsync('读回的卡有标源行与 verified', async () => {
  const g = await getTool.execute({}, agentRef)
  assert.ok(g.card.startsWith('【精简模式 · 状态卡】'), '卡头不对')
  assert.ok(g.card.includes('不是主人的话'), '缺少标源行')
  assert.ok(g.card.includes('已核实（不必重读）：agent.js:1'), 'verified 没渲染')
})

await checkAsync('每步注入拿到了活的卡，且随写入更新', async () => {
  const created = handlers.get('agent/created')
  assert.ok(created, '没注册 agent/created')
  created.call(fakeCtx, agentRef)
  assert.equal(contexts.length, 1, 'systemPrompt.context 没被调用')
  const before = contexts[0].text()
  assert.ok(before.includes('host-sim'), '注入的卡没内容')

  await setTool.execute({ goal: '目标变了', where: 'host-sim-2' }, agentRef)
  const after = contexts[0].text()
  assert.ok(after.includes('目标变了'), '注入没跟着更新，说明拿到了快照而不是活引用')
  assert.ok(!after.includes('验证精简模式新代码'), '旧目标还残留')
})

/* ------------------------------------------------------------------ *
 * 折叠路径：给假 ctx 挂 session + tokenMeter，真跑 pre-step
 * ------------------------------------------------------------------ */

function mkEvents() {
  const mk = (seq, type, data) => ({ seq, type, data })
  const userMsg = (seq, kind, text) => mk(seq, 'user/message', { role: 'user', source: { kind }, content: [{ type: 'text', text }] })
  const asst = (seq) => mk(seq, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: '干了点活 '.repeat(40) }] } })
  return [
    mk(1, 'system/message', {}),
    userMsg(2, 'user', '主人最早的问题'),
    userMsg(3, 'runtime-context', '旧的运行上下文快照 '.repeat(80)),
    asst(4),
    mk(5, 'tool/result', { message: { role: 'tool', source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'text', text: '一大段工具输出 '.repeat(80) }] } }),
    userMsg(6, 'runtime-context', '又一个运行上下文快照 '.repeat(80)),
    asst(7),
    userMsg(8, 'user', '还没好吗'),
    userMsg(9, 'runtime-context', '最新的运行上下文 '.repeat(80)),
    asst(10),
  ]
}
const NODE_TOKENS = { 1: 100, 2: 300, 3: 8000, 4: 8000, 5: 8000, 6: 8000, 7: 8000, 8: 300, 9: 8000, 10: 8000 }

const appends = []
function makeFoldCtx(events, totalTokens) {
  const bySeq = new Map(events.map((e) => [e.seq, e]))
  const session = {
    id: 'session-fake-1',
    surface: { nodes: events.map((e) => e.seq), replaceGeneration: 0 },
    eventAt: (seq) => bySeq.get(seq),
    append(type, data, opts) {
      appends.push({ type, data, opts })
      if (opts && opts.surfaceOp) {
        // 模拟 replace：从 surface 里摘掉区间、挂上新节点
        const { startSeq, endSeq } = opts.surfaceOp
        session.surface.nodes = session.surface.nodes.filter((s) => s < startSeq || s > endSeq)
        session.surface.nodes.push(100)
        bySeq.set(100, { seq: 100, type, data })
        session.surface.replaceGeneration += 1
      }
      return { seq: 100, type, data }
    },
  }
  const ctx2 = {
    tools: { register(def) { registrations.set(def.name, def) } },
    on(ev, fn) { handlers.set(ev, fn) },
    inject() {},
    logger: { warn() {} },
    get(name) {
      if (name === 'tokenMeter') return {
        measure() {
          return {
            totalTokens,
            nodes: session.surface.nodes.map((seq) => ({ seq, tokens: NODE_TOKENS[seq] != null ? NODE_TOKENS[seq] : 4200 })),
          }
        },
      }
      return null
    },
  }
  return { ctx2, session }
}

const preStep = handlers.get('agent/pre-step')
check('pre-step 折叠钩子注册上了', () => {
  assert.ok(preStep, 'agent/pre-step 没注册')
})

// 重新 apply 一次，拿到绑定了新 ctx 的 pre-step（闭包里 ctx 是 apply 时的）
function freshPre(ctx2) {
  mod.default.apply(ctx2)
  return handlers.get('agent/pre-step')
}

await checkAsync('水位未到：不动 surface', async () => {
  const { ctx2, session } = makeFoldCtx(mkEvents(), 10000)
  appends.length = 0
  await freshPre(ctx2).call(ctx2, { agent: { id: 'S2', session }, signal: { aborted: false } }, async () => 'ok')
  assert.equal(appends.length, 0, '水位低不该折叠')
})

await checkAsync('水位到：真的 append 了带区间的路牌，且区间不含用户消息', async () => {
  const { ctx2, session } = makeFoldCtx(mkEvents(), 30000)
  appends.length = 0
  await freshPre(ctx2).call(ctx2, { agent: { id: 'S3', session }, signal: { aborted: false } }, async () => 'ok')
  assert.equal(appends.length, 1, '应该恰好折一次，实际 ' + appends.length)
  const { type, data, opts } = appends[0]
  assert.equal(type, 'user/message')
  assert.ok(opts && opts.surfaceOp && opts.surfaceOp.op === 'replace', '缺 surfaceOp replace')
  const text = data.content[0].text
  assert.ok(text.includes('【精简模式 · 折叠路牌】'), '路牌头不对：' + text.slice(0, 60))
  assert.ok(text.includes('log:session-'), '路牌缺回取指针')
  const { startSeq, endSeq } = opts.surfaceOp
  assert.ok(!(startSeq <= 2 && 2 <= endSeq), '折掉真实用户消息 seq2！区间 ' + startSeq + '–' + endSeq)
  assert.ok(!(startSeq <= 8 && 8 <= endSeq), '折掉真实用户消息 seq8！区间 ' + startSeq + '–' + endSeq)
})

await checkAsync('反向尺子：surface 全程是保护区，不得折（尺子必须响）', async () => {
  const events = mkEvents()
  const poisoned = events.map((e) => (e.seq >= 2
    ? { seq: e.seq, type: 'user/message', data: { role: 'user', source: { kind: 'skill-catalog' }, content: [{ type: 'text', text: '<available_skills>x</available_skills>' }] } }
    : e))
  const { ctx2, session } = makeFoldCtx(poisoned, 60000)
  appends.length = 0
  await freshPre(ctx2).call(ctx2, { agent: { id: 'S4', session }, signal: { aborted: false } }, async () => 'ok')
  assert.equal(appends.length, 0, '全程保护区却折了 —— 尺子没响')
})

await checkAsync('tokenMeter 拿不到：静默跳过并透传 next', async () => {
  const { ctx2, session } = makeFoldCtx(mkEvents(), 60000)
  ctx2.get = () => null
  appends.length = 0
  const r = await freshPre(ctx2).call(ctx2, { agent: { id: 'S5', session }, signal: { aborted: false } }, async () => 'ok')
  assert.equal(appends.length, 0)
  assert.equal(r, 'ok', 'pre-step 必须透传 next 的返回值')
})

await checkAsync('折叠后，该会话状态卡带上了折叠区间', async () => {
  const { ctx2, session } = makeFoldCtx(mkEvents(), 30000)
  appends.length = 0
  const agent3 = { id: 'S7' }
  await freshPre(ctx2).call(ctx2, { agent: { id: 'S7', session }, signal: { aborted: false } }, async () => 'ok')
  await setTool.execute({ goal: '检查折叠字段保留' }, { agent: agent3 })
  const card = (await getTool.execute({}, { agent: agent3 })).card
  assert.ok(card.includes('最近折叠：seq'), '写卡后应保留折叠区间：' + card.slice(0, 120))
})

const failed = results.filter((r) => r[0] === 'FAIL')
for (const [s, n] of results) console.log(s + '  ' + n)
console.log('')
console.log(failed.length ? `✗ ${failed.length} 条失败` : `✓ 宿主模拟 ${results.length} 条全过`)
process.exit(failed.length ? 1 : 0)
