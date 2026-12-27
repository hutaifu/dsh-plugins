import WebSocket from 'ws'
import { secMsGecV2 } from './lib/edge-tts.js'

const TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'
const url =
  `wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1` +
  `?trustedclienttoken=${TOKEN}&Sec-MS-GEC=${secMsGecV2()}&Sec-MS-GEC-Version=2-143.0.3650.75`

const ws = new WebSocket(url, {
  origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
  headers: {
    Pragma: 'no-cache',
    'Cache-Control': 'no-cache',
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
    'Accept-Encoding': 'gzip, deflate, br, zstd',
    'Accept-Language': 'en-US,en;q=0.9',
    Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
  },
})

ws.on('unexpected-response', (req, res) => {
  console.log('UNEXPECTED', res.statusCode)
  let b = ''
  res.on('data', (d) => { b += d })
  res.on('end', () => console.log('body:', b.slice(0, 300)))
})
ws.on('open', () => {
  console.log('OPEN')
  ws.send(
    `Content-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
      JSON.stringify({
        context: {
          synthesis: {
            audio: {
              metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'false' },
              outputFormat: 'audio-24khz-48kbitrate-mono-mp3',
            },
          },
        },
      }),
  )
  const rid = 'a'.repeat(32)
  ws.send(
    `X-RequestId:${rid}\r\nContent-Type:application/ssml+xml\r\nPath:ssml\r\n\r\n` +
      `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="zh-CN">` +
      `<voice name="zh-CN-XiaoxiaoNeural"><prosody rate="+0%" pitch="+0Hz" volume="+0%">你好，我是大肥鱼。</prosody></voice></speak>`,
  )
  console.log('sent config+ssml')
})
ws.on('message', (data, isBinary) => {
  if (isBinary) {
    const buf = Buffer.from(data)
    const hl = buf.readUInt16BE(0)
    const header = buf.subarray(2, 2 + hl).toString('utf8').replace(/\r\n/g, ' | ')
    console.log('BIN', header.slice(0, 150), 'payload', buf.length - 2 - hl)
  } else {
    console.log('TEXT:', data.toString('utf8').slice(0, 500))
  }
})
ws.on('error', (e) => console.log('ERR', e.message || e.code))
ws.on('close', (code, reason) => { console.log('CLOSE', code, reason.toString()); process.exit(0) })
setTimeout(() => { console.log('TIMEOUT'); try { ws.terminate() } catch {} ; process.exit(0) }, 15000)
