// lib/state.mjs —— 麦克风开关的状态（跨页面、跨重启都记得）。
//
// 放在 ~/.dsh/mic/state.json：页面上的按钮改它，host 半侧读它决定「要不要有
// 一个捕获进程在跑」。
//
// ★ 为什么不把状态塞进 see-now 的见-now.json：
//   2026-11-21 主人裁定「麦克风」和「听电脑」是两件事，两个插件各管各的开关。
//   共用一个配置文件，就意味着装一个插件会写下另一个插件的键 —— 卸载一个，
//   另一个的开关会莫名其妙地掉回默认值。
//
// ★ 这个文件是**判断开关的唯一依据**，进程表不是。
//   「有个 python 在跑」不等于「用户在听」：崩溃后的僵尸、手动起的调试进程、
//   另一个插件起的捕获，都会让进程表看起来很忙。反过来，用户点了开但进程
//   起不来，也不能让按钮显示 ON —— 所以 `running` 是**每次问的时候现算**的，
//   不进这个文件（见 index.mjs 的 snapshot()）。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const DIR = path.join(DSH_HOME, 'mic')
const FILE = path.join(DIR, 'state.json')

export const DEFAULTS = {
  /** 开关：开启后常驻听麦克风，一句话转成文字写进聊天流。 */
  on: false,
  /** 输入设备号（sounddevice 的下标）。null = 系统默认麦克风。 */
  device: null,
  /** 引擎：'http' = 共用 ASR 服务（省内存，推荐）；'local' = 自带模型。 */
  engine: 'http',
  /** http 模式的服务地址。 */
  url: 'http://127.0.0.1:8109',
  /** 音量门槛（RMS），滤掉环境噪声。 */
  threshold: 0.004,
  /** 回声消除：**默认关**。见 lib/capture.mjs 里的长注释。 */
  aec: false,
}

export function stateFile() {
  return FILE
}

export function stateDir() {
  return DIR
}

export function loadState() {
  try {
    return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }
  } catch {
    return { ...DEFAULTS }
  }
}

export function saveState(s) {
  try {
    fs.mkdirSync(DIR, { recursive: true })
    fs.writeFileSync(FILE, JSON.stringify(s, null, 2), 'utf8')
    return true
  } catch {
    return false
  }
}
