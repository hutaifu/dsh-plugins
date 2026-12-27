import { synthesizeEdge } from './lib/edge-tts.js'

const text = process.argv[2] || '你好，我是大肥鱼。'
const mode = process.argv[3] || 'B'

try {
  const r =
    mode === 'B'
      ? await synthesizeEdge(text, { rate: '+0%', pitch: '+0Hz', volume: '+0%' })
      : await synthesizeEdge(text, {})
  console.log(mode, 'ok bytes=', r.audio.length, 'voice=', r.voice)
} catch (e) {
  console.log(mode, 'failed:', e.message)
}
process.exit(0)
