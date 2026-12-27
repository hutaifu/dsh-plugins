// 播放验证：playFile 到底是不是「真出声了」。
//
// ★ 判据（11-02 那次教训的核心）：不许信 exit code。
//   真正的判据是**时长对照**：ffprobe 解出的音频时长 vs ffplay 实际耗时。
//   两者差太多 = 播放器没真播（提前退出 / 音频设备没开）。
//   lib/play.js:80 已经写好了这条判据（short = ms < dur*1000 - 2500）。
//
// 这把尺子有反向测试：坏文件必须被哨兵拦下（不能 exit 0 就报成功）。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { playFile, findFfplay } from '../lib/play.js'

const results = []
const ok = (name, pass, detail) => {
  results.push({ name, pass, detail })
  console.log(`${pass ? '✅' : '❌'} ${name} — ${detail}`)
}

// 找 ffprobe 拿时长
const ffplay = findFfplay()
if (!ffplay) { console.log('❌ 没有 ffplay'); process.exit(1) }
const probe = ffplay.replace('ffplay.exe', 'ffprobe.exe')
const { spawnSync } = await import('node:child_process')
function durOf(file) {
  const r = spawnSync(probe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' })
  const d = parseFloat((r.stdout || '').trim())
  return Number.isFinite(d) && d > 0 ? d : null
}

// T1：真文件 → 必须真播（时长对照）
const file = process.argv[2] || path.join(os.tmpdir(), 'e2e-ningyao.wav')
if (!fs.existsSync(file)) { console.log('❌ 文件不存在：' + file); process.exit(1) }
const dur = durOf(file)
const t0 = Date.now()
const r = await playFile(file)
const ms = Date.now() - t0
console.log(`   ffprobe 时长=${dur}s  实际播放=${ms}ms  playFile→${JSON.stringify(r)}`)
ok('T1 好文件：playFile 报成功', r.ok === true, `detail=${r.detail}`)
ok('T2 实际耗时 ≈ 音频时长（真播了，不是秒退）',
  dur !== null && ms >= dur * 1000 - 2500 && ms < dur * 1000 + 8000,
  `dur=${dur}s ms=${ms}ms 差=${dur ? Math.round(ms - dur * 1000) : '?'}ms`)

// 反向 T3：坏文件必须报错
const junk = path.join(os.tmpdir(), 'junk-' + Date.now() + '.mp3')
fs.writeFileSync(junk, Buffer.from('this is not audio at all, just text pretending to be mp3'))
const r3 = await playFile(junk)
ok('反向 T3 垃圾文件必须报错', r3.ok === false, `ok=${r3.ok} detail=${r3.detail}`)
try { fs.unlinkSync(junk) } catch { /* 无所谓 */ }

// 反向 T4：不存在的文件必须报错
const r4 = await playFile(path.join(os.tmpdir(), 'no-such-file-' + Date.now() + '.wav'))
ok('反向 T4 不存在的文件必须报错', r4.ok === false, `ok=${r4.ok} detail=${r4.detail}`)

const failed = results.filter((r) => !r.pass)
console.log(`\n${failed.length === 0 ? '✅ 全部通过' : '❌ 失败 ' + failed.length + ' 条'}（共 ${results.length} 条）`)
process.exit(failed.length === 0 ? 0 : 1)
