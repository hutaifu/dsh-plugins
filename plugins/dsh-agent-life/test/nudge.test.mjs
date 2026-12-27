import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { shouldNudge, writeNudgeState, appendEvent } from '../index.js'

const t = () => fs.mkdtempSync(path.join(os.tmpdir(), 'nudge-'))
const base = { autoNudge: true, gapMinutes: 120, perDay: 3, quietFrom: 23, quietTo: 8,
  stanceFile: '', interestFile: '', creationFile: '', maxTopics: 4 }
function withTopics(dir, cfg) {
  const f = path.join(dir, 'int.jsonl')
  fs.writeFileSync(f, JSON.stringify({ id: 'i1', op: 'add', topic: '深海', at: new Date().toISOString() }) + '\n')
  return { ...cfg, interestFile: f }
}

test('有选题、无计划、白天 → 接力', () => {
  const d = t(); const cfg = withTopics(d, base)
  const r = shouldNudge(d, cfg, [], new Date('2026-12-01T10:00:00Z'))
  assert.equal(r.ok, true)
  assert.ok(r.state.count === 1)
})

test('已有在做的计划 → 不接力', () => {
  const d = t(); const cfg = withTopics(d, base)
  appendEvent(d, { kind: 'plan', text: '看星图', until: '2030-01-01T00:00' })
  const ev = JSON.parse(fs.readFileSync(path.join(d, 'events.jsonl'), 'utf8'))
  const r = shouldNudge(d, cfg, [ev], new Date('2026-12-01T10:00:00Z'))
  assert.equal(r.ok, false); assert.equal(r.why, '已有在做的计划')
})

test('安静时段 → 不接力', () => {
  const d = t(); const cfg = withTopics(d, base)
  // 用本地时间构造凌晨 1 点（代码按 getHours() 本地时区判安静时段）
  const local1am = new Date(2026, 11, 1, 1, 0, 0)
  const r = shouldNudge(d, cfg, [], local1am)
  assert.equal(r.ok, false); assert.equal(r.why, 'quiet hours')
})

test('间隔不够 → 不接力', () => {
  const d = t(); const cfg = withTopics(d, base)
  writeNudgeState(d, { lastAt: '2026-12-01T09:00:00Z', day: '2026-12-01', count: 1 })
  const r = shouldNudge(d, cfg, [], new Date('2026-12-01T10:00:00Z'))
  assert.equal(r.ok, false); assert.equal(r.why, 'gap')
})

test('当天次数用满 → 不接力；隔天归零', () => {
  const d = t(); const cfg = withTopics(d, base)
  writeNudgeState(d, { lastAt: '2026-12-01T06:00:00Z', day: '2026-12-01', count: 3 })
  assert.equal(shouldNudge(d, cfg, [], new Date('2026-12-01T10:00:00Z')).why, 'perDay')
  assert.equal(shouldNudge(d, cfg, [], new Date('2026-12-02T10:00:00Z')).ok, true)
})

test('autoNudge 关 → 一律不接力（默认安全）', () => {
  const d = t(); const cfg = withTopics(d, { ...base, autoNudge: false })
  assert.equal(shouldNudge(d, cfg, [], new Date('2026-12-01T10:00:00Z')).ok, false)
})

test('没有选题 → 不接力', () => {
  const d = t()
  assert.equal(shouldNudge(d, base, [], new Date('2026-12-01T10:00:00Z')).ok, false)
})
