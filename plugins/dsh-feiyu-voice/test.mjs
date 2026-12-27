// 本地冒烟测试：合成一句 → 落 mp3 → 用 MCI 播出来。
// 运行（PATH 上的 node 是 18，用 DSH 自带的 Electron 24）：
//   $env:ELECTRON_RUN_AS_NODE=1; & 'D:\Users\NINGMEI\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe' test.mjs "你好，我是大肥鱼"
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { synthesizeEdge } from './lib/edge-tts.js'
import { playFile, speakSapi } from './lib/play.js'

const text = process.argv[2] || '你好，我是大肥鱼。咕噜咕噜，本鱼的嗓子装好了。'
const voice = process.argv[3] || 'zh-CN-XiaoxiaoNeural'
const mode = process.argv[4] || 'edge'

if (typeof WebSocket !== 'function') {
  console.error('FATAL: 这个运行时没有全局 WebSocket')
  process.exit(2)
}

if (mode === 'sapi') {
  const t0 = Date.now()
  const s = await speakSapi(text)
  console.log('sapi:', JSON.stringify(s), (Date.now() - t0) + 'ms')
  process.exit(s.ok ? 0 : 1)
}

const t0 = Date.now()
try {
  const { audio, voice: v } = await synthesizeEdge(text, { voice })
  const file = path.join(os.tmpdir(), 'feiyu-test-' + Date.now() + '.mp3')
  fs.writeFileSync(file, audio)
  console.log(`synth ok: ${audio.length} bytes, voice=${v}, ${Date.now() - t0}ms -> ${file}`)
  const p = await playFile(file)
  console.log('play:', JSON.stringify(p))
  process.exit(p.ok ? 0 : 3)
} catch (e) {
  console.error('synth failed:', e.message)
  process.exit(4)
}
