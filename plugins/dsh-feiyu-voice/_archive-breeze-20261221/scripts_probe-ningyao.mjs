// 探针：为什么宁姚的云端合成时好时坏？
//
// 做法：同一条文本、同一个 API key、同一个模型，
//   A 路 = 宁姚克隆音色 voc_djx8jueub3gr
//   B 路 = 大肥鱼官方音色 voc_u3nxkd5578wc
// 每路各跑「整段合成」与「流式合成」两次，看错误落在哪一层。
//
// 反向测试（尺子验法）：额外用一个**故意写错的 voice_id**，
//   它必须报错。如果它反而成功，说明这把尺子不响，不能用。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { synthesizeBreeze, streamBreeze, breezePcmChunks, resolveApiKey, accountStatus, listVoices } from '../lib/breeze.js'

const API_KEY = resolveApiKey('')
const BASE = ''
const MODEL = 'breeze-tts-2'
const TEXT = '宁姚的声音测试，今天天气不错。'

const VOICES = [
  ['ningyao(克隆)', 'voc_djx8jueub3gr'],
  ['dafeiyu-crop(官方)', 'voc_u3nxkd5578wc'],
  ['BAD-VOICE-ID(反向)', 'voc_zzz_not_a_real_voice'],
]

function ms(t0) { return Date.now() - t0 }

async function whole(voiceId, label) {
  const t0 = Date.now()
  try {
    const r = await synthesizeBreeze(TEXT, { apiKey: API_KEY, baseUrl: BASE, model: MODEL, voiceId, outputFormat: 'mp3' })
    return { ok: true, label, bytes: r.audio.length, ms: ms(t0), ct: r.contentType }
  } catch (e) {
    return { ok: false, label, ms: ms(t0), err: String((e && e.message) || e), code: e && e.code, status: e && e.status }
  }
}

async function streamed(voiceId, label) {
  const t0 = Date.now()
  try {
    const r = await streamBreeze(TEXT, { apiKey: API_KEY, baseUrl: BASE, model: MODEL, voiceId, outputFormat: 'pcm' })
    const { chunks, stats } = breezePcmChunks(r)
    let total = 0
    for await (const c of chunks) total += c.length
    const s = stats()
    return { ok: total > 0, label, bytes: total, firstMs: s.firstMs, ms: ms(t0) }
  } catch (e) {
    return { ok: false, label, ms: ms(t0), err: String((e && e.message) || e), code: e && e.code, status: e && e.status }
  }
}

const out = { key: API_KEY ? API_KEY.slice(0, 4) + '…(' + API_KEY.length + ')' : '(none)', at: new Date().toISOString() }

out.account = await accountStatus({ apiKey: API_KEY, baseUrl: BASE })

try {
  const vs = await listVoices({ apiKey: API_KEY, baseUrl: BASE, pageSize: 100 })
  out.voicesCount = vs.length
  out.ningyaoInCatalog = vs.filter((v) => /宁姚|ningyao/i.test((v.name || '') + ' ' + (v.voice_id || '')))
    .map((v) => ({ id: v.voice_id, name: v.name, origin: v.origin, visibility: v.visibility, status: v.status }))
  out.catalogSample = vs.slice(0, 12).map((v) => ({ id: v.voice_id, name: v.name, origin: v.origin, visibility: v.visibility }))
} catch (e) {
  out.voicesErr = String((e && e.message) || e)
}

out.runs = []
for (const [label, vid] of VOICES) {
  out.runs.push(await whole(vid, label + ' 整段#1'))
  out.runs.push(await whole(vid, label + ' 整段#2'))
  out.runs.push(await streamed(vid, label + ' 流式#1'))
}

console.log(JSON.stringify(out, null, 2))
fs.writeFileSync(path.join(os.tmpdir(), 'probe-ningyao.json'), JSON.stringify(out, null, 2), 'utf8')
