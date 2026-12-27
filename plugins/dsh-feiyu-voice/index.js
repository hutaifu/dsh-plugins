// dsh-feiyu-voice —— 大肥鱼的嗓子。
//
// ── 它做什么 ──
//   给 agent 一个 `say` 工具：一句话就真的从扬声器里出来。
//   主路是微软 Edge TTS 的神经音色（零 key、免费、中文自然），
//   断网时自动回退 Windows SAPI 的本地中文音色（机械但离线可用）。
//   合成本地缓存（同样的话不重复联网），播放走 Windows 原生 MCI。
//
// ── 边界 ──
//   ✗ 不是「自动朗读每条回复」—— 那需要一个设置面板和前端播放器，
//     这里只做 agent 主动开口。要自动朗读，装 @memef1f1y/dsh-plugin-tts 那类 UI 插件。
//   ✗ 不碰麦克风（那是语音输入，另一件事：dsh-voice-scribe / 官方 voice-input bundle）。
//   ✗ 不出门联网做别的事：只连 speech.platform.bing.com 一个端点。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { synthesizeEdge } from './lib/edge-tts.js'
import { playFile, speakSapi } from './lib/play.js'

export const name = 'dsh-feiyu-voice'
export const inject = ['tools']

export const Config = z.object({
  voice: z.string().default('zh-CN-XiaoxiaoNeural').description('默认音色（Edge TTS ShortName）'),
  rate: z.string().default('+0%').description('默认语速，如 +10% / -10%'),
  pitch: z.string().default('+0Hz').description('默认音高，如 +2Hz / -2Hz'),
  volume: z.string().default('+0%').description('默认音量，如 +10% / -10%'),
  play: z.boolean().default(true).description('say 之后是否直接播出来'),
  cacheDir: z.string().default('').description('合成缓存目录；留空用系统临时目录'),
})

function cacheDirOf(cfg) {
  const dir = cfg.cacheDir || path.join(os.tmpdir(), 'dsh-feiyu-voice')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function cacheKey({ text, voice, rate, pitch, volume }) {
  return createHash('sha1')
    .update([voice, rate, pitch, volume, text].join('\u0000'))
    .digest('hex')
}

/** 把一句话合成到本地 mp3，命中缓存就不联网。返回 { file, bytes, cached, voice }。 */
export async function synthesizeToFile(cfg, opts) {
  const dir = cacheDirOf(cfg)
  const key = cacheKey(opts)
  const file = path.join(dir, key + '.mp3')
  if (fs.existsSync(file) && fs.statSync(file).size > 0) {
    return { file, bytes: fs.statSync(file).size, cached: true, voice: opts.voice }
  }
  const { audio, voice } = await synthesizeEdge(opts.text, {
    voice: opts.voice,
    rate: opts.rate,
    pitch: opts.pitch,
    volume: opts.volume,
  })
  fs.writeFileSync(file, audio)
  return { file, bytes: audio.length, cached: false, voice }
}

export function apply(ctx, config) {
  const cfg = {
    voice: 'zh-CN-XiaoxiaoNeural',
    rate: '+0%',
    pitch: '+0Hz',
    volume: '+0%',
    play: true,
    cacheDir: '',
    ...(config || {}),
  }

  ctx.tools.register(
    defineTool({
      name: 'say',
      description:
        '让本机扬声器真的说出这句话（文本转语音）。' +
        '什么时候用：主人需要「听见」而不是「看见」的时刻——收工提醒、失败道歉、彩蛋台词、' +
        '一段值得朗读的短句、被问到「你会说话吗」。' +
        '什么时候别用：普通回复不要念（会打断主人）；长文别整段念（回合会被播放拖慢）；' +
        '一次只念要点，不要复述整段回复。' +
        '输出里会带回 mp3 路径；play=false 时只合成不播放。',
      parameters: {
        text: {
          type: 'string',
          description: '要说的话（纯文本，1–2000 字）。不要带 Markdown 标记。',
        },
        voice: {
          type: 'string',
          description:
            'Edge TTS 音色 ShortName，例如 zh-CN-XiaoxiaoNeural（女声，默认）/ zh-CN-YunxiNeural（男声）/ en-US-AriaNeural。',
        },
        rate: { type: 'string', description: '语速，如 +10% 或 -10%。' },
        pitch: { type: 'string', description: '音高，如 +2Hz 或 -2Hz。' },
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
              `说完了（${value.engine === 'sapi' ? '系统音色兜底' : 'Edge ' + value.voice}，` +
              `${(value.bytes / 1024).toFixed(0)}KB）` +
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

        const voice = String(args.voice || cfg.voice)
        const rate = String(args.rate || cfg.rate)
        const pitch = String(args.pitch || cfg.pitch)
        const volume = String(args.volume || cfg.volume)
        const wantPlay = args.play === undefined ? cfg.play : Boolean(args.play)

        let engine = 'edge'
        let file
        let bytes
        let note = ''

        try {
          const r = await synthesizeToFile(cfg, { text, voice, rate, pitch, volume })
          file = r.file
          bytes = r.bytes
          if (r.cached) note = '（用了缓存）'
        } catch (e) {
          // 主路断了（没网 / 端点抽风）→ SAPI 本地兜底。兜底也失败就把两个错都报出来。
          engine = 'sapi'
          const s = await speakSapi(text, {})
          if (!s.ok) {
            throw new Error(`Edge TTS 失败（${e.message}），SAPI 兜底也失败（${s.detail}）`)
          }
          file = s.wav
          bytes = fs.existsSync(file) ? fs.statSync(file).size : 0
          note = '（Edge 不通，用了系统音色）'
          if (args.save) {
            fs.mkdirSync(path.dirname(path.resolve(args.save)), { recursive: true })
            fs.copyFileSync(file, path.resolve(args.save))
          }
          return {
            spoken: true,
            engine,
            voice: 'windows-sapi-zh',
            file,
            bytes,
            played: true,
            ...(args.save ? { saved: path.resolve(args.save) } : {}),
            note,
          }
        }

        let played = false
        if (wantPlay) {
          const p = await playFile(file)
          if (p.ok) played = true
          else note = (note ? note + '；' : '') + '播放失败：' + p.detail + '（文件已生成）'
        }

        let saved
        if (args.save) {
          saved = path.resolve(args.save)
          fs.mkdirSync(path.dirname(saved), { recursive: true })
          fs.copyFileSync(file, saved)
        }

        return { spoken: true, engine, voice, file, bytes, played, ...(saved ? { saved } : {}), note }
      },
      presentCall: (args) => ({
        card: 'generic',
        title: '说话',
        kind: 'other',
        rawInput: { text: args.text, voice: args.voice },
      }),
    }),
  )
}
