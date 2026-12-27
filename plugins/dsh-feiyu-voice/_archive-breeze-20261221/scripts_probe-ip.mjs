// 探针：钉住的 Cloudflare 边缘 IP 到底通不通？
//
// 背景（lib/breeze.js:78-158）：代码把 api.breeze.blue 的边缘 IP 钉住，
// 注释里写「104.21.41.34 连 443 直接黑洞，172.67.159.130 只要 250ms」。
// 但钉 IP 的机制用的是 fetch init 里的 opts.lookup ——
// undici 的 fetch **不认**这个顶层选项（只有 undici.request / Agent 的 connect 才认），
// 所以「钉住」很可能根本没生效，请求一直走系统 DNS。
//
// 这把尺子验三件事：
//   T1 强制走 104.21.41.34 打一次真实 HTTPS，看通不通
//   T2 强制走 172.67.159.130 打一次真实 HTTPS，看通不通
//   T3 不钉、让系统自己解析，打一次 —— 作为对照
// 反向测试：拿一个**不存在的 IP**（203.0.113.1，RFC5737 保留段），
//   它必须失败；如果它成功，说明尺子不响。

import https from 'node:https'
import dns from 'node:dns'

const HOST = 'api.breeze.blue'
const PATH = '/v1/balance'

function probe(ip, label, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    const req = https.request(
      {
        host: ip,
        servername: HOST,       // SNI 仍是域名，证书照常校验
        path: PATH,
        method: 'GET',
        timeout: timeoutMs,
        headers: { host: HOST, 'xi-api-key': process.env.PROBE_KEY || '' },
        lookup: ip ? (h, o, cb) => cb(null, ip, 4) : undefined,
      },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (d) => { body += d })
        res.on('end', () => resolve({ label, ok: true, status: res.statusCode, ms: Date.now() - t0, body: body.slice(0, 300) }))
      },
    )
    req.on('timeout', () => { req.destroy(); resolve({ label, ok: false, err: 'timeout', ms: Date.now() - t0 }) })
    req.on('error', (e) => resolve({ label, ok: false, err: e.code || e.message, ms: Date.now() - t0 }))
    req.end()
  })
}

const results = []
for (const ip of ['104.21.41.34', '172.67.159.130']) {
  results.push(await probe(ip, 'T 强制IP ' + ip))
}
results.push(await probe(null, 'T 系统DNS'))
results.push(await probe('203.0.113.1', 'T 反向:不存在的IP'))

console.log(JSON.stringify(results, null, 2))
