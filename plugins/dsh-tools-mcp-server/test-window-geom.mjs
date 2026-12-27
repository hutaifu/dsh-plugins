// Verify window geometry persistence.
//
// Chain of events under test (all scheduled via root.after so the Tk event
// loop actually runs -- time.sleep() does NOT run the loop, which makes
// after-callbacks and geometry() requests never execute).
//
//   open -> wait for intro animation -> drag -> save -> minimize(withdraw)
//        -> restore(deiconify) -> check position
//
// The Python probe stubs out `mss` (only needed for screen capture, not for
// geometry) and prints one JSON object per step so the JS side can check
// every field, including errors that the code under test swallows.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const dir = path.join(os.homedir(), '.dsh', 'profiles', 'desktop', 'node_modules',
  'dsh-see-now', 'examples', 'floating-chat')
const py = process.env.DSH_TEST_PYTHON ?? 'python.exe'
const TARGET = 1234

const PY = [
  'import sys, time, json, os, types',
  "sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))",
  '_fake = types.ModuleType("mss")',
  'class _FakeMSS:',
  '    def __enter__(self): return self',
  '    def __exit__(self, *a): return False',
  '    def grab(self, *a, **k): raise RuntimeError("stub")',
  '_fake.mss = _FakeMSS',
  '_fake.MSS = _FakeMSS',
  'sys.modules["mss"] = _fake',
  'import window as W',
  `TARGET = ${TARGET}`,
  'w = W.LiveGlass()',
  'steps = []',
  'def say(stage, **kw):',
  '    steps.append(dict(stage=stage, **kw))',
  'def s0():',
  '    say("initial", x=w.root.winfo_x(), y=w.root.winfo_y())',
  '    w.root.after(1200, s1)',
  'def s1():',
  '    w.root.geometry(f"+{TARGET}+{TARGET}")',
  '    w.root.after(400, s2)',
  'def s2():',
  '    say("dragged", x=w.root.winfo_x(), y=w.root.winfo_y())',
  '    w._release(type("E", (), {"x": 0, "x_root": 0})())',
  '    w.root.after(300, s3)',
  'def s3():',
  '    say("saved", x=w._x, y=w._y)',
  '    # Real path only: no manual withdraw / no manual tray.show.',
  '    # (doing them by hand desyncs the tray state and _minimize then bails out.)',
  '    w._minimize()',
  '    w.root.after(500, s4)',
  'def s4():',
  '    say("minimized", hidden=w._hidden, mapped=w.root.winfo_ismapped())',
  '    w._restore()',
  '    w.root.after(800, s5)',
  'def s5():',
  '    x2, y2 = w.root.winfo_x(), w.root.winfo_y()',
  '    ok = abs(x2 - TARGET) <= 4 and abs(y2 - TARGET) <= 4',
  '    say("verdict", ok=ok, expected=[TARGET, TARGET], actual=[x2, y2])',
  '    for st in steps:',
  '        print(json.dumps(st), flush=True)',
  '    try:',
  '        w._close()',
  '    except Exception:',
  '        pass',
  'w.root.after(100, s0)',
  'w.root.mainloop()',
  '',
].join('\n')

const probe = path.join(dir, '_probe_geom.py')
fs.writeFileSync(probe, PY, 'utf8')

const child = spawn(py, [probe], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false })
let out = ''
child.stdout.on('data', d => { out += d.toString() })
child.stderr.on('data', d => { out += `[ERR] ${d.toString()}` })
child.on('exit', () => {
  const recs = []
  for (const l of out.split('\n')) {
    const t = l.trim()
    if (t.startsWith('{')) {
      try { recs.push(JSON.parse(t)) } catch { /* not ours */ }
    }
    else if (t !== '' && !t.startsWith('[ERR]')) console.log(t)
  }
  const by = {}
  for (const r of recs) by[r.stage] = r
  for (const r of recs) console.log(`${r.stage}: ${JSON.stringify(r)}`)

  // Verdicts -- each one names how many objects it touched.
  const checks = []
  const v = by.verdict
  checks.push(['dragged to target', by.dragged?.x === TARGET && by.dragged?.y === TARGET])
  checks.push(['saved to disk (_x/_y)', by.saved?.x === TARGET && by.saved?.y === TARGET])
  checks.push(['_minimize really hides (hidden=true)', by.minimized?.hidden === true])
  checks.push(['_minimize hides the window (mapped=0)', by.minimized?.mapped === 0])
  checks.push(['restored position == target', v?.ok === true])

  console.log('\n=== checks ===')
  let pass = 0
  for (const [name, ok] of checks) {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
    if (ok) pass++
  }
  console.log(`\n${pass}/${checks.length} 通过`)
  process.exit(pass === checks.length ? 0 : 1)
})
