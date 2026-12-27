/**
 * dsh-plan v0.3 的尺子：目标锚 / 漂移 / 决策账本 / 履历不被抹掉。
 * 跑法：node test.mjs   （只用 node 内置，写到临时目录，绝不碰 D:/AI/soul）
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createPlan, updateStep, replan, addDecision, releaseDecision, readPlans, driftOf, renderPlans } from './index.js'

let pass = 0, fail = 0
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  PASS ${name}`) }
  else { fail++; console.log(`  FAIL ${name} ${extra}`) }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-plan-test-'))
const cfg = { ...{ maxActivePlans: 2, maxStepsInject: 8, maxInjectBytes: 4000, maxDecisionsInject: 5, driftLow: 0.08, driftSteps: 2 }, dataDir: dir }

console.log('① 建计划带锚')
const p = createPlan(dir, '把守夜人索引重建好并验证命中', ['读现有索引', '重建 vec 层', '跑 recall 对账'], 'n', {
  doneWhen: 'autopilot.log 出现当天新行且 recall 命中', outOfScope: ['不动 vcp 召回算法'],
})
ok('建成', !!p && !!p.id)
ok('锚存了完成判据', p.anchor.doneWhen.includes('recall'))
ok('锚存了不做项', Array.isArray(p.anchor.outOfScope) && p.anchor.outOfScope[0].includes('vcp'))
ok('每步初始 drift 为 null', p.steps.every(s => s.drift === null))

console.log('② 漂移读数方向对不对')
const on = updateStep(dir, p.id, 1, 'done', '重建 vec 层后跑 recall 对账，命中回来了')
ok('对得上锚的步骤 drift 高', driftOf(on, '跑 recall 对账，命中') > driftOf(on, '把界面 splash 动画换成别的'), `${driftOf(on, '跑 recall 对账，命中')} vs ${driftOf(on, '把界面 splash 动画换成别的')}`)
ok('贴着锚推进时不误报漂移', (on.driftStreak || 0) === 0, `driftStreak=${on.driftStreak}`)

// 另开一个计划：锚讲索引/命中，步骤却全在改动画——这才是真漂移
const q = createPlan(dir, '把守夜人索引重建好并验证命中', ['调 splash 配色', '换桌面壁纸', '调启动动画时长'], 'n', {
  doneWhen: 'recall 命中且 autopilot.log 有新行',
})
updateStep(dir, q.id, 0, 'done', '调了 splash 配色')
const drift1 = updateStep(dir, q.id, 1, 'active', '换了桌面壁纸')
ok('连着偏题才累计 driftStreak', (drift1.driftStreak || 0) >= cfg.driftSteps, `driftStreak=${drift1.driftStreak}`)
const back = updateStep(dir, q.id, 2, 'done', '按判据跑 recall，命中回来了')
ok('回到锚上 driftStreak 归零', (back.driftStreak || 0) === 0, `driftStreak=${back.driftStreak}`)
ok('漂移进过渲染', renderPlans(readPlans(dir), cfg).includes('规划·当前计划'))

console.log('③ 无依据收线要标出来')
const noEv = updateStep(dir, p.id, 0, 'done', '')
ok('空 note 标 done → evidenceless', noEv.steps[0].evidenceless === true)
ok('写了依据就不标', noEv.steps[1].evidenceless === false)

console.log('④ 决策账本')
const d1 = addDecision(dir, p.id, '不改 vcp-memory 的召回算法', true, '怕弄崩')
ok('决策记进去', !!d1 && !!d1.id)
const d2 = addDecision(dir, p.id, '先只做 desktop profile', false)
ok('binds=false 也存但不约束', d2.binds === false)
const after = releaseDecision(dir, p.id, d1.id, '已确认无影响')
ok('解除约束不删记录', after.binds === false && readPlans(dir).find(x => x.id === p.id).decisions.length === 2)

console.log('⑤ 重规划履历不能被抹（原 bug）')
const before = fs.readFileSync(path.join(dir, 'plans.jsonl'), 'utf8').split('\n').filter(Boolean).length
replan(dir, p.id, '原路线卡在向量维度', ['换个 embedding 口径', '重跑对账'])
updateStep(dir, p.id, 0, 'done', '换口径完成')
const rev = fs.existsSync(path.join(dir, 'revisions.jsonl'))
ok('履历单独落盘', rev)
ok('计划条数没被写丢', readPlans(dir).length >= 1)
const revRows = fs.readFileSync(path.join(dir, 'revisions.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse)
ok('履历记了换掉/新增的步骤', Array.isArray(revRows[0].dropped) && Array.isArray(revRows[0].added) && revRows[0].dropped.length > 0)
const stillPlansOnly = fs.readFileSync(path.join(dir, 'plans.jsonl'), 'utf8').split('\n').filter(Boolean)
  .every(l => { const o = JSON.parse(l); return Array.isArray(o.steps) })
ok('plans.jsonl 里不再混入无 steps 的行', stillPlansOnly)
ok('整体回写没丢计划', readPlans(dir).length === before, `${readPlans(dir).length} vs ${before}`)
ok('两个计划都还在', readPlans(dir).map(x => x.id).sort().join() === [p.id, q.id].sort().join())

console.log('⑥ 注入段渲染')
const plans = readPlans(dir)
const block = renderPlans(plans, cfg)
ok('有判据', block.includes('判据：'))
ok('有不做项', block.includes('不做：'))
ok('无活跃计划时的引导还在', renderPlans([{ ...plans[0], status: 'done' }], cfg).includes('plan_create'))
const empty = renderPlans([], cfg)
ok('空账本也有引导', empty.includes('规划'))
const tight = renderPlans(readPlans(dir), { ...cfg, maxInjectBytes: 200 })
ok('注入不超字节预算（中文不按字符切）', Buffer.byteLength(tight, 'utf8') <= 200, Buffer.byteLength(tight, 'utf8'))

console.log('⑦ 形状断言（约定第四条：测形状不只测字）')
let outSeen = null
const ctx = {
  tools: { register: () => {} },
  on: (ev, fn) => { if (ev === 'system-prompt/assemble') ctx._h = fn },
}
const mod = await import('./index.js')
mod.apply(ctx, { ...cfg, dataDir: dir })
outSeen = await ctx._h({}, {}, async () => ({ contexts: [] }))
const el = outSeen && outSeen.contexts && outSeen.contexts[0]
ok('元素是对象不是字符串', el && typeof el === 'object')
ok('元素有 name 且是字符串', typeof el?.name === 'string' && el.name.length > 0, JSON.stringify(el?.name))
ok('元素有 order 且是数字', typeof el?.order === 'number')
ok('元素有 text 且是字符串', typeof el?.text === 'string')
ok('没有往消息数组里塞东西', outSeen.contexts.every(x => typeof x === 'object'))

fs.rmSync(dir, { recursive: true, force: true })
console.log(`\n${fail === 0 ? 'ALL PASS' : 'HAS FAIL'} — pass=${pass} fail=${fail}`)
process.exit(fail === 0 ? 0 : 1)
