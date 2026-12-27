// test-play-xproc.mjs —— 跨进程验证：两个**独立 node 进程**同时调 playFile，必须串行。
//
// 为什么单独做这一条：同进程测试靠的是模块级 Promise 链；
// 而 NTR 调 see-now 很可能是**不同进程**，那时唯一起作用的就是 play.lock 文件锁。
// 不验这一条，就等于没验真实现场。

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const playJs = path.join(here, 'lib', 'play.js')

// 造一段 1 秒静音 wav
const ffmpeg = (() => {
  const root = path.join(os.homedir(), '.video-watch', 'tools')
  try {
    const d = fs.readdirSync(root).filter((x) => x.startsWith('ffmpeg-')).sort().reverse()[0]
    return d ? path.join(root, d, 'bin', 'ffmpeg.exe') : null
  } catch { return null }
})()
if (!ffmpeg) { console.error('没有 ffmpeg，跳过'); process.exit(2) }

const wav = path.join(here, '_xproc.wav')
const r = spawnSync(ffmpeg, ['-y', '-f', 'lavfi', '-i', 'anullsrc=r=22050:cl=mono', '-t', '1', wav], { windowsHide: true })
if (!fs.existsSync(wav)) { console.error('造 wav 失败'); process.exit(2) }

/** 起一个独立进程，播一次，回报耗时与结果。 */
function playInSubprocess() {
  const code = `
    const t0 = Date.now();
    const { playFile } = await import(${JSON.stringify(new URL('file://' + playJs).href)});
    const r = await playFile(${JSON.stringify(wav)});
    console.log(JSON.stringify({ ms: Date.now() - t0, ok: r.ok, detail: r.detail }));
  `
  return new Promise((resolve) => {
    const t0 = Date.now()
    const p = spawn(process.execPath, ['--input-type=module', '-e', code], {
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    })
    let out = ''
    let err = ''
    p.stdout.on('data', (d) => { out += d })
    p.stderr.on('data', (d) => { err += d })
    p.on('close', (c) => resolve({ code: c, out: out.trim(), err: err.slice(0, 300), wall: Date.now() - t0 }))
  })
}

// 先量单进程单次
const single = await playInSubprocess()
console.log('  单进程单次：', single.out || single.err)
const singleMs = JSON.parse(single.out || '{}').ms ?? 0

// 两个独立进程并发
const t0 = Date.now()
const both = await Promise.all([playInSubprocess(), playInSubprocess()])
const total = Date.now() - t0
for (const [i, b] of both.entries()) {
  console.log(`  进程${i + 1}：${b.out || b.err}`)
}
const okCount = both.filter((b) => { try { return JSON.parse(b.out).ok } catch { return false } }).length
console.log(`  单次 ${singleMs}ms；两进程并发总耗时 ${total}ms`)

fs.rmSync(wav, { force: true })

if (okCount !== 2) { console.error(`✗ 只有 ${okCount}/2 个进程播放成功`); process.exit(1) }
// 串行的话总时长 ≈ 2×单次；若 ≈1× 说明两个进程同时播了（叠音）
if (total < singleMs * 1.5) {
  console.error(`✗ 两进程疑似同时播放（${total}ms 应 ≈${singleMs * 2}ms）—— 文件锁没生效`)
  process.exit(1)
}
console.log('  ✓ 两个独立进程串行播放，文件锁跨进程生效')
console.log('\n跨进程验证通过')
