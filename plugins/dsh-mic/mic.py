#!/usr/bin/env python3
"""mic.py — 麦克风 → 文字 → 聊天流（chat.jsonl）。**dsh-mic 插件的捕获进程。**

它是「听我说话」这条管道的下半截：host 半侧（index.mjs）按 `~/.dsh/mic/state.json`
的开关决定要不要拉起它；它只管听、转写、写一行。开关那个按钮在 DSH 页面
composer 上方，不在任何悬浮窗里。

写进 `~/.dsh/see-now/chat.jsonl`（`role: "user"`, `source: "mic"`）：

  · 常驻循环（chatWatcher）读到新行 → 模型被叫醒 → 当场接话
  · 浏览器页面下一拍显示出来（它们读同一个文件）

## 2026-11-21 分家：为什么它不再属于 see-now

主人原话：「你把听麦克风说话功能分离出来，变成 dsh 的一个切换按钮，see-now
插件只保留听电脑说话过滤 say 的功能，两个不冲突，可以同时使用。」

原来它挂在 see-now 的悬浮窗 🎤 上 —— 那个按钮点不到（窗不开就没有入口），
而且「听电脑」和「听麦克风」挤在一个开关下，开一个等于两个都开。

现在两边各管各的，**但共用同一条文本流**：`chat.jsonl` 是 DSH 叫醒模型的唯一通道
（`src/chat.js` 的 `chatWatcherShared`），另造一条流模型看不见。靠 `source` 区分来源：
`mic` = 你说的话，see-now 那边写的是回环听来的电脑声音。下游按 `source` 分得开。

## 为什么默认 `--engine http`

视频转写和麦克风是两件事，但**模型只该加载一份**。本机那个 SenseVoice int8
是 228MB、加载 1.3 秒 —— 为了省一次加载再养一份，不划算。`--engine local`
留着给「服务没起来也要能听」的场合。

## 为什么默认**自己加载一份模型**（--engine local）

视频转写和麦克风是两件事，谁也不该等谁。实测（本机 i9-12900HX）：

  · 一个 int8 paraformer 实例 ≈ **284 MB** 工作集，加载 1.8–2.6 s
  · 同一个实例并发转写几乎不排队（45s 长音频转写时，3s 短句只要 0.14 s）

所以"开两个进程"完全开得起。而且现有服务把解码写在 `async def` 里（CPU 密集的活
堵在事件循环上），视频在转的时候麦克风会跟着排队 —— 自带模型就彻底不相干。

`--engine http` 可以改回共用 8000 端口那个服务（省 284MB，但要等长音频转完）。

## 一个必须挡住的坑：它不能听见自己

陪看时 AI 会用 TTS 念台词，声音从音箱出来 → 麦克风听见 → 转写成"用户说的话"
→ 模型又回一句 → 无限自激。所以每句话转写前都查一次 `quiet-until.json`
（`say`/`cue` 念台词前会占住这个窗口），窗口内直接丢掉这段音频。

## 用法

    python mic.py                      本地模型，默认麦克风
    python mic.py --engine http        共用 ASR 服务（省内存）
    python mic.py --list-devices       看看有哪些输入设备
    python mic.py --device 2           指定麦克风
    python mic.py --from-file a.wav    拿文件当"麦克风"（不用真说话就能测）

依赖：`pip install sounddevice numpy`（ASR 的 venv 里已有 numpy，sounddevice 要装）。
"""

import argparse
import json
import os
import sys
import threading
import time
import wave

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

try:
    import numpy as np                            # 模块级：环形缓冲和回声消除都要用
except ImportError:
    sys.stderr.write("缺 numpy：pip install numpy\n")
    raise SystemExit(2)

# 回声消除：把电脑放出来的声音从麦克风里减掉。
# **不是硬依赖**：打包漏了 aec.py 时（issue #36：0.0.2–0.1.3 的 see-now 包都没带）
# 麦克风仍要能起来，只是不做回声消除 —— 而模块级 import 失败会让整个进程当场退出，
# 悬浮窗那边 stderr 又被丢进 DEVNULL，用户只看到"录音中"三个字。
try:
    from aec import FdafAec, find_loopback_device
except ImportError:
    FdafAec = None
    find_loopback_device = None

# ---------------------------------------------------------------- 与悬浮窗共享的那份流


def cache_dir():
    """聊天流所在目录。

    ★ 2026-11-21 分家后**默认就是 DSH 自己那条流**（`~/.dsh/see-now/chat.jsonl`），
      不再是 `%LOCALAPPDATA%` 下那个悬浮窗缓存目录。

      踩过的坑：mic.py 原来按「悬浮窗的缓存目录」写，而常驻循环读的是
      `~/.dsh/see-now/chat.jsonl` —— 两边不是同一个文件。表现是「我说了七八句，
      它一句没回」，而音频确实录了、也确实转写成功了：字写进了**没人读的那个文件**。
      默认值对齐之后，不设环境变量也必须能通。

    `DSH_VIDEO_CACHE_DIR` 仍然优先（老调用方/测试要指到临时目录时用）。
    """
    d = os.environ.get("DSH_VIDEO_CACHE_DIR")
    if d:
        return d
    home = os.environ.get("DSH_HOME") or os.path.join(os.path.expanduser("~"), ".dsh")
    return os.path.join(home, "see-now")


CHAT_FILE = os.path.join(cache_dir(), "chat.jsonl")

def watch_out_dir():
    """和 `bin/watch.mjs` 用**同一套默认值**。

    `WATCH_OUT` 优先，否则 `$DSH_HOME/watch/out`（`DSH_HOME` 默认 `~/.dsh`）。
    以前这里写死了作者的工作区路径：别人装上永远找不到那个文件，
    于是"静音窗口"形同不存在 —— 麦克风会把 TTS 自己的声音当用户说话（无限自激）。
    """
    explicit = os.environ.get("WATCH_OUT") or os.environ.get("DSH_WATCH_OUT")
    if explicit:
        return explicit
    home = os.environ.get("DSH_HOME") or os.path.join(os.path.expanduser("~"), ".dsh")
    return os.path.join(home, "watch", "out")


# TTS 占用窗口：say / cue 念台词前会写这个文件，窗口内的音频一律丢弃
QUIET_FILE = os.environ.get("DSH_QUIET_FILE") or os.path.join(watch_out_dir(), "quiet-until.json")


def append_user(text, source=None):
    """写一条进聊天流。

    `source` 是**谁说的**，见文件头那张表。以前不写这个字段，于是麦克风听到的话
    和用户在窗里打的字在 jsonl 里长得一模一样 —— 分不出"主人说的"和"机器听来的"，
    也没法在下游决定要不要把它当成一条指令。

    ★ 加字段不破坏兼容：`loop.js` 只按 `role == 'user'` 取话，多一个键它不看。
      而要看来源的一方（悬浮窗、诊断、以后的来源标注）终于有东西可看了。
    """
    os.makedirs(os.path.dirname(CHAT_FILE), exist_ok=True)
    entry = {"role": "user", "text": text, "at": int(time.time() * 1000)}
    if source:
        entry["source"] = source
    with open(CHAT_FILE, "a", encoding="utf-8") as f:
        f.write(json.dumps(entry, ensure_ascii=False) + "\n")
    return entry


class Batcher:
    """攒句子：**安静满 N 秒**才合成一条写进流。

    ★ 2026-11-21 主人要求：「10s，麦克风没有新的声音，就一起发送给会话。」

    为什么必须攒：VAD 是按停顿断句的，一段连续的话会被切成好几句
    （"我们今天" / "下午三点开会" / "要准备三个文档"）。一句一条地写进流，
    下游每一条都被当成一次独立插话 —— 模型被叫醒三次、回三次，
    而且它看到的永远是半句话。攒成一条才是一段完整的表达。

    判据是「安静」而不是「总共说了多久」：只要还在说，就继续攒；
    停下来数满 `silence` 秒，才认为这段说完了。

    ★ 为什么用**后台线程**而不是在主循环里查：
      `stream.read()` 是阻塞的，安静的时候它照样每 512 帧回来一次（约 32ms），
      所以主循环能顺带查 —— 但真正卡人的是 VAD 之后还要转写，
      转写期间不该让攒好的句子等着。用一个轻量线程守着，只做「时间到就落盘」。
    """

    def __init__(self, silence=10.0, source="mic", writer=None):
        self.silence = float(silence)
        self.source = source
        self._writer = writer or append_user
        self._parts = []
        self._last = 0.0            # 最后一次"有新内容"的时刻（monotonic）
        self._lock = threading.Lock()
        self._sizes = []            # 每句的字数，flush 时用来记日志
        self._stop = threading.Event()
        self._t = None

    def add(self, text):
        """攒一句。空句子不算"有新内容"（不然噪声会让计时器永远不静）。"""
        t = str(text or "").strip()
        if not t:
            return
        with self._lock:
            self._parts.append(t)
            self._sizes.append(len(t))
            self._last = time.monotonic()

    def _take(self):
        with self._lock:
            if not self._parts:
                return None
            # 两个标点接一起很难看；句子本身可能已经带全角标点
            text = "".join(self._parts)
            n = len(self._parts)
            chars = sum(self._sizes)
            self._parts, self._sizes = [], []
            self._last = 0.0
        return text, n, chars

    def flush(self, why="manual"):
        """立刻写出去（收工 / 关开关时用）。返回写了几条。"""
        got = self._take()
        if not got:
            return 0
        text, n, chars = got
        try:
            self._writer(text, source=self.source)
            log(f"→ 发送（{why}）：{n} 句 / {chars} 字：{text}")
        except Exception as exc:
            log(f"写不进聊天流：{exc}")
            return 0
        return 1

    def _loop(self):
        # 0.2 秒一查：够准（误差远小于 10 秒），又几乎不耗 CPU
        while not self._stop.wait(0.2):
            with self._lock:
                last = self._last
                pending = bool(self._parts)
            if not pending or not last:
                continue
            if time.monotonic() - last >= self.silence:
                self.flush("安静满 %g 秒" % self.silence)

    def start(self):
        if self._t is None:
            self._t = threading.Thread(target=self._loop, name="mic-batcher", daemon=True)
            self._t.start()
        return self

    def stop(self):
        """收工：把还没发的那段先发出去，别吞掉主人最后一句。"""
        self._stop.set()
        return self.flush("收工")


def tts_busy():
    """AI 正在念（或刚念完）：这时麦克风听到的多半是它自己的声音。

    ⚠️ **这只是提示，不是判据。** 以前这里是硬闸门（窗口内整段丢弃），2026-11-21
    实测撞到它两个坏处：

      1. 窗口按字数估（4 字/秒 × 1.5 倍余量）。我念 38 个字 → 静音约 15 秒，
         用户在这 15 秒里说的话跟着一起没了。
      2. 我连着说好几句时窗口几乎不空 → 麦克风全程装聋。

    真正的判据是 `looks_like_tts()`：**先转写、再拿字去比**。窗口现在只用来
    决定「要不要多花一次转写」—— 不值得为它丢音频。
    """
    try:
        with open(QUIET_FILE, "r", encoding="utf-8") as f:
            return time.time() * 1000 < float(json.load(f).get("until") or 0)
    except Exception:
        return False


def _norm(text):
    """只留字母数字汉字：ASR 的标点/空格不可靠，比对时一律抹掉。"""
    return "".join(ch for ch in str(text or "") if ch.isalnum())


def _lcs(a, b):
    """最长公共子序列长度 —— 用来量「这两句话是不是同一句」。"""
    if not a or not b:
        return 0
    prev = [0] * (len(b) + 1)
    for ca in a:
        cur = [0] * (len(b) + 1)
        for j, cb in enumerate(b, 1):
            cur[j] = prev[j - 1] + 1 if ca == cb else max(prev[j], cur[j - 1])
        prev = cur
    return prev[-1]


def looks_like_tts(heard, ratio=0.6, min_chars=4):
    """刚转出来的这句话，是不是我（AI）自己念的？

    返回 True / False；窗口里没有文字可依时返回 None（判不了，别硬判）。

    ★ 为什么必须比**文字**，不比音频特征：2026-11-21 拿真实回环做过对照 ——
      倒谱包络相关：同一句 0.581 / 不同句 0.469，只差 0.112，方向还是反的；
      转成文字再比：同一句 1.000 / 不同句 0.045，差 0.955。
      包络只知道「什么时候响」，不知道「说的是什么」。

    ★ 为什么要看 `recent[]` 而不是只比 `text`：我可能连说七八句，每句覆盖上一句；
      这边一句落盘要 2 秒，等比对时窗口里早已是**后面那句**。只比一句必然判成
      「不像我说的」，于是自己的话漏进来。所以凡是窗口里记着的句子，**任一句**
      对得上就算。
    """
    h = _norm(heard)
    if len(h) < min_chars:
        return None
    try:
        with open(QUIET_FILE, "r", encoding="utf-8") as f:
            q = json.load(f)
    except Exception:
        return None
    if not isinstance(q, dict):
        return None

    said = []
    if isinstance(q.get("text"), str) and q["text"].strip():
        said.append(q["text"])
    for item in (q.get("recent") or []):
        t = item.get("t") if isinstance(item, dict) else item
        if isinstance(t, str) and t.strip():
            said.append(t)
    if not said:
        return None                      # 没有参考文字 → 判不了，交给调用方决定

    best = 0.0
    for s in said:
        ref = _norm(s)
        if len(ref) < min_chars:
            continue
        denom = min(len(ref), len(h))
        if denom < min_chars:
            continue
        best = max(best, _lcs(h, ref) / denom)
    return best >= ratio


# ---------------------------------------------------------------- 引擎


class LocalEngine:
    """自带一份 SenseVoice 模型：服务没起来也能听。

    ★ 2026-11-21 从 paraformer 换成 SenseVoice：
      `D:/asr-local/models-sherpa` 里只有 `silero_vad.onnx`，paraformer 那份根本不存在 ——
      `--engine local` 一直是**起不来的**（ImportError/FileNotFound 藏在 except 里）。
      现在默认目录指向 Coopanion 那份 int8 SenseVoice，和 asr_server.py 用的是同一个。
    """

    def __init__(self, models_dir, punct=True):
        import sherpa_onnx

        t0 = time.time()
        self.rec = sherpa_onnx.OfflineRecognizer.from_sense_voice(
            model=os.path.join(models_dir, "model.int8.onnx"),
            tokens=os.path.join(models_dir, "tokens.txt"),
            num_threads=4,
            sample_rate=16000,
            # language="zh" 强制简体中文；use_itn 给数字和标点 —— 这两项是
            # whisper 那版最疼的地方（出来一堆繁体、没标点、数字还是汉字）。
            language="zh",
            use_itn=True,
            debug=False,
        )
        # SenseVoice 自带标点（use_itn），不需要额外的 punct 模型；参数留着只为兼容。
        self.punct = None
        self._log(f"本地模型就绪 {time.time()-t0:.1f}s（{models_dir}）")

    def _log(self, msg):
        log(msg)

    def __call__(self, samples):
        s = self.rec.create_stream()
        s.accept_waveform(16000, samples)
        self.rec.decode_stream(s)
        return (s.result.text or "").strip()


class HttpEngine:
    """共用那个 ASR 服务（默认 8109，SenseVoice）。

    ★ 端点跟原来的 OpenAI 兼容口不一样，别照抄：
      `asr_server.py` 换成 SenseVoice 之后暴露的是
        POST /audio/transcriptions  (multipart, 字段名 `file`)
        → {"text": "...", "lang": "zh", "ms": 432}
      而旧 whisper 那一版是 `/v1/audio/transcriptions` + `response_format=verbose_json`。
      照旧写会 404，而 404 在这条路上表现成「转写失败」—— 用户只看到「说完没反应」。

    ★ 采样率必须 16k：服务端 `_read_wav_16k` 会拿 header 里的采样率核对，
      不是 16000 直接抛 ValueError（调用方应先 canonicalize）。
    这里写 WAV 时就固定 16k，所以天然满足。
    """

    def __init__(self, url="http://127.0.0.1:8109"):
        import requests

        self.url = url.rstrip("/")
        self.s = requests.Session()
        log(f"共用 ASR 服务 {self.url}")

    def __call__(self, samples):
        import io

        buf = io.BytesIO()
        with wave.open(buf, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(16000)
            pcm = (samples * 32767).astype("<i2")
            w.writeframes(pcm.tobytes())
        r = self.s.post(
            f"{self.url}/audio/transcriptions",
            files={"file": ("a.wav", buf.getvalue(), "audio/wav")},
            timeout=120,
        )
        r.raise_for_status()
        return (r.json().get("text") or "").strip()


# ---------------------------------------------------------------- 录音


def make_vad(models_dir):
    import sherpa_onnx

    cfg = sherpa_onnx.VadModelConfig()
    cfg.silero_vad.model = os.path.join(models_dir, "silero_vad.onnx")
    cfg.silero_vad.min_silence_duration = 0.45
    cfg.silero_vad.min_speech_duration = 0.2
    cfg.sample_rate = 16000
    # 环形缓冲 30 秒：一句话说超 30 秒会被切成两段（正常说话不会）
    return sherpa_onnx.VoiceActivityDetector(cfg, buffer_size_in_seconds=30)


def log(msg):
    print(msg, file=sys.stderr, flush=True)


class Ring:
    """环形缓冲：存原始麦克风（消回声**之前**的），用来判断"这段到底是不是回声"。

    为什么需要它：AEC 消完之后还剩多少，是"这句话是不是你自己的"最直接的证据 ——
    全是电脑声音的话，消完基本就没了；你自己说的话，消完还在。
    """

    def __init__(self, seconds=60, sr=16000):
        self.buf = np.zeros(int(seconds * sr), dtype=np.float32)
        self.n = 0                  # 累计写入的样本数（绝对下标）

    def push(self, x):
        x = np.asarray(x, dtype=np.float32)
        idx = np.arange(self.n, self.n + len(x)) % len(self.buf)
        self.buf[idx] = x
        self.n += len(x)

    def get(self, start, length):
        idx = (int(start) + np.arange(int(length))) % len(self.buf)
        return self.buf[idx]


def models_default():
    """SenseVoice 模型目录（本地引擎用）。和 asr_server.py 指向同一份。"""
    return (os.environ.get("DSH_SENSEVOICE_DIR")
            or r"D:\AI\Coopanion\data\home\models\desktop-pet\sensevoice-small-int8-2024-07-17")


def vad_default():
    """silero VAD 目录。

    ★ 必须跟模型目录**分开**：SenseVoice 那份只有 `model.int8.onnx` + `tokens.txt`，
      没有 `silero_vad.onnx`。2026-11-21 看完目录才敢这么写 ——
      合在一起的话，`--engine local` 会在 `make_vad` 那一步 FileNotFound。
    """
    return os.environ.get("DSH_VAD_DIR") or r"D:\asr-local\models-sherpa"


def run(args):
    models_dir = args.models_dir or models_default()
    vad_dir = args.vad_dir or vad_default()
    engine = LocalEngine(models_dir, punct=not args.no_punct) if args.engine == "local" \
        else HttpEngine(args.url)
    vad = make_vad(vad_dir)

    # 攒句器：安静满 N 秒才写成一条（`--batch-silence 0` 可退回逐句写）
    batcher = None
    if args.batch_silence > 0 and not args.dry_run:
        batcher = Batcher(silence=args.batch_silence).start()
        log(f"攒句：安静满 {args.batch_silence:g} 秒才发给会话")

    try:
        _run_loop(args, engine, vad, batcher)
    finally:
        # ★ 收工前把攒着的最后一段发出去。
        #   不发就等于「主人说完最后一句、顺手关了开关，那句永远丢了」——
        #   而那恰恰是最要紧的一句（通常就是「行了」/「别弄了」）。
        if batcher is not None:
            batcher.stop()

def _run_loop(args, engine, vad, batcher=None):
    """真正的录音循环。`run()` 只负责准备和收尾（尤其是收尾时的 flush）。"""

    def handle(samples, raw=None):
        dur = len(samples) / 16000
        if dur < args.min_sec:
            return
        # ---- 硬闸门：AEC 把这段基本消没了 = 它本来就是电脑放出来的声音
        # （实测：纯回声段消完只剩约 1/5，人声段基本不动）
        if raw is not None and args.echo_gate > 0:
            a = float(np.sqrt(np.mean(np.asarray(raw, dtype=np.float64) ** 2)))
            b = float(np.sqrt(np.mean(np.asarray(samples, dtype=np.float64) ** 2)))
            if a > 1e-9 and b / a < args.echo_gate:
                log(f"（{dur:.1f}s 丢掉：消完只剩 {b/a*100:.0f}%，是电脑的声音）")
                return
        rms = float(np.sqrt(np.mean(samples ** 2))) if len(samples) else 0.0
        if rms < args.threshold:
            return                                  # 太安静：多半是环境噪声
        t0 = time.time()
        try:
            text = engine(samples)
        except Exception as exc:
            log(f"转写失败：{exc}")
            return
        if not text:
            return
        # ---- 判「这块声音是不是我自己放的」，**必须转写之后再判**
        #
        #   以前这里是 `if tts_busy(): 丢弃`，只看时间窗口，不看内容。
        #   窗口是按字数估的，我念一句长话能把用户整段话一起吞掉 ——
        #   2026-11-21 主人说的「我从耳机说话你听不到」就是这个。
        #   现在改成：先转写，再拿转出来的字去比窗口里记着的句子。
        #   判不了（窗口里没文字）就留下 —— 宁可漏掉一次自己的回声，
        #   也不能把用户的话丢掉。
        verdict = looks_like_tts(text)
        if verdict is True:
            log(f"识别 {dur:.1f}s / {time.time()-t0:.2f}s：{text}")
            log(f"（{dur:.1f}s 丢掉：这句是我自己念的）")
            return
        log(f"识别 {dur:.1f}s / {time.time()-t0:.2f}s：{text}"
            + ("（静音窗口内，但内容和我说的话对不上 → 是你说的）" if tts_busy() else ""))
        if args.dry_run:
            print(text, flush=True)
            return
        # ★ 逐句写还是攒着写，在这里分岔。
        #   攒着写是对的行为：一段话被 VAD 切成好几段，逐句发会让模型被叫醒好几次、
        #   每次只看到半句。攒成一条才是「一次完整的表达」。
        if batcher is not None:
            batcher.add(text)
            return
        try:
            append_user(text, source="mic")
        except Exception as exc:
            log(f"写不进聊天流：{exc}")

    # ---- 回声消除：拿"电脑在放什么"当参考，从麦克风里把它减掉
    aec = None
    lb_dev, lb_name = None, None
    if not args.no_aec:
        if FdafAec is None or find_loopback_device is None:
            log("缺 aec.py，回声消除关 —— 麦克风照常可用，但扬声器的声音会被一起收进来")
        else:
            lb_dev = args.loopback
            if lb_dev is None:
                lb_dev, lb_name = find_loopback_device()
            if lb_dev is not None:
                aec = FdafAec(frame=512, taps=args.taps, mu=0.35, dt_ratio=args.dt_ratio)
                log(f"回声消除开：参考设备 [{lb_dev}] {lb_name or ''}")
            else:
                log("没找到回环设备（扬声器/立体声混音），回声消除关 —— 可用 --loopback 指定设备号")
    ring = Ring()

    def feed(block, ref_block=None):
        """喂一帧：先消回声，再交给 VAD；消完剩多少用来挡纯回声"""
        frame = np.asarray(block, dtype=np.float32).reshape(-1)
        raw = None
        if aec is not None and ref_block is not None:
            raw = frame.copy()
            ring.push(raw)
            frame = aec.process(frame, np.asarray(ref_block, dtype=np.float32).reshape(-1))
        vad.accept_waveform(frame.tolist())
        while not vad.empty():
            seg = vad.front
            samples = np.array(seg.samples, dtype=np.float32)
            handle(samples, ring.get(seg.start, len(samples)) if raw is not None else None)
            vad.pop()

    if args.from_file:
        log(f"用文件当麦克风：{args.from_file}")

        def load(path):
            with wave.open(path, "rb") as w:
                rate = w.getframerate()
                p = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32)
            if rate != 16000:
                idx = np.linspace(0, len(p) - 1, int(len(p) * 16000 / rate)).astype(int)
                p = p[idx]
            return p / 32768.0

        pcm = load(args.from_file)
        ref_pcm = load(args.ref_file) if args.ref_file else (pcm if aec is not None else None)
        for i in range(0, len(pcm), 512):
            r = ref_pcm[i:i + 512] if ref_pcm is not None else None
            feed(pcm[i:i + 512], r)
        vad.flush()
        while not vad.empty():
            seg = vad.front
            samples = np.array(seg.samples, dtype=np.float32)
            handle(samples, ring.get(seg.start, len(samples)) if aec is not None else None)
            vad.pop()
        log("文件放完了")
        return

    import sounddevice as sd

    if args.list_devices:
        print(sd.query_devices(), flush=True)
        return

    log(f"开始听（设备 {args.device if args.device is not None else '默认'}）"
        f"{'  [dry-run：只打印不写流]' if args.dry_run else ''}")
    ref_stream = None
    if aec is not None:
        try:
            ref_stream = sd.InputStream(samplerate=16000, channels=1, dtype="float32",
                                        blocksize=512, device=lb_dev)
            ref_stream.start()
        except Exception as exc:
            # 设备被别的程序独占、或根本抓不到：退化成不消回声，别整个挂掉
            log(f"回环设备打不开（{exc}），回声消除关")
            aec = None
            ref_stream = None
    with sd.InputStream(samplerate=16000, channels=1, dtype="float32",
                        blocksize=512, device=args.device) as stream:
        while True:
            block, _ = stream.read(512)
            ref, _ = (ref_stream.read(512) if ref_stream is not None else (None, None))
            feed(block, ref)


def main():
    ap = argparse.ArgumentParser(description="麦克风 → 文字 → DSH 聊天流（dsh-mic 捕获进程）")
    ap.add_argument("--engine", choices=["http", "local"], default="http",
                    help="http=共用 ASR 服务（默认，省一份 228MB 模型）；local=自带 SenseVoice")
    ap.add_argument("--url", default="http://127.0.0.1:8109", help="http 模式的 ASR 服务地址")
    ap.add_argument("--models-dir", default=None, help="SenseVoice 模型目录（local 引擎用）")
    ap.add_argument("--vad-dir", default=None, help="silero_vad.onnx 所在目录（和模型目录分开）")
    ap.add_argument("--device", type=int, default=None, help="麦克风设备号")
    ap.add_argument("--list-devices", action="store_true", help="列出输入设备后退出")
    ap.add_argument("--from-file", default=None, help="用 wav 文件代替麦克风（测试）")
    ap.add_argument("--min-sec", type=float, default=0.35, help="短于这个秒数的段丢弃")
    ap.add_argument("--threshold", type=float, default=0.004, help="音量门槛（RMS），滤环境噪声")
    ap.add_argument("--no-punct", action="store_true", help="不加标点（SenseVoice 自带，一般不用）")
    ap.add_argument("--dry-run", action="store_true", help="只打印，不写进聊天流")
    # ---- 攒句：安静满 N 秒才写成一条
    #
    #   ★ 2026-11-21 主人原话：「10s，麦克风没有新的声音，就一起发送给会话。」
    #     为什么必须攒：VAD 按停顿断句，一段话会被切成好几句。逐句发等于让模型
    #     被叫醒好几次、每次只看到半句。攒成一条才是一次完整的表达。
    #     设 0 退回逐句（调试/对比时用）。
    ap.add_argument("--batch-silence", type=float, default=10.0,
                    help="安静满这么多秒就把攒的句子合成一条发出去（0 = 逐句发）")
    # ---- 回声消除
    #
    #   ★ dsh-mic 的默认是**不开**，和 see-now 的 mic.py 正好相反。
    #     理由：这支麦克风是拿来听「你说话」的，而 AEC 要一个回环设备当参考。
    #     主人用的是耳机（GTS19），声音根本不走扬声器 → 没有回声可消；
    #     而开了 AEC 就会多一条参考流，设备打不开时还要退化，纯粹多一个坏点。
    #     什么时候需要它：外放、且只想要某个人的声音。
    ap.add_argument("--aec", action="store_true", help="开回声消除（需要回环设备；默认关）")
    ap.add_argument("--loopback", type=int, default=None,
                    help="回环设备号（抓「电脑在放什么」）。不给就自动找扬声器/立体声混音")
    ap.add_argument("--ref-file", default=None, help="用 wav 当回环参考（配合 --from-file 测试）")
    ap.add_argument("--taps", type=int, default=8192, help="滤波器长度（8192 ≈ 512ms 混响尾巴）")
    ap.add_argument("--dt-ratio", type=float, default=1.4,
                    help="双讲阈值：麦克风峰值超过参考峰值这么多倍就判定「你在说话」，冻住滤波器")
    ap.add_argument("--echo-gate", type=float, default=0.3,
                    help="消完只剩这么多比例就当纯回声丢掉（0 = 不判）。实测纯回声约剩 0.2")
    args = ap.parse_args()

    # `--aec` 是「开」，而 run() 里读的语义是 `args.no_aec`（原设计的默认是开）。
    # 在这里一次性翻过来，别让两种语义在下面混着用 —— 混着用就是「参数写了不生效」。
    args.no_aec = not args.aec

    if args.list_devices:
        import sounddevice as sd
        print(sd.query_devices(), flush=True)
        return

    try:
        run(args)
    except KeyboardInterrupt:
        log("停了")
    except ImportError as exc:
        log(f"缺依赖：{exc}\n  pip install sounddevice numpy（在 ASR 的 venv 里 numpy 已有）")
        return 2
    except Exception as exc:
        log(f"挂了：{exc}")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
