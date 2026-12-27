// lib/chatwatch.mjs —— 盯 `chat.jsonl` 的新行，只把 `source:"mic"` 的挑出来。
//
// ── 为什么需要它 ──
//   mic.py 把话写进文件就完事了，它不知道 DSH 的会话怎么叫。
//   而 **文件本身不会叫醒任何人** —— 2026-11-21 主人报了三次"我说话你没反应"，
//   文件里躺着正确的字，就是没人读。**装了、会动、没人叫。**
//
// ── 为什么自己读，不用 see-now 那个 ──
//   `see-now/src/chat.js` 的 `chatWatcherShared()` 只在陪看循环跑着时才转。
//   dsh-mic 要能独立工作（主人明确要求两条管道互不依赖），所以自带一个尾巴。
//
// ── 读法 ──
//   按字节偏移增量读，不整份重读：一场对话几千行，每 400ms 全解析会把 CPU 吃满。
//   末尾可能是半行（Python 还在写），凑不齐就留到下一次。
//   **创建时先 prime 到文件末尾**：不然一开开关，历史记录会全部当成"刚说的"投一遍。

import fs from 'node:fs'

/**
 * @param {object} o
 * @param {string} o.file        要盯的文件
 * @param {number} [o.intervalMs] 轮询间隔，默认 400
 * @param {(entry:object)=>void} o.onEntry 每读到一条新行调一次
 * @returns {{stop:()=>void, offset:()=>number}}
 */
export function createChatTail({ file, intervalMs = 400, onEntry }) {
  let off = 0
  let primed = false
  let timer = null
  let stopped = false

  function prime() {
    try {
      off = fs.statSync(file).size
    } catch {
      // 文件还不存在：prime 在 0 位。**不能留 primed=false** ——
      // 否则用户第一句话创建了这个文件，第一次 poll 会把整份当成历史跳过，
      // 「第一句话永远听不见」。（see-now 那边踩过同一个坑）
      off = 0
    }
    primed = true
  }

  function poll() {
    if (stopped) return
    let size
    try {
      size = fs.statSync(file).size
    } catch {
      return
    }
    if (size < off) {
      // 文件被截断/换掉：从头再来，别拿旧偏移读新内容
      off = 0
    }
    if (size === off) return

    const len = size - off
    const buf = Buffer.alloc(len)
    let fd
    try {
      fd = fs.openSync(file, 'r')
      fs.readSync(fd, buf, 0, len, off)
    } catch {
      return
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd) } catch { /* 无所谓 */ }
      }
    }

    const text = buf.toString('utf8')
    const cut = text.lastIndexOf('\n')
    if (cut < 0) return                 // 还只有半行，等下一次
    off += Buffer.byteLength(text.slice(0, cut + 1), 'utf8')

    for (const line of text.slice(0, cut).split('\n')) {
      if (!line.trim()) continue
      let entry
      try {
        entry = JSON.parse(line)
      } catch {
        continue                        // 坏行跳过，不因此停掉整条管道
      }
      try {
        onEntry(entry)
      } catch {
        // 单条处理失败不能拖垮轮询
      }
    }
  }

  prime()
  timer = setInterval(poll, intervalMs)
  // 别把这个定时器钉住进程退出
  if (typeof timer.unref === 'function') timer.unref()

  return {
    stop() {
      stopped = true
      if (timer) clearInterval(timer)
      timer = null
    },
    offset: () => off,
    get primed() { return primed },
  }
}
