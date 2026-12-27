// scripts/test-stream.mjs —— 测流式播报（自动播报走的就是这条）：
//   Breeze /stream（pcm，24kHz s16le mono）→ playPcmStream → ffplay
// 输出首包耗时和字节数；听得见就说明这条路通了。

import { streamBreeze, resolveApiKey } from '../lib/breeze.js'
import { playPcmStream } from '../lib/play.js'
import { resolveVoice } from '../lib/voices.mjs'
import { loadState } from '../lib/state.mjs'

const key = process.argv[2] || 'dafeiyu-crop'
const state = loadState()
const r = resolveVoice(key, state)
if (!r.breezeId) {
  console.error(key + ' 不走云端')
  process.exit(1)
}

const text = '剑来。这一句是流式播出去的，第一包字节到了就先出声。'
const t0 = Date.now()
const s = await streamBreeze(text, { apiKey: resolveApiKey(''), voiceId: r.breezeId, outputFormat: 'pcm' })
let bytes = 0
let first = -1
const pump = async function* () {
  for await (const chunk of s.body) {
    const b = chunk instanceof Uint8Array ? chunk : Buffer.from(chunk)
    bytes += b.length
    if (first < 0) first = Date.now() - t0
    yield b
  }
}
try {
  const p = await playPcmStream(pump(), { sampleRate: 24000 })
  console.log(JSON.stringify({
    voice: r.name,
    voiceId: r.breezeId,
    firstMs: first,
    bytes,
    seconds: +(bytes / 48000).toFixed(2),
    play: p,
  }, null, 2))
} finally {
  s.done()
}
