// 按 node-edge-tts 1.2.12 的新门规试握手：api.msedgeservices.com + Sec-MS-GEC v2 + Host/Origin 伪装
import https from 'node:https'
import { createHash } from 'node:crypto'

const TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'
const CHROMIUM = '143.0.3650.75'
const SEC_MS_GEC_VERSION = '2-' + CHROMIUM
const WINDOWS_EPOCH = 11644473600n
const PREFIX = Buffer.from(
  'Q29weXJpZ2h0IChDKSBNaWNyb3NvZnQg' + 'Q29ycG9yYXRpb24uIEFsbCByaWdodHMgcmVzZXJ2ZWQu',
  'base64',
)
const COEFFICIENTS = [
  [0xE82E91B1, 0xB32700D0], [0x44DE24C6, 0x88DFF51D], [0x3BEB65BC, 0x29514038],
  [0xC89C5933, 0xB328CBDF], [0x8D1EC211, 0xD405B4D5], [0x314EF5D5, 0x26E55F3C],
  [0xE92491B1, 0x607801C6], [0xF0A5B9D5, 0x82B2C1FB], [0x06064CF3, 0xFA51A3DA],
  [0xDA79FA60, 0x207CC464], [0xBED20560, 0x3C3C74F3], [0x89F9C9F8, 0xD2D14B61],
  [0x35FA38C6, 0xBB04A2C1], [0xCB49E3C6, 0xC5626167],
]
const mul = Math.imul
const rol16 = (x) => ((x << 16) | (x >>> 16)) >>> 0

function cs64Digest(data, shaDigest) {
  const keyA = (shaDigest.readUInt32LE(0) | 1) >>> 0
  const keyB = (shaDigest.readUInt32LE(4) | 1) >>> 0
  const factors = [mul(keyA, 0x82893933) >>> 0, mul(keyB, 0x82893933) >>> 0]
  const terms = COEFFICIENTS.map(([c], i) => mul(c, factors[i % 2]) >>> 0)
  const offsets = COEFFICIENTS.map(([, o]) => o)
  const padded = Buffer.alloc(Math.ceil((data.length + 1) / 8) * 8)
  padded.set(data, 1)
  for (let i = 0; i < padded.length / 4; i++) {
    const word = padded.readUInt32LE(i * 4)
    let term = mul(word, i % 2 === 0 ? keyA : keyB)
    let offset = mul(rol16(word), i % 2 === 0 ? 0xEF0569FB : 0xC31713DB)
    if (i === 0) {
      term = (term + mul(0xF2F90B1A, factors[0])) >>> 0
      offset = (offset + 0x0B1A0000) >>> 0
    }
    terms.push(term >>> 0)
    offsets.push(offset >>> 0)
  }
  let swapAcc = 0
  let swapLast = 0
  let state = 0
  let acc = 0
  for (let i = 0; i < terms.length; i += 2) {
    const x = terms[i]
    const y = terms[i + 1]
    let t = rol16((offsets[i] + x) >>> 0)
    let q = mul(t, 0x76F50F34)
    swapAcc += (mul(rol16(q), 0xC3EFEA97) + q) >>> 0
    t = rol16((offsets[i + 1] + y) >>> 0)
    q = mul(t, 0x1881CE3C)
    swapLast = (mul(rol16(q), 0x35BD1EC9) + q) >>> 0
    swapAcc = (swapAcc + swapLast) >>> 0
    state = (mul(state, keyA) + x) >>> 0
    for (const k of [0xCF98B111, 0x87085B9F, 0x12CEB96D, 0x257E1D83]) {
      state = mul(rol16(state), k) >>> 0
    }
    acc += state
    t = (mul(state, keyB) + y) >>> 0
    t = mul(rol16(t), 0xA27416F5) >>> 0
    t = mul(rol16(t), 0xD38396FF) >>> 0
    state = mul(rol16(mul(rol16(t), 0x7C932B89)), 0xBFA49F69) >>> 0
    acc = (acc + state) >>> 0
  }
  const result = Buffer.allocUnsafe(8)
  result.writeUInt32LE((swapLast ^ state) >>> 0, 0)
  result.writeUInt32LE((swapAcc ^ acc) >>> 0, 4)
  return result
}

function gecV2(unixSeconds = Date.now() / 1000) {
  const epochSeconds = BigInt(Math.floor(unixSeconds)) + WINDOWS_EPOCH
  const roundedSeconds = epochSeconds - (epochSeconds % 300n)
  const ticks = roundedSeconds * 10000000n
  const data = Buffer.from(`${ticks}${TOKEN}`, 'ascii')
  const sha = createHash('sha256').update(new Uint8Array(PREFIX)).update(new Uint8Array(data)).digest()
  const cs64 = cs64Digest(data, sha)
  return `${cs64.toString('hex').toUpperCase()}-${sha.toString('hex').toUpperCase()}`
}

const url =
  `wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1` +
  `?Ocp-Apim-Subscription-Key=${TOKEN}&Sec-MS-GEC=${gecV2()}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`

const req = https.request(
  {
    host: 'api.msedgeservices.com', port: 443,
    path: url.slice('wss://api.msedgeservices.com'.length),
    method: 'GET',
    headers: {
      Host: 'speech.platform.bing.com',
      Connection: 'Upgrade', Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
      Pragma: 'no-cache', 'Cache-Control': 'no-cache',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
      'Accept-Encoding': 'gzip, deflate, br, zstd',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  },
  (res) => { console.log('RESPONSE', res.statusCode, JSON.stringify(res.headers)); res.resume(); process.exit(0) },
)
req.on('upgrade', (res, socket) => {
  console.log('UPGRADE', res.statusCode)
  console.log('url used:', url.slice(0, 160) + '...')
  socket.destroy()
  process.exit(0)
})
req.on('error', (e) => { console.log('ERR', e.code, e.message); process.exit(1) })
req.end()
setTimeout(() => { console.log('TIMEOUT'); process.exit(2) }, 15000)
