// 验证录到的 seg-*.wav 里真的有语音能量（不是静音）。
// 这是「尺子要验」：光看文件存在不算数 —— 静音段也会落文件。
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const dir = path.join(os.homedir(), '.dsh', 'see-now', 'audio')
const py = 'C:\\Users\\NINGMEI\\.video-watch\\venv\\Scripts\\python.exe'

const files = fs.readdirSync(dir).filter(f => f.startsWith('seg-') && f.endsWith('.wav'))
  .map(f => path.join(dir, f))
  .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
console.log(`seg wav files: ${files.length}`)

const script = `
import sys, wave, numpy as np
out = []
for p in sys.argv[1:]:
    with wave.open(p, 'rb') as w:
        n = w.getnframes(); sr = w.getframerate(); ch = w.getnchannels()
        raw = w.readframes(n)
    a = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if ch > 1: a = a.reshape(-1, ch)[:, 0]
    rms = float(np.sqrt(np.mean(a**2)))
    db = 20*np.log10(rms+1e-12)
    out.append((p.split('\\\\')[-1], sr, ch, len(a)/sr, db, float(np.max(np.abs(a)))))
for o in out:
    print(f"{o[0]}  sr={o[1]} ch={o[2]} dur={o[3]:.2f}s rms_dB={o[4]:.1f} peak={o[5]:.3f}")
`

const tmp = 'D:/dsh-workspace/tmp-wavstat.py'
fs.writeFileSync(tmp, script, 'utf8')
try {
  const stdout = execFileSync(py, [tmp, ...files], { encoding: 'utf8' })
  process.stdout.write(stdout)
  // Verdict: at least one segment must be clearly audible (> -40 dBFS).
  const lines = stdout.trim().split('\n').filter(Boolean)
  const audible = lines.filter(l => {
    const m = /rms_dB=(-?[\d.]+)/.exec(l)
    return m && Number(m[1]) > -40
  })
  console.log(`\n=== 判定 ===`)
  console.log(`共 ${lines.length} 段，其中 ${audible.length} 段有可听音量 (rms > -40 dBFS)`)
  console.log(audible.length > 0 ? 'PASS  录音里确实有声音' : 'FAIL  全是静音')
  process.exit(audible.length > 0 ? 0 : 1)
} finally {
  fs.rmSync(tmp, { force: true })
}
