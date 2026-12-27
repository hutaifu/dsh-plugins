import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readEvents, appendEvent, aggregate, renderIdentity, renderBook, writeBook } from '../index.js'
const t = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cr-'))
const cfg = { maxInjectBytes: 1600, maxWorksInIdentity: 3, maxBookChars: 3000 }

test('作品事件是对象带 id/kind/at，坏行跳过', () => {
  const d = t()
  const e = appendEvent(d, { kind: 'work_new', worksKind: 'song', name: '雨' })
  assert.ok(e.id && e.kind === 'work_new' && e.at)
  fs.appendFileSync(path.join(d, 'events.jsonl'), 'bad\n{"id":"x"}\n')
  assert.equal(readEvents(d).length, 1)
})

test('状态由事件推出：默认进行中 / 完成 / 放下', () => {
  const d = t()
  const w1 = appendEvent(d, { kind: 'work_new', worksKind: 'story', name: '未完成' })
  const w2 = appendEvent(d, { kind: 'work_new', worksKind: 'song', name: '完成了' })
  appendEvent(d, { kind: 'work_done', work: w2.id, text: '收尾' })
  const w3 = appendEvent(d, { kind: 'work_new', worksKind: 'draw', name: '放下了' })
  appendEvent(d, { kind: 'work_drop', work: w3.id, text: '不想做了' })
  const m = aggregate(readEvents(d))
  assert.equal(m.get(w1.id).state, 'in-progress')
  assert.equal(m.get(w2.id).state, 'done')
  assert.equal(m.get(w3.id).state, 'dropped')
})

test('版本计数：出两版算两版，只增不删', () => {
  const d = t()
  const w = appendEvent(d, { kind: 'work_new', worksKind: 'film', name: '短片' })
  appendEvent(d, { kind: 'work_version', work: w.id, text: '第一版' })
  appendEvent(d, { kind: 'work_version', work: w.id, text: '第二版' })
  const m = aggregate(readEvents(d))
  assert.equal(m.get(w.id).versions.length, 2)
  assert.equal(readEvents(d).length, 3)
})

test('名字来自她自己起的 name，不是模型名', () => {
  const d = t()
  appendEvent(d, { kind: 'work_new', worksKind: 'other', name: '无名小调' })
  const ident = renderIdentity(aggregate(readEvents(d)), cfg)
  assert.match(ident, /《无名小调》/)
})

test('抄本可重复生成、删了补回', () => {
  const d = t()
  appendEvent(d, { kind: 'work_new', worksKind: 'story', name: 'X' })
  const f = path.join(d, '她的东西.md')
  writeBook(d, aggregate(readEvents(d)), cfg)
  assert.ok(fs.existsSync(f))
  fs.unlinkSync(f)
  writeBook(d, aggregate(readEvents(d)), cfg)
  assert.ok(fs.existsSync(f))
  assert.match(fs.readFileSync(f, 'utf8'), /《X》/)
})

test('放下后东西还在，抄本写明没删', () => {
  const d = t()
  const w = appendEvent(d, { kind: 'work_new', worksKind: 'song', name: '旧曲' })
  appendEvent(d, { kind: 'work_drop', work: w.id, text: '放着吧' })
  const book = renderBook(aggregate(readEvents(d)), cfg)
  assert.match(book, /放下了/)
  assert.match(book, /没删/)
})

test('空账本下限低', () => {
  assert.match(renderIdentity(new Map(), cfg), /还没留下东西/)
  assert.match(renderBook(new Map(), cfg), /还没留下东西/)
})
