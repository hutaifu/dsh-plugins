/**
 * 闸住的轮次不该往注入里塞「取不到消息」—— 那是把判对说成坏了。
 * 跑：node test-gate.mjs（全在临时目录，不碰 D:/AI/memory/hub）
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vcpgate-'))
const hub = path.join(tmp, 'hub'), soul = path.join(tmp, 'soul'), sessions = path.join(tmp, 'sessions')
for (const d of [hub, soul, sessions]) fs.mkdirSync(d, { recursive: true })

const V = await import(pathToFileURL('D:/dsh-workspace/dsh-vcp-memory/lib/index.js').href)
const hooks = []
const ctx = {
  on: (n, h) => hooks.push([n, h]),
  tools: { register: () => {} },
  service: () => undefined,
  plugin: () => undefined,
}
V.apply(ctx, { hub, soul, sessions, vector: false, aggregate: false, thoughts: false, backup: false, writeback: true, writebackEvery: 12, includeSubagents: false })

const call = (n) => hooks.filter(([k]) => k === n)
let pass = 0, fail = 0
const ok = (name, cond, x = '') => { if (cond) { pass++; console.log(`  ✓ ${name}`) } else { fail++; console.log(`  ✗ ${name}${x ? ' —— ' + x : ''}`) } }

// assembly 要照 extractQuery 能走到的形状：{messages:[{role:'user',content}]}（vault.mjs:737）
const asm = (text) => ({ agents: [], ...(text ? { messages: [{ role: 'user', content: text }] } : {}) })
const runFull = async (text) => {
  const out = { contexts: [] }
  for (const [n, h] of call('system-prompt/assemble')) await h(asm(text), {}, async () => out)
  return out.contexts
}
const runAssemble = async (text) => (await runFull(text)).map(c => c.name)
const feed = (text) => {
  for (const [n, h] of call('llm/stream')) h({ sessionId: 's-test', messages: [{ role: 'user', content: text }] }, () => undefined)
}

console.log(`临时 hub ${hub}`)
ok('a1 装配钩子挂上了', call('system-prompt/assemble').length >= 1)

// ── ① 非查询（闸该生效）→ 注入里不该出现 vcp:recall ──
feed('继续')
const gated = await runAssemble('继续')
ok('a2 闸住的轮次不注入 vcp:recall', !gated.includes('vcp:recall'), `实际 [${gated.join(',')}]`)
ok('a3 别的段还在（vcp:now 没被连带删掉）', gated.includes('vcp:now'), `实际 [${gated.join(',')}]`)

// ── ② 真查询 → 该注入 ──
const live = await runAssemble('上次那个 zstd 会话日志解析失败的原因是什么')
ok('a4 真查询那轮注入了 vcp:recall', live.includes('vcp:recall'), `实际 [${live.join(',')}]`)

// ── ③ 文本层面：注入里不该再有「装配期取不到消息」这句假信号 ──
const texts = (await runFull('继续')).map(c => c.text)
ok('a5 注入全文里没有「装配期取不到消息」', !texts.join('\n').includes('装配期取不到消息'))

const { renderRecall } = await import(pathToFileURL('D:/dsh-workspace/dsh-vcp-memory/lib/vault.mjs').href)
ok('a6 空查询文案改成中性说法', /没有可检索的话/.test(renderRecall({ hub, soul, query: '' })))

// ── ⑦ 收尾 nag 的退避：过了阈值不该每轮都喊 ──
const fires = []
for (let i = 1; i <= 30; i++) {
  const names = await runAssemble('今天天气怎么样')
  if (names.includes('vcp:writeback')) fires.push(i)
}
ok('a7 30 轮里 nag 不超过 3 次（旧版每轮都推=19 次）', fires.length <= 3, `实际 ${fires.length} 次 @ ${fires.join(',')}`)
ok('a8 两次 nag 之间至少隔 writebackEvery 轮', fires.every((f, i) => i === 0 || f - fires[i - 1] >= 12), fires.join(','))
// 前面 a2/a4/a5 已经装配过 3 轮，所以阈值 12 落在本次循环的第 9 次上
const prior = 3
ok('a9 第一次不早于阈值', fires.length === 0 || fires[0] + prior >= 12, `首次 @ ${fires[0]}（已累计 ${prior} 轮）`)

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
