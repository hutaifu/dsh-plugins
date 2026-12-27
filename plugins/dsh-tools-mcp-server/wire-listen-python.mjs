// 把 see-now 的听声音能力接上：写 ~/.dsh/see-window.json 的 listenPython。
//
// 为什么是这个键：src/listen.js 的 findListenPython() 顺序是
//   DSH_SEE_PYTHON → cfg.listenPython → cfg.python → DSH_FLOAT_PYTHON → PATH 上的 python.exe
// `python` 这个键已经被 window.py 占着（跑窗口的那个解释器），它**没有** pyaudiowpatch。
// 所以单独加 listenPython 键，指向装了 pyaudiowpatch 的那个。
//
// 反向测试：写完必须真的能被 findListenPython() 选中（它会 import 检查）。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'

const PY = 'C:\\Users\\NINGMEI\\.video-watch\\venv\\Scripts\\python.exe'
const cfgPath = path.join(os.homedir(), '.dsh', 'see-window.json')

let cfg = {}
try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) || {} } catch { cfg = {} }
cfg.listenPython = PY
fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8')
console.log('written', cfgPath)
console.log(JSON.stringify(cfg, null, 2))

// Reverse test: does the plugin's own resolver pick this python?
const src = path.join(os.homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-see-now', 'src', 'listen.js')
const mod = await import(pathToFileURL(src).href)
const picked = mod.findListenPython({ env: process.env })
console.log('findListenPython picked:', picked)
console.log(picked === PY ? 'PASS  插件会选中这个解释器' : `FAIL  插件选的是 ${picked}`)
process.exit(picked === PY ? 0 : 1)
