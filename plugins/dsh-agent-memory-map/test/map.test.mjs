import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadNodes, search, health, renderView, renderHtml } from '../index.js'

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'map-'))
  const dirs = {}
  for (const name of ['stance', 'people', 'creation', 'interest']) {
    const d = path.join(root, name)
    fs.mkdirSync(d, { recursive: true })
    dirs[name] = path.join(d, 'events.jsonl')
  }
  const w = (f, objs) => fs.writeFileSync(f, objs.map(o => JSON.stringify(o)).join('\n') + '\n', 'utf8')
  const day = n => new Date(Date.now() - n * 86400000).toISOString()
  w(dirs.stance, [
    { id: 's1', kind: 'judge', text: '我不喜欢被催', at: day(2) },
    { id: 's2', kind: 'reflect', verdict: 'overturn', text: '推翻了催人的判断', at: day(1) },
  ])
  w(dirs.people, [
    { id: 'p1', kind: 'heard', who: '老周', text: '那天下雨', at: day(3) },
    { id: 'p2', kind: 'mismatch', who: '老周', text: '两次说法对不上', at: day(1) },
  ])
  w(dirs.creation, [{ id: 'c1', kind: 'work_new', name: '雨曲', text: '开了一首曲子', at: day(5) }])
  w(dirs.interest, [{ id: 'i1', op: 'add', topic: '深海', text: '想看深海鱼', at: day(40) }])
  return { cfg: { sources: dirs, staleDays: 30, maxNodes: 240, maxTableRows: 40 } }
}

test('loadNodes 聚合四份账本，带来源标记，按时间排序', () => {
  const { cfg } = fixture()
  const nodes = loadNodes(cfg)
  assert.equal(nodes.length, 6)
  assert.ok(nodes.every(n => n._ledger))
  for (let i = 1; i < nodes.length; i++) assert.ok(nodes[i].at >= nodes[i - 1].at)
})

test('搜索 kind:/who:/before:/after: 与正文词', () => {
  const { cfg } = fixture()
  const nodes = loadNodes(cfg)
  assert.ok(search(nodes, 'kind:judge').every(n => n.kind === 'judge'))
  assert.ok(search(nodes, 'who:老周').every(n => n.who === '老周'))
  assert.ok(search(nodes, 'kind:reflect').some(n => n.id === 's2'))
  const before = new Date(Date.now() - 4 * 86400000).toISOString().slice(0, 10)
  assert.ok(search(nodes, 'before:' + before).every(n => n.at.slice(0, 10) < before))
  assert.ok(search(nodes, '催').length >= 1) // 「不喜欢被催」与「推翻了催人的判断」都含「催」
  assert.equal(search(nodes, '完全不相干的词').length, 0)
})

test('体检三组：快忘了/被推翻/矛盾', () => {
  const { cfg } = fixture()
  const h = health(loadNodes(cfg), cfg)
  assert.ok(h.stale >= 1)
  assert.ok(h.overturned >= 1)
  assert.equal(h.contradictions, 1)
  assert.match(h.samples.contradictions[0], /对不上/)
})

test('文本视图：空盘说还空着，有数据列节点', () => {
  const { cfg } = fixture()
  assert.match(renderView([], cfg, ''), /还空着/)
  assert.match(renderView(loadNodes(cfg), cfg, ''), /记忆星图/)
  assert.match(renderView(loadNodes(cfg), cfg, '雨'), /雨曲/)
})

test('导出的 HTML 自包含、无外链、含 SVG 点', () => {
  const { cfg } = fixture()
  const html = renderHtml(loadNodes(cfg), cfg, '')
  assert.match(html, /<!doctype html>/)
  assert.match(html, /<svg/)
  assert.match(html, /class="dot"/)
  assert.match(html, /雨曲/)
  assert.doesNotMatch(html, /<script src=/)
  assert.doesNotMatch(html, /https?:\/\//)
})
