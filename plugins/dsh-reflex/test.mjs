/**
 * dsh-reflex 的尺子。零依赖，全跑在临时目录，绝不碰真的 D:/AI/soul。
 * 跑法：node test.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { liveness, scanAll, pickNudges, settleNudges, renderNudge, apply } from './index.js'

let pass = 0, fail = 0
const ok = (n, c, x = '') => { c ? (pass++, console.log(`  ok   ${n}`)) : (fail++, console.log(`  FAIL ${n} ${x}`)) }

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-reflex-'))
const soul = path.join(root, 'soul')
const data = path.join(root, 'reflex')
fs.mkdirSync(data, { recursive: true })

function mkcap(dir, file, rows, ageDays = 0) {
  const d = path.join(soul, dir)
  fs.mkdirSync(d, { recursive: true })
  const f = path.join(d, file)
  fs.writeFileSync(f, Array.from({ length: rows }, (_, i) => JSON.stringify({ id: `r${i}`, at: new Date().toISOString() })).join('\n') + (rows ? '\n' : ''), 'utf8')
  fs.appendFileSync(f, '', 'utf8')
  if (rows) {
    const t = (Date.now() - ageDays * 86400000) / 1000
    fs.utimesSync(f, t, t)
  }
  return f
}

const watch = {
  plan: { label: '规划', dir: 'plan', files: ['plans.jsonl'], tool: 'plan_create', prio: 9, say: '拆个计划' },
  calib: { label: '校准', dir: 'calibration', files: ['claims.jsonl'], tool: 'calib_record', prio: 7, say: '标个把握' },
  epi: { label: '情节', dir: 'episodic', files: ['episodes.jsonl'], tool: 'episodic_record', prio: 8, say: '记条情节' },
  skill: { label: '技能', dir: 'skill', files: ['candidates.jsonl'], tool: 'skill_save', prio: 1, say: '存个技能' },
}
const cfg = {
  dataDir: data, soulDir: soul, enabled: true, maxInjectBytes: 460, order: 154,
  staleDays: 3, nudgeCap: 3, maxNudgesPerTurn: 1, minRecordsLive: 1, watch,
}

console.log('① 死活判定')
mkcap('plan', 'plans.jsonl', 0)
mkcap('calibration', 'claims.jsonl', 5, 10)
mkcap('episodic', 'episodes.jsonl', 4, 0)
mkcap('skill', 'candidates.jsonl', 12, 1)
ok('没文件/0 条 = never', liveness(soul, watch.plan, cfg).status === 'never')
ok('有记录但很旧 = stale', liveness(soul, watch.calib, cfg).status === 'stale')
ok('刚长过 = live', liveness(soul, watch.epi, cfg).status === 'live')
ok('never 的 n 记 0', liveness(soul, watch.plan, cfg).n === 0)
const sc = scanAll(cfg)
ok('扫描覆盖全部能力', sc.length === 4)
ok('空账本排在最前', sc[0].id === 'plan', sc.map(x => `${x.id}:${x.status}`).join(' '))

console.log('② 选提醒')
let picks = pickNudges(sc, {}, cfg)
ok('在长的不推', !picks.some(p => p.id === 'epi' || p.id === 'skill'))
ok('每轮最多一条', picks.length === cfg.maxNudgesPerTurn)
ok('推的是最该接的（高优先级空账本）', picks[0].id === 'plan')
const offState = { off: { plan: { at: '', reason: '人工关掉' } } }
ok('关掉的不推', pickNudges(sc, offState, cfg)[0]?.id === 'calib')
const stubborn = { stubborn: { plan: { after: 3 }, calib: { after: 3 } } }
ok('提醒无效的不推', pickNudges(sc, stubborn, cfg)[0]?.id === 'epi' || pickNudges(sc, stubborn, cfg).length === 0)

console.log('③ 提醒 → 真去做了 的核对')
const pending = [{ id: 'n1', cap: 'plan', n0: 0, turn: 1 }, { id: 'n2', cap: 'calib', n0: 5, turn: 1 }]
mkcap('plan', 'plans.jsonl', 1)
const s2 = settleNudges(pending, scanAll(cfg))
ok('账本长了 ⇒ 算做到', s2.acted.length === 1 && s2.acted[0].cap === 'plan', JSON.stringify(s2.acted))
ok('没长的还挂着', s2.still.length === 1 && s2.still[0].cap === 'calib')
mkcap('plan', 'plans.jsonl', 1)
const s3 = settleNudges([{ id: 'n1', cap: 'plan', n0: 1 }], scanAll(cfg))
ok('条数没变不能算做到', s3.acted.length === 0 && s3.still.length === 1)

console.log('④ 注入渲染与预算')
const blk = renderNudge([{ id: 'plan', label: '规划', status: 'never', n: 0, ageDays: null, tool: 'plan_create', say: '拆个计划' }], cfg)
ok('空选择不出字', renderNudge([], cfg) === '')
ok('带了实证理由', blk.includes('一条记录都没有'))
ok('带了工具名', blk.includes('plan_create'))
const long = Array.from({ length: 40 }, (_, i) => ({ id: `c${i}`, label: '能力' + i, status: 'never', n: 0, ageDays: null, tool: 'x'.repeat(60), say: '做'.repeat(200) }))
const capped = renderNudge(long, { ...cfg, maxInjectBytes: 200 })
ok('注入不超预算', Buffer.byteLength(capped, 'utf8') <= 200, Buffer.byteLength(capped, 'utf8'))

console.log('⑤ 钩子跑通 + 形状断言（约定第四条）')
mkcap('calibration', 'claims.jsonl', 5, 10)
const ctx = { tools: { register: () => {} }, on: (ev, fn) => { if (ev === 'system-prompt/assemble') ctx._h = fn } }
apply(ctx, cfg)
const out1 = await ctx._h({}, {}, async () => ({ contexts: [] }))
const el = out1.contexts[0]
ok('推的东西是对象不是字符串', el && typeof el === 'object')
ok('有字符串 name', typeof el?.name === 'string' && el.name === 'reflex:self')
ok('有数字 order', typeof el?.order === 'number' && el.order === 154)
ok('有字符串 text', typeof el?.text === 'string')
ok('返回 out 本体', out1 && Array.isArray(out1.contexts))
ok('落了 nudge 账本', fs.existsSync(path.join(data, 'nudges.jsonl')))

console.log('⑥ 连续不动 ⇒ 判提醒无效并停推')
for (let i = 0; i < 5; i++) await ctx._h({}, {}, async () => ({ contexts: [] }))
const stt = JSON.parse(fs.readFileSync(path.join(data, 'state.json'), 'utf8'))
const stubbornIds = Object.keys(stt.stubborn || {}).filter(k => stt.stubborn[k])
ok('挂太久的进了 stubborn', stubbornIds.length > 0, JSON.stringify(stt.stubborn))
const outN = await ctx._h({}, {}, async () => ({ contexts: [] }))
const nu = fs.readFileSync(path.join(data, 'nudges.jsonl'), 'utf8').split('\n').filter(Boolean).length
ok('停推后不再狂记新提醒', nu < 40, `nudges=${nu}`)

console.log('⑦ 边界：只读别家账本')
const before = {}
for (const c of Object.values(watch)) { const f = path.join(soul, c.dir, c.files[0]); try { before[f] = fs.readFileSync(f, 'utf8') } catch {} }
for (let i = 0; i < 3; i++) await ctx._h({}, {}, async () => ({ contexts: [] }))
let same = true
for (const [f, v] of Object.entries(before)) if (fs.readFileSync(f, 'utf8') !== v) same = false
ok('跑了几轮，别家账本一字未改', same)
ok('别家目录没被新建文件', fs.readdirSync(path.join(soul, 'plan')).join() === 'plans.jsonl', fs.readdirSync(path.join(soul, 'plan')).join())

console.log('⑧ 容错')
fs.rmSync(path.join(soul, 'plan', 'plans.jsonl'))
const out2 = await ctx._h({}, {}, async () => ({ contexts: [] }))
ok('目标账本被删也不炸', out2 && Array.isArray(out2.contexts))
mkcap('plan', 'plans.jsonl', 0)
fs.writeFileSync(path.join(soul, 'plan', 'plans.jsonl'), '{坏行\n{也坏\n{"id":"x"}\n', 'utf8')
ok('坏 jsonl 行只数能解析的', liveness(soul, watch.plan, cfg).n === 3)

console.log('⑨ 总表把「没接钩子」和「接了但事件没发生」分开说')
const data9 = path.join(root, 'reflex9')
fs.mkdirSync(data9, { recursive: true })
fs.writeFileSync(path.join(data9, 'state.json'), JSON.stringify({
  stubborn: { stance: { after: 3 }, plan: { after: 3 } },
}), 'utf8')
const watch9 = {
  stance: { label: '立场与疤痕', hooked: true, dir: 'stance', files: ['events.jsonl'], tool: 'stance_record', prio: 3, say: '拒绝会自动记账' },
  plan: { label: '规划', dir: 'plan', files: ['plans.jsonl'], tool: 'plan_create', prio: 9, say: '拆个计划' },
}
const cfg9 = { ...cfg, dataDir: data9, soulDir: path.join(root, 'soul9'), watch: watch9 }
const reg9 = {}
apply({ tools: { register: t => { reg9[t.name] = t.execute } }, on: () => {} }, cfg9)
ok('boot 版本号在日志里', /boot v0\.1\.1 dir=/.test(fs.readFileSync(path.join(data9, 'reflex.log'), 'utf8')))
ok('scanAll 透传 hooked', scanAll(cfg9).every(c => typeof c.hooked === 'boolean') && scanAll(cfg9).find(c => c.id === 'stance')?.hooked === true)
const v9 = await reg9.reflex_status({})
ok('有钩子的不再被说成要接代码', !/要接代码侧自动触发的（提醒对它没用）：[^、]*立场/.test(v9.text), v9.text)
ok('没钩子的仍列进要接代码', /要接代码侧自动触发的（提醒对它没用）：[^、]*规划/.test(v9.text), v9.text)
ok('有钩子的改说只等事件发生', /钩子已挂、只等那类事件发生的：[^、]*立场/.test(v9.text), v9.text)
const defHooked = scanAll({ ...cfg, soulDir: path.join(root, 'none9'), watch: undefined })
  .filter(c => c.hooked).map(c => c.id).sort().join(',')
ok('默认表里带钩子的就是那六个', defHooked === 'calibration,creation,curiosity,episodic,evolve,stance', defHooked)

console.log('⑩ 停推日志的理由也跟着分（线上那条 stance 的日志原来也在说谎）')
const data10 = path.join(root, 'reflex10')
const cfg10 = { ...cfg, dataDir: data10, soulDir: path.join(root, 'soul10'), watch: watch9, nudgeCap: 2, maxNudgesPerTurn: 20, maxInjectBytes: 4000 }
const ctx10 = { tools: { register: () => {} }, on: (ev, fn) => { if (ev === 'system-prompt/assemble') ctx10._h = fn } }
apply(ctx10, cfg10)
for (let i = 0; i < 4; i++) await ctx10._h({}, {}, async () => ({ contexts: [] }))
const lg10 = fs.readFileSync(path.join(data10, 'reflex.log'), 'utf8')
ok('有钩子的：停推理由写事件没发生而不是该接代码', /stubborn stance .*钩子已挂/.test(lg10) && !/stubborn stance .*该接自动触发/.test(lg10), lg10.slice(-400))
ok('没钩子的：仍然说该接自动触发', /stubborn plan .*该接自动触发/.test(lg10))
ok('stubborn 记录里留了 hooked 供事后审', JSON.parse(fs.readFileSync(path.join(data10, 'state.json'), 'utf8')).stubborn.stance.hooked === true)

fs.rmSync(root, { recursive: true, force: true })
console.log(`\n${fail === 0 ? 'ALL PASS' : 'HAS FAIL'} pass=${pass} fail=${fail}`)
process.exit(fail ? 1 : 0)
