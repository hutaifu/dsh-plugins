import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readEvents, appendEvent, aggregate, canWriteJudge, renderIdentity, renderBook, writeBook } from '../index.js'

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'people-')) }
const cfg = { minHeardForJudge: 5, minSpanDaysForJudge: 7, maxPeopleInIdentity: 3, maxBookChars: 3000, maxInjectBytes: 1800 }

function heard(d, who, daysAgo = 0) {
  const e = appendEvent(d, { kind: 'heard', who, text: `${who} 说的话` })
  // 手动把 at 改成 daysAgo 天前（只改测试临时账本，不碰插件逻辑）
  const p = path.join(d, 'events.jsonl')
  const rows = String(fs.readFileSync(p, 'utf8')).trim().split('\n').map(JSON.parse)
  rows[rows.length - 1].at = new Date(Date.now() - daysAgo * 86400000).toISOString()
  fs.writeFileSync(p, rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8')
  return e
}

test('appendEvent 落对象带 id/kind/who/at，readEvents 跳过坏行', () => {
  const d = tmp()
  const e = appendEvent(d, { kind: 'heard', who: '老周', text: '你好' })
  assert.equal(typeof e, 'object')
  assert.ok(e.id && e.kind === 'heard' && e.who === '老周' && e.at)
  fs.appendFileSync(path.join(d, 'events.jsonl'), 'bad\n"str"\n{"id":"x","kind":"heard"}\n')
  assert.equal(readEvents(d).length, 1)
})

test('按人聚合：两人分开，六类事件各归各位', () => {
  const d = tmp()
  heard(d, '老周', 10)
  appendEvent(d, { kind: 'quote', who: '老周', text: '记得那天下雨' })
  appendEvent(d, { kind: 'judge', who: '老周', text: '他挺实在' })
  appendEvent(d, { kind: 'heard', who: '小陈', text: '嗨' })
  const map = aggregate(readEvents(d))
  assert.equal(map.size, 2)
  const z = map.get('老周')
  assert.equal(z.heard.length, 1)
  assert.equal(z.quotes.length, 1)
  assert.equal(z.judges.length, 1)
  assert.ok(lastText(z.quotes).includes('下雨'))
})

function lastText(arr) { return arr.length ? arr[arr.length - 1].text : '' }

test('只数不写：5次+跨7天才写判断，否则不写', () => {
  const d = tmp()
  for (let i = 0; i < 4; i++) heard(d, '老周', 10 - i)
  appendEvent(d, { kind: 'judge', who: '老周', text: '判断A' })
  assert.equal(canWriteJudge(aggregate(readEvents(d)).get('老周'), cfg), false)
  heard(d, '老周', 0) // 第5次，跨10天
  appendEvent(d, { kind: 'judge', who: '老周', text: '判断B' })
  assert.equal(canWriteJudge(aggregate(readEvents(d)).get('老周'), cfg), true)
  const ident = renderIdentity(aggregate(readEvents(d)), cfg)
  assert.match(ident, /判断B/)
  assert.match(ident, /初见/)
})

test('不给分数：渲染里没有好感度/熟悉度字样', () => {
  const d = tmp()
  for (let i = 0; i < 5; i++) heard(d, '老周', 8 - i)
  appendEvent(d, { kind: 'judge', who: '老周', text: '他靠谱' })
  const ident = renderIdentity(aggregate(readEvents(d)), cfg)
  const book = renderBook(aggregate(readEvents(d)), cfg)
  assert.doesNotMatch(ident, /好感度|熟悉度|亲密度/)
  assert.doesNotMatch(book, /好感度|熟悉度|亲密度/)
})

test('身份段最多3人，多的进抄本', () => {
  const d = tmp()
  for (const w of ['甲', '乙', '丙', '丁']) heard(d, w)
  const ident = renderIdentity(aggregate(readEvents(d)), cfg)
  assert.match(ident, /另有 1 人记在抄本里/)
  assert.equal((ident.match(/^- /gm) || []).length, 3)
})

test('抄本可重复生成、删了补回', () => {
  const d = tmp()
  heard(d, '老周')
  writeBook(d, aggregate(readEvents(d)), cfg)
  const p = path.join(d, BOOK_FILE_TMP())
  assert.ok(fs.existsSync(path.join(d, '她认识的人.md')))
  fs.unlinkSync(path.join(d, '她认识的人.md'))
  assert.equal(fs.existsSync(path.join(d, '她认识的人.md')), false)
  writeBook(d, aggregate(readEvents(d)), cfg)
  assert.ok(fs.existsSync(path.join(d, '她认识的人.md')))
})
function BOOK_FILE_TMP() { return '她认识的人.md' }

test('空账本也能渲染，下限低', () => {
  assert.match(renderIdentity(new Map(), cfg), /还没有认识的人/)
  assert.match(renderBook(new Map(), cfg), /还没有认识的人/)
})
