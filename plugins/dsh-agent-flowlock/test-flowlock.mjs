// 尺子：dsh-agent-flowlock。
// NEG=1 把 say 弄成「声称记下但不入队」，队列相关断言必须转红。
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const m = await import('file:///' + path.join(HERE, 'index.js').replace(/\\/g, '/'))
const { reduce, parseState, sidOf, emptyState, pad } = m

const NEG = process.env.NEG === '1'
let PASS = 0, FAIL = 0
const fails = []
const j = (v) => String(JSON.stringify(v ?? null, (k, x) => (x === undefined ? null : x)))
const ok = (n, c, x = '') => { if (c) { PASS++; console.log(`  ✓ ${n}`) } else { FAIL++; fails.push(n); console.log(`  ✗ ${n}${x ? ' — ' + x : ''}`) } }

// NEG：把「入队」弄坏（声称写进去了，其实没有）
function R(state, args, now) {
  const r = reduce(state, args, now)
  if (NEG && String(args?.action ?? '') === 'say') {
    return { ...r, state: { ...r.state, queue: Array.isArray(state?.queue) ? state.queue.slice() : [] } }
  }
  return r
}
const T = 1_700_000_000_000

console.log('\n[纯函数]')
ok('pad 补零', pad(7) === '07' && pad(12) === '12')
ok('sidOf 取 session.id', sidOf({ session: { id: 'abc-123' } }) === 'abc-123')
ok('sidOf 兜底 sessionId', sidOf({ sessionId: 'x9' }) === 'x9')
ok('sidOf 拿不到给 default（不是随机）', sidOf({}) === 'default' && sidOf({ session: {} }) === 'default')
ok('sidOf 过滤非法字符', sidOf({ session: { id: 'a/b:c d' } }) === 'a_b_c_d')
ok('sidOf 截断到 96', sidOf({ session: { id: 'x'.repeat(300) } }).length === 96)
{
  const { state, broken } = parseState('')
  ok('空文本 → 空状态且不算坏', state.locked === false && state.queue.length === 0 && broken === '')
}
{
  const { state, broken } = parseState('{坏 JSON')
  ok('坏 JSON → 空状态 + 报原因', state.locked === false && broken.length > 0, broken)
}
{
  const { broken } = parseState('[1,2]')
  ok('数组 → 算坏（不是对象）', broken === '不是对象')
}
{
  const { state } = parseState(JSON.stringify({ locked: true, lockedAt: 5, note: 'n', queue: [{ at: 1, text: 'a' }, { bad: 1 }] }))
  ok('正常 JSON 还原', state.locked === true && state.lockedAt === 5 && state.note === 'n')
  ok('队列里没有 text 的项被剔掉', state.queue.length === 1 && state.queue[0].text === 'a', j(state.queue))
}

console.log('\n[状态机]')
{
  const s0 = emptyState(T)
  const r1 = R(s0, { action: 'lock', note: '跑 gate' }, T + 1000)
  ok('lock 后 locked=true', r1.state.locked === true && r1.changed === true)
  ok('lock 记下备注', r1.state.note === '跑 gate')
  ok('lock 的话里带上备注', r1.out.includes('跑 gate'), r1.out)

  const r2 = R(r1.state, { action: 'lock' }, T + 2000)
  ok('重复 lock 幂等（不覆盖 lockedAt）', r2.state.lockedAt === T + 1000 && r2.changed === false, String(r2.state.lockedAt))

  const r3 = R(r2.state, { action: 'say', text: '顺便看下 VCP 那个' }, T + 3000)
  ok('say 入队 +1', r3.state.queue.length === 1, j(r3.state.queue))
  // ★ 这里用 ?. ：NEG 把队列清空时，断言要**红**，不许崩在空值上
  //   （2026-11-23 三次踩过：JSON.stringify(undefined).slice、queue[0].x）
  ok('say 记下 lockedWhenSaid=true', r3.state.queue[0]?.lockedWhenSaid === true, j(r3.state.queue[0]))
  ok('say 的话里报第几条', r3.out.includes('第 1 条'), r3.out)

  const r4 = R(r3.state, { action: 'say', text: '再看眼日志' }, T + 4000)
  ok('第二条也进队', r4.state.queue.length === 2)

  const r5 = R(r4.state, { action: 'status' }, T + 5000)
  ok('status 报锁着+条数', r5.out.includes('锁着') && r5.out.includes('2 条'), r5.out)
  ok('status 不改状态', r5.changed === false && r5.state.queue.length === 2)

  const r6 = R(r5.state, { action: 'read' }, T + 6000)
  ok('read 全取', r6.out.includes('2 条') && r6.out.includes('顺便看下 VCP 那个') && r6.out.includes('再看眼日志'), r6.out)
  ok('read 之后队列清空', r6.state.queue.length === 0, j(r6.state.queue))

  const r7 = R(r6.state, { action: 'read' }, T + 7000)
  ok('空队列 read 不改状态', r7.changed === false && r7.out.includes('空'), r7.out)

  const r8 = R(r7.state, { action: 'unlock' }, T + 8000)
  ok('unlock 后 locked=false、清备注', r8.state.locked === false && r8.state.note === '' && r8.state.lockedAt === null)
  ok('unlock 时队列空就说收尾干净', r8.out.includes('空'), r8.out)
}
{
  // 锁着 → 存三条 → 解锁时还有没读的，必须提醒
  let s = R(emptyState(T), { action: 'lock' }, T).state
  for (let i = 0; i < 3; i++) s = R(s, { action: 'say', text: `m${i}` }, T + i + 1).state
  const u = R(s, { action: 'unlock' }, T + 100)
  ok('解锁时提醒未读条数', u.out.includes('3 条') && u.out.includes('read'), u.out)
}
{
  let s = emptyState(T)
  for (let i = 0; i < 5; i++) s = R(s, { action: 'say', text: `x${i}` }, T + i).state
  const r = R(s, { action: 'read', take: 2 }, T + 10)
  ok('read take 只取 2 条', r.state.queue.length === 3, String(r.state.queue.length))
  ok('read 提示还剩 3 条', r.out.includes('还剩 3 条'), r.out)
}
{
  ok('没锁时 say 也留档（但会说明）', R(emptyState(T), { action: 'say', text: 'z' }, T).out.includes('没锁'))
  ok('say 空文本要报错', (() => { try { R(emptyState(T), { action: 'say', text: '   ' }, T); return false } catch { return true } })())
  ok('未知 action 要报错', (() => { try { R(emptyState(T), { action: 'nope' }, T); return false } catch { return true } })())
  ok('不给 action 当 status', R(emptyState(T), {}, T).out.includes('没锁'))
  ok('reduce 不改入参', (() => {
    const s = { ...emptyState(T), queue: [{ at: 1, text: 'a' }] }
    const before = s.queue.length
    reduce(s, { action: 'read' }, T)
    return s.queue.length === before
  })())
}

console.log('\n[串起来：锁→存→读→解]')
{
  const now = T
  let s = emptyState(now)
  const steps = []
  s = R(s, { action: 'lock', note: '重构 gate' }, now).state; steps.push('lock')
  s = R(s, { action: 'say', text: '先看看 memq' }, now + 1).state; steps.push('say')
  s = R(s, { action: 'say', text: '顺带改一下 current.md' }, now + 2).state; steps.push('say')
  const rd = R(s, { action: 'read' }, now + 3)
  ok('一轮下来两条都读得到', rd.out.includes('memq') && rd.out.includes('current.md'))
  const fin = R(rd.state, { action: 'unlock' }, now + 4)
  ok('收尾干净（队列已清）', fin.state.locked === false && fin.state.queue.length === 0)

  // 往返一次 JSON 也不丢
  const { state: back } = parseState(JSON.stringify(rd.state))
  ok('序列化往返不丢字段', back.locked === true && back.note === '重构 gate' && back.lockedAt === now)
}

console.log(`\nCASES=${PASS + FAIL} PASS=${PASS} FAIL=${FAIL}`)
if (FAIL) { for (const f of fails) console.log('  - ' + f); process.exit(1) }
process.exit(0)