// 自测：验证「藏参数、仍可调」
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const HERE = 'D:\\dsh-workspace\\dsh-agent-toolfold'
const mod = await import(pathToFileURL(path.join(HERE, 'index.js')).href)

let pass = 0
let fail = 0
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✔ ' + name) }
  else { fail++; console.log('  ✘ ' + name + (extra ? '  → ' + extra : '')) }
}

console.log('\n=== 1. 纯函数 ===')

const { list, err } = mod.loadFold()
ok('fold.json 读得到', err === null && list.length > 0, err ?? '')
console.log('    条目数 = ' + list.length)
ok('清单里确实有 episodic_record', list.some((x) => x.name === 'episodic_record'))

const names = list.map((x) => x.name)
ok('resolve 完整名', mod.resolveFoldName('episodic_record', names).ok)
ok('resolve 模糊名 browser_type', mod.resolveFoldName('browser_type', names).ok)
ok('resolve 查无此物给出 why', !mod.resolveFoldName('zzzz_not_exist_zzz', names).ok)

const slim = mod.slimSchema(
  { name: 'vision_ocr', description: 'Transcribe TEXT fr…', parameters: { image: { type: 'string' }, lang: { type: 'string' } } },
  { toolName: 'tool_reveal', slimDescription: true, short: '从图里抠字' },
)
ok('slim 后 parameters 变空', Object.keys(slim.parameters).length === 0, JSON.stringify(slim.parameters))
ok('slim 后名字不变', slim.name === 'vision_ocr')
ok('有 short 时描述用 short', slim.description === '从图里抠字', slim.description)

const slim2 = mod.slimSchema(
  { name: 'foo', description: 'Do something useful. More detail here.', parameters: {} },
  { slimDescription: true, slimDescriptionMax: 10 },
)
ok('没 short 时回落首句截断', slim2.description === 'Do somethi…', slim2.description)

ok('fold.json 每条都有 short', list.every((x) => typeof x.short === 'string' && x.short.length > 0),
  '缺 short 的：' + list.filter((x) => !x.short).map((x) => x.name).join(','))
ok('see_now 的 short 是「陪你一起看屏幕」', list.find((x) => x.name === 'see_now')?.short === '陪你一起看屏幕')


console.log('\n=== 2. 假宿主：就地折 parameters ===')

// 假工具定义：形状与真实 defineTool 产出一致（name/description/parameters/execute）
function makeDef(name, desc, props) {
  const parameters = {
    type: 'object',
    properties: Object.fromEntries(Object.entries(props).map(([k, t]) => [k, { type: t }])),
  }
  return {
    name,
    description: desc,
    parameters,
    async execute(args) { return { ok: true, args } },
  }
}

const TOOLS = [
  makeDef('pwsh', 'Run a PowerShell command', { command: 'string', workdir: 'string' }),
  makeDef('read', 'Read a UTF-8 text file', { file_path: 'string' }),
  makeDef('episodic_record', '记一条带结果的情节经验', { situation: 'string', action: 'string', result: 'string' }),
  makeDef('vision_ocr', 'Transcribe TEXT from an image', { image: 'string', lang: 'string' }),
  makeDef('see_now', 'Watch what is on the screen', { mode: 'string' }),
]
// 记住折叠前的原始参数引用，供断言
const ORIGINAL = new Map(TOOLS.map((t) => [t.name, t.parameters]))

const registered = []
const handlers = {}
const ctxTools = {
  register(def) { registered.push(def); return () => {} },
  getAll() { return TOOLS },
}
const ctx = {
  tools: ctxTools,
  on(ev, fn) { handlers[ev] = fn },
  effect(factory) { (handlers.effects ||= []).push(factory()) },
}

mod.apply(ctx, {})

ok('tool_reveal 已注册', registered.some((r) => r.name === 'tool_reveal'))

const byName = new Map(TOOLS.map((t) => [t.name, t]))

// ★ 核心断言：榜上的工具 parameters 被换成了空壳
ok('折叠工具 episodic_record 参数变空', Object.keys(byName.get('episodic_record').parameters.properties).length === 0)
ok('折叠工具 vision_ocr 参数变空', Object.keys(byName.get('vision_ocr').parameters.properties).length === 0)
ok('折叠工具 see_now 参数变空', Object.keys(byName.get('see_now').parameters.properties).length === 0)

// 不在榜上的保持原样
ok('未在榜上的工具参数保持原样', Object.keys(byName.get('pwsh').parameters.properties).length === 2,
  JSON.stringify(byName.get('pwsh').parameters))

// ★ 工具名一个都没丢
ok('折叠后没有丢任何工具', TOOLS.length === 5 && TOOLS.every((t) => typeof t.name === 'string'))

// ★ 原始对象没被改坏（折叠是赋新对象，不是清空原对象）
ok('原始 parameters 对象未被破坏',
  Object.keys(ORIGINAL.get('episodic_record').properties).length === 3)

console.log('\n=== 3. 执行路径完全不受影响 ===')
// 折叠只是换了 parameters 引用；execute 是工具自己的，照常能跑、照常拿全参数
const r1 = await byName.get('episodic_record').execute({ situation: 'x', action: 'y', result: 'z' })
ok('折叠后工具仍可执行', r1?.ok === true)
ok('执行拿到完整入参', r1?.args?.situation === 'x' && r1?.args?.result === 'z')

console.log('\n=== 4. tool_reveal 查得到真参数 ===')
const reveal = registered.find((r) => r.name === 'tool_reveal')
const out = await reveal.execute({ name: 'episodic_record' })
const txt = out?.text ?? ''
ok('返回里有 situation 字段', txt.includes('situation'))
ok('返回里有 action 字段', txt.includes('action'))
ok('明说可以直接调', txt.includes('能直接调'))

const out2 = await reveal.execute({ name: 'see_now' })
ok('see_now 也查得到', (out2?.text ?? '').includes('mode'))

console.log('\n=== 5. 装配期清单 ===')
const assembly = { sections: [], contexts: [], variables: {} }
const next = async () => assembly
const out3 = await handlers['system-prompt/assemble'](assembly, {}, next)
const block = (out3?.contexts ?? []).find((c) => c.name === 'toolfold:list')
ok('注入了工具目录', !!block)
ok('紧凑目录提示用 tool_reveal 查参数', (block?.text ?? '').includes('tool_reveal') && (block?.text ?? '').includes('参数未展开'))
const fullDir = mod.renderBlock({ items: list.map((it) => ({ name: it.name, group: it.group || '工具', note: it.short || '', folded: true })), maxBytes: 14000 })
ok('完整目录能列出 episodic_record', fullDir.includes('episodic_record'))
ok('目录不要再写「真的调不到」', !(block?.text ?? '').includes('真的调不到'))

console.log('\n=== 6. 重复折不会把参数越折越空 ===')
// 折第二次时，原始引用已存在 restore 里，不会再记成空壳
handlers['agent/created']({ agent: { id: 'a1', ctx: {} } })
const out4 = await reveal.execute({ name: 'episodic_record' })
ok('二次折叠后 reveal 仍能拿到真参数', (out4?.text ?? '').includes('situation'))

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
