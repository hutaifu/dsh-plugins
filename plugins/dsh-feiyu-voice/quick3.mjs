import fs from 'node:fs'
import path from 'node:path'
import { synthesizeToFile } from './index.js'
import { playFile, findFfplay } from './lib/play.js'

const out = { ffplay: findFfplay(), steps: [] }
try {
  const r = await synthesizeToFile({}, {
    text: '你好，我是大肥鱼。咕噜咕噜，本鱼的嗓子装好了。',
    voice: 'zh-CN-XiaoxiaoNeural',
    rate: '+0%',
    pitch: '+0Hz',
    volume: '+0%',
  })
  out.steps.push({ step: 'synth', ok: true, file: r.file, bytes: r.bytes, cached: r.cached })
  const p = await playFile(r.file)
  out.steps.push({ step: 'play', ...p })
} catch (e) {
  out.steps.push({ step: 'error', message: e.message })
}
fs.writeFileSync(path.join(process.cwd(), 'result.json'), JSON.stringify(out, null, 2), 'utf8')
// 给 console 一点时间，再由外面读文件
await new Promise((r) => setTimeout(r, 150))
process.exit(0)
