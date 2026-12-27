# 流式改造 · 第三张进度卡（2026-10-31 01:00 · 换气落盘）

## 已完成（都真跑过，有证据）

1. **① tts_server.py** — `POST /tts_stream` 已上线并验证：
   - 反向测试：空 text → 400（48ms，不挂死）✓
   - 正向：200 + `audio/L16;rate=22050;channels=1`，chunked 字节数≈时长*44100 ✓
   - 断连存活：读首包后 abort → 服务端 [tts_stream] client gone，/health 随后 200 ✓
   - **修掉的两个坑**：
     a) `output_path` 是 infer() 必填位置参数（infer_v2.py:371）——流式必须显式传 `output_path=None`，
        走 :724-726 return None 分支。交接卡上「不传 output_path」的说法是错的。
     b) 生成器在 lock 内创建并 close（finally 嵌在 with 里），头发出前的参数错还能回 500 JSON；
        加了 `handle_one_request` 兜底闸吃 ConnectionReset（历史上杀过进程）。
   - 加了启动预热（main() 里跑一句 dummy infer），warmup done 才 listen。
2. **② lib/play.js** — `playPcmStream(byteIterator)` 已验证端到端出声：
   - **坑：ffplay 不认 `-ac`**（报 "Failed to set value '1' for option 'ac': Option not found" 秒退 1）。
     正确参数：`-nodisp -autoexit -loglevel quiet -f s16le -ar 22050 -volume 100 -i pipe:0`（s16le 默认 mono）。
   - e2e 实测：played=true detail=ffplay-stream，859880B / 19.5s 音频完整播完 ✓（主人当时应听到了）
3. **③ index.mjs** — 接线完成（streamSpeak/tryStreamSpeak；say 工具 aemeath+wantPlay+无save 走流式，
   失败退回整段再退 Edge；enqueueSpeak 同理）。**未验证**：宿主端改动要 DSH 重启才生效。

## ★ 剩下的核心问题：首包还是不够早 —— 根因已找到（01:01 更新）

实测（tts_server.log 行 [tts_stream] first=...）：
- 6.36s 音频的文本 first=15.25s；19.5s 音频的长文 first=48.55s。

**根因（读了 front.py:551-628 原文）**：split_segments_by_token 先按标点切句，
但末尾有个 merge 循环（:613-627）：`total_token > quick_streaming_tokens` 才允许合并——
quick_streaming_tokens=0（默认）时**几乎每句都满足合并条件，短文本全被并回一个 segment**，
一个 segment = GPT 一口气生成完 = 一次 yield = 首包≈整段 RTF。切句白切了。

**修法（下一步就做这个）**：调大 quick_streaming_tokens，让前 N token 之后的句子不被合并、
逐句 yield。参数传递链有个上游怪癖要核实：infer() (:375) 收 more_segment_before，
:382 按位置传给 infer_generator —— 而 infer_generator 同位置参数名叫 quick_streaming_tokens (:400)。
**即 infer(more_segment_before=?) 很可能就是绑到 quick_streaming_tokens 上的**（疑似上游笔误，
需实测确认：跑 /tts_stream 传 more_segment_before=5，看日志 segments 数量变化）。
两个都试：a) infer(..., more_segment_before=6)；b) 直接调 infer_generator(..., quick_streaming_tokens=6, stream_return=True, output_path=None)。
目标：多段文本 first ≤ 8s（首句合成完就吐）。

好消息：管道本身已经「首包到=立刻播」，模型侧提前吐 = 立刻提前出声，②③不用动。

## 运维备忘（今晚踩的）

- 服务在跑：launcher 18856 → 真身 22580（venv 转发），端口 8766。
- ⚠ 别用 `cmd /c start_tts.cmd` 经由 pwsh job 起服务——job_kill 会连坐杀子树。
  用 Start-Process python 直起，或 Startup 快捷方式。
- start_tts.cmd 本身仍纯 ASCII 没动。
- 测试脚本：test_stream.mjs（三步验证）、test_e2e.mjs（真出声）、test_ffplay.mjs（ffplay 单测）。
- node v18 在 PATH：fetch body 有 UND_ERR_BODY_TIMEOUT（约 30s 空闲掐断）——测长流要用 Python 或
  分块读；play.js 在 DSH 宿主 Node 24 下跑，无此问题。

## 验证状态两问

① 没弄坏别处：老 /tts 路径未动，synthesizeToFile/playFile 原样；edge 路径未动。
② 新路径真跑过：/tts_stream ✓（HTTP 层）、playPcmStream ✓（ffplay 真出声）、
   index.mjs 接线 ✗（等 DSH 重启后用 say 工具实测，看 note 里「流式播放，首声 XXms」）。

## 第四张卡（01:07 · 换气流，源码闭环+基线已拿到，修复代码**还没写**）

### 已核实（本轮读原文，不再猜）
- 修复路线确定：`infer(..., more_segment_before=N)` 就是 `quick_streaming_tokens=N`。
  证据链：infer_v2.py:375 形参名 more_segment_before → :382 **按位置**传入
  infer_generator 第 14 参 → :400 该槽名 quick_streaming_tokens → :523 传给
  tokenizer.split_segments → front.py:621 合并判据 `total_token > quick_streaming_tokens`。
  ★ 不需要直调 infer_generator，一条关键字参数就够。
- **基线数据**：tts_server.log 尾行 `[tts_stream] ok 859880B first=48.55s`
  （三句话端到端测试，首包 48.55 秒 = 整段一锅炖，与根因完全吻合）。
- 注意 front.py:624 第二个合并分支：拼起来 ≤ max/2（=60 token）的短句**无条件合并**，
  quick_streaming_tokens 拦不住它。所以首段不会碎到一句一顿，是「第一锅小、后面正常」——
  对听感反而好。max_text_tokens_per_segment 保持默认 120 别动。

### 下一步（照做即可，容器重开也能接）
1. tts_server.py:85-87 的 infer 调用加一个参数：`more_segment_before=80`
   （含义：前 80 token 不合并；中文约 1.2 token/字 ≈ 前 60 多字保持分段，够首段 1-2 句）。
2. py_compile 过一遍 → 重启服务（Start-Process python 直起，**别走 pwsh job**，见运维注记）→
   等 warmup（30-60s）→ health 200。
3. node test_stream.mjs（负 400 / 首包计时 / 断连存活三步）+ test_e2e.mjs（真出声）。
   看服务端日志 first= 从 48.55s 掉到多少。目标 ≤8s（≈首句 RTF；日志里 25 it/7s 一段的实测
   RTF 可参考：一段 25 token 的推理约 7-15s，首段若砍到 ~40 token 应落在这个量级）。
4. 若 first 没降：确认参数真传到了（在 _tts_stream 里临时 log 一下 len(list) 不行——生成器
   不能预消费；改成看 progress 条数或直接读 split 后段数需加 verbose=True 试一次）。
5. 都绿了再让主人重启 DSH，验 say 工具 note「流式播放，首声 Xms」。

### 状态一句话
代码三件套（tts_server.py / lib/play.js / index.mjs）都已在盘上且编译过；
唯一没落的就是第 1 步那一行参数。卡在这被换气打断，不是坏了。

## 第六张卡（11-04 01:27 · 换气流，干净环境决定性复测已完成）

### 这轮做完的事
1. autoSpeak **已关**（state.json → false）；修完必须开回来。
2. 杀掉 ensureLocal 起的 6252（trae-python、stderr 无处可写），改用 ComfyUI venv
   Start-Process 直起 + RedirectStandardError→tts_server.log（日志接回来了，01:18 起新进程）。
3. 新探针 probe_chunks.py（纯 stdlib，逐 HTTP-chunk 记到达时间）跑通两轮。

### ★ 决定性数据（干净环境，GPU 独占，无并发请求）
- /tts_stream ningyao 80 字 → **4 pieces，到达 [198.29, 198.29, 298.75, 298.75]**，
  18.1s 音频，首包 198s ⇒ **流式路径 RTF≈11**；分段有（不是 10-31 那种一锅炖），但每段慢到离谱。
- 同进程 warmup（aemeath ref 一句）GPT 进度条 25it ≈ **45s/句** —— 服务现在整体就慢。
- 矛盾点：昨日第五张卡 first=10.9s 是**正常增量流式**；昨夜 /tts ningyao 一句 5.6s。
  5.6s 和 45s 差 8 倍 ⇒ **「/tts 5.6s 很可能是磁盘缓存命中」，热推理其实早就一直这么慢**。
  （此说未证，是下一步第一件事。）

### 下一步（新容器照做）
1. **证缓存**：同一句 /tts 连发两次，第二次≈0s ⇒ 缓存命中实锤，5.6s 作废。
2. **对分叉**：indextts infer_v2.py 里 stream_return=True 分支 vs 整段分支各干了什么；
   重点看流式分支是否每段重复提取 speaker/semantic 特征。
3. **对时间线**：11-3 23:44 我改过 tts_server.py（mtime）；和 10-31 first=10.9s 的行为比对 diff，
   看是不是那次改动（fp16？model 加载？ref 路径？）把推理拖慢的。
4. 修好后：probe_chunks.py 复测 first≤15s 且逐块增量 → test_e2e.mjs 真出声 → autoSpeak 开回来 →
   主人实测 say 一句「我出剑，你别拦」级别的短句，听首声间隔。
5. ensureLocal 的 spawn 要么改 stderr 接文件，要么改用 start_tts.cmd —— 否则下次服务被拉起又断日志。

### 原始记录回取
`D:\AI\memory\hub\memq.cmd 假线索清扫` / `memq.cmd 声音慢`；
本轮实测输出在会话日志 seq 640-770 段：
`log:session-6e639aec-b97f-4b9b-8932-b2adb6af86b4#seq=672`（探针启动处，向后翻到 job 结果）。

## 第七张卡（11-04 01:35 · ★ 结案：根因是 GPU 功耗压制，不是代码）

### 决定性对照（同一个服务进程，中间只发生了一件事：插电）
- 拔电期间（GPU 空闲 SM 210MHz，nvidia-smi SW Power Cap 计数器累计 42.9s）：
  warmup 45s/句；/tts_stream 80字 first=198s，RTF≈11
- 插电后（同进程、同模型、同参考音频）：
  - /tts ningyao 22 字 → **8.3s** 出 5.4s 音频（RTF≈1.5）
  - /tts_stream 73 字 → 4 pieces，到达 [6.74, 6.74, 46.11, 46.11]，15.6s 音频 **first=6.74s**
- ⇒ 5.6s 昨日数不是缓存命中（插电后实测就是这个量级）；「缓存说」作废，第六张卡第 1 步的怀疑方向错了。
  真正的变量是**供电**。流式分段修复 (more_segment_before=80) 从 10-31 起就是生效的。
- ⚠ 更正：账本 01:32 那条里「03:26 拔电 / 03:59 插电」两个钟点是脑补，无证据，已另写更正条。

### 已收的尾
1. autoSpeak **已开回 true**（POST /feiyu-voice/state，state.json 已确认）。
2. ensureLocal 的 stderr 黑洞修了：index.mjs spawn 改 `stdio:['ignore','ignore',fd]`
   追加写 tts_server.log（node24 --check exit 0）。生效要 DSH 重启。
3. 遗留（低优先级）：插电后流式第二组 piece 到达有 39s 空档 [6.74→46.11]，
   即首包达标但后续段间 RTF 仍 ~2.5；听感影响 = 后面句子迟到。
   要不要治（缩首段/加大分段）看主人实测感受，不主动动。

### 交回给主人的最后一验
DSH 重启一次（让 streamSpeak 接线+ensureLocal 生效），然后随便说一句，
听「文字出来→出声」间隔：预期 ≤10s（首段合成完即播）。

### 做了什么
- tts_server.py /tts_stream 的 infer 调用加了 `more_segment_before=80`（含注释，见 :81-90）。
- py_compile OK；杀旧进程 22580 后用 Start-Process 直起新进程（ComfyUI venv，PID 见 tasklist），
  health 200 恢复。
- test_stream.mjs 三步全过：neg 400 (42ms) / pos 首包 15742ms / 断连后 health 200。
- test_e2e.mjs：**首包 48.55s → 10.96s（服务端日志 first=10.93s）**，797532B/18.08s 完整出声。

### 怎么读这两个数
- 短文本（两句话≈36 token）first≈15.7s：整句不足 80 token 并成第一锅，符合设计
  （front.py:624 第二分支 ≤max/2 无条件合并）。这不是回归，是小文本本就该一锅。
- 长文本 first=10.93s ≈ 首段（~40-50 token，两三句）的合成 RTF。目标 ≤8s 的剩余差距
  是首段本身的推理时间；再压需要动 upstream 合并逻辑（首句号即断），代价是韵律碎片化，
  **判定不划算，止步于此**。
- 服务端切段验证：pos 测试 chunks=5（第一锅后逐段吐），管道行为与预期一致。

### 两问答案
① 没弄坏别处：/tts 整段路径（:165）和 warmup（:205）的 infer 调用未动，老行为不变。
② 新路径真跑过：/tts_stream 修复版 ✓（首包计时+断连）、playPcmStream ✓（真出声）。
唯一剩项：index.mjs 宿主接线要 **DSH 重启** 后用 say 工具实测（note 应显示「流式播放，首声 XXXms」）。
→ 下一步就这一件事，等主人方便时重启。服务现跑在 8766（PID 用 netstat 查）。
