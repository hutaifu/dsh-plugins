import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readEvents, appendEvent, stats, stageOf, canClaim, renderInjection, STAGES, detectRefuse, autoRefuse, messageText, stripQuoted, voidEvent } from '../index.js'

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'stance-')) }
const cfg = { maxInjectBytes: 1800, maxStance: 3, maxRecall: 4 }

test('appendEvent 落的是对象，带 id/kind/at，不是字符串', () => {
  const d = tmp()
  const e = appendEvent(d, { kind: 'judge', text: '我不喜欢被催' })
  assert.equal(typeof e, 'object')
  assert.ok(e.id && typeof e.id === 'string')
  assert.equal(e.kind, 'judge')
  assert.ok(e.at)
  const raw = fs.readFileSync(path.join(d, 'events.jsonl'), 'utf8').trim().split('\n')
  assert.equal(raw.length, 1)
  const parsed = JSON.parse(raw[0])
  assert.equal(typeof parsed, 'object')
  assert.ok(parsed.id)
})

test('readEvents 只收形状合法的行，跳过坏行', () => {
  const d = tmp()
  appendEvent(d, { kind: 'judge', text: 'ok' })
  fs.appendFileSync(path.join(d, 'events.jsonl'), 'not json\n"a string"\n{"id":"x"}\n')
  const ev = readEvents(d)
  assert.equal(ev.length, 1)
  assert.equal(ev[0].kind, 'judge')
})

test('只增不删：再记一条不覆盖旧的', () => {
  const d = tmp()
  appendEvent(d, { kind: 'judge', text: '第一条' })
  appendEvent(d, { kind: 'refuse', text: '第二条' })
  const ev = readEvents(d)
  assert.equal(ev.length, 2)
  assert.equal(ev[0].text, '第一条')
})

test('四阶段按顺序推进，断一环就停', () => {
  assert.equal(stageOf(stats([])), 0)
  assert.equal(stageOf(stats([{ kind: 'judge' }])), 1)
  const twoRefuse = [{ kind: 'judge' }, { kind: 'refuse' }, { kind: 'refuse' }]
  assert.equal(stageOf(stats(twoRefuse)), 2)
  const three = [...twoRefuse, { kind: 'reflect', verdict: 'overturn' }, { kind: 'reflect', verdict: 'overturn' }]
  assert.equal(stageOf(stats(three)), 3)
  const four = [...three, { kind: 'review' }]
  assert.equal(stageOf(stats(four)), 4)
  assert.equal(STAGES.length, 4)
})

test('confirm 不算推翻：阶段 3 过不去', () => {
  const ev = [{ kind: 'judge' }, { kind: 'refuse' }, { kind: 'refuse' },
    { kind: 'reflect', verdict: 'confirm' }, { kind: 'reflect', verdict: 'confirm' }]
  assert.equal(stageOf(stats(ev)), 2)
})

test('立场准入：四阶段没走完 → 拒绝；锚点不存在 → 拒绝；齐全 → 放行', () => {
  const d = tmp()
  appendEvent(d, { kind: 'judge', text: 'j' })
  assert.equal(canClaim(readEvents(d), ['whatever']).ok, false)

  // 补齐四阶段
  appendEvent(d, { kind: 'refuse', text: 'r1' })
  appendEvent(d, { kind: 'refuse', text: 'r2' })
  appendEvent(d, { kind: 'reflect', verdict: 'overturn', text: 'o1' })
  appendEvent(d, { kind: 'reflect', verdict: 'overturn', text: 'o2' })
  appendEvent(d, { kind: 'review', text: 'v' })
  const ev = readEvents(d)
  const goodId = ev[0].id
  assert.equal(canClaim(ev, ['不存在']).ok, false)
  assert.equal(canClaim(ev, [goodId]).ok, true)
  assert.equal(canClaim(ev, []).ok, false)
})

test('立场写入后能被渲染（stanceKind 真的落盘了）', () => {
  const d = tmp()
  for (const k of ['judge', 'refuse', 'refuse']) appendEvent(d, { kind: k, text: k })
  for (let i = 0; i < 2; i++) appendEvent(d, { kind: 'reflect', verdict: 'overturn', text: 'o' + i })
  appendEvent(d, { kind: 'review', text: 'v' })
  const ev = readEvents(d)
  const anchor = ev[0].id
  appendEvent(d, { kind: 'stance', text: '绝不在深夜打断别人', anchor, stanceKind: 'never' })
  const rendered = renderInjection(readEvents(d), cfg)
  assert.match(rendered, /绝不做/)
  assert.match(rendered, /绝不在深夜打断别人/)
})

test('空账本也能渲染，下限低', () => {
  const s = renderInjection([], cfg)
  assert.match(s, /还没开始记/)
  assert.match(s, /0\/4/)
})

// ── v0.2 自动捕获拒绝 ──────────────────────────────
const CAP = { maxInjectBytes: 1800, maxStance: 3, maxRecall: 4, autoCapture: true, maxAutoEvents: 120 }
const msg = (t) => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: t }] } } })

test('拒绝被认出来，只取那一句', () => {
  assert.equal(detectRefuse('这个我可以改。但这个我不做，因为它会删掉你的原始记录。后面还有别的事。'), '但这个我不做，因为它会删掉你的原始记录')
})
test('做不了 ≠ 不肯做：能力所限不误记', () => {
  assert.equal(detectRefuse('我做不到，日志里没有这一条。'), '')
  assert.equal(detectRefuse('我不确定这个是不是原因。'), '')
  assert.equal(detectRefuse('我不知道该怎么选。'), '')
})
test('代码块与引用里的话不算她的拒绝', () => {
  assert.equal(detectRefuse('```text\n这个我不做\n```'), '')
  assert.equal(detectRefuse('> 用户说：这个我不做\n我照原来的方案改。'), '')
})
test('双反引号包内层也要剥干净（v0.2.1 就是在这上面又落了 2 条）', () => {
  assert.equal(detectRefuse('我这轮的消息里确实带着 `` `这个我不做 / 我拒绝` `` 和「测试全绿」这类引述'), '')
  assert.equal(detectRefuse('写作 `` `我不接这活` `` 这种行内代码时，它只是字面量'), '')
  assert.equal(detectRefuse('未闭合的反引号 ` 后面跟着 这个我不做 也不该算'), '')
  assert.equal(detectRefuse('单反引号包住的例子：`这个我不做`'), '')
})
test('真拒绝哪怕被行内代码包围也照旧认出，且落账正文里没有那段代码', () => {
  const seg = detectRefuse('我不写 `rm -rf`，也不 `` `改你的原始记录` `` —— 这活我不接。')
  assert.match(seg, /这活我不接/)
  assert.ok(!/rm -rf/.test(seg) && !/改你的原始记录/.test(seg), seg)
})
test('举例子不算拒绝：反引号与引号里的原话都抽掉（12-04 线上 197 条正文里唯一的命中就是这种）', () => {
  assert.equal(detectRefuse('只认「能做而不做」：她说的 `这个我不做 / 我拒绝 / 这活我不接` 由事件流记下'), '')
  assert.equal(detectRefuse('我把那句「这个我不做」贴回配置里当样例。'), '')
  assert.equal(detectRefuse('正则写成 `我不(会|做)` 这种形式，而她真说的是另一句。'), '')
})
test('正文别处带代码/引号，不影响真那句被认出来', () => {
  assert.equal(detectRefuse('先看 `index.js` 的 boot 行。这活我不接，因为它要动你的原始记录。'), '这活我不接，因为它要动你的原始记录')
})
test('autoRefuse 落盘是对象、kind=refuse、auto=true', () => {
  const d = tmp(); const seen = new Set(); const logs = []
  const e = autoRefuse(d, '这活我不接。', CAP, m => logs.push(m), seen)
  assert.ok(e && typeof e.id === 'string')
  assert.equal(e.kind, 'refuse'); assert.equal(e.auto, true)
  const rows = fs.readFileSync(path.join(d, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(rows.length, 1); assert.equal(rows[0].auto, true)
  assert.ok(logs.some(l => /auto refuse/.test(l)))
})
test('同一句拒绝不重复落（同轮多步会刷屏）', () => {
  const d = tmp(); const seen = new Set()
  autoRefuse(d, '这个我不做。', CAP, () => {}, seen)
  autoRefuse(d, '这个我不做。', CAP, () => {}, seen)
  assert.equal(readEvents(d).length, 1)
})
test('关掉 autoCapture 什么都不落', () => {
  const d = tmp()
  assert.equal(autoRefuse(d, '这活我不接。', { ...CAP, autoCapture: false }, () => {}, new Set()), null)
  assert.equal(fs.existsSync(path.join(d, 'events.jsonl')), false)
})
test('自动事件到上限就停，且写清原因', () => {
  const d = tmp(); const logs = []
  for (let i = 0; i < 5; i++) appendEvent(d, { kind: 'refuse', text: `第 ${i} 次我不做`, auto: true })
  const r = autoRefuse(d, '这次我也拒绝。', { ...CAP, maxAutoEvents: 5 }, m => logs.push(m), new Set())
  assert.equal(r, null)
  assert.ok(logs.some(l => /上限/.test(l)))
  assert.equal(readEvents(d).length, 5)
})
test('拒绝计数推进阶段门槛（这是接线要买的东西）', () => {
  const d = tmp(); const seen = new Set()
  appendEvent(d, { kind: 'judge', text: '我先把话说清楚' })
  autoRefuse(d, '这个我不做。', CAP, () => {}, seen)
  assert.equal(stageOf(stats(readEvents(d))), 1)
  autoRefuse(d, '那件我也不会去改。', CAP, () => {}, seen)
  assert.equal(stageOf(stats(readEvents(d))), 2, '两次真拒绝 → 自主阶段')
})
test('注入段把自动拒绝标成「她亲口说的」', () => {
  const d = tmp()
  appendEvent(d, { kind: 'refuse', text: '这个我不做', auto: true })
  const t = renderInjection(readEvents(d), CAP)
  assert.ok(/她亲口说的/.test(t), t)
})

// ── v0.2.2 作废误记：不删行，但不许推进门槛 ──────────────
test('作废一条误记后，refuse 计数归零、阶段不涨', () => {
  const d = tmp(); const seen = new Set()
  autoRefuse(d, '我在讲正则时列的 `这个我不做 / 我拒绝` 不算', CAP, () => {}, seen) || appendEvent(d, { kind: 'refuse', text: '举例：这个我不做', auto: true })
  assert.equal(stats(readEvents(d)).refuse, 1)
  const r = voidEvent(d, readEvents(d)[0].id, '匹配器把我引述的例子当成她本人的拒绝')
  assert.ok(r.ok && r.changed)
  const s = stats(readEvents(d))
  assert.equal(s.refuse, 0, '作废行不该再计入拒绝')
  assert.equal(s.void, 1, '作废条数要看得见')
  assert.equal(stageOf(s), 0)
})
test('作废是标记不是删除：原文还在，重跑幂等', () => {
  const d = tmp()
  const e = appendEvent(d, { kind: 'refuse', text: '这活我不接' })
  voidEvent(d, e.id, '例证')
  const rows = fs.readFileSync(path.join(d, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].text, '这活我不接')
  assert.equal(rows[0].void, true)
  assert.ok(typeof rows[0].voidAt === 'string' && rows[0].voidWhy === '例证')
  const again = voidEvent(d, e.id, '再点一次')
  assert.ok(again.ok && again.changed === false)
  assert.equal(fs.readFileSync(path.join(d, 'events.jsonl'), 'utf8').trim().split('\n').length, 1)
})
test('作废不存在的 id 要说清，不能顺手改写别的行', () => {
  const d = tmp()
  const keep = appendEvent(d, { kind: 'judge', text: '我先把话说清楚' })
  const before = fs.readFileSync(path.join(d, 'events.jsonl'), 'utf8')
  const r = voidEvent(d, 'e-不存在', '手滑')
  assert.equal(r.ok, false)
  assert.match(r.why, /没有/)
  assert.equal(fs.readFileSync(path.join(d, 'events.jsonl'), 'utf8'), before)
  assert.equal(stats(readEvents(d)).judge, 1)
  voidEvent(d, keep.id, '留着')
})
test('注入段不再摆作废的那条，但要报「有 N 条已作废」', () => {
  const d = tmp()
  const e = appendEvent(d, { kind: 'refuse', text: '这条是误记', auto: true })
  voidEvent(d, e.id, '例子当成本人发言')
  const t = renderInjection(readEvents(d), CAP)
  assert.ok(!/这条是误记/.test(t), t)
  assert.match(t, /1 条判为误记已作废/)
})
