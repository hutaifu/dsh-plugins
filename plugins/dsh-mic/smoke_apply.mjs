// smoke_apply.mjs —— 用桩 ctx 真正跑一遍 apply()，证明新代码不是"看着对"。
//
// 为什么要有这个：插件管理器点开关只会重新注入配置，**不会重新 import 模块**
// （ESM 按 URL 缓存）。所以「改了文件」和「宿主里跑的是新代码」是两件事。
// 这个脚本直接 import 真模块、调真 apply，能在不重启 DSH 的前提下抓到
// 语法/导入/作用域错误 —— 也就排掉了「改完一重启才崩」这一类。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// ★ 先把 DSH_HOME 指到临时目录：不然 apply 会去动真实的 state.json 和 chat.jsonl。
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mic-smoke-'))
process.env.DSH_HOME = tmpHome
fs.mkdirSync(path.join(tmpHome, 'see-now'), { recursive: true })

let pass = 0
let fail = 0
const failures = []
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ok   ${name}`) }
  else { fail++; failures.push(`${name}${detail ? ' — ' + detail : ''}`); console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`) }
}

const mod = await import('./index.mjs')
ok('[1] index.mjs 能 import', typeof mod.apply === 'function')
ok('[2] inject 含 sessionController', Array.isArray(mod.inject) && mod.inject.includes('sessionController'),
  JSON.stringify(mod.inject))
ok('[3] inject 含 webServer', mod.inject.includes('webServer'), JSON.stringify(mod.inject))

// 桩 ctx：只实现 apply 用到的那几样
const routes = []
let effectCleanups = []
const ctx = {
  webServer: { register(r) { routes.push(r) } },
  sessions: { async flush() { return true } },
  sessionController: {
    async list() { return { items: [{ sessionId: 'smoke-sess', updatedAt: Date.now() }] } },
    async resolveAgent() {
      return { agent: { session: {}, steer() {}, followup() {} } }
    },
  },
  get(k) { return this[k] ?? null },
  effect(fn) {
    const c = fn()
    if (typeof c === 'function') effectCleanups.push(c)
  },
  inject(deps, fn) { try { fn(ctx) } catch (e) { ok('[!] inject 回调抛了', false, String(e)) } },
  logger: { info() {}, warn() {}, error() {} },
}

let applyThrew = null
try {
  mod.apply(ctx, { python: 'x', autoStart: false })
} catch (e) {
  applyThrew = e
}
ok('[4] apply() 不抛', applyThrew === null, String(applyThrew))

await new Promise((r) => setTimeout(r, 300))

ok('[5] 注册了 /mic 路由', routes.some((r) => r.path === '/mic'), `实际 ${routes.map((r) => r.path).join(',')}`)

// ★ 从路由里真取一次快照，确认 wake 字段在
let snap = null
let body = ''
await new Promise((resolve) => {
  const r = routes.find((x) => x.path === '/mic')
  if (!r) return resolve()
  const req = {
    method: 'GET', url: '/mic/state',
    on() {}, // 请求体用不着
  }
  const res = {
    statusCode: 0,
    setHeader() {},
    end(s) { body = s; resolve() },
  }
  Promise.resolve(r.handler(req, res)).catch(() => resolve())
})
try { snap = JSON.parse(body || '{}') } catch { snap = {} }

ok('[6] /mic/state 200 且 ok:true', snap.ok === true, body.slice(0, 120))
ok('[7] 快照里带 wake 字段', !!snap.wake, JSON.stringify(Object.keys(snap)))
ok('[8] wake.tail 指向 chat.jsonl',
  typeof snap.wake?.tail?.file === 'string' && snap.wake.tail.file.endsWith('chat.jsonl'),
  String(snap.wake?.tail?.file))
ok('[9] wake.tail 有 offset 数字', typeof snap.wake?.tail?.offset === 'number', String(snap.wake?.tail?.offset))

// ★ 反向：把 see-now/chat.jsonl 写进一句 mic，尾巴该把它投出去（用桩会话）
const chatFile = path.join(tmpHome, 'see-now', 'chat.jsonl')
// 尾巴已在 apply 时 prime 到当前末尾，所以新写的一定算"新行"
fs.appendFileSync(chatFile, JSON.stringify({ role: 'user', text: '', at: 1, source: 'mic' }) + '\n', 'utf8')
await new Promise((r) => setTimeout(r, 700))

// 空文本不该被投（onEntry 里 text 为空直接 return）—— 这里看 lastWake 还是 null
let snap2 = {}
await new Promise((resolve) => {
  const r = routes.find((x) => x.path === '/mic')
  const req = { method: 'GET', url: '/mic/state', on() {} }
  const res = { statusCode: 0, setHeader() {}, end(s) { try { snap2 = JSON.parse(s) } catch { snap2 = {} } resolve() } }
  Promise.resolve(r.handler(req, res)).catch(() => resolve())
})
ok('[10] 反向：空文本不被投递（lastWake 仍为 null）',
  snap2.wake?.last === null || snap2.wake?.last === undefined, JSON.stringify(snap2.wake?.last))

// 现在写一句真的
fs.appendFileSync(chatFile, JSON.stringify({ role: 'user', text: '冒烟测试这一句', at: 2, source: 'mic' }) + '\n', 'utf8')
await new Promise((r) => setTimeout(r, 900))

let snap3 = {}
await new Promise((resolve) => {
  const r = routes.find((x) => x.path === '/mic')
  const req = { method: 'GET', url: '/mic/state', on() {} }
  const res = { statusCode: 0, setHeader() {}, end(s) { try { snap3 = JSON.parse(s) } catch { snap3 = {} } resolve() } };
  Promise.resolve(r.handler(req, res)).catch(() => resolve())
})
ok('[11] 真句子被投递了', snap3.wake?.last?.ok === true, JSON.stringify(snap3.wake?.last))
ok('[12] 投给了 smoke-sess', snap3.wake?.last?.sessionId === 'smoke-sess', String(snap3.wake?.last?.sessionId))
ok('[13] 走的是 steer', snap3.wake?.last?.via === 'steer', String(snap3.wake?.last?.via))

// 清理
for (const c of effectCleanups) { try { c() } catch { /* 无所谓 */ } }
try { fs.rmSync(tmpHome, { recursive: true, force: true }) } catch { /* 无所谓 */ }

console.log(`\n结果：${pass} 过 / ${fail} 不过`)
if (fail) { console.log('失败项：'); for (const f of failures) console.log('  - ' + f); process.exit(1) }
