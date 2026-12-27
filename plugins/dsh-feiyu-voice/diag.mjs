import { secMsGec } from './lib/edge-tts.js'

console.log('gec:', secMsGec())
console.log('now:', Date.now())
console.log('proxy env:', JSON.stringify({
  HTTP_PROXY: process.env.HTTP_PROXY || '',
  HTTPS_PROXY: process.env.HTTPS_PROXY || '',
  http_proxy: process.env.http_proxy || '',
  https_proxy: process.env.https_proxy || '',
}))

const TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'
const url =
  `wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1` +
  `?trustedclienttoken=${TOKEN}&Sec-MS-GEC=${secMsGec()}` +
  `&Sec-MS-GEC-Version=1-130.0.2849.68&ConnectionId=diag${Date.now()}`

console.log('url:', url)
const ws = new WebSocket(url)
ws.binaryType = 'arraybuffer'
ws.addEventListener('open', () => {
  console.log('EVENT open')
  ws.send(
    `X-Timestamp:${new Date().toISOString()}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
      JSON.stringify({ context: { synthesis: { audio: { metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'false' }, outputFormat: 'audio-24khz-48kbitrate-mono-mp3' } } } }),
  )
})
ws.addEventListener('message', (ev) => {
  if (ev.data instanceof ArrayBuffer) {
    const b = Buffer.from(ev.data)
    const hl = b.readUInt16BE(0)
    const header = b.subarray(2, 2 + hl).toString('utf8')
    console.log('BINARY frame, header:', JSON.stringify(header.slice(0, 120)), 'payload:', b.length - 2 - hl)
  } else {
    console.log('TEXT:', String(ev.data).slice(0, 300))
  }
})
ws.addEventListener('error', (ev) => {
  console.log('EVENT error: type=', ev.type, 'message=', ev.message, 'error=', ev.error && (ev.error.message || String(ev.error)))
})
ws.addEventListener('close', (ev) => {
  console.log('EVENT close: code=', ev.code, 'reason=', JSON.stringify(ev.reason))
  process.exit(0)
})
setTimeout(() => { console.log('TIMEOUT after 10s'); try { ws.close() } catch {} ; process.exit(0) }, 10000)
