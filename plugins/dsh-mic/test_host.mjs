// test_host.mjs —— dsh-mic 的 host 半侧自测。
//
// ★ 这不是「跑一遍没报错就算过」。三道尺子，都要能响：
//   1. 开关 ON  → mic.py 进程真的起来了（去进程表看，不信返回值）
//   2. 开关 OFF → 那个进程真的没了（同样去进程表看）
//   3. 把 python 路径指到一个不存在的程序 → **必须**回答 ok:false 且 on 被拨回 false
//      （这条是反向测试：它不响，就说明尺子只会给你绿灯）
//
// 用法：node test_host.mjs
//   环境变量 DSH_HOME 指到临时目录，别碰真状态。

import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execSync } from 'node:child_process'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mic-test-'))
process.env.DSH_HOME = tmp

const { apply } = await import('./index.mjs')

// ---- 假 ctx：只提供 host 半侧真正用到的那几样 ----
let handler = null
const ctx = {
  effect: () => {},
  inject: (_deps, cb) => cb({ webServer: { register: (r) => { handler = r.handler } } }),
  webServer: { register: (r) => { handler = r.handler } },
}

apply(ctx, {})
assert.ok(handler, 'webServer 路由没注册上')

/** 按真实 HTTP 形状调一次路由，返回解析后的 JSON。 */
function call(method, sub, body) {
  return new Promise((resolve, reject) => {
    const raw = body === undefined ? '' : JSON.stringify(body)
    const req = {
      method,
      url: '/mic' + sub,
      on: (ev, cb) => {
        if (ev === 'data' && raw) cb(Buffer.from(raw, 'utf8'))
        if (ev === 'end') cb()
      },
    }
    let out = ''
    const res = {
      statusCode: 200,
      setHeader: () => {},
      end: (s) => {
        out = s || ''
        try { resolve(JSON.parse(out)) } catch (e) { reject(new Error('非 JSON：' + out)) }
      },
    }
    Promise.resolve(handler(req, res)).catch(reject)
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 去进程表里找「正在跑 mic.py」的真身。不信任何内部变量。
 *
 * ★ 这里踩过一次「尺子把自己算进去」：查询串本身包含 `dsh-mic` 和 `mic.py`，
 *   于是 powershell 进程也匹配上了自己 —— 关掉后报「还剩 2 个」，
 *   看起来像泄漏，其实是量具在量自己。
 *   修法两条一起上：**只认 python 进程名**，并且把查询串拆开拼（不让它整体出现在命令行里）。
 */
function findMicProcs() {
  const needles = ['dsh-' + 'mic', 'mic' + '.py']
  const filter = needles.map((n) => `$_.CommandLine -like '*${n}*'`).join(' -and ')
  const r = execSync(
    `powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name='pythonw.exe' or Name='python.exe'\\" | Where-Object { ${filter} } | Select-Object -ExpandProperty ProcessId"`,
    { encoding: 'utf8', windowsHide: true },
  )
  return r.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
}

let pass = 0
function ok(name) { pass += 1; console.log('  ✓ ' + name) }

console.log('临时 DSH_HOME =', tmp)

// ---- 0. 初始状态 ----
{
  const s = await call('GET', '/state')
  assert.equal(s.ok, true, 'GET /state 应该 ok')
  assert.equal(s.on, false, '初始应该是关的')
  assert.equal(s.running, false, '初始不该有进程')
  ok('初始状态：关、没进程')
}

// ---- 1. 开关 ON ----
{
  const s = await call('POST', '/state', { on: true })
  console.log('  起进程返回:', JSON.stringify({ ok: s.ok, on: s.on, running: s.running, pid: s.pid, error: s.error }))
  assert.equal(s.on, true, 'on 应该是 true')
  assert.equal(s.running, true, 'running 应该是 true')
  assert.ok(s.pid > 0, '应该拿到 pid')
  await sleep(1500)
  const procs = findMicProcs()
  console.log('  进程表里的 mic.py:', procs)
  assert.ok(procs.length >= 1, '进程表里应该真的有 mic.py 在跑')
  ok('ON → mic.py 真的起来了（进程表确认）')
}

// ---- 2. 开关 OFF ----
{
  const s = await call('POST', '/state', { on: false })
  assert.equal(s.on, false, 'on 应该是 false')
  assert.equal(s.running, false, 'running 应该是 false')
  await sleep(1200)
  const procs = findMicProcs()
  console.log('  关掉后进程表:', procs)
  assert.equal(procs.length, 0, '关掉后不该还有 mic.py')
  ok('OFF → 进程真的没了（进程表确认）')
}

// ---- 3. 反向测试：起不来时必须说 ok:false，且开关拨回去 ----
{
  // ★ 不能用一个「不存在的路径」来测 —— `findPython` 有后备逻辑：
  //   找不到就退到 venv 里的 python，于是照样能起来。那样测到的是**后备**，
  //   不是「起不来」。要测起不来，得给一个**存在但不能执行**的文件。
  const fake = path.join(tmp, 'not-a-python.txt')
  fs.writeFileSync(fake, 'this is not a program\n', 'utf8')

  await call('POST', '/state', { on: false })
  apply(ctx, { python: fake })

  const s = await call('POST', '/state', { on: true })
  console.log('  坏 python 返回:', JSON.stringify({ ok: s.ok, on: s.on, running: s.running, error: s.error }))
  assert.equal(s.ok, false, '★ 起不来时必须 ok:false（反向测试）')
  assert.equal(s.on, false, '★ 起不来时开关必须拨回 false，不许显示 ON')
  assert.ok(s.error && s.error.length > 0, '★ 应该带上原因')
  ok('起不来的 python → ok:false 且 on 拨回（尺子会响）')
}

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n全部通过：${pass} 项`)
