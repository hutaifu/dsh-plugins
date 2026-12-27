// lib/edge-tts.js —— 微软 Edge「大声朗读」的 TTS 客户端，零 key。
//
// ★ 2026-10-26 实测：老端点 speech.platform.bing.com + v1 签名已经全线 403。
//   现在的门规（跟 node-edge-tts 1.2.12 对齐）：
//     端点  api.msedgeservices.com/tts/cognitiveservices/websocket/v1
//     参数  Ocp-Apim-Subscription-Key=<公开 token>&Sec-MS-GEC=<v2 签名>&Sec-MS-GEC-Version=2-<Chromium 版本>
//     握手  要把 Host 头伪装成 speech.platform.bing.com、Origin 伪装成 Edge 朗读扩展
//     签名  Sec-MS-GEC v2 = CS64-SHA256（前缀 + 300 秒对齐的 Windows 时间戳 + token）
//   签名错、版本串错、少 Host/Origin，服务端一律 403（无 body），所以这四样一个都不能省。
//
// 协议本身没变：
//   1. 第一帧 speech.config（JSON），第二帧 SSML；
//   2. 服务端回二进制帧：前 2 字节大端 = 头长度，头是 ASCII 文本；
//      Path:audio 的帧，头之后就是 mp3；Path:turn.end 表示说完了。

import { createHash, randomUUID } from 'node:crypto'
import WebSocket from 'ws'

const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'
const CHROMIUM_VERSION = '143.0.3650.75'
const SEC_MS_GEC_VERSION = '2-' + CHROMIUM_VERSION
// ★ 老端点没死：路径照旧，只是签名必须换成 v2（2026-10-26 实测 101 通过）。
const WSS_ENDPOINT = 'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1'
const EDGE_ORIGIN = 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold'
const WINDOWS_EPOCH_SECONDS = 11644473600n

// Sec-MS-GEC v2 用的固定前缀（微软公共常量，不是凭据）
const PREFIX = Buffer.from(
  'Q29weXJpZ2h0IChDKSBNaWNyb3NvZnQg' + 'Q29ycG9yYXRpb24uIEFsbCByaWdodHMgcmVzZXJ2ZWQu',
  'base64',
)
const COEFFICIENTS = [
  [0xe82e91b1, 0xb32700d0],
  [0x44de24c6, 0x88dff51d],
  [0x3beb65bc, 0x29514038],
  [0xc89c5933, 0xb328cbdf],
  [0x8d1ec211, 0xd405b4d5],
  [0x314ef5d5, 0x26e55f3c],
  [0xe92491b1, 0x607801c6],
  [0xf0a5b9d5, 0x82b2c1fb],
  [0x06064cf3, 0xfa51a3da],
  [0xda79fa60, 0x207cc464],
  [0xbed20560, 0x3c3c74f3],
  [0x89f9c9f8, 0xd2d14b61],
  [0x35fa38c6, 0xbb04a2c1],
  [0xcb49e3c6, 0xc5626167],
]

const imul = Math.imul
const rol16 = (x) => ((x << 16) | (x >>> 16)) >>> 0

/** CS64-SHA256 的核心混合（微软 Sec-MS-GEC v2 的算法，移植自公开实现）。 */
function cs64Digest(data, shaDigest) {
  const keyA = (shaDigest.readUInt32LE(0) | 1) >>> 0
  const keyB = (shaDigest.readUInt32LE(4) | 1) >>> 0
  const factors = [imul(keyA, 0x82893933) >>> 0, imul(keyB, 0x82893933) >>> 0]
  const terms = COEFFICIENTS.map(([c], i) => imul(c, factors[i % 2]) >>> 0)
  const offsets = COEFFICIENTS.map(([, o]) => o)
  const padded = Buffer.alloc(Math.ceil((data.length + 1) / 8) * 8)
  padded.set(data, 1)
  for (let i = 0; i < padded.length / 4; i++) {
    const word = padded.readUInt32LE(i * 4)
    let term = imul(word, i % 2 === 0 ? keyA : keyB)
    let offset = imul(rol16(word), i % 2 === 0 ? 0xef0569fb : 0xc31713db)
    if (i === 0) {
      term = (term + imul(0xf2f90b1a, factors[0])) >>> 0
      offset = (offset + 0x0b1a0000) >>> 0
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
    let q = imul(t, 0x76f50f34)
    swapAcc += (imul(rol16(q), 0xc3efea97) + q) >>> 0
    t = rol16((offsets[i + 1] + y) >>> 0)
    q = imul(t, 0x1881ce3c)
    swapLast = (imul(rol16(q), 0x35bd1ec9) + q) >>> 0
    swapAcc = (swapAcc + swapLast) >>> 0
    state = (imul(state, keyA) + x) >>> 0
    for (const k of [0xcf98b111, 0x87085b9f, 0x12ceb96d, 0x257e1d83]) {
      state = imul(rol16(state), k) >>> 0
    }
    acc += state
    t = (imul(state, keyB) + y) >>> 0
    t = imul(rol16(t), 0xa27416f5) >>> 0
    t = imul(rol16(t), 0xd38396ff) >>> 0
    state = imul(rol16(imul(rol16(t), 0x7c932b89)), 0xbfa49f69) >>> 0
    acc = (acc + state) >>> 0
  }
  const result = Buffer.allocUnsafe(8)
  result.writeUInt32LE((swapLast ^ state) >>> 0, 0)
  result.writeUInt32LE((swapAcc ^ acc) >>> 0, 4)
  return result
}

/** Sec-MS-GEC v2：`<CS64 大写下划线>-<SHA256 大写>`，时间戳按 300 秒对齐。 */
export function secMsGecV2(unixSeconds = Date.now() / 1000) {
  const epoch = BigInt(Math.floor(unixSeconds)) + WINDOWS_EPOCH_SECONDS
  const rounded = epoch - (epoch % 300n)
  const ticks = rounded * 10000000n
  const data = Buffer.from(`${ticks}${TRUSTED_CLIENT_TOKEN}`, 'ascii')
  const sha = createHash('sha256')
    .update(new Uint8Array(PREFIX))
    .update(new Uint8Array(data))
    .digest()
  const cs64 = cs64Digest(data, sha)
  return `${cs64.toString('hex').toUpperCase()}-${sha.toString('hex').toUpperCase()}`
}

function escapeXml(s) {
  return String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

/** 把文本按句子切成若干段（单段太长容易超时）。 */
export function chunkText(text, limit = 1200) {
  const s = String(text ?? '').trim()
  if (s.length <= limit) return [s]
  const out = []
  let rest = s
  while (rest.length > limit) {
    const cut = Math.max(
      rest.lastIndexOf('。', limit),
      rest.lastIndexOf('！', limit),
      rest.lastIndexOf('？', limit),
      rest.lastIndexOf('；', limit),
      rest.lastIndexOf('. ', limit),
      rest.lastIndexOf('\n', limit),
    )
    const at = cut > limit * 0.4 ? cut + 1 : limit
    out.push(rest.slice(0, at))
    rest = rest.slice(at)
  }
  if (rest.trim()) out.push(rest)
  return out
}

/**
 * 合成一段文本，返回 mp3 Buffer。
 * @param {string} text
 * @param {{voice?:string, rate?:string, pitch?:string, volume?:string, timeoutMs?:number}} opts
 * @returns {Promise<{audio:Buffer, voice:string}>}
 */
export async function synthesizeEdge(text, opts = {}) {
  const input = String(text ?? '').trim()
  if (!input) throw new Error('没有要说的字')

  const voice = String(opts.voice || 'zh-CN-XiaoxiaoNeural')
  // ★ 2026-10-26 实测：<prosody> 带空属性会被服务端直接踢下线（连接关闭、无音频）。
  //   三个属性至少 rate 必须有，所以这里一律给默认值，不让它变空。
  const rate = String(opts.rate || '+0%')
  const pitch = String(opts.pitch || '+0Hz')
  const volume = String(opts.volume || '+0%')
  const timeoutMs = Number(opts.timeoutMs || 45000)

  const parts = []
  for (const piece of chunkText(input)) {
    parts.push(await synthesizeOnce(piece, { voice, rate, pitch, volume, timeoutMs }))
  }
  return { audio: Buffer.concat(parts), voice }
}

function synthesizeOnce(text, { voice, rate, pitch, volume, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const requestId = randomUUID().replaceAll('-', '')
    const url =
      `${WSS_ENDPOINT}?trustedclienttoken=${TRUSTED_CLIENT_TOKEN}` +
      `&Sec-MS-GEC=${secMsGecV2()}` +
      `&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`

    let ws
    try {
      ws = new WebSocket(url, {
        origin: EDGE_ORIGIN,
        headers: {
          Pragma: 'no-cache',
          'Cache-Control': 'no-cache',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
            '(KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
          'Accept-Encoding': 'gzip, deflate, br, zstd',
          'Accept-Language': 'en-US,en;q=0.9',
        },
      })
    } catch (e) {
      reject(new Error('WebSocket 建立失败：' + e.message))
      return
    }

    const chunks = []
    let settled = false
    const finish = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { ws.terminate() } catch { /* 已关 */ }
      if (err) reject(err)
      else if (chunks.length === 0) reject(new Error('服务端没回音频（可能被限流或文本为空）'))
      else resolve(Buffer.concat(chunks))
    }
    const timer = setTimeout(() => finish(new Error(`合成超时（${timeoutMs}ms）`)), timeoutMs)

    const prosody =
      `<prosody` +
      (rate ? ` rate="${rate}"` : '') +
      (pitch ? ` pitch="${pitch}"` : '') +
      (volume ? ` volume="${volume}"` : '') +
      `>${escapeXml(text)}</prosody>`

    ws.on('open', () => {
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
      const ssml =
        `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" ` +
        `xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="zh-CN">` +
        `<voice name="${voice}">${prosody}</voice></speak>`
      ws.send(
        `X-RequestId:${requestId}\r\nContent-Type:application/ssml+xml\r\nPath:ssml\r\n\r\n${ssml}`,
      )
    })

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
        if (buf.length < 2) return
        const headerLen = buf.readUInt16BE(0)
        if (buf.length < 2 + headerLen) return
        const header = buf.subarray(2, 2 + headerLen).toString('utf8')
        const payload = buf.subarray(2 + headerLen)
        if (header.includes('Path:audio') && payload.length) chunks.push(payload)
        if (header.includes('Path:turn.end')) finish(null)
      } else {
        const msg = data.toString('utf8')
        if (msg.includes('Path:turn.end')) finish(null)
      }
    })

    ws.on('error', (e) => finish(new Error('Edge TTS 连接出错：' + (e.message || e.code || e))))
    ws.on('close', () => {
      if (!settled) finish(chunks.length ? null : new Error('连接提前关闭且没有音频'))
    })
  })
}
