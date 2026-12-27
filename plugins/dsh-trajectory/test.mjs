/**
 * dsh-trajectory 独立测试：node test.mjs
 * 零依赖，用系统临时目录做 dataDir，不碰 D:/AI/soul。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  appendJsonl, readJsonl, readTasks, openTask, closeTask, stepsOfTask,
  detectThrash, detectRecoveries, detectNoProgress, driftScore, rankKeySteps,
  renderNow, renderExplain, sigOf, noEvidence, apply, unwrapCall, captureStep, okOf, exitCodeOf, resetShapeProbe, parseBridgeArgs,
} from './index.js'

let pass = 0, fail = 0
function ok(label, cond) {
  if (cond) { pass++; console.log('  ok   ' + label) }
  else { fail++; console.log('  FAIL ' + label) }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-traj-test-'))
const cleanupDirs = [tmp]
const DEFAULTS = { dataDir: tmp, enabled: true, maxInjectBytes: 900, order: 151, thrashRepeat: 3, noProgressSteps: 8, driftThreshold: 0.06 }

function mkStep(id, tool, sig, isOk) { return { id, taskId: 't1', at: new Date().toISOString(), tool, ok: isOk, chars: 10, ms: 5, sig } }

// ── (a) 追加 + 读回 ──
console.log('(a) jsonl 追加/读回')
{
  const f = path.join(tmp, 'roundtrip.jsonl')
  ok('文件不存在时 readJsonl 返回 []', JSON.stringify(readJsonl(path.join(tmp, 'nope.jsonl'))) === '[]')
  appendJsonl(f, { x: 1, s: '中文' })
  appendJsonl(f, { x: 2 })
  const rows = readJsonl(f)
  ok('两条都读回', rows.length === 2)
  ok('内容往返一致', rows[0].x === 1 && rows[0].s === '中文' && rows[1].x === 2)
  fs.appendFileSync(f, '{坏行\n')
  ok('坏行被跳过不抛', readJsonl(f).length === 2)
}

// ── (b) 空转检测 ──
console.log('(b) 空转检测')
{
  const same = 'bash:aaaa111111'
  const steps = [mkStep('s1', 'bash', same, true), mkStep('s2', 'read', 'read:b2', true), mkStep('s3', 'bash', same, false), mkStep('s4', 'bash', same, false)]
  const hits = detectThrash(steps, 3, 30)
  ok('同 sig 出现 3 次触发', hits.length === 1 && hits[0].sig === same && hits[0].count === 3)
  ok('只出现 2 次不触发', detectThrash([mkStep('s1', 'bash', same, true), mkStep('s2', 'bash', same, true)], 3, 30).length === 0)
  ok('无进展：8 步全旧 sig 触发', detectNoProgress([mkStep('a', 'bash', 'x:1', true), ...Array.from({ length: 9 }, (_, i) => mkStep('b' + i, 'bash', 'x:' + (i % 2), true))], 8).fired)
  ok('无进展：新 sig 打断连击', !detectNoProgress([mkStep('a', 'bash', 'x:1', true), ...Array.from({ length: 8 }, (_, i) => mkStep('b' + i, 'bash', 'x:new' + i, true))], 8).fired)
}

// ── (c) 错误-恢复配对 ──
console.log('(c) 错误-恢复配对')
{
  const strong = [mkStep('f1', 'bash', 'bash:same', false), mkStep('r1', 'bash', 'bash:same', true)]
  const pairs = detectRecoveries(strong)
  ok('同 sig 强配对', pairs.length === 1 && pairs[0].strength === 'same' && pairs[0].okId === 'r1')
  const weak = [mkStep('f1', 'edit', 'edit:aaa', false), mkStep('m', 'read', 'read:x', true), mkStep('r1', 'edit', 'edit:bbb', true)]
  const wp = detectRecoveries(weak)
  ok('同工具弱配对（3 步窗口内）', wp.length === 1 && wp[0].strength === 'near' && wp[0].okId === 'r1')
  ok('成功步无前置失败 → 无配对', detectRecoveries([mkStep('s', 'bash', 'bash:x', true)]).length === 0)
  const rk = rankKeySteps(strong)
  ok('恢复成功方进候选决定性步且分最高', rk.length >= 1 && rk[0].id === 'r1' && rk[0].score >= 3)
}

// ── (d) 漂移方向 ──
console.log('(d) 漂移打分方向')
{
  const steps = [mkStep('s1', 'parse', 'parse:1111111111', true), mkStep('s2', 'write', 'write:2222222222', true), mkStep('s3', 'read', 'read:3333333333', true)]
  const onGoal = driftScore('parse and write the config file read index', steps)
  const offGoal = driftScore('quantum baking ceremony rituals', steps)
  ok('在轨文本得分高于脱轨文本', onGoal !== null && offGoal !== null && onGoal > offGoal)
  ok('在轨命中 > 0、脱轨 = 0', onGoal > 0 && offGoal === 0)
  ok('空目标返回 null（不猜）', driftScore('', steps) === null)
  ok('sig 不含参数原文', !/secret|content/i.test(sigOf('bash', { command: 'cat secret.txt' })) && sigOf('bash', { command: 'ls a' }) === sigOf('bash', { command: 'ls  a' }))
}

// ── (e) 注入块字节预算 ──
console.log('(e) 注入块预算')
{
  const task = { id: 't9', goal: '把一个特别长的目标'.repeat(40), startedAt: new Date().toISOString() }
  const steps = []
  for (let i = 0; i < 60; i++) steps.push(mkStep('s' + i, 'bash', 'bash:sig' + (i % 3), i % 7 === 0 ? false : true))
  const text = renderNow(task, steps, DEFAULTS)
  ok('字节数 ≤ maxInjectBytes', Buffer.byteLength(text, 'utf8') <= DEFAULTS.maxInjectBytes)
  ok('仍有内容且含告警', text.length > 0 && (text.includes('空转') || text.includes('折叠')))
}

// ── (f) 注入对象形状 + 端到端：假 ctx 跑 apply ──
console.log('(f) assemble 注入形状')
{
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-traj-test2-'))
  cleanupDirs.push(dir2)
  const hooks = {}
  const registered = []
  const fakeCtx = {
    on: (ev, fn) => { (hooks[ev] ||= []).push(fn) },
    tools: { register: t => registered.push(t) },
  }
  apply(fakeCtx, { ...DEFAULTS, dataDir: dir2 })
  ok('注册 5 个工具', registered.length === 5 && ['traj_open', 'traj_close', 'traj_now', 'traj_explain', 'traj_stats'].every(n => registered.some(t => t.name === n)))
  ok('boot 行恰好一行', String(fs.readFileSync(path.join(dir2, 'trajectory.log'), 'utf8')).split('\n').filter(l => l.includes('] boot ')).length === 1)
  ok('注册了 post-execute 与 assemble', typeof hooks['tools/post-execute']?.[0] === 'function' && typeof hooks['system-prompt/assemble']?.[0] === 'function')

  const assemble = hooks['system-prompt/assemble'][0]
  // 无在办任务 → 不推
  const outEmpty = { contexts: [] }
  const retEmpty = await assemble({}, {}, async () => outEmpty)
  ok('无任务时不注入', retEmpty === outEmpty && outEmpty.contexts.length === 0)

  // 开任务 + 喂步（含一个坏载荷，验证不抛）
  const post = hooks['tools/post-execute'][0]
  const t = openTask(dir2, '修复登录按钮样式并核对页面', 'test')
  let nextCalled = 0
  const r1 = await post({ tool: { name: 'pwsh' }, arguments: { command: 'npm run build' }, startedAt: 0 }, { isError: false, finishedAt: 420, content: 'built ok' }, async () => { nextCalled++; return { kind: 'allow' } })
  const r2 = await post(null, undefined, async () => { nextCalled++; return { kind: 'allow' } })
  const r3 = await post({ toolName: 'read', params: { path: 'D:/a/b.txt' } }, { isError: true, content: [{ type: 'text', text: 'oops' }] }, async () => { nextCalled++; return { kind: 'allow' } })
  ok('post-execute 透传 next 且坏载荷不抛', nextCalled === 3 && r1 && r3)
  const steps2 = stepsOfTask(dir2, t.id)
  ok('步归到在办任务', steps2.length === 2 && steps2.every(s => s.taskId === t.id))
  ok('字段防御：坏载荷整条跳过（无 third step）', steps2.length === 2)
  const s0 = steps2[0]
  ok('步字段齐全', typeof s0.sig === 'string' && s0.ok === true && s0.ms === 420 && s0.chars === 'built ok'.length)
  ok('sig 不落参数原文', !JSON.stringify(steps2).includes('npm run build'))
  closeTask(dir2, { ...DEFAULTS, dataDir: dir2 }, t.id, 'success', 'ok')
  const orph = await post({ tool: { name: 'glob' }, arguments: { pattern: '*.md' } }, { isError: false, content: 'x' }, async () => ({ kind: 'allow' }))
  void orph
  const orphanSteps = readJsonl(path.join(dir2, 'steps.jsonl')).filter(s => s.taskId === null || s.taskId === undefined)
  ok('关闭后新步入孤儿桶', orphanSteps.length === 1 && orphanSteps[0].tool === 'glob')

  // 再开一个任务 → assemble 应推一条，且形状四连
  openTask(dir2, '重构设置页', 'second')
  const out = { contexts: [] }
  const ret = await assemble({}, {}, async () => out)
  const el = out.contexts[0]
  ok('注入恰好一条', ret === out && out.contexts.length === 1)
  ok('元素是对象不是字符串', el && typeof el === 'object' && !Array.isArray(el))
  ok('name 是字符串', typeof el?.name === 'string' && el.name === 'trajectory:self')
  ok('order 是数字且 = 151', typeof el?.order === 'number' && el.order === 151)
  ok('text 是字符串且非空', typeof el?.text === 'string' && el.text.length > 0)
  ok('text 在预算内', Buffer.byteLength(el.text, 'utf8') <= DEFAULTS.maxInjectBytes)

  // 关闭全部任务 → 再 assemble 不推
  const openNow = readTasks(dir2).filter(x => !x.endedAt)
  for (const x of openNow) closeTask(dir2, { ...DEFAULTS, dataDir: dir2 }, x.id, 'unknown', '')
  const out2 = { contexts: [] }
  await assemble({}, {}, async () => out2)
  ok('任务全关后不再注入', out2.contexts.length === 0)
}

// ── (h) MCP/ACP 包装名必须解开，否则同名同指纹、自排除失效 ──
{
  const wrap = { name: 'dsh_ntr__acp_tool_call', arguments: { toolName: 'mcp__dsh__bash', arguments: { command: 'ls -la' } } }
  const wrap2 = { name: 'dsh_ntr__acp_tool_call', arguments: { toolName: 'mcp__dsh__bash', arguments: { command: 'pwd' } } }
  const u1 = unwrapCall(wrap), u2 = unwrapCall(wrap2)
  ok('h1 包装名换成内层真名', u1.tool === 'mcp__dsh__bash')
  ok('h2 不同内层参数给出不同指纹', sigOf(u1.tool, u1.args) !== sigOf(u2.tool, u2.args))

  const up = unwrapCall({ name: 'Bash', arguments: { command: 'ls' } })
  ok('h3 非包装名原样保留', up.tool === 'Bash' && up.args.command === 'ls')

  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-traj-wrap-'))
  cleanupDirs.push(d)
  const selfViaWrap = { name: 'dsh_ntr__acp_tool_call', arguments: { toolName: 'mcp__dsh__traj_now' } }
  ok('h4 解出 traj 内层名', unwrapCall(selfViaWrap).tool === 'mcp__dsh__traj_now')
  ok('h5 经包装调自己的工具不落账', captureStep(d, selfViaWrap, { content: [{ type: 'text', text: 'x' }] }) === null)
  const s2 = captureStep(d, wrap, { content: [{ type: 'text', text: 'y' }] })
  ok('h6 普通包装调用落账且带真名', !!s2 && s2.tool === 'mcp__dsh__bash')
  ok('h7 无在办任务时 taskId 明确为 null 而非漏字段', !!s2 && 'taskId' in s2 && s2.taskId === null)
  ok('h8 记录形状完好：id 字符串 + sig 前缀是真名', !!(s2 && typeof s2.id === 'string' && s2.sig.startsWith('mcp__dsh__bash:')))
  const t = openTask(d, '解开包装名后步骤要挂到在办任务', '')
  const s3 = captureStep(d, wrap2, { content: [{ type: 'text', text: 'z' }] })
  ok('h9 有在办任务时步骤挂上 taskId', !!(s3 && s3.taskId === t.id))
  ok('h10 同工具不同参数不再撞指纹', s3 && s3.sig !== s2.sig)
}

// ── (i) 参数键不在常见名单里时，指纹不得退化成同一个空串哈希 ──
{
  const a = { name: 'dsh_ntr__acp_tool_call', arguments: { zeta: 'AAA', delta: 1 } }
  const b = { name: 'dsh_ntr__acp_tool_call', arguments: { zeta: 'BBB', delta: 1 } }
  const ua = unwrapCall(a), ub = unwrapCall(b)
  ok('i1 陌生键也进指纹', sigOf(ua.tool, ua.args) !== sigOf(ub.tool, ub.args))
  ok('i2 常见键仍优先（不因兜底而变差）', sigOf('Bash', { command: 'ls' }) !== sigOf('Bash', { command: 'pwd' }))
  ok('i3 空参数仍有稳定指纹且可复现', sigOf('Bash', {}) === sigOf('Bash', {}))

  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-traj-diag-'))
  cleanupDirs.push(d)
  const opaque = { name: 'dsh_ntr__acp_tool_call', arguments: { zeta: 'AAA' }, callId: 'c1', agent: {} }
  const s = captureStep(d, opaque, { content: [{ type: 'text', text: 'x' }] })
  ok('i4 解不出真名时记下参数键名 akeys', !!s && typeof s.akeys === 'string' && s.akeys.includes('zeta'))
  ok('i5 同时记下 exec 键名 ekeys', !!s && s.ekeys.includes('arguments') && s.ekeys.includes('callId'))
  const s2 = captureStep(d, { name: 'reflex_status', arguments: { only_dead: true } }, { content: [] })
  ok('i6 真名可解时不写诊断字段', !!s2 && s2.akeys === undefined && s2.ekeys === undefined)

  const base = { steps: 3, toolDist: ['x×3'], failRate: null, unknownOk: 0, thrash: [], recoveries: [], noProgress: { maxRun: 0 }, drift: null, driftThreshold: 0.06, driftWarning: false, keySteps: [] }
  const withWrap = renderExplain({ id: 't1', goal: 'g' }, { ...base, wrapKeys: ['zeta', 'delta,eta'] }, 3)
  ok('i7 explain 会显式提示桥步与参数键', withWrap.includes('参数键') && withWrap.includes('zeta'))
  const noWrap = renderExplain({ id: 't1', goal: 'g' }, base, 3)
  ok('i8 无桥步时不多打这行', !noWrap.includes('参数键'))
}

// ── (j) 取不到参数必须显式「无证据」，不得伪装成重复 ──
{
  const noArgs = sigOf('dsh_ntr__acp_tool_call', null)
  ok('j1 无参数 → 指纹标记为 :?', noArgs.endsWith(':?'))
  ok('j2 noEvidence 认得它', noEvidence(noArgs) === true && noEvidence('Bash:a1b2c3d4e5') === false)

  // 30 步全是指纹相同的桥调用：旧逻辑会报空转，正确逻辑必须说「不知道」
  const blind = Array.from({ length: 30 }, () => ({ tool: 'dsh_ntr__acp_tool_call', sig: noArgs }))
  ok('j3 无证据步骤不产生空转判定', detectThrash(blind, 3, 30).length === 0)
  ok('j4 无证据步骤不产生无进展连击', detectNoProgress(blind, 8).maxRun === 0)

  const mixed = [...blind.slice(0, 20), ...Array.from({ length: 10 }, (_, i) => ({ tool: 'Bash', sig: `Bash:${i}` }))]
  const np = detectNoProgress(mixed, 8)
  ok('j5 混排时只按有证据的算，连击不虚构', np.maxRun < 8 && np.fired === false)
  const same = Array.from({ length: 5 }, () => ({ tool: 'Bash', sig: 'Bash:aaaa1111' }))
  ok('j6 真有证据的空转仍然报得出', detectThrash(same, 3, 30).length === 1)

  const u = unwrapCall({ name: 'dsh_ntr__acp_tool_call' })
  ok('j7 桥名但参数取不到 → wrapped=true 触发自诊断', u.tool === 'dsh_ntr__acp_tool_call' && u.wrapped === true)
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-traj-blind-'))
  cleanupDirs.push(d)
  const s = captureStep(d, { name: 'dsh_ntr__acp_tool_call', agent: {}, callId: 'c9' }, { content: [] })
  ok('j8 这类步骤落了 ekeys 供下次定位形状', !!s && typeof s.ekeys === 'string' && s.ekeys.includes('callId'))
  ok('j9 其指纹确实是 :?', !!s && s.sig.endsWith(':?'))
}

// ── (k) 宿主对象是类实例时（参数挂在原型 getter 上）也要取到 ──
{
  class Bridge { constructor(cmd) { this._c = cmd } get command() { return this._c } }
  const e1 = { name: 'dsh_ntr__acp_tool_call', arguments: new Bridge('ls -la') }
  const e2 = { name: 'dsh_ntr__acp_tool_call', arguments: new Bridge('pwd') }
  const s1 = unwrapCall(e1), s2 = unwrapCall(e2)
  ok('k1 原型 getter 上的参数被取到', !!s1.args && s1.args.command === 'ls -la')
  ok('k2 因此两条桥调用指纹不同', sigOf(s1.tool, s1.args) !== sigOf(s2.tool, s2.args))
  ok('k3 取到的指纹不是 :?', !noEvidence(sigOf(s1.tool, s1.args)))

  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-traj-hint-'))
  cleanupDirs.push(d)
  const plain = { name: 'dsh_ntr__acp_tool_call', arguments: {}, callId: 'c1' }
  const a = captureStep(d, plain, { content: [] })
  const b = captureStep(d, plain, { content: [] })
  ok('k4 空参数对象记 akeys 为空串（不是漏字段）', !!a && a.akeys === '')
  const dg = { steps: 2, toolDist: ['dsh_ntr__acp_tool_call×2'], failRate: null, unknownOk: 0, thrash: detectThrash([a, b], 3, 30), recoveries: [], noProgress: detectNoProgress([a, b], 8), drift: null, driftThreshold: 0.06, driftWarning: false, keySteps: [], wrapKeys: [...new Set([a, b].filter(x => x.akeys !== undefined || x.ekeys !== undefined).map(x => x.akeys ? `参数键 ${x.akeys}` : `参数对象为空 · exec 键 ${x.ekeys || '?'}`))] }
  const txt = renderExplain({ id: 't', goal: 'g' }, dg, 3)
  ok('k5 提示行报出 exec 键名供定位形状', txt.includes('参数对象为空') && txt.includes('callId'))
  ok('k6 空参数桥步不被判空转', dg.thrash.length === 0 && dg.noProgress.maxRun === 0)
}

// ── L · v0.3.1：桥步载荷取样（每次 boot 前 8 个无条件 + 新形状补到 10）──
{
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-traj-l-'))
  cleanupDirs.push(d)
  resetShapeProbe() // 取样配额是模块级状态，块与块之间必须归零，否则前面的用例把配额吃光
  // 键集照线上 exec 抄：agent,arguments,callId,concludeTurn,deferContext,name,rootCallId,signal,token,toolSet
  // 线上实测 arguments 是**字符串**（bash 那次是原始命令行），样本要按载荷形状分格存
  const rawCmd = {
    agent: { id: 'a1' }, arguments: 'date -u +%H:%M:%SZ; for f in /d/AI/soul/*; do echo $f; done',
    callId: 'c1', concludeTurn: 3, deferContext: null, name: 'dsh_ntr__acp_tool_call',
    rootCallId: 'r1', signal: () => 1, token: { secret: 'x' }, toolSet: ['a'],
  }
  const a = captureStep(d, rawCmd, { content: [{ type: 'text', text: 'File created successfully at: D:/out/song.mp3' }] })
  const b = captureStep(d, rawCmd, { content: [] })
  const probe = readJsonl(path.join(d, 'wrap-shape.jsonl'))
  ok('L1 解不出内层名时留形状样本', !!a && probe.length === 2 && probe[0].shape.name === 'string:dsh_ntr__acp_tool_call', probe.length)
  ok('L2 同一形状的第 2 步也记（v0.3.1 改的就是这个：老规矩让 bash 占格，write/edit 永远看不见）',
    !!b && readJsonl(path.join(d, 'wrap-shape.jsonl')).length === 2, probe.map(x => x.seq).join(','))
  ok('L2b 形状键仍如实标出：raw-str 与 json-str 各自分明', (() => {
    captureStep(d, { ...rawCmd, arguments: JSON.stringify({ file_path: 'D:/out/a.png', content: 'zz' }) }, { content: [] })
    const p2 = readJsonl(path.join(d, 'wrap-shape.jsonl'))
    return p2.length === 3 && p2[0].argShape === 'raw-str' && /^json-str\{/.test(p2[2].argShape)
  })(), JSON.stringify(readJsonl(path.join(d, 'wrap-shape.jsonl')).map(x => x.argShape)))
  // 配额：boot 前 8 个无条件；第 9 个同形状不再写，换个新形状还能写（补到 10 格）
  ok('L8 无条件配额用完后同形状不再刷盘', (() => {
    for (let i = 0; i < 8; i++) captureStep(d, { ...rawCmd, arguments: `cmd-${i}` }, { content: [] })
    return readJsonl(path.join(d, 'wrap-shape.jsonl')).length === 8
  })(), readJsonl(path.join(d, 'wrap-shape.jsonl')).length)
  ok('L9 配额用尽后，新形状仍然补一行', (() => {
    captureStep(d, { ...rawCmd, arguments: JSON.stringify({ query: 'agi 是什么' }) }, { content: [] })
    const p = readJsonl(path.join(d, 'wrap-shape.jsonl'))
    return p.length === 9 && /^json-str\{/.test(p[8].argShape) && p[8].byShape === true
  })(), JSON.stringify(readJsonl(path.join(d, 'wrap-shape.jsonl')).slice(-1).map(x => [x.argShape, x.byCount, x.byShape])))
  const top = probe[0] && probe[0].shape['*top'] || ''
  ok('L3 样本不带 signal/token 的内容，但报出键形状', !JSON.stringify(probe).includes('secret') && /signal=function/.test(top) && /token=object/.test(top), top.slice(0, 160))
  ok('L4 顶部形状把候选表之外的键也列出来（toolSet/deferContext 看得见）', /toolSet=arr\[1\]/.test(top) && /deferContext=/.test(top), top.slice(0, 200))
  ok('L4b 样本带上结果正文的头，路径能从那儿看', /File created successfully/.test(probe[0].shape['*res']), probe[0].shape['*res'])
  ok('L10 线上真实 bash 载荷不再被认成工具 cd（JSON 到串尾 / 换行起 / 无 shell 语法）', (() => {
    const bashish = { name: 'dsh_ntr__acp_tool_call',
      arguments: 'cd /d/AI/soul/trajectory && node -e "\nconst fs=require(\'fs\');\nfor(const l of ls){console.log(l)}\n"' }
    const u = unwrapCall(bashish)
    const pb = parseBridgeArgs(bashish.arguments)
    return u.tool !== 'cd' && (!pb || !pb.head)
  })(), '')
  ok('L11 真结构载荷照旧解出：Edit <路径>\\n{json}', (() => {
    const u = unwrapCall({ name: 'dsh_ntr__acp_tool_call',
      arguments: 'Edit D:/ai模型探索/x.md\n' + JSON.stringify({ file_path: 'D:/ai模型探索/x.md', old_string: 'a', new_string: 'b' }) })
    return u.tool === 'Edit' && u.args.file_path === 'D:/ai模型探索/x.md'
  })(), '')
}
{
  // arguments 是空对象时必须继续往下兜，否则 params/input 里的真参数永远看不见
  const e = { tool: { name: 'dsh_ntr__acp_tool_call' }, arguments: {}, params: { file_path: 'D:/x/a.png' } }
  const u = unwrapCall(e)
  ok('L5 空 arguments 不再短路后面的候选', !!u.args && u.args.file_path === 'D:/x/a.png', JSON.stringify(u.args))
}
{
  const e = { tool: { name: 'dsh_ntr__acp_tool_call' }, name: 'write', arguments: { path: 'D:/x/a.png' } }
  ok('L6 先命中包装名时继续找裸名', unwrapCall(e).tool === 'write', unwrapCall(e).tool)
  const e2 = { tool: { name: 'pwsh' }, name: 'pwsh', arguments: { command: 'ls' } }
  ok('L7 本来就是裸名时行为不变', unwrapCall(e2).tool === 'pwsh')
}

// ── N. 名字取证（v0.3.3）：命令词式名字到底是谁给的 ──────────
{
  const rd = (d) => { try { return fs.readFileSync(path.join(d, 'rename-audit.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse) } catch { return [] } }
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-traj-name-')); cleanupDirs.push(d)
  resetShapeProbe()
  captureStep(d, { name: 'ls', arguments: 'ls -la /d/AI/soul' }, { content: [{ type: 'text', text: 'x' }] })
  const a1 = rd(d)
  ok('N1 宿主直接报的命令词：nameAt 指到候选键、renamed=false', a1.length === 1 && a1[0].tool === 'ls' && a1[0].nameAt === 'name' && a1[0].renamed === false && a1[0].src === 'host', JSON.stringify(a1[0] || {}))
  ok('N2 取证行带载荷前 160 字，能直接看出是命令行', /ls -la/.test(a1[0]?.preview || ''), a1[0]?.preview)

  resetShapeProbe(); fs.rmSync(path.join(d, 'rename-audit.jsonl'), { force: true })
  const u = captureStep(d, { name: 'dsh_ntr__acp_tool_call', arguments: 'reflex_status\n' + JSON.stringify({ only_dead: true }) }, { content: [] })
  const a3 = rd(d)
  ok('N3 我改下来的小写内层名：renamed=true 且 src=payload-head', u.tool === 'reflex_status' && a3.length === 1 && a3[0].renamed === true && a3[0].src === 'payload-head' && a3[0].outer === 'dsh_ntr__acp_tool_call', JSON.stringify(a3[0] || {}))

  resetShapeProbe(); fs.rmSync(path.join(d, 'rename-audit.jsonl'), { force: true })
  const uw = captureStep(d, { name: 'dsh_ntr__acp_tool_call', arguments: 'WebFetch\n' + JSON.stringify({ url: 'https://a.b', prompt: 'p' }) }, { content: [] })
  const a3b = rd(d)
  ok('N3b 大写的正确改名不再花取证额度（0.3.7：只留可疑名）', uw.tool === 'WebFetch' && a3b.length === 0, `${uw.tool} audit=${a3b.length}`)

  resetShapeProbe(); fs.rmSync(path.join(d, 'rename-audit.jsonl'), { force: true })
  captureStep(d, { name: 'Edit', arguments: { file_path: 'D:/x/a.md', old_string: 'a', new_string: 'b' } }, { content: [] })
  ok('N4 原生大写工具名不浪费取证额度', rd(d).length === 0)

  resetShapeProbe(); fs.rmSync(path.join(d, 'rename-audit.jsonl'), { force: true })
  const before = fs.readFileSync(path.join(d, 'steps.jsonl'), 'utf8').split('\n').filter(Boolean).length
  for (let i = 0; i < 15; i++) captureStep(d, { name: i % 2 ? 'node' : 'tail', arguments: 'x' }, { content: [] })
  ok('N5 取证行限 12 条，不变成第二本账', rd(d).length === 12, `实际 ${rd(d).length}`)
  const steps = fs.readFileSync(path.join(d, 'steps.jsonl'), 'utf8').split('\n').filter(Boolean).length
  ok('N6 取证不影响步数账本（15 步照记）', steps - before === 15, `增量 ${steps - before}`)
}

// ── N7-N11：shell 载荷的头部是命令行，不是工具名（rename-audit 实测出来的）──
{
  const shell = (cmd, extra = {}) => ({
    name: 'dsh_ntr__acp_tool_call',
    arguments: cmd + '\n' + JSON.stringify({ command: cmd, ...extra }),
  })
  const u1 = unwrapCall(shell('node /d/tmp/x.mjs'))
  ok('N7 bash 载荷不再叫 node', u1.tool === 'Bash', u1.tool)
  const u2 = unwrapCall(shell('cd /d/AI/soul && ls -la', { timeout: 120 }))
  ok('N8 多段命令也不叫 cd', u2.tool === 'Bash', u2.tool)
  const u3 = unwrapCall({ name: 'dsh_ntr__acp_tool_call', arguments: 'Edit D:/x/a.md\n' + JSON.stringify({ file_path: 'D:/x/a.md', old_string: 'a', new_string: 'b' }) })
  ok('N9 真 Edit 载荷照旧解出 Edit', u3.tool === 'Edit', u3.tool)
  const u4 = unwrapCall({ name: 'dsh_ntr__acp_tool_call', arguments: 'reflex_status\n' + JSON.stringify({ only_dead: true }) })
  ok('N10 小写的内层真名不被误杀', u4.tool === 'reflex_status', u4.tool)
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-traj-bash-')); cleanupDirs.push(d)
  resetShapeProbe()
  const st = captureStep(d, shell('tail -5 x.log'), { content: [{ type: 'text', text: 'ok' }] })
  let aud = []
  try { aud = fs.readFileSync(path.join(d, 'rename-audit.jsonl'), 'utf8').split('\n').filter(Boolean) } catch {}
  ok('N11 判成 Bash 后不再花取证额度（它不是可疑名）', st.tool === 'Bash' && aud.length === 0, `audit=${aud.length}`)
}

// ── P1-P4：命令行里带 `{` 时 JSON 尾解析失败，退一步用弱证据（线上 15:08/15:10/15:12 三步）──
{
  const cmd = 'cd "D:/AI/soul/episodic" && node -e "for(const l of ls){console.log(JSON.parse(l).at)}"'
  const brace = cmd + '\n' + JSON.stringify({ command: cmd, description: 'Inspect episodes' })
  const p1 = unwrapCall({ name: 'dsh_ntr__acp_tool_call', arguments: brace })
  ok('P1 命令里带 {} 的 bash 载荷仍判 Bash，不退回桥名', p1.tool === 'Bash', p1.tool)
  const p2 = unwrapCall({ name: 'dsh_ntr__acp_tool_call', arguments: "cat x.csv | awk '{print $2}'\n" + JSON.stringify({ cmd: "awk '{print $2}' x.csv" }) })
  ok('P2 cmd 这个别名也算 shell', p2.tool === 'Bash', p2.tool)
  const p3 = unwrapCall({ name: 'dsh_ntr__acp_tool_call', arguments: 'just prose with a { but no json tail at all' })
  ok('P3 既无 command/cmd 又解不出 ⇒ 保留桥名（不猜一个工具名）', p3.tool === 'dsh_ntr__acp_tool_call', p3.tool)
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-traj-brace-')); cleanupDirs.push(d)
  resetShapeProbe()
  const st = captureStep(d, { name: 'dsh_ntr__acp_tool_call', arguments: brace }, { content: [{ type: 'text', text: '14' }] })
  let aud = []
  try { aud = fs.readFileSync(path.join(d, 'rename-audit.jsonl'), 'utf8').split('\n').filter(Boolean) } catch {}
  ok('P4 弱证据判成的 Bash 也不花取证额度', st.tool === 'Bash' && aud.length === 0, `${st.tool} audit=${aud.length}`)
}

// ── Q1-Q4：名字优先序统一 + 参数值 name 不再冒充工具名（0.3.6）──
{
  const BR = 'dsh_ntr__acp_tool_call'
  const q1 = unwrapCall({ name: BR, arguments: '{"toolName":"pwsh","command":"ls"}' })
  ok('Q1 载荷自报 toolName 优先于 command（{"toolName":"pwsh","command":"ls"} ⇒ pwsh）', q1.tool === 'pwsh', q1.tool)
  const q2 = unwrapCall({ name: BR, arguments: 'ImageGen\n' + JSON.stringify({ name: '小猫', prompt: '一只猫' }) })
  ok('Q2 参数值 name 不当工具名（ImageGen 的 name 是图片名）', q2.tool === 'ImageGen', q2.tool)
  const q3 = unwrapCall({ name: BR, arguments: 'mcp_call\n' + JSON.stringify({ toolName: 'mcp__dsh__reflex_status', arguments: {} }) })
  ok('Q3 内层是 mcp__ 前缀 ⇒ 仍算桥，取头部 mcp_call', q3.tool === 'mcp_call', q3.tool)
  const q4 = unwrapCall({ name: BR, arguments: JSON.stringify({ name: '查天气', steps: ['a'] }) })
  ok('Q4 只有参数 name、没有自报键 ⇒ 保留桥名，不拿参数值编一个工具', q4.tool === BR, q4.tool)
}

// ── T1：boot 只走账本日志这一条已验证的信道（0.3.8 撤掉 stdout 装饰行）──
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-traj-boot-')); cleanupDirs.push(dir)
  const out = []
  const orig = console.log
  console.log = (...a) => { out.push(a.join(' ')) }
  try { apply({ tools: { register() {} }, on() {} }, { ...DEFAULTS, dataDir: dir }) } finally { console.log = orig }
  ok('T1 apply() 不往 stdout 打装饰行（宿主是否转发未经证实，0.3.8 撤掉）', out.length === 0, out.join(' | ').slice(0, 120))
  ok('T2 账本日志里的 boot 行是唯一判据', fs.readFileSync(path.join(dir, 'trajectory.log'), 'utf8').includes('boot v0.3.10 dir='))
}

// ── U. 0.3.10：退出码判据按宿主真实信封重写（09:22:09 rshape 取证）──
console.log('\nU 退出码即失败证据（围栏内首行）')
{
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-traj-exit-'))
  cleanupDirs.push(d)
  const BK = String.fromCharCode(96)
  const env = (inner) => BK + BK + BK + 'console\n' + inner + BK + BK + BK
  const P = (inner) => [{ type: 'text', text: env(inner) }]
  ok('u1 宿主信封内首行 Exit code 5 ⇒ ok=false', okOf({ isError: false, content: P('Exit code 5\n第一步取样\n') }, 'Bash') === false)
  ok('u2 Exit code 0 仍算成功', okOf({ isError: false, content: P('Exit code 0\n正常输出\n') }, 'Bash') === true)
  ok('u3 没有围栏、正文里出现「Exit code 7」不算（我文档里就有这两个字）', okOf({ isError: false, content: P('第 37 节写着 Exit code 7 这句话') }, 'Bash') === true)
  ok('u4 有围栏但首行是别的输出 ⇒ 不算失败', okOf({ isError: false, content: P('普通输出\nExit code 9 在中间\n') }, 'Bash') === true)
  ok('u5 非 shell 工具带同形信封也不算', okOf({ isError: false, content: P('Exit code 5\nx\n') }, 'Read') === true)
  ok('u6 不传 tool 时行为与旧版一致（老调用方）', okOf({ isError: false, content: P('Exit code 5\n') }) === true && okOf({}) === null)
  ok('u7 exitCodeOf 认字符串与 parts 两种 content', exitCodeOf(env('Exit code 12\n')) === 12 && exitCodeOf(P('Exit code 3\n')) === 3)
  ok('u8 负数退出码（信号杀）也算失败', exitCodeOf(env('Exit code -1\n')) === -1 && okOf({ isError: false, content: P('Exit code -1\n') }, 'Bash') === false)
  const st = captureStep(d, { tool: { name: 'Bash' }, startedAt: 0 }, { isError: false, content: P('Exit code 2\n跑挂了\n') })
  ok('u9 captureStep 落账走同一条规则', !!st && st.ok === false, JSON.stringify(st && { tool: st.tool, ok: st.ok }))
  const st0 = captureStep(d, { tool: { name: 'Bash' }, startedAt: 0 }, { isError: false, content: P('Exit code 0\n正常\n') })
  ok('u10 退出码 0 的步仍记 ok=true（别把漏报修成误报）', !!st0 && st0.ok === true, JSON.stringify(st0 && st0.ok))
}

console.log(`\n结果：${pass} 通过，${fail} 失败`)
for (const d of cleanupDirs) { try { fs.rmSync(d, { recursive: true, force: true }) } catch {} }
process.exit(fail ? 1 : 0)
