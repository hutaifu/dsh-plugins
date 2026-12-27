import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readEvents, appendEvent, currentPlan, hotInterests, recentStances, renderLife } from '../index.js'
const t = () => fs.mkdtempSync(path.join(os.tmpdir(), 'life-'))
const cfg = { maxInjectBytes: 1400, maxTopics: 4, stanceFile: '', interestFile: '', creationFile: '' }

test('事件是对象带 id/kind/at；只收合法种类', () => {
  const d = t()
  const e = appendEvent(d, { kind: 'plan', text: '看文档', until: '2026-12-01T09:00' })
  assert.ok(e.id && e.kind === 'plan' && e.at)
  fs.appendFileSync(path.join(d, 'events.jsonl'), 'bad\n"str"\n{"id":"x","kind":"weird"}\n')
  assert.equal(readEvents(d).length, 1)
})

test('当前计划：取最后一条，判过期与剩余小时', () => {
  const d = t()
  appendEvent(d, { kind: 'plan', text: '旧的', until: '2020-01-01T00:00' })
  const future = new Date(Date.now() + 3 * 3600000).toISOString()
  appendEvent(d, { kind: 'plan', text: '看星图', until: future })
  const p = currentPlan(readEvents(d))
  assert.equal(p.text, '看星图')
  assert.equal(p.overdue, false)
  assert.ok(p.hoursLeft >= 2 && p.hoursLeft <= 3)
  const old = currentPlan(readEvents(d), Date.parse('2030-01-01'))
  assert.equal(old.overdue, true)
})

test('兴趣选题：加分减分、过滤过期与冷却', () => {
  const root = t()
  const f = path.join(root, 'int.jsonl')
  const now = Date.now()
  const rows = [
    { id: 'i1', op: 'add', topic: '深海', at: new Date(now - 3600000).toISOString() },
    { id: 'i2', op: 'feed', topic: '深海', at: new Date(now - 1800000).toISOString() },
    { id: 'i3', op: 'add', topic: '星星', at: new Date(now - 86400000 * 20).toISOString() },
    { id: 'i4', op: 'cool', topic: '冷的', at: new Date(now - 3600000).toISOString() },
  ]
  fs.writeFileSync(f, rows.map(r => JSON.stringify(r)).join('\n') + '\n')
  const list = hotInterests(f, cfg)
  assert.equal(list.length, 1)
  assert.equal(list[0].topic, '深海')
  assert.equal(list[0].score, 2)
})

test('立场选题：只读最近的判断/立场', () => {
  const root = t()
  const f = path.join(root, 'st.jsonl')
  fs.writeFileSync(f, [
    { id: 's1', kind: 'judge', text: '我不喜欢被催' },
    { id: 's2', kind: 'stance', text: '绝不深夜打扰' },
    { id: 's3', kind: 'scar', text: '不该记这个' },
  ].map(r => JSON.stringify(r)).join('\n') + '\n')
  const s = recentStances(f, cfg)
  assert.equal(s.length, 2)
  assert.ok(s.includes('我不喜欢被催'))
  assert.ok(!s.includes('不该记这个'))
})

test('注入：无计划说还没定；有计划+话题显示；选题来自别家账本', () => {
  const root = t()
  const d = path.join(root, 'life'); fs.mkdirSync(d, { recursive: true })
  const int = path.join(root, 'int.jsonl')
  fs.writeFileSync(int, JSON.stringify({ id: 'i1', op: 'add', topic: '深海', at: new Date().toISOString() }) + '\n')
  const c = { ...cfg, interestFile: int }
  appendEvent(d, { kind: 'plan', text: '看星图', until: new Date(Date.now() + 7200000).toISOString() })
  const block = renderLife(readEvents(d), c)
  assert.match(block, /正在做：看星图/)
  assert.match(block, /兴趣·深海/)
  assert.match(renderLife([], c), /还没定接下来做什么/)
})

test('空账本下限低', () => {
  assert.match(renderLife([], cfg), /她的节奏/)
})
