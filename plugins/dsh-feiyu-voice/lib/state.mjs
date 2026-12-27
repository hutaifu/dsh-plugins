// lib/state.mjs —— 语音开关的状态（跨页面、跨重启都记得）。
//
// 放在 ~/.dsh/feiyu-voice/state.json：页面上的按钮改它，host 每次要播报前读它。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const DIR = path.join(DSH_HOME, 'feiyu-voice')
const FILE = path.join(DIR, 'state.json')

export const DEFAULTS = {
  /** 开关：开启后每条助手回复自动念一遍。 */
  autoSpeak: false,
  /** 语音引擎：'edge' = 微软在线（快、稳）；'aemeath' = 本地 IndexTTS2（像爱弥斯、慢）。 */
  voiceEngine: 'edge',
  voice: 'zh-CN-XiaoxiaoNeural',
  rate: '+0%',
  pitch: '+0Hz',
  volume: '+0%',
  /** 自动播报最多的字数（长回复只念开头，别把人吵死）。 */
  maxChars: 500,
}

export function stateFile() {
  return FILE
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
