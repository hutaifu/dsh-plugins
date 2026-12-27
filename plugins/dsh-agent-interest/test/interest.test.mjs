import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readEvents, appendEvent, topics, renderTopics } from '../index.js'
const t = () => fs.mkdtempSync(path.join(os.tmpdir(), 'int-'))
const cfg = { hotDays: 14, maxTopics: 8 }

test('事件是对象带 id/op/topic/at，坏行跳过', () => {
  const d = t()
  const e = appendEvent(d, { op: 'add', topic: '深海鱼', text: '想看' })
  assert.ok(e.id && e.op === 'add' && e.topic === '深海鱼' && e.at)
  fs.appendFileSync(path.join(d, 'events.jsonl'), 'bad\n{"id":"x","op":"add"}\n')
  assert.equal(readEvents(d).length, 1)
})

test('热度：add/feed 加分、cool 减分、排序按分', () => {
  const d = t()
  appendEvent(d, { op: 'add', topic: 'A' })
  appendEvent(d, { op: 'feed', topic: 'A' })
  appendEvent(d, { op: 'add', topic: 'B' })
  appendEvent(d, { op: 'cool', topic: 'B' })
  const list = topics(readEvents(d), cfg)
  const a = list.find(x => x.topic === 'A'), b = list.find(x => x.topic === 'B')
  assert.equal(a.score, 2)
  assert.equal(b.score, -1)
  assert.equal(list[0].topic, 'A')
})

test('冷却按 hotDays 过滤陈旧兴趣', () => {
  const d = t()
  const e = appendEvent(d, { op: 'add', topic: '旧的' })
  const p = path.join(d, 'events.jsonl')
  const rows = JSON.parse(fs.readFileSync(p, 'utf8').trim())
  rows.at = new Date(Date.now() - 30 * 86400000).toISOString()
  fs.writeFileSync(p, JSON.stringify(rows) + '\n')
  assert.equal(topics(readEvents(d), cfg).length, 0)
  appendEvent(d, { op: 'feed', topic: '新的' })
  assert.equal(topics(readEvents(d), cfg).length, 1)
})

test('只增不删：cool 之后账本还在，只是分降了', () => {
  const d = t()
  appendEvent(d, { op: 'add', topic: 'X' })
  appendEvent(d, { op: 'cool', topic: 'X' })
  assert.equal(readEvents(d).length, 2)
})

test('渲染：无热题写暂时没有，有热题列出', () => {
  assert.match(renderTopics([], cfg), /暂时没有/)
  const d = t()
  appendEvent(d, { op: 'add', topic: '星星' })
  const list = topics(readEvents(d), cfg)
  assert.match(renderTopics(list, cfg), /星星/)
})

test('空账本下限低', () => {
  assert.equal(topics([], cfg).length, 0)
})
