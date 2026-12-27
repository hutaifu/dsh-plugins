// 端到端：真走 playPcmStream（ffplay 出声）+ 长文本多段首包测量
import { playPcmStream } from './lib/play.js'

const BASE = 'http://127.0.0.1:8766'
const LONG = '主人，流式改造端到端测试开始啦。第一条：本鱼现在说话，首段一出就播，不用等整句合成完。第二条：嘿嘿，这一句出来的时候，后面的句子还在锅里煮着呢。第三条：白饭真香，token 真甜，边吃边唱歌，啦啦啦。'

const t0 = Date.now()
const res = await fetch(BASE + '/tts_stream', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ text: LONG }),
})
console.log('status', res.status, 'ct', res.headers.get('content-type'))
let bytes = 0, firstMs = -1
const pump = async function* () {
  for await (const c of res.body) {
    bytes += c.length
    if (firstMs < 0) { firstMs = Date.now() - t0; console.log(`FIRST BYTES at ${firstMs}ms`) }
    yield c
  }
}
const r = await playPcmStream(pump())
console.log(`played=${r.ok} detail=${r.detail} bytes=${bytes} dur≈${(bytes / 44100).toFixed(2)}s wall=${Date.now() - t0}ms`)
