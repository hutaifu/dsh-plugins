// dsh-feiyu-voice —— 大肥鱼的嗓子。
//
// ── 它做什么 ──
//   给 agent 一个 `say` 工具：一句话就真的从扬声器里出来。
//   主路是本地 Qwen3-TTS 常驻服务（8767 端口）：爱弥斯 / 宁姚 / 月婵三个克隆音色。
//   本地服务不通或没有本地音色的走 微软 Edge（零 key）→ Windows SAPI（离线）。
//
// ── 边界 ──
//   ✗ 不是「自动朗读每条回复」—— 那要设置面板和前端播放器，这里只做 agent 主动开口。
//   ✗ 不碰麦克风（那是语音输入，另一件事：dsh-voice-scribe / 官方 voice-input bundle）。
//   ✗ 联网只连 Edge 语音合成端点（云端 Breeze 已于 2026-12-21 全部移除）。
//
// ── 依赖纪律（踩过的坑）──
//   桌面版 profile 不装 optional peer：顶层裸 import @deepseek-ai/* 会让整条插件不激活。
//   所以 schemastery / dsh-tools 一律走 lib/hostdeps.mjs 去宿主树里拿，拿不到用本地等价物。
//
// ── 2026-12-21 换回本地 ──
//   本地 Qwen3-TTS 服务（D:\ai模型探索\tts-local\server.py）接管克隆音色；
//   云端 Breeze 客户端与配置字段已移除，旧文件归档在 _archive-breeze-20261221/。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { loadHostDeps } from './lib/hostdeps.mjs'
import { synthesizeEdge } from './lib/edge-tts.js'
import { playFile, playPcmStream, speakSapi } from './lib/play.js'
import { withAudioLock } from './lib/play-lock.mjs'
import { loadState, saveState } from './lib/state.mjs'
import { speechOf, shouldSpeak } from './lib/autospeak.mjs'
import { resolveVoice, voiceList, normalizeKey, DEFAULT_VOICE_KEY, VOICE_DEFS } from './lib/voices.mjs'

const { z, defineTool, notes } = await loadHostDeps()

export const name = 'dsh-feiyu-voice'
export const inject = ['tools', 'webServer']

export const Config = z
  ? z.object({
      /** 语速倍数，'1' 为原速（0.5–2.0）。 */
      speed: z.string().default('1'),
      /** 默认音色 key（见 lib/voices.mjs）。 */
      voice: z.string().default(DEFAULT_VOICE_KEY),
      /** Edge 兜底用的音色 ShortName。 */
      edgeVoice: z.string().default('zh-CN-XiaoxiaoNeural'),
      rate: z.string().default('+0%'),
      pitch: z.string().default('+0Hz'),
      volume: z.string().default('+0%'),
      play: z.boolean().default(true),
      cacheDir: z.string().default(''),
    })
  : undefined

function cacheDirOf(cfg) {
  const dir = cfg.cacheDir || path.join(os.tmpdir(), 'dsh-feiyu-voice')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * 占住静音窗口：告诉采集「接下来这几秒我在念，别听」。
 *
 * ★ 为什么要自己写，而不是走 see-now 的 speech 总线（`emitSpoken`）：
 *   `say` 工具是**独立插件**（dsh-feiyu-voice），它不 import see-now，也不认识
 *   see-now 的总线 —— 2026-11-21 实测：`say` 播了十几秒，`~/.dsh/watch/out/quiet-until.json`
 *   的 `until` 还停在 00:58，回环于是把 AI 自己的声音当成视频台词收回去
 *   （issue #33 的自激：模型接着自己的话聊，停不下来）。
 *   两边唯一的共同语言就是**这个文件**，所以直接写它。
 *
 * 格式与 see-now 的 `markSpeaking()`（src/listen.js）保持一致：
 *   `{ until, at, by }`，`until` 是 epoch ms。
 *
 * @param {string} text 要念的文本（用来按字数估时长）
 * @param {{durationMs?:number}} [opts] 已知音频真实时长（毫秒），给了就不猜
 * @returns {number|null} 静音到什么时候（epoch ms）
 */
function holdQuietWindow(text, opts = {}) {
  try {
    const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
    const p = process.env.DSH_QUIET_FILE || path.join(home, 'watch', 'out', 'quiet-until.json')
    const chars = String(text ?? '').trim().length
    const real = Number(opts.durationMs)
    // 中文约 4~5 字/秒，取 4 再乘 1.5 倍余量 —— 宁可多静音，也别把自己的话变成台词。
    const ms = Number.isFinite(real) && real > 0
      ? Math.ceil(real) + 1200
      : (chars ? Math.ceil((chars / 4) * 1000 * 1.5) + 1200 : 0)
    if (!ms) return null
    const until = Date.now() + ms
    fs.mkdirSync(path.dirname(p), { recursive: true })
    const body = { until, at: Date.now(), by: 'feiyu-voice' }
    if (Number.isFinite(real) && real > 0) body.durationMs = Math.round(real)
    // ★ 把"我念的是哪几个字"写进去 —— **这是过滤自己的唯一依据**。
    //
    //   采集那边（see-now 的 listen.js `looksLikeMySpeech`）拿到落盘的段之后
    //   会先转写，再把转出来的字跟这里的 `text` 比：对得上 = 是我在说话，丢；
    //   对不上 = 是电脑/人的声音，留。
    //
    //   为什么必须是**文字**，不是音频文件：2026-11-21 真跑过两组对照
    //   （生成 TTS → 从扬声器放 → 回环抓回来 → 比对）：
    //     · 倒谱包络相关：同一句 0.581 / 不同句 0.469 → 只差 0.112，没法当判据
    //       （包络只知道"什么时候响"，两句话都是中文 TTS，节奏本来就一样）
    //     · 转成文字再比：同一句 1.000 / 不同句 0.045 → 差 0.955
    //   所以 `file` 留着只作诊断（哪段音频是哪句），真正的判据是 `text`。
    if (chars) body.text = String(text).trim()
    if (opts.file) body.file = String(opts.file)

    // ★ 还要记住**最近这一串**说过的话，不能只留最后一句。
    //
    //   2026-11-21 实测踩到：我连着说了七八句，每句都把上一句覆盖掉。
    //   而回环那边一句落盘要 2 秒 —— 等它去比对时，窗口里已经是**后面那句**了。
    //   于是「我说的」被判成「不像我说的」，原样收进台词。
    //   现象：`20:56:17 放了一段大小事物量我说了几句` 这种我自己的话漏进字幕。
    //
    //   读的一方拿录制时间（`at`）跟当前时间比，只要有一句落在容忍窗内就算，
    //   所以这里留最近若干秒的所有句子（去重、限长），够覆盖任何一轮连说。
    //
    // ★ 2026-11-21 90 秒 → 180 秒。原来 90 秒贴着上限：
    //   实测抓到 `age=89.2s` 还在窗口里 —— 一句话念完 40 秒（字数估算，18 字就 8 秒，
    //   长句轻松 40 秒以上），回环再等 2 秒才落盘，等它去比对时，自己那句话
    //   已经悬在 90 秒的边上；再多说几句，它就被挤出去了。
    //   被挤出去之后，判据不是"判错"，是"无从判起" —— 参考句都没了，
    //   只能原样收进台词，于是主人的屏幕上出现我自己刚念过的碎片。
    //   放宽到 180 秒是拿空间换"判据有据可依"，条目数上限 60 条不变（去重在前）。
    try {
      const prev = JSON.parse(fs.readFileSync(p, 'utf8'))
      const now = Date.now()
      const keep = []
      for (const r of Array.isArray(prev?.recent) ? prev.recent : []) {
        if (r && Number(r.u) > now - 180_000 && typeof r.t === 'string' && r.t) {
          keep.push({ t: r.t, u: Number(r.u) })
        }
      }
      if (body.text) {
        // 同一句重复念（刷新窗口）时不要堆两份
        if (!keep.some((r) => r.t === body.text)) {
          keep.push({ t: body.text, u: until })
        } else {
          const hit = keep.find((r) => r.t === body.text)
          if (hit) hit.u = until
        }
      }
      if (keep.length > 60) keep.splice(0, keep.length - 60)
      if (keep.length) body.recent = keep.slice(-60)
    } catch { /* 读不到上一次就只写这一句，退化成老行为 */ }

    fs.writeFileSync(p, JSON.stringify(body), 'utf8')
    return until
  } catch { /* 写不了最多是"可能听见自己"，别让它影响念 */ }
}

function cacheKey({ key, text, target, speed, instructions }) {
  return createHash('sha1')
    .update([key, text, target || '', speed || '', instructions || ''].join('\u0000'))
    .digest('hex')
}

// ── 本机 IndexTTS2 —— ★ 2026-11-21 整条退役 ───────────────────────────
//
// 主人原话：「tts语音服务去掉吧，太卡了」。
// 原来这里有一整套：本地服务地址、python 解释器、启动脚本、PYTHONPATH、
// ensureLocal() 自动拉起（最多等 90 秒）、postTts / synthesizeLocal / streamLocal。
// 现在全部不走了 —— 只剩两条路：**本地 Qwen3-TTS** → **微软 Edge 小艺**。
//
// ★ 为什么保留这几个常量（而不是全删）：
//   有些老脚本（start_local_tts.ps1、probe*.mjs、SAY_FIX_HANDOFF.md）会 import 这个模块，
//   删掉导出会让它们整个崩掉。保留常量但**不调用**，是退役而不是拆除。
const LOCAL_TTS = process.env.FEIYU_TTS_URL || 'http://127.0.0.1:8766'
const LOCAL_PY = process.env.FEIYU_TTS_PYTHON || 'D:\\ComfyUI\\venv\\Scripts\\python.exe'
const LOCAL_SRV = process.env.FEIYU_TTS_SCRIPT || 'D:\\dsh-workspace\\dsh-feiyu-voice\\tts_server.py'
const LOCAL_PYPATH =
  process.env.FEIYU_TTS_PYTHONPATH ||
  'D:\\dsh-workspace\\_voice\\tts-env;D:\\dsh-workspace\\_voice\\indextts-src\\index-tts-main'
/** 本机服务认识的 speaker。★ 已退役 —— 空集。 */
const LOCAL_SPEAKERS = new Set([])
/** ★ 本地路整体开关。false = 本地服务一律不碰（默认就是退役状态）。 */
const LOCAL_ENABLED = false

function logLine(msg) {
  try {
    console.error('[feiyu-voice] ' + msg)
  } catch { /* 没 console 就算了 */ }
}

/**
 * 把工具返回值洗成「能无损 JSON 往返」的普通对象。
 *
 * 教训（2026-11-18）：DSH 会校验工具返回值能不能 JSON 往返无损，
 * 一个 undefined 字段就会让整次调用报 "value is not lossless JSON" ——
 * 而且表现是「有时候好、有时候报错」，极难对上一个具体原因。
 * 这里把 undefined / NaN / Infinity / -0 / 函数 / Buffer 全清掉，别让上层去猜。
 */
function clean(v, depth = 0) {
  if (depth > 4) return null
  if (v === undefined || v === null) return null
  const t = typeof v
  if (t === 'number') return Number.isFinite(v) && !Object.is(v, -0) ? v : 0
  if (t === 'string' || t === 'boolean') return v
  if (t === 'function' || t === 'symbol' || t === 'bigint') return null
  if (Buffer.isBuffer(v)) return v.toString('base64')
  if (Array.isArray(v)) return v.map((x) => clean(x, depth + 1))
  if (t === 'object') {
    const out = {}
    for (const k of Object.keys(v)) out[k] = clean(v[k], depth + 1)
    return out
  }
  return String(v)
}

/** 探一次本地服务（短超时，别拖住播报）。 */
async function pingLocal(timeoutMs = 1200) {
  try {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), timeoutMs)
    const r = await fetch(LOCAL_TTS + '/health', { signal: ctl.signal })
    clearTimeout(timer)
    return r.ok
  } catch {
    return false
  }
}

let starting = null

/**
 * 本地服务不在线时把它拉起来，最多等 90 秒。
 * 用 detached + unref：服务脱离 DSH 的进程树，DSH 重启/退出不会把它带走。
 */
async function ensureLocal() {
  // ★ 2026-11-21 本地 TTS 整条退役 —— 永远不再 spawn 本地 python 服务。
  //   以前这里会 detach 拉起 tts_server.py 并等最多 90 秒；主人说「太卡了」，
  //   而且它抢 8766 端口（和 MCP server 打架）。现在这条路完全断开。
  return false
}

async function postTts(text, speaker) {
  const res = await fetch(LOCAL_TTS + '/tts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(speaker ? { text, speaker } : { text }),
  })
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw new Error(`本地 TTS ${res.status} ${detail.slice(0, 120)}`)
  }
  return Buffer.from(await res.arrayBuffer())
}

const QWEN_LOCAL = process.env.FEIYU_QWEN_URL || 'http://127.0.0.1:8767'
const QWEN_PY = process.env.FEIYU_QWEN_PY || 'D:\\ai模型探索\\tts-local\\venv\\Scripts\\python.exe'
const QWEN_SRV = process.env.FEIYU_QWEN_SCRIPT || 'D:\\ai模型探索\\tts-local\\server.py'

/** 探本地 Qwen3-TTS 是否在线（短超时，别拖住请求）。 */
async function pingQwen(timeoutMs = 1500) {
  try {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), timeoutMs)
    const r = await fetch(QWEN_LOCAL + '/health', { signal: ctl.signal })
    clearTimeout(timer)
    return r.ok
  } catch {
    return false
  }
}

/**
 * 本地 Qwen3-TTS 不在线时拉起来（detached + unref：脱离 DSH 进程树，重启也不会带走它）。
 * 返回同一个 promise，避免并发触发重复 spawn。
 */
let qwenReadyPromise = null
async function ensureQwenReady(timeoutMs = 45000) {
  if (qwenReadyPromise) return qwenReadyPromise
  qwenReadyPromise = (async () => {
    if (await pingQwen()) return true
    try {
      const child = spawn(QWEN_PY, [QWEN_SRV, '8767'], { detached: true, stdio: 'ignore', windowsHide: true })
      child.unref?.()
      logLine('已拉起本地 Qwen3-TTS 服务（PID ' + child.pid + '）')
    } catch (e) {
      logLine('拉起本地 Qwen3-TTS 失败：' + ((e && e.message) || e))
      qwenReadyPromise = null
      return false
    }
    const t0 = Date.now()
    while (Date.now() - t0 < timeoutMs) {
      await new Promise((r) => setTimeout(r, 2000))
      if (await pingQwen()) return true
    }
    logLine('本地 Qwen3-TTS 拉起超时，本轮退回 Edge（下轮重试）')
    qwenReadyPromise = null   // 失败不留缓存 promise，下次调用能重新拉起
    return false
  })()
  return qwenReadyPromise
}

/** 2026-12-20：本地 Qwen3-TTS 常驻服务（server.py）。失败由调用方退回 Edge。 */
async function synthesizeQwen(text, speaker) {
  // ★ 2026-12-21 非阻塞冷启动：服务没在跑时绝不 await 拉起——那会把整条播报挂住几十秒
  //   （主人报「切角色音色卡住」）。这里只在后台预热，本次快速失败让上层垫 Edge，
  //   下一轮 say 模型就热了，自动回到角色音色。
  if (!(await pingQwen(1200))) {
    ensureQwenReady(180000).catch(() => undefined)
    throw new Error('本地 Qwen3-TTS 未就绪：已后台拉起预热，本次先用兜底')
  }
  // 放宽到 90s：GPU 被别的进程占满时合成可能要 30~40s，30s 会误退 Edge。
  const res = await fetch(QWEN_LOCAL + '/tts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, voice: speaker }),
    signal: AbortSignal.timeout(90000),
  })
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw new Error(`本地 Qwen3-TTS ${res.status} ${detail.slice(0, 120)}`)
  }
  return Buffer.from(await res.arrayBuffer())
}

/** 语音调 OFF 时停掉本地模型、释放显存。下次 say 需要本地音色会由 ensureQwenReady 自动拉起。 */
async function shutdownQwen() {
  qwenReadyPromise = null   // 清掉缓存的 promise，允许下轮重新拉起
  try {
    await fetch(QWEN_LOCAL + '/shutdown', { method: 'POST', signal: AbortSignal.timeout(3000) })
    logLine('本地 Qwen3-TTS 已按语音开关关闭，显存已释放')
  } catch { /* 服务本来就没在跑，忽略 */ }
}

async function synthesizeLocal(text, speaker) {
  // ★ 2026-12-20 本地路恢复：走 Qwen3-TTS 常驻服务。
  return synthesizeQwen(text, speaker)
}

/** 本地流式播报。★ 已退役 —— 见 synthesizeLocal。 */
async function streamLocal(text, speaker) {
  throw new Error('本地流式 TTS 不支持：本地 Qwen3-TTS 走整段，兜底走 Edge')
}

/**
 * 把一句话合成到本地文件，命中缓存就不重复合成。
 * 主路 本地 Qwen3-TTS（wav）→ Edge（mp3）。
 * 返回 { file, bytes, cached, engine, voice, kind, fellBack, error }。
 */
export async function synthesizeToFile(cfg, state, opts) {
  const text = String(opts.text || '')
  const key = normalizeKey(opts.engine)
  const resolved = resolveVoice(key, state)
  const dir = cacheDirOf(cfg)
  const speed = Number(cfg.speed) || 1
  const target = resolved.localKey || resolved.edgeVoice
  const ck = cacheKey({ key, text, target, speed, instructions: '' })
  const ext = resolved.edgeVoice ? '.mp3' : '.wav'
  const file = path.join(dir, ck + ext)
  if (fs.existsSync(file) && fs.statSync(file).size > 0) {
    return { file, bytes: fs.statSync(file).size, cached: true, engine: key, voice: resolved.name, kind: resolved.localKey ? 'local' : 'edge' }
  }

  const pains = []

  // ★ 2026-12-20：本地 Qwen3-TTS 优先（爱弥斯/宁姚/月婵），失败退 Edge。
  if (resolved.localKey) {
    try {
      const wav = await synthesizeQwen(text, resolved.localKey)
      if (wav.length === 0) throw new Error('本地 Qwen3-TTS 返回 0 字节')
      fs.writeFileSync(file, wav)
      return { file, bytes: wav.length, cached: false, engine: key, voice: resolved.name, kind: 'local' }
    } catch (e) {
      pains.push('本地 Qwen3：' + ((e && e.message) || e))
      logLine('本地 Qwen3 失败，退回 Edge：' + ((e && e.message) || e))
    }
  }

  if (resolved.localKey && LOCAL_SPEAKERS.has(resolved.localKey)) {
    // ★ 2026-11-21 本地路退役 —— LOCAL_SPEAKERS 已清空，这个分支永远进不去。
    //   保留是为了不破坏结构；真走进去也会被 synthesizeLocal 抛错。
    pains.push('本地：已退役（2026-11-21）')
  }

  try {
    const fb = await synthesizeEdge(text, {
      voice: opts.voice || cfg.edgeVoice,
      rate: cfg.rate,
      pitch: cfg.pitch,
      volume: cfg.volume,
    })
    const fallback = path.join(dir, cacheKey({ key: 'edge', text, target: fb.voice }) + '.mp3')
    fs.writeFileSync(fallback, fb.audio)
    return {
      file: fallback,
      bytes: fb.audio.length,
      cached: false,
      engine: 'edge',
      voice: fb.voice,
      kind: 'edge',
      fellBack: true,
      error: pains.join('；'),
    }
  } catch (e) {
    pains.push('Edge：' + ((e && e.message) || e))
  }

  throw new Error('合成全断了 —— ' + pains.join('；'))
}

// ── 插件本体 ─────────────────────────────────────────────────────────

export function apply(ctx, config) {
  const cfg = {
    speed: '1',
    voice: DEFAULT_VOICE_KEY,
    edgeVoice: 'zh-CN-XiaoxiaoNeural',
    rate: '+0%',
    pitch: '+0Hz',
    volume: '+0%',
    play: true,
    cacheDir: '',
    ...(config || {}),
  }
  if (!VOICE_DEFS.some((v) => v.key === cfg.voice)) cfg.voice = DEFAULT_VOICE_KEY

  const voiceState = loadState()
  if (!voiceState.voiceEngine) voiceState.voiceEngine = cfg.voice
  voiceState.voiceEngine = normalizeKey(voiceState.voiceEngine)
  let speakQueue = Promise.resolve()

  // ★ 2026-12-21：插件加载/DSH 启动时预热本地 Qwen3-TTS（不阻塞启动，后台等它热好）。
  //   语音开关为 OFF 时不预热——显存留给别的程序；之后 say 真用到本地音色会按需拉起。
  if (voiceState.autoSpeak) ensureQwenReady(60000).catch(() => undefined)
  else logLine('语音开关为 OFF：跳过本地 Qwen3-TTS 预热（say 需要时自动拉起）')

  /** 本地 Qwen3-TTS 优先；无本地音色/本地服务不通则整段走 Edge。 */
  async function speakText(text, engineKey) {
    const key = normalizeKey(engineKey || voiceState.voiceEngine)
    const resolved = resolveVoice(key, voiceState)
    const cloudWhy = ''
    const r = await synthesizeToFile(cfg, voiceState, {
      engine: key,
      text,
      voice: voiceState.voice,
      rate: voiceState.rate,
      pitch: voiceState.pitch,
      volume: voiceState.volume,
    })
    // ★ 整段路径到这里**只合成了文件，还没播**。以前 say.execute 直接 return，
    //   把 played 写成 true —— 于是「文件生成了但一个字没响」也报「已经放出来了」。
    //   现在在这里真的播一遍，播完再报。
    // ★ 占静音窗口 + 播放**一起放进全机音频锁**：锁让这一步可能要等 see-now 念完，
    //   若把占窗留在锁外，等待期间窗口就过期了，AI 自己的声音会被回环当成台词收回去
    //   （issue #33 自激）。playFile 内部会重入同一把锁，不冲突。
    const p = await withAudioLock(async () => {
      // 播之前占一次（覆盖整段播音），播完再占一次（纠偏 ——
      // 合成耗时可能很长，第一次占的窗口已经过期）。
      holdQuietWindow(text, { file: r.file })
      const pr = await playFile(r.file)
      if (!pr.ok) {
        // 播不了就说播不了，别报假信。
        throw new Error('整段合成后播放失败：' + pr.detail + '（文件：' + r.file + '）')
      }
      holdQuietWindow(text, { file: r.file })
      return pr
    })
    // firstMs 必须给个实数：留 undefined 的话 JSON 往返会丢键，
    // DSH 校验报 "value is not lossless JSON"，整次 say 直接失败。
    return { ok: true, streamed: false, engine: r.engine, voice: r.voice, kind: r.kind, bytes: r.bytes, file: r.file, fellBack: r.fellBack, error: r.error || cloudWhy || '', firstMs: -1, played: true }
  }

  const enqueueSpeak = (spoken) => {
    if (!spoken) return
    speakQueue = speakQueue
      .then(async () => {
        try {
          const s = await speakText(spoken)
          if (s.streamed) {
            logLine(`自动播报(流式) ${s.bytes}B 首声${s.firstMs}ms ${s.detail || ''}`)
            return
          }
          // ★ 整段路径：speakText 内部**已经播过了**（见 speakText 里的 playFile）。
          //   这里再播一遍就是双响。之前 speakText 只合成不播、这里负责播，
          //   现在责任搬到了 speakText，这里就不能再播。
          logLine(`自动播报(整段) ${s.bytes}B ${s.file || ''}`)
        } catch (e) {
          ctx.logger?.warn?.('[feiyu-voice] 自动播报失败：' + ((e && e.message) || e))
        }
      })
      .catch(() => undefined)
  }

  // 每条 assistant 消息落盘后触发；只念顶层会话，子会话/子代理不念。
  ctx.on('session/event', (session, event) => {
    try {
      if (!voiceState.autoSpeak) return
      if (!event || event.type !== 'assistant/message') return
      const header = session && session.header
      if (header && (header.parentSession || header.origin === 'subagent')) return
      if (event.data && event.data.interrupted) return
      // ★ 先判断"这条值不值得念"：带表格/代码块/一堆路径的长文不念。
      //   2026-11-29 实测：不判这一下，autoSpeak 会整段念我的诊断文（那条音频 333KB），
      //   和 see-now 正在说的那句撞在一起（同时 2 个 ffplay）。
      if (!shouldSpeak(event.data && event.data.message, voiceState.maxChars)) return
      enqueueSpeak(speechOf(event.data && event.data.message, voiceState.maxChars))
    } catch { /* 观察者失败不能影响回合 */ }
  })

  /**
   * ★ 文件队列：接 see-now 递过来的"要念的话"。
   *
   * 为什么是文件而不是 HTTP（这是今天最贵的一课）：
   *   see-now 的适配器和 feiyu-voice 跑在**不同进程**里，
   *   两边想通话就得找宿主端口；而宿主端口每次重启都变（今天变过八次），
   *   适配器里 `DSH_WEB_URL` 又是空的、扫端口要 2.7 秒。
   *
   *   这条链真正需要的只是"把一段文本递给另一个进程"。
   *   那就一个目录、一个文件 —— 不碰网络、不猜端口、不依赖环境变量。
   *
   * 协议（和 see-now/feiyu-voice-adapter.mjs 对好）：
   *   `~/.dsh/feiyu-voice/say-queue/*.json` → `{text, at}`
   *   读到一个就念一个，念完删掉。超过 2 分钟没处理的直接清掉（别念过期的）。
   *
   * 每 400ms 看一眼：够快（听不出延迟），也不会空转烧 CPU。
   */
  const SAY_QUEUE = path.join(
    process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
    'feiyu-voice', 'say-queue',
  )
  let draining = false
  const drainSayQueue = async () => {
    if (draining) return
    draining = true
    try {
      let names = []
      try { names = fs.readdirSync(SAY_QUEUE).filter((n) => n.endsWith('.json')).sort() } catch { return }
      for (const n of names) {
        const f = path.join(SAY_QUEUE, n)
        let job = null
        try { job = JSON.parse(fs.readFileSync(f, 'utf8')) } catch { /* 半截文件，下轮再读 */ }
        if (!job || typeof job.text !== 'string' || !job.text.trim()) {
          try { fs.rmSync(f, { force: true }) } catch { /* ignore */ }
          continue
        }
        // 过期的别念：两分钟前的话，念出来只会让人困惑
        if (job.at && Date.now() - Number(job.at) > 120_000) {
          try { fs.rmSync(f, { force: true }) } catch { /* ignore */ }
          continue
        }
        // 先删再念：念的时候崩了也不会无限重播同一句
        try { fs.rmSync(f, { force: true }) } catch { /* ignore */ }
        try {
          enqueueSpeak(String(job.text).trim())
        } catch { /* ignore */ }
      }
    } finally {
      draining = false
    }
  }
  try { fs.mkdirSync(SAY_QUEUE, { recursive: true }) } catch { /* ignore */ }
  const sayTimer = setInterval(() => { drainSayQueue().catch(() => {}) }, 400)
  sayTimer.unref?.()

  // HTTP：给页面上按钮读写状态；顺手留一个手动「念一句」和两个查询口。
  const releaseVoiceRoute = ctx.webServer?.register?.({
    kind: 'prefix',
    path: '/feiyu-voice',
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
        return send(400, { error: 'bad url' })
      }
      const p = url.pathname.replace(/^\/feiyu-voice/, '') || '/'
      try {
        if (p === '/state' && req.method === 'GET') return send(200, { ...voiceState, voices: voiceList(voiceState) })
        if (p === '/state' && req.method === 'POST') {
          const body = await readJson()
          if (typeof body.autoSpeak === 'boolean') {
            const wasOn = voiceState.autoSpeak
            voiceState.autoSpeak = body.autoSpeak
            // ★ 2026-12-21 联动：语音 ON→OFF 停掉本地模型释放显存；OFF→ON 重新预热拉起。
            if (wasOn && !body.autoSpeak) shutdownQwen().catch(() => undefined)
            if (!wasOn && body.autoSpeak) ensureQwenReady(90000).catch(() => undefined)
          }
          if (typeof body.voice === 'string' && body.voice.trim()) voiceState.voice = body.voice.trim()
          if (typeof body.voiceEngine === 'string' && VOICE_DEFS.some((v) => v.key === body.voiceEngine)) {
            voiceState.voiceEngine = body.voiceEngine
            // ★ 2026-12-21：切到角色音色时后台预热本地模型（不阻塞请求，等 say 用时已热）。
            const rv = resolveVoice(body.voiceEngine, voiceState)
            if (rv.localKey) ensureQwenReady(180000).catch(() => undefined)
          }
          if (Number.isFinite(Number(body.maxChars)) && Number(body.maxChars) >= 40) {
            voiceState.maxChars = Math.floor(Number(body.maxChars))
          }
          saveState(voiceState)
          return send(200, { ...voiceState, voices: voiceList(voiceState) })
        }
        if (p === '/voices' && req.method === 'GET') {
          return send(200, { current: voiceState.voiceEngine, voices: voiceList(voiceState) })
        }
        if (p === '/status' && req.method === 'GET') {
          let local = { ok: false, voices: [] }
          try {
            const rr = await fetch(QWEN_LOCAL + '/health', { signal: AbortSignal.timeout(1500) })
            if (rr.ok) local = await rr.json()
          } catch { /* local server down */ }
          return send(200, { mode: 'local-qwen3-tts', local })
        }
        if (p === '/speak' && req.method === 'POST') {
          const body = await readJson()
          const text = String(body.text || '').slice(0, 2000).trim()
          if (!text) return send(400, { error: 'text required' })
          const engine = typeof body.engine === 'string' && VOICE_DEFS.some((v) => v.key === body.engine)
            ? body.engine
            : voiceState.voiceEngine
          const s = await speakText(text, engine)
          return send(200, { ok: true, ...s })
        }
        return send(404, { error: 'no such route: ' + p })
      } catch (e) {
        return send(500, { error: ((e && e.message) || e).toString() })
      }
    },
  })
  if (releaseVoiceRoute) ctx.on('dispose', () => releaseVoiceRoute())

  try {
    ctx.logger?.info?.('[feiyu-voice] 本地 Qwen3-TTS: ' + QWEN_LOCAL + '；' + notes.join('；'))
  } catch { /* 没 logger 就算 */ }

  ctx.tools.register(
    defineTool({
      name: 'say',
      description:
        '让本机扬声器真的说出这句话（文本转语音）。' +
        '什么时候用：主人需要「听见」而不是「看见」的时刻——收工提醒、失败道歉、彩蛋台词、' +
        '一段值得朗读的短句、被问到「你会说话吗」。' +
        '什么时候别用：普通回复不要念（会打断主人）；长文别整段念（回合会被播放拖慢）；' +
        '一次只念要点，不要复述整段回复。' +
        '输出会带回音频路径；play=false 时只合成不播放。',
      parameters: {
        text: {
          type: 'string',
          description: '要说的话（纯文本，1–2000 字）。不要带 Markdown 标记。',
        },
        engine: {
          type: 'string',
          description:
            '音色 key：dafeiyu-crop（大肥鱼·机灵版，默认）/ dafeiyu-muddled（大肥鱼·迷糊版）/ ' +
            'aemeath（爱弥斯）/ ningyao（宁姚）/ yuechan（月婵）/ edge（微软小艺兜底）。',
        },
        rate: { type: 'string', description: '语速，仅 Edge 兜底生效，如 +10% 或 -10%。' },
        pitch: { type: 'string', description: '音高，仅 Edge 兜底生效，如 +2Hz 或 -2Hz。' },
        volume: { type: 'string', description: '音量，如 +10% 或 -10%。' },
        play: { type: 'boolean', description: '是否直接播放，默认跟随插件配置（通常为 true）。' },
        save: { type: 'string', description: '另存一份到指定路径（例如 .mp3 文件）。' },
      },
      output: {
        // ★ 输出 schema 用最宽松的写法：具体字段由 render 自己读。
        //   教训（2026-10-26）：DSH 的 value schema DSL 不接受 `required` 关键字，
        //   写严格 schema 会让整条插件 JsonSchemaError 不激活。
        schema: { type: 'object', properties: {}, additionalProperties: true },
        render: (_args, value) => [
          {
            type: 'text',
            text:
              `说完了（${value.voice || value.engine}，` +
              `${Math.round((value.bytes || 0) / 1024)}KB）` +
              (value.played ? '，已经放出来了。' : '，只合成没播放。') +
              (value.saved ? ` 另存：${value.saved}` : '') +
              (value.note ? ` ${value.note}` : ''),
          },
        ],
      },
      async execute(args) {
        const text = String(args.text ?? '').trim()
        if (!text) throw new Error('say: text 不能为空')
        if (text.length > 2000) throw new Error('say: 一次最多 2000 字，长文请分段')

        const wantPlay = args.play === undefined ? cfg.play : Boolean(args.play)
        const engine = typeof args.engine === 'string' && VOICE_DEFS.some((v) => v.key === args.engine)
          ? args.engine
          : voiceState.voiceEngine

        let note = ''
        let file = ''
        let bytes = 0
        let voice = ''
        let kind = ''

        // 要立刻播、又不要求存档：走流式，首包一到就响。
        if (wantPlay && !args.save) {
          try {
            const s = await speakText(text, engine)
            // ★ 2026-11-27 修：这里以前写 `played = s.streamed === true`，是错的。
            //   speakText 退回 Edge 的**整段**路径时，它内部已经 withAudioLock → playFile
            //   播完才 return（见 speakText 里 withAudioLock(async () => { holdQuietWindow…; playFile… })）。
            //   所以 streamed=false 那一路**同样放出声了**，旧写法把它判成"尚未播放"，
            //   连带 note 也说"整段合成，尚未播放"——声音在响，状态字段却在说没放。
            //   判据应该是 speakText 有没有走到"播完才 return"，两条路都是，故一律 played。
            const playedHere = true
            return clean({
              spoken: true,
              engine: s.engine,
              voice: s.voice,
              kind: s.kind || (s.engine === 'edge' ? 'edge' : 'local'),
              file: s.file || '',
              bytes: Number(s.bytes) || 0,
              played: playedHere,
              streamed: !!s.streamed,
              firstMs: Number(s.firstMs) >= 0 ? Number(s.firstMs) : -1,
              note: (s.streamed && Number(s.firstMs) >= 0 ? `（流式播放，首声 ${s.firstMs}ms）` : '') ||
                (s.fellBack ? '（主路不通，用了 Edge，已播完）' : '') ||
                (s.error ? `（云端不通：${String(s.error).slice(0, 60)}，已退回 Edge 播完）` : '') ||
                '',
            })
          } catch (e) {
            logLine('流式/整段都失败，退回 SAPI：' + ((e && e.message) || e))
            note = '（云端不通，用了系统音色）'
          }
        }

        if (!note) {
          try {
            const r = await synthesizeToFile(cfg, voiceState, {
              engine,
              text,
              voice: args.voice || voiceState.voice,
              rate: String(args.rate || cfg.rate),
              pitch: String(args.pitch || cfg.pitch),
              volume: String(args.volume || cfg.volume),
            })
            file = r.file
            bytes = r.bytes
            voice = r.voice
            kind = r.kind
            if (r.fellBack) note = '（主路不通，用了 Edge）'
            else if (r.cached) note = '（用了缓存）'
          } catch (e) {
            // 全断 → Windows SAPI 离线兜底。兜底也失败就把两个错都报出来。
            const s = await speakSapi(text, {})
            if (!s.ok) throw new Error(`合成全断了（${(e && e.message) || e}），SAPI 兜底也失败（${s.detail}）`)
            file = s.wav
            bytes = fs.existsSync(file) ? fs.statSync(file).size : 0
            voice = 'windows-sapi-zh'
            kind = 'sapi'
            note = '（云端和 Edge 都不通，用了系统音色）'
            let saved
            if (args.save) {
              saved = path.resolve(args.save)
              fs.mkdirSync(path.dirname(saved), { recursive: true })
              fs.copyFileSync(file, saved)
            }
            return clean({ spoken: true, engine: 'sapi', voice, kind, file, bytes, played: true, ...(saved ? { saved } : {}), note })
          }
        }

        let played = false
        // ★ 这条（带 save 或 play=false 之外的落盘播放）同样要走全机音频锁，
        //   否则会和 see-now 的朗读同时起 ffplay 叠音；占静音窗也一起放进锁里，
        //   避免等锁期间窗口过期、AI 自己的声音被回环当台词收回去（issue #33 自激）。
        if (wantPlay && file) {
          const p = await withAudioLock(async () => {
            holdQuietWindow(text, { file })
            const pr = await playFile(file)
            if (pr.ok) holdQuietWindow(text, { file })
            return pr
          })
          if (p.ok) played = true
          else note = (note ? note + '；' : '') + '播放失败：' + p.detail + '（文件已生成）'
        }

        let saved
        if (args.save && file) {
          saved = path.resolve(args.save)
          fs.mkdirSync(path.dirname(saved), { recursive: true })
          fs.copyFileSync(file, saved)
        }

        return clean({ spoken: true, engine, voice, kind, file, bytes, played, ...(saved ? { saved } : {}), note })
      },
      presentCall: (args) => ({
        card: 'generic',
        title: '说话',
        kind: 'other',
        rawInput: { text: args.text, engine: args.engine },
      }),
    }),
  )
}
