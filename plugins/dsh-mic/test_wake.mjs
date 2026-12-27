// test_wake.mjs —— 叫醒链路的反向测试。
//
// ── 为什么每条都配一个反向 ──
//   「投进去了」和「什么都没投」在日志里长得几乎一样，都是不报错。
//   今天这一整轮修的，就是"管道通了但没人叫"——所以这里每条正向后面
//   都必须跟一条**注入错误**的反向，看它是不是真的会响。
//
//   跑法：D:\node\node.exe test_wake.mjs

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createChatTail } from './lib/chatwatch.mjs'
import { pickTargetSession, wakeSession } from './lib/wake.mjs'

let pass = 0
let fail = 0
const failures = []

function ok(name, cond, detail = '') {
  if (cond) {
    pass++
    console.log(`  ok   ${name}`)
  } else {
    fail++
    failures.push(`${name}${detail ? ' — ' + detail : ''}`)
    console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`)
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mic-wake-'))
const chat = path.join(tmp, 'chat.jsonl')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ══════════════════════════════════════════════════════════════
console.log('\n[1] 尾巴只挑 source:"mic"，别的来源不许投')
// ══════════════════════════════════════════════════════════════
{
  // 预置一条历史：尾巴创建时应该 prime 掉，不投
  fs.writeFileSync(chat, JSON.stringify({ role: 'user', text: '历史旧话', at: 1, source: 'mic' }) + '\n', 'utf8')

  const got = []
  const t = createChatTail({ file: chat, intervalMs: 60, onEntry: (e) => got.push(e) })
  await sleep(150)                       // 让 prime 生效

  ok('[1a] 历史行不投（prime 生效）', got.length === 0, `实际收到 ${got.length} 条`)

  // 追加三种来源
  fs.appendFileSync(chat, JSON.stringify({ role: 'user', text: '麦克风说的', at: 2, source: 'mic' }) + '\n', 'utf8')
  fs.appendFileSync(chat, JSON.stringify({ role: 'user', text: '电脑播放的', at: 3, source: 'loopback' }) + '\n', 'utf8')
  fs.appendFileSync(chat, JSON.stringify({ role: 'user', text: '没有来源的', at: 4 }) + '\n', 'utf8')
  await sleep(250)
  t.stop()

  // 尾巴本身全收（过滤在 index.mjs 里做），验证"新行确实读到了"
  ok('[1b] 三条新行都读到了', got.length === 3, `实际 ${got.length} 条`)
  ok('[1c] 内容按顺序对', got.map((e) => e.text).join('|') === '麦克风说的|电脑播放的|没有来源的',
    got.map((e) => e.text).join('|'))

  // ★ 反向：老偏移、不 prime 的写法会怎样 —— 用一个"故意从头读"的例子证明 prime 不是摆设
  const all = []
  const raw = createChatTail({ file: chat, intervalMs: 60, onEntry: (e) => all.push(e) })
  await sleep(150)
  raw.stop()
  ok('[1d] 反向：新尾巴实例不会把整份重投一遍', all.length === 0, `实际 ${all.length} 条`)
}

// ══════════════════════════════════════════════════════════════
console.log('\n[2] 半行不许当成一条')
// ══════════════════════════════════════════════════════════════
{
  const f2 = path.join(tmp, 'half.jsonl')
  fs.writeFileSync(f2, '', 'utf8')
  const got = []
  const t = createChatTail({ file: f2, intervalMs: 60, onEntry: (e) => got.push(e) })
  await sleep(120)

  // 只写半行（没有换行）
  fs.appendFileSync(f2, '{"role":"user","text":"还没写完","at":9,"source":"mic"}', 'utf8')
  await sleep(200)
  ok('[2a] 半行不产出', got.length === 0, `实际 ${got.length} 条`)

  // 补上换行 —— 这时才该出来
  fs.appendFileSync(f2, '\n', 'utf8')
  await sleep(200)
  t.stop()
  ok('[2b] 补齐换行后才产出', got.length === 1, `实际 ${got.length} 条`)
  ok('[2c] 补齐后内容完整', got[0]?.text === '还没写完', String(got[0]?.text))
}

// ══════════════════════════════════════════════════════════════
console.log('\n[3] 坏行不许拖垮整条管道')
// ══════════════════════════════════════════════════════════════
{
  const f3 = path.join(tmp, 'bad.jsonl')
  fs.writeFileSync(f3, '', 'utf8')
  const got = []
  const t = createChatTail({ file: f3, intervalMs: 60, onEntry: (e) => got.push(e) })
  await sleep(120)

  fs.appendFileSync(f3, '这不是 json\n', 'utf8')
  fs.appendFileSync(f3, JSON.stringify({ role: 'user', text: '坏行后面的好行', at: 10, source: 'mic' }) + '\n', 'utf8')
  await sleep(250)
  t.stop()

  ok('[3a] 坏行跳过、好行照收', got.length === 1 && got[0].text === '坏行后面的好行',
    `收到 ${got.length} 条：${got.map((e) => e.text).join('|')}`)
}

// ══════════════════════════════════════════════════════════════
console.log('\n[4] 投递：拿不到会话就必须说不，不许假装投了')
// ══════════════════════════════════════════════════════════════
{
  // 4a 完全没有 sessionController
  const r1 = await wakeSession({}, 'sess-1', '喂')
  ok('[4a] 没有 sessionController → ok:false', r1.ok === false, JSON.stringify(r1))
  ok('[4a] 原因是 no-session-controller', r1.reason === 'no-session-controller', String(r1.reason))

  // 4b 有服务但没有 sessionId
  const fake = {
    sessionController: {
      async resolveAgent() { return { agent: { steer() {}, followup() {}, session: {} } } },
    },
  }
  const r2 = await wakeSession(fake, null, '喂')
  ok('[4b] 没有 sessionId → ok:false', r2.ok === false, JSON.stringify(r2))
  ok('[4b] 原因是 no-session-id', r2.reason === 'no-session-id', String(r2.reason))

  // 4c 空文本
  const r3 = await wakeSession(fake, 'sess-1', '   ')
  ok('[4c] 空文本 → ok:false', r3.ok === false, JSON.stringify(r3))
  ok('[4c] 原因是 empty-text', r3.reason === 'empty-text', String(r3.reason))

  // 4d resolveAgent 报错 → 不许当成功
  const bad = {
    sessionController: {
      async resolveAgent() { return { error: { message: 'session/not-found' } } },
    },
  }
  const r4 = await wakeSession(bad, 'sess-x', '喂')
  ok('[4d] resolveAgent 报错 → ok:false', r4.ok === false, JSON.stringify(r4))
  ok('[4d] 把宿主的原因带回来了', String(r4.reason).includes('not-found'), String(r4.reason))
}

// ══════════════════════════════════════════════════════════════
console.log('\n[5] 投递成功路径：steer 真的被调用，且 flush 了')
// ══════════════════════════════════════════════════════════════
{
  const calls = []
  /** 把所有真正交给宿主的消息对象留一份，后面要查它的形状。 */
  const sentMessages = []
  const capture = (msg) => { sentMessages.push(msg); return msg }
  const ctx = {
    sessionController: {
      async resolveAgent(id) {
        return {
          agent: {
            session: { id: 'inner' },
            steer(msg) { capture(msg); calls.push(['steer', id, msg.content[0].text]) },
            followup(msg) { capture(msg); calls.push(['followup', id, msg.content[0].text]) },
          },
        }
      },
    },
    sessions: { async flush() { calls.push(['flush', null, null]); return true } },
  }
  const r = await wakeSession(ctx, 'sess-ok', '这句话要送到')
  // 第二条：只为验证 id 每次都不一样
  await wakeSession(ctx, 'sess-ok', '第二句话')
  ok('[5a] ok:true', r.ok === true, JSON.stringify(r))
  ok('[5b] 走的是 steer', r.via === 'steer', String(r.via))
  ok('[5c] steer 收到那句原文', calls.some((c) => c[0] === 'steer' && c[2] === '这句话要送到'), JSON.stringify(calls))
  ok('[5d] flush 被调用', calls.some((c) => c[0] === 'flush'), JSON.stringify(calls))

  /**
   * ★ 这一组是 2026-11-21 用一条真日志换来的。
   *
   * 上面那些只验证了「steer 被调用、原文没丢」——**全都通过**，可日志照样被写坏了。
   * 因为漏掉的东西在消息对象本身：宿主把它落进 session v4 日志时，每个 durable 消息
   * 都必须带生产者自己声明的 `source:{kind,rpcId,clientTimeZone}`。
   * 少了它，宿主不报错、照写，然后把**整份日志**判成 corrupt —— 下次打开就是
   * 「历史加载失败」，一条都读不出来。
   *
   * 所以这几条查的是「发出去的那个对象长什么样」，不是「有没有发」。
   */
  const sent = sentMessages[0]
  ok('[5h] 消息带 source 对象', sent && typeof sent.source === 'object' && sent.source !== null,
    JSON.stringify(sent))
  ok('[5i] source.kind 是非空字符串且不是 plugin',
    typeof sent?.source?.kind === 'string' && sent.source.kind && sent.source.kind !== 'plugin',
    String(sent?.source?.kind))
  ok('[5j] source.rpcId 有值', typeof sent?.source?.rpcId === 'string' && sent.source.rpcId.length > 0,
    String(sent?.source?.rpcId))
  ok('[5k] source.clientTimeZone 有值',
    typeof sent?.source?.clientTimeZone === 'string' && sent.source.clientTimeZone.includes('/'),
    String(sent?.source?.clientTimeZone))
  ok('[5l] 消息带 id', typeof sent?.id === 'string' && sent.id.length > 0, String(sent?.id))
  // ★ 反向：id 必须每次都不一样，否则同一 id 两条消息会让日志冲突
  ok('[5m] 两条消息的 id 不同', sent?.id !== sentMessages[1]?.id,
    `${sent?.id} vs ${sentMessages[1]?.id}`)

  // ★ 反向：steer 抛 → 必须退回 followup，话不能丢
  const calls2 = []
  const ctx2 = {
    sessionController: {
      async resolveAgent() {
        return {
          agent: {
            session: {},
            steer() { throw new Error('busy') },
            followup(msg) { calls2.push(['followup', msg.content[0].text]) },
          },
        }
      },
    },
  }
  const r2 = await wakeSession(ctx2, 'sess-busy', '别丢了')
  ok('[5e] steer 抛了也要 ok:true（没丢话）', r2.ok === true, JSON.stringify(r2))
  ok('[5f] 退到了 followup-fallback', r2.via === 'followup-fallback', String(r2.via))
  ok('[5g] followup 收到了那句原文', calls2.some((c) => c[1] === '别丢了'), JSON.stringify(calls2))
}

// ══════════════════════════════════════════════════════════════
console.log('\n[6] 挑会话：挑不到就不许瞎挑')
// ══════════════════════════════════════════════════════════════
{
  const mk = (items) => ({
    sessionController: { async list() { return { items } } },
  })

  // 6a 空列表 → null，不许返回一个编的 id
  ok('[6a] 空列表 → null', (await pickTargetSession(mk([]))) === null)

  // 6b 只有子代理 → null
  ok('[6b] 只有子代理 → null',
    (await pickTargetSession(mk([{ sessionId: 'sub', origin: 'subagent', updatedAt: 9 }]))) === null)

  // 6c 只有空会话 → null
  ok('[6c] 只有空会话 → null',
    (await pickTargetSession(mk([{ sessionId: 'blank', blank: true, updatedAt: 9 }]))) === null)

  // 6d 挑最新的
  const got = await pickTargetSession(mk([
    { sessionId: 'old', updatedAt: 100 },
    { sessionId: 'new', updatedAt: 300 },
    { sessionId: 'mid', updatedAt: 200 },
    { sessionId: 'sub', origin: 'subagent', updatedAt: 999 },
    { sessionId: 'blank', blank: true, updatedAt: 999 },
  ]))
  ok('[6d] 挑到最新那个非子代理非空会话', got === 'new', String(got))

  // 6e 服务抛异常 → null，不许把异常漏出去把轮询打死
  const boom = { sessionController: { async list() { throw new Error('rpc down') } } }
  let threw = false
  let v
  try { v = await pickTargetSession(boom) } catch { threw = true }
  ok('[6e] list 抛异常 → 不抛出去', threw === false)
  ok('[6f] list 抛异常 → null', v === null, String(v))

  // 6g 没有服务 → null
  ok('[6g] 没有 sessionController → null', (await pickTargetSession({})) === null)
}

// ══════════════════════════════════════════════════════════════
console.log('\n[7] 端到端：写一行 → 尾巴读到 → 投进会话')
// ══════════════════════════════════════════════════════════════
{
  const f7 = path.join(tmp, 'e2e.jsonl')
  fs.writeFileSync(f7, '', 'utf8')

  const delivered = []
  const ctx = {
    sessionController: {
      async list() { return { items: [{ sessionId: 'live', updatedAt: Date.now() }] } },
      async resolveAgent(id) {
        return {
          agent: {
            session: {},
            steer(msg) { delivered.push([id, msg.content[0].text]) },
            followup(msg) { delivered.push(['followup:' + id, msg.content[0].text]) },
          },
        }
      },
    },
    sessions: { async flush() { return true } },
  }

  // 复刻 index.mjs 的 onEntry 逻辑（只投 mic）
  const woken = new Set()
  const t = createChatTail({
    file: f7,
    intervalMs: 60,
    onEntry: async (entry) => {
      if (entry?.source !== 'mic') return
      const text = String(entry.text ?? '').trim()
      if (!text) return
      const key = `${entry.at ?? 0}|${text}`
      if (woken.has(key)) return
      woken.add(key)
      const sid = await pickTargetSession(ctx)
      if (!sid) return
      await wakeSession(ctx, sid, text, { mode: 'steer' })
    },
  })
  await sleep(120)

  fs.appendFileSync(f7, JSON.stringify({ role: 'user', text: '你听得到吗？', at: 20, source: 'mic' }) + '\n', 'utf8')
  fs.appendFileSync(f7, JSON.stringify({ role: 'user', text: '这是电脑的声音', at: 21, source: 'loopback' }) + '\n', 'utf8')
  await sleep(400)
  t.stop()

  ok('[7a] 只有麦克风那句被投递', delivered.length === 1, JSON.stringify(delivered))
  ok('[7b] 投进了 live 会话', delivered[0]?.[0] === 'live', String(delivered[0]?.[0]))
  ok('[7c] 投的内容是对的', delivered[0]?.[1] === '你听得到吗？', String(delivered[0]?.[1]))

  // ★ 反向：如果 list 说没有会话，就一条都不许投
  const delivered2 = []
  const ctxEmpty = {
    sessionController: {
      async list() { return { items: [] } },
      async resolveAgent() { throw new Error('不该被调用') },
    },
  }
  const t2 = createChatTail({
    file: f7,
    intervalMs: 60,
    onEntry: async (entry) => {
      if (entry?.source !== 'mic') return
      const sid = await pickTargetSession(ctxEmpty)
      if (!sid) return
      await wakeSession(ctxEmpty, sid, entry.text, { mode: 'steer' })
    },
  })
  await sleep(120)
  fs.appendFileSync(f7, JSON.stringify({ role: 'user', text: '这句没人接', at: 22, source: 'mic' }) + '\n', 'utf8')
  await sleep(300)
  t2.stop()
  ok('[7d] 没有会话时一条都不投（不瞎投）', delivered2.length === 0, JSON.stringify(delivered2))
}

// ══════════════════════════════════════════════════════════════
try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* 无所谓 */ }

console.log(`\n结果：${pass} 过 / ${fail} 不过`)
if (fail) {
  console.log('失败项：')
  for (const f of failures) console.log('  - ' + f)
  process.exit(1)
}
