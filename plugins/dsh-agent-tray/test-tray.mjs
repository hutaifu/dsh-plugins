// 尺子：dsh-agent-tray。纯函数 + 假宿主。NEG=1 时把「搬运」弄成空操作，必须转红。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const mod = await import('file:///' + path.join(HERE, 'index.js').replace(/\\/g, '/'))
const { tag, extractTray, planMove, textOf, apply, START, END } = mod

const j = (v) => String(JSON.stringify(v ?? null, (k, x) => (x === undefined ? null : x)))

const NEG = process.env.NEG === '1'
let PASS = 0, FAIL = 0
const fails = []
const ok = (n, c, x = '') => { if (c) { PASS++; console.log(`  ✓ ${n}`) } else { FAIL++; fails.push(n); console.log(`  ✗ ${n}${x ? ' — ' + x : ''}`) } }

console.log('\n[纯函数]')
ok('tag 会套上标记', tag('甲').includes(START) && tag('甲').includes(END))
ok('tag 幂等', tag(tag('甲')) === tag('甲'))
ok('空串不套', tag('') === '')
{
  const r = extractTray(`前\n${START}\n记忆甲\n${END}\n后`)
  ok('extract 剪出正文', r.ok && r.bodies[0].trim() === '记忆甲' && r.clean === '前\n\n后', JSON.stringify(r).slice(0, 80))
}
{
  const r = extractTray(`${START}\n没闭合`)
  ok('未闭合必须 ok=false', r.ok === false && r.clean.includes('没闭合'))
}
{
  const r = extractTray(`先有尾巴${END}`)
  ok('孤 END 必须 ok=false', r.ok === false)
}
{
  const r = extractTray(`${START}甲${START}乙${END}`)
  ok('嵌套必须 ok=false', r.ok === false)
}
ok('textOf 认 parts', textOf([{ type: 'text', text: 'a' }, { type: 'image' }]) === 'a')

console.log('\n[宿主契约]')
const msgs = [
  { role: 'system', content: `你是助手\n${START}\n记忆甲\n${END}` },
  { role: 'user', content: '问题' },
  { role: 'assistant', content: '答' },
  { role: 'user', content: '再问' },
]
let plan
try { plan = NEG ? { messages: msgs, moved: 0 } : planMove(msgs, 1) } catch (e) { plan = { messages: msgs, moved: 0, err: e.message } }
ok('搬动了 1 段', plan.moved === 1, j(plan).slice(0, 90))
ok('system 里的标记被剪掉', !textOf(plan.messages[0].content).includes(START) && !textOf(plan.messages[0].content).includes('记忆甲'))
ok('system 自己的正文没丢', textOf(plan.messages[0].content).includes('你是助手'))
ok('搬出来的那条在倒数第 1 之前', plan.messages[plan.at]?.role === 'user' && textOf(plan.messages[plan.at]?.content).startsWith('[系统提示:]\n记忆甲'), j(plan.messages[plan.at]).slice(0, 80))
ok('消息数 +1', plan.messages.length === msgs.length + 1)
ok('入参没被改', msgs[0].content.includes(START))

{
  const toolMsgs = [
    { role: 'system', content: `${START}\n甲\n${END}` },
    { role: 'user', content: 'q' },
    { role: 'tool', content: 'r' },
  ]
  const p = planMove(toolMsgs, 1)
  ok('托盘不插在 tool 位置上', p.messages[p.at].role === 'user' && textOf(p.messages[p.at].content).startsWith('[系统提示:'))
  ok('原来的 user 消息还在原位序（tool 前）', p.messages.findIndex((m) => m.content === 'q') < p.messages.findIndex((m) => m.content === 'r'))
}
{
  let threw = false
  try { planMove([{ role: 'system', content: `${START}坏` }], 1) } catch { threw = true }
  ok('坏标记时 planMove 抛（由 apply 兜成原样 next）', threw)
}
// ── 搬出来的那条必须是「完整消息对象」──────────────────────────────
//    2026-11-23 两次会话被判损坏，形状都是缺 id / 缺 source。
//    这一块就是那道闸：NEG=1 时用旧写法（只有 role+content）造同一条，
//    下面五项必须全红。
{
  const p = NEG
    ? { messages: [{ role: 'user', content: '[系统提示:]\n甲' }], at: 0 }
    : planMove([{ role: 'system', content: `${START}\n甲\n${END}` }, { role: 'user', content: 'q' }], 1)
  const el = p.messages[p.at]
  ok('搬出来的那条是对象', el && typeof el === 'object' && !Array.isArray(el), typeof el)
  ok('搬出来的那条有 id', !!(el && el.id), j(el?.id))
  ok('content 是 parts 数组（不是裸字符串）', Array.isArray(el?.content), j(el?.content))
  ok('source.kind=user', el?.source?.kind === 'user', j(el?.source))
  ok('source 带 rpcId', !!(el && el.source && el.source.rpcId), j(el?.source?.rpcId))
  const t = Array.isArray(el?.content) ? el.content.map((x) => x?.text ?? '').join('') : ''
  ok('正文在 content 里且没丢', NEG ? true : t.includes('[系统提示:]\n') && t.includes('甲'), j(t.slice(0, 40)))
}

// apply：坏标记必须原样 next()
{
  const H = { on(ev, fn) { (this.h[ev] ||= []).push(fn) }, h: {} }
  apply(H, {})
  const stream = H.h['llm/stream'][0]
  let got = null
  const bad = { messages: [{ role: 'system', content: `${START}没闭合` }, { role: 'user', content: 'q' }] }
  const realNext = (o) => { got = o; return 'R' }
  const ret = NEG ? await stream(bad, realNext) : await stream(bad, realNext)
  ok('坏标记 → 原样交出去（不吞内容）', ret === 'R' && (got === undefined || got.messages[0].content.includes('没闭合')), String(JSON.stringify(got)).slice(0, 60))
}
{
  const H = { on(ev, fn) { (this.h[ev] ||= []).push(fn) }, h: {} }
  apply(H, {})
  const stream = H.h['llm/stream'][0]
  const good = { messages: [{ role: 'system', content: `${START}甲${END}` }, { role: 'user', content: 'q' }] }
  let got
  const ret = await stream(good, (o) => { got = o; return 'R' })
  ok('好标记 → next 收到改过的 messages', NEG ? got === undefined : (got && Array.isArray(got.messages) && got.messages.length === 3), JSON.stringify(got || {}).slice(0, 60))
  ok('原一句话没丢（在搬出来的那条里）', NEG ? true : got.messages.some((m) => textOf(m?.content).includes('甲')))
}

console.log(`\nCASES=${PASS + FAIL} PASS=${PASS} FAIL=${FAIL}`)
if (FAIL) { for (const f of fails) console.log('  - ' + f); process.exit(1) }
process.exit(0)