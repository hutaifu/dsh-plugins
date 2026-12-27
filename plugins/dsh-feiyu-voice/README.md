# dsh-feiyu-voice —— 大肥鱼的嗓子

给 DSH 里的 agent 一张嘴：`say` 工具一句话，本机扬声器就真的说出声。

## 现在的主路是云端（2026-11-17 换的）

以前是「本地 IndexTTS2 克隆 + 微软 Edge 兜底」，现在是 **Breeze Blue（breezeblue.ai）云端为主**：

| 顺序 | 谁 | 什么时候用 | 首声 |
|---|---|---|---|
| 1 | **Breeze** `api.breeze.blue` | 有 key 就用它 | ~1s（流式） |
| 2 | 本机 IndexTTS2 | 云端不通、且这个音色有本地 speaker | 2~15s |
| 3 | 微软 Edge | 前两个都断 | 1~2s |
| 4 | Windows SAPI | 没网 | 离线，机械 |

换的理由很简单：本地那套要占显存、起服务一两分钟、音色只能靠参考音频；Breeze 是 API 一把梭，
24kHz 原生输出，还自带现成的「大肥鱼（机灵版）」这种角色音色。

## 怎么配

API key 放在 **`~/.dsh/breeze.json`**（不进插件配置，免得跟着补丁文件被复制、被提交）：

```json
{ "apiKey": "brz_xxxx", "baseUrl": "https://api.breeze.blue" }
```

也认环境变量 `BREEZE_API_KEY`，或 `~/.dsh/breeze.key`（纯文本一行）。

## 音色

清单在 [lib/voices.mjs](lib/voices.mjs)，顺序就是页面上按钮的顺序：

| key | 名字 | 来源 |
|---|---|---|
| `dafeiyu-crop` | 大肥鱼（机灵版） | Breeze 官方目录 `voc_u3nxkd5578wc`（**默认**） |
| `dafeiyu-muddled` | 大肥鱼（迷糊版） | Breeze 官方目录 `voc_8yud7hz7c9q2` |
| `aemeath` | 爱弥斯 | 参考音频克隆到 Breeze（ID 存 state.clones） |
| `ningyao` | 宁姚 | 同上（剑来·翻配） |
| `yuechan` | 月婵 | 同上（翻配） |
| `edge` | 微软小艺 | Edge 兜底 |

三个角色音色的云端 ID 存在 `~/.dsh/feiyu-voice/state.json` 的 `clones` 里 ——
克隆是运行时动作，ID 不可能写死在代码里。

```bat
:: 重新克隆（要套餐有空音色位；免费版 5 个，现在用了 3 个）
node scripts/clone-voices.mjs
node scripts/clone-voices.mjs --probe aemeath   :: 只出预览、试听、不存
:: 自检：每个音色都合成一句，看字节和时长
node scripts/test-voices.mjs
:: 自检：流式播报这条（自动播报走的就是它）
node scripts/test-stream.mjs dafeiyu-crop
```

## 用

```
say(text="主人，饭好了", engine="dafeiyu-crop")
```

- `engine` 用上表的 key；不传就跟页面上的「音色」按钮走
- `play=false` 只合成不播放；`save="D:/x.mp3"` 另存一份
- 页面输入框上方两个按钮：`语音 ON/OFF`（自动念每条回复）、`音色 机灵版`（点击轮换）

HTTP 口子（同源）：`/feiyu-voice/state`、`/feiyu-voice/voices`、`/feiyu-voice/status`（余额+云端音色）、`/feiyu-voice/speak`。

## 踩过的坑（别再踩）

1. **有的边缘 IP 根本不通，而且会变（最大的坑）**：这个域名是 Cloudflare 双栈，地址池里
   有的边缘 IP 连 443 直接黑洞，有的只要 250ms。
   **今天黑的明天可能是最快的**——实测 11-18 00:24 `104.21.41.34` 不通，同日 14:20 它反而最快。
   所以不能挑一次写死，必须动态：
   - 并发 TCP 探所有 A 记录，取最快的一个钉住（`pickAddress`）
   - **过期的照用**，别让「缓存过期」变成「下一句先卡 2.5 秒」
   - 请求失败就把这条忘掉，下一轮重探（`forgetAddress`）
   - 钉住的写进 `~/.dsh/feiyu-voice/breeze-ip.json`，DSH 重启后第一句不用重探
   - `dns.setDefaultResultOrder('ipv4first')` 和 `net.setDefaultAutoSelectFamily(true)` **都不够**
   - 对照：**curl 通不代表没问题**，它有内建地址轮转，会自己绕开坏 IP
   - 实测：不修时 4 发 4 败、每次 33s；修完 4 发 4 成，热请求 1.4~2.1s
2. **中文 body**：用 PowerShell/curl 的 `-d` 传中文会被按 GBK 编坏，服务端不报错、直接吊住连接。
   Node 里 `JSON.stringify` 没这问题；命令行测就要写 UTF-8 文件再 `--data-binary @file`。
3. **`/stream` 不关连接**：发完音频是 chunked + keep-alive，一直开着。
   等 `for await` 自然结束会挂到超时 —— 用 `breezePcmChunks()` 按「空闲 1.2s 即说完」收。
4. **克隆语言要对得上**：`save` 传的 `language_code` 必须和参考音频检测出的语言一致，否则 422
   `VOICE_CLONE_REFERENCE_LANGUAGE_MISMATCH`。月婵的 `yc_ref_final.wav` 被判成日语，
   换 `yc_ref_cand1.wav` 才过 —— 所以不传 language_code 最省事。
5. **鉴权头**是 `xi-api-key`，不是 `Authorization`。
6. **`terminated` 也要重试**：undici 在连接被对端掐断时抛的 message 就是 `terminated`，
   既没 status 也没 code。不判成网络错就一次都不重试，音色当场丢光（退回 Edge）。
7. **输出 schema 别写严**：DSH 的 value schema DSL 不认 `required`，写严了整条插件 JsonSchemaError 不激活。
8. **返回值里不许有 undefined**：DSH 对工具返回值做 JSON 往返校验，一个 `undefined` 字段就让整次调用报
   `invalid output: value is not lossless JSON`，而且症状是**时好时坏**（流式成功那条路有 `firstMs`，
   退回整段那条路没有，往返时丢键）。现在 `say` 的三条 return 全过 `clean()`，
   `scripts/selftest.mjs` 里有 `assertLossless()` 直接做往返比对，回归一次就抓得到。

## 边界

- 不做「自动朗读每条回复」之外的朗读 UI 定制 —— 那属于前端播放器的活。
- 不碰麦克风（语音输入是另一件事）。
- 联网只连 `api.breeze.blue` 和一个 Edge 端点。
