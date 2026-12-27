// 直接问那个 Edge 页面：textarea 在不在？登录页了吗？有哪些输入框？
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const PORT = 9333
const info = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json()
const ws = new WebSocket(info.webSocketDebuggerUrl)
let id = 0
const pending = new Map()
ws.onmessage = (e) => {
  const m = JSON.parse(e.data)
  if (m.id !== undefined && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
}
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws fail')) })

const send = (method, params, sessionId) => new Promise((res) => {
  const i = ++id
  pending.set(i, res)
  ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }))
})

const tabs = await send('Target.getTargets')
const page = (tabs.result?.targetInfos ?? []).find(t => t.type === 'page' && t.url.includes('huaweicloud'))
if (page === undefined) { console.log('NO huaweicloud page'); process.exit(1) }
console.log(`page: ${page.title} | ${page.url}`)

const att = await send('Target.attachToTarget', { targetId: page.targetId, flatten: true })
const sid = att.result.sessionId

const evaluate = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sid)
  if (r.result?.exceptionDetails) return `EXC: ${r.result.exceptionDetails.text}`
  return r.result?.result?.value
}

console.log('\n=== 垫子等的那几个判据 ===')
console.log('textarea.mc-textarea :', await evaluate(`!!document.querySelector('textarea.mc-textarea')`))
console.log('location.href        :', await evaluate(`location.href`))
console.log('passport/login?      :', await evaluate(`/passport|login|auth/i.test(location.href)`))
console.log('document.title       :', await evaluate(`document.title`))
console.log('body 前 300 字        :', String(await evaluate(`(document.body?.innerText||'').slice(0,300)`)).replace(/\n+/g, ' | '))

console.log('\n=== 页面上所有 textarea / input ===')
console.log(await evaluate(`JSON.stringify({
  textareas: [...document.querySelectorAll('textarea')].map(t=>({cls:t.className,ph:t.placeholder,vis:t.offsetParent!==null})),
  inputs: [...document.querySelectorAll('input')].filter(i=>i.type!=='hidden').map(i=>({cls:i.className,ph:i.placeholder,vis:i.offsetParent!==null})),
  contenteditables: [...document.querySelectorAll('[contenteditable]')].map(e=>({tag:e.tagName,cls:e.className,vis:e.offsetParent!==null})),
}, null, 1)`))

console.log('\n=== 按钮 ===')
console.log(String(await evaluate(`JSON.stringify([...document.querySelectorAll('button')].filter(b=>b.offsetParent!==null).map(b=>({t:(b.innerText||'').trim().slice(0,20),cls:b.className,dis:b.disabled})).slice(0,15),null,1)`)))

process.exit(0)
