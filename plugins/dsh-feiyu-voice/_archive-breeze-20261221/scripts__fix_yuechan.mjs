// 一次性：给月婵找一个「被检测成中文」的参考片段，存成云端音色。
import { createClonePreview, savePreview, resolveApiKey } from '../lib/breeze.js'
import { loadState, saveState } from '../lib/state.mjs'
import fs from 'node:fs'

const apiKey = resolveApiKey('')
const DIR = 'D:\\dsh-workspace\\_voice\\YueChan'
const cands = ['yc_ref_cand1.wav', 'yc_ref_cand2.wav', 'yc_ref_cand5.wav', 'yc_ref_cand9.wav', 'yc_ref_cand10.wav', 'yc_ref_final.wav']
  .map((f) => [f, `${DIR}\\${f}`])
  .filter(([, p]) => fs.existsSync(p))

for (const [name, ref] of cands) {
  console.log(`\n── ${name}`)
  try {
    const t0 = Date.now()
    const prev = await createClonePreview(ref, { name: '月婵（试）', description: '翻配·月婵 中文女声', apiKey })
    const gid = prev.generated_voice_id
    console.log(`   预览 ${gid}（${((Date.now() - t0) / 1000).toFixed(1)}s）`)
    try {
      const saved = await savePreview(gid, {
        apiKey, voiceName: '月婵', languageCode: 'zh',
        gender: 'female', age: 'young', tone: ['gentle', 'measured'],
        description: '翻配·月婵 中文女声（参考音频克隆）',
        tags: ['dsh-feiyu-voice', 'yuechan'],
      })
      const vid = saved.voice_id || saved.voiceId
      console.log(`   ✓ 存成 ${vid}（中文检测通过）`)
      const st = loadState()
      st.clones = { ...(st.clones || {}), yuechan: vid }
      saveState(st)
      console.log('clones =', JSON.stringify(st.clones))
      process.exit(0)
    } catch (e) {
      console.log(`   ✗ ${(e && e.message) || e}`)
    }
  } catch (e) {
    console.log(`   ✗ 预览失败：${(e && e.message) || e}`)
  }
}
console.log('\n所有候选都没过中文检测。')
process.exit(1)
