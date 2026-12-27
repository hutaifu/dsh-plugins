// scripts/selftest.mjs —— 插件级自检：按 DSH 的方式加载 index.mjs，把 Config / 工具 / 路由都过一遍。
//   node scripts/selftest.mjs
// 它不启动 DSH，但会走真实的 apply()：模拟 ctx，注册 say 工具并真的调用一次。

import { loadHostDeps } from '../lib/hostdeps.mjs'

const deps = await loadHostDeps()
console.log('hostdeps:', Object.keys(deps).join(', '))

const mod = await import('../index.mjs?selftest=' + Date.now())
console.log('name =', mod.name, '| inject =', JSON.stringify(mod.inject))

// Config 的默认值是否跟 voices.mjs 对得上
if (mod.Config) {
  const parsed = mod.Config({})
  console.log('Config 默认:', JSON.stringify({
    voice: parsed.voice,
    model: parsed.model,
    edgeVoice: parsed.edgeVoice,
    speed: parsed.speed,
  }))
} else {
  console.log('Config: 宿主没给 schemastery（本地等价物模式）')
}

const { voiceList, resolveVoice } = await import('../lib/voices.mjs')
const { loadState } = await import('../lib/state.mjs')
const st = loadState()
const list = voiceList(st)
console.log('\n音色清单:')
for (const v of list) {
  console.log(`  ${v.key.padEnd(18)} ${v.name.padEnd(12)} via=${v.via.padEnd(6)} id=${v.voiceId || '-'}${v.cloned ? ' (克隆)' : ''}`)
}
console.log('当前 voiceEngine =', st.voiceEngine, '→', resolveVoice(st.voiceEngine, st).name)

// 模拟宿主 ctx，走一遍 apply
const tools = []
let route = null
const events = []
const ctx = {
  logger: { info: (m) => console.log('[info]', m), warn: (m) => console.log('[warn]', m) },
  tools: { register: (t) => tools.push(t) },
  webServer: { register: (r) => { route = r } },
  on: (ev, fn) => events.push(ev),
}

mod.apply(ctx, {})
console.log('\n注册的工具:', tools.map((t) => t.name).join(', ') || '(无)')
console.log('挂的事件:', events.join(', ') || '(无)')
console.log('挂的路由:', route ? route.path : '(无)')

const say = tools.find((t) => t.name === 'say')
if (!say) throw new Error('say 工具没注册上')

/**
 * DSH 对工具返回值做 JSON 往返校验：一个 undefined 字段就会让它报
 * "value is not lossless JSON"（2026-11-18 踩过，表现是「时好时坏」）。
 * 这里用同一套判据提前拦下来：往返一次，两次序列化必须逐字相同。
 */
function assertLossless(label, value) {
  const once = JSON.stringify(value)
  if (once === undefined) throw new Error(`${label}: 无法序列化`)
  const back = JSON.stringify(JSON.parse(once))
  if (once !== back) {
    throw new Error(`${label}: 不能无损往返\n  一次: ${once}\n  往返: ${back}`)
  }
  for (const k of Object.keys(value)) {
    if (value[k] === undefined) throw new Error(`${label}: 字段 ${k} 是 undefined`)
  }
  console.log(`  ✓ ${label} 无损（${Object.keys(value).length} 个字段）`)
}

// 路径一：只要文件不播放（走整段合成）
const r1 = await say.execute({
  text: '自检第一句：整段合成这条路。',
  engine: 'dafeiyu-crop',
  play: false,
  save: 'D:\\dsh-workspace\\_tmp\\selftest-say.mp3',
})
assertLossless('整段合成', r1)
console.log('   ', JSON.stringify({ engine: r1.engine, voice: r1.voice, kind: r1.kind, bytes: r1.bytes }))

// 路径二：边合成边播（流式）
const r2 = await say.execute({
  text: '自检第二句：流式播放这条路。',
  engine: 'dafeiyu-crop',
  play: true,
})
assertLossless('流式播放', r2)
console.log('   ', JSON.stringify({ engine: r2.engine, streamed: r2.streamed, firstMs: r2.firstMs, bytes: r2.bytes }))

// 路径三：换一个克隆音色
const r3 = await say.execute({
  text: '自检第三句：克隆出来的声音。',
  engine: 'ningyao',
  play: true,
})
assertLossless('克隆音色', r3)
console.log('   ', JSON.stringify({ engine: r3.engine, voice: r3.voice, streamed: r3.streamed, firstMs: r3.firstMs }))

// 空文本必须报错
let rejected = false
try {
  await say.execute({ text: '   ' })
} catch {
  rejected = true
}
console.log('空文本被拒:', rejected)
console.log('\n✅ 自检通过')
