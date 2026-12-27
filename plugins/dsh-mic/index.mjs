// dsh-mic —— 听我说话：常驻麦克风转写，写进 DSH 的聊天流。
//
// ── 它做什么 ──
//   页面上一个开关（composer 上方）。打开 → 拉起捕获进程（mic.py）→ 你说一句，
//   它转成文字写进 `~/.dsh/see-now/chat.jsonl`（`role:"user"`, `source:"mic"`）
//   → 常驻循环读到新行 → 模型当场接话。
//
// ── 它和 see-now 的分工（2026-11-21 主人裁定）──
//   主人原话：「你把听麦克风说话功能分离出来，变成 dsh 的一个切换按钮，
//             see-now 插件只保留听电脑说话过滤 say 的功能，两个不冲突，可以同时使用。」
//
//   · dsh-mic    = 麦克风（你说话）        ← 这个插件
//   · see-now    = 回环（电脑播放的声音），并且过滤掉我自己 say 的输出
//   两条各管各的开关，互不依赖，可以同时开。
//
//   ★ **但共用同一条文本流**：`chat.jsonl` 是 DSH 唯一会叫醒模型的通道
//     （`see-now/src/chat.js` 的 `chatWatcherShared`）。另造一条流模型看不见 ——
//     那就退化成「写了但没人读」，正是主人今天报的那个毛病。
//     靠 `source` 区分来源，下游分得开。
//
// ── 边界 ──
//   ✗ 不碰回环、不碰 see-now 的任何配置。
//   ✗ 不在插件加载时就起进程：只有开关打开才起（`autoStart` 可选）。
//   ✗ 不自己加载模型（默认走共用的 ASR 服务）—— 那份 228MB 已经有一份在跑。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

import { DEFAULTS, loadState, saveState, stateFile } from './lib/state.mjs'
import { createChatTail } from './lib/chatwatch.mjs'
import { pickTargetSession, wakeSession } from './lib/wake.mjs'
import { ASR_URL, asrAlive, ensureAsr } from './lib/asr.mjs'

// ★ 用 fileURLToPath，别自己拼 URL 字符串：Windows 上 `file:` URL 是
//   `/D:/dsh-workspace/...`，手工剥前导斜杠很容易连盘符一起弄坏，而错位的路径
//   表现成「找不到 mic.py」—— 起不来，但看不出是路径错了。
const HERE = path.dirname(fileURLToPath(import.meta.url))
const MIC_PY = path.join(HERE, 'mic.py')

export const name = 'dsh-mic'
// ★ `sessionController` 必须在 inject 里：投话要靠它 `resolveAgent`。
//   不加的话服务是 undefined，投递全部返回 no-session-controller —— 看起来像"服务没装"。
export const inject = ['webServer', 'sessionController']

/** 捕获进程：同一时刻只许有一个。 */
let child = null
/** 上一次的 stderr 尾部（诊断用，报错时能看见为什么起不来）。 */
let lastLog = []
/** 进程启动时刻，判断「刚起就退」用。 */
let startedAt = 0
/** 最后一次退出的说明 */
let lastExit = null
/**
 * 补丁里的配置（`cordis.patch.yml`）—— **每次 apply 都刷新**。
 *
 * ★ 为什么它不能只当「状态文件的初始值」：
 *   2026-11-21 踩到 —— 状态文件一旦存在，`python` 这类**环境相关**的设置就再也
 *   改不动了，改补丁等于没改。而 `device`/`engine` 是**用户偏好**，那是该记住的。
 *   两类东西不能混在一起：偏好进 state.json，环境/部署相关留在这里。
 */
let cfgNow = {}

// ── 叫醒：这是整个插件最后、也最容易漏的一环 ──────────────────────────────
/** `chat.jsonl` 的增量尾巴（见 lib/chatwatch.mjs）。没有它 = 写了没人读。 */
let tail = null
/** 最近一次投递的结果，给 `/mic/state` 看 —— 出问题时不用去翻宿主的日志。 */
let lastWake = null
/** 最近一次确认转写服务的结果。`8109` 死了，字永远进不来。 */
let lastAsr = null
/** 已经投过的行（用 `at+text` 认），防同一句被投两遍。 */
const woken = new Set()

/** `chat.jsonl` 的位置。跟 mic.py 的 `cache_dir()` 保持同一个默认。 */
function chatFile() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'see-now', 'chat.jsonl')
}

/**
 * 起叫醒尾巴。**它有且只有一个职责**：读到 `source:"mic"` 的新行 → 投进会话。
 *
 * ── 为什么不按「麦克风开关」来决定起不停 ──
 *   开关只管捕获进程。尾巴是读文件的，几乎不花代价；跟着插件生命周期走，
 *   反而少一个"开关是开的但尾巴没起"的状态 —— 那种状态下一切看起来正常，
 *   就是没有反应，正是今天要修的那个毛病。
 *
 * ── 关掉监听时怎么办 ──
 *   不关。历史行在 prime 时已经被跳过（`createChatTail` 创建即跳到末尾），
 *   所以不存在"打开开关，把半小时前的旧话全投一遍"。
 */
function ensureTail(ctx) {
  if (tail) return tail
  const file = chatFile()
  tail = createChatTail({
    file,
    intervalMs: 400,
    onEntry: (entry) => {
      // 只要麦克风那条。`source` 缺省的是旧版/悬浮窗写进来的，不归我们管 ——
      // 那些由 see-now 自己消费，重复投递会让同一句话进两次上下文。
      if (entry?.source !== 'mic') return
      const text = String(entry.text ?? '').trim()
      if (!text) return

      // 认一下这条投过没有。`at` 可能缺，退到文本本身。
      const key = `${entry.at ?? 0}|${text}`
      if (woken.has(key)) return
      woken.add(key)
      if (woken.size > 500) {
        // 别无限长。Set 保插入序，删最老的。
        const first = woken.values().next().value
        woken.delete(first)
      }

      // 不 await：轮询不能被一次投递卡住。失败写进 lastWake，状态接口看得到。
      void deliver(ctx, text, entry)
    },
  })
  log(`叫醒尾巴已起：${file}`)
  return tail
}

/** 把一句已经转好的话投进会话，并把结果记下来。 */
async function deliver(ctx, text, entry) {
  const startedAtMs = Date.now()
  let sessionId = null
  try {
    sessionId = await pickTargetSession(ctx)
    if (!sessionId) {
      lastWake = {
        at: startedAtMs, ok: false, reason: 'no-target-session',
        text: text.slice(0, 80),
        hint: '眼下没有可投的会话（空会话 / 只有子代理）—— 这一句没投出去',
      }
      log('没有可投的会话，这一句丢下了')
      return
    }
    const r = await wakeSession(ctx, sessionId, text, { mode: 'steer' })
    lastWake = { at: startedAtMs, ms: Date.now() - startedAtMs, sessionId, ...r, text: text.slice(0, 80) }
    if (r.ok) log(`已投进 ${sessionId}（${r.via}）：${text.slice(0, 40)}`)
    else log(`投递失败（${r.reason}）：${text.slice(0, 40)}`)
  } catch (e) {
    lastWake = { at: startedAtMs, ok: false, sessionId, reason: String((e && e.message) || e) }
    log(`投递抛了：${lastWake.reason}`)
  }
}

function log(msg) {
  try {
    console.log('[dsh-mic] ' + msg)
  } catch { /* 无控制台就算了 */ }
}

function pushLog(line) {
  const t = String(line || '').trim()
  if (!t) return
  lastLog.push(t)
  if (lastLog.length > 40) lastLog.shift()
}

/**
 * 找 python。
 *
 * 为什么不是 `python`：Windows 上 PATH 里的 python 是安装器塞的 alias，
 * 有时候指向 Microsoft Store 的假壳子（一跑就弹商店）。
 * 所以按「先找已经装好依赖的那个 venv」的顺序来，找不到才退回 PATH。
 */
function findPython(cfg) {
  const cands = []
  // ★ 每次都叠上补丁里的 python（`cfgNow`）：它是**部署相关**的设置，
  //   不能被状态文件里的旧值盖住 —— 盖住就等于「改了补丁没反应」。
  if (cfgNow.python) cands.push(cfgNow.python)
  if (cfg.python) cands.push(cfg.python)
  cands.push(
    path.join(os.homedir(), '.video-watch', 'venv', 'Scripts', 'pythonw.exe'),
    path.join(os.homedir(), '.video-watch', 'venv', 'Scripts', 'python.exe'),
  )
  for (const c of cands) {
    try {
      if (c && fs.existsSync(c)) return c
    } catch { /* 下一个 */ }
  }
  return 'python'
}

/** 现在是不是真的在听：不看标记，看进程还活着。 */
function isRunning() {
  if (!child) return false
  // `killed` 是请求过 kill；`exitCode` 非 null 表示已经退了
  if (child.exitCode !== null || child.killed) return false
  return true
}

function buildArgs(st) {
  const args = [MIC_PY]
  if (st.aec) args.push('--aec')          // 默认不开：耳机没有回声可消
  args.push('--engine', st.engine === 'local' ? 'local' : 'http')
  if (st.url) args.push('--url', String(st.url))
  // ★ `device` 只在**真的给了号**时才传。
  //   坑（已踩）：`Number(null) === 0` 且 `isFinite(0)` 为真，于是「没指定设备」
  //   被当成「设备 0」传下去 —— 而设备 0 往往是「立体声混音」或某个虚拟声卡，
  //   不是麦克风。表现是「开了但什么都没听见」，查起来还以为麦克风坏了。
  const dev = st.device
  if (dev !== null && dev !== undefined && dev !== '' && Number.isFinite(Number(dev))) {
    args.push('--device', String(Number(dev)))
  }
  if (Number.isFinite(Number(st.threshold))) args.push('--threshold', String(Number(st.threshold)))
  return args
}

/**
 * 起捕获进程。
 *
 * ★ **必须等一小会儿再报 ok**（2026-11-21 反向测试挖出来的）：
 *   `spawn()` 对一个**不存在**的可执行文件**不会抛异常** —— 它在下一个事件循环
 *   才发 `error`（ENOENT）。原来的写法是 spawn 完立刻 `return {ok:true}`，
 *   于是「器不存在」也会得到一句「起好了」：按钮亮 ON、进程表里空空如也。
 *   这是最坏的一种错 —— 不报错，还说着一句听起来很合理的话。
 *
 *   修法：spawn 之后等一小段，看有没有立刻 `error` 或退出；有就不算起成功。
 *   代价是点开关后多等约 300ms，换来的是「ON 就等于真的在听」。
 */
async function start(st) {
  if (isRunning()) return { ok: true, already: true }
  if (!fs.existsSync(MIC_PY)) {
    lastExit = { at: Date.now(), why: `找不到捕获脚本：${MIC_PY}` }
    return { ok: false, why: lastExit.why }
  }
  const py = findPython(st)
  const args = buildArgs(st)

  // 绝对路径的话，先直接查在不在 —— 这一步能立刻回答，不用等事件循环
  if (path.isAbsolute(py) && !fs.existsSync(py)) {
    lastExit = { at: Date.now(), why: `找不到 python：${py}` }
    return { ok: false, why: lastExit.why }
  }

  let spawned
  try {
    // `windowsHide` 很关键：python 是控制台程序，不隐藏会弹一个黑框。
    // `stdio` 全 pipe：stderr 里是「开始听」「识别 xxx」这些行，出错时全靠它。
    spawned = spawn(py, args, {
      cwd: HERE,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
    })
  } catch (e) {
    lastExit = { at: Date.now(), why: `起不来：${(e && e.message) || e}` }
    return { ok: false, why: lastExit.why }
  }

  child = spawned
  startedAt = Date.now()
  lastExit = null
  lastLog = []

  /** 启动窗口内收到的错误（spawn 失败 / 立刻崩） */
  let early = null
  const onEarly = (why) => { if (!early) early = why }
  spawned.once('error', (e) => onEarly(`进程出错：${(e && e.message) || e}`))

  spawned.stdout?.on('data', (b) => pushLog(b.toString('utf8')))
  spawned.stderr?.on('data', (b) => pushLog(b.toString('utf8')))
  spawned.on('exit', (code, sig) => {
    const lived = Date.now() - startedAt
    lastExit = {
      at: Date.now(),
      code,
      signal: sig || null,
      livedMs: lived,
      why: code === 0 ? '自己退出了' : `退出码 ${code}${sig ? ' / ' + sig : ''}`,
    }
    log(`捕获进程结束：${lastExit.why}（活了 ${Math.round(lived / 1000)} 秒）`)
    child = null
  })

  // ---- 启动窗口：给「不存在 / 立刻崩」一个说话的机会 ----
  const deadline = Date.now() + 350
  while (Date.now() < deadline) {
    if (early) break
    if (spawned.exitCode !== null) break
    await new Promise((r) => setTimeout(r, 40))
  }

  if (early || spawned.exitCode !== null) {
    const why = early || lastExit?.why || `进程立刻退出（退出码 ${spawned.exitCode}）`
    try {
      if (spawned.exitCode === null) spawned.kill()
    } catch { /* 已经没了 */ }
    child = null
    lastExit = lastExit || { at: Date.now(), why }
    return { ok: false, why }
  }

  log(`起捕获进程 pid=${spawned.pid} ${py} ${args.slice(1).join(' ')}`)
  return { ok: true, pid: spawned.pid }
}

/**
 * 停捕获进程。
 *
 * ★ 必须杀**整棵树**，不能只杀我起的那个。
 *   2026-11-21 实测（see-now 那边同样的形状）：venv 里的 `pythonw.exe` 是个启动器，
 *   它会再 fork 一个真正的解释器进程 —— 父进程 9976 → 子进程 9044。
 *   只 kill 父进程的话，子进程还活着继续拿着麦克风：
 *   表现是「关了开关，麦克风灯还亮着」、再开一次就抢设备失败。
 *   Windows 上用 `taskkill /T`（tree）一次带走。
 */
function stop(why = '用户关掉') {
  if (!child) return { ok: true, already: true }
  const pid = child.pid
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    } else {
      child.kill('SIGTERM')
    }
    log(`停捕获进程 pid=${pid} 及子进程（${why}）`)
  } catch (e) {
    log(`停不下来：${(e && e.message) || e}`)
  }
  child = null
  return { ok: true }
}

/** 页面要的全部状态。`running` 现算，不写进 state.json。 */
function snapshot(st) {
  return {
    ...st,
    running: isRunning(),
    pid: isRunning() ? child.pid : null,
    startedAt: isRunning() ? startedAt || null : null,
    python: findPython(st),
    script: MIC_PY,
    stateFile: stateFile(),
    /** 最近几行 stderr：起不来看这个，不用去翻日志 */
    log: lastLog.slice(-12),
    lastExit,
    /** 叫醒：尾巴在不在、最近一句投到哪去了。出问题时先看这两项。 */
    wake: {
      tail: tail ? { file: chatFile(), offset: tail.offset() } : null,
      last: lastWake,
    },
    /** 转写服务。`ok:false` 时 mic.py 会把每句话都转写失败 —— 字进不来。 */
    asr: lastAsr,
  }
}

export function apply(ctx, config = {}) {
  cfgNow = { ...(config || {}) }        // 环境相关：每次 apply 都刷新
  const seed = { ...DEFAULTS, ...cfgNow }
  // 第一次跑：把补丁里的配置落成状态文件，之后偏好以状态文件为准。
  let st = loadState()
  // 只在状态文件还不存在时才用补丁里的值当种子（不然用户点过的开关会被覆盖）
  if (!fs.existsSync(stateFile())) {
    st = { ...st, ...seed }
    saveState(st)
  }

  ctx.effect?.(() => () => stop('插件卸载'))

  // ★ **转写服务：插件一加载就查一眼，不在就拉起来。**
  //   它不在 DSH 的进程树里，DSH 一重启它就没了；而「开机自启」只管开机。
  //   插件一定会随 DSH 启动 —— 这是唯一一个「DSH 起来就一定有人跑」的时机。
  //   不等它（要十几秒），失败只记日志。
  lastAsr = { ok: false, at: Date.now(), why: '检查中' }
  void ensureAsr({ python: cfgNow.python })
    .then((r) => {
      lastAsr = { at: Date.now(), ...r }
      if (r.ok) log(r.already ? `转写服务已在（${r.model}）` : `转写服务已拉起（${r.model}）`)
      else log(`转写服务起不来：${r.why}`)
    })
    .catch((e) => {
      lastAsr = { at: Date.now(), ok: false, why: String((e && e.message) || e) }
    })

  // ★ 叫醒尾巴：**和麦克风开关无关，插件一加载就起。**
  //   见 ensureTail 的注释 —— 少了它，话写进文件但没人读，就是今天要修的那个毛病。
  ctx.effect?.(() => {
    ensureTail(ctx)
    return () => {
      try { tail?.stop() } catch { /* 已经停了 */ }
      tail = null
    }
  })

  if (seed.autoStart === true) {
    // start 是 async（要等启动窗口才知道成没成）—— 这里不等它：
    // 插件加载不该被 350ms 的进程启动卡住。失败了写日志，开关状态由 /state 现算。
    start(st).then((r) => {
      if (!r.ok) {
        st.on = false
        saveState(st)
        log(`autoStart 起不来（已把开关拨回关）：${r.why}`)
      } else {
        log('autoStart：已起')
      }
    })
  } else if (st.on === true) {
    // ★ **开关是开的，就要有人在听。**
    //   2026-11-21 踩到：插件重载（或 DSH 重启）会把捕获进程带走，但 `state.json` 里
    //   `on` 还是 true —— 于是页面显示「听我说 ON」，实际什么都没在听。
    //   这比「关着」更坏：用户以为在说，其实一个字都没进去。
    //   `autoStart` 管的是「从来没开过时要不要自动开」，跟「上次开着没」是两件事。
    start(st).then((r) => {
      if (!r.ok) {
        st.on = false
        saveState(st)
        log(`上次是开着，但这次起不来（已把开关拨回关）：${r.why}`)
      } else {
        log('上次是开着，已续上')
      }
    })
  }

  /**
   * HTTP：按钮读写状态。
   *
   * 当面按钮只做一件事（POST on=true/false），**拉起/杀掉进程在这里做** ——
   * 不能让浏览器直接 spawn 本地程序。
   */
  ctx.inject?.(['webServer'], (scoped) => {
    const ws = scoped.webServer || ctx.webServer
    ws?.register?.({
      kind: 'prefix',
      path: '/mic',
      handler: async (req, res) => {
        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        res.setHeader('Access-Control-Allow-Headers', 'content-type')
        if (req.method === 'OPTIONS') {
          res.statusCode = 204
          return res.end()
        }
        const send = (code, obj) => {
          res.statusCode = code
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.end(JSON.stringify(obj))
        }
        const readJson = () =>
          new Promise((resolve) => {
            let raw = ''
            req.on('data', (c) => { raw += c })
            req.on('end', () => { try { resolve(JSON.parse(raw || '{}')) } catch { resolve({}) } })
          })
        let url
        try {
          url = new URL(req.url, 'http://127.0.0.1')
        } catch {
          return send(400, { ok: false, error: 'bad url' })
        }
        const p = url.pathname.replace(/^\/mic/, '') || '/'
        try {
          if (p === '/state' && req.method === 'GET') {
            return send(200, { ok: true, ...snapshot(st) })
          }
          if (p === '/state' && req.method === 'POST') {
            const body = await readJson()

            // 开关：先落盘，再动手。反过来的话，进程起失败就等于「状态没保存」，
            // 用户点开又点关，两次都白点。
            if (typeof body.on === 'boolean') {
              st.on = body.on
              saveState(st)
              if (body.on) {
                const r = await start(st)
                if (!r.ok) {
                  // 起不来就把开关拨回去 —— 按钮显示 ON 而没人在听，是最坏的一种谎
                  st.on = false
                  saveState(st)
                  return send(200, { ok: false, ...snapshot(st), error: r.why || '起不来' })
                }
              } else {
                stop()
              }
              return send(200, { ok: true, ...snapshot(st) })
            }

            // 其余字段：只允许这几项，别的键一律不落盘（避免页面写坏配置）
            let dirty = false
            if (Number.isFinite(Number(body.device)) || body.device === null) {
              st.device = body.device === null ? null : Number(body.device)
              dirty = true
            }
            if (typeof body.engine === 'string' && (body.engine === 'http' || body.engine === 'local')) {
              st.engine = body.engine
              dirty = true
            }
            if (typeof body.url === 'string' && body.url.trim()) {
              st.url = body.url.trim()
              dirty = true
            }
            if (Number.isFinite(Number(body.threshold))) {
              st.threshold = Number(body.threshold)
              dirty = true
            }
            if (typeof body.aec === 'boolean') {
              st.aec = body.aec
              dirty = true
            }
            if (dirty) {
              saveState(st)
              // 正在听：重启一次让新参数生效（设备/服务地址改了不重启就是没改）
              if (isRunning()) {
                stop('改配置重启')
                const r = await start(st)
                if (!r.ok) {
                  st.on = false
                  saveState(st)
                  return send(200, { ok: false, ...snapshot(st), error: r.why || '重启失败' })
                }
              }
            }
            return send(200, { ok: true, ...snapshot(st) })
          }
          return send(404, { ok: false, error: 'no such route: ' + p })
        } catch (e) {
          return send(500, { ok: false, error: ((e && e.message) || e).toString() })
        }
      },
    })
  })
}
