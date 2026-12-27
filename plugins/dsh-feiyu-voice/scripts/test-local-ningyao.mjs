// 验证：宁姚的本地音色能不能真的出声。
//
// 背景（2026-11-20 实测）：
//   · 云端 Breeze 账户余额 = -263.6 → 一律 402 BILLING_INSUFFICIENT_CREDITS
//   · 云端边缘 IP 时段性被掐（ECONNRESET / CONNECT_TIMEOUT）→ 「时好时坏」
//   · 本机 IndexTTS2 有宁姚的克隆参考音频 ny_ref_final.wav，服务已起来
// 所以宁姚当前**唯一能真出声的路是本地**。这把尺子验的就是它。
//
// 尺子要响，所以有反向测试：
//   T1 拿一个不存在的 speaker → 必须报错（不能静默返回默认音色）
//   T2 拿一段空文本 → 必须报错或返回 0 字节
//   T3 拿正常请求 → 必须有音频字节，且时长合理

const LOCAL = 'http://127.0.0.1:8766'
const results = []
const ok = (name, pass, detail) => {
  results.push({ name, pass, detail })
  console.log(`${pass ? '✅' : '❌'} ${name} — ${detail}`)
}

/** 直接打本地 TTS 服务。返回 { ok, bytes, buf } 或 { ok:false, err }。 */
async function postTts(text, speaker) {
  const res = await fetch(LOCAL + '/tts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(speaker ? { text, speaker } : { text }),
  })
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw new Error(`本地 TTS ${res.status} ${detail.slice(0, 160)}`)
  }
  const buf = Buffer.from(await res.arrayBuffer())
  return { ok: true, bytes: buf.length, buf }
}

/** 本地流式。 */
async function streamLocal(text, speaker) {
  const res = await fetch(LOCAL + '/tts_stream', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(speaker ? { text, speaker } : { text }),
  })
  if (!res.ok) throw new Error('tts_stream HTTP ' + res.status)
  const ct = res.headers.get('content-type') || ''
  if (!ct.includes('audio/L16')) throw new Error('tts_stream content-type=' + ct)
  let bytes = 0
  const t0 = Date.now()
  let firstMs = -1
  for await (const chunk of res.body) {
    bytes += chunk.length
    if (firstMs < 0) firstMs = Date.now() - t0
  }
  return { bytes, firstMs }
}

// T3 先跑（正向）：宁姚合成
async function t3() {
  const t0 = Date.now()
  try {
    const r = await postTts('宁姚的声音测试。今天天气不错。', 'ningyao')
    const audio = r.buf
    // WAV 头：RIFF....WAVE
    const isWav = audio.length > 44 && audio.toString('ascii', 0, 4) === 'RIFF'
    ok('T3a 宁姚本地合成有音频', audio.length > 1000, `${audio.length} 字节 / ${Date.now() - t0}ms`)
    ok('T3b 是合法 WAV', isWav, `magic=${audio.toString('ascii', 0, 4)}`)
    // 时长（16bit mono 22050Hz）
    const dur = audio.length / (22050 * 2)
    ok('T3c 时长合理', dur > 1 && dur < 60, `约 ${dur.toFixed(1)} 秒`)
  } catch (e) {
    ok('T3a 宁姚本地合成有音频', false, String((e && e.message) || e))
  }
}

// T1 反向：不存在的 speaker
async function t1() {
  try {
    const r = await postTts('这句话应该合不出来。', 'no_such_speaker_xyz')
    ok('T1 反向：坏 speaker 必须暴露问题', false,
      `返回了 ${r.bytes} 字节 —— 坏 speaker 被静默兜底成默认音色了（听起来会像别人）`)
  } catch (e) {
    ok('T1 反向：坏 speaker 必须报错', true, String((e && e.message) || e).slice(0, 120))
  }
}

// T2 反向：空文本
async function t2() {
  try {
    const r = await postTts('', 'ningyao')
    ok('T2 反向：空文本必须暴露问题', false, `返回了 ${r.bytes} 字节`)
  } catch (e) {
    ok('T2 反向：空文本必须报错', true, String((e && e.message) || e).slice(0, 120))
  }
}

// T4 流式：宁姚流式
async function t4() {
  try {
    const r = await streamLocal('宁姚的流式声音。', 'ningyao')
    ok('T4 宁姚流式有字节', r.bytes > 1000, `${r.bytes} 字节 / 首包 ${r.firstMs}ms / ${r.detail}`)
  } catch (e) {
    ok('T4 宁姚流式有字节', false, String((e && e.message) || e))
  }
}

await t3()
await t1()
await t2()
await t4()

const failed = results.filter((r) => !r.pass)
console.log(`\n${failed.length === 0 ? '✅ 全部通过' : '❌ 失败 ' + failed.length + ' 条'}（共 ${results.length} 条）`)
process.exit(failed.length === 0 ? 0 : 1)
