"""q3_server · Qwen3-TTS 本地服务（默认引擎，顶替 8766 上的 IndexTTS2）

契约与 tts_server.py 一致（feiyu 插件 play.js 零改动）：
  POST /tts         {"text","speaker"}  -> 200 audio/wav
  POST /tts_stream  {"text","speaker"}  -> 200 chunked PCM16 LE（按句切，逐句 yield）
  GET  /health

跑在 q3tts-env2（继承 ComfyUI 的 CUDA torch）。环境变量必须带：
  TEMP/TMP/NUMBA_CACHE_DIR -> D:\dsh-workspace\_voice\tmp（C 盘满 = 死锁，11-06 实测）
  HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1（否则卡在联网检查）
端口默认 8766（FEIYU_TTS_PORT 可改）；IndexTTS2 让位：需要回退时先杀本进程再拉 tts_server.py。
"""
import json
import os
import re
import sys
import tempfile
import threading
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

os.environ.setdefault("TEMP", r"D:\dsh-workspace\_voice\tmp")
os.environ.setdefault("TMP", r"D:\dsh-workspace\_voice\tmp")
os.environ.setdefault("NUMBA_CACHE_DIR", r"D:\dsh-workspace\_voice\tmp\numba")
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"

MD = r"D:\dsh-workspace\_voice\q3tts_models\Qwen3-TTS-12Hz-1.7B-Base"
PORT = int(os.environ.get("FEIYU_TTS_PORT", "8766"))

SPEAKERS = {
    "ningyao": r"D:\dsh-workspace\_voice\NingYao\ny_ref_final.wav",
    "ningyao_ab": r"D:\dsh-workspace\_voice\NingYao\refAB.wav",
    "yuechan": r"D:\dsh-workspace\_voice\YueChan\yc_ref_final.wav",
    "aemeath": r"D:\dsh-workspace\dsh-feiyu-voice\assets\aemeath_v10.wav",
}
# ICL 模式需要参考音频的原话（x_vector_only 只提音色丢语气，主人反馈「不像」即此因）。
REF_TEXTS = {
    "ningyao": "两颗野果，换你一路平安。别岔开话题。",  # 11-03 定稿 v2_two 配方文案
}
DEFAULT_SPEAKER = os.environ.get("FEIYU_Q3_DEFAULT", "ningyao")
CLONE_MODE = os.environ.get("FEIYU_Q3_MODE", "icl")  # icl=带语气 / xvec=只音色

_lock = threading.Lock()
_tts = None


def get_tts():
    global _tts
    if _tts is None:
        import torch
        from qwen_tts import Qwen3TTSModel
        _tts = Qwen3TTSModel.from_pretrained(MD, device_map="cuda:0", dtype=torch.float16)
    return _tts


def ref_path(speaker):
    p = SPEAKERS.get(speaker or DEFAULT_SPEAKER) or SPEAKERS[DEFAULT_SPEAKER]
    return p if os.path.exists(p) else SPEAKERS[DEFAULT_SPEAKER]


def split_sentences(text):
    """按句末标点切；单句>40字再硬切，保证首句短、首包快。"""
    parts = [s for s in re.split(r"(?<=[。！？!?；;])", text) if s.strip()]
    out = []
    for s in parts:
        s = s.strip()
        while len(s) > 40:
            out.append(s[:40])
            s = s[40:]
        if s:
            out.append(s)
    return out or [text]


def synth(text, speaker):
    import torch
    m = get_tts()
    ref = ref_path(speaker)
    rt = REF_TEXTS.get(speaker) if CLONE_MODE == "icl" else None
    if rt and os.path.exists(ref):
        wavs, sr = m.generate_voice_clone(
            text=text, language="Chinese", ref_audio=ref, ref_text=rt, x_vector_only_mode=False,
        )
    else:
        wavs, sr = m.generate_voice_clone(
            text=text, language="Chinese", ref_audio=ref, x_vector_only_mode=True,
        )
    return wavs[0], sr


def to22050(audio, sr):
    """播放端 ffplay 硬编码 -ar 22050（play.js:114），这里重采样对齐。"""
    if sr == 22050:
        return audio
    import numpy as np
    n = int(len(audio) * 22050 / sr)
    idx = np.linspace(0, len(audio) - 1, n)
    return np.interp(idx, np.arange(len(audio)), audio).astype("float32")


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_body(self):
        n = int(self.headers.get("content-length") or 0)
        raw = self.rfile.read(n) if n else b"{}"
        body = json.loads(raw.decode("utf-8")) or {}
        text = str(body.get("text") or "").strip()
        speaker = str(body.get("speaker") or DEFAULT_SPEAKER)
        return text, speaker

    def do_GET(self):
        if self.path.startswith("/health"):
            self._json(200, {"ok": True, "engine": "qwen3-tts-1.7b",
                             "default_speaker": DEFAULT_SPEAKER,
                             "speakers": {k: os.path.basename(v) for k, v in SPEAKERS.items()}})
        else:
            self._json(404, {"error": "not found"})

    def do_POST(self):
        if self.path.startswith("/tts_stream"):
            self._stream()
            return
        if not self.path.startswith("/tts"):
            self._json(404, {"error": "not found"})
            return
        try:
            text, speaker = self._read_body()
            if not text:
                self._json(400, {"error": "empty text"})
                return
            import soundfile as sf
            with _lock:
                audio, sr = synth(text, speaker)
                fd, out = tempfile.mkstemp(suffix=".wav", prefix="q3_")
                os.close(fd)
                try:
                    sf.write(out, audio, sr)
                    data = open(out, "rb").read()
                finally:
                    try:
                        os.remove(out)
                    except OSError:
                        pass
            self.send_response(200)
            self.send_header("content-type", "audio/wav")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            sys.stderr.write(f"[q3 tts] ok {len(data)}B {text[:20]}\n")
        except Exception as e:
            sys.stderr.write("[q3 tts] fail " + traceback.format_exc() + "\n")
            try:
                self._json(500, {"error": f"{type(e).__name__}: {e}"})
            except Exception:
                pass

    def _stream(self):
        """逐句合成逐句吐 —— 首包 = 第一句合成完（约 4~8 秒）。"""
        import time
        import torch
        try:
            text, speaker = self._read_body()
            if not text:
                self._json(400, {"error": "empty text"})
                return
        except Exception as e:
            self._json(400, {"error": f"bad request: {e}"})
            return
        self.send_response(200)
        self.send_header("content-type", "audio/L16;rate=22050;channels=1")
        self.send_header("transfer-encoding", "chunked")
        self.end_headers()
        t0 = time.time()
        first = None
        total = 0
        try:
            for sent in split_sentences(text):
                with _lock:
                    audio, sr = synth(sent, speaker)
                audio = to22050(audio, sr)
                pcm = torch.from_numpy(audio).clamp(-1, 1).mul(32767).to(torch.int16).numpy().tobytes()
                if not pcm:
                    continue
                if first is None:
                    first = time.time() - t0
                total += len(pcm)
                self.wfile.write(b"%X\r\n" % len(pcm))
                self.wfile.write(pcm)
                self.wfile.write(b"\r\n")
                self.wfile.flush()
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
            sys.stderr.write(f"[q3 stream] ok {total}B first={-1 if first is None else round(first,2)}s {text[:20]}\n")
        except (ConnectionResetError, BrokenPipeError) as e:
            sys.stderr.write(f"[q3 stream] client gone: {type(e).__name__}\n")
        except Exception:
            sys.stderr.write("[q3 stream] fail " + traceback.format_exc() + "\n")

    def log_message(self, fmt, *args):
        pass

    def handle_one_request(self):
        try:
            super().handle_one_request()
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError) as e:
            sys.stderr.write(f"[conn] {type(e).__name__}\n")
            self.close_connection = True


def main():
    sys.stderr.write(f"[q3] loading model (ref={os.path.basename(ref_path(DEFAULT_SPEAKER))})\n")
    get_tts()
    try:
        synth("预热。", DEFAULT_SPEAKER)
        sys.stderr.write("[q3] warmup done\n")
    except Exception:
        sys.stderr.write("[q3] warmup failed (continuing) " + traceback.format_exc() + "\n")
    try:
        httpd = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    except OSError:
        sys.stderr.write(f"[q3] port {PORT} busy, exiting\n")
        return
    sys.stderr.write(f"[q3] ready on http://127.0.0.1:{PORT}\n")
    httpd.serve_forever()


if __name__ == "__main__":
    main()
