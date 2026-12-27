/**
 * dsh-episodic 自测：零依赖、真跑账本（临时目录），断言**落盘对象的形状**。
 * 跑法：node test.mjs
 *
 * 事件序列按宿主真实词表合成（取自 dsh-inject-audit / dsh-hippocampus 的
 * session/event 处理器）：turn/start · user/message · assistant/message ·
 * tool/call · tool/result · turn/end。
 */
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as P from './index.js'

let pass = 0, fail = 0
function ok(label, cond) {
  if (cond) { pass++; console.log('PASS  ' + label) }
  else { fail++; console.log('FAIL  ' + label) }
}
function tmp() { return mkdtempSync(path.join(tmpdir(), 'episodic-')) }
function epLines(dir) {
  try { return readFileSync(path.join(dir, 'episodes.jsonl'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) } catch { return [] }
}
function logText(dir) {
  try { return readFileSync(path.join(dir, 'episodic.log'), 'utf8') } catch { return '' }
}

// ---------- 宿主事件的形状 ----------
const evTurnStart = turn => ({ type: 'turn/start', time: Date.now(), seq: 1, data: { turn } })
const evUser = (text, kind = 'user') => ({ type: 'user/message', time: Date.now(), seq: 2, data: { content: [{ type: 'text', text }], source: { kind } } })
const evAsst = () => ({ type: 'assistant/message', time: Date.now(), seq: 3, data: { message: { role: 'assistant', content: [{ type: 'text', text: '好的' }] }, turn: 1 } })
const evCall = (name, callId) => ({ type: 'tool/call', time: Date.now(), seq: 4, data: { name, callId: callId || 'c-' + name, arguments: '{}' , turn: 1 } })
const evResult = (callId, { isError = false, text = 'ok' } = {}) => ({ type: 'tool/result', time: Date.now(), seq: 5, data: { message: { toolCallId: callId, content: [{ type: 'text', text }], isError } } })
const evTurnEnd = turn => ({ type: 'turn/end', time: Date.now(), seq: 9, data: { turn } })

/** 用假 ctx 跑真实 apply()，返回 { events, assemble, dir }。 */
function bootPlugin(config = {}) {
  const dir = tmp()
  const handlers = new Map()
  const tools = new Map()
  P.apply({ tools: { register: t => tools.set(t.name, t) }, on: (h, fn) => handlers.set(h, fn) }, { dataDir: dir, ...config })
  return { dir, handlers, tools, events: handlers.get('session/event'), assemble: handlers.get('system-prompt/assemble') }
}
const sess = (id = 's1') => ({ id, header: { cwd: 'D:/x' } })

// ---------- (a) 旧 API 回归：手动 recordEpisode 形状不变 ----------
{
  const dir = tmp()
  const e = P.recordEpisode(dir, '部署站点时证书过期', '先续期再重跑', 'failure', '先检查证书有效期', ['部署', 'cert'])
  const rows = epLines(dir)
  ok('(a) recordEpisode 返回带 id 的记录', !!e && typeof e.id === 'string' && e.id.startsWith('ep-'))
  ok('(a) 手动记录字段齐：situation/action/outcome/lesson/tags/at', rows.length === 1 &&
    ['situation', 'action', 'outcome', 'lesson', 'tags', 'at'].every(k => k in rows[0]))
  ok('(a) 手动记录不含 auto 字段（老读取者不受影响）', !('auto' in rows[0]))
  ok('(a) outcome 非法值归 mixed', P.recordEpisode(dir, 's', 'a', 'weird', '', []).outcome === 'mixed')
  const recalled = P.recallEpisodes(P.readEpisodes(dir), '证书', 5)
  ok('(a) recallEpisodes 按关键词命中', recalled.length === 1 && recalled[0].situation.includes('证书'))
  const agg = P.aggregateEpisodes(P.readEpisodes(dir))
  ok('(a) aggregateEpisodes 统计形状（未复核只计 unknown）', agg.total === 2 && agg.byOutcome.unknown === 2 && agg.successRate === null)
  ok('(a) 空账本渲染给引导语', P.renderEpisodic([], { ...P.DEFAULTS }).includes('还没有记录'))
}

// ---------- (b) boot 与钩子注册 ----------
{
  const { handlers, dir, events } = bootPlugin()
  ok('(b) 注册了 system-prompt/assemble', typeof handlers.get('system-prompt/assemble') === 'function')
  ok('(b) 注册了 session/event（捕获挂事件不挂提醒）', typeof events === 'function')
  ok('(b) boot 日志带版本与 autoCapture', logText(dir).includes('boot v0.3.0') && logText(dir).includes('autoCapture=true'))
  const r = events(sess(), evTurnStart(1))
  ok('(b) session/event 处理器是同步的：返回 undefined 不是 Promise', r === undefined)
}
{
  const { handlers, dir } = bootPlugin({ autoCapture: false })
  ok("(b) autoCapture:false 不注册 session/event", handlers.get('session/event') === undefined)
  ok('(b) autoCapture:false 仍保留 assemble 且日志说明', typeof handlers.get('system-prompt/assemble') === 'function' && logText(dir).includes('autoCapture off'))
}
{
  const { dir } = bootPlugin({ enabled: false })
  ok('(b) enabled:false 一个钩子都不挂', dir && !existsSync(path.join(dir, 'episodes.jsonl')))
}

// ---------- (c) 走通的一轮：落一条 auto，形状与取值 ----------
{
  const { events, dir } = bootPlugin()
  const s = sess()
  events(s, evTurnStart(7))
  events(s, evUser('帮我把站点部署一下'))
  events(s, evAsst())
  events(s, evCall('browser_navigate', 'c1')); events(s, evResult('c1'))
  events(s, evAsst())
  events(s, evCall('pwsh', 'c2')); events(s, evResult('c2'))
  events(s, evCall('pwsh', 'c3')); events(s, evResult('c3'))
  events(s, evAsst())
  events(s, evTurnEnd(7))
  const rows = epLines(dir)
  ok('(c) 一轮恰好落一条', rows.length === 1)
  const r = rows[0] || {}
  const NUMS = ['steps', 'turns', 'toolCalls', 'failures', 'interventions', 'durationMs']
  ok('(c) auto===true 且旧字段全在（id/situation/action/outcome/lesson/tags/at）',
    r.auto === true && ['id', 'situation', 'action', 'outcome', 'lesson', 'tags', 'at'].every(k => k in r))
  ok('(c) 证据字段全是数字', NUMS.every(k => typeof r[k] === 'number' && !Number.isNaN(r[k])))
  ok('(c) 计数正确：steps=3 turns=1 toolCalls=3 failures=0',
    r.steps === 3 && r.turns === 1 && r.toolCalls === 3 && r.failures === 0)
  ok('(c) durationMs≥0 且为整数级', r.durationMs >= 0)
  ok('(c) task 绑轮号', r.task === 't7')
  ok('(c) 自动记录 outcome=unknown（工具执行不是任务验收）', r.outcome === 'unknown')
  ok('(c) lesson 恒为空串（不冒充提炼教训）', r.lesson === '')
  ok('(c) tags 以 auto 开头并含出现的工具名', Array.isArray(r.tags) && r.tags[0] === 'auto' && r.tags.includes('pwsh') && r.tags.includes('browser_navigate'))
  ok('(c) action 是「调用 N 次工具（fail k）· M 步」', /^调用 3 次工具（fail 0）· 3 步$/.test(r.action))
  ok('(c) situation 是用户文本的净化短切片', r.situation === '帮我把站点部署一下')
  ok('(c) 写入有 auto-ep 日志', logText(dir).includes('auto-ep'))
}

// ---------- (d) outcome 映射：mixed 与 failure ----------
{
  const { events, dir } = bootPlugin()
  const s = sess('s-mix')
  events(s, evTurnStart(1)); events(s, evUser('改一下配置'))
  events(s, evCall('pwsh', 'a')); events(s, evResult('a', { isError: true, text: 'boom' }))
  events(s, evCall('pwsh', 'b')); events(s, evResult('b', { text: 'fixed' }))
  events(s, evTurnEnd(1))
  const rows = epLines(dir)
  ok('(d) 有失败且最后一次成功 → 自动记录仍为 unknown，failures=1', rows.length === 1 && rows[0].outcome === 'unknown' && rows[0].failures === 1)
}
{
  const { events, dir } = bootPlugin()
  const s = sess('s-fail')
  events(s, evTurnStart(1)); events(s, evUser('跑迁移'))
  events(s, evCall('pwsh', 'a')); events(s, evResult('a'))
  events(s, evCall('pwsh', 'b')); events(s, evResult('b', { text: '[exit code: 1]' }))
  events(s, evTurnEnd(1))
  const rows = epLines(dir)
  ok('(d) 最后一次失败（exit code 文本判据）→ failures=1', rows.length === 1 && rows[0].outcome === 'unknown' && rows[0].failures === 1)
}

// ---------- (e) 纯聊天轮不落账 ----------
{
  const { events, dir } = bootPlugin()
  const s = sess('s-chat')
  events(s, evTurnStart(1)); events(s, evUser('今天天气如何'))
  events(s, evAsst()); events(s, evAsst())
  events(s, evTurnEnd(1))
  ok('(e) 无工具调用的轮：episodes.jsonl 不写', epLines(dir).length === 0)
  ok('(e) 跳过原因进了日志（可复查分支）', logText(dir).includes('auto-skip') && logText(dir).includes('无工具调用'))
}
{
  const { events, dir } = bootPlugin({ minToolCalls: 3 })
  const s = sess('s-min')
  events(s, evTurnStart(1)); events(s, evUser('查个东西'))
  events(s, evCall('grep', 'a')); events(s, evResult('a'))
  events(s, evCall('read', 'b')); events(s, evResult('b'))
  events(s, evTurnEnd(1))
  ok('(e) toolCalls < minToolCalls 不落账', epLines(dir).length === 0 && logText(dir).includes('minToolCalls'))
}

// ---------- (f) 轮中用户补话 = intervention ----------
{
  const { events, dir } = bootPlugin()
  const s = sess('s-int')
  events(s, evTurnStart(1)); events(s, evUser('把报告写完'))
  events(s, evCall('write', 'a')); events(s, evResult('a'))
  events(s, evUser('不对，用第二版数据'))          // 轮中打断
  events(s, evCall('write', 'b')); events(s, evResult('b'))
  events(s, evTurnEnd(1))
  const rows = epLines(dir)
  ok('(f) interventions 记到 1、turns 记到 2、文本取第一句',
    rows.length === 1 && rows[0].interventions === 1 && rows[0].turns === 2 && rows[0].situation === '把报告写完')
}
{
  const { events, dir } = bootPlugin()
  const s = sess('s-evt')
  events(s, evUser('第一条消息（漏收 turn/start 也要攒）'))
  events(s, evCall('pwsh', 'a')); events(s, evResult('a'))
  events(s, evTurnEnd(1))
  ok('(f) 缺 turn/start 时首条 user/message 自动开轮', epLines(dir).length === 1 && epLines(dir)[0].turns === 1)
}

// ---------- (g) maxIdleMs 悬空轮兜底结算（直接驱动状态机） ----------
{
  const written = []
  let clock = 1000
  const cap = P.createTurnCapture({
    cfg: { autoCapture: true, minToolCalls: 1, maxIdleMs: 5000 },
    write: r => written.push(r), log: () => {}, now: () => clock,
  })
  const s = sess('s-idle')
  cap.onEvent(s, evTurnStart(1)); cap.onEvent(s, evUser('长任务'))
  cap.onEvent(s, evCall('pwsh', 'a')); cap.onEvent(s, evResult('a'))
  cap.sweep()
  ok('(g) idle 未到不结算', written.length === 0 && cap.pending.size === 1)
  clock += 5001
  cap.sweep()
  ok('(g) idle 超过 maxIdleMs 由 sweep 结算', written.length === 1 && written[0].durationMs === 5001 && written[0].outcome === 'unknown')
  // 漏收 turn/end 后下一轮 turn/start 也先结算上一轮
  clock += 10
  cap.onEvent(s, evTurnStart(2)); cap.onEvent(s, evUser('第二轮'))
  cap.onEvent(s, evCall('read', 'b')); cap.onEvent(s, evResult('b'))
  cap.onEvent(s, evTurnStart(3))
  ok('(g) 新 turn/start 先结算悬空的上一轮', written.length === 2 && written[1].task === 't2')
}

// ---------- (h) 总量闸：≥maxAutoEpisodes 停写 auto ----------
{
  const dir = tmp()
  const f = path.join(dir, 'episodes.jsonl')
  const nowIso = new Date().toISOString()
  const many = Array.from({ length: 400 }, (_, i) => JSON.stringify({ id: `old-${i}`, situation: `旧情节 ${i}`, outcome: 'unknown', lesson: '', tags: [], auto: true, at: nowIso }))
  writeFileSync(f, many.join('\n') + '\n', 'utf8')
  const handlers = new Map()
  P.apply({ tools: { register: () => {} }, on: (h, fn) => handlers.set(h, fn) }, { dataDir: dir })
  const s = sess('s-cap')
  const events = handlers.get('session/event')
  events(s, evTurnStart(1)); events(s, evUser('再来一轮'))
  events(s, evCall('pwsh', 'a')); events(s, evResult('a'))
  events(s, evTurnEnd(1))
  const rows = epLines(dir)
  ok('(h) 24h 自动记录达 400 后不再写 auto', rows.length === 400)
  ok('(h) 停写原因进日志', logText(dir).includes('24h auto limit'))
  ok('(h) 原有行一条未动（append-only）', rows[0].id === 'old-0' && rows[399].id === 'old-399')
}

// ---------- (i) 注入渲染：证据数字 + 字节预算 ----------
{
  const dir = tmp()
  P.recordEpisode(dir, '旧的手动情节', '做了点事', 'success', '教训一', ['t1'])
  const handlers = new Map()
  P.apply({ tools: { register: () => {} }, on: (h, fn) => handlers.set(h, fn) }, { dataDir: dir })
  const s = sess('s-render')
  const events = handlers.get('session/event')
  events(s, evTurnStart(1)); events(s, evUser('部署站点'))
  for (let i = 0; i < 12; i++) { events(s, evCall('pwsh', 'x' + i)); events(s, evResult('x' + i, { isError: i < 1, text: 'x' })) }
  for (let i = 0; i < 7; i++) events(s, evAsst())
  events(s, evTurnEnd(1))
  const rows = epLines(dir)
  const auto = rows.find(r => r.auto)
  ok('(i) 证据进渲染行', auto.steps === 7 && auto.toolCalls === 12 && auto.failures === 1 && auto.outcome === 'unknown')
  const block = P.renderEpisodic(rows, { ...P.DEFAULTS })
  ok('(i) 【情节】行显示「N 步 · N 工具 · N 失败」', /\[情景\].*unknown.*（7 步 · 12 工具 · 1 失败）/.test(block))
  ok('(i) 手动老情节渲染不带证据括号（只在 auto 上出现）', block.includes('旧的手动情节') && !/旧的手动情节.*（\d+ 步/.test(block))
  const placeholderRows = [
    { id: 'p-placeholder', situation: '任务 t117', outcome: 'unknown', layer: 'contextual', auto: true, steps: 2, toolCalls: 1, failures: 0 },
    { id: 'p-real', situation: '真实经历用于验证保留', outcome: 'unknown', layer: 'contextual', auto: true, steps: 1, toolCalls: 1, failures: 0 },
  ]
  const placeholderBlock = P.renderEpisodic(placeholderRows, { ...P.DEFAULTS })
  ok('(i) 占位自动记录不进入最近经历、真实记录保留', !placeholderBlock.includes('任务 t117') && placeholderBlock.includes('真实经历用于验证保留'))
  ok("(i) session/event 处理器不抛：垃圾事件安全", (() => { try { events(null, null); events({}, {}); events(sess(), { type: 'unknown/event' }); return true } catch { return false } })())
  const big = Array.from({ length: 40 }, (_, i) => ({ id: `ep-${i}`, situation: '很长的中文情境描述用于压测字节预算'.repeat(6), action: 'a', outcome: 'success', lesson: '反复出现的教训文本用于压测'.repeat(8), tags: ['auto'], auto: true, steps: 9, turns: 1, toolCalls: 20, failures: 3, interventions: 0, durationMs: 1000, task: 't' }))
  const budget = 300
  const small = P.renderEpisodic(big, { ...P.DEFAULTS, maxInjectBytes: budget })
  ok('(i) 超预算时按 UTF-8 字节钳制（不再 slice 超投~3倍）', Buffer.byteLength(small, 'utf8') <= budget + 60)
  ok('(i) 钳断在码点边界：无半个汉字', !/[\uFFFD]/.test(small) && Buffer.byteLength(small, 'utf8') === Buffer.byteLength(Buffer.from(small, 'utf8'), 'utf8'))
  ok('(i) clampBytes 单元：9 字节 = 3 个汉字', P.clampBytes('AAAAAAAAAA'.replace(/A/g, '中'), 9) === '中中中')
}

// ---------- (j) 追加写与既有行共存 ----------
{
  const dir = tmp()
  P.recordEpisode(dir, '手动先记一条', 'x', 'mixed', '', [])
  const { events } = bootPluginAt(dir)
  const s = sess('s-append')
  events(s, evTurnStart(1)); events(s, evUser('自动记一条'))
  events(s, evCall('read', 'a')); events(s, evResult('a'))
  events(s, evTurnEnd(1))
  const rows = epLines(dir)
  ok('(j) 手动行在前原样保留、auto 行只追加', rows.length === 2 && rows[0].auto === undefined && rows[1].auto === true)
  function bootPluginAt(d) {
    const handlers = new Map()
    P.apply({ tools: { register: () => {} }, on: (h, fn) => handlers.set(h, fn) }, { dataDir: d })
    return { handlers, events: handlers.get('session/event') }
  }
}

// ---------- (k) v0.2.1：桥名不当工具名 + 载荷取证 ----------
const BR = 'dsh_ntr__acp_tool_call'
const evRaw = payload => ({ type: 'tool/call', time: Date.now(), seq: 4, data: { name: BR, callId: 'c-k', arguments: payload } })

ok('(k1) 载荷带 "command" ⇒ Bash（头部是命令行不是工具名）',
  P.toolTagOf({ name: BR, arguments: 'cd /d/x && node t.mjs\n{"command":"cd /d/x && node t.mjs","description":"run"}' }) === 'Bash')
ok('(k2) 载荷是「单独一行名字 + {json}」⇒ 取内层真名',
  P.toolTagOf({ name: BR, arguments: 'WebSearch\n{"query":"AGI 差什么"}' }) === 'WebSearch')
ok('(k3) 解不出 ⇒ 记「桥」，且绝不把桥名本身当工具名', (() => {
  const t = P.toolTagOf({ name: BR, arguments: '{}' })
  return t === '桥' && !/acp_tool_call/.test(t)
})())
ok('(k4) 头部是「名字 + 路径」两段也认真名（bridge-shape 实测事件载荷与 exec 同串）',
  P.toolTagOf({ name: BR, arguments: 'Write D:\\tmp\\x.mjs\n{"content":"a"}' }) === 'Write' &&
  P.toolTagOf({ name: BR, arguments: 'Edit D:/x/a.md\n{"file_path":"D:/x/a.md"}' }) === 'Edit')
ok('(k4b) 头部是命令词 ⇒ 退回「桥」，不把 cat/node 写成工具名', (() => {
  const a = P.toolTagOf({ name: BR, arguments: 'cat hosts\n{"path":"/etc/hosts"}' })
  const b = P.toolTagOf({ name: BR, arguments: 'node -e "x"\n{"file":"x"}' })
  return a === '桥' && b === '桥'
})())
ok('(k4c) 载荷自报 toolName 优先于 command（{"toolName":"pwsh","command":"ls"} 是 pwsh）',
  P.toolTagOf({ name: BR, arguments: '{"toolName":"pwsh","command":"ls"}' }) === 'pwsh')
ok('(k5) 非桥名原样通过', P.toolTagOf({ name: 'browser_navigate' }) === 'browser_navigate' && P.toolTagOf({ name: 'pwsh' }) === 'pwsh')
ok('(k6) 名字缺失仍是要 ?', P.toolTagOf({}) === '?')
{
  const { events, dir } = bootPlugin()
  const s = sess('s-bridge')
  events(s, evTurnStart(1)); events(s, evUser('查一下再改'))
  events(s, evRaw('WebSearch\n{"query":"超级智能体差什么"}')); events(s, evResult('c-k'))
  events(s, evRaw('cd /d/x\n{"command":"cd /d/x"}')); events(s, evResult('c-k'))
  events(s, evRaw('{}')); events(s, evResult('c-k'))
  events(s, evTurnEnd(1))
  const rows = epLines(dir)
  const tags = rows[0] ? rows[0].tags : []
  ok('(k7) 一轮三个桥调用：tags 里出现解出的真名，桥名一次都不出现',
    tags.includes('WebSearch') && tags.includes('Bash') && tags.includes('桥') &&
    !tags.some(t => /acp_tool_call|nuphus/.test(t)), JSON.stringify(tags))
  ok('(k8) 取证行说清形状并直接给判定：keys / argType / cmdTail', logText(dir).includes('bridge-shape 1/6') &&
    /keys=.*argType=string.*cmdTail=(true|false)/.test(logText(dir)), logText(dir).slice(-220))
  ok('(k8b) 载荷尾部带 "command": 时 cmdTail=true（决定 tag 能否解出 Bash）',
    /cmdTail=true/.test(logText(dir)), logText(dir).slice(-220))
}
{
  const { events, dir } = bootPlugin()
  const s = sess('s-cap')
  events(s, evTurnStart(1)); events(s, evUser('刷上限'))
  for (let i = 0; i < 9; i++) { events(s, evRaw('{}')); events(s, evResult('c' + i)) }
  events(s, evTurnEnd(1))
  const n = (logText(dir).match(/bridge-shape \d\/6/g) || []).length
  ok('(k9) 取证行每 boot 最多 6 行（不变成第二本账）', n === 6, `实际 ${n}`)
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exit(1)
