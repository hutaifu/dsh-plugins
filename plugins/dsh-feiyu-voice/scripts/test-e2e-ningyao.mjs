// 端到端：say 工具 + 宁姚 + 真播放。
//
// 这是最关键的一验 —— 前面所有尺子验的都是「零件」，
// 这一把验的是「主人听到什么」。
//
// 判据：
//   E1 say(engine=ningyao, play:true) 走的是**本地**（kind/local 标记）
//   E2 played === true（真的播了，不是「合成了但没播」）
//   E3 落盘音频时长合理（≥1s）—— 证明不是空文件
//   E4 play:false 时 played === false（不谎称已播放）
// 反向：把本地服务停掉 → say 必须**明确失败或降级**，不能报「已经放出来了」
//   （做不到无服务测试的自动化，这里用 play:false + 空文本做反向）

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const { loadHostDeps } = await import('../lib/hostdeps.mjs')
await loadHostDeps()
const mod = await import('../index.mjs?e2e=' + Date.now())

const tools = []
const ctx = {
  logger: { info: () => {}, warn: (m) => console.log('[warn]', m) },
  tools: { register: (t) => tools.push(t) },
  webServer: { register: () => {} },
  on: () => {},
}
mod.apply(ctx, {})
const say = tools.find((t) => t.name === 'say')
if (!say) { console.log('❌ say 没注册'); process.exit(1) }

const results = []
const ok = (name, pass, detail) => {
  results.push({ name, pass, detail })
  console.log(`${pass ? '✅' : '❌'} ${name} — ${detail}`)
}

// E1 + E2 + E3：真播
const savePath = path.join(os.tmpdir(), 'e2e-ningyao.wav')
try {
  const t0 = Date.now()
  const r = await say.execute({
    text: '宁姚，这句话是本地合成的。',
    engine: 'ningyao',
    play: true,
    save: savePath,
  })
  console.log('   返回：', JSON.stringify(r))
  ok('E2 played 写实（真播了）', r.played === true, `played=${r.played}`)
  ok('E1 走的是本地音色（不是云端）', r.engine === 'ningyao' && r.kind !== 'breeze', `engine=${r.engine} kind=${r.kind}`)
  ok('E3 有字节产出', r.bytes > 1000, `${r.bytes} 字节 / ${Date.now() - t0}ms`)
  // 文件时长
  if (fs.existsSync(savePath)) {
    const st = fs.statSync(savePath)
    const dur = st.size / (22050 * 2)
    ok('E3b 落盘音频时长合理', dur > 1 && dur < 60, `${st.size} 字节 ≈ ${dur.toFixed(1)} 秒`)
  } else {
    ok('E3b 落盘音频存在', false, savePath + ' 不存在')
  }
} catch (e) {
  ok('E2 played 写实（真播了）', false, '抛错：' + String((e && e.message) || e))
}

// E4：play:false 不许谎称已播放
try {
  const r = await say.execute({ text: '只合成，不播放。', engine: 'ningyao', play: false })
  ok('E4 play:false 不谎称已播放', r.played === false, `played=${r.played} kind=${r.kind} bytes=${r.bytes}`)
} catch (e) {
  ok('E4 play:false 不谎称已播放', false, '抛错：' + String((e && e.message) || e))
}

// 反向：空文本必须报错
try {
  await say.execute({ text: '   ', engine: 'ningyao' })
  ok('反向：空文本必须报错', false, '没报错')
} catch {
  ok('反向：空文本必须报错', true, '正确报错')
}

const failed = results.filter((r) => !r.pass)
console.log(`\n${failed.length === 0 ? '✅ 全部通过' : '❌ 失败 ' + failed.length + ' 条'}（共 ${results.length} 条）`)
process.exit(failed.length === 0 ? 0 : 1)
