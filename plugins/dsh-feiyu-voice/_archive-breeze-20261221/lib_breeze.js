// lib/breeze.js —— Breeze Blue（breezeblue.ai）云端语音合成客户端。
//
// 为什么换到这儿（2026-11-17）：
//   本地 IndexTTS2 要占显存、起服务要一两分钟、音色只能靠参考音频克隆；
//   Breeze 是 API 一把梭，24kHz 原生输出，两三秒出声，还自带「大肥鱼（机灵版）」这种
//   现成角色音色。于是主路搬到云端，本地服务降级成兜底。
//
// 实测踩过的坑（别再踩）：
//   1) 这个域名是 Cloudflare 双栈。本机 IPv6 能握 TCP、TLS 却黑洞：
//      不开 happy-eyeballs 时 fetch 直接 `fetch failed`；开着也会偶发
//      UND_ERR_CONNECT_TIMEOUT。所以「IPv4 优先 + autoSelectFamily + 网络层重试」三件一起上。
//   2) POST 的 JSON 必须是 UTF-8 字节。用 PowerShell/curl 的 -d 传中文会被按 GBK 编坏，
//      服务端不报错、直接吊住连接（实测 90s 无响应）。fetch 里 JSON.stringify 没这问题。
//   3) 鉴权头叫 `xi-api-key`，不是 Authorization。
//   4) 克隆时 language_code 必须和参考音频检测出来的语言一致，否则 422
//      VOICE_CLONE_REFERENCE_LANGUAGE_MISMATCH。（宁可先不传，让它沿用检测结果。）
//
// 端点（实测 2026-11-17，OpenAPI: https://docs.breezeblue.ai/openapi.json）：
//   POST /v1/text-to-speech/{voice_id}        整段合成（?output_format=mp3|wav|pcm）
//   POST /v1/text-to-speech/{voice_id}/stream 流式（默认 pcm = s16le 24kHz mono）
//   GET  /v1/voices?search=                   查音色
//   GET  /v1/balance  /v1/entitlements        余额 / 套餐
//   POST /v1/voice-previews/clone             克隆预览（multipart：name/description/files）
//   POST /v1/voice-previews/{id}/save         把预览存成私有音色

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import dns from 'node:dns'
import net from 'node:net'
import https from 'node:https'

// 坑 1 的两道保险：解析先给 A 记录 + 连接走 happy-eyeballs。
try {
  dns.setDefaultResultOrder('ipv4first')
} catch { /* 老 Node 没有这个 API 就算了 */ }
try {
  if (typeof net.setDefaultAutoSelectFamily === 'function') net.setDefaultAutoSelectFamily(true)
} catch { /* 同上 */ }

// ── 钉 IP 的实现（node:https，零依赖）────────────────────────────────
//
// ★ 2026-11-20 实测挖出来的两个坑：
//
//   坑一：undici 的 `fetch` **不认** RequestInit 里的顶层 `lookup` 选项。
//     探针 scripts/probe-tls.mjs 注入了一个会打标记的 lookup，跑出来
//     lookupCalled=false —— 它根本没被调用。所以「把 opts.lookup 塞给 fetch
//     就等于钉住了 IP」是**空转**：每次还是走系统 DNS 随机挑边缘 IP，
//     撞上哪个坏的就 10s 连接超时 → 表现为「时好时坏」。
//
//   坑二：undici 的 Agent 也不能用 —— 它是 DSH profile 的依赖，
//     插件目录（junction 指向工作区）require('undici') 解析不到，
//     会直接把插件 import 阶段打崩。
//
// 所以改用 node:https 自带的 `lookup` 选项 —— 它是**真正建连时**用的解析器，
// 零依赖，且实测有效（probe-tls.mjs：两个边缘 IP 都拿到 HTTP 422）。
//
// 代价：node:https 不返回 fetch 的 Response，得自己包一层最小的。
// 只包本文件用到的四个能力：status / headers.get / text() / arrayBuffer() / body(流)。

/**
 * 包一层最小 Response 兼容层。
 *
 * 注意 body 只能消费一次，所以：
 *   - text()/arrayBuffer() 走**缓存**（读过的字节存下来，第二次读不再碰流）
 *   - body（流式合成用）直接给原始流，读了它之后缓存就不再补
 */
function wrapNodeResponse(res) {
  let cached = null      // Buffer | null
  let cachePromise = null
  const readAll = () => {
    if (cached) return Promise.resolve(cached)
    if (!cachePromise) {
      cachePromise = new Promise((resolve, reject) => {
        const chunks = []
        res.on('data', (d) => chunks.push(Buffer.from(d)))
        res.on('end', () => { cached = Buffer.concat(chunks); resolve(cached) })
        res.on('error', (e) => reject(e))
      })
    }
    return cachePromise
  }
  return {
    ok: res.statusCode >= 200 && res.statusCode < 300,
    status: res.statusCode,
    headers: {
      get: (k) => {
        const v = res.headers[String(k).toLowerCase()]
        return Array.isArray(v) ? v.join(', ') : (v === undefined ? null : v)
      },
    },
    async text() {
      return (await readAll()).toString('utf8')
    },
    async arrayBuffer() {
      const b = await readAll()
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)
    },
    get body() { return res },
  }
}

/**
 * 用 node:https 发一个请求，**钉死**到指定 IP。
 *
 * ★ 钉 IP 的正确姿势（2026-11-20 实测踩出来的）：
 *   `host: ip`（直连这个 IP，不查 DNS）+ `servername: 域名`（SNI 仍是域名，
 *   证书照常校验）+ `headers.host: 域名`（HTTP Host 头）。
 *   这套在 scripts/probe-tls.mjs 里实测有效：两个边缘 IP 都拿到 HTTP 422。
 *
 *   ★ 反过来，**「hostname + lookup 回调」是无效的**：Node 看到 hostname 是域名
 *     就去查 DNS，只有查不到才用 lookup；实测 lookupCalled=0（尺子抓到的 T1a）。
 *     所以别再走 lookup 了。
 *
 *   另一条教训：Node 20+ 的 happy-eyeballs 会用 `all: true` 调 lookup，
 *   回调**必须返回地址数组**，否则报 "Invalid IP address: undefined"。
 *   （这条留给将来真要用 lookup 的人，别再踩。）
 */
function httpsRequestPinned(url, { method = 'GET', headers = {}, body = null, ip = null, timeoutMs = 60000 } = {}) {
  const u = new URL(url)
  return new Promise((resolve, reject) => {
    const opts = {
      // 钉住：直连这个 IP，不经过系统 DNS。
      host: ip || u.hostname,
      port: u.port ? Number(u.port) : 443,
      path: u.pathname + u.search,
      method,
      headers: { host: u.host, ...headers },
      // SNI 仍是域名 —— 钉 IP 不等于关掉 TLS 校验。
      servername: u.hostname,
      timeout: timeoutMs,
    }
    const req = https.request(opts, (res) => resolve({ res, req }))
    req.on('timeout', () => { req.destroy(); reject(Object.assign(new Error('请求超时'), { code: 'ETIMEDOUT' })) })
    req.on('error', (e) => reject(e))
    if (body != null) req.write(body)
    req.end()
  })
}

export const DEFAULT_BASE = 'https://api.breeze.blue'

/** 大肥鱼两版是官方目录音色，ID 固定。 */
export const OFFICIAL_VOICES = {
  crop: { id: 'voc_u3nxkd5578wc', name: '大肥鱼（机灵版）' },
  muddled: { id: 'voc_8yud7hz7c9q2', name: '大肥鱼（迷糊版）' },
}

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

/**
 * 找 API key：环境变量 → 配置 → ~/.dsh/breeze.json → ~/.dsh/breeze.key（纯文本一行）。
 * 放文件里是为了 key 不进插件配置（配置会跟着补丁文件被复制、被提交）。
 */
export function resolveApiKey(cfgApiKey) {
  const env = (process.env.BREEZE_API_KEY || '').trim()
  if (env) return env
  const fromCfg = String(cfgApiKey || '').trim()
  if (fromCfg) return fromCfg
  const dir = dshHome()
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, 'breeze.json'), 'utf8'))
    const k = String((j && (j.apiKey || j.key)) || '').trim()
    if (k) return k
  } catch { /* 没有就试下一个 */ }
  try {
    const k = fs.readFileSync(path.join(dir, 'breeze.key'), 'utf8').trim()
    if (k) return k
  } catch { /* 也没有 */ }
  return ''
}

function baseOf(cfgBaseUrl) {
  return (process.env.BREEZE_BASE_URL || cfgBaseUrl || DEFAULT_BASE).replace(/\/+$/, '')
}

// ── 钉 IP ────────────────────────────────────────────────────────────────
// 这台机器到 Cloudflare 的地址池里，有的边缘 IP 根本不通（实测 104.21.41.34 连 443
// 直接黑洞，172.67.159.130 只要 250ms）。Node 的 fetch 解析到哪个就连哪个，
// 撞上坏的那个就是 10s 连接超时；curl 有内建的地址轮转所以看着正常。
// 于是：先并发 TCP 探一遍，把最先通的 IP 钉住（TLS 的 servername 仍是域名，证书照常校验）。
//
// 两条省时策略（2026-11-18 补）：
//   ① 过期的 IP **照用**，失败再重探 —— 别让「缓存过期」变成「下一句先卡 2.5 秒」。
//   ② 钉住的 IP 落盘，DSH 重启后直接可用，不用重新探。
const pinned = new Map() // host → { ip, at }
const PIN_FILE = path.join(dshHome(), 'feiyu-voice', 'breeze-ip.json')

/** 进程刚起来时把上次探到的地址读回来 —— 重启后的第一句话不用等探测。 */
function loadPinnedFromDisk() {
  try {
    const j = JSON.parse(fs.readFileSync(PIN_FILE, 'utf8'))
    for (const [host, rec] of Object.entries(j || {})) {
      if (rec && rec.ip) pinned.set(host, { ip: rec.ip, at: Number(rec.at) || 0 })
    }
  } catch { /* 没有或坏了就现探 */ }
}

function savePinnedToDisk() {
  try {
    fs.mkdirSync(path.dirname(PIN_FILE), { recursive: true })
    const obj = {}
    for (const [host, rec] of pinned) obj[host] = rec
    fs.writeFileSync(PIN_FILE, JSON.stringify(obj, null, 2), 'utf8')
  } catch { /* 存不下不影响主路，下次重探就是慢一点 */ }
}

loadPinnedFromDisk()

function tcpProbe(ip, port, ms = 4000) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    const s = net.connect({ host: ip, port })
    s.setTimeout(ms)
    const done = (ok) => {
      try { s.destroy() } catch { /* 已经断了 */ }
      resolve({ ip, ok, ms: Date.now() - t0 })
    }
    s.on('connect', () => done(true))
    s.on('timeout', () => done(false))
    s.on('error', () => done(false))
  })
}

/**
 * TCP 连通性探测 —— **只作参考，不作判据**。
 *
 * ★ 2026-11-20：TCP 通 ≠ 这个边缘 IP 能用。实测 104.21.41.34 的 TCP 握手
 *   261ms 就成了（看着「最快」），但走完整 TLS+HTTP 要 1.2s 才回状态码，
 *   而且某些时段会被掐掉连接（UND_ERR_CONNECT_TIMEOUT）。
 *   真正判「这个 IP 能用」的是 httpsProbe（拿到 HTTP 状态码才算通）。
 *   保留 tcpProbe 只为了在日志里对比两者的差距，别再用它挑地址。
 */
export { tcpProbe }

/**
 * 真去探一遍，挑最快的写上。返回 ip 或 null。
 *
 * ★ 2026-11-20 改：原来只探 TCP connect。**TCP 通 ≠ TLS 通** ——
 *   实测 104.21.41.34 的 TCP 握手 261ms 就成了，但走完整 TLS+HTTP 要 1.2s；
 *   而另一个 IP 的 TCP 3.3s。更要紧的是：拿 TCP 当尺子会选出一个
 *   「握手快但 TLS 被掐」的地址，于是请求发出去就没回音（UND_ERR_CONNECT_TIMEOUT）。
 *   所以这里必须探**真正的 HTTPS 请求**，拿到任何 HTTP 状态码才算通。
 *   反向测试（scripts/probe-tls.mjs）：203.0.113.1 必须拿不到状态码。
 */
async function refreshAddress(host, port = 443) {
  let all = []
  try {
    all = await dns.promises.lookup(host, { all: true })
  } catch {
    return null
  }
  const v4 = all.filter((a) => a.family === 4)
  if (!v4.length) return null
  const probes = await Promise.all(v4.map((a) => httpsProbe(host, a.address, port)))
  const good = probes.filter((p) => p.ok).sort((a, b) => a.ms - b.ms)[0]
  if (!good) return null
  pinned.set(host, { ip: good.ip, at: Date.now() })
  savePinnedToDisk()
  return good.ip
}

/**
 * 真的发一个 HTTPS 请求过去，拿到**任何** HTTP 状态码就算这个 IP 通。
 * SNI 仍是域名，证书照常校验 —— 钉 IP 不等于关掉 TLS 校验。
 */
function httpsProbe(host, ip, port = 443, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    let settled = false
    const done = (ok, extra) => {
      if (settled) return
      settled = true
      resolve({ ip, ok, ms: Date.now() - t0, ...extra })
    }
    let req
    try {
      req = https.request(
        {
          host: ip,
          servername: host,
          port,
          path: '/v1/balance',
          method: 'GET',
          timeout: timeoutMs,
          headers: { host },
          lookup: (h, o, cb) => {
            if (typeof o === 'function') return o(null, ip, 4)
            return cb(null, ip, 4)
          },
        },
        (res) => {
          // 任何状态码都算「到得了服务端」（402/401/422 都说明网络这一层是好的）。
          res.resume()
          res.on('end', () => done(true, { status: res.statusCode }))
          setTimeout(() => done(true, { status: res.statusCode }), timeoutMs)
        },
      )
    } catch (e) {
      done(false, { err: e.code || e.message })
      return
    }
    req.on('timeout', () => { try { req.destroy() } catch { /* 已断 */ } done(false, { err: 'timeout' }) })
    req.on('error', (e) => done(false, { err: e.code || e.message }))
    req.end()
  })
}

/**
 * 给 host 挑一个 IP：有缓存就直接用（**不管新旧**），没有才探。
 * 缓存的地址坏了怎么办？fetchPinned 出错时会 forgetAddress() 清掉并重探一次。
 */
async function pickAddress(host, port = 443) {
  const hit = pinned.get(host)
  if (hit) {
    // 超过 10 分钟的照用，但顺手在后台刷一次，别让旧地址一直赖着。
    if (Date.now() - hit.at > 10 * 60 * 1000) {
      refreshAddress(host, port).catch(() => undefined)
    }
    return hit.ip
  }
  return refreshAddress(host, port)
}

/** 这条地址废了就忘掉它，下一轮重探。 */
function forgetAddress(host) {
  if (pinned.delete(host)) savePinnedToDisk()
}

/**
 * 统一的请求：先钉 IP，拿不到再退回普通解析。
 * 钉住的连接也可能被掐，所以遇到网络错就把这条记录清掉重挑一次。
 *
 * ★ 2026-11-20：改用 node:https（自带真正生效的 lookup），不再用 undici fetch
 *   —— 原因见上面「钉 IP 的实现」那段注释。
 */
async function fetchPinned(url, init, { timeoutMs = 60000, what = 'Breeze 请求' } = {}) {
  const u = new URL(url)
  const ip = await pickAddress(u.hostname, u.port ? Number(u.port) : 443)
  try {
    const method = (init && init.method) || 'GET'
    const headers = { ...((init && init.headers) || {}) }
    let body = null
    if (init && init.body != null) {
      body = typeof init.body === 'string' ? init.body : String(init.body)
      headers['content-length'] = String(Buffer.byteLength(body))
    }
    const { res, req } = await httpsRequestPinned(url, { method, headers, body, ip, timeoutMs })
    // 返回一个 Response 兼容层；body 流原样给调用方（流式合成要用）。
    const wrapped = wrapNodeResponse(res, res)
    return wrapped
  } catch (e) {
    forgetAddress(u.hostname) // 这条 IP 废了，下次（外层的重试）会重探
    if (e && (e.code === 'ETIMEDOUT' || e.code === 'ABORT_ERR')) {
      const err = new Error(`${what}超时（${timeoutMs}ms）`)
      err.status = 408
      throw err
    }
    // 网络错统一成 undici 那种形状，让 isNetworkError 的判断继续有效。
    if (e && !e.status && !e.code) e.message = 'fetch failed: ' + (e.message || '')
    throw e
  }
}

/** 把服务端的错误翻成一句能看的话：状态码 + 错误码 + detail。 */
async function fail(res, what) {
  let body = ''
  try {
    body = await res.text()
  } catch { /* 读不出来就算了 */ }
  let code = ''
  let detail = body
  try {
    const j = JSON.parse(body)
    code = j.code || (j.detail && j.detail.code) || ''
    detail = typeof j.detail === 'string' ? j.detail : (j.message || j.detail || body)
    if (typeof detail === 'object') detail = JSON.stringify(detail)
  } catch { /* 不是 JSON */ }
  const retryAfter = res.headers.get('retry-after')
  const err = new Error(`${what} 失败：HTTP ${res.status}` + (code ? ` [${code}]` : '') +
    (detail ? ` ${String(detail).slice(0, 240)}` : ''))
  err.status = res.status
  err.code = code
  err.retryAfter = retryAfter ? Number(retryAfter) : null
  return err
}

function isNetworkError(e) {
  if (!e || e.status) return false
  const code = (e.cause && e.cause.code) || e.code || ''
  return /UND_ERR|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EAI_AGAIN|socket hang up/i.test(String(code)) ||
    // undici 在连接被对端掐断时抛的就是 message="terminated"，既没 code 也没 status。
    // 实测（2026-11-17）这里漏判过一次：不重试就直接退回 Edge，音色全丢。
    /fetch failed|network|socket|terminated|other side closed|aborted|超时/i.test(String(e.message || ''))
}

/** 429/502/503 与网络抖动重试；其余错误立刻抛。 */
async function withRetry(fn, tries = 3) {
  let last
  for (let i = 0; i < tries; i++) {
    try {
      return await fn()
    } catch (e) {
      last = e
      // ★ 402 余额不足：重试没有意义，而且会白白拖满 3 次（每次 45s 超时上限）。
      //   它是「账户里没钱」，不是「网络抖」—— 必须立刻报给上层，别让它
      //   混在网络错误里，让调用方误以为是链路问题（2026-11-20 实测：
      //   云端一直回 402，之前每次都表现成「fetch failed / 超时」，
      //   真相被埋了整整一天）。
      if (e && e.status === 402) throw e
      const retriable =
        (e && (e.status === 429 || e.status === 503 || e.status === 502)) || isNetworkError(e)
      if (!retriable || i === tries - 1) break
      const wait = Math.min(Math.max(Number(e.retryAfter) || 1.2, 0.6), 10)
      await new Promise((r) => setTimeout(r, wait * 1000 * (i + 1)))
    }
  }
  throw last
}

function authHeaders(apiKey, extra) {
  if (!apiKey) throw new Error('Breeze 没有 API key：设 BREEZE_API_KEY，或写进 ~/.dsh/breeze.json 的 apiKey')
  return { 'xi-api-key': apiKey, ...(extra || {}) }
}

/**
 * 统一入口：钉 IP + AbortController 超时 + 重试 + 错误翻译。
 * 返回 Response（body 还没读，交给调用方决定怎么取）。
 */
async function request(url, init, { timeoutMs = 60000, what = 'Breeze 请求' } = {}) {
  return withRetry(async () => {
    const res = await fetchPinned(url, init, { timeoutMs, what })
    if (!res.ok) throw await fail(res, what)
    return res
  })
}

/** 组 TTS 请求体。语音参数只写非默认值，免得服务端多做一次判断。 */
function ttsBody(text, { model, instructions, speed, volume, guidance }) {
  const body = { text: String(text) }
  if (model) body.model_id = model
  const ins = String(instructions || '').trim()
  if (ins) body.instructions = ins
  const vs = {}
  if (Number.isFinite(Number(speed)) && Number(speed) !== 1) vs.speed = Number(speed)
  if (Number.isFinite(Number(volume)) && Number(volume) !== 1) vs.volume = Number(volume)
  if (Number.isFinite(Number(guidance)) && Number(guidance) > 0) vs.guidance_scale = Number(guidance)
  if (Object.keys(vs).length) body.voice_settings = vs
  return body
}

/**
 * 整段合成。返回 { audio: Buffer, contentType, historyItemId }。
 * outputFormat: mp3（默认，播放器兼容最好）/ wav / pcm（裸流，别往文件里存）。
 */
export async function synthesizeBreeze(text, opts = {}) {
  const {
    voiceId,
    apiKey,
    baseUrl,
    model = 'breeze-tts-2',
    instructions = '',
    speed,
    volume,
    guidance,
    outputFormat = 'mp3',
    // 45 秒：实测最长的一次整段合成是 28.8 秒（爱弥斯那句，克隆音色 + 长文本），
    // 所以不能压到 20 秒；但原先是 120 秒 —— 万一钉住的 IP 坏了，第一次请求会
    // 一直干等到两分钟才失败，然后才换 IP。45 秒让故障早点暴露。
    timeoutMs = 45000,
  } = opts
  if (!voiceId) throw new Error('Breeze 合成缺 voiceId')

  const url = `${baseOf(baseUrl)}/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=${outputFormat}`
  const res = await request(url, {
    method: 'POST',
    headers: authHeaders(apiKey, { 'content-type': 'application/json' }),
    body: JSON.stringify(ttsBody(text, { model, instructions, speed, volume, guidance })),
  }, { timeoutMs, what: 'Breeze 合成' })

  const audio = Buffer.from(await res.arrayBuffer())
  if (!audio.length) throw new Error('Breeze 合成返回了 0 字节')
  return {
    audio,
    contentType: res.headers.get('content-type') || 'audio/mpeg',
    historyItemId: res.headers.get('history-item-id') || '',
  }
}

/**
 * 流式合成：返回 { body: async-iterable<Uint8Array>, contentType, done }。
 * 默认 pcm = s16le / 24000Hz / mono（playPcmStream 认这个）。
 * 调用方用完必须调 done()，否则那个超时定时器会挂着。
 *
 * ⚠️ 实测（2026-11-17）：这个端点用 chunked + keep-alive，**音频发完也不关连接**。
 * 所以千万别等 for-await 自然结束 —— 会一直挂到超时。
 * 要收尾请用下面的 breezePcmChunks()，它按「空闲多久算说完」来收。
 */
export async function streamBreeze(text, opts = {}) {
  const {
    voiceId,
    apiKey,
    baseUrl,
    model = 'breeze-tts-2',
    instructions = '',
    speed,
    volume,
    guidance,
    outputFormat = 'pcm',
    // 流式这个超时只覆盖「到拿到响应头」那一段（音频是之后才流的），45 秒绰绰有余。
    timeoutMs = 45000,
  } = opts
  if (!voiceId) throw new Error('Breeze 流式合成缺 voiceId')

  const url = `${baseOf(baseUrl)}/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream?output_format=${outputFormat}`
  // 流式不套 request()：超时要从「拿到响应头」算起，而不是把整个播放时长也算进去。
  let res
  try {
    res = await withRetry(async () => {
      const r = await fetchPinned(url, {
        method: 'POST',
        headers: authHeaders(apiKey, { 'content-type': 'application/json' }),
        body: JSON.stringify(ttsBody(text, { model, instructions, speed, volume, guidance })),
      }, { timeoutMs, what: 'Breeze 流式合成' })
      if (!r.ok) throw await fail(r, 'Breeze 流式合成')
      return r
    })
  } catch (e) {
    throw e
  }
  if (!res.body) {
    throw new Error('Breeze 流式合成没有响应体')
  }
  // 注意：fetchPinned 里那个清理定时器只覆盖「拿到响应头」这一段 ——
  // 音频字节是之后才流的，所以这里不再有定时器要清。
  return {
    body: res.body,
    contentType: res.headers.get('content-type') || 'audio/pcm',
    done: () => {},
  }
}

/**
 * 把 /stream 的 PCM 变成「能自然结束」的字节流：
 * 服务端发完音频不关连接，所以这里按**空闲超时**收尾 ——
 *   firstIdleMs（首包到之前等多久才算「它不说」）
 *   idleMs（正常据说时，多久没新字节就算说完了）
 * 返回 { chunks: async-generator, stats():{bytes, firstMs} }。
 *
 * ★ 2026-11-20：body 现在可能是 node:https 的 IncomingMessage（没有 getReader），
 *   所以这里两种都支持：有 getReader 用它，没有就直接 async-iterate。
 */
export function breezePcmChunks(stream, { firstIdleMs = 20000, idleMs = 1200, maxMs = 180000 } = {}) {
  const src = stream.body
  const hasReader = src && typeof src.getReader === 'function'
  const reader = hasReader ? src.getReader() : null
  // 统一成「每次 await 拿到 {value, done}」。
  const nextChunk = hasReader
    ? () => reader.read().then((r) => ({ value: r.value, done: r.done }))
    : async () => {
        const it = src[Symbol.asyncIterator]
        if (!it) throw new Error('流不可读')
        const r = await it.next()
        return { value: r.value, done: r.done }
      }
  const cancel = () => {
    try {
      if (hasReader) reader.cancel().catch(() => {})
      else if (typeof src.destroy === 'function') src.destroy()
    } catch { /* 已经断了 */ }
  }
  const t0 = Date.now()
  let bytes = 0
  let firstMs = -1
  const chunks = (async function* () {
    let idleTimer = null
    let done = false
    const stop = () => { done = true; cancel() }
    try {
      while (!done) {
        if (Date.now() - t0 > maxMs) break
        const wait = firstMs < 0 ? firstIdleMs : idleMs
        const winner = await Promise.race([
          nextChunk().then((r) => ({ kind: 'data', r })),
          new Promise((res) => {
            idleTimer = setTimeout(() => res({ kind: 'idle' }), wait)
          }),
        ])
        if (idleTimer) {
          clearTimeout(idleTimer)
          idleTimer = null
        }
        if (winner.kind === 'idle') break
        const { value, done: rd } = winner.r
        if (rd) break
        if (value && value.length) {
          const b = value instanceof Uint8Array ? value : Buffer.from(value)
          bytes += b.length
          if (firstMs < 0) firstMs = Date.now() - t0
          yield b
        }
      }
    } finally {
      if (idleTimer) clearTimeout(idleTimer)
      cancel()
      stream.done()
    }
  })()
  return { chunks, stats: () => ({ bytes, firstMs }) }
}

/** 查音色。search 走服务端语义搜索，中文名也认。 */export async function listVoices(opts = {}) {
  const { apiKey, baseUrl, search = '', voiceType, pageSize = 50, timeoutMs = 30000 } = opts
  const qs = new URLSearchParams()
  if (search) qs.set('search', search)
  if (voiceType) qs.set('voice_type', voiceType)
  qs.set('page_size', String(pageSize))
  const res = await request(`${baseOf(baseUrl)}/v1/voices?${qs.toString()}`, { headers: authHeaders(apiKey) }, { timeoutMs, what: 'Breeze 查音色' })
  const j = await res.json()
  return Array.isArray(j.voices) ? j.voices : []
}

/** 余额 + 套餐。失败返回 { error }，不抛 —— 它只用来显示。 */
export async function accountStatus(opts = {}) {
  const { apiKey, baseUrl, timeoutMs = 20000 } = opts
  const get = (p) => request(`${baseOf(baseUrl)}${p}`, { headers: authHeaders(apiKey) }, { timeoutMs, what: 'Breeze ' + p }).then((r) => r.json())
  try {
    const [bal, ent] = await Promise.all([get('/v1/balance'), get('/v1/entitlements')])
    return {
      balance: bal.balance,
      settlementPending: !!bal.settlement_pending,
      plan: ent.plan_code,
      savedVoiceLimit: ent.saved_voice_limit,
      maxConcurrent: ent.max_concurrent_generations,
      commercialUse: !!ent.commercial_use_allowed,
    }
  } catch (e) {
    return { error: String((e && e.message) || e) }
  }
}

/**
 * 克隆预览：拿一段干净人声换一个「生成的音色」，先试听、再 save。
 * 这是两步里的第一步，save 之后才算真音色（否则不计入音色位）。
 */
export async function createClonePreview(file, opts = {}) {
  const { name, description = '', apiKey, baseUrl, timeoutMs = 180000 } = opts
  if (!fs.existsSync(file)) throw new Error('参考音频不存在：' + file)
  const buf = fs.readFileSync(file)
  const ext = path.extname(file).toLowerCase() || '.wav'
  const mime = ext === '.mp3' ? 'audio/mpeg' : ext === '.m4a' ? 'audio/mp4' : 'audio/wav'
  const form = new FormData()
  if (name) form.set('name', name)
  if (description) form.set('description', description)
  form.set('files', new Blob([buf], { type: mime }), path.basename(file))

  // 注意：multipart 的 content-type 交给 fetch 自己写边界，别手填。
  const res = await request(`${baseOf(baseUrl)}/v1/voice-previews/clone`, {
    method: 'POST',
    headers: authHeaders(apiKey),
    body: form,
  }, { timeoutMs, what: 'Breeze 克隆预览' })
  return res.json()
}

/** 把预览存成私有音色，返回 { voice_id, name, ... }。 */
export async function savePreview(generatedVoiceId, opts = {}) {
  const {
    apiKey,
    baseUrl,
    voiceName,
    languageCode,
    gender,
    age,
    tone,
    accent,
    description,
    tags,
    timeoutMs = 60000,
  } = opts
  // languageCode 不传 = 沿用参考音频检测出来的语言（克隆场景最省事，也避开了 422 语言不匹配）。
  const body = {}
  if (languageCode) body.language_code = languageCode
  if (voiceName) body.voice_name = voiceName
  if (gender) body.gender = gender
  if (age) body.age = age
  if (Array.isArray(tone) && tone.length) body.tone = tone.slice(0, 3)
  if (accent) body.accent = accent
  if (description) body.voice_description = description
  if (Array.isArray(tags) && tags.length) body.tags = tags.slice(0, 20)

  const res = await request(
    `${baseOf(baseUrl)}/v1/voice-previews/${encodeURIComponent(generatedVoiceId)}/save`,
    {
      method: 'POST',
      headers: authHeaders(apiKey, { 'content-type': 'application/json' }),
      body: JSON.stringify(body),
    },
    { timeoutMs, what: 'Breeze 保存音色' },
  )
  return res.json()
}

/** 下载预览音频（试听用）。 */
export async function previewAudio(generatedVoiceId, opts = {}) {
  const { apiKey, baseUrl, timeoutMs = 60000 } = opts
  const res = await request(
    `${baseOf(baseUrl)}/v1/voice-previews/${encodeURIComponent(generatedVoiceId)}/stream`,
    { headers: authHeaders(apiKey) },
    { timeoutMs, what: 'Breeze 取预览' },
  )
  return Buffer.from(await res.arrayBuffer())
}
