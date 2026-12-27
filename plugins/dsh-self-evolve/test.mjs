/**
 * dsh-self-evolve v0.3 自检：结果驱动的死循环是否真的剪断了
 * 跑：node test.mjs（写到临时目录，绝不碰 D:/AI/memory/hub 生产账本）
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evolve-test-'))
process.env.DSH_EVOLVE_HUB = tmp
const E = await import('./index.js')
const HUB = tmp
const read = (f) => {
  try { return fs.readFileSync(path.join(HUB, f), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) } catch { return [] }
}
const clear = () => { for (const f of ['evolve-events.jsonl', 'evolve-ledger.jsonl', 'evolve-stats.jsonl', 'evolve-signals.jsonl', 'evolve-state.json']) { try { fs.rmSync(path.join(HUB, f)) } catch {} } }

let pass = 0, fail = 0
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log(`  ✓ ${name}`) } else { fail++; console.log(`  ✗ ${name}${extra ? ' —— ' + extra : ''}`) } }

console.log(`临时账本 ${tmp}`)

// ── A. 观测口径 ──────────────────────────────
console.log('\nA 观测口径')
ok('a1 执行类工具算可观测', E.isObservable('bash') && E.isObservable('git') && E.isObservable('npm'))
ok('a2 只读工具不算（成功不证明规则有用）', !E.isObservable('read_file') && !E.isObservable('ls'))
ok('a3 工具桥算可观测', E.isObservable('dsh_ntr__acp_tool_call'))
ok('a4 桥归一化成 bridge，不假装知道真名', E.normTool('dsh_ntr__acp_tool_call') === 'bridge')
ok('a5 真名原样保留', E.normTool('bash') === 'bash')

// ── B. 事实无条件落盘（v0.2 的核心缺陷）─────
console.log('\nB 事实无条件落盘')
clear()
E.recordEvent('bash', false, 'exit 1')
E.recordEvent('bash', true, '')
const ev = read('evolve-events.jsonl')
ok('b1 没有待验证规则也落了盘', ev.length === 2, `实际 ${ev.length}`)
ok('b2 事件形状完好', ev.every(e => typeof e.tool === 'string' && typeof e.ok === 'boolean' && !Number.isNaN(Date.parse(e.at))))
ok('b3 成败被如实区分', ev[0].ok === false && ev[1].ok === true)

// ── C. 反复失败自动长候选 ────────────────────
console.log('\nC 反复失败自动长候选')
clear()
for (let i = 0; i < 3; i++) E.recordEvent('pytest', false, 'assert fail')
const cand = E.autoCand('pytest')
const led = read('evolve-ledger.jsonl')
ok('c1 三条失败长出一条候选', !!cand && led.length === 1, `cand=${cand && cand.id}`)
ok('c2 候选形状完好', !!cand && typeof cand.id === 'string' && cand.kind === 'cand' && cand.src === 'fail:pytest' && cand.hits === 0 && cand.misses === 0)
ok('c3 规则正文带真实计数', !!cand && new RegExp(`pytest.*失败 3 次`).test(cand.text), cand && cand.text)
ok('c4 候选进了待验证队列（这才是环闭上）', read('evolve-state.json').some(r => r.id === cand?.id))
ok('c5 同一摩擦不重复长', E.autoCand('pytest') === null && read('evolve-ledger.jsonl').length === 1)
ok('c6 只失败两次不长规则', (() => { clear(); E.recordEvent('t2', false); E.recordEvent('t2', false); return E.autoCand('t2') === null && read('evolve-ledger.jsonl').length === 0 })())
ok('c7 桥失败不长（不知道是哪个工具）', (() => { clear(); for (let i = 0; i < 5; i++) E.recordEvent('bridge', false); return E.autoCand('bridge') === null && read('evolve-ledger.jsonl').length === 0 })())
ok('c8 成功不计入失败', (() => { clear(); for (let i = 0; i < 5; i++) E.recordEvent('t3', true); return E.autoCand('t3') === null })())

// ── D. 窗口与开关 ────────────────────────────
console.log('\nD 窗口与开关')
clear()
const old = new Date(Date.now() - 130 * 60000).toISOString() // 超出默认 120 分钟窗口
fs.appendFileSync(path.join(HUB, 'evolve-events.jsonl'), Array(3).fill(JSON.stringify({ tool: 'docker', ok: false, at: old })).join('\n') + '\n')
ok('d1 窗口外的失败不算（陈旧摩擦不复用）', E.recentFailures('docker') === 0 && E.autoCand('docker') === null)
clear()
E.apply({ tools: { register: () => {} }, on: () => {} }, { autoCand: false })
for (let i = 0; i < 5; i++) E.recordEvent('make', false, 'x')
ok('d2 关掉 autoCand 只留事实', E.autoCand('make') === null && read('evolve-events.jsonl').length === 5)
E.apply({ tools: { register: () => {} }, on: () => {} }, {})
ok('d3 开回来能长', (() => { for (let i = 0; i < 3; i++) E.recordEvent('cargo', false); return E.autoCand('cargo') !== null })())

// ── E. 长出来的规则能被真实结果验证 ──────────
console.log('\nE 规则被验证')
clear()
for (let i = 0; i < 3; i++) E.recordEvent('eslint', false, 'err')
const r = E.autoCand('eslint')
E.recordSignal(r.id, 'pos', 'eslint 成功')
E.recordSignal(r.id, 'pos', 'eslint 成功')
E.applySignals()
const after = read('evolve-ledger.jsonl').find(x => x.id === r.id)
ok('e1 信号绑到了自动长出的候选上', !!after && (after.signalHits || 0) >= 1, JSON.stringify(after))
ok('e2 验证够次数才升 committed', after && after.kind === 'committed', after && after.kind)

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
