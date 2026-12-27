import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { saveProcedure, readVersions, catalog, runProcedure, fallbacks, rebuildIndexes, renderIdentity, callNameOf, distillCandidate, addCandidate, readCandidates, apply } from '../index.js'
const t = () => fs.mkdtempSync(path.join(os.tmpdir(), 'skill-'))
const cfg = { maxSkillsInIdentity: 5 }

test('存一个操作：写 JSON + 记版本，步骤是数组', () => {
  const d = t()
  const r = saveProcedure(d, '浏览', '查天气', ['打开浏览器', '搜索天气', '读第一条'], { where: 'agent' })
  assert.equal(r.ok, true)
  assert.equal(r.key, '浏览/查天气')
  assert.ok(r.version)
  const v = runProcedure(d, r.key)
  assert.deepEqual(v.steps, ['打开浏览器', '搜索天气', '读第一条'])
  assert.equal(readVersions(d).length, 1)
})

test('同名再存新增版本，不覆盖旧文件', () => {
  const d = t()
  saveProcedure(d, '浏览', '查天气', ['旧步骤'])
  const r2 = saveProcedure(d, '浏览', '查天气', ['新步骤'])
  assert.equal(readVersions(d).length, 2)
  assert.equal(runProcedure(d, '浏览/查天气').steps[0], '新步骤')
  const old = runProcedure(d, '浏览/查天气', readVersions(d)[0].id)
  assert.equal(old.steps[0], '旧步骤')
})

test('catalog 每个操作只列最新版本', () => {
  const d = t()
  saveProcedure(d, 'a', 'x', ['1'])
  saveProcedure(d, 'a', 'x', ['2'])
  saveProcedure(d, 'b', 'y', ['3'], { onAlarm: true })
  const c = catalog(d)
  assert.equal(c.length, 2)
  assert.equal(c.find(s => s.key === 'a/x').note, '第 2 次')
  assert.equal(c.find(s => s.key === 'b/y').onAlarm, true)
})

test('失败回退：返回最近 2 个旧版，且记一笔失败', () => {
  const d = t()
  saveProcedure(d, 'a', 'x', ['v1'])
  saveProcedure(d, 'a', 'x', ['v2'])
  saveProcedure(d, 'a', 'x', ['v3'])
  const fb = fallbacks(d, 'a/x')
  assert.equal(fb.length, 2)
  assert.deepEqual(fb[0].steps, ['v2'])
  assert.deepEqual(fb[1].steps, ['v1'])
  assert.equal(readVersions(d).length, 3) // 回退记录不算 procedure 版本（file 为空）
})

test('目录.md 重写：每个分类一份', () => {
  const d = t()
  saveProcedure(d, '浏览', '查天气', ['1'])
  saveProcedure(d, '浏览', '看评论', ['2'])
  rebuildIndexes(d)
  const p = path.join(d, 'procedures', '浏览', '目录.md')
  assert.ok(fs.existsSync(p))
  const txt = fs.readFileSync(p, 'utf8')
  assert.match(txt, /查天气/)
  assert.match(txt, /看评论/)
})

test('空技能下限低', () => {
  assert.match(renderIdentity([], cfg), /还没有/)
})

// ── v0.2.1：桥接上线后 tools/result 的名字 ─────────────────────
const BR = 'dsh_ntr__acp_tool_call'
const brRes = payload => ({ message: { content: [{ type: 'text', text: 'ok' }] }, exec: { name: BR, arguments: payload } })

test('c1 桥载荷带 command ⇒ Bash（TRAJ_TOOLS 现在大小写不敏感，bash 匹配得上）', () => {
  const cmd = 'cd "D:/x" && node -e "for(const l of ls){console.log(l)}"'
  assert.equal(callNameOf({ name: BR, arguments: cmd + '\n' + JSON.stringify({ command: cmd }) }), 'Bash')
})
test('c2 桥载荷头部是内层真名 ⇒ 用真名', () => {
  assert.equal(callNameOf({ name: BR, arguments: 'WebSearch\n{"query":"x"}' }), 'WebSearch')
  assert.equal(callNameOf({ name: BR, arguments: JSON.stringify({ toolName: 'pwsh', command: 'ls' }) }), 'pwsh')
})
test('c3 解不出 ⇒ 桥，且桥名绝不外流', () => {
  const n = callNameOf({ name: BR, arguments: '{}' })
  assert.equal(n, '桥')
  assert.ok(!/acp_tool_call/.test(n))
})
test('c4 老形状仍有效：exec.tool 是对象 / 是串 / exec.name 直名', () => {
  assert.equal(callNameOf({ tool: { name: 'pwsh' } }), 'pwsh')
  assert.equal(callNameOf({ tool: 'npm' }), 'npm')
  assert.equal(callNameOf({ name: 'write' }), 'write')
  assert.equal(callNameOf({}), '')
})
test('c5 端到端：三个桥式 Bash 调用 → turn 结束落一条候选（旧代码此时候选为 0）', () => {
  const d = t()
  const h = new Map()
  apply({ tools: { register: () => {} }, on: (k, fn) => h.set(k, fn) }, { dataDir: d, minTools: 3 })
  const res = h.get('tools/result'); const stop = h.get('agent/turn-stopping')
  assert.equal(typeof res, 'function'); assert.equal(typeof stop, 'function')
  const cmd = 'npm run build'
  for (let i = 0; i < 3; i++) res({ name: BR, arguments: cmd + '\n' + JSON.stringify({ command: cmd }) }, brRes('').exec && { message: { content: [{ type: 'text', text: 'done' }] } })
  stop()
  const rows = readCandidates(d)
  assert.equal(rows.length, 1, JSON.stringify(rows))
  assert.match(rows[0].steps.join(','), /Bash/)
  assert.ok(!rows[0].steps.some(s => /acp_tool_call|\[object Object\]/.test(s)), rows[0].steps.join(','))
})
test('c6 端到端反向：全解不出名字的桥调用不落候选（宁可不采）', () => {
  const d = t()
  const h = new Map()
  apply({ tools: { register: () => {} }, on: (k, fn) => h.set(k, fn) }, { dataDir: d, minTools: 3 })
  const res = h.get('tools/result'); const stop = h.get('agent/turn-stopping')
  for (let i = 0; i < 4; i++) res({ name: BR, arguments: '自由文本没有 json 尾' }, { message: { content: [{ type: 'text', text: 'done' }] } })
  stop()
  assert.equal(readCandidates(d).length, 0)
})
test('c7 boot 行带版本号 v0.2.1', () => {
  const d = t()
  apply({ tools: { register: () => {} }, on: () => {} }, { dataDir: d })
  assert.match(fs.readFileSync(path.join(d, 'skill.log'), 'utf8'), /boot v0\.2\.1 dir=/)
})
