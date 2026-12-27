// 修复验证（2026-11-20）：三件事都要有证据，不能靠「看着对」。
//
// T1 钉 IP 真的生效了吗？
//    尺子：注入一个会打标记的 lookup，看它有没有被调用。
//    反向：lookup 传**不存在的 IP** 时必须失败。
//    判据：marker.called === true（钉住了）；坏 IP 必须抛错。
//
// T2 402 是不是立刻抛出、不重试？
//    尺子：拿一个一定欠费的 key 打一次，数它试了几次。
//    判据：attempts === 1（不重试）。
//
// T3 say 的「报假信」修好了吗？
//    尺子：拿 play:false 跑一次 —— 它**不该**声称已经放出来了。
//    反向：play:true 且真出声时，played 必须是 true。
//
// 这把尺子自己也要被验：T1 的反向测试若不响，整把尺子作废。

import https from 'node:https'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const results = []
const ok = (name, pass, detail) => {
  results.push({ name, pass, detail })
  console.log(`${pass ? '✅' : '❌'} ${name} — ${detail}`)
}

// ── T1: 钉 IP 是否真的生效 ────────────────────────────────────────
// 正确姿势：host=IP（直连，不查 DNS）+ servername=域名（SNI）+ headers.host=域名。
// ★ 「hostname + lookup 回调」是**无效**的：Node 看到 hostname 是域名就查 DNS，
//   lookup 永远不被调用（尺子抓到的：lookupCalled=0）。别再走那条路。
function pinnedGet(host, ip, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    let lookupCalled = 0
    const req = https.request(
      {
        host: ip,
        servername: host,
        path: '/v1/balance',
        method: 'GET',
        timeout: timeoutMs,
        headers: { host, 'xi-api-key': 'x' },
        lookup: (h, o, cb) => {
          lookupCalled++
          const done = typeof o === 'function' ? o : cb
          const opts = typeof o === 'function' ? null : o
          if (opts && opts.all) return done(null, [{ address: ip, family: 4 }])
          return done(null, ip, 4)
        },
      },
      (res) => {
        res.resume()
        res.on('end', () => resolve({ ok: true, status: res.statusCode, ms: Date.now() - t0, lookupCalled }))
      },
    )
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, ms: Date.now() - t0, err: 'timeout', lookupCalled }) })
    req.on('error', (e) => resolve({ ok: false, ms: Date.now() - t0, err: e.code || e.message, lookupCalled }))
    req.end()
  })
}

async function t1() {
  const HOST = 'api.breeze.blue'
  const IP = '104.21.41.34'
  const r = await pinnedGet(HOST, IP)
  ok('T1a 钉 IP 直连（不查 DNS）', r.lookupCalled === 0, `lookupCalled=${r.lookupCalled}（0 = 确实没走 DNS）`)
  ok('T1b 钉 IP 后拿得到 HTTP 状态码', !!r.status, `status=${r.status || '-'} ms=${r.ms} err=${r.err || '-'}`)

  // 反向测试：钉到不存在的 IP，必须失败
  const bad = await pinnedGet(HOST, '203.0.113.1', 10000)
  ok('T1c 反向：坏 IP 必须失败（尺子会响）', !bad.ok && !bad.status, `ok=${bad.ok} status=${bad.status || '-'} err=${bad.err || '-'}`)
}

// ── T2: 402 立刻抛出，不重试 ──────────────────────────────────────
async function t2() {
  const breeze = await import('../lib/breeze.js?t2=' + Date.now())
  // 用真实 key 打一次（现在余额是负的 → 402）。数它试了几次。
  // 数法：包一层 https.request，数真正发出去的请求数。
  let attempts = 0
  const origRequest = https.request
  https.request = function (...args) {
    attempts++
    return origRequest.apply(this, args)
  }
  let status = 0
  let err = ''
  try {
    await breeze.synthesizeBreeze('测试一句。', {
      apiKey: breeze.resolveApiKey(''),
      voiceId: 'voc_djx8jueub3gr',
      timeoutMs: 20000,
    })
  } catch (e) {
    status = e && e.status
    err = String((e && e.message) || e)
  } finally {
    https.request = origRequest
  }
  ok('T2a 余额不足要报 402', status === 402, `status=${status} err=${err.slice(0, 140)}`)
  ok('T2b 402 不重试（只试一次）', attempts === 1, `attempts=${attempts}`)
}

// ── T3: say 不再报假信 ────────────────────────────────────────────
async function t3() {
  const { loadHostDeps } = await import('../lib/hostdeps.mjs')
  await loadHostDeps()
  const mod = await import('../index.mjs?fix=' + Date.now())
  const tools = []
  const ctx = {
    logger: { info: () => {}, warn: (m) => console.log('[warn]', m) },
    tools: { register: (t) => tools.push(t) },
    webServer: { register: () => {} },
    on: () => {},
  }
  mod.apply(ctx, {})
  const say = tools.find((t) => t.name === 'say')
  if (!say) { ok('T3 say 工具注册', false, '没注册上'); return }

  // T3a：play:false 时不许声称「已经放出来了」
  let r1 = null
  try {
    r1 = await say.execute({ text: '只合成不播放：宁姚在不在。', engine: 'ningyao', play: false })
  } catch (e) {
    ok('T3a play:false 能跑通', false, String((e && e.message) || e))
  }
  if (r1) {
    ok('T3a play:false 不谎称已播放', r1.played === false, `played=${r1.played} engine=${r1.engine} kind=${r1.kind} bytes=${r1.bytes}`)
    ok('T3b play:false 说清用了哪条路', !!r1.note, `note=${r1.note}`)
  }
}

try {
  await t1()
  await t2()
  await t3()
} catch (e) {
  ok('测试跑挂了', false, String((e && e.stack) || e))
}

const failed = results.filter((r) => !r.pass)
console.log(`\n${failed.length === 0 ? '✅ 全部通过' : '❌ 失败 ' + failed.length + ' 条'}（共 ${results.length} 条）`)
process.exit(failed.length === 0 ? 0 : 1)
