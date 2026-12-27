/**
 * dsh-inject-audit 自测：零依赖、真跑账本（临时目录），断言**形状**优先。
 * 跑法：node test.mjs
 */
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as P from './index.js'

let pass = 0, fail = 0
function ok(label, cond) {
  if (cond) { pass++; console.log('PASS  ' + label) }
  else { fail++; console.log('FAIL  ' + label) }
}
function tmp(name) {
  const d = mkdtempSync(path.join(tmpdir(), 'injectaudit-'))
  return name ? path.join(d, name) : d
}
function lines(f) {
  try { return readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) } catch { return null }
}

// ---------- (a) 块记录往返：假 ctx 走真实 assemble 钩子 ----------
{
  const dir = tmp()
  const handlers = new Map()
  const tools = new Map()
  P.apply({ tools: { register: t => tools.set(t.name, t) }, on: (h, fn) => handlers.set(h, fn) }, { dataDir: dir })
  ok('(a) 四个 audit_* 工具全注册', ['audit_show', 'audit_source', 'audit_dead', 'audit_trend'].every(n => tools.has(n)))
  ok('(a) 工具形状：parameters 是 object schema、execute 是函数',
    [...tools.values()].every(t => t.parameters && t.parameters.type === 'object' && typeof t.execute === 'function'))
  const assemble = handlers.get('system-prompt/assemble')
  ok('(a) 注册了 system-prompt/assemble', typeof assemble === 'function')
  ok('(a) 注册了 session/event（证据来源钩子）', typeof handlers.get('session/event') === 'function')
  const assembly = { messages: [{ role: 'user', content: [{ type: 'text', text: '苏州今天天气怎么样' }] }] }
  const out = await assemble(assembly, {}, async () => ({
    contexts: [
      { name: 'memory:vault', order: 120, text: '用户常驻江苏苏州。记忆索引：苏州的口味偏好、苏州的天气话题若干条记录。' },
      { name: 'plan:self', order: 130, text: '当前计划：本周内写完季度汇报，剩两步。' },
    ],
  }))
  const rows = lines(path.join(dir, 'blocks.jsonl'))
  ok('(a) blocks.jsonl 记了两行', Array.isArray(rows) && rows.length === 2)
  const KEYS = ['id', 'turn', 'at', 'name', 'order', 'bytes', 'hash', 'chars', 'head']
  const shapeOk = Array.isArray(rows) && rows.every(r =>
    KEYS.every(k => k in r) &&
    typeof r.id === 'string' && typeof r.turn === 'number' && typeof r.at === 'string' &&
    typeof r.name === 'string' && typeof r.order === 'number' && typeof r.bytes === 'number' &&
    typeof r.hash === 'string' && r.hash.length === 12 && typeof r.chars === 'number' &&
    typeof r.head === 'string' && r.head.length <= 80)
  ok('(a) 每行字段与类型齐（id/turn/at/name/order/bytes/hash/chars/head）', shapeOk)
  ok('(a) head 是首 80 字截断而非全文倾倒', rows.every(r => !r.head.includes('记录') || r.head.length <= 80))
  ok('(a) state.json 记了 lastTurn', Number(P.readState(dir).lastTurn) === 1)
  ok('(a) 未开注入时 contexts 不被加块', Array.isArray(out.contexts) && out.contexts.length === 2)
  ok('(a) boot 日志写进 injectaudit.log', existsSync(path.join(dir, 'injectaudit.log')) &&
    readFileSync(path.join(dir, 'injectaudit.log'), 'utf8').includes('boot v0.1.0'))
  // 防御性：out 没有 contexts 也不能炸
  const out2 = await assemble({}, {}, async () => ({}))
  ok('(a) out.contexts 缺失时不抛、原样返回', out2 && typeof out2 === 'object' && !out2.contexts)
}

// ---------- (b) 判用：命中的算 used，无关的不算（纯函数 + 真钩子链路各测一遍） ----------
{
  const rows = [
    { id: 'x1', _text: 'DeepSeek V3 模型的上下文窗口达到128K token，支持长文档推理。', _verbatims: P.verbatims('DeepSeek V3 模型的上下文窗口达到128K token，支持长文档推理。') },
    { id: 'x2', _text: '今天适合多喝热水早点睡觉，保持规律作息养精神。', _verbatims: [] },
  ]
  const answer = 'DeepSeek V3 擅长处理长文档，上下文达到128K，这个推理能力不错。'
  const judged = P.judgeTurn(rows, answer, '', 2)
  ok('(b) 被提及的块判为 used', judged.length === 1 && judged[0].id === 'x1')
  ok('(b) matched 记下可审计的 token', Array.isArray(judged[0].matched) && judged[0].matched.length >= 2)
  ok('(b) 无关块没有进 uses', !judged.some(j => j.id === 'x2'))

  // 真钩子链路：assemble 记块 → session/event 攒回答 → turn/end 落 uses.jsonl
  const dir = tmp()
  const handlers = new Map()
  P.apply({ tools: { register: () => {} }, on: (h, fn) => handlers.set(h, fn) }, { dataDir: dir })
  const ses = handlers.get('session/event')
  ok('(b) session/event 监听器是同步函数（约定二）', ses.constructor.name === 'Function')
  await handlers.get('system-prompt/assemble')({ messages: [{ role: 'user', content: [{ type: 'text', text: '说点别的' }] }] }, {},
    async () => ({ contexts: [{ name: 'model:info', order: 9, text: rows[0]._text }] }))
  ses({}, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: answer }] } } })
  ses({}, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  const uses = lines(path.join(dir, 'uses.jsonl'))
  ok('(b) uses.jsonl 经真实钩子落行且带 matched 数组',
    Array.isArray(uses) && uses.length === 1 && uses[0].id === 't1#0' && Array.isArray(uses[0].matched))
}

// ---------- (c) 多块共享的 token 要打折（无区分度） ----------
{
  const mk = (id, t) => ({ id, _text: t, _verbatims: [] })
  const rows = [
    mk('r1', '提醒喝咖啡别贪杯'),
    mk('r2', '提醒带雨伞防雨淋'),
    mk('r3', '提醒取快递趁早拿'),
    mk('r4', '提醒看日历排日程'),
  ]
  const judged = P.judgeTurn(rows, '提醒你了，注意时间安排的合理性。', '', 1)
  ok('(c) 四块共享「提醒」，answer 只含共享词 → 全部不算命中', judged.length === 0)
  // 对照：单块一轮时同样的词是 distinctive（>=2 命中即 used）
  const single = P.judgeTurn([mk('r1', '提醒喝咖啡别贪杯')], '我提醒你少喝咖啡，贪杯不好。', '', 2)
  ok('(c) 单块一轮时「提醒/咖啡」有区分度 → 判 used', single.length === 1 && single[0].id === 'r1')
}

// ---------- (d) 浪费字节聚合 ----------
{
  const at = new Date().toISOString()
  const rows = []
  for (let t = 1; t <= 3; t++) rows.push({ id: 'w' + t, turn: t, at, name: 'a.noise', bytes: 300, hash: 'h' + t })
  for (let t = 1; t <= 3; t++) rows.push({ id: 'x' + t, turn: t, at, name: 'b.core', bytes: 200, hash: 'g' + t })
  const uses = [1, 2, 3].map(t => ({ id: 'x' + t, turn: t, at, matched: ['词'] }))
  const agg = P.aggregate(rows, uses, { days: 7, lastJudgedTurn: 3 })
  ok('(d) 按浪费降序，死重排最前', agg[0].name === 'a.noise' && agg[1].name === 'b.core')
  ok('(d) 从未命中的 3×300B 全计为浪费', agg[0].wasted === 900)
  ok('(d) 全命中源浪费为 0 且使用率 100%', agg[1].wasted === 0 && agg[1].usedRate === 1 && agg[1].verdict === '核心')
  ok('(d) 判语是一词：a.noise=死重', agg[0].verdict === '死重')
  // 未判轮次不计浪费（还没回答就下结论是冤枉）
  const agg2 = P.aggregate(rows, uses, { days: 7, lastJudgedTurn: 0 })
  ok('(d) 未判轮次浪费=0 且判语=待观察', agg2[0].wasted === 0 && agg2[0].verdict === '待观察')
}

// ---------- (e) stale：hash 跨轮不变要揪出来 ----------
{
  const at = new Date().toISOString()
  const rows = []
  for (let t = 1; t <= 5; t++) rows.push({ id: 's' + t, turn: t, at, name: 'c.repeat', bytes: 400, hash: 'same-hash' })
  for (let t = 1; t <= 5; t++) rows.push({ id: 'v' + t, turn: t, at, name: 'c.fresh', bytes: 300, hash: 'hash-' + t })
  const stale = P.detectStale(rows, 3)
  ok('(e) 同 hash 连续 5 轮 → 只有 c.repeat 被标 stale', stale.length === 1 && stale[0].name === 'c.repeat' && stale[0].turns === 5)
}

// ---------- (f) 轮转截尾：不超行数上限、不写坏账本 ----------
{
  const dir = tmp()
  const f = path.join(dir, 'blocks.jsonl')
  const total = 25
  for (let i = 1; i <= total; i++) P.appendJsonl(f, { id: 'r' + i, turn: i, at: new Date().toISOString(), name: 'n', bytes: i, hash: 'h' + i, chars: 1, head: '行' + i })
  const st = P.readState(dir); st.blockRows = total; P.writeState(dir, st)
  const rotated = P.rotateIfNeeded(dir, { maxRows: 10 }, null)
  ok('(f) 超限触发轮转', rotated === true)
  const kept = lines(f)
  ok('(f) 轮转后每行仍是合法 JSON（未损坏）', Array.isArray(kept) && kept.length > 0)
  ok('(f) 轮转后行数减半（25 → 12）', kept.length === 12)
  ok('(f) 保留的是尾部（最新记录还在）', kept[kept.length - 1].id === 'r25' && !kept.some(r => r.id === 'r1'))
  ok('(f) state 的 blockRows 已同步', Number(P.readState(dir).blockRows) === kept.length)
  // 未超限不动
  const before = readFileSync(f, 'utf8')
  ok('(f) 未超限时不误删', P.rotateIfNeeded(dir, { maxRows: 100 }, null) === false && readFileSync(f, 'utf8') === before)
}

// ---------- (g) 形状断言：注入开启时推的是 {name:string, order:number, text:string} 对象 ----------
{
  const dir = tmp()
  const at = new Date().toISOString()
  // 预置一个浪费大户：3 轮全没命中
  const st = P.readState(dir); st.lastTurn = 3; st.lastJudgedTurn = 3; st.blockRows = 3; P.writeState(dir, st)
  for (let t = 1; t <= 3; t++) P.appendJsonl(path.join(dir, 'blocks.jsonl'), { id: 'z' + t, turn: t, at, name: 'old.dead', bytes: 900, hash: 'q' + t, chars: 700, head: '老掉牙的一段' })
  const handlers = new Map()
  const tools = new Map()
  P.apply({ tools: { register: t => tools.set(t.name, t) }, on: (h, fn) => handlers.set(h, fn) }, { dataDir: dir, injectEnabled: true, order: 152, maxInjectBytes: 500 })
  const assemble = handlers.get('system-prompt/assemble')
  const out = await assemble({ messages: [{ role: 'user', content: [{ type: 'text', text: '随便聊聊' }] }] }, {},
    async () => ({ contexts: [{ name: 'someone:block', order: 100, text: '别的插件的块内容若干字。' }] }))
  const mine = out.contexts.filter(c => c && c.name === 'injectaudit:self')
  ok('(g) 注入开启时恰好推一块', mine.length === 1)
  const el = out.contexts[out.contexts.length - 1]
  ok('(g) 推的是对象不是字符串（约定一/四）', !!el && typeof el === 'object' && !Array.isArray(el))
  ok('(g) el.name 是 string', typeof el.name === 'string')
  ok('(g) el.order 是 number 且 =152', typeof el.order === 'number' && el.order === 152)
  ok('(g) el.text 是 string 且在预算内', typeof el.text === 'string' && Buffer.byteLength(el.text, 'utf8') <= 500)
  ok('(g) contexts 里没有任何字符串元素', out.contexts.every(c => typeof c === 'object'))
  ok('(g) 报的是最差源 old.dead 及其浪费数', el.text.includes('old.dead') && el.text.includes('2.6KB'))
  // 工具都注册齐了
  ok('(g) 工具在注入模式下也全注册', ['audit_show', 'audit_source', 'audit_dead', 'audit_trend'].every(n => tools.has(n)))
}

console.log(`\n合计：${pass} 通过，${fail} 失败`)
process.exit(fail ? 1 : 0)
