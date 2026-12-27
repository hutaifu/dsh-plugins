import https from 'node:https'
import { createHash } from 'node:crypto'

const TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'

function gec(nowMs = Date.now(), alignSec = 300) {
  const winEpochMs = 11644473600000n
  const ticks = (BigInt(nowMs) + winEpochMs) * 10000n
  const a = ticks - (ticks % (BigInt(alignSec) * 10000000n))
  return createHash('sha256').update(a.toString() + TOKEN).digest('hex').toUpperCase()
}

function tryUrl(label, qs, extraHeaders = {}) {
  return new Promise((resolve) => {
    const path = `/consumer/speech/synthesize/readaloud/edge/v1?${qs}`
    const req = https.request(
      {
        host: 'speech.platform.bing.com', port: 443, path, method: 'GET',
        headers: {
          Connection: 'Upgrade', Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0',
          ...extraHeaders,
        },
      },
      (res) => { console.log(label, '->', res.statusCode); res.resume(); resolve(res.statusCode) },
    )
    req.on('upgrade', (res, socket) => { console.log(label, '-> UPGRADE', res.statusCode); socket.destroy(); resolve(101) })
    req.on('error', (e) => { console.log(label, '-> ERR', e.code || e.message); resolve(-1) })
    req.end()
  })
}

const g = gec()
const v130 = '1-130.0.2849.68'
const v131 = '1-131.0.2903.86'
const base = `trustedclienttoken=${TOKEN}`

const cases = [
  ['A 当前实现 v130', `${base}&Sec-MS-GEC=${g}&Sec-MS-GEC-Version=${v130}&ConnectionId=a${Date.now()}`],
  ['B v131', `${base}&Sec-MS-GEC=${g}&Sec-MS-GEC-Version=${v131}&ConnectionId=b${Date.now()}`],
  ['C 无GEC', `${base}&ConnectionId=c${Date.now()}`],
  ['D 无Version', `${base}&Sec-MS-GEC=${g}&ConnectionId=d${Date.now()}`],
  ['E 带Origin', `${base}&Sec-MS-GEC=${g}&Sec-MS-GEC-Version=${v130}&ConnectionId=e${Date.now()}`, { Origin: 'https://edge.microsoft.com' }],
]

for (const [label, qs, headers] of cases) await tryUrl(label, qs, headers)
process.exit(0)
