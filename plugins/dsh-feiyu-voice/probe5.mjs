import WebSocket from 'ws'
import { secMsGecV2 } from './lib/edge-tts.js'

const TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'

function attempt(label, host, path, extra = {}) {
  return new Promise((resolve) => {
    const url = `wss://${host}${path}`
    const ws = new WebSocket(url, {
      host,
      origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
      headers: {
        Pragma: 'no-cache',
        'Cache-Control': 'no-cache',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
        'Accept-Encoding': 'gzip, deflate, br, zstd',
        'Accept-Language': 'en-US,en;q=0.9',
        ...extra,
      },
    })
    const timer = setTimeout(() => { console.log(label, 'TIMEOUT'); try { ws.terminate() } catch {} ; resolve(-2) }, 12000)
    ws.on('unexpected-response', (req, res) => {
      console.log(label, 'unexpected', res.statusCode)
      clearTimeout(timer)
      try { ws.terminate() } catch {}
      resolve(res.statusCode)
    })
    ws.on('open', () => { console.log(label, 'OPEN'); clearTimeout(timer); ws.terminate(); resolve(101) })
    ws.on('error', (e) => { console.log(label, 'ERR', e.code || e.message); clearTimeout(timer); resolve(-1) })
  })
}

const qs =
  `/tts/cognitiveservices/websocket/v1?Ocp-Apim-Subscription-Key=${TOKEN}` +
  `&Sec-MS-GEC=${secMsGecV2()}&Sec-MS-GEC-Version=2-143.0.3650.75`

await attempt('A bing+newpath', 'speech.platform.bing.com', qs)
await attempt('B bing+newpath+origin-hdr', 'speech.platform.bing.com', qs, {
  Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
})
process.exit(0)
