// test-play-serial.mjs —— 端到端验 playFile：两个并发调用必须串行（不叠音）。
// 用一段静音 wav 当素材：真正走到 ffplay，只验时序，不扰民。

import assert from 'node:assert'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { playFile } from './lib/play.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const wav = path.join(here, '_t.silent.wav')

// ★ 素材自己造，不依赖上一次跑留下的文件（2026-11-27 踩过：手工删了 wav，这个测试就假失败）。
if (!fs.existsSync(wav)) {
  const root = path.join(os.homedir(), '.video-watch', 'tools')
  let ffmpeg = null
  try {
    const d = fs.readdirSync(root).filter((x) => x.startsWith('ffmpeg-')).sort().reverse()[0]
    if (d) ffmpeg = path.join(root, d, 'bin', 'ffmpeg.exe')
  } catch { /* 没装 */ }
  assert.ok(ffmpeg, '找不到 ffmpeg，无法造测试音频')
  spawnSync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'anullsrc=r=22050:cl=mono', '-t', '0.6', wav], { windowsHide: true })
  assert.ok(fs.existsSync(wav), '造测试音频失败')
}

// 先单独量一次单次播放的时长
const s0 = Date.now()
const single = await playFile(wav)
const oneMs = Date.now() - s0
assert.equal(single.ok, true, '单次播放应成功，实际：' + JSON.stringify(single))
console.log(`  ✓ 单次 playFile 正常返回 ok（${single.detail}，${oneMs}ms）`)

// 两个并发：串行的话总时长 ≈ 2× 单次，重叠的话 ≈ 1×
const t0 = Date.now()
const [a, b] = await Promise.all([playFile(wav), playFile(wav)])
const total = Date.now() - t0
assert.equal(a.ok, true)
assert.equal(b.ok, true)

console.log(`  · 两次并发总耗时 ${total}ms；单次 ${oneMs}ms`)
assert.ok(total >= oneMs * 1.5, `并发应被串行化（总时长 ≈2×单次），实际 ${total}ms vs 单次 ${oneMs}ms，疑似叠播`)
console.log('  ✓ 两个并发 playFile 串行执行，没有同时起两个播放器（不叠音）')

console.log('\nplay.js 串行化验证通过')
