// scripts/clone-voices.mjs —— 把「本地的克隆音色」搬到 Breeze 云端。
//
//   本地 IndexTTS2 靠参考音频克隆；Breeze 也是这条路，步骤是两步：
//     ① createClonePreview(参考音频) → 一个 generated_voice_id（还能试听）
//     ② savePreview(generated_voice_id) → 一个真音色 voice_id（占套餐的音色位）
//   存下来的 ID 写进 ~/.dsh/feiyu-voice/state.json 的 clones，
//   插件那边 resolveVoice() 看到它就让这个 key 走云端。
//
// 用法：
//   node scripts/clone-voices.mjs                 # 克隆 aemeath / ningyao / yuechan
//   node scripts/clone-voices.mjs aemeath        # 只做某一个
//   node scripts/clone-voices.mjs --probe aemeath  # 只出预览、试听、不存
//
// 前提：BREEZE_API_KEY 或 ~/.dsh/breeze.json；套餐要有空音色位（免费版 5 个）。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createClonePreview, savePreview, previewAudio, resolveApiKey, accountStatus } from '../lib/breeze.js'
import { VOICE_DEFS, cloneRefFor } from '../lib/voices.mjs'
import { loadState, saveState } from '../lib/state.mjs'

const TARGETS = ['aemeath', 'ningyao', 'yuechan']
const OUT = path.join(os.tmpdir(), 'dsh-feiyu-voice', 'audition')

const argv = process.argv.slice(2)
const probeOnly = argv.includes('--probe')
const picked = argv.filter((a) => !a.startsWith('--'))
const targets = picked.length ? picked : TARGETS

const apiKey = resolveApiKey('')
if (!apiKey) {
  console.error('没有 API key：设 BREEZE_API_KEY，或写 ~/.dsh/breeze.json 的 apiKey')
  process.exit(1)
}

fs.mkdirSync(OUT, { recursive: true })

const acc = await accountStatus({ apiKey })
console.log('账号：', JSON.stringify(acc))

const state = loadState()
state.clones = state.clones || {}
const report = []

for (const key of targets) {
  const def = VOICE_DEFS.find((v) => v.key === key)
  if (!def) {
    console.log(`跳过 ${key}：登记表里没有这个 key`)
    continue
  }
  if (state.clones[key] && !probeOnly) {
    console.log(`跳过 ${key}：已经有云端音色 ${state.clones[key]}（要重做先删掉这一项）`)
    continue
  }
  const ref = cloneRefFor(key)
  if (!ref) {
    report.push({ key, ok: false, error: '没有可用的参考音频' })
    console.log(`✗ ${key}：没有可用的参考音频`)
    continue
  }
  console.log(`\n── ${key}（${def.name}）参考音频：${ref}`)
  const t0 = Date.now()
  try {
    const prev = await createClonePreview(ref, {
      name: def.name,
      description: def.desc || '',
      apiKey,
    })
    const gid = prev.generated_voice_id || prev.generatedVoiceId
    const ms = Date.now() - t0
    console.log(`   预览 ${gid}（${(ms / 1000).toFixed(1)}s）`)
    if (!gid) {
      console.log('   ✗ 没拿到 generated_voice_id：' + JSON.stringify(prev).slice(0, 300))
      report.push({ key, ok: false, error: 'no generated_voice_id' })
      continue
    }
    // 试听样本落盘，主人可以直接听。
    let audition = ''
    try {
      const buf = await previewAudio(gid, { apiKey })
      audition = path.join(OUT, key + '-preview.mp3')
      fs.writeFileSync(audition, buf)
      console.log(`   试听样本：${audition}（${(buf.length / 1024).toFixed(0)}KB）`)
    } catch (e) {
      console.log('   试听样本取不到（不影响存）：' + ((e && e.message) || e))
    }
    if (probeOnly) {
      report.push({ key, ok: true, probed: true, generatedVoiceId: gid, audition })
      continue
    }
    const meta = def.clone || {}
    const saved = await savePreview(gid, {
      apiKey,
      voiceName: def.name,
      languageCode: 'zh',
      gender: meta.gender,
      age: meta.age,
      tone: meta.tone,
      description: def.desc || '',
      tags: ['dsh-feiyu-voice', key],
    })
    const vid = saved.voice_id || saved.voiceId
    console.log(`   已存成私有音色：${vid}`)
    state.clones[key] = vid
    saveState(state)
    report.push({ key, ok: true, voiceId: vid, audition })
  } catch (e) {
    console.log(`   ✗ 失败：${(e && e.message) || e}`)
    report.push({ key, ok: false, error: String((e && e.message) || e) })
  }
}

console.log('\n==== 结果 ====')
console.log(JSON.stringify(report, null, 2))
console.log('state.clones =', JSON.stringify(state.clones))
