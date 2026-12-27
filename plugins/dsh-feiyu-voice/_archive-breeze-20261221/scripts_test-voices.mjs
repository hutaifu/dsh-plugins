// scripts/test-voices.mjs —— 每个音色都真的合成一句，听声音之前先看字节和时长。
//
//   node scripts/test-voices.mjs            # 合成到临时目录，不播
//   node scripts/test-voices.mjs --play     # 合成完按顺序放出来
//
// 这条路跟插件里走的是同一套代码（lib/breeze.js + lib/voices.mjs + lib/state.mjs），
// 所以它过了，重启 DSH 之后 say 也就能出声。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { synthesizeBreeze, resolveApiKey } from '../lib/breeze.js'
import { VOICE_DEFS, resolveVoice } from '../lib/voices.mjs'
import { loadState } from '../lib/state.mjs'
import { findFfplay, playFile } from '../lib/play.js'

const SENTENCE = '主人，我是大肥鱼。这一声是从云端过来的，不是本机那台小机器熬出来的。'
const OUT = path.join(os.tmpdir(), 'dsh-feiyu-voice', 'selftest')
fs.mkdirSync(OUT, { recursive: true })

const doPlay = process.argv.includes('--play')
const state = loadState()
const apiKey = resolveApiKey('')
if (!apiKey) {
  console.error('没有 API key')
  process.exit(1)
}

const probe = findFfplay()
const ffprobe = probe ? path.join(path.dirname(probe), 'ffprobe.exe') : null

const rows = []
for (const def of VOICE_DEFS) {
  const r = resolveVoice(def.key, state)
  if (!r.breezeId) {
    rows.push({ key: def.key, name: def.name, via: r.localKey ? 'local' : 'edge', note: '不在云端，跳过' })
    continue
  }
  const t0 = Date.now()
  try {
    const a = await synthesizeBreeze(SENTENCE, { apiKey, voiceId: r.breezeId })
    const file = path.join(OUT, def.key + '.mp3')
    fs.writeFileSync(file, a.audio)
    let dur = ''
    if (ffprobe && fs.existsSync(ffprobe)) {
      const p = spawnSync(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' })
      dur = (p.stdout || '').trim()
    }
    rows.push({
      key: def.key,
      name: def.name,
      voiceId: r.breezeId,
      cloned: !!(state.clones && state.clones[def.key]),
      ms: Date.now() - t0,
      kb: Math.round(a.audio.length / 1024),
      sec: dur,
      file,
    })
    if (doPlay) await playFile(file)
  } catch (e) {
    rows.push({ key: def.key, name: def.name, voiceId: r.breezeId, error: String((e && e.message) || e) })
  }
}

console.table(rows)
