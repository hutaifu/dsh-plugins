# 说话(语音)链路 · 交接（2026-11-02 20:08 换气熔断时落盘）

## 做到哪（都有证据）

1. 主人在陪看会话（dba05aa7）实锤：say 插件连报两次「已经放出来了」但全程无声；
   同机手动 ffplay 同一个 mp3 有声 → 系统音频正常，坏在 say 的播放步（报成功不验产出）。
   账本 19:44 有 fact。主人 19:49 起临时绕过：play:false + save → 自己用 pwsh 拉 ffplay，验证听得到（已进热记忆）。
2. 本会话已读完源码定位（文件都验过）：
   - `dsh-feiyu-voice/lib/play.js`：playFile(:31) spawn ffplay `-nodisp -autoexit -loglevel quiet`，stdio:'ignore'(:106)，只看 exit code，exit 0 就报 ok —— 这就是报假信的那一步。
   - `dsh-feiyu-voice/index.mjs`：execute(:414) played=playFile().ok(:487)；流式支路 tryStreamSpeak(:434) 走 playPcmStream 同样只认 exit code。
   - ffplay 路径解析正常：findFfplay 命中 `C:\Users\NINGMEI\.video-watch\tools\ffmpeg-8.1.3-win32-x64-gpl\bin\ffplay.exe`。
3. 为什么「刚才失效」的候选解释（未定死，下一步要证）：
   手动跑 ffplay 在交互桌面会话里能开音频；从 DSH(Electron) spawn、windowsHide+stdio:'ignore' 时，
   SDL 打开音频会话可能失败但 ffplay 仍安静播完退 0 → exit code 不足以证明出声。
   反向验证法：`-loglevel error` 抓 stderr 存文件 + 拿已知必须报错的输入（不存在的 wav）看尺子响不响。

## 下一步（顺序别乱）

1. 修 playFile/playPcmStream：spawn 时捕获 stderr 落 `<插件>/play.err.log`，且返回里带 stderr 摘要；
   用 `-loglevel error` 起 ffplay（出错必有声状线索）。
2. 给播放加产出验证：播完对照「音频实际播放时长」——用 ffprobe 估时长、记录 spawn 起止时间差，
   差值远小于时长 = 提前退出 = 判失败，不再报「已经放出来了」。
3. 主人真正要的：给陪看(see-now)加语音。方案：see-now 唤醒循环里 agent 调 say 即可（它已有 say 参数=注入「说一句」指令），
   但前提是第 1、2 步把 say 的播放修好；另可在 dsh-feiyu-voice 的 synthesize 路由(:357)上加 `engine` 兜底链
   （edge→aemeath→SAPI），保证陪看半夜也能出声。
4. 改完两问：① gate.mjs --compare 没弄坏别处；② 新路径真跑一遍：用 test.mjs(:32 playFile 单测) 直接验「有声且报对」，
   反向测试喂坏文件看它报错。

## 压缩后第二轮（20:12）新读到的现场（都已验，别重读）

- 调用方全集（grep 验过）：`index.mjs` 用 playFile 于 :272/:357/:487，playPcmStream 于 :170，speakSapi 于 :462；
  测试三个：`test.mjs`:32（playFile 单测，edge 合成→落 mp3→播）、`test_e2e.mjs`:22（直接喂 pump 给 playPcmStream）、
  `test_ffplay.mjs`（findFfplay + 抓 ffplay stderr，已存在可参考）。改 play.js 不动这些的签名就都兼容。
- playFile 的 ffplay 参数在 :38：`-nodisp -autoexit -loglevel quiet -volume 100 <file>`；playPcmStream 在 :69 同 quiet。
  改成 `-loglevel error` + 捕获 stderr 即可（runProcess :102 目前 stdio:'ignore'，且只回 {code,err}）。
- ⚠ 陷阱（写死在方案里）：playFile 里 ffplay 判失败会 fallthrough 到 playMci（:45）。若把 stderr 非空就判失败，
  可能「其实出声了→误判失败→MCI 又播一遍=双响」。所以判据只能是「exit≠0 或 stderr 含音频初始化失败字样 或 播放时长明显不足」，
  普通 warning 不算失败。
- 时长对照方案定死：文件路径用 ffprobe（同 bin 目录）拿时长 vs spawn 起止差；管道路径没文件，
  用「累计写入字节 ÷ (22050×2) 秒」对照起止差。阈值取 max(0.5s, 20%) 容差。
- runProcess 需要加 stdout/stderr 捕获（pipe，别 ignore），并给 playFile 透传 {code, stderr, ms}。

## 卡在哪

技术没有卡点，代码方案已定死（见上）。卡的是本会话上下文太脏 + 换气额度 0/4：
压缩后直接按「下一步」1→2→3 改 play.js，然后跑 test.mjs 正向 + 喂坏文件反向。

## 相关指针

- 实锤现场原话：log:session-dba05aa7-10db-4ae6-84e5-671d4faebb4d#seq=203（「还是没声音」）、#seq=276（「都有」=四路对照全有声）、#seq=378（备用嗓子上岗）
- 本会话（定位过程）：log:session-b40f2c97-eb72-4345-8cfe-8fe85acd485a（seq 较靠后，约 seq=600+ 区间；检索词 memq「语言插件失效」/「陪看 加语音」）
- 账本：19:44 fact（say 报假信实锤）
