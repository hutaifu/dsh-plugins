/**
 * dsh-calibration v0.2 自检：判断能不能自己长出来、核对会不会重复
 * 跑：node test.mjs（全在临时目录，绝不碰 D:/AI/soul/calibration）
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as C from './index.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'calib-test-'))
const dir = path.join(tmp, 'calibration')
const read = (f) => {
  try { return fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) } catch { return [] }
}
const clear = () => { C.clearTurnClaims(); for (const f of ['claims.jsonl', 'outcomes.jsonl', 'state.json']) { try { fs.rmSync(path.join(dir, f)) } catch {} } }
let pass = 0, fail = 0
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  ✓ ${n}`) } else { fail++; console.log(`  ✗ ${n}${x ? ' —— ' + x : ''}`) } }
const log = () => {}
const CFG = { autoClaim: true, autoClaimConfidence: 0.9, autoRefute: true, autoRefuteWindowMin: 10, maxInjectBytes: 1200, minSamples: 3, maxClaimsInject: 5, buckets: 4 }
const msgEv = (t) => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: t }] } } })

console.log(`临时账本 ${dir}`)

// ── A. 判断的自动来源 ────────────────────────
console.log('\nA 判断自动长出来（v0.1 缺的一环）')
clear()
const c1 = C.autoClaim(dir, '改完了，测试全绿', CFG, log)
const cl = read('claims.jsonl')
ok('a1 完成声明落了一条判断', !!c1 && cl.length === 1, `实际 ${cl.length}`)
ok('a2 判断形状完好', !!c1 && typeof c1.id === 'string' && c1.auto === true && typeof c1.confidence === 'number' && !Number.isNaN(Date.parse(c1.at)))
ok('a3 把握按声明语气给 0.9', c1 && Math.abs(c1.confidence - 0.9) < 1e-9)
ok('a4 纯陈述不误记', (() => { clear(); return C.autoClaim(dir, '我先看看这个文件里有什么', CFG, log) === null && read('claims.jsonl').length === 0 })())
ok('a5 同轮重复话术只记一次', (() => { clear(); C.autoClaim(dir, '搞定了', CFG, log); C.autoClaim(dir, '搞定了', CFG, log); return read('claims.jsonl').length === 1 })())
ok('a6 换个说法算新判断', (() => { clear(); C.autoClaim(dir, '搞定了', CFG, log); C.autoClaim(dir, '已经部署上线了', CFG, log); return read('claims.jsonl').length === 2 })())
ok('a7 关掉 autoClaim 什么都不记', (() => { clear(); return C.autoClaim(dir, '测试通过', { ...CFG, autoClaim: false }, log) === null && read('claims.jsonl').length === 0 })())
ok('a8 正文按 300 字钳住', (() => { clear(); const c = C.autoClaim(dir, '搞定了' + '啊'.repeat(400), CFG, log); return c && c.text.length <= 300 })())
ok('a9 引文/代码里的完成词不算她的声明（线上 3 命中里 2 条是这种）', (() => {
  clear()
  const a = C.autoClaim(dir, '别信「必须重启」，也别把 `测试全绿` 当判据', CFG, log)
  const b = C.autoClaim(dir, '> 用户说：搞定了\n我还在查', CFG, log)
  const c = C.autoClaim(dir, '```text\n修好了，全绿\n```', CFG, log)
  return a === null && b === null && c === null && read('claims.jsonl').length === 0
})(), '引文落账了')
ok('a10 搬运的旧摘要不算本轮声明', (() => {
  clear()
  const t = 'This session is being continued from a previous conversation. The summary said 改完了、测试全绿。\n\n这轮我还没跑任何东西。'
  return C.autoClaim(dir, t, CFG, log) === null && read('claims.jsonl').length === 0
})())
ok('a11 真宣布旁边带代码不会漏，且落账正文里没有那段引文', (() => {
  clear()
  const c = C.autoClaim(dir, '先看 `index.js` 的 boot 行。测试全绿了', CFG, log)
  const cl = read('claims.jsonl')
  return !!c && cl.length === 1 && cl[0].text.includes('测试全绿了') && !cl[0].text.includes('index.js')
})(), JSON.stringify(read('claims.jsonl').map(x => x.text)))

// ── B. 事件里的正文抽取 ──────────────────────
console.log('\nB 事件正文抽取')
ok('b1 块数组拼接', C.assistantText(msgEv('第一段\n第二段')) === '第一段\n第二段')
ok('b2 缺字段不炸', C.assistantText({ type: 'assistant/message' }) === '' && C.assistantText(null) === '')
ok('b3 字符串 content 也吃', C.assistantText({ data: { message: { content: '直接一串' } } }) === '直接一串')

// ── C. 硬证据核对 ────────────────────────────
console.log('\nC 声明完成后真跑挂 = 硬证据')
clear()
const cc = C.autoClaim(dir, '修好了', CFG, log)
const o1 = C.autoRefuteByEvidence(dir, { ...CFG, autoRefuteEvidence: true }, log, '声明完成后 bash 跑挂')
const oc = read('outcomes.jsonl')
ok('c1 自动核对落成 wrong', !!o1 && oc.length === 1 && oc[0].verdict === 'wrong' && oc[0].claimId === cc.id)
ok('c2 核对形状完好', oc[0] && typeof oc[0].id === 'string' && /声明完成后/.test(oc[0].note) && !Number.isNaN(Date.parse(oc[0].at)))
ok('c3 第二次失败不重复核对同一条', C.autoRefuteByEvidence(dir, { ...CFG, autoRefuteEvidence: true }, log, '又一次失败') === null && read('outcomes.jsonl').length === 1)
ok('c4 没有自动判断时不核对（不乱绑）', (() => { clear(); return C.autoRefuteByEvidence(dir, { ...CFG, autoRefuteEvidence: true }, log, 'x') === null && read('outcomes.jsonl').length === 0 })())
ok('c5 关掉 autoRefute 只留判断', (() => { clear(); C.autoClaim(dir, '全绿了', CFG, log); return C.autoRefuteByEvidence(dir, { ...CFG, autoRefuteEvidence: true, autoRefute: false }, log, 'x') === null && read('outcomes.jsonl').length === 0 })())
ok('c6 手动下的判断不被自动核对（只核自动的）', (() => { clear(); C.recordClaim(dir, '我判断这个方案更快', 0.7, '手记'); return C.autoRefuteByEvidence(dir, { ...CFG, autoRefuteEvidence: true }, log, 'x') === null && read('outcomes.jsonl').length === 0 })())
ok('c7 时间窗外的旧判断不追斩（归因不能跨几小时）', (() => {
  clear()
  const c = C.autoClaim(dir, '搞定了', CFG, log)
  const rows = read('claims.jsonl').map(r => ({ ...r, at: new Date(Date.now() - 4 * 3600000).toISOString() }))
  fs.writeFileSync(path.join(dir, 'claims.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n')
  return C.autoRefuteByEvidence(dir, { ...CFG, autoRefuteEvidence: true }, log, 'x') === null && read('outcomes.jsonl').length === 0
})())

// ── D. 回归：resolved 从没落盘导致重复核对 ──
console.log('\nD 回归：一条判断只被核一次')
clear()
const u = C.recordClaim(dir, '这个改动应该没问题', 0.8, '')
C.autoCapture(dir, '不对，还是报错', log)
C.autoCapture(dir, '不对，还是报错', log)
C.autoCapture(dir, '其实不是这样的', log)
ok('d1 用户纠正只核对一次', read('outcomes.jsonl').filter(o => o.claimId === u.id).length === 1, `实际 ${read('outcomes.jsonl').length}`)
ok('d2 openClaims 用 outcomes 反推', (() => { clear(); const a = C.recordClaim(dir, '判断一', 0.6); C.recordClaim(dir, '判断二', 0.6); C.recordOutcome(dir, a.id, 'correct', ''); return C.openClaims(dir).length === 1 && C.openClaims(dir)[0].text === '判断二' })())

// ── E. 注入段预算 ────────────────────────────
console.log('\nE 注入段按 UTF-8 字节钳制')
clear()
const many = []
for (let i = 0; i < 40; i++) many.push(C.recordClaim(dir, `第 ${i} 条判断：这个改法应该能过测试，把握不低`, 0.5 + (i % 40) / 100, ''))
// 走"样本够多"的长分支才需要钳制（未达 minSamples 走短文案，本身没超预算）
for (let i = 0; i < 6; i++) C.recordOutcome(dir, many[i].id, i % 2 ? 'wrong' : 'correct', '')
const big = C.renderCalibration(C.readClaims(dir), C.readOutcomes(dir), { ...CFG, maxInjectBytes: 220, maxClaimsInject: 40, minSamples: 3 })
ok('e1 超预算时不超字节（旧版 slice 会放行~3倍）', Buffer.byteLength(big, 'utf8') <= 220, `${Buffer.byteLength(big, 'utf8')} B`)
ok('e2 钳断不切半个汉字', !/[\uD800-\uDBFF]$/.test(big) && big.includes('预算折叠'))
ok('e3 预算内原样返回', Buffer.byteLength(C.renderCalibration(C.readClaims(dir).slice(0, 1), [], { ...CFG, maxInjectBytes: 4000 }), 'utf8') > 0)

// ── F. 双反引号包内层：v0.2.1 漏过的那一类 ──────────────
console.log('\nF 嵌套反引号的引文')
clear()
const f1 = C.autoClaim(dir, '我这轮确实说了 `` `测试全绿` `` 这种字眼，但那是引述', CFG, log)
ok('f1 双反引号包内层的引述不算声明', f1 === null && read('claims.jsonl').length === 0, JSON.stringify(read('claims.jsonl').map(x => x.text)))
clear()
const f2 = C.autoClaim(dir, '先看 `index.js` 的 boot 行，再确认 `` `全绿` `` 那句 —— 改完了，测试通过', CFG, log)
ok('f2 真声明照记且不含引文', !!f2 && /改完了，测试通过/.test(f2.text) && !/index\.js/.test(f2.text) && !/全绿/.test(f2.text), f2 && f2.text.slice(0, 90))
clear()
const f3 = C.autoClaim(dir, '未闭合的反引号 ` 后面写着 测试全绿 也不算', CFG, log)
ok('f3 残留单引号那句不误记', f3 === null && read('claims.jsonl').length === 0, f3 && f3.text.slice(0, 80))

// ── G. 0.2.3：判断行不再带那个永远为 false 的 resolved 字段 ──
console.log('\nG 账本上不留下会骗人的字段')
clear()
const g = C.recordClaim(dir, '这个 schema 迁移应该能过', 0.7, '')
const grows = read('claims.jsonl')
ok('g1 记录行里根本没有 resolved 这个键', !!g && Object.prototype.hasOwnProperty.call(grows[0], 'resolved') === false, JSON.stringify(Object.keys(grows[0])))
ok('g2 闭环只由 outcomes 决定（核对后 openClaims 变空）', (() => { C.recordOutcome(dir, g.id, 'correct', '手工核'); return C.openClaims(dir).length === 0 && read('claims.jsonl')[0] && !('resolved' in read('claims.jsonl')[0]) })())
{
  const bdir = path.join(tmp, 'boot-only')
  C.apply({ tools: { register() {} }, on() {} }, { dataDir: bdir })
  const bt = fs.readFileSync(path.join(bdir, 'calib.log'), 'utf8')
  ok('g3 boot 行报 0.2.7（载入与否只看它）', /boot v0\.2\.7 dir=/.test(bt), bt.split('\n').filter(l => l.includes('boot ')).pop())
}

// ── H. 0.2.4：未核对清单要能直接动手（最旧优先 + 带 id）──
console.log('\nH 未核对清单可用')
clear()
const hs = []
for (let i = 0; i < 6; i++) hs.push(C.recordClaim(dir, `第 ${i} 条待核对的判断`, 0.7, ''))
C.recordOutcome(dir, hs[0].id, 'correct', '')
C.recordOutcome(dir, hs[1].id, 'wrong', '')
C.recordOutcome(dir, hs[2].id, 'correct', '') // 达到 minSamples=3，走长文案分支
const inj = C.renderCalibration(C.readClaims(dir), C.readOutcomes(dir), { ...CFG, maxInjectBytes: 1200, maxClaimsInject: 2, minSamples: 3 })
ok('h1 列的是最旧的未核对（hs[3] 而非最新的 hs[5]）', inj.includes(hs[3].id) && !inj.includes(hs[5].id), inj.replace(/\n/g, ' | ').slice(0, 180))
ok('h2 每行带 claim id，可直接喂 calib_outcome', inj.includes(hs[3].id) && inj.includes(hs[4].id))
ok('h3 清单不挤爆预算（钳制仍在）', Buffer.byteLength(inj, 'utf8') <= 1200, `${Buffer.byteLength(inj, 'utf8')} B`)

// ── I. 0.2.5：纠正必须出自用户；同一条判断以最后一次核对为准 ──
// 0.2.6 补：autoCapture 加了 30 分钟时间窗（见 i11）
console.log('\nI 追斩的来源与改判')
clear()
const i0 = C.recordClaim(dir, '两个版本都上线了', 0.9, '')
C.autoCapture(dir, '这个次序错了，已把真实数字替回去', log, 'assistant')
ok('i1 我自己正文里的"错了"不再追斩真判断（线上 06:24:08 那条）', C.readOutcomes(dir).length === 0, JSON.stringify(C.readOutcomes(dir).map(o => o.verdict)))
C.autoCapture(dir, '不对，其实没通过', log, 'user')
const iOut = C.readOutcomes(dir)
ok('i2 用户说的纠正照旧追斩', iOut.length === 1 && iOut[0].claimId === i0.id && iOut[0].verdict === 'wrong', JSON.stringify(iOut))
ok('i3 核对行记下触发句（事后可审）', /触发句：.*不对/.test(iOut[0]?.note || ''), iOut[0]?.note)
C.recordOutcome(dir, i0.id, 'correct', '手工复核后改判')
const ded = C.latestOutcomes(C.readOutcomes(dir))
ok('i4 同一条只算最后一次核对（改判靠追加）', ded.length === 1 && ded[0].verdict === 'correct', JSON.stringify(ded.map(d => d.verdict)))
const stI = C.computeCalibration(C.readClaims(dir), C.readOutcomes(dir))
ok('i5 统计不被重复核对灌水', stI.resolved === 1 && stI.correct === 1 && stI.wrong === 0, JSON.stringify({ r: stI.resolved, c: stI.correct, w: stI.wrong }))
{
  const H = { h: {} }
  const ctx = { tools: { register() {} }, on(ev, fn) { (H.h[ev] ||= []).push(fn) } }
  C.apply(ctx, { dataDir: path.join(tmp, 'i-apply') })
  const stream = (H.h['llm/stream'] || [])[0]
  const d2 = path.join(tmp, "i-apply")
  const outs = () => { try { return fs.readFileSync(path.join(d2, "outcomes.jsonl"), "utf8").split("\n").filter(Boolean).map(x => JSON.parse(x)) } catch { return [] } }
  C.recordClaim(d2, "这次应该真的完成了", 0.9, "")
  stream({ messages: [{ role: "user", content: "好" }, { role: "assistant", content: "上面那句次序错了" }] }, async () => undefined)
  ok("i6 走真钩子：最后一条是 assistant 时不落核对", outs().length === 0, JSON.stringify(outs().map(o => o.verdict)))
  stream({ messages: [{ role: "assistant", content: "都改完了" }, { role: "user", content: "不对，还是报错" }] }, async () => undefined)
  ok("i7 走真钩子：最后一条是 user 纠正时照旧落核对", outs().length === 1 && outs()[0].verdict === "wrong", JSON.stringify(outs().map(o => o.verdict)))
}

ok('i8 闸门本身：来源非 user 一律不追斩', C.shouldRefute('不对，你判断错了', 'assistant') === false && C.shouldRefute('不对', 'tool') === false)
ok('i9 闸门本身：user 的纠正照旧放行，user 的普通话不放行', C.shouldRefute('不对，还是报错', 'user') === true && C.shouldRefute('那继续看下一个文件', 'user') === false)
ok('i10 shouldRefute 不给默认来源：来源不明即不追斩（fail-closed）', C.shouldRefute('其实不是这样的') === false && C.shouldRefute('其实不是这样的', undefined) === false && C.shouldRefute('其实不是这样的', '') === false)
{
  // 0.2.6：autoCapture 的时间窗。线上 c-mx7rymd3-3shg 是 12-03T16:34Z 的判断，
  // 12-04T11:47Z 被打成 wrong —— 隔 19 小时，两者根本无关。
  clear()
  const old = C.recordClaim(dir, '隔天遗留的旧判断', 0.7, '')
  // 把落账时间改到 19 小时前，复刻线上 c-mx7rymd3-3shg 的形状（12-03T16:34Z 判断 / 12-04T11:47Z 被打掉）
  const rows = C.readClaims(dir).map(r => r.id === old.id ? { ...r, at: new Date(Date.now() - 19 * 3600000).toISOString() } : r)
  fs.writeFileSync(path.join(dir, 'claims.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n')
  const before = C.readOutcomes(dir).length
  C.autoCapture(dir, '不对，那个方向错了', log, 'user', 30, Date.now())
  ok('i11 30 分钟窗外的旧判断不被跨天追斩', C.readOutcomes(dir).length === before && C.openClaims(dir).some(c => c.id === old.id), `账本 ${C.readOutcomes(dir).length} 行 / 调用前 ${before}`)
  const fresh = C.recordClaim(dir, '刚下的判断', 0.7, '')
  C.autoCapture(dir, '不对，那个方向错了', log, 'user', 30, Date.now())
  ok('i12 窗内的判断照旧追斩（窗口没把功能关掉）', C.readOutcomes(dir).length === before + 1 && C.readOutcomes(dir).slice(-1)[0].claimId === fresh.id)
}

console.log('\nJ 0.2.7：插件注入的伪用户消息不再冒充主人')
ok('j1 toollog 气泡里带「错了」也不算用户纠正', C.shouldRefute('[工具] Bash err 25字符 上一次那句错了', 'user') === false)
ok('j2 life 的节奏提醒不算纠正', C.shouldRefute('【她自己的节奏】刚才那个判断错了', 'user') === false)
ok('j3 tray 搬运的系统提示不算纠正', C.shouldRefute('[系统提示:]' + String.fromCharCode(10) + '你说错了', 'user') === false)
ok('j4 source.kind 带 plugin: 前缀一律不追斩', C.shouldRefute('不对，其实不是这样', 'user', 'plugin:dsh-agent-life') === false)
ok('j5 主人自己打的字照旧放行（闸门没被关掉）', C.shouldRefute('不对，还是报错', 'user', '') === true && C.shouldRefute('其实不是这样的', 'user', 'user') === true)
ok('j6 围栏内首行的退出码认得、正文里提一句不算（09:22:09 真形状）', C.fenceBody(String.fromCharCode(96, 96, 96) + 'console' + String.fromCharCode(10) + 'Exit code 5' + String.fromCharCode(10) + '取样' + String.fromCharCode(10) + String.fromCharCode(96, 96, 96)).startsWith('Exit code 5') && /^Exit code [1-9]\d*$/m.test(C.fenceBody('文档里写着 Exit code 7 这句话')) === false)
{
  clear()
  C.recordClaim(dir, '这轮应该真改完了', 0.9, '')
  C.autoCapture(dir, '[工具] Bash err 25字符 上次那句错了', C.noop || (() => { }), 'user', 30, Date.now(), '')
  ok('j7 走完整 autoCapture：气泡形状不落 wrong', C.readOutcomes(dir).length === 0, JSON.stringify(C.readOutcomes(dir).map(o => o.verdict)))
  C.autoCapture(dir, '不对，这个判断错了', () => { }, 'user', 30, Date.now(), 'plugin:dsh-agent-toollog')
  ok('j8 走完整 autoCapture：plugin: 来源不落 wrong', C.readOutcomes(dir).length === 0, JSON.stringify(C.readOutcomes(dir).map(o => o.verdict)))
  C.autoCapture(dir, '不对，这个判断错了', () => { }, 'user', 30, Date.now(), 'user')
  ok('j9 真主人的纠正照旧落账（默认关的是证据路径，不是这条）', C.readOutcomes(dir).length === 1 && C.readOutcomes(dir)[0].verdict === 'wrong')
}
ok('j10 证据追斩默认关（历史上它产出过 0 条，关掉不损失数据）', C.autoRefuteByEvidence(dir, { ...CFG, autoRefute: true, autoRefuteEvidence: false }, () => { }, 'x') === null)
{
  clear()
  C.autoClaim(dir, '修好了', CFG, () => { })
  const on = C.autoRefuteByEvidence(dir, { ...CFG, autoRefute: true, autoRefuteEvidence: false }, () => { }, '声明完成后 Bash 跑挂')
  ok('j11 关掉时即便有 open 判断也不落账', on === null && C.readOutcomes(dir).length === 0, JSON.stringify(C.readOutcomes(dir)))
}

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
