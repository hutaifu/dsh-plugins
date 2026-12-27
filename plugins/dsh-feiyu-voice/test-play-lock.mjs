// test-play-lock.mjs —— play-lock.mjs 的反向测试 + 正向验证。
//
// 为什么必须做反向测试：锁这种东西，坏法是「不报错但永远卡住」，绿了反而更危险。
// 所以先注入一个**已知必须抛错**的用例，看它抛完之后锁还放不放。

import assert from 'node:assert'
import { withAudioLock } from './lib/play-lock.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let pass = 0
const ok = (name) => { pass += 1; console.log('  ✓ ' + name) }

// ── 反向测试 1：锁内抛错，锁必须放出来 ──
try {
  await withAudioLock(async () => { throw new Error('注入的已知错误：boom') })
  assert.fail('应该抛错，却没抛')
} catch (e) {
  assert.match(String(e.message), /boom/)
}
// 抛完之后，下一次必须能正常拿到锁（锁没被上一次的异常焊死）
const after = await withAudioLock(async () => 'still-works')
assert.equal(after, 'still-works')
ok('锁内抛错后，下一次调用仍能拿到锁（不焊死）')

// ── 反向测试 2：链上一步抛错，不污染后面的调用 ──
await withAudioLock(async () => { throw new Error('注入错误 2') }).catch(() => {})
const after2 = await withAudioLock(async () => 42)
assert.equal(after2, 42)
ok('链上一步抛错，后续调用不受影响')

// ── 正向验证 1：并发调用必须串行（不能重叠） ──
const t = []
const A = withAudioLock(async () => { t.push(['A', 'start', Date.now()]); await sleep(300); t.push(['A', 'end', Date.now()]) })
const B = withAudioLock(async () => { t.push(['B', 'start', Date.now()]); await sleep(50); t.push(['B', 'end', Date.now()]) })
await Promise.all([A, B])
// B 的 start 必须晚于 A 的 end
const aEnd = t.find((r) => r[0] === 'A' && r[1] === 'end')[2]
const bStart = t.find((r) => r[0] === 'B' && r[1] === 'start')[2]
assert.ok(bStart >= aEnd, `B 应在 A 结束后才开始（B=${bStart} Aend=${aEnd}）`)
ok('两个并发调用严格串行，不重叠')

// ── 正向验证 2：重入不死锁（适配器"占锁→报 spoken→再播"要靠它） ──
const reentry = await withAudioLock(async () => {
  // 锁内再进一次：必须直接执行，不能等自己
  return await withAudioLock(async () => 'nested-ok')
})
assert.equal(reentry, 'nested-ok')
ok('锁内重入直接执行，不死锁')

// ── 正向验证 3：连续三次，每次都拿到锁 ──
for (let i = 1; i <= 3; i += 1) {
  const v = await withAudioLock(async () => i)
  assert.equal(v, i)
}
ok('连续三次调用，每次都正常拿到锁')

console.log(`\nplay-lock: ${pass}/3 反向 + 3 正向 全部通过`)
