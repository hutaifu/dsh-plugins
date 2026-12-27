// lib/asr.mjs —— 保证转写服务活着。
//
// ── 为什么这件事必须由插件做（2026-11-21，第三次踩同一块石头）──
//   转写在 `http://127.0.0.1:8109`（asr_server.py）。**它不在 DSH 的进程树里**，
//   所以 DSH 一重启就把它带走 —— 或者说，它是被 DSH 一起收掉的孤儿。
//
//   已经有 `启动文件夹\dsh-asr.vbs`，那个管的是**开机**。
//   今天主人重启了三次 DSH，三次都是「按钮 ON、进程在、ASR 死了、一个字进不来」。
//   **开机自启管的是开机，不管 DSH 重启。**（他 20:17 就说过这句，我今晚又忘了一次）
//
//   所以：插件每次 apply 时查一眼服务，不在就拉起来。插件一定会随着 DSH 启动，
//   这是唯一一个「DSH 起来就一定有人跑」的时机。
//
// ── 边界 ──
//   · 只查、只起，**不杀**别人的进程：8109 上要是别人先起了，就用别人的。
//   · 起不动不阻塞插件加载、不把开关拨回关 —— 采集本身是好的，
//     坏的只是转写。让 `/mic/state` 说实话就够了。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

/** 转写服务地址（和 state 的默认 url 一致）。 */
export const ASR_URL = 'http://127.0.0.1:8109'

/** 服务脚本与日志的位置。 */
function paths() {
  const root = 'D:\\dsh-workspace\\see-now'
  return {
    server: path.join(root, 'asr_server.py'),
    cwd: root,
    // 有日志才查得动「它为什么退出」。以前 ensure_asr.py 把 stdout/stderr 丢进
    // DEVNULL，于是死了也没人知道为什么。
    out: 'D:\\asr-local\\asr_run_out.txt',
    err: 'D:\\asr-local\\asr_run_err.txt',
  }
}

/** 找 python（和 index.mjs 用的同一个 venv）。 */
function findPython(cfgPython) {
  const cands = [
    cfgPython,
    path.join(os.homedir(), '.video-watch', 'venv', 'Scripts', 'pythonw.exe'),
    path.join(os.homedir(), '.video-watch', 'venv', 'Scripts', 'python.exe'),
  ]
  for (const c of cands) {
    try {
      if (c && fs.existsSync(c)) return c
    } catch { /* 下一个 */ }
  }
  return null
}

/** 服务活着吗。`timeoutMs` 要短 —— 这是启动路径上的检查，不能拖。 */
export async function asrAlive({ timeoutMs = 1500 } = {}) {
  const ac = new AbortController()
  const t = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const r = await fetch(`${ASR_URL}/health`, { signal: ac.signal })
    if (!r.ok) return { alive: false, why: `health ${r.status}` }
    const j = await r.json()
    return { alive: true, model: j.model, loaded: j.loaded }
  } catch (e) {
    return { alive: false, why: String((e && e.message) || e).slice(0, 120) }
  } finally {
    clearTimeout(t)
  }
}

/**
 * 服务不在就拉起来，并等到它真的能应答。
 *
 * ★ 「spawn 成功」不等于「服务好了」—— 和 index.mjs 里捕获进程那个坑同一个形状。
 *   所以这里轮询 `/health`，直到应答或超时，再说话。
 *
 * @param {{python?:string, waitMs?:number}} [o]
 * @returns {Promise<{ok:boolean, started?:boolean, already?:boolean, why?:string, model?:string}>}
 */
export async function ensureAsr({ python, waitMs = 25000 } = {}) {
  const before = await asrAlive()
  if (before.alive) return { ok: true, already: true, model: before.model }

  const p = paths()
  if (!fs.existsSync(p.server)) return { ok: false, why: `找不到转写服务脚本：${p.server}` }
  const py = findPython(python)
  if (!py) return { ok: false, why: '找不到 python（venv 不在）' }

  try {
    fs.mkdirSync(path.dirname(p.err), { recursive: true })
  } catch { /* 目录已经有了 */ }

  let child
  try {
    const out = fs.openSync(p.out, 'a')
    const err = fs.openSync(p.err, 'a')
    child = spawn(py, [p.server, '--port', '8109', '--model', 'small', '--preload'], {
      cwd: p.cwd,
      windowsHide: true,
      detached: true,             // 和 DSH 脱钩：DSH 关了它也不该被连带
      stdio: ['ignore', out, err],
    })
    child.unref()
  } catch (e) {
    return { ok: false, why: `起不来：${(e && e.message) || e}` }
  }

  const deadline = Date.now() + waitMs
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500))
    const now = await asrAlive({ timeoutMs: 1200 })
    if (now.alive) return { ok: true, started: true, pid: child?.pid, model: now.model }
  }
  return { ok: false, started: true, why: `${Math.round(waitMs / 1000)} 秒还没就绪`, pid: child?.pid }
}
