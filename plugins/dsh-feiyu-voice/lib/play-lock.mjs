/**
 * play-lock.mjs —— 全机同一时刻只有一个声道在发声。
 *
 * 为什么要它：see-now 的语音适配器（feiyu-workspace/see-now/feiyu-voice-adapter.mjs）
 * 和 dsh-feiyu-voice 的 say / 自动播报，共用的是**同一份 lib/play.js**（同一个模块实例，
 * 跨进程时也是同一份文件）。两边各自只对自己的内部队列串行，**互相之间没有互斥** ——
 * 于是「看屏幕在念」和「我开口说」会同时起两个 ffplay，声音叠在一起（主人报的重合）。
 *
 * 做法：在真正出声的三个入口（playFile / playPcmStream / speakSapi）套一道锁。
 *
 * 锁用**文件**实现，理由是要能跨进程：
 *   · 同进程：一个模块级 Promise 链，按到达顺序排队，天然串行；
 *   · 跨进程（例如 see-now 挂在 NTR 的另一条 agent 上）：靠插件家目录下的 play.lock，
 *     用 'wx' 独占创建。持有期间句柄不关，别的进程抢不到；持有者崩了，句柄随进程消失，
 *     留下的锁文件按 mtime 判过期后可被抢走。
 *
 * 失败不抛：抢锁最多等 MAX_WAIT_MS，还抢不到就强行放行 —— 锁是「优化互斥」，
 * 不该把播报本身堵死。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// ★ 必须用 fileURLToPath，不能用 new URL(...).pathname。
//   Windows 上 pathname 返回 '/D:/dsh-workspace/...'（带前导斜杠），openSync 会 ENOENT，
//   而下面的兜底会把 ENOENT 当成"抢到了" —— 锁就静默失效、每个进程都以为自己独占。
//   2026-11-27 实测踩到：跨进程测试两进程并播 1227ms ≈ 单次 1149ms，锁形同虚设。
const HERE = path.dirname(fileURLToPath(import.meta.url))
const HOME = process.env.FEIYU_VOICE_HOME || HERE
const LOCK_FILE = path.join(HOME, 'play.lock')
/** 锁文件超过这个时长没人动 = 持有者崩了，可以抢。 */
const STALE_MS = 120_000
/** 抢锁的轮询间隔。 */
const POLL_MS = 100
/** 最长等多久；超过就强行放行，宁可叠音也不把播报堵死。 */
const MAX_WAIT_MS = 180_000

/** 进程内串行链：同进程的多次抢锁按到达顺序排队。 */
let chain = Promise.resolve()
/** 独占句柄；持有期间不关，Windows 下别的进程删不掉这个文件。 */
let lockFd = null
/** 本进程当前是否已持锁。用于重入：适配器要「占住锁 → 报 spoken → 再播」，
 *  而 playFile 内部也会套同一把锁，不重入就会自己等自己。 */
let holding = false
/** 最近一次抢锁的异常原因（排查"锁为什么没生效"用；null = 一切正常）。 */
let lastLockError = null

/** 锁的真实落点与最近故障 —— 让"锁静默失效"这种坏法可以被查出来。 */
export function lockDiagnostics() {
  return { file: LOCK_FILE, exists: fs.existsSync(LOCK_FILE), lastError: lastLockError }
}

/** 尝试独占创建锁文件。返回 true = 拿到。 */
function tryAcquire() {
  try {
    lockFd = fs.openSync(LOCK_FILE, 'wx')
    return true
  } catch (e) {
    if (e.code === 'EEXIST') {
      // 锁还在：看是不是上一个持有者崩了留下的。
      try {
        const age = Date.now() - fs.statSync(LOCK_FILE).mtimeMs
        if (age > STALE_MS) {
          try { fs.unlinkSync(LOCK_FILE) } catch { /* 可能刚被别的进程抢走 */ }
          return tryAcquire()
        }
      } catch { /* stat 都读不到：当作没有锁 */ }
      return false
    }
    // ★ ENOENT 等"路径问题"绝不能当成抢到锁 —— 那会让锁静默失效（2026-11-27 实测踩过）。
    //   这里只把目录补出来再试一次；再失败就记错误并按"放行"处理（宁可叠音，不可堵死播报）。
    if (e.code === 'ENOENT') {
      try {
        fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true })
        lockFd = fs.openSync(LOCK_FILE, 'wx')
        return true
      } catch (e2) {
        lastLockError = `${e2.code ?? 'ERR'}: ${String(e2.message).slice(0, 120)}`
        return true // 兜底放行
      }
    }
    // 权限怪、盘怪：记下来，放行。锁是优化互斥，不该把播报堵死。
    lastLockError = `${e.code ?? 'ERR'}: ${String(e.message).slice(0, 120)}`
    lockFd = null
    return true
  }
}

async function waitForLock() {
  const t0 = Date.now()
  while (!tryAcquire()) {
    if (Date.now() - t0 >= MAX_WAIT_MS) {
      // 等太久：强行清掉再抢一次；抢不到也放行（保播报，不保完美互斥）。
      try { fs.unlinkSync(LOCK_FILE) } catch { /* ignore */ }
      tryAcquire()
      return
    }
    await new Promise((r) => setTimeout(r, POLL_MS))
  }
}

function release() {
  if (lockFd === null) return
  try { fs.closeSync(lockFd) } catch { /* 已关 */ }
  lockFd = null
  try { fs.unlinkSync(LOCK_FILE) } catch { /* 被别人清掉或没权限 */ }
}

/**
 * 在锁内跑 fn。同进程多次调用按到达顺序排队，跨进程靠文件锁互斥。
 * fn 抛错也要放锁（finally），否则一次异常就永久堵住后面所有播报。
 *
 * @template T
 * @param {() => T | Promise<T>} fn
 * @returns {Promise<T>}
 */
export function withAudioLock(fn) {
  // 重入：本进程已经持锁时直接跑，不排队、不抢文件锁。
  // 适配器要「先占锁 → 报 spoken → 再播」，而 playFile 内部也套同一把锁，不重入就会自己等自己。
  if (holding) return Promise.resolve().then(fn)
  const p = chain.then(async () => {
    await waitForLock()
    holding = true
    try {
      return await fn()
    } finally {
      holding = false
      release()
    }
  })
  // 链本身不能 reject，否则一次失败就把后面所有调用全踩死。
  chain = p.catch(() => {})
  return p
}
