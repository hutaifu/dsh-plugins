import https from 'node:https'
import { secMsGec } from './lib/edge-tts.js'

const TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'
const path =
  `/consumer/speech/synthesize/readaloud/edge/v1?trustedclienttoken=${TOKEN}` +
  `&Sec-MS-GEC=${secMsGec()}&Sec-MS-GEC-Version=1-130.0.2849.68&ConnectionId=probe${Date.now()}`

const req = https.request(
  {
    host: 'speech.platform.bing.com',
    port: 443,
    path,
    method: 'GET',
    headers: {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0',
    },
  },
  (res) => {
    console.log('RESPONSE', res.statusCode, JSON.stringify(res.headers))
    res.resume()
  },
)
req.on('upgrade', (res, socket) => {
  console.log('UPGRADE', res.statusCode, JSON.stringify(res.headers))
  socket.destroy()
  process.exit(0)
})
req.on('error', (e) => {
  console.log('REQ ERROR', e.code, e.message)
  process.exit(1)
})
req.end()
setTimeout(() => { console.log('TIMEOUT'); process.exit(2) }, 15000)
