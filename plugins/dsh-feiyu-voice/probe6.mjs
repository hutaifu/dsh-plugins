import WebSocket from 'ws'
import { secMsGecV2 } from './lib/edge-tts.js'

const TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'

function attempt(label, url, opts) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, opts)
    const timer = setTimeout(() => { console.log(label, 'TIMEOUT'); try { ws.terminate() } catch {} ; resolve(-2) }, 12000)
    ws.on('unexpected-response', (req, res) => {
      console.log(label, 'HTTP', res.statusCode)
      let b = ''
      res.on('data', (d) => { b += d })
      res.on('end', () => { if (b) console.log('  body:', b.slice(0, 200)); clearTimeout(timer); try { ws.terminate() } catch {} ; resolve(res.statusCode) })
    })
    ws.on('open', () => { console.log(label, 'OPEN'); clearTimeout(timer); ws.terminate(); resolve(101) })
    ws.on('error', (e) => { console.log(label, 'ERR', e.code || e.message); clearTimeout(timer); resolve(-1) })
  })
}

const qsOld =
  `?trustedclienttoken=${TOKEN}&Sec-MS-GEC=${secMsGecV2()}&Sec-MS-GEC-Version=2-143.0.3650.75`
const qsNew =
  `?Ocp-Apim-Subscription-Key=${TOKEN}&Sec-MS-GEC=${secMsGecV2()}&Sec-MS-GEC-Version=2-143.0.3650.75`

const baseHeaders = {
  Pragma: 'no-cache',
  'Cache-Control': 'no-cache',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
  'Accept-Encoding': 'gzip, deflate, br, zstd',
  'Accept-Language': 'en-US,en;q=0.9',
}
const origin = 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold'

// 1) 老端点 + v2 签名
await attempt('1 old+gec2', `wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1${qsOld}`, {
  origin, headers: { ...baseHeaders, Origin: origin },
})
// 2) 老端点 + v2 + trustedclienttoken 参数但用新版本串
// 3) 新端点 + Host=speech.platform.bing.com（ws 的 host 选项）
await attempt('3 msedges+host', `wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1${qsNew}`, {
  host: 'speech.platform.bing.com',
  origin,
  headers: { ...baseHeaders, Origin: origin },
})
process.exit(0)
