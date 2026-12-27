// 探针：宁姚的云端合成到底是不是「间歇性」？
//
// 已知的两个事实（来自 probe-ningyao.mjs）：
//   1) 同一个 key、同一个 endpoint，官方音色 voc_u3nxkd5578wc 立刻回
//      HTTP 402 BILLING_INSUFFICIENT_CREDITS（2.5s 内）—— 说明请求**到得了服务端**。
//   2) 克隆音色 voc_djx8jueub3gr 那几次却是 fetch failed / 45s 超时。
//   这两条放一起有歧义：是「宁姚这个音色特殊」还是「网络间歇」？
//
// 这把尺子做的事：同一个 voice、同一个文本，**连打 8 次**，记录每次
//   耗时 + 结果（402 / 网络错 / 成功）+ 服务端回的头（CF-Ray 告诉我们实际连到哪个边缘 IP）。
// 反向测试：其中必须能看到「同一个 voice_id 一次 402、一次网络错」这种分裂，
//   否则尺子不响，不能用来下结论。

import { synthesizeBreeze, resolveApiKey } from '../lib/breeze.js'

const API_KEY = resolveApiKey('')
const TEXT = '宁姚的声音测试，今天天气不错。'
const VOICE = process.env.PROBE_VOICE || 'voc_djx8jueub3gr'
const N = 8

const rows = []
for (let i = 1; i <= N; i++) {
  const t0 = Date.now()
  try {
    const r = await synthesizeBreeze(TEXT, {
      apiKey: API_KEY, baseUrl: '', model: 'breeze-tts-2', voiceId: VOICE, outputFormat: 'mp3', timeoutMs: 20000,
    })
    rows.push({ i, ok: true, ms: Date.now() - t0, bytes: r.audio.length, ct: r.contentType })
  } catch (e) {
    rows.push({
      i, ok: false, ms: Date.now() - t0,
      err: String((e && e.message) || e),
      code: e && e.code, status: e && e.status,
      cause: e && e.cause ? String(e.cause.code || e.cause.message) : '',
    })
  }
}

const kinds = new Map()
for (const r of rows) {
  const k = r.ok ? 'OK' : (r.status ? 'HTTP' + r.status + ' ' + (r.code || '') : 'NET:' + (r.cause || r.err))
  kinds.set(k, (kinds.get(k) || 0) + 1)
}
console.log(JSON.stringify({ voice: VOICE, n: N, kinds: Object.fromEntries(kinds), rows }, null, 2))
