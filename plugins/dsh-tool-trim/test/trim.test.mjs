import test from 'node:test'
import assert from 'node:assert/strict'
import { loadDenyList, apply } from '../index.js'

/** 造一个满足 dsh-tools 形状的 agent.ctx.tools 桩 */
function makeTools(restrictable, opts = {}) {
  const visible = new Map([...restrictable].map(n => [n, { name: n }]))
  const calls = []
  return {
    calls,
    view() { return { visible, knownNames: new Set(restrictable), restrictableNames: new Set(restrictable) } },
    restrict(filter) {
      calls.push({ filter })
      if (opts.throw) throw new Error('restrict boom')
      for (const n of [...visible.keys()]) if (!filter.allow.includes(n)) visible.delete(n)
      return () => { calls.push({ disposed: true }) }
    },
  }
}
function makeCtx(agents, tools) {
  const handlers = {}
  const effects = []
  return {
    tools,
    agents: { list: () => agents },
    on: (e, f) => { (handlers[e] ||= []).push(f) },
    effect: (fn, label) => { const off = fn(); effects.push({ off, label }); return off },
    _handlers: handlers,
    _effects: effects,
  }
}
function fire(ctx, event, payload) { for (const h of ctx._handlers[event] || []) h(payload) }

test('loadDenyList 读到真实名单', () => {
  assert.ok(Array.isArray(loadDenyList()))
})

test('deny 名不在本 scope 时跳过（NOOP，不误裁）', () => {
  const tools = makeTools(['a', 'b', 'c'])
  const ctx = makeCtx([], tools)
  apply(ctx)
  fire(ctx, 'agent/created', { agent: { id: 'ag1', ctx: { tools } } })
  assert.equal(tools.calls.filter(c => c.filter).length, 0)
})

test('含 deny 名时装 allow 遮罩，allow = 全集 − deny；签名相同不重装', () => {
  const deny = loadDenyList()
  assert.ok(deny.length > 0)
  const hidden = deny[0]
  const tools = makeTools([hidden, 'keep1', 'keep2'])
  const ctx = makeCtx([], tools)
  apply(ctx)
  const agent = { id: 'ag2', ctx: { tools } }
  fire(ctx, 'agent/created', { agent })
  assert.equal(tools.calls.filter(c => c.filter).length, 1)
  const allow = tools.calls[0].filter.allow
  assert.equal(allow.includes(hidden), false)
  assert.equal(allow.includes('keep1'), true)
  // 同一 agent 再触发签名不变 → 不重装
  fire(ctx, 'agent/created', { agent })
  assert.equal(tools.calls.filter(c => c.filter).length, 1)
})

test('agent/disposed 撤销遮罩', () => {
  const hidden = loadDenyList()[0]
  const tools = makeTools([hidden, 'k'])
  const ctx = makeCtx([], tools)
  apply(ctx)
  fire(ctx, 'agent/created', { agent: { id: 'ag3', ctx: { tools } } })
  assert.equal(tools.calls.filter(c => c.filter).length, 1)
  fire(ctx, 'agent/disposed', { agent: { id: 'ag3', ctx: { tools } } })
  assert.ok(tools.calls.some(c => c.disposed))
})

test('插件卸载时撤销所有遮罩（ctx.effect 的 disposer）', () => {
  const hidden = loadDenyList()[0]
  const tools = makeTools([hidden, 'k'])
  const ctx = makeCtx([], tools)
  apply(ctx)
  fire(ctx, 'agent/created', { agent: { id: 'ag4', ctx: { tools } } })
  const fx = ctx._effects.find(e => e.label === 'tool-trim: restrictions')
  assert.ok(fx, '应有卸载清理 effect')
  fx.off()
  assert.ok(tools.calls.some(c => c.disposed))
})

test('restrict 抛错时不冒泡（fail-open）', () => {
  const hidden = loadDenyList()[0]
  const tools = makeTools([hidden, 'k'], { throw: true })
  const ctx = makeCtx([], tools)
  apply(ctx)
  assert.doesNotThrow(() => fire(ctx, 'agent/created', { agent: { id: 'ag5', ctx: { tools } } }))
})
