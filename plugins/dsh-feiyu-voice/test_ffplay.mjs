// 单测 playPcmStream：喂本地已知 PCM，抓 ffplay stderr
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { findFfplay } from './lib/play.js'

const ff = findFfplay()
console.log('ffplay:', ff)
// 造 2 秒 440Hz 正弦 PCM
const sr = 22050, n = sr * 2
const pcm = Buffer.alloc(n * 2)
for (let i = 0; i < n; i++) pcm.writeInt16LE(Math.round(12000 * Math.sin(2 * Math.PI * 440 * i / sr)), i * 2)

const child = spawn(ff, ['-nodisp', '-autoexit', '-f', 's16le', '-ar', '22050', '-ac', '1', '-i', 'pipe:0'], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true })
let err = ''
child.stderr.on('data', (d) => { err += d })
child.on('close', (code) => {
  console.log('exit', code)
  console.log('stderr:\n' + err.slice(-1500))
})
child.stdin.write(pcm)
child.stdin.end()
setTimeout(() => { try { child.kill() } catch {} }, 15000)
