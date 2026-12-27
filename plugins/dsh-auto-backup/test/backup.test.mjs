import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { scrub, snapshot, prune, list, renderList } from '../index.js'

function fixture(n = 3) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bak-'))
  const src = path.join(root, 'soul', 'events.jsonl')
  fs.mkdirSync(path.dirname(src), { recursive: true })
  fs.writeFileSync(src, '{"id":"e1","kind":"judge","text":"我不喜欢被催"}\nSESSDATA=abcdef123456\n', 'utf8')
  return {
    cfg: {
      dataDir: path.join(root, 'backup'), keep: n, maxList: 10, profileFile: '',
      sources: [['soul/events', src]],
    }, root, src,
  }
}

test('scrub 把凭据值换成 ***，正文保留', () => {
  assert.match(scrub('SESSDATA=abcdef123456'), /SESSDATA=\*\*\*/)
  assert.doesNotMatch(scrub('SESSDATA=abcdef123456'), /abcdef123456/)
  assert.match(scrub('token: xyz'), /token=\*\*\*/)
  assert.match(scrub('我写了一句判断'), /判断/)
})

test('snapshot 只复制白名单，清单带文件数与 scrubbed 标记', () => {
  const { cfg, src } = fixture()
  const m = snapshot(cfg, new Date('2026-11-30T12:00:00Z'))
  assert.ok(m.id && m.files.length === 1 && m.scrubbed === true)
  const dest = path.join(cfg.dataDir, m.id, 'soul', 'events.bak')
  const data = fs.readFileSync(dest, 'utf8')
  assert.match(data, /我不喜欢被催/)
  assert.doesNotMatch(data, /abcdef123456/)
  // 源文件没被动
  assert.match(fs.readFileSync(src, 'utf8'), /abcdef123456/)
})

test('prune 只留最近 keep 份，且只删自己命名格式的目录', () => {
  const { cfg } = fixture(2)
  fs.mkdirSync(cfg.dataDir, { recursive: true })
  for (const id of ['2026-11-28T00-00-00', '2026-11-29T00-00-00', '2026-11-30T00-00-00', 'other-dir']) {
    fs.mkdirSync(path.join(cfg.dataDir, id), { recursive: true })
    fs.writeFileSync(path.join(cfg.dataDir, id, 'manifest.json'), JSON.stringify({ id, at: id.replace(/-/g, ':') }), 'utf8')
  }
  const removed = prune(cfg)
  assert.ok(removed.length >= 1)
  assert.ok(fs.existsSync(path.join(cfg.dataDir, 'other-dir')))
  const remain = fs.readdirSync(cfg.dataDir, { withFileTypes: true }).filter(d => /^2026-/.test(d.name)).map(d => d.name)
  assert.equal(remain.length, 2)
})

test('list 按时间倒序，只列不恢复', () => {
  const { cfg } = fixture()
  snapshot(cfg, new Date('2026-11-29T00:00:00Z'))
  snapshot(cfg, new Date('2026-11-30T00:00:00Z'))
  const rows = list(cfg)
  assert.equal(rows.length, 2)
  assert.ok(rows[0].at > rows[1].at)
  assert.match(renderList(rows), /不自动恢复/)
})

test('空目录下限低', () => {
  const { cfg } = fixture()
  assert.match(renderList(list(cfg)), /还没有快照/)
})
