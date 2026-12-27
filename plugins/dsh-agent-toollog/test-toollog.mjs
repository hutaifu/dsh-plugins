// 尺子：dsh-agent-toollog。NEG=1 时喂一个「拿不到工具名」的 exec，必须转红。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const m = await import('file:///' + path.join(HERE, 'index.js').replace(/\\/g, '/'))
const { realName, parseBridge, statusOf, exitCodeOf, durOf, durMsOf, charsOf, prunedOf, summaryLine, notableOf, shapeLine, resetShapeCount, apply } = m

// 0.2.1 起日志落在 cfg.dataDir。测试必须自带临时目录：上一版日志写死在插件目录，
// 我跑测试留下的 boot 行混进了真实启动记录（线上 02:33:05 连三条），验收判据被自己污染。
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-toollog-'))
const CFG = { dataDir: TMP, onlyNotable: false }
const SRC_LOG = path.join(HERE, 'toollog.log')
const srcBefore = fs.existsSync(SRC_LOG) ? fs.statSync(SRC_LOG).size : 0

const NEG = process.env.NEG === '1'
let PASS = 0, FAIL = 0
const fails = []
const j = (v) => String(JSON.stringify(v ?? null, (k, x) => (x === undefined ? null : x)))
const ok = (n, c, x = '') => { if (c) { PASS++; console.log(`  ✓ ${n}`) } else { FAIL++; fails.push(n); console.log(`  ✗ ${n}${x ? ' — ' + x : ''}`) } }

console.log('\n[纯函数]')
ok('realName 认 exec.tool.name', realName({ tool: { name: 'pwsh' } }) === 'pwsh')
ok('realName 认 exec.name', realName({ name: 'read' }) === 'read')
ok('realName 拿不到就是空串', realName({}) === '')
ok('statusOf isError=true → err', statusOf({ isError: true }) === 'err')
ok('statusOf error 对象 → err', statusOf({ error: { message: 'x' } }) === 'err')
ok('statusOf isError=false → ok', statusOf({ isError: false }) === 'ok')
ok('statusOf 空 → unknown（不许猜 ok）', statusOf({}) === 'unknown')
ok('durOf 1800ms → 1.8s', durOf({}, { durationMs: 1800 }) === '1.8s')
ok('durOf 240ms → 240ms', durOf({}, { durationMs: 240 }) === '240ms')
ok('durOf 用起止时间', durOf({ startedAt: 1000 }, { finishedAt: 3000 }) === '2.0s')
ok('durOf 拿不到 → 空串', durOf({}, {}) === '')
ok('charsOf 字符串', charsOf('abc') === 3)
ok('charsOf parts', charsOf([{ type: 'text', text: 'abcd' }, { type: 'image' }]) === 5)
ok('prunedOf 认 marker', prunedOf('前\n\n[... tool result middle pruned ...]\n\n后') === true)
ok('prunedOf 没 marker → false', prunedOf('普通输出') === false)

{
  const line = summaryLine({ tool: { name: 'pwsh' }, startedAt: 0 }, { isError: false, finishedAt: 1800, content: 'x'.repeat(1240) })
  ok('summaryLine 三件齐', line === '[工具] pwsh ok 1.8s 1240字符', line)
}
{
  const line = summaryLine({ tool: { name: 'read' } }, { isError: true, content: 'boom', durationMs: 30 })
  ok('失败要给 err 不是 ok', line.includes(' err ') && line.includes('30ms'), line)
}
{
  const line = summaryLine({ tool: { name: 'pwsh' } }, { isError: false, content: 'a\n\n[... tool result middle pruned ...]\n\nb' })
  ok('被裁过要标出来', line.includes('已裁'), line)
}
ok('没有工具名 → 不写行', summaryLine({}, { isError: false, content: 'x' }) === '')

console.log('\n[桥载荷解真名 · v0.2.0]')
// 线上实测形状（trajectory/wrap-shape.jsonl）：exec.name 就是桥名，真名只在 arguments 裸串里。
const BR = 'dsh_ntr__acp_tool_call'
const br = payload => ({ name: BR, arguments: payload })
ok('b1 头部是内层真名 → 用真名', realName(br('Edit D:/x/a.md\n{"file_path":"D:/x/a.md","old_string":"a","new_string":"b"}')) === 'Edit',
  realName(br('Edit D:/x/a.md\n{"file_path":"D:/x/a.md"}')))
ok('b2 载荷带 command ⇒ 这是 shell，记 Bash 不是命令词',
  realName(br('cd /d/dsh-workspace && node test.mjs 2>&1 | tail\n{"command":"cd /d/dsh-workspace && node test.mjs | tail","description":"Run tests"}')) === 'Bash',
  realName(br('cd /d/dsh-workspace && node test.mjs 2>&1 | tail\n{"command":"cd x && node test.mjs","description":"Run tests"}')))
ok('b3 载荷只有 toolName 键 → 取键里的名', realName(br('{"toolName":"reflex_status","arguments":{}}')) === 'reflex_status')
ok('b4 解不出真名（只有桥名 + 载荷不可解析）→ 空串，不写行',
  realName(br('just some free text with no json')) === '' && summaryLine(br('no json'), { isError: false, content: 'x' }) === '')
ok('b5 桥名本身绝不进摘要行', !/\[工具\] dsh_ntr/.test(summaryLine(br('{"command":"ls"}'), { isError: false, content: 'x' })))
ok('b6 parseBridge：JSON 后面还有尾巴 ⇒ 不算结构载荷', parseBridge('echo\n{"a":1} 尾巴') === null)
ok('b7 parseBridge：命令行头部不当名字（带 ; & 引号）',
  parseBridge('cd /d/AI/soul && node -e "\nfor(const l of ls){console.log(l)}\n"') === null ||
  !parseBridge('cd /d/AI/soul && node -e "\nfor(const l of ls){console.log(l)}\n"').head)
ok('b8 命令里带 {} 让 JSON 尾解析失败时，弱证据仍认 Bash（线上 15:10:40 那一步）', (() => {
  const cmd = 'cd "D:/AI/soul/episodic" && node -e "for(const l of ls){console.log(l)}"'
  return realName(br(cmd + '\n' + JSON.stringify({ command: cmd, description: 'x' }))) === 'Bash'
})())

console.log('\n[每轮计数复位 · v0.2.0，日志落点 · v0.2.1]')
{
  const cfg = { enabled: true, maxPerTurn: 2, dataDir: TMP, onlyNotable: false }
  const H = host()
  apply(H.ctx, cfg)
  const post = H.h['tools/post-execute'][0]
  const ev = (s, e) => H.h['session/event'][0](s, e)
  const run = async () => (await post({ tool: { name: 'pwsh' } }, { isError: false, content: 'x' }, async () => ({ kind: 'allow' })))?.additionalContexts?.length ?? 0
  ok('挂了 session/event 做轮初复位', typeof H.h['session/event']?.[0] === 'function')
  await ev({ id: 's1' }, { type: 'turn/start' })
  ok('一轮内两条都放行（上限 2）', (await run()) === 1 && (await run()) === 1)
  ok('到上限后不再追加', (await run()) === 0, '第三行应被 cap 掉')
  await ev({ id: 's1' }, { type: 'turn/start' })
  ok('新轮开始计数清零（不是一轮一次）', (await run()) === 1, 'turn/start 后仍被 cap ⇒ turnCount 没复位')
  ok('事件里没有 next 参数也要能吃（同步、不抛）', (() => { try { ev(null, null); ev({}, {}); ev({}, { type: 'turn/end' }); return true } catch { return false } })())
}
const bootLine = fs.readFileSync(path.join(TMP, 'toollog.log'), 'utf8').split('\n').filter(l => l.includes('boot ')).pop() || ''
ok('boot 行带 v0.2.6 并落在 dataDir（载入与否只看它）', /boot v0\.2\.6 dir=.*enabled=true.*onlyNotable=false/.test(bootLine), bootLine)
ok('U1 测试没往插件目录的旧日志追加一行', (fs.existsSync(SRC_LOG) ? fs.statSync(SRC_LOG).size : 0) === srcBefore, `旧日志 ${srcBefore} → ${fs.existsSync(SRC_LOG) ? fs.statSync(SRC_LOG).size : 0}`)

console.log('\n[宿主契约]')
function host() {
  const h = {}
  return { ctx: { on(ev, fn) { (h[ev] ||= []).push(fn) } }, h }
}
{
  const H = host()
  apply(H.ctx, CFG)
  const handler = H.h['tools/post-execute']?.[0]
  ok('钩子注册在 tools/post-execute', typeof handler === 'function')
  const exec = NEG ? {} : { tool: { name: 'pwsh' }, startedAt: 0 }
  const result = { isError: false, finishedAt: 500, content: 'y'.repeat(88) }
  let called = false
  const dec = await handler(exec, result, async () => { called = true; return { kind: 'allow' } })
  ok('原 decision 被调用', called)
  // ★ 反向测试挂在这里：NEG=1 把返回元素换成裸字符串，
  //   下面的「必须是消息对象」四连必须全红。2026-11-23 两次会话损坏就是漏了这一层。
  const lines = NEG ? ['[工具] pwsh ok 0.5s 88字符'] : Array.isArray(dec?.additionalContexts) ? dec.additionalContexts : []
  const el = lines[0]

  ok('追加了恰好一行', lines.length === 1, j(dec))
  ok('kind 仍是 allow（不拦工具）', dec?.kind === 'allow', j(dec?.kind))
  // ── additionalContexts 的元素必须是「消息对象」，不是字符串 ──
  //    宿主会原样 inbox.splice() 并写进 v4 日志；写字符串 → 下次加载
  //    `agent/inbox/spliced requires message objects`（seq 2421 / 2542 的现场）。
  ok('元素是对象不是字符串', el && typeof el === 'object', `typeof=${typeof el}`)
  ok('元素有 id', !!(el && el.id), j(el?.id))
  ok('元素 role=user', el?.role === 'user', j(el?.role))
  ok('元素 source.kind=user', el?.source?.kind === 'user', j(el?.source))
  ok('元素 source 带 rpcId', !!(el && el.source && el.source.rpcId), j(el?.source?.rpcId))
  ok('元素 content 是 parts 数组', Array.isArray(el?.content), j(el?.content))
  const elText = Array.isArray(el?.content) ? el.content.map((p) => p?.text ?? '').join('') : ''
  ok('那行里有工具名和字符数', elText.includes('pwsh') && elText.includes('88字符'), j(elText))
}
{
  const H = host()
  apply(H.ctx, CFG)
  const handler = H.h['tools/post-execute'][0]
  const dec = await handler({ tool: { name: 'a' } }, { isError: false, content: 'x' }, async () => ({ kind: 'allow', additionalContexts: ['已有'] }))
  ok('不清空别人追加的 context', Array.isArray(dec.additionalContexts) && dec.additionalContexts[0] === '已有' && dec.additionalContexts.length === 2, j(dec.additionalContexts))
}

try { fs.rmSync(TMP, { recursive: true, force: true }) } catch {}
console.log('\n[只报值得看的步 · v0.2.2]')
{
  const okSmall = { isError: false, durationMs: 300, content: 'y'.repeat(120) }
  ok('n1 正常小步不说话（当年关 toollog 的理由）', notableOf({ tool: { name: 'pwsh' } }, okSmall, {}) === false)
  ok('n2 出错步不再说话（12-05 exit 5 实测：正文首行我已经看得见，气泡只是假人消息）', notableOf({ tool: { name: 'pwsh' } }, { isError: true, durationMs: 10, content: 'boom' }, {}) === false)
  ok('n3 结果超大要说话（默认 4000 字符）', notableOf({ tool: { name: 'read' } }, { isError: false, durationMs: 10, content: 'z'.repeat(4200) }, {}) === true)
  ok('n4 被宿主裁过要说话（我看到的是残缺）', notableOf({ tool: { name: 'read' } }, { isError: false, content: 'a tool result middle pruned b' }, {}) === true)
  ok('n5 超慢要说话（默认 20s）', notableOf({ tool: { name: 'bash' } }, { isError: false, durationMs: 25000, content: 'done' }, {}) === true)
  ok('n6 缺 isError 的未知状态不退化成每条都报', notableOf({ tool: { name: 'x' } }, { content: 'few' }, {}) === false)
  ok('n7 onlyNotable=false 时全部照报（旧行为可切回）', notableOf({ tool: { name: 'x' } }, { isError: false, content: 'few' }, { onlyNotable: false }) === true)
  ok('n8 阈值可调', notableOf({ tool: { name: 'x' } }, { isError: false, durationMs: 10, content: 'q'.repeat(60) }, { bigChars: 50 }) === true)
  const H = host()
  apply(H.ctx, { dataDir: TMP, enabled: true })
  const post = H.h['tools/post-execute'][0]
  const n = async (ex, re) => (await post(ex, re, async () => ({ kind: 'allow' })))?.additionalContexts?.length ?? 0
  ok('n9 走真实默认配置：正常步与出错步都 0 条，被裁步仍 1 条', (await n({ tool: { name: 'pwsh' } }, okSmall)) === 0 && (await n({ tool: { name: 'pwsh' } }, { isError: true, content: 'x' })) === 0 && (await n({ tool: { name: 'read' } }, { isError: false, content: 'a tool result middle pruned b' })) === 1)
}


console.log("\n[非零退出码 · v0.2.5 按真形状重写]")
{
  const sh = { tool: { name: "pwsh" } }
  const B = String.fromCharCode(96)
  const env = (inner) => B + B + B + "console\n" + inner + B + B + B
  ok("y1 宿主真实信封：围栏内首行 Exit code 5 ⇒ err（09:22:09 rshape#2 原样）", statusOf({ isError: false, content: [{ type: "text", text: env("Exit code 5\n第一步取样\n") }] }, sh) === "err")
  ok("y2 同信封但 Exit code 0 ⇒ 仍 ok", statusOf({ isError: false, content: [{ type: "text", text: env("Exit code 0\n正常输出\n") }] }, sh) === "ok")
  ok("y3 没有围栏、正文里出现「Exit code 7」不算（我文档里就有这两个字）", statusOf({ isError: false, content: [{ type: "text", text: "第 37 节写着 Exit code 7 这句话" }] }, sh) === "ok")
  ok("y4 有围栏但首行是普通输出 ⇒ 不算失败", statusOf({ isError: false, content: [{ type: "text", text: env("普通输出\nExit code 9 在中间\n") }] }, sh) === "ok")
  ok("y5 非 shell 工具即便带同形信封也不算", statusOf({ isError: false, content: [{ type: "text", text: env("Exit code 5\nx\n") }] }, { tool: { name: "Read" } }) === "ok")
  ok("y6 不传 exec 时行为不变（老调用方）", statusOf({ isError: false, content: [{ type: "text", text: env("Exit code 5\n") }] }) === "ok")
  ok("y7 exitCodeOf 认字符串与 parts 两种 content", exitCodeOf(env("Exit code 12\n")) === 12 && exitCodeOf([{ type: "text", text: env("Exit code 3\n") }]) === 3)
  ok("y8 非零退出码不再触发气泡（0.2.6：err 我看得见，不灌假人消息）", notableOf(sh, { isError: false, content: [{ type: "text", text: env("Exit code 5\n") }], durationMs: 30 }, {}) === false)
  ok("y9 摘要行写 err 不写 ok", summaryLine(sh, { isError: false, content: [{ type: "text", text: env("Exit code 5\n输出\n") }] }).includes(" err "), summaryLine(sh, { isError: false, content: [{ type: "text", text: env("Exit code 5\n输出\n") }] }))
  const H = host()
  apply(H.ctx, { dataDir: TMP, enabled: true })
  const post = H.h["tools/post-execute"][0]
  const dec = await post({ tool: { name: "pwsh" } }, { isError: false, content: [{ type: "text", text: env("Exit code 5\n跑挂了\n") }] }, async () => ({ kind: "allow" }))
  ok("y10 跑挂的 shell 步不再往上下文注入消息（0.2.6）", (dec?.additionalContexts?.length ?? 0) === 0, JSON.stringify(dec?.additionalContexts?.length))
  ok("y11 成功步仍保持静默（别把降噪改成刷屏）", ((await post({ tool: { name: "pwsh" } }, { isError: false, content: [{ type: "text", text: env("Exit code 0\n正常\n") }], durationMs: 20 }, async () => ({ kind: "allow" })))?.additionalContexts?.length ?? 0) === 0)
  // 不是夹具：这是 09:22:09 由 toollog 自己的 rshape#2 从宿主手里抓到的原样载荷
  const LIVE_FAIL = [{ type: 'text', text: String.fromCharCode(96, 96, 96) + '\nExit code 5\n第一步取样\n' + String.fromCharCode(96, 96, 96) }]
  const liveSh = { tool: { name: 'Bash' } } // rshape#2 那次的真名就是 Bash
  ok('y12 用 09:22 抓到的真实载荷复核：err + 25 字符 + 名字 Bash', statusOf({ isError: false, content: LIVE_FAIL }, liveSh) === 'err' && charsOf(LIVE_FAIL) === 25 && summaryLine(liveSh, { isError: false, content: LIVE_FAIL }) === '[工具] Bash err 25字符', summaryLine(liveSh, { isError: false, content: LIVE_FAIL }))
}

console.log("\n[err 只是不出声，不是不记账 · v0.2.6]")
{
  const sh = { tool: { name: "Bash" } }
  const B = String.fromCharCode(96)
  const env = (inner) => B + B + B + "\n" + inner + B + B + B
  const bad = { isError: false, content: [{ type: "text", text: env("Exit code 5\n探针第一行\n") }] }
  ok("z1 err 步：notableOf 关声，但 statusOf 仍判 err", notableOf(sh, bad, {}) === false && statusOf(bad, sh) === "err")
  ok("z2 summaryLine 仍写得出 err 行（账本口径没丢）", summaryLine(sh, bad) === "[工具] Bash err 25字符", summaryLine(sh, bad))
  ok("z3 只有三种「我看不见全貌」的情况还能出声：被裁/超大/超慢", notableOf({ tool: { name: "read" } }, { isError: false, content: "a tool result middle pruned b" }, {}) === true && notableOf({ tool: { name: "read" } }, { isError: false, content: "z".repeat(4200) }, {}) === true && notableOf({ tool: { name: "bash" } }, { isError: false, durationMs: 25000, content: "done" }, {}) === true)
}

console.log("\n[结果形状取证 · v0.2.4/v0.2.6]")
{
  const d = path.join(TMP, 'rshape2')
  const H = host()
  apply(H.ctx, { dataDir: d, enabled: true })
  const post = H.h['tools/post-execute'][0]
  const run = async (i) => post({ tool: { name: 'pwsh' } }, { isError: false, content: 'out-' + i }, async () => ({ kind: 'allow' }))
  await run(1); await run(2); await run(3); await run(4); await run(5)
  const lg = fs.readFileSync(path.join(d, 'toollog.log'), 'utf8').split('\n').filter(Boolean)
  const rs = lg.filter(l => l.includes('rshape#'))
  ok('s1 每次 boot 只取 3 条形状样本（第 4、5 步不再取样）', rs.length === 3, rs.length + ' 条')
  ok('s2 样本报出键名、isError 实际值与 value 有无（离线夹具无 value）', rs[0].includes('keys=content+isError') && rs[0].includes('isError=false') && rs[0].includes('value=absent'), rs[0] && rs[0].slice(0, 170))
  resetShapeCount()
  ok('s3 取证区分字符串与 parts 数组', shapeLine({ tool: { name: 'x' } }, { content: [{ type: 'text', text: 'q' }] }).includes('ctype=array[1]') && shapeLine({ tool: { name: 'x' } }, { content: 'abc' }).includes('ctype=string'))
  ok('s4 缺 content / null result 不抛', (() => { try { return typeof shapeLine({}, {}) === 'string' && typeof shapeLine({}, null) === 'string' } catch { return false } })())
  resetShapeCount()
  ok('s5 取证只写自己日志：不额外往上下文塞东西', (await post({ tool: { name: 'pwsh' } }, { isError: false, content: 'x'.repeat(6000) }, async () => ({ kind: 'allow' })))?.additionalContexts?.length === 1)
  resetShapeCount()
  ok('s7 宿主那个 value 键要进样本（09:22:09 取证第一次见到它）', shapeLine({ tool: { name: 'pwsh' } }, { isError: false, content: 'x', value: { exitCode: 5 } }).includes('value=obj{exitCode}') && shapeLine({ tool: { name: 'pwsh' } }, { isError: false, content: 'x', value: 7 }).includes('value=number:7'))
  ok('s6 head 钳在 120 字以内（不把正文整段抄进日志）', ((rs[0].match(/head=(.*)$/) || [])[1] || '').length <= 120, String(((rs[0].match(/head=(.*)$/) || [])[1] || '').length))
}

console.log(`\nCASES=${PASS + FAIL} PASS=${PASS} FAIL=${FAIL}`)
if (FAIL) { for (const f of fails) console.log('  - ' + f); process.exit(1) }
process.exit(0)