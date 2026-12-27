import { loadHostDeps } from './lib/hostdeps.mjs'
import { apply } from './index.mjs'

const { defineTool, notes } = await loadHostDeps()
console.log('deps notes:', JSON.stringify(notes))

const registered = []
const ctx = {
  logger: { info: (m) => console.log('[logger]', m) },
  tools: { register: (t) => { registered.push(t); return () => {} } },
}

apply(ctx, { play: false })
const tool = registered[0]
console.log('registered tool:', tool && tool.name, '| params:', tool ? Object.keys(tool.parameters) : '(none)')

try {
  const out = await tool.execute({
    text: '你好，我是大肥鱼。本鱼的嗓子装好了，以后需要出声就叫我。',
    play: false,
  })
  console.log('execute ->', JSON.stringify(out))
} catch (e) {
  console.log('execute failed:', e.message, e.stack)
}
