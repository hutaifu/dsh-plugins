import { synthesizeEdge } from './lib/edge-tts.js'

try {
  const r1 = await synthesizeEdge('你好，我是大肥鱼。')
  console.log('A (no prosody attrs) ok', r1.audio.length)
} catch (e) {
  console.log('A failed:', e.message)
}

try {
  const r2 = await synthesizeEdge('你好，我是大肥鱼。', { rate: '+0%', pitch: '+0Hz', volume: '+0%' })
  console.log('B (prosody attrs) ok', r2.audio.length)
} catch (e) {
  console.log('B failed:', e.message)
}
