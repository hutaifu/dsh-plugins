import {readFile} from 'node:fs/promises'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
const run = promisify(execFile)
let pending, lastReady = 0
export async function warmLocal(dir, launch = run) {
  const c = JSON.parse((await readFile(join(dir,'config.json'),'utf8')).replace(/^\uFEFF/,''))
  if (c.provider !== 'ollama' || c.endpoint !== 'http://127.0.0.1:11434/api/embed' || c.model !== 'bge-m3' || c.enabled === false) return
  if (pending) return pending
  if (Date.now() - lastReady < 60000) return
  const exe = join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
  const script = fileURLToPath(new URL('./ensure-vector.ps1',import.meta.url))
  pending = launch(exe,['-NoProfile','-NonInteractive','-File',script],{windowsHide:true,timeout:60000})
    .then(({stdout}) => {
      const result = JSON.parse(stdout.trim())
      if (!result.ready) throw Error('probe not ready')
      lastReady = Date.now()
      return result
    }).finally(() => { pending = undefined })
  return pending
}
