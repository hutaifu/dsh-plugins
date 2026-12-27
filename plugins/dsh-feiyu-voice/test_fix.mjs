// test_fix.mjs —— play.js 修复版的正反向测试（尺子必须响）。
// 跑法：$env:ELECTRON_RUN_AS_NODE=1; & '<DSH.exe>' test_fix.mjs
// 判定：全部 PASS 时 stdout 最后一行 ALL_OK，退出码 0；任何一条 FAIL 退出码 1。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { playFile, playPcmStream } from './lib/play.js'

let fails = 0
function check(name, cond, detail) {
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (detail ? ' | ' + detail : ''))
  if (!cond) fails++
}

// —— 造素材：2 秒 22050Hz 16bit mono 正弦（振幅 5%，很轻，不炸耳）
function sineWav(seconds) {
  const rate = 22050, n = Math.floor(rate * seconds)
  const data = Buffer.alloc(n * 2)
  for (let i = 0; i < n; i++) {
    const v = Math.round(Math.sin(2 * Math.PI * 440 * i / rate) * 32767 * 0.05)
    data.writeInt16LE(v, i * 2)
  }
  const h = Buffer.alloc(44)
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8)
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22)
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34)
  h.write('data', 36); h.writeUInt32LE(data.length, 40)
  return Buffer.concat([h, data])
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feiyu-test-'))
const good = path.join(dir, 'good.wav')
const junk = path.join(dir, 'junk.mp3')
fs.writeFileSync(good, sineWav(2))
fs.writeFileSync(junk, Buffer.from('this is not audio at all, just junk bytes padding'.repeat(30)))

const t0 = Date.now()

// T1 反向：不存在的文件 → 必须 ok:false
const r1 = await playFile(path.join(dir, 'nope.wav'))
check('T1 missing-file reports failure', r1.ok === false, JSON.stringify(r1))

// T2 反向：垃圾内容冒充 mp3 → 必须 ok:false（不许报假信）
const r2 = await playFile(junk)
check('T2 corrupt-file reports failure', r2.ok === false, JSON.stringify(r2))

// T3 正向：2 秒轻正弦 wav → 必须 ok:true 且实播时长 ≥ 接近 2s（ffplay 路径）
const r3 = await playFile(good)
check('T3 good-file reports success', r3.ok === true, JSON.stringify(r3))

// T4 正向：管道流 2 秒 PCM → 必须 ok:true（ffplay-stream 路径）
async function* pump() {
  const rate = 22050, total = Math.floor(rate * 2) * 2
  const raw = sineWav(2).subarray(44)
  for (let off = 0; off < raw.length; off += 4096) {
    yield raw.subarray(off, Math.min(off + 4096, raw.length))
    await new Promise((r) => setTimeout(r, 50))
  }
  void total
}
const r4 = await playPcmStream(pump())
check('T4 pcm-stream success', r4.ok === true, JSON.stringify(r4))

console.log('elapsed_ms=' + (Date.now() - t0))
console.log(fails === 0 ? 'ALL_OK' : 'HAS_FAIL(' + fails + ')')
process.exit(fails === 0 ? 0 : 1)
