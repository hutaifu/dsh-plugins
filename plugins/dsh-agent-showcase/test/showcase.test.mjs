import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { works, renderWork, renderIndex } from '../index.js'

function creation() {
  return [
    { id: 'w1', kind: 'work_new', worksKind: 'song', name: '雨曲', at: '2026-11-30T10:00:00Z' },
    { id: 'v1', kind: 'work_version', work: 'w1', text: '第一段旋律', at: '2026-11-30T11:00:00Z' },
    { id: 'd1', kind: 'work_done', work: 'w1', text: '收尾了', at: '2026-11-30T12:00:00Z' },
  ]
}

test('works 聚合：版本/状态/收尾语', () => {
  const w = works(creation()).get('w1')
  assert.equal(w.name, '雨曲')
  assert.equal(w.kind, 'song')
  assert.equal(w.state, 'done')
  assert.equal(w.versions.length, 1)
  assert.ok(w.notes.some(n => n.text === '收尾了'))
})

test('renderWork 自包含、有名字、有版本、无外链、转义', () => {
  const w = works(creation()).get('w1')
  const html = renderWork(w)
  assert.match(html, /<!doctype html>/)
  assert.match(html, /《雨曲》/)
  assert.match(html, /第一段旋律/)
  assert.match(html, /<style>/)
  assert.doesNotMatch(html, /<script src=/)
  assert.doesNotMatch(html, /https?:\/\//)
})

test('HTML 注入被转义', () => {
  const ev = [{ id: 'w2', kind: 'work_new', worksKind: 'story', name: '<script>x</script>', at: '' }]
  const html = renderWork(works(ev).get('w2'))
  assert.doesNotMatch(html, /<script>x<\/script>/)
  assert.match(html, /&lt;script&gt;/)
})

test('renderIndex 列出作品；空列表也能渲染', () => {
  const list = [...works(creation()).values()].map(w => ({ ...w, file: '作品-雨曲-w1.html' }))
  assert.match(renderIndex(list), /雨曲/)
  assert.match(renderIndex([]), /还没有留下东西/)
})
