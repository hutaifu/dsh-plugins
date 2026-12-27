// 探针（决定性）：把「网络问题」和「服务端问题」彻底分开。
//
// 已知证据：
//   · 官方音色 voc_u3nxkd5578wc 用 fetch 2.5s 拿到 HTTP 402 BILLING_INSUFFICIENT_CREDITS
//     → 请求**到得了服务端**，服务端在计费这一关就把我们拦下了
//   · 克隆音色 voc_djx8jueub3gr 用 fetch 8/8 全是 CONNECT_TIMEOUT / 408
//   · undici fetch 不认 init 顶层 lookup（lookupCalled=false）→ breeze.js:180-184 的钉 IP 空转
//   · node:https 强制 IPv4 打两个边缘 IP 都拿到 422（1.2s / 23.5s）
//
// 这一轮验三件事：
//   T1 用**同一个 https 栈、同一个 IP、同一个 key** 打两个 voice_id 的合成端点
//      → 如果宁姚=402、官方=402，说明声音差别是假的，纯看运气；
//        如果宁姚超时、官方 402，说明服务端对克隆音色有别的处理。
//   T2 Edge 兜底通不通（当前唯一能出声的路径，也是修完之后的保底）
//   T3 happy-eyeballs 开/关对默认 fetch 的影响
//      （breeze.js:37 打开了 net.setDefaultAutoSelectFamily(true)，这正可能是元凶）
//
// 反向测试：故意写错的 voice_id 必须报错，不能也回 402 ——
// 因为 402 在计费关，坏 voice_id 的错误在更后面，这两者能区分开。

import https from 'node:https'
import net from 'node:net'
import dns from 'node:dns'
import { resolveApiKey } from '../lib/breeze.js'

const KEY = resolveApiKey('')
const HOST = 'api.breeze.blue'
const IP = '104.21.41.34'
const TEXT = '宁姚的声音测试，今天天气不错。'

function postJson(path, bodyObj, { ip = IP, timeoutMs = 25000 } = {}) {
  return new Promise((resolve) => {
    const body = JSON.stringify(bodyObj)
    const t0 = Date.now()
    const req = https.request(
      {
        host: ip, servername: HOST, path, method: 'POST', timeout: timeoutMs,
        headers: {
          host: HOST, 'xi-api-key': KEY, 'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
        lookup: (h, o, cb) => cb(null, ip, 4),
      },
      (res) => {
        const chunks = []
        res.on('data', (d) => chunks.push(d))
        res.on('end', () => {
          const buf = Buffer.concat(chunks)
          resolve({ ok: true, status: res.statusCode, ms: Date.now() - t0, bytes: buf.length, ct: res.headers['content-type'], body: buf.toString('utf8', 0, 300) })
        })
      },
    )
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, ms: Date.now() - t0, err: 'timeout' }) })
    req.on('error', (e) => resolve({ ok: false, ms: Date.now() - t0, err: e.code || e.message }))
    req.write(body)
    req.end()
  })
}

const out = { at: new Date().toISOString(), key: KEY ? KEY.slice(0, 4) + '…' : '(none)' }

// ── T1 同栈同 IP 两个 voice_id ────────────────────────────────────
out.T1_synth = {}
for (const [label, vid] of [
  ['ningyao', 'voc_djx8jueub3gr'],
  ['dafeiyu-crop', 'voc_u3nxkd5578wc'],
  ['REVERSE-bad-voice-id', 'voc_zzz_not_real'],
]) {
  out.T1_synth[label] = await postJson(`/v1/text-to-speech/${vid}?output_format=mp3`, { text: TEXT, model_id: 'breeze-tts-2' })
}

// ── T1b 流式端点 ─────────────────────────────────────────────────
out.T1b_stream = {}
for (const [label, vid] of [['ningyao', 'voc_djx8jueub3gr'], ['dafeiyu-crop', 'voc_u3nxkd5578wc']]) {
  const t0 = Date.now()
  try {
    const body = JSON.stringify({ text: TEXT, model_id: 'breeze-tts-2' })
    const r = await new Promise((resolve) => {
      const req = https.request(
        { host: IP, servername: HOST, path: `/v1/text-to-speech/${vid}/stream?output_format=pcm`, method: 'POST', timeout: 25000,
          headers: { host: HOST, 'xi-api-key': KEY, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
          lookup: (h, o, cb) => cb(null, IP, 4) },
        (res) => {
          let n = 0
          res.on('data', (d) => { n += d.length })
          res.on('end', () => resolve({ status: res.statusCode, bytes: n }))
          setTimeout(() => { try { req.destroy() } catch {} ; resolve({ status: res.statusCode, bytes: n, cut: true }) }, 12000)
        },
      )
      req.on('timeout', () => { req.destroy(); resolve({ err: 'timeout' }) })
      req.on('error', (e) => resolve({ err: e.code || e.message }))
      req.write(body); req.end()
    })
    out.T1b_stream[label] = { ...r, ms: Date.now() - t0 }
  } catch (e) {
    out.T1b_stream[label] = { err: String(e && e.message) }
  }
}

// ── T2 Edge 兜底 ──────────────────────────────────────────────────
try {
  const { synthesizeEdge } = await import('../lib/edge-tts.js')
  const t0 = Date.now()
  const a = await synthesizeEdge(TEXT, { voice: 'zh-CN-XiaoyiNeural', rate: '+0%', pitch: '+0Hz', volume: '+0%' })
  out.T2_edge = { ok: true, bytes: a.audio.length, ms: Date.now() - t0, ct: a.contentType }
} catch (e) {
  out.T2_edge = { ok: false, err: String((e && e.message) || e) }
}

// ── T3 happy-eyeballs 开关 ────────────────────────────────────────
async function defaultFetch(label) {
  const t0 = Date.now()
  try {
    const r = await fetch(`https://${HOST}/v1/balance`, { headers: { 'xi-api-key': KEY } })
    const body = await r.text()
    return { label, ok: true, status: r.statusCode, ms: Date.now() - t0, body: body.slice(0, 120) }
  } catch (e) {
    return { label, ok: false, ms: Date.now() - t0, err: String((e && e.message) || e), cause: e && e.cause ? String(e.cause.code || e.cause.message) : '' }
  }
}

out.T3_happyEyeballs = []
// 关掉
try { net.setDefaultAutoSelectFamily(false) } catch {}
out.T3_happyEyeballs.push(await defaultFetch('autoSelectFamily=OFF'))
// 打开
try { net.setDefaultAutoSelectFamily(true) } catch {}
out.T3_happyEyeballs.push(await defaultFetch('autoSelectFamily=ON'))
out.T3_happyEyeballs.push(await defaultFetch('autoSelectFamily=ON#2'))
out.T3_happyEyeballs.push(await defaultFetch('autoSelectFamily=ON#3'))

// AAAA 记录
out.AAAA = await new Promise((res) => dns.lookup(HOST, { all: true, family: 6 }, (e, a) => res(e ? String(e.code || e.message) : a)))

console.log(JSON.stringify(out, null, 2))
