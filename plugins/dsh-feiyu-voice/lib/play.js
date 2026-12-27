// lib/play.js —— 把音频放出来，以及断网时的 SAPI 兜底。
//
// 播放优先用 ffplay（video-watch 那套装在 ~/.video-watch/tools）：`-nodisp -autoexit`
// 没有窗口、播完自己退出，比 MCI 稳。MCI（winmm）留作兜底：它在 Node spawn 出来的
// PowerShell 里实测会卡死在 `play ... wait`，所以只当最后一条路。
//
// SAPI 是「没网」时的合成兜底：System.Speech 写 wav 再 SoundPlayer 播，离线可用。

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { withAudioLock } from './play-lock.mjs'

const TOOLS_ROOT = path.join(os.homedir(), '.video-watch', 'tools')

/** 在 ~/.video-watch/tools 下找 ffplay.exe（video-watch-plus 装的那套）。 */
export function findFfplay() {
  try {
    const dirs = fs.readdirSync(TOOLS_ROOT).filter((d) => d.startsWith('ffmpeg-')).sort()
    for (const d of dirs.reverse()) {
      const p = path.join(TOOLS_ROOT, d, 'bin', 'ffplay.exe')
      if (fs.existsSync(p)) return p
    }
  } catch { /* 没装就没有 */ }
  const onPath = spawnSync('where.exe', ['ffplay.exe'], { encoding: 'utf8' })
  const line = (onPath.stdout || '').split(/\r?\n/).find((l) => l.trim().toLowerCase().endsWith('.exe'))
  return line ? line.trim() : null
}

/** stderr 里出现这些 = 音频设备初始化失败：ffplay 可能照样 exit 0，但一声没响。 */
function audioErrRe(text) {
  return /Could not initialize|SDL audio|No available audio|directsound|dsound|winmm|audio device/i.test(text || '')
}

/** 失败判据要能事后回看：stderr 摘要 append 到插件家目录的 play.err.log。 */
function logErr(tag, detail) {
  try {
    const home = process.env.FEIYU_VOICE_HOME || path.dirname(import.meta.dirname)
    fs.appendFileSync(path.join(home, 'play.err.log'),
      new Date().toISOString() + ' [' + tag + '] ' + String(detail).slice(0, 500) + '\n', 'utf8')
  } catch { /* 日志尽力而为，绝不拖垮主路径 */ }
}

/** ffprobe 与 ffplay 同目录。返回 { probeExists, dur }：dur=null 且 probe 在 = 文件解不出音频。 */
function ffprobeInfo(file) {
  const ffplay = findFfplay()
  const probe = ffplay ? path.join(path.dirname(ffplay), 'ffprobe.exe') : null
  const exists = !!(probe && fs.existsSync(probe))
  if (!exists) return { probeExists: false, dur: null }
  try {
    const r = spawnSync(probe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
      { encoding: 'utf8', timeout: 10000, windowsHide: true })
    const d = parseFloat((r.stdout || '').trim())
    return { probeExists: true, dur: Number.isFinite(d) && d > 0 ? d : null }
  } catch { return { probeExists: true, dur: null } }
}

/** 播放一个音频文件，等它播完。返回 { ok, detail }。
 *  ★ 包在全机音频锁里：see-now 的适配器和 say 共用这份 play.js，没有这道锁，
 *  两边各起一个 ffplay 就会叠音（主人报的重合）。 */
export async function playFile(file) {
  return withAudioLock(() => playFileInner(file))
}

async function playFileInner(file) {
  if (!fs.existsSync(file)) return { ok: false, detail: '文件不存在：' + file }

  const ffplay = findFfplay()
  if (ffplay) {
    const { probeExists, dur } = ffprobeInfo(file)
    // 哨兵判据一：ffprobe 在场却解不出时长 = 不是能播的音频。ffplay 对烂文件也 exit 0，
    // 这里必须提前拦住，而且不许掉进 MCI（MCI 放垃圾照样是白等一场）。
    if (probeExists && dur === null) {
      logErr('playFile', 'undecodable (ffprobe no duration): ' + file)
      return { ok: false, detail: '文件解不出音频时长：' + path.basename(file) }
    }
    const r = await runProcess(
      ffplay,
      ['-nodisp', '-autoexit', '-loglevel', 'error', '-volume', '100', file],
      { timeoutMs: 600000 },
    )
    // 三条判据（OR）：exit≠0 / stderr 有音频初始化失败 / 实播时长远短于文件时长。
    // 单条 stderr 警告不算失败 —— 否则 ffplay 其实响了却被判死、掉进 MCI 再放一遍（双响）。
    if (r.code === 0) {
      const aerr = audioErrRe(r.stderr)
      const short = !!(dur && dur > 0.5 && r.ms < dur * 1000 - 2500)
      if (!aerr && !short) return { ok: true, detail: 'ffplay' }
      logErr('playFile', 'exit0 but ' + (aerr ? 'audio-init-error' : 'duration-short')
        + ' dur=' + (dur ?? '?') + 's ms=' + r.ms + ' stderr: ' + (r.stderr || ''))
    } else {
      logErr('playFile', 'exit ' + r.code + ' ms=' + r.ms + ' stderr: ' + (r.stderr || ''))
    }
    // 判为失败才试 MCI 兜底（可能双响，但前提是 ffplay 真没响）。
  }

  const mci = await playMci(file)
  if (mci.ok) return mci
  return {
    ok: false,
    detail: (ffplay ? 'ffplay 失败；' : '没有 ffplay；') + 'MCI：' + mci.detail,
  }
}

/**
 * 流式播放：把 PCM16 LE mono 字节流（async-iterable<Uint8Array>）泵进
 * ffplay 的 stdin —— 首批字节到达即开唱，不等整段合成完。
 * 返回 { ok, detail }。没有 ffplay 时直接 ok:false，调用方退回整段 playFile 路径
 * （MCI 不支持管道，帮不上这个忙）。
 *
 * sampleRate 必须和上游一致：本地 IndexTTS2 出 22050，
 * Breeze 的流式 pcm 是 24000（它原生 24kHz）。给错了就是快放/慢放。
 */
export async function playPcmStream(byteIterator, { sampleRate = 22050 } = {}) {
  return withAudioLock(() => playPcmStreamInner(byteIterator, { sampleRate }))
}

async function playPcmStreamInner(byteIterator, { sampleRate = 22050 } = {}) {
  const ffplay = findFfplay()
  if (!ffplay) return { ok: false, detail: 'no ffplay' }

  let child
  try {
    // 注意：ffplay 不认 ffmpeg 的 -ac 选项（会报 Option not found 秒退）。
    // s16le 裸管道配 -ar 即可，声道默认 mono。
    child = spawn(
      ffplay,
      ['-nodisp', '-autoexit', '-loglevel', 'error', '-f', 's16le', '-ar', String(sampleRate), '-volume', '100', '-i', 'pipe:0'],
      { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true },
    )
  } catch (e) {
    return { ok: false, detail: 'spawn: ' + e.message }
  }

  let stderrBuf = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (d) => { stderrBuf = (stderrBuf + d).slice(-8000) })

  const stdin = child.stdin
  // EPIPE = 播放器提前退出/被截断，属正常情况，泵循环自己会停。
  stdin.on('error', () => {})
  const closed = new Promise((resolve) => child.on('close', (code) => resolve(code)))
  const timer = setTimeout(() => { try { child.kill() } catch { /* 已退出 */ } }, 600000)

  let bytes = 0
  const t0 = Date.now()
  try {
    for await (const chunk of byteIterator) {
      if (stdin.destroyed) break
      if (chunk && chunk.length) {
        bytes += chunk.length
        if (!stdin.write(chunk)) {
          await new Promise((r) => {
            stdin.once('drain', r)
            stdin.once('close', r)
            stdin.once('error', r)
          })
        }
      }
    }
  } catch { /* 上游断了：能播的已经播了 */ }
  try { stdin.end() } catch { /* 已关 */ }

  const code = await closed
  clearTimeout(timer)
  const ms = Date.now() - t0
  // 16bit mono = sampleRate×2 字节/秒。喂了 ≥1s 的料却秒退 = 没真播。
  const estSec = bytes / (sampleRate * 2)
  if (code !== 0) {
    logErr('playPcmStream', 'exit ' + code + ' ms=' + ms + ' bytes=' + bytes + ' stderr: ' + stderrBuf)
    return { ok: false, detail: 'ffplay-stream exit ' + code }
  }
  if (audioErrRe(stderrBuf)) {
    logErr('playPcmStream', 'audio-init-error ms=' + ms + ' bytes=' + bytes + ' stderr: ' + stderrBuf)
    return { ok: false, detail: 'ffplay-stream audio init failed' }
  }
  if (estSec >= 1 && ms < estSec * 1000 - 2500) {
    logErr('playPcmStream', 'duration-short est=' + estSec.toFixed(2) + 's ms=' + ms + ' stderr: ' + stderrBuf)
    return { ok: false, detail: 'ffplay-stream ended early (' + ms + 'ms vs ' + estSec.toFixed(1) + 's audio)' }
  }
  return { ok: true, detail: 'ffplay-stream' }
}

/** 跑一个子进程并等它退出。返回 { code, err, stderr, ms }；stderr 截尾部 8KB，防溢出。 */
function runProcess(cmd, args, { timeoutMs = 120000 } = {}) {
  return new Promise((resolve) => {
    let child
    const t0 = Date.now()
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
    } catch (e) {
      resolve({ code: -1, err: e.message, stderr: '', ms: 0 })
      return
    }
    let stderrBuf = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (d) => { stderrBuf = (stderrBuf + d).slice(-8000) })
    const done = (code, err) => resolve({ code, err: err || '', stderr: stderrBuf, ms: Date.now() - t0 })
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* 已退出 */ }
      done(-2, 'timeout')
    }, timeoutMs)
    child.on('close', (code) => {
      clearTimeout(timer)
      done(code, '')
    })
    child.on('error', (e) => {
      clearTimeout(timer)
      done(-1, e.message)
    })
  })
}

const MCI_PS = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class FeiyuMci {
  [DllImport("winmm.dll", CharSet = CharSet.Unicode)]
  public static extern int mciSendString(string command, System.Text.StringBuilder ret, int retLen, IntPtr hwnd);
  public static int Send(string command) { return mciSendString(command, null, 0, IntPtr.Zero); }
}
'@
$file = $args[0]
$r = [FeiyuMci]::Send('open "' + $file + '" type mpegvideo alias feiyu')
if ($r -ne 0) { throw ("mci open failed: " + $r) }
$r = [FeiyuMci]::Send('play feiyu wait')
if ($r -ne 0) { [FeiyuMci]::Send('close feiyu') | Out-Null; throw ("mci play failed: " + $r) }
[FeiyuMci]::Send('close feiyu') | Out-Null
Write-Output 'ok'
`

function playMci(file) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feiyu-mci-'))
  const ps1 = path.join(dir, 'mci.ps1')
  fs.writeFileSync(ps1, '\uFEFF' + MCI_PS, 'utf8')
  return runProcess(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, file],
    { timeoutMs: 30000 },
  ).then((r) => ({
    ok: r.code === 0,
    detail: r.code === 0 ? 'mci' : r.err || 'mci exit ' + r.code,
  }))
}

const SAPI_PS = `
$ErrorActionPreference = 'Stop'
$wav = $args[0]
$txt = [System.IO.File]::ReadAllText($args[1], [System.Text.Encoding]::UTF8)
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$zh = $s.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -like 'zh*' -and $_.Enabled } | Select-Object -First 1
if ($zh) { $s.SelectVoice($zh.VoiceInfo.Name) }
$s.SetOutputToWaveFile($wav)
$s.Speak($txt)
$s.Dispose()
$p = New-Object System.Media.SoundPlayer $wav
$p.PlaySync()
Write-Output 'ok'
`

/**
 * 断网兜底：用 Windows SAPI 合成 wav 并播放。返回 { ok, detail, wav }。
 * SAPI 音色（Huihui 之类）机械但离线可用，是保底不是主菜。
 */
export async function speakSapi(text, { wavPath } = {}) {
  return withAudioLock(() => speakSapiInner(text, { wavPath }))
}

async function speakSapiInner(text, { wavPath } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feiyu-sapi-'))
  const txt = path.join(dir, 'say.txt')
  const wav = wavPath || path.join(dir, 'say.wav')
  fs.writeFileSync(txt, String(text), 'utf8')
  const ps1 = path.join(dir, 'sapi.ps1')
  fs.writeFileSync(ps1, '\uFEFF' + SAPI_PS, 'utf8')
  const r = await runProcess(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, wav, txt],
    { timeoutMs: 300000 },
  )
  if (r.code === 0) return { ok: true, detail: 'sapi', wav }
  return { ok: false, detail: r.err || 'sapi exit ' + r.code, wav }
}
