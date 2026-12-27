// lib/voices.mjs —— 音色登记表。
//
// 一个音色 = 一个 key（页面按钮、say 的 engine 参数都用它）。
// 每个 key 说清「去哪儿合成」：Breeze 的 voice_id / 本地 IndexTTS2 的 speaker / Edge 的 ShortName。
//
// 三种来源：
//   breeze —— 云端。官方目录音色（大肥鱼两版）ID 固定；克隆出来的角色音色 ID 存在
//             state.clones 里（克隆是运行时动作，ID 不可能写死在这）。
//   local  —— 本机 IndexTTS2（tts_server.py）。占显存、起得慢，只当 Breeze 不通时的兜底。
//   edge   —— 微软朗读接口，零 key。断网前的最后一条在线退路。
//
// 加新角色：往 VOICE_DEFS 里加一行；要让它在云端出声，再跑一次 clone 脚本拿 voice_id。
// 数组顺序 = 页面上按钮的顺序。

import path from 'node:path'
import fs from 'node:fs'

const WORKSPACE = 'D:\\dsh-workspace'

/** 克隆参考音频（越干净越好，8~15 秒纯人声最稳）。 */
export const CLONE_REFS = {
  aemeath: path.join(WORKSPACE, 'dsh-feiyu-voice', 'assets', 'aemeath_v10.wav'),
  aemeath_long: path.join(WORKSPACE, '_voice', 'Aemeath', 'ref_aemeath.wav'),
  ningyao: path.join(WORKSPACE, '_voice', 'NingYao', 'ny_ref_final.wav'),
  // 月婵的 yc_ref_final.wav 被服务端检测成日语（save 时 422 语言不匹配），
  // 换 cand1 之后检测为中文、存音色成功（2026-11-17 实测）。
  yuechan: path.join(WORKSPACE, '_voice', 'YueChan', 'yc_ref_cand1.wav'),
  yuechan_long: path.join(WORKSPACE, '_voice', 'YueChan', 'yc_ref_final.wav'),
}

/** 默认参考音频（克隆时用哪一个）。 */
export function cloneRefFor(key) {
  const prefer = { aemeath: 'aemeath_long', ningyao: 'ningyao', yuechan: 'yuechan' }[key]
  const p = CLONE_REFS[prefer] || CLONE_REFS[key]
  return p && fs.existsSync(p) ? p : null
}

export const VOICE_DEFS = [
  {
    key: 'aemeath',
    name: '爱弥斯',
    desc: '本地 Qwen3-TTS 克隆（鸣潮）',
    local: 'aemeath',
    localKey: 'aemeath',
    clone: { gender: 'female', age: 'young', tone: ['gentle', 'warm'] },
  },
  {
    key: 'ningyao',
    name: '宁姚',
    desc: '本地 Qwen3-TTS 克隆（剑来·翻配）',
    local: 'ningyao',
    localKey: 'ningyao',
    clone: { gender: 'female', age: 'young', tone: ['calm', 'precise'] },
  },
  {
    key: 'yuechan',
    name: '月婵',
    desc: '本地 Qwen3-TTS 克隆（翻配）',
    local: 'yuechan',
    localKey: 'yuechan',
    clone: { gender: 'female', age: 'young', tone: ['gentle', 'measured'] },
  },
  {
    key: 'edge',
    name: '微软小艺',
    desc: '零 key 在线兜底（zh-CN-XiaoxiaoNeural）',
    edge: 'zh-CN-XiaoxiaoNeural',
  },
]

const BY_KEY = new Map(VOICE_DEFS.map((v) => [v.key, v]))

export const DEFAULT_VOICE_KEY = 'dafeiyu-crop'

/**
 * 老状态里的 voiceEngine 可能是 'edge' / 'aemeath' / 'ningyao' / 'yuechan'，
 * 也可能干脆没设。返回一个现在认得的 key，绝不返回空。
 */
export function normalizeKey(key) {
  const k = String(key || '').trim()
  if (BY_KEY.has(k)) return k
  // 老名字 → 新 key（同名，纯为兼容）
  if (k === 'aemeath' || k === 'ningyao' || k === 'yuechan') return k
  return DEFAULT_VOICE_KEY
}

/**
 * 一个 key 到底怎么合成：
 *   { breezeId } 云端
 *   { edgeVoice } Edge
 * state.clones 里克隆出来的 ID 优先于登记表里的官方 ID（用户自己存的那份更贴心）。
 *
 * ★ 2026-11-21 改：去掉「本地优先」（localFirst）。
 *   原来克隆音色（宁姚/爱弥斯/月婵）默认走本机 IndexTTS2 —— 主人说本地 TTS「太卡了」，
 *   所以整条本地路（tts_server.py / 8766 端口 / LOCAL_SPEAKERS）全部退役。
 *   现在只有两条路：**云端 Breeze** → **微软 Edge 小艺**。
 *   克隆音色的云端 ID 存在 state.clones 里；没有的话就走 Edge。
 */
export function resolveVoice(key, state) {
  const def = BY_KEY.get(normalizeKey(key)) || BY_KEY.get(DEFAULT_VOICE_KEY)
  const cloned = state && state.clones && state.clones[def.key]
  // ★ 2026-12-21：云端 Breeze 全部移除。本地 Qwen3-TTS 优先，其余走 Edge。
  if (def.localKey) return { key: def.key, name: def.name, localKey: def.localKey }
  if (def.edge) return { key: def.key, name: def.name, edgeVoice: def.edge }
  return { key: 'edge', name: BY_KEY.get('edge').name, edgeVoice: BY_KEY.get('edge').edge }
}

/** 给页面/工具用的清单：每个 key 现在实际走哪条路。 */
export function voiceList(state) {
  return VOICE_DEFS.map((def) => {
    const r = resolveVoice(def.key, state)
    return {
      key: def.key,
      name: def.name,
      desc: def.desc,
      via: r.localKey ? 'local' : 'edge',
    }
  })
}
