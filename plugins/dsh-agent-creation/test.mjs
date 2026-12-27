// dsh-agent-creation v0.2 · 自动捕获测试。node test.mjs 直跑。
// 直接驱动 tools/post-execute 钩子（合成 exec/result），断言落盘对象的形状。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, readEvents, aggregate, parseBridgeArgs, pathsFromResult, resultIsFailure } from './index.js'

const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), 'crx-'))
const okResult = { content: [{ type: 'text', text: 'File created successfully' }] }

/** 起插件，返回 { dir, post(exec,result), assemble(), lines(), logText(), book() }。 */
function boot(config = {}) {
  const root = mk()
  const dir = path.join(root, 'data')
  const sibling = path.join(root, 'sibling')
  fs.mkdirSync(sibling, { recursive: true })
  fs.writeFileSync(path.join(sibling, 'witness.txt'), 'untouched\n')
  const hooks = {}
  const ctx = { tools: { register() {} }, on: (evt, fn) => { hooks[evt] = fn } }
  apply(ctx, { dataDir: dir, ...config })
  const post = async (exec, result) =>
    hooks['tools/post-execute'](exec, result, async () => 'NEXT-RETURNED')
  const artifactRoot = path.join(root, 'files')
  fs.mkdirSync(artifactRoot, { recursive: true })
  const makeFile = (name, content) => {
    const f = path.join(artifactRoot, name)
    fs.mkdirSync(path.dirname(f), { recursive: true })
    fs.writeFileSync(f, content)
    return f
  }
  const writeExec = f => ({ toolName: 'write', arguments: { file_path: f } })
  return {
    root, dir, sibling, hooks, post, makeFile, writeExec,
    lines: () => readEvents(dir),
    rawLedger: () => { try { return fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8') } catch { return '' } },
    logText: () => { try { return fs.readFileSync(path.join(dir, 'creation.log'), 'utf8') } catch { return '' } },
    book: () => { try { return fs.readFileSync(path.join(dir, '她的东西.md'), 'utf8') } catch { return '' } },
  }
}

const snapshot = d => fs.readdirSync(d, { recursive: true })
  .filter(p => fs.statSync(path.join(d, p)).isFile())
  .map(p => `${p}:${fs.readFileSync(path.join(d, p), 'utf8')}`).sort().join('|')

test('boot 记 boot v0.3.4 行 + 注册两类钩子；默认 dataDir 下账本可不存在', async () => {
  const b = boot()
  assert.match(b.logText(), /boot v0.3.4 dir=/)
  assert.match(b.logText(), /autoCapture on: hooks registered: assemble \+ tools\/post-execute/)
  assert.ok(typeof b.hooks['tools/post-execute'] === 'function')
  assert.ok(typeof b.hooks['system-prompt/assemble'] === 'function')
})

test('写盘的 png 自动落 work_new：落盘对象形状逐字段断言', async () => {
  const b = boot()
  const f = b.makeFile('sketch.png', Buffer.alloc(2048, 7))
  const ret = await b.post(b.writeExec(f), okResult)
  assert.equal(ret, 'NEXT-RETURNED', 'waterfall 必须返回 next() 的结果')
  const evs = b.lines()
  assert.equal(evs.length, 1)
  const e = evs[0]
  assert.equal(typeof e.id, 'string'); assert.match(e.id, /^w-/)
  assert.equal(e.kind, 'work_new')
  assert.equal(typeof e.at, 'string'); assert.ok(!Number.isNaN(Date.parse(e.at)))
  assert.equal(e.auto, true)
  assert.equal(e.worksKind, 'draw')
  assert.equal(typeof e.file, 'string'); assert.equal(path.normalize(e.file), path.normalize(f))
  assert.equal(typeof e.bytes, 'number'); assert.equal(e.bytes, 2048)
  assert.equal(typeof e.mtimeMs, 'number')
  assert.equal(e.sourceTool, 'write')
  assert.equal(typeof e.name, 'string'); assert.equal(e.name, 'sketch')
  assert.match(b.logText(), /auto-work work_new sketch\.png 2048B tool=write/)
})

test('抄本自动重建：注入块与抄本都把自动件标出来', async () => {
  const b = boot({ maxInjectBytes: 900 })
  const f = b.makeFile('song.mp3', Buffer.alloc(500, 1))
  await b.post(b.writeExec(f), okResult)
  assert.match(b.book(), /《song》/)
  assert.match(b.book(), /自动登记/)
  const out = await b.hooks['system-prompt/assemble']({ contexts: [] }, {}, async () => ({ contexts: [] }))
  const block = out.contexts.find(c => c.name === 'creation:self')
  assert.ok(block, 'assemble 应注入 creation:self 块')
  assert.match(block.text, /自动登记/)
  assert.ok(Buffer.byteLength(block.text, 'utf8') <= 900, '注入块在字节预算内（字节感知）')
})

test('保守判定：各排除路径一律不落账', async () => {
  const b = boot()
  const leak = path.join(b.root, 'D', 'AI', 'soul', 'creation', 'leak.png')
  fs.mkdirSync(path.dirname(leak), { recursive: true })
  fs.writeFileSync(leak, 'x'.repeat(10))
  const badAbs = leak.replace(/^([A-Za-z]:)/, 'D:/').replace(/\\AI\\soul/, '/AI/soul')
  // 上面保证 D:/AI/ 前缀形态：直接用字面量验证规则本身
  for (const [name, content] of [['script.py', 'x'.repeat(10)], ['ledger.jsonl', '{}\n'],
    ['node_modules/pkg/out.png', 'x'.repeat(10)], ['dist/bundle.html', '<html>x</html>'],
    ['random/data.json', '{}'], ['noext', 'hi']]) {
    const f = b.makeFile(name, content)
    await b.post({ toolName: 'edit', arguments: { file_path: f } }, okResult)
  }
  const empty = b.makeFile('empty.png', '')
  await b.post({ toolName: 'write', arguments: { file_path: empty } }, okResult)
  await b.post({ toolName: 'write', arguments: { file_path: 'D:/AI/soul/whatever.png' } }, okResult)
  void badAbs
  assert.equal(b.lines().length, 0, '以上全部应跳过')
  assert.match(b.logText(), /扩展名 \.py 不算产物/)
  assert.match(b.logText(), /jsonl 是账本/)
  assert.match(b.logText(), /排除目录/)
  assert.match(b.logText(), /账户区/)
  assert.match(b.logText(), /不在输出目录/)
  assert.match(b.logText(), /minBytes/)
  assert.match(b.logText(), /无扩展名/)
})

test('输出目录下的 json/csv 算作品；游离的 json 不算', async () => {
  const b = boot()
  const j = b.makeFile('output/report.json', '{"rows":123}')
  await b.post(b.writeExec(j), okResult)
  assert.equal(b.lines().length, 1)
  assert.equal(b.lines()[0].worksKind, 'other')
  const stray = b.makeFile('notes/config.json', '{"x":1}')
  await b.post(b.writeExec(stray), okResult)
  assert.equal(b.lines().length, 1, '非输出目录的 json 不落账')
})

test('去重：同一版本再写不重复落账；内容变了落第二条 work_version', async () => {
  const b = boot()
  const f = b.makeFile('story.md', '# 第一稿')
  await b.post(b.writeExec(f), okResult)
  assert.equal(b.lines().length, 1)
  await b.post(b.writeExec(f), okResult)
  assert.equal(b.lines().length, 1, '同 bytes:mtime 不重记')
  assert.match(b.logText(), /同一版本已记过/)
  // 改内容并推开 mtime，保证 sig 变化
  const t = Date.now() / 1000
  fs.writeFileSync(f, '# 第一稿——加了结尾，长了一些')
  fs.utimesSync(f, t + 10, t + 10)
  await b.post({ toolName: 'edit', arguments: { path: f } }, okResult)
  const evs = b.lines()
  assert.equal(evs.length, 2)
  assert.equal(evs[1].kind, 'work_version')
  assert.equal(evs[1].work, evs[0].id, '版本要挂到首条记录的作品 id 上')
  assert.equal(evs[1].auto, true)
  const w = aggregate(evs).get(evs[0].id)
  assert.equal(w.versions.length, 1)
})

test('失败的写不落账：[exit code: N] 与 isError 块两种标记都认', async () => {
  const b = boot()
  const f = b.makeFile('draft.html', '<h1>hi</h1>')
  await b.post(b.writeExec(f), { content: [{ type: 'text', text: 'boom [exit code: 1]' }] })
  assert.equal(b.lines().length, 0)
  assert.match(b.logText(), /执行失败，不落账/)
  await b.post(b.writeExec(f), { content: [{ type: 'text', text: 'nope', isError: true }] })
  assert.equal(b.lines().length, 0)
  await b.post(b.writeExec(f), { isError: true, content: [] })
  assert.equal(b.lines().length, 0)
  // 同一文件成功一次 → 才落
  await b.post(b.writeExec(f), okResult)
  assert.equal(b.lines().length, 1)
})

test('桥调用：能解出内层名就解，解不出路径也绝不伪造', async () => {
  const b = boot()
  const f = b.makeFile('real.png', Buffer.alloc(64, 3))
  const ret = await b.post(
    { toolName: 'dsh_ntr__acp_tool_call', arguments: { toolName: 'write' } }, okResult)
  assert.equal(ret, 'NEXT-RETURNED')
  assert.equal(b.lines().length, 0)
  // v0.3.0 的变化：不再一律按「桥」挡掉，而是先解载荷 —— 解出 write 但没路径，跳过原因是「取不到目标路径」
  assert.match(b.logText(), /auto-skip write: 参数里取不到目标路径，不猜/)
  void f
})

test('桥调用（无内层名、无写盘证据）：按证据不足跳过', async () => {
  const b = boot()
  const f = b.makeFile('mentioned.png', Buffer.alloc(64, 4))
  await b.post({ tool: { name: 'dsh_ntr__acp_tool_call' }, arguments: `ls ${f}` }, okResult)
  assert.equal(b.lines().length, 0, '命令行字符串里出现的路径不算作品')
  assert.match(b.logText(), /没有写盘证据/)
})

test('总量闸：maxAutoWorks 到数即停，带日志原因', async () => {
  const b = boot({ maxAutoWorks: 2 })
  for (const n of ['a1.png', 'a2.png', 'a3.png']) {
    await b.post(b.writeExec(b.makeFile(n, Buffer.alloc(32, 9))), okResult)
  }
  assert.equal(b.lines().length, 2)
  assert.match(b.logText(), /auto 记录已到上限 2，停写/)
})

test('非写盘工具完全静默；next() 永远被调用且只一次', async () => {
  const b = boot()
  let nextCalls = 0
  const ret = await b.hooks['tools/post-execute'](
    { toolName: 'say', arguments: { text: 'hi' } }, okResult, async () => { nextCalls++; return 'R' })
  assert.equal(ret, 'R'); assert.equal(nextCalls, 1)
  assert.equal(b.lines().length, 0)
  assert.ok(!/say/.test(b.logText()), '非写盘工具不写日志（防刷屏）')
})

test('账本只增：auto 记录不改写既有行；重启后从账本重建去重表', async () => {
  const b = boot()
  const f = b.makeFile('keep.png', Buffer.alloc(100, 5))
  await b.post(b.writeExec(f), okResult)
  const before = b.rawLedger()
  const root = path.dirname(path.dirname(f))
  // 手工行也在账里（append 语义），auto 后原行逐字仍在
  const b2 = bootFrom(b.dir, root)
  await b2.post(b2.writeExec(f), okResult)
  assert.equal(b2.rawLedger(), before, '重启后同版本不应新增任何行')
  assert.ok(b2.rawLedger().startsWith(before))
  function bootFrom(dir, artRoot) {
    const hooks = {}
    const ctx = { tools: { register() {} }, on: (evt, fn) => { hooks[evt] = fn } }
    apply(ctx, { dataDir: dir })
    return {
      rawLedger: () => fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8'),
      writeExec: p => ({ toolName: 'write', arguments: { file_path: p } }),
      post: (exec, result) => hooks['tools/post-execute'](exec, result, async () => 'N'),
    }
  }
})

test('越界检查：除自己的 dataDir 外，别处目录零改动', async () => {
  const b = boot()
  const f = b.makeFile('pic.jpg', Buffer.alloc(80, 2))
  await b.post(b.writeExec(f), okResult)
  await b.post(b.writeExec(f), okResult)
  const witness = snapshot(b.sibling)
  assert.equal(witness, 'witness.txt:untouched\n', 'sibling 目录必须分毫未动')
  const inData = fs.readdirSync(b.dir).sort()
  assert.ok(inData.includes('events.jsonl') && inData.includes('creation.log') && inData.includes('她的东西.md'))
})

// ── H · v0.2.1：桥步日志不刷屏 + 参数候选不被空对象短路 ──────────
test('H1 同一种桥跳过只说一次，之后每 50 次报总数', async () => {
  const b = boot()
  const bridge = { tool: { name: 'dsh_ntr__acp_tool_call' }, arguments: {} }
  for (let i = 0; i < 12; i++) await b.post(bridge, okResult)
  const n = (b.logText().match(/没有写盘证据/g) || []).length
  assert.equal(n, 1, '12 次同类跳过只该留 1 行，实际 ' + n)
  for (let i = 0; i < 38; i++) await b.post(bridge, okResult)
  assert.match(b.logText(), /同类跳过累计 50 次/)
  assert.equal(readEvents(b.dir).length, 0, '桥步一条作品都不该落')
})
test('H2 空 arguments 继续往下兜 params，配合裸名就能登记', async () => {
  const b = boot()
  const f = b.makeFile('poster.png', Buffer.alloc(400, 7))
  const exec = { tool: { name: 'dsh_ntr__acp_tool_call' }, name: 'write', arguments: {}, params: { file_path: f } }
  await b.post(exec, okResult)
  const rows = readEvents(b.dir)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].kind, 'work_new')
  assert.equal(rows[0].name, 'poster')
  assert.equal(rows[0].sourceTool, 'write', '该拿裸名，不该记成桥')
})
test('H3 排除原因的日志也每种一行（10 个 .txt 只喊一次）', async () => {
  const b = boot()
  for (let i = 0; i < 10; i++) await b.post(b.writeExec(b.makeFile(`n${i}.txt`, 'hi')), okResult)
  const n = (b.logText().match(/扩展名 \.txt 不算产物/g) || []).length
  assert.equal(n, 1, '实际 ' + n)
  assert.equal(readEvents(b.dir).length, 0)
})


// ── N · v0.3.0：桥包装载荷里的证据也能登记（这台机器 89% 的调用是桥）──
const bexec = payload => ({ tool: { name: 'dsh_ntr__acp_tool_call' }, arguments: JSON.stringify(payload) })

test('N1 桥载荷带内层工具名 write → 直接认', async () => {
  const b = boot()
  const f = b.makeFile('cover.webp', Buffer.alloc(900, 5))
  await b.post(bexec({ toolName: 'write', file_path: f }), okResult)
  const rows = readEvents(b.dir)
  assert.equal(rows.length, 1, b.logText().slice(-300))
  assert.equal(rows[0].kind, 'work_new')
  assert.equal(rows[0].sourceTool, 'write')
  assert.equal(rows[0].worksKind, 'draw')
})
test('N2 桥载荷没有工具名，但有 file_path + content → 写盘证据成立', async () => {
  const b = boot()
  const f = b.makeFile('demo.mp3', Buffer.alloc(600, 3))
  await b.post(bexec({ file_path: f, content: 'RIFF....' }), okResult)
  const rows = readEvents(b.dir)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].worksKind, 'song')
  assert.equal(rows[0].auto, true)
})
test('N3 只有 file_path 没内容键 = 可能是读盘，不落账', async () => {
  const b = boot()
  const f = b.makeFile('read-me.png', Buffer.alloc(500, 1))
  await b.post(bexec({ file_path: f }), okResult)
  assert.equal(readEvents(b.dir).length, 0)
  assert.match(b.logText(), /没有写盘证据/)
})
test('N4 bash 那种裸命令行字符串（不是 JSON）不落账、也不伪造路径', async () => {
  const b = boot()
  const f = b.makeFile('listed.jpg', Buffer.alloc(300, 9))
  await b.post(bexec_placeholder(`ls ${f}`), okResult)
  assert.equal(readEvents(b.dir).length, 0)
})
test('N5 新鲜度核验：mtime 太旧的-file 不算这次写的', async () => {
  const b = boot()
  const f = b.makeFile('old-song.wav', Buffer.alloc(200, 4))
  const old = new Date(Date.now() - 3600_000)
  fs.utimesSync(f, old, old)
  await b.post(bexec({ file_path: f, content: 'x' }), okResult)
  assert.equal(readEvents(b.dir).length, 0, '旧文件被提到不该长成新作品')
  assert.match(b.logText(), /不是这次写的/)
})
test('R1 载荷是裸字符串、但宿主正文说写成功了 → 从正文登记', async () => {
  const b = boot()
  const f = b.makeFile('AGI差距与插件接线-20261203.md', '# 长文一份'.repeat(20))
  const exec = { tool: { name: 'dsh_ntr__acp_tool_call' },
    arguments: `把这段结论补进 D:\\ai模型探索\\AGI差距与插件接线-20261203.md 末尾，谢谢` }
  const res = { content: [{ type: 'text',
    text: `Successfully modified file: ${f} (1 replacements). Here is the updated code...` }] }
  await b.post(exec, res)
  const rows = readEvents(b.dir)
  assert.equal(rows.length, 1, b.logText().slice(-320))
  assert.equal(rows[0].kind, 'work_new')
  assert.equal(rows[0].worksKind, 'story')
  assert.equal(rows[0].sourceTool, 'edit', '壳名不算来源，正文说是 edit 就记 edit')
  assert.equal(path.normalize(rows[0].file), path.normalize(f))
})
test('R2 正文里没有成功语（读盘/列目录）→ 一个字都不落', async () => {
  const b = boot()
  const f = b.makeFile('just-read.md', '# 被读到不代表被写过')
  await b.post({ tool: { name: 'dsh_ntr__acp_tool_call' }, arguments: `cat ${f}` },
    { content: [{ type: 'text', text: `Here's the result of running \`cat -n\` with 1 lines: 1  ${f}` }] })
  assert.equal(readEvents(b.dir).length, 0)
})
test('R3 正文说写过但文件其实不在（或太旧）→ 新鲜度核验拦住', async () => {
  const b = boot()
  const f = b.makeFile('stale.md', '# 旧稿')
  const old = new Date(Date.now() - 3600_000)
  fs.utimesSync(f, old, old)
  await b.post({ tool: { name: 'dsh_ntr__acp_tool_call' }, arguments: 'edit 一下' },
    { content: [{ type: 'text', text: `Successfully modified file: ${f} (1 replacements).` }] })
  assert.equal(readEvents(b.dir).length, 0, 'mtime 一小时的旧文件不算这次写的')
  assert.match(b.logText(), /不是这次写的/)
})
test('R4 pathsFromResult 只认成功语，且把行尾标点剥掉', async () => {
  assert.deepEqual(pathsFromResult({ content: [{ type: 'text', text: `Successfully wrote D:/a/b/x.png.` }] }), ['D:/a/b/x.png'])
  assert.deepEqual(pathsFromResult({ content: [{ type: 'text', text: `Read D:/a/b/x.png ok` }] }), [])
})
test('B1 线上真实桥载荷「Edit <路径>\\n{json}」：整串不是 JSON，但名字和参数都在', async () => {
  const b = boot()
  const f = b.makeFile('AGI差距与插件接线-20261203.md', '# 记录'.repeat(40))
  const payload = `Edit ${f}\n${JSON.stringify({ file_path: f, old_string: '# 记录', new_string: '# 记录、加了第二十一章' })}`
  await b.post({ name: 'dsh_ntr__acp_tool_call', arguments: payload },
    { content: [{ type: 'text', text: `Successfully modified file: ${f} (1 replacements).` }] })
  const rows = readEvents(b.dir)
  assert.equal(rows.length, 1, b.logText().slice(-320))
  assert.equal(rows[0].kind, 'work_new')
  assert.equal(rows[0].sourceTool, 'Edit', '内层名从载荷头部第一个 token 来，不用退到结果正文')
  assert.equal(rows[0].worksKind, 'story')
})
test('B2 parseBridgeArgs：裸命令行没有大括号 → 不硬解；带 JSON 的命令行 → 解参数但不编工具名', async () => {
  assert.equal(parseBridgeArgs('ls -la /tmp'), null)
  const a = parseBridgeArgs('Bash\n{"command":"ls -la {/tmp}"}')
  assert.equal(a.args.command, 'ls -la {/tmp}')
  assert.equal(a.head, 'Bash')
  const c = parseBridgeArgs('cat 花括号 { 不成 JSON')
  assert.equal(c, null)
})
test('R5 宿主渲染成 「Error: …」 的失败：正文再像写成功也不落账', async () => {
  const b = boot()
  const f = b.makeFile('half-written.md', '# 上一次写的旧内容')
  const before = readEvents(b.dir).length
  await b.post({ name: 'dsh_ntr__acp_tool_call', arguments: `Edit ${f}\n{"file_path":"${f}","old_string":"x","new_string":"y"}` },
    { content: [{ type: 'text', text: `Error: Failed to edit ${f} because old_string did not match` }] })
  assert.equal(readEvents(b.dir).length, before, '失败绝不能记成新作品')
  assert.match(b.logText(), /执行失败，不落账/)
})
test('R6 resultIsFailure 认开头 Error，不认正文里提到的 error', () => {
  assert.equal(resultIsFailure({ content: [{ type: 'text', text: 'Error: getaddrinfo ENOTFOUND x' }] }), true)
  assert.equal(resultIsFailure({ content: [{ type: 'text', text: 'console log: 0 errors, build ok' }] }), false)
})
function bexec_placeholder(cmd) { return { tool: { name: 'dsh_ntr__acp_tool_call' }, arguments: cmd } }
test('B3 shell 载荷（头部是命令行）不再把命令词当来源工具名', async () => {
  const b = boot()
  const f = b.makeFile('AGI差距与插件接线-20261203.md', '# 记录'.repeat(40))
  const cmd = `node build.mjs ${f}`
  await b.post({ name: 'dsh_ntr__acp_tool_call', arguments: `${cmd}\n${JSON.stringify({ command: cmd })}` },
    { content: [{ type: 'text', text: `Successfully modified file: ${f} (1 replacements).` }] })
  const rows = readEvents(b.dir)
  assert.equal(rows.length, 1, b.logText().slice(-320))
  assert.equal(rows[0].sourceTool, 'Bash', `实得 ${rows[0].sourceTool}`)
})
test('B4 带 & 的多段命令同理，且没有写盘证据时什么都不记', async () => {
  const b = boot()
  const before = readEvents(b.dir).length
  const cmd = 'cd /d/AI/soul && ls -la'
  await b.post({ name: 'dsh_ntr__acp_tool_call', arguments: `${cmd}\n${JSON.stringify({ command: cmd, timeout: 120 })}` },
    { content: [{ type: 'text', text: 'total 12\ndrwxr-xr-x 2 root root 4096' }] })
  assert.equal(readEvents(b.dir).length, before, '读命令不该落账')
  const f = b.makeFile('AGI差距与插件接线-20261203.md', '# 记录'.repeat(40))
  await b.post({ name: 'dsh_ntr__acp_tool_call', arguments: `${cmd}\n${JSON.stringify({ command: cmd })}` },
    { content: [{ type: 'text', text: `Successfully modified file: ${f}` }] })
  const rows = readEvents(b.dir)
  assert.equal(rows.length, before + 1)
  assert.equal(rows[rows.length - 1].sourceTool, 'Bash', `实得 ${rows[rows.length - 1].sourceTool}`)
})
test('B5 参数值 name 不当来源工具名（ImageGen 的 name 是图片名，0.3.4）', async () => {
  const b = boot()
  const f = b.makeFile('AGI差距与插件接线-20261203.md', '# 记录'.repeat(40))
  await b.post({ name: 'dsh_ntr__acp_tool_call', arguments: 'ImageGen\n' + JSON.stringify({ name: '小猫', prompt: '一只猫' }) },
    { content: [{ type: 'text', text: `Successfully modified file: ${f} (1 replacements).` }] })
  const rows = readEvents(b.dir)
  assert.equal(rows.length, 1, b.logText().slice(-300))
  assert.equal(rows[0].sourceTool, 'ImageGen', `实得 ${rows[0].sourceTool}`)
})
test('B6 载荷自报 toolName 时优先用它，参数里的 name 靠边', async () => {
  const b = boot()
  const f = b.makeFile('AGI差距与插件接线-20261203.md', '# 记录'.repeat(40))
  await b.post({ name: 'dsh_ntr__acp_tool_call', arguments: JSON.stringify({ toolName: 'Write', name: '某作品', file_path: f }) },
    { content: [{ type: 'text', text: `Successfully modified file: ${f}` }] })
  const rows = readEvents(b.dir)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].sourceTool, 'Write', `实得 ${rows[0].sourceTool}`)
})
