# 见-now 与朗读声音重合 —— 最终修复说明

**问题**：调用 see-now 时，「朗读模式」和 see-now 自己的声音重合，很吵。
**状态**：2026-11-29 16:00 实测通过（主人确认「好像可以了」）。

---

## 最后的方案：see-now 不自己发声，交给 feiyu-voice

```
see-now 的 say
  → 朗读开着？是 → 写一个 json 到 ~/.dsh/feiyu-voice/say-queue/
                 → 同时报 spoken（悬浮窗字照出）
  → 朗读关着？  → 自己合成、自己播（原来的行为）
        ↓
feiyu-voice 每 400ms 轮询 say-queue
  → 取走 → 用大肥鱼音色合成 → 经全机音频锁播放 → 删文件
```

**为什么用文件而不是 HTTP**：三个方案都被现实打回来了（见下面「走过的弯路」）。

---

## 走过的弯路（这一段比结论值钱）

### 弯路一：加全机音频锁（做了，但当时没生效）

两条通道共用一个 `play.js`，各自只串自己的队列，会同时起两个 ffplay。
新增 `dsh-feiyu-voice/lib/play-lock.mjs`，套在 `playFile` / `playPcmStream` / `speakSapi`。

**中途踩到**：`new URL().pathname` 在 Windows 返回 `/D:/...`（带前导斜杠），
`openSync('wx')` 抛 ENOENT，而兜底把"非 EEXIST"一律当抢到 ——
**每个进程都以为自己独占，锁等于不存在，测试却全绿**。
跨进程测试才暴露（1227ms ≈ 单次 1149ms）。
改用 `fileURLToPath` + ENOENT 不再静默放行后：两进程 2429ms ≈ 2×。

### 弯路二：让 see-now「朗读开着就不出声」

错在假设：以为 see-now 的回答会进 DSH 对话流、被 autoSpeak 念到。
实际它走自己的 `chat.jsonl`，autoSpeak 只挂 `assistant/message`（模型正文），
**根本看不到 see-now 的 say**。结果是两边都不响。

### 弯路三：HTTP 交付（试了三版）

| 方案 | 结果 |
|---|---|
| 读 `DSH_WEB_URL` | 适配器进程里是**空的**（我 shell 里有值 —— 拿 A 环境当 B 环境） |
| 扫端口 | 4.6s 串行 / 2.9s 并发 / 2.7s 先 TCP 筛，太慢 |
| 宿主写端口文件 | `.dsh` 下没有这个文件 |

最后回到最原始的：**一个目录、一个文件**。

### ★ 最贵的一个 bug：改了一下午，代码从没跑过

`see-now/src/voice.js` 的 `voiceSignature()` 只算 `spec|tts.json|options`，
**不含适配器文件本身的内容**。于是改了适配器源码，签名没变，
`ensureConfiguredVoice` 判定「没变化」，继续用内存里那份旧模块。

**怎么发现的**：在适配器里加了一行日志，说完话 `adapter.log` 死活不出现。
**这是唯一能证明「代码跑没跑」的办法 —— 看它有没有产出。**

修法：把适配器文件内容的 sha256 也串进签名。副作用是好的：
**以后改适配器自动热重载，不用重启宿主**。

### 弯路四：autoSpeak 念了不该念的

实测同时 2 个 ffplay，其中一条音频 **333KB** —— 是 autoSpeak 在整段念我的诊断文
（带表格、代码块、路径）。

修法（`lib/autospeak.mjs`）：
- 新增 `shouldSpeak()`：含表格 / 代码块 / 10 个以上反引号的长文 → **不念**
- `speechOf()` 的整段念门槛从 `maxChars`(500) 改成独立的 **120 字**

反向测试抓到了第一版的错：门槛还用 500，490 字仍被整段念完。

---

## 改动文件

| 文件 | 改动 |
|---|---|
| `dsh-feiyu-voice/lib/play-lock.mjs` | 新增：全机音频锁 + `lockDiagnostics()` |
| `dsh-feiyu-voice/lib/play.js` | 三个出声入口包锁 |
| `dsh-feiyu-voice/index.mjs` | 静音窗入锁；**新增 say-queue 轮询者**；autoSpeak 加闸门 |
| `dsh-feiyu-voice/lib/autospeak.mjs` | 新增 `shouldSpeak()`；长度门槛 120 字 |
| `see-now/feiyu-voice-adapter.mjs` | 朗读开着 → 写文件队列；`adapter.log` 诊断 |
| `see-now/dsh-see-now-main/src/voice.js` | **签名包含适配器源码哈希**（热重载） |

## 验证（可复现）

```
node dsh-feiyu-voice/test-play-lock.mjs    → 5/5 锁语义
node dsh-feiyu-voice/test-play-serial.mjs  → 单次792ms，并发1586ms ≈2×
node dsh-feiyu-voice/test-play-xproc.mjs   → 单次1157ms，两进程2429ms ≈2×
node dsh-feiyu-voice/test-autospeak-gate.mjs → 9/9 该念的念、不该念的不念
```

端到端（不用耳朵也能验）：
```powershell
# 投一个文件进队列，看它被吃掉且生成音频
$dir="$env:USERPROFILE\.dsh\feiyu-voice\say-queue"
@{text="测试";at=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()} | ConvertTo-Json -Compress |
  Set-Content "$dir\$(Get-Date -UFormat %s).json" -Encoding utf8
# 2 秒后：队列应为空，%TEMP%\dsh-feiyu-voice 应有新 mp3
```

排查口：`D:\dsh-workspace\dsh-feiyu-voice\adapter.log`
（记 `queued:` / `fail:` / `skip:`，以后不用猜）

---

## 给以后的我

1. **改了适配器先看 `adapter.log` 有没有新行** —— 没有就是没跑，别急着改第二处。
2. **验证环境要挑对**：shell 有 `DSH_WEB_URL` 不等于适配器进程里有。
3. **进程重叠 0.77 秒不等于叠音**；看两个 ffplay 各自在播**哪个文件**才算数。
4. **报绿之前先问：摸到了几个对象？** 当天四次假绿，全是"看着对"而非"跑过"。
