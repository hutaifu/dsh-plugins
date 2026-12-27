/**
 * dsh-frontier 自测 —— 零依赖，合成 fixture 写在临时目录，绝不碰 D:/AI/soul。
 * 运行：node test.mjs
 * 覆盖：(a) 分桶数学 (b) frontier50 选桶 (c) 样本不足桶不得定义前沿
 *       (d) 趋势差值两侧样本量 (e) 坏/缺外账本降级为 unreadable 不抛
 *       (f) 低于 minTasks 不注入 (g) 注入条目形状断言（对象/名字符串/序数字/文本字符串）
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  BUCKETS, bucketIndex, taskLength, computeSnapshot, computeTrend,
  reconstructTasks, reconstructSessionTasks, renderInject, apply,
} from './index.js'

let pass = 0, fail = 0
const ok = (name, cond) => {
  if (cond) { pass++; console.log('PASS  ' + name) }
  else { fail++; console.log('FAIL  ' + name) }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-frontier-test-'))
const now = Date.now()
const iso = (ms) => new Date(ms).toISOString()
const recent = iso(now - 3600e3)

// ---------- (a) 分桶数学 ----------
ok('a1 bucketIndex(1)=0 bucketIndex(2)=0', bucketIndex(1) === 0 && bucketIndex(2) === 0)
ok('a2 bucketIndex(3)=1 bucketIndex(5)=1', bucketIndex(3) === 1 && bucketIndex(5) === 1)
ok('a3 bucketIndex(15)=2 bucketIndex(16)=3 bucketIndex(40)=3', bucketIndex(15) === 2 && bucketIndex(16) === 3 && bucketIndex(40) === 3)
ok('a4 bucketIndex(100)=4 bucketIndex(101)=5', bucketIndex(100) === 4 && bucketIndex(101) === 5)
ok('a5 非法长度返回 -1', bucketIndex(null) === -1 && bucketIndex(0) === -1 && bucketIndex(-3) === -1)
ok('a6 taskLength steps 优先、缺则 turns、皆无非数 null',
  taskLength({ steps: 7, turns: 2 }) === 7 && taskLength({ steps: null, turns: 3 }) === 3 && taskLength({ steps: null, turns: null }) === null)

const mk = (i, steps, verdict, extra = {}) => ({
  id: `t-${i}`, source: 'session', at: recent, endedAt: recent, goalDigest: 'g' + i,
  steps, turns: 1, toolCalls: steps, interventions: 0, verdict, tags: [], ...extra,
})
// 桶 1-2：5 个全 ok；桶 3-5：5 个里 4ok/1fail；桶 6-15：5 个里 3ok/2fail；桶 16-40：5 个里 1ok/4fail
const tasksA = [
  ...Array.from({ length: 5 }, (_, i) => mk(i, 1, 'ok')),
  ...Array.from({ length: 4 }, (_, i) => mk(10 + i, 4, 'ok')),
  mk(14, 4, 'fail'),
  ...Array.from({ length: 3 }, (_, i) => mk(20 + i, 8, 'ok')),
  ...Array.from({ length: 2 }, (_, i) => mk(23 + i, 8, 'fail')),
  mk(30, 20, 'ok'),
  ...Array.from({ length: 4 }, (_, i) => mk(31 + i, 20, 'fail')),
]
const snapA = computeSnapshot(tasksA, { minPerBucket: 3, windowDays: 30 }, now)
const b = snapA.byBucket
ok('a7 各桶 n 正确', b[0].n === 5 && b[1].n === 5 && b[2].n === 5 && b[3].n === 5 && b[4].n === 0)
ok('a8 成功率：桶0=1.0 桶1=0.8 桶2=0.6 桶3=0.2',
  b[0].successRate === 1 && Math.abs(b[1].successRate - 0.8) < 1e-9 && Math.abs(b[2].successRate - 0.6) < 1e-9 && Math.abs(b[3].successRate - 0.2) < 1e-9)
ok('a9 p50/p80 是长度分位数（20 个：5×1,5×4,5×8,5×20 → p50=4 p80=20）', snapA.p50 === 4 && snapA.p80 === 20)
ok('a10 n=20 全部可分桶', snapA.n === 20)

// ---------- (b) frontier50 选最大达标桶的下界 ----------
ok('b1 frontier50=6（6-15 桶 0.6≥0.5，16-40 桶 0.2 不达标）', snapA.frontier50 === 6)
ok('b2 frontier80=3（3-5 桶 0.8≥0.8，6-15 桶 0.6 不达标）', snapA.frontier80 === 3)

// ---------- (c) 样本不足桶不得定义前沿 ----------
const tasksC = [
  ...Array.from({ length: 5 }, (_, i) => mk('x' + i, 1, 'ok')),
  mk('y1', 20, 'ok'), // 16-40 桶只有 1 个已判样本，且成功率 1.0
  mk('y2', 8, 'unknown'), // 无判定样本不进分母
]
const snapC = computeSnapshot(tasksC, { minPerBucket: 3, windowDays: 30 }, now)
ok('c1 16-40 桶标 insufficient', snapC.byBucket[3].insufficient === true)
ok('c2 unknown 不进分母：桶2 n=1 judged=0 rate=null', snapC.byBucket[2].n === 1 && snapC.byBucket[2].judged === 0 && snapC.byBucket[2].successRate === null)
ok('c3 insufficient 桶不得定义 frontier50 → 只能是 1', snapC.frontier50 === 1)

// ---------- (d) 趋势差值必须带两侧样本量 ----------
const oldSnap = { ...snapA, at: iso(now - 40 * 86400e3), n: 20, frontier50: 6, frontier80: 3 }
const newSnap = { ...snapA, at: recent, n: 25, frontier50: 16, frontier80: 6 }
const trend = computeTrend([oldSnap, newSnap], { windowDays: 30, minTasks: 8 }, now)
ok('d1 找到基线快照', trend.ok === true && trend.baseline !== null)
ok('d2 差值报告两侧 n（20 → 25）', trend.baseline.n === 20 && trend.current.n === 25 && trend.delta.n === 5)
ok('d3 frontier50 位移 = +10', trend.delta.frontier50 === 10)
const trendSolo = computeTrend([newSnap], { windowDays: 30 }, now)
ok('d4 无基线时明说且仍带当前 n', trendSolo.ok === false && trendSolo.current.n === 25)

// ---------- 合成外账本 fixture ----------
const fx = (name) => path.join(tmp, name)
fs.mkdirSync(fx('plan'), { recursive: true })
fs.mkdirSync(fx('episodic'), { recursive: true })
fs.mkdirSync(fx('skill'), { recursive: true })
fs.mkdirSync(fx('sessions'), { recursive: true })
// plan：一条 done 计划 + 一条 replan 事件行 + 一行坏 JSON
fs.writeFileSync(fx(path.join('plan', 'plans.jsonl')),
  JSON.stringify({ id: 'pl-1', goal: '装插件', steps: [{ text: 'a', status: 'done' }, { text: 'b', status: 'done' }, { text: 'c', status: 'done' }, { text: 'd', status: 'done' }, { text: 'e', status: 'done' }], status: 'done', revision: 1, createdAt: recent, updatedAt: recent }) + '\n' +
  JSON.stringify({ id: 'pl-1', revision: 2, reason: '换做法', kind: 'replan', at: recent }) + '\n' +
  '{坏行不是json\n')
// episodic：一条有 outcome 但没有长度
fs.writeFileSync(fx(path.join('episodic', 'episodes.jsonl')),
  JSON.stringify({ id: 'ep-1', situation: '浏览器超时', action: '重试', outcome: 'success', tags: ['web'], at: recent }) + '\n')
// trajectory：两个候选
fs.writeFileSync(fx(path.join('skill', 'candidates.jsonl')),
  JSON.stringify({ id: 'c-1', category: 'write', name: 'x', steps: ['1. write', '2. pwsh', '3. edit'], summary: '一轮走通3步', at: recent, accepted: false }) + '\n' +
  JSON.stringify({ id: 'c-2', category: '通用', name: 'y', steps: ['1. pwsh', '2. pwsh'], summary: '一轮走通2步', at: recent, accepted: false }) + '\n')
// session（纯文本 jsonl，node18 也能走）：任务1 走通；随后一条纠正语算介入；再一条新指令开新段
const sessDir = fx(path.join('sessions', '--ws--', 'session-abc12345'))
fs.mkdirSync(sessDir, { recursive: true })
const evs = [
  { type: 'session', version: 4, id: 'session-abc12345', createdAt: now },
  { type: 'user/message', seq: 1, time: now - 5000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '把插件装好' }] } },
  { type: 'turn/start', seq: 2, time: now - 4900, data: { turn: 1 } },
  { type: 'step/end', seq: 3, time: now - 4800, data: { turn: 1, step: 1 } },
  { type: 'tool/call', seq: 4, time: now - 4700, data: { turn: 1, step: 1, name: 'pwsh' } },
  { type: 'user/message', seq: 5, time: now - 4600, data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '系统注入不算人' }] } },
  { type: 'step/end', seq: 6, time: now - 4500, data: { turn: 1, step: 2 } },
  { type: 'turn/end', seq: 7, time: now - 4400, data: { turn: 1, reason: { kind: 'completed' } } },
  { type: 'user/message', seq: 8, time: now - 4300, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '不对，先别急着提交' }] } },
  { type: 'turn/start', seq: 9, time: now - 4200, data: { turn: 2 } },
  { type: 'step/end', seq: 10, time: now - 4100, data: { turn: 2, step: 1 } },
  { type: 'turn/end', seq: 11, time: now - 4000, data: { turn: 2, reason: { kind: 'completed' } } },
  { type: 'user/message', seq: 12, time: now - 3900, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '再看下另一个目录' }] } },
  { type: 'turn/start', seq: 13, time: now - 3800, data: { turn: 3 } },
  { type: 'step/end', seq: 14, time: now - 3700, data: { turn: 3, step: 1 } },
]
fs.writeFileSync(path.join(sessDir, 'session.v4.jsonl'), evs.map(e => JSON.stringify(e)).join('\n') + '\n')

const fxCfg = {
  dataDir: fx('frontier'),
  planDir: fx('plan'), episodicDir: fx('episodic'), skillDir: fx('skill'), sessionsDir: fx('sessions'),
  gapOnlyDirs: { calibration: fx('calibration'), predictfb: fx('predictfb'), selfmodel: fx('selfmodel'), stance: fx('stance'), consolidate: fx('consolidate'), curiosity: fx('curiosity') },
  windowDays: 30, minPerBucket: 3, minTasks: 8, staleAfterHours: 48, order: 153, maxInjectBytes: 600,
}

const r = reconstructTasks(fxCfg)
ok('r1 plan 重建 1 条且忽略 replan 事件行/坏行',
  r.tasks.filter(t => t.source === 'plan').length === 1 && r.tasks.find(t => t.source === 'plan').steps === 5)
ok('r2 plan verdict 由 status 映射（done→ok）', r.tasks.find(t => t.source === 'plan').verdict === 'ok')
ok('r3 episodic 重建但长度为 null（不猜 0）', (() => {
  const e = r.tasks.find(t => t.source === 'episodic')
  return !!e && e.steps === null && e.turns === null && e.interventions === null && e.verdict === 'ok'
})())
ok('r4 trajectory 步数=工具序列长度', r.tasks.filter(t => t.source === 'trajectory').map(t => t.steps).sort() + '' === [2, 3].join(','))
ok('r5 会话源读出真人注入行、runtime-context 不算人、纠正算介入', (() => {
  const sess = r.tasks.filter(t => t.source === 'session')
  return sess.length === 2 && sess[0].interventions === 1 && sess[0].verdict === 'ok' && sess[1].verdict === 'unknown'
})(), '')
ok('r6 gapOnly 把缺失账本记成 exists=false 不抛',
  r.gapOnly.length === 9 && r.gapOnly.every(s => s.exists === false && s.usable === 0))
const sessSource = r.sources.find(s => s.source === 'session')
ok('r7 会话源记录可读文件数', sessSource.records === 1 && sessSource.exists === true && sessSource.readable === true)

// ---------- (e) 坏/缺外账本 → unreadable/缺失，不抛 ----------
fs.writeFileSync(fx(path.join('plan', 'plans.jsonl')), '这不是\n{jsonl\n垃圾\n')
const rBroken = reconstructTasks({ ...fxCfg, episodicDir: fx('不存在的目录') })
const planSrc = rBroken.sources.find(s => s.source === 'plan')
const epSrc = rBroken.sources.find(s => s.source === 'episodic')
ok('e1 全坏账本：corrupt 计数、usable=0、不抛', planSrc.corrupt >= 2 && planSrc.usable === 0 && planSrc.readable === true)
ok('e2 目录不存在：exists=false、usable=0、不抛', epSrc.exists === false && epSrc.usable === 0)
// 指向一个目录而非文件（EISDIR）
const rDir = reconstructTasks({ ...fxCfg, skillDir: fx('sessions') })
ok('e3 路径指向目录（EISDIR）也降级不抛', rDir.sources.find(s => s.source === 'trajectory').readable === false)

// ---------- (f)+(g) 注入：门槛与形状 ----------
const fakeCtx = (hooks) => ({
  tools: { register: (t) => hooks.registered.push(t) },
  on: (ev, fn) => { hooks[ev] = fn },
  registered: [], hooks,
})
const hooks = { registered: [] }
apply(fakeCtx(hooks), { ...fxCfg, dataDir: fx('frontier-fresh'), recomputeMinutes: 0 })
ok('h1 boot 日志落在自己的 dataDir', fs.existsSync(path.join(fx('frontier-fresh'), 'frontier.log')) &&
  String(fs.readFileSync(path.join(fx('frontier-fresh'), 'frontier.log'), 'utf8')).includes('boot'))
ok('h2 注册了 4 个工具', hooks.registered.length === 4 && hooks.registered.map(t => t.name).join(',') === 'frontier_report,frontier_trend,frontier_gap,frontier_export')
ok('h3 工具参数是 JSON schema 形状', hooks.registered.every(t => t.parameters && t.parameters.type === 'object' && typeof t.execute === 'function'))

// (f) 样本不足 minTasks → 不注入
const snapSmall = computeSnapshot(tasksA.slice(0, 5), fxCfg, now) // n=5 < 8
ok('f1 低于 minTasks 时 renderInject 返回空串', renderInject(snapSmall, fxCfg, now) === '')
const snapStale = { ...snapA, at: iso(now - 100 * 3600e3) }
ok('f2 快照过期（>staleAfterHours）不注入', renderInject(snapStale, fxCfg, now) === '')

// (f/g) 数据充足：往 dataDir 写一条新鲜快照，再走真实 hook
const dirBig = fx('frontier-big')
fs.mkdirSync(dirBig, { recursive: true })
fs.writeFileSync(path.join(dirBig, 'snapshots.jsonl'), JSON.stringify(snapA) + '\n')
const hooks2 = { registered: [] }
apply(fakeCtx(hooks2), { ...fxCfg, dataDir: dirBig, recomputeMinutes: 0 })
const assemble = hooks2['system-prompt/assemble']
ok('g0 assemble 钩子已注册', typeof assemble === 'function')
const out = await assemble({}, {}, async () => ({ contexts: [] }))
ok('f3/g 样本足够且新鲜时恰好注入一条', out.contexts.length === 1)
const el = out.contexts[0]
// —— 形状四连（约定四：断言"是什么"，不只断言"含什么字"）——
ok('g1 注入条目是对象不是字符串', el && typeof el === 'object' && !Array.isArray(el))
ok('g2 name 是字符串', typeof el?.name === 'string' && el.name === 'frontier:self')
ok('g3 order 是数字 153', typeof el?.order === 'number' && el.order === fxCfg.order)
ok('g4 text 是字符串且不超预算', typeof el?.text === 'string' && Buffer.byteLength(el.text, 'utf8') <= (fxCfg.maxInjectBytes || 600))
ok('g5 text 含 frontier50 读数与样本量', /frontier50/.test(el.text) && new RegExp('任务 ' + snapA.n).test(el.text))

// reconstructTasks 对外可用（其它插件可 import）
ok('z1 导出纯净：reconstructTasks 不写外账本', (() => {
  const before = fs.statSync(fx(path.join('skill', 'candidates.jsonl'))).mtimeMs
  reconstructTasks(fxCfg)
  return fs.statSync(fx(path.join('skill', 'candidates.jsonl'))).mtimeMs === before
})())

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
