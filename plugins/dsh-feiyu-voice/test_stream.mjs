// 流式改造验证脚本（一次性）：反向测试 + 正向流 + 断连存活
const BASE = 'http://127.0.0.1:8766'

// ① 反向测试：空 text 必须 400，不许挂死
{
  const t0 = Date.now()
  const r = await fetch(BASE + '/tts_stream', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '' }),
  })
  const body = await r.text()
  console.log(`[neg] status=${r.status} in ${Date.now() - t0}ms body=${body.slice(0, 60)}`)
}

// ② 正向：两句话，测首包延迟 + 总字节数（期望 ≈ 时长*44100）
{
  const t0 = Date.now()
  const r = await fetch(BASE + '/tts_stream', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '第一条测试：本鱼开始流式说话啦。第二条测试：嘿嘿，白饭真香。' }),
  })
  console.log(`[pos] status=${r.status} ct=${r.headers.get('content-type')}`)
  let bytes = 0, firstMs = -1, chunks = 0
  for await (const c of r.body) {
    bytes += c.length
    chunks++
    if (firstMs < 0) firstMs = Date.now() - t0
  }
  const dur = bytes / 44100
  console.log(`[pos] chunks=${chunks} bytes=${bytes} dur≈${dur.toFixed(2)}s firstPacket=${firstMs}ms total=${Date.now() - t0}ms`)
}

// ③ 断连存活：开一个流读 100ms 就掐，之后 /health 必须还是 200
{
  const ctrl = new AbortController()
  const r = await fetch(BASE + '/tts_stream', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '断连测试：本鱼说到一半就溜，服务端要活得健健康康。' }),
    signal: ctrl.signal,
  })
  const it = r.body.getReader()
  await it.read() // 等到首包
  ctrl.abort()
  await new Promise((s) => setTimeout(s, 1500))
  const h = await fetch(BASE + '/health')
  console.log(`[cut] after abort health=${h.status}`)
}
