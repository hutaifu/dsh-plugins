// 探针：把「钉 IP」这件事验到底。
//
// 三条要验：
//   A. undici 的 fetch **到底认不认 init 里的顶层 lookup** ——
//      lib/breeze.js:180-184 把它当成「钉住 IP」的手段。如果 fetch 忽略它，
//      那整个钉 IP 机制就是空转，每次都走系统 DNS 随机挑边缘 IP。
//      验法：塞一个会打标记的 lookup 进去，看它有没有被调用。
//   B. 每个候选边缘 IP 的**完整 TLS 握手 + HTTP** 结果 ——
//      tcpProbe 只测 TCP connect（lib/breeze.js:111-124），
//      TCP 通不等于 TLS 通。104.21.41.34 就是 TCP 通、TLS 被 RST 的那种。
//      「到得了服务端」的判据 = 收到 HTTP 402（余额不足）—— 那是服务端的真回答。
//      反向测试：203.0.113.1（RFC5737 保留段）必须拿不到任何 HTTP 状态。
//   C. 系统 DNS 返回的顺序。

import https from 'node:https'
import dns from 'node:dns'
import net from 'node:net'

const HOST = 'api.breeze.blue'
const PATH = '/v1/balance'

// ── A. fetch 认不认顶层 lookup ──────────────────────────────────────
async function testFetchLookup() {
  let called = false
  const opts = {
    method: 'GET',
    headers: { 'xi-api-key': 'x' },
    lookup: (h, o, cb) => { called = true; cb(new Error('LOOKUP-CALLED')) },
  }
  try {
    const ctl = new AbortController()
    const t = setTimeout(() => ctl.abort(), 8000)
    await fetch(`https://${HOST}${PATH}`, { ...opts, signal: ctl.signal })
    clearTimeout(t)
    return { lookupCalled: called, result: 'resolved' }
  } catch (e) {
    return { lookupCalled: called, result: String((e && e.message) || e), cause: e && e.cause ? String(e.cause.message || e.cause) : '' }
  }
}

// ── B. 单个 IP 的完整 HTTPS ─────────────────────────────────────────
function ipProbe(ip, label, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    let tcpMs = -1
    const s = net.connect({ host: ip, port: 443 })
    s.setTimeout(timeoutMs)
    s.on('connect', () => { tcpMs = Date.now() - t0; s.destroy() })
    s.on('timeout', () => s.destroy())
    s.on('error', () => s.destroy())

    const req = https.request(
      {
        host: ip, servername: HOST, path: PATH, method: 'GET', timeout: timeoutMs,
        headers: { host: HOST, 'xi-api-key': 'x' },
        lookup: (h, o, cb) => cb(null, ip, 4),
      },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (d) => { body += d })
        res.on('end', () => resolve({ label, ip, ok: true, status: res.statusCode, tcpMs, ms: Date.now() - t0, cfRay: res.headers['cf-ray'] || '', body: body.slice(0, 200) }))
      },
    )
    req.on('timeout', () => { req.destroy(); resolve({ label, ip, ok: false, err: 'timeout', tcpMs, ms: Date.now() - t0 }) })
    req.on('error', (e) => resolve({ label, ip, ok: false, err: e.code || e.message, tcpMs, ms: Date.now() - t0 }))
    req.end()
  })
}

const out = {}
out.A_fetchLookup = await testFetchLookup()

out.C_dns = await new Promise((res) => {
  dns.lookup(HOST, { all: true }, (e, a) => res(e ? String(e) : a))
})

const ips = ['104.21.41.34', '172.67.159.130', '203.0.113.1']
out.B_ipProbe = []
for (const ip of ips) out.B_ipProbe.push(await ipProbe(ip, ip === '203.0.113.1' ? 'REVERSE-不存在的IP' : 'edge ' + ip))

console.log(JSON.stringify(out, null, 2))
