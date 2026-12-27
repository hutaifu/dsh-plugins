import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const ps1 = 'D:\\dsh-workspace\\dsh-feiyu-voice\\mci_51.ps1'
const files = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('feiyu-test-') && f.endsWith('.mp3'))
const file = path.join(os.tmpdir(), files.sort().pop())
console.log('mp3:', file)

function run(label, args) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    const child = spawn('powershell.exe', args, { windowsHide: true })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { err += d })
    const timer = setTimeout(() => { console.log(label, 'TIMEOUT 20s'); try { child.kill() } catch {} ; resolve() }, 20000)
    child.on('close', (code) => {
      clearTimeout(timer)
      console.log(label, 'close', code, 'in', Date.now() - t0, 'ms | out:', out.trim().slice(0, 200), '| err:', err.trim().slice(0, 200))
      resolve()
    })
  })
}

await run('A no -NonInteractive', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, file])
await run('B with -NonInteractive', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1, file])
process.exit(0)
