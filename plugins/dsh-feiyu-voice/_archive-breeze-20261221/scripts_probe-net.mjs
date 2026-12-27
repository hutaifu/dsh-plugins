// 探针：定死网络修法。
//
// 已知（probe-tls.mjs）：
//   A. undici fetch **不认** init 顶层 lookup → breeze.js:180-184 的「钉 IP」空转
//   B. node:https 强制 IPv4 打两个边缘 IP 都拿到 HTTP 422（1.2s / 23.5s）
//   C. 反向测试（203.0.113.1）超时 → 尺子响
// 假说：undici 的 happy-eyeballs 优先握到 **IPv6** 地址，而那条路径 TLS 黑洞。
//   breeze.js:37 恰恰打开了 net.setDefaultAutoSelectFamily(true)。
//
// 这把尺子验四组，每组打 3 次，比「成功次数 / 耗时」：
//   G1 默认 fetch（现状）
//   G2 undici Agent + connect.lookup 钉死 IPv4（用 dispatcher 的正规姿势）
//   G3 undici Agent + connect.family = 4
//   G4 node:https 强制 IPv4（对照基准）
// 反向测试：G2 钉到一个不存在的 IP，必须失败。

import https from 'node:https'
import dns from 'node:dns'
import net from 'node:net'
// undici 是内置模块，ESM 下不能按包名 import；用 createRequire 拿 CJS 入口。
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { Agent, fetch: undiciFetch } = require('undici')

const HOST = 'api.breeze.blue'
const PATH = '/v1/balance'
const KEY = process.env.PROBE_KEY || ''

// ── G1 默认 fetch ───────────────────────────────────────────────────
async function g1() {
  const rows = []
  for (let i = 0; i < 3; i++) {
    const t0 = Date.now()
    try {
      const r = await fetch(`https://${HOST}${PATH}`, { headers: { 'xi-api-key': KEY } })
      rows.push({ ok: true, status: r.statusCode, ms: Date.now() - t0 })
      await r.arrayBuffer()
    } catch (e) {
      rows.push({ ok: false, ms: Date.now() - t0, err: String((e && e.message) || e), cause: e && e.cause ? String(e.cause.code || e.cause.message) : '' })
    }
  }
  return rows
}

// ── G2 Agent + connect.lookup 钉 IPv4 ──────────────────────────────
function agentPinned(ip) {
  return new Agent({
    connect: {
      lookup: (h, o, cb) => cb(null, ip, 4),
      servername: HOST,
    },
  })
}

async function g2(ip) {
  const dispatcher = agentPinned(ip)
  const rows = []
  for (let i = 0; i < 3; i++) {
    const t0 = Date.now()
    try {
      const r = await undiciFetch(`https://${HOST}${PATH}`, { headers: { 'xi-api-key': KEY }, dispatcher })
      rows.push({ ok: true, status: r.statusCode, ms: Date.now() - t0 })
      await r.arrayBuffer()
    } catch (e) {
      rows.push({ ok: false, ms: Date.now() - t0, err: String((e && e.message) || e), cause: e && e.cause ? String(e.cause.code || e.cause.message) : '' })
    }
  }
  await dispatcher.close()
  return rows
}

// ── G3 Agent + family 4 ────────────────────────────────────────────
async function g3() {
  const dispatcher = new Agent({ connect: { family: 4 } })
  const rows = []
  for (let i = 0; i < 3; i++) {
    const t0 = Date.now()
    try {
      const r = await undiciFetch(`https://${HOST}${PATH}`, { headers: { 'xi-api-key': KEY }, dispatcher })
      rows.push({ ok: true, status: r.statusCode, ms: Date.now() - t0 })
      await r.arrayBuffer()
    } catch (e) {
      rows.push({ ok: false, ms: Date.now() - t0, err: String((e && e.message) || e), cause: e && e.cause ? String(e.cause.code || e.cause.message) : '' })
    }
  }
  await dispatcher.close()
  return rows
}

// ── G4 node:https 强制 IPv4（基准）────────────────────────────────
function g4(ip) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    const req = https.request(
      { host: ip, servername: HOST, path: PATH, method: 'GET', timeout: 20000,
        headers: { host: HOST, 'xi-api-key': KEY },
        lookup: (h, o, cb) => cb(null, ip, 4) },
      (res) => { let b = ''; res.setEncoding('utf8'); res.on('data', (d) => { b += d }); res.on('end', () => resolve({ ok: true, status: res.statusCode, ms: Date.now() - t0, cfRay: res.headers['cf-ray'] || '' })) },
    )
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, ms: Date.now() - t0, err: 'timeout' }) })
    req.on('error', (e) => resolve({ ok: false, ms: Date.now() - t0, err: e.code || e.message }))
    req.end()
  })
}

const out = {}
out.AAAA = await new Promise((res) => dns.lookup(HOST, { all: true, family: 6 }, (e, a) => res(e ? String(e.code || e.message) : a)))
out.A = await new Promise((res) => dns.lookup(HOST, { all: true, family: 4 }, (e, a) => res(e ? String(e.code || e.message) : a)))

out.G1_defaultFetch = await g1()
out.G2_agentLookupIPv4 = await g2('104.21.41.34')
out.G2_reverse_badIP = await g2('203.0.113.1')
out.G3_agentFamily4 = await g3()
out.G4_httpsIPv4 = [await g4('104.21.41.34'), await g4('104.21.41.34'), await g4('104.21.41.34')]

console.log(JSON.stringify(out, null, 2))
