import https from 'node:https'
import { secMsGecV2 } from './lib/edge-tts.js'

const TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'
const qs =
  `/tts/cognitiveservices/websocket/v1?Ocp-Apim-Subscription-Key=${TOKEN}` +
  `&Sec-MS-GEC=${secMsGecV2()}&Sec-MS-GEC-Version=2-143.0.3650.75`

const req = https.request(
  {
    hostname: 'api.msedgeservices.com',
    servername: 'api.msedgeservices.com',
    port: 443,
    path: qs,
    method: 'GET',
    headers: {
      Host: 'speech.platform.bing.com',
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
      Pragma: 'no-cache',
      'Cache-Control': 'no-cache',
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
      'Accept-Encoding': 'gzip, deflate, br, zstd',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  },
  (res) => {
    console.log('STATUS', res.statusCode)
    console.log('HEADERS', JSON.stringify(res.headers))
    let body = ''
    res.on('data', (d) => { body += d.toString('utf8') })
    res.on('end', () => { console.log('BODY', body.slice(0, 1200)); process.exit(0) })
  },
)
req.on('upgrade', (res, socket) => {
  console.log('UPGRADE', res.statusCode)
  socket.destroy()
  process.exit(0)
})
req.on('error', (e) => { console.log('ERR', e.code, e.message); process.exit(1) })
req.end()
setTimeout(() => { console.log('TIMEOUT'); process.exit(2) }, 15000)
