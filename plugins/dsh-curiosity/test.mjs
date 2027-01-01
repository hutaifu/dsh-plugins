// dsh-curiosity v0.2 测试：联网检索自动捕获。全部跑在临时目录，生产账本一个字都不写。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  looksWebTool, resultFailed, urlLabel, probeArgs, clampBytes,
  captureWebGap, readGaps, readEvents, apply, hasWebProof, parseBridgeArgs,
} from './index.js'

const CFG = {
  enabled: true, order: 132, maxInjectBytes: 900, maxGapsInject: 3,
  maxOpenGaps: 60, staleDays: 14, autoCapture: true, maxAutoGaps: 20,
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cur-'))
const ok = text => ({ content: [{ type: 'text', text }] })
const exec = (name, args) => ({ tool: { name }, arguments: args })
const logs = () => { const a = []; return [a, m => a.push(String(m))] }

// ── A · 哪些工具算联网 ─────────────────────────────
test('A1 联网工具认得出', () => {
  for (const n of ['WebSearch', 'web_search', 'WebFetch', 'web_fetch', 'browser_navigate', 'browse']) {
    assert.equal(looksWebTool(n), true, n)
  }
})
test('A2 本地工具不算联网（否则每次 pwsh 都长一个缺口）', () => {
  for (const n of ['pwsh', 'write', 'edit', 'Read', 'Grep', 'todo_write', 'job_output', 'say', '']) {
    assert.equal(looksWebTool(n), false, n)
  }
})
test('A3 只有 search/fetch 词根的算检索：memory_search 也算，交给桥判定拦', () => {
  assert.equal(looksWebTool('agent_memory_search'), true)
})

// ── B · 失败标记 ───────────────────────────────
test('B1 失败判定口径与全库一致', () => {
  assert.equal(resultFailed(ok('...\n[exit code: 1]')), true)
  assert.equal(resultFailed({ content: [{ type: 'text', text: 'ok' }], isError: true }), true)
  assert.equal(resultFailed({ error: 'boom' }), true)
  assert.equal(resultFailed(ok('结果正文')), false)
  assert.equal(resultFailed(undefined), false)
})

// ── C · 成功检索 → 落一条 open 缺口 ───────────────
test('C1 落盘是对象：source=web-search、status=open、kind=search', () => {
  const d = tmp(); const [L, log] = logs()
  const g = captureWebGap(d, CFG, exec('WebSearch', { query: 'DSH 宿主有哪些事件名' }), ok('一堆结果'), log)
  assert.ok(g && typeof g === 'object'); assert.ok(L.some(l => /auto-gap/.test(l)))
  const rows = readGaps(d)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].question, 'DSH 宿主有哪些事件名')
  assert.equal(rows[0].source, 'web-search')
  assert.equal(rows[0].status, 'open')
  assert.equal(rows[0].kind, 'search')
  assert.equal(rows[0].topic, '联网查证')
  assert.ok(/工具 WebSearch/.test(rows[0].why), rows[0].why)
  assert.ok(typeof rows[0].id === 'string' && rows[0].id.startsWith('cur-'))
})
test('C2 只读网页 → 问题带 URL 标签，kind=page-read', () => {
  const d = tmp()
  const g = captureWebGap(d, CFG, exec('WebFetch', { url: 'https://doc.example.com/guide/async-hooks' }), ok('正文'), () => {})
  const rows = readGaps(d)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].kind, 'page-read')
  assert.equal(rows[0].topic, '读网页')
  assert.ok(/async hooks/.test(rows[0].question), rows[0].question)
  assert.ok(g.question.length <= 200)
})
test('C3 参数藏在 arguments.input 里也取得到', () => {
  const d = tmp()
  captureWebGap(d, CFG, exec('web_search', { input: { q: '热重载有没有' } }), ok('x'), () => {})
  assert.equal(readGaps(d)[0].question, '热重载有没有')
})
test('C4 检索失败不落缺口，且写清原因', () => {
  const d = tmp(); const [L, log] = logs()
  assert.equal(captureWebGap(d, CFG, exec('WebSearch', { query: 'x' }), ok('HTTP 429\n[exit code: 1]'), log), null)
  assert.equal(fs.existsSync(path.join(d, 'gaps.jsonl')), false)
  assert.ok(L.some(l => /fail=WebSearch/.test(l)))
})
test('C5 桥包装调用不编造 query', () => {
  const d = tmp(); const [L, log] = logs()
  assert.equal(captureWebGap(d, CFG, exec('dsh_ntr__acp_tool_call', { arguments: '{"query":"假的"}' }), ok('x'), log), null)
  assert.equal(readGaps(d).length, 0)
  assert.ok(L.some(l => /桥接内层名|不编造/.test(l)))
})
test('C6 非联网工具静默过去（不刷日志）', () => {
  const d = tmp(); const [L, log] = logs()
  assert.equal(captureWebGap(d, CFG, exec('pwsh', { command: 'ls' }), ok('a\nb'), log), null)
  assert.equal(L.length, 0, L.join('|'))
})
test('C7 取不到参数就跳过，不用工具名凑一个问题', () => {
  const d = tmp(); const [L, log] = logs()
  assert.equal(captureWebGap(d, CFG, exec('WebSearch', {}), ok('x'), log), null)
  assert.equal(readGaps(d).length, 0)
  assert.ok(L.some(l => /取不到 query/.test(l)))
})

// ── D · 重复检索 = 证据，不是第二条缺口 ─────────────
test('D1 同一问题再查一次 → gap-repeat 事件，缺口仍只有一条', () => {
  const d = tmp(); const [L, log] = logs()
  captureWebGap(d, CFG, exec('WebSearch', { query: 'AGI 差什么' }), ok('x'), log)
  captureWebGap(d, CFG, exec('WebSearch', { query: 'AGI 差什么' }), ok('y'), log)
  assert.equal(readGaps(d).length, 1)
  const ev = readEvents(d)
  assert.equal(ev.length, 1)
  assert.equal(ev[0].type, 'gap-repeat')
  assert.equal(ev[0].gapId, readGaps(d)[0].id)
  assert.ok(/重复联网检索/.test(ev[0].note))
  assert.ok(L.some(l => /累计第1次重复/.test(l)))
})
test('D2 换问题就各记一条', () => {
  const d = tmp(); const log = () => {}
  captureWebGap(d, CFG, exec('WebSearch', { query: '甲' }), ok('x'), log)
  captureWebGap(d, CFG, exec('WebSearch', { query: '乙' }), ok('x'), log)
  assert.equal(readGaps(d).length, 2)
})

// ── E · 总量闸 ───────────────────────────────
test('E1 web-search 到 maxAutoGaps 停写并说明', () => {
  const d = tmp(); const [L, log] = logs()
  const cfg = { ...CFG, maxAutoGaps: 4 }
  for (let i = 0; i < 4; i++) captureWebGap(d, cfg, exec('WebSearch', { query: `问题${i}` }), ok('x'), log)
  assert.equal(readGaps(d).length, 4)
  assert.equal(captureWebGap(d, cfg, exec('WebSearch', { query: '问题9' }), ok('x'), log), null)
  assert.ok(L.some(l => /cap=4/.test(l)))
  assert.equal(readGaps(d).length, 4)
})
test('E2 关掉 autoCapture，捕获函数照样可被调用方跳过（闸在 apply 里）', () => {
  const hooks = []
  const ctx = { on: (n, f) => hooks.push([n, f]), tools: { register() {} }, provide() {}, use() {} }
  const d = tmp()
  apply(ctx, { ...CFG, dataDir: d, autoCapture: false, planDir: path.join(d, 'x-plan'), episodicDir: path.join(d, 'x-epi') })
  assert.equal(hooks.some(([n]) => n === 'tools/post-execute'), false)
  assert.ok(hooks.some(([n]) => n === 'system-prompt/assemble'))
})
test('E3 开着时挂 post-execute，且瀑布必须把 next() 的结果原样交回去', async () => {
  const hooks = []
  const ctx = { on: (n, f) => hooks.push([n, f]), tools: { register() {} }, provide() {}, use() {} }
  const d = tmp()
  apply(ctx, { ...CFG, dataDir: d, planDir: path.join(d, 'x-plan'), episodicDir: path.join(d, 'x-epi') })
  const hook = hooks.find(([n]) => n === 'tools/post-execute')[1]
  const sentinel = { passed: 'through' }
  let called = 0
  const got = await hook(exec('WebSearch', { query: '瀑布返回值' }), ok('x'), async () => { called++; return sentinel })
  assert.equal(called, 1, 'next() 必须被调用，否则宿主工具链断')
  assert.equal(got, sentinel)
  assert.equal(readGaps(d)[0].question, '瀑布返回值')
})

// ── F · 不越界写别人的账本 ─────────────────────
test('F1 只写自己的目录，plan/episodic 同辈目录一个字节都没多', () => {
  const root = tmp()
  const d = path.join(root, 'cur')
  const plan = path.join(root, 'plan'); const epi = path.join(root, 'epi')
  fs.mkdirSync(plan, { recursive: true }); fs.mkdirSync(epi, { recursive: true })
  fs.writeFileSync(path.join(plan, 'plan.jsonl'), '{"untouched":true}\n')
  const before = fs.readFileSync(path.join(plan, 'plan.jsonl'))
  apply({ on() {}, tools: { register() {} }, provide() {}, use() {} }, { ...CFG, dataDir: d, planDir: plan, episodicDir: epi })
  captureWebGap(d, CFG, exec('WebSearch', { query: '会不会写到别处' }), ok('x'), () => {})
  assert.ok(fs.existsSync(path.join(d, 'gaps.jsonl')))
  assert.deepEqual(fs.readFileSync(path.join(plan, 'plan.jsonl')), before)
  assert.equal(fs.readdirSync(epi).length, 0)
})

// ── G · 工具函数 ──────────────────────────────
test('G1 probeArgs 优先 query，再退到 url', () => {
  assert.deepEqual(probeArgs({ query: 'a', url: 'http://x.com' }), { kind: 'search', value: 'a' })
  assert.deepEqual(probeArgs({ url: 'https://x.com/p' }), { kind: 'url', value: 'https://x.com/p' })
  assert.equal(probeArgs({ foo: 'bar' }), null)
})
test('G2 urlLabel 取末段、丢掉 index 这类空壳', () => {
  assert.equal(urlLabel('https://a.b.com/docs/async_hooks.html').label, 'async hooks')
  assert.equal(urlLabel('https://example.com/').host, 'example.com')
  assert.equal(urlLabel('https://example.com/index').label, 'example.com')
})
test('G3 clampBytes 按字节不按字符（中文 3 字节）', () => {
  const s = '一二三四五'
  const c = clampBytes(s, 8)
  assert.equal(Buffer.byteLength(c, 'utf8'), 6)
  assert.equal(c, '一二')
  assert.equal(clampBytes(s, 100), s)
})

// ── H · 同类跳过只说一次（这台机器 89% 的步是桥包装）──────────
test('H1 桥跳过不再每调一次刷一行', () => {
  const d = tmp(); const [L, log] = logs()
  const e = exec('dsh_ntr__acp_tool_call', {})
  const before = L.filter(l => /不编造 query/.test(l)).length // 模块级去重表跨用例还在（同进程）
  for (let i = 0; i < 12; i++) captureWebGap(d, CFG, e, ok('x'), log)
  const added = L.filter(l => /不编造 query/.test(l)).length - before
  assert.ok(added <= 1, '12 次同类跳过最多再留 1 行，实际 ' + added)
  assert.equal(readGaps(d).length, 0)
})

// ── N · v0.3.0：桥载荷的证据也能长出缺口（实测 arguments 是字符串）──
const bjson = obj => ({ tool: { name: 'dsh_ntr__acp_tool_call' }, arguments: JSON.stringify(obj) })
const braw = cmd => ({ tool: { name: 'dsh_ntr__acp_tool_call' }, arguments: cmd })

test('N1 桥载荷带内层名 web_search → 认出工具并落缺口', () => {
  const d = tmp(); const [L, log] = logs()
  captureWebGap(d, CFG, bjson({ toolName: 'web_search', query: 'AGI 还差什么' }), ok('结果'), log)
  const rows = readGaps(d)
  assert.equal(rows.length, 1, L.join('|'))
  assert.equal(rows[0].question, 'AGI 还差什么')
  assert.equal(rows[0].source, 'web-search')
  assert.match(rows[0].why, /工具 web_search/, rows[0].why)
})
test('N2 桥载荷没有内层名，但有 query → 按证据落，不编造工具名', () => {
  const d = tmp(); const log = () => {}
  captureWebGap(d, CFG, bjson({ query: '宿主事件名有哪些', allowed_domains: [] }), ok('结果'), log)
  const rows = readGaps(d)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].question, '宿主事件名有哪些')
  assert.ok(/dsh_ntr/.test(rows[0].why), rows[0].why)
})
test('N3 桥载荷是裸命令行（非 JSON）→ 不落缺口', () => {
  const d = tmp(); const [L, log] = logs()
  assert.equal(captureWebGap(d, CFG, braw('ls -la /d/ai/*.png'), ok('x'), log), null)
  assert.equal(fs.existsSync(path.join(d, 'gaps.jsonl')), false)
  // 跳过原因本身由 C5 断言；这里不再要求出现——同类原因整进程只说一次（防刷屏），本用例排在后面
  assert.ok(L.length <= 1, L.join('|'))
})
test('N4 写盘类载荷（file_path/content）不算联网', () => {
  const d = tmp(); const log = () => {}
  assert.equal(captureWebGap(d, CFG, bjson({ file_path: 'D:/x/a.png', content: 'zz' }), ok('x'), log), null)
  assert.equal(readGaps(d).length, 0)
})
test('N5 hasWebProof 认数组键（allowed_domains）也认串', () => {
  assert.equal(hasWebProof({ allowed_domains: ['a.com'] }), true)
  assert.equal(hasWebProof({ url: 'https://a.com' }), true)
  assert.equal(hasWebProof({ file_path: 'a.png' }), false)
  assert.equal(hasWebProof(null), false)
})

// ── W · v0.3.1：线上实证载荷形状 `WebSearch\n{"query":…}`（整串不是 JSON）──
const bhead = (name, obj) => ({ tool: { name: 'dsh_ntr__acp_tool_call' },
  arguments: `${name}\n${JSON.stringify(obj)}` })

test('W1 头部带真名的桥载荷：query 解得出 → 落缺口，source=web-search', () => {
  const d = tmp(); const log = () => {}
  const g = captureWebGap(d, CFG, bhead('WebSearch', { query: '超级智能体还差什么', allowed_domains: ['arxiv.org'] }), ok('1. …'), log)
  assert.ok(g, JSON.stringify(readGaps(d)))
  assert.match(g.question, /超级智能体还差什么/)
  assert.equal(g.source, 'web-search')
})
test('W2 头部是 Read、载荷是 file_path：不是联网，一条不写', () => {
  const d = tmp(); const log = () => {}
  assert.equal(captureWebGap(d, CFG, bhead('Read', { file_path: 'D:/x/y.md' }), ok('正文'), log), null)
  assert.equal(readGaps(d).length, 0)
})
test('W3 失败不落缺口（设计如此），但证据链齐全：真实 WebFetch 失败串', () => {
  const d = tmp(); const L = []; const log = m => L.push(String(m))
  const e = bhead('WebFetch', { url: 'https://nonexistent-probe-dsh-2026.invalid/agix', prompt: '查证据' })
  const r = { content: [{ type: 'text', text: 'Error: Error during web fetch for "https://nonexistent-probe-dsh-2026.invalid/agix": getaddrinfo ENOTFOUND' }] }
  assert.equal(captureWebGap(d, CFG, e, r, log), null)
  assert.equal(readGaps(d).length, 0)
  assert.match(L.join('|'), /检索失败不落缺口/)
})
test('W4 parseBridgeArgs：门槛是「名字 + 换行 + 到串尾的 JSON」', () => {
  assert.equal(parseBridgeArgs('ls -la /tmp'), null)                       // 没有花括号
  assert.equal(parseBridgeArgs('echo {"a":1} 尾巴'), null)                   // JSON 后面还有东西 → 不是结构载荷
  assert.equal(parseBridgeArgs('cat { 不闭合'), null)                        // 括号不闭合
  const a = parseBridgeArgs('echo\n{"a":1}')                                 // 名字 + 换行 + JSON 到尾
  assert.equal(a.head, 'echo'); assert.deepEqual(a.args, { a: 1 })
  const n = parseBridgeArgs('{"query":"整串本来就是 JSON"}')
  assert.equal(n.head, ''); assert.equal(n.args.query, '整串本来就是 JSON')
  // 线上翻过的车：bash 里嵌一段 for(){…}，不许把 cd 当工具名
  const b = parseBridgeArgs('cd /d/AI/soul && node -e "\nfor(const l of ls){console.log(l)}\n"')
  assert.ok(b === null || !b.head, JSON.stringify(b))
})

// ── S · v0.3.3：载荷带 command/cmd ⇒ 头部是命令行，不许当工具名 ──
test('S1 shell 载荷里的脚本名不写进缺口（fetch_page.sh 形状）', () => {
  const d = tmp(); const log = () => {}
  const g = captureWebGap(d, CFG, bhead('fetch_page.sh', { command: 'fetch_page.sh https://x', url: 'https://x' }), ok('正文'), log)
  const rows = readGaps(d)
  if (rows.length) assert.ok(!/fetch_page\.sh/.test(rows[0].why), rows[0].why)
  assert.ok(!g || typeof g === 'object')
})
test('S2 纯 shell 载荷（无检索键）一条不落', () => {
  const d = tmp(); const [L, log] = logs()
  assert.equal(captureWebGap(d, CFG, bhead('run_search.py', { command: 'run_search.py', description: 'x' }), ok('x'), log), null)
  assert.equal(fs.existsSync(path.join(d, 'gaps.jsonl')), false)
  assert.ok(L.length <= 1, L.join('|'))
})
test('S3 回归：真 WebSearch 头部名照旧认，且写进 why', () => {
  const d = tmp(); const log = () => {}
  captureWebGap(d, CFG, bhead('WebSearch', { query: '桥载荷修复后还灵不灵' }), ok('1. …'), log)
  const rows = readGaps(d)
  assert.equal(rows.length, 1)
  assert.match(rows[0].why, /工具 WebSearch/)
})
test('S4 回归：WebFetch 头部名 + url 键 → 按 page-read 落，名字是真名', () => {
  const d = tmp(); const log = () => {}
  captureWebGap(d, CFG, bhead('WebFetch', { url: 'https://arxiv.org/abs/2401.00001', prompt: '查证据' }), ok('摘要'), log)
  const rows = readGaps(d)
  assert.equal(rows.length, 1)
  assert.match(rows[0].why, /工具 WebFetch/)
})
test('S5 boot 行报 v0.3.3（判据是日志版本，不是文件时间）', () => {
  const d = tmp()
  const ctx = { tools: { register: () => {} }, on: () => {} }
  apply(ctx, { dataDir: d })
  assert.match(fs.readFileSync(path.join(d, 'curiosity.log'), 'utf8'), /boot v0\.3\.3 dir=/)
})
