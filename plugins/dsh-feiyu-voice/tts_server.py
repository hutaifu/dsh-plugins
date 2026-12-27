"""dsh-feiyu-voice · 本地 TTS 服务（爱弥斯音色，IndexTTS2）

常驻进程：模型只加载一次，之后每次请求直接合成。

  POST /tts         {"text": "..."}  →  200 audio/wav（失败 500 + {"error": "..."}）
  POST /tts_stream  {"text": "..."}  →  200 chunked PCM16 LE 22050 mono（首句合成完即出首包）
  GET  /health                      →  {"ok": true, "engine": "indextts2", "ref": "..."}

端口默认 8766，可用环境变量 FEIYU_TTS_PORT 改。
"""

import json
import os
import sys
import tempfile
import threading
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MD = r"D:\dsh-workspace\_voice\index-tts2"
SRC = r"D:\dsh-workspace\_voice\indextts-src\index-tts-main"
PORT = int(os.environ.get("FEIYU_TTS_PORT", "8766"))

# 本地多音色注册表：请求体里的 "speaker" 在这里查参考音频。
# 加一个新角色 = 丢一个干净人声 wav 进来 + 这里加一行，代码其余部分不动。
SPEAKERS = {
    "aemeath": r"D:\dsh-workspace\dsh-feiyu-voice\assets\aemeath_v10.wav",
    "ningyao": r"D:\dsh-workspace\_voice\NingYao\ny_ref_final.wav",
    "ningyao_ab": r"D:\dsh-workspace\_voice\NingYao\refAB.wav",
    "yuechan": r"D:\dsh-workspace\_voice\YueChan\yc_ref_final.wav",
}
DEFAULT_SPEAKER = "aemeath"


def ref_path(speaker):
    """按 speaker 名查参考音频。

    ★ 2026-11-20 改：以前「找不到就退回默认音色」—— 那是**报假信**：
      主人以为在听宁姚，其实服务端悄悄换成了爱弥斯（声音完全不同，
      但请求成功、返回正常音频，客户端看不出任何异常）。
      宁可报错：调用方能立刻知道「这个音色名拼错了 / 参考音频没了」。
      只在 speaker 为空（没指定）时才用默认音色。
    """
    name = speaker or DEFAULT_SPEAKER
    if name not in SPEAKERS:
        raise KeyError("unknown speaker: %r（可选：%s）" % (name, ", ".join(sorted(SPEAKERS))))
    p = SPEAKERS[name]
    if not os.path.exists(p):
        raise FileNotFoundError("参考音频不存在：%s（speaker=%s）" % (p, name))
    return p

os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
sys.path.insert(0, SRC)

_lock = threading.Lock()
_tts = None


def get_tts():
    global _tts
    if _tts is None:
        from indextts.infer_v2 import IndexTTS2

        _tts = IndexTTS2(
            cfg_path=os.path.join(MD, "config.yaml"),
            model_dir=MD,
            use_fp16=True,
            device="cuda",
            use_cuda_kernel=False,
        )
    return _tts


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith("/health"):
            self._json(200, {
                "ok": True,
                "engine": "indextts2",
                "speakers": {k: os.path.basename(v) for k, v in SPEAKERS.items()},
            })
        else:
            self._json(404, {"error": "not found"})

    def _check_speaker(self, speaker):
        """speaker 不认识/参考音频没了 → 直接 400。

        ★ 2026-11-20：以前是静默退回默认音色（听起来像别人），现在报错。
          报 400 而不是 500 —— 这是客户端能修的问题（名字写错了），
          不是服务端崩了。
        """
        name = speaker or DEFAULT_SPEAKER
        if name not in SPEAKERS:
            self._json(400, {"error": "unknown speaker: %r" % name,
                             "available": sorted(SPEAKERS)})
            return None
        p = SPEAKERS[name]
        if not os.path.exists(p):
            self._json(400, {"error": "reference audio missing for speaker %r: %s" % (name, p)})
            return None
        return p

    def _tts_stream(self):
        """POST /tts_stream → chunked PCM16 LE 22050 mono（首句合成完即出首包）。"""
        import time
        import torch

        try:
            n = int(self.headers.get("content-length") or 0)
            raw = self.rfile.read(n) if n else b"{}"
            body = json.loads(raw.decode("utf-8")) or {}
            text = str(body.get("text") or "").strip()
            speaker = str(body.get("speaker") or DEFAULT_SPEAKER)
            if not text:
                self._json(400, {"error": "empty text"})
                return
            ref = self._check_speaker(speaker)
            if ref is None:
                return
        except Exception as e:  # noqa: BLE001
            self._json(400, {"error": f"bad request: {type(e).__name__}: {e}"})
            return

        # output_path 是必填位置参数（infer_v2.py:371）；流式要显式传 None，
        # 走 :724-726 的 return None 分支（不拼接、不存盘）。
        # 先把生成器建出来再发头 —— 参数/签名类错误还能回 500 JSON。
        try:
            # more_segment_before 按位置绑到 infer_generator 的 quick_streaming_tokens
            # （infer_v2.py:375→:382→:400→:523→front.py:621）。80 token ≈ 前 60 余字
            # 保持逐句分段，首段合成完即 yield；超过 80 后恢复正常合并。
            gen = get_tts().infer(
                spk_audio_prompt=ref_path(speaker), text=text, output_path=None, stream_return=True,
                more_segment_before=80,
            )
        except Exception as e:  # noqa: BLE001
            sys.stderr.write("[tts_stream] init fail " + traceback.format_exc() + "\n")
            self._json(500, {"error": f"{type(e).__name__}: {e}"})
            return

        self.send_response(200)
        self.send_header("content-type", "audio/L16;rate=22050;channels=1")
        self.send_header("transfer-encoding", "chunked")
        self.end_headers()

        t0 = time.time()
        first = None
        total = 0
        try:
            with _lock:
                try:
                    while True:
                        try:
                            piece = next(gen)
                        except StopIteration:
                            break
                        if piece is None:
                            continue
                        # infer 在流式分支给的是 float32（clamp 后仍是浮点），自己转 int16
                        pcm = piece.clamp(-32767, 32767).to(torch.int16).cpu().numpy().tobytes()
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
                finally:
                    # 客户端提前挂断时，close() 会在生成器挂起点抛出 —— 必须在锁内吃掉，
                    # 既保证释放锁，也保证不把异常漏给连接处理（历史上这类异常打死过进程）。
                    try:
                        if gen is not None:
                            gen.close()
                    except Exception:  # noqa: BLE001
                        pass
                    gen = None
            sys.stderr.write(
                f"[tts_stream] ok {total}B first={-1 if first is None else round(first, 2)}s {text[:20]}\n"
            )
        except (ConnectionResetError, BrokenPipeError) as e:
            # 客户端提前挂断 = 正常截断，绝不能杀掉进程
            sys.stderr.write(f"[tts_stream] client gone: {type(e).__name__}\n")
        except Exception:  # noqa: BLE001
            # 头已发出，没法回 JSON；半途断流由客户端按失败回退整段路径
            sys.stderr.write("[tts_stream] fail " + traceback.format_exc() + "\n")

    def do_POST(self):
        if self.path.startswith("/tts_stream"):
            try:
                self._tts_stream()
            except Exception:  # noqa: BLE001
                sys.stderr.write("[tts_stream] outer " + traceback.format_exc() + "\n")
            return
        if not self.path.startswith("/tts"):
            self._json(404, {"error": "not found"})
            return
        try:
            n = int(self.headers.get("content-length") or 0)
            raw = self.rfile.read(n) if n else b"{}"
            body = json.loads(raw.decode("utf-8")) or {}
            text = str(body.get("text") or "").strip()
            speaker = str(body.get("speaker") or DEFAULT_SPEAKER)
            if not text:
                self._json(400, {"error": "empty text"})
                return
            ref = self._check_speaker(speaker)
            if ref is None:
                return
            fd, out = tempfile.mkstemp(suffix=".wav", prefix="feiyu_")
            os.close(fd)
            try:
                with _lock:
                    get_tts().infer(spk_audio_prompt=ref, text=text, output_path=out)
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
            sys.stderr.write(f"[tts] ok {len(data)}B {text[:20]}\n")
        except Exception as e:  # noqa: BLE001
            sys.stderr.write("[tts] fail " + traceback.format_exc() + "\n")
            self._json(500, {"error": f"{type(e).__name__}: {e}"})

    def log_message(self, fmt, *args):  # 安静点
        pass

    def handle_one_request(self):
        # 兜底闸：socket 层异常（连接被重置等）在这吃掉，只断这条连接，
        # 不让它冒到 socketserver 把整个服务进程打死。
        try:
            super().handle_one_request()
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError) as e:
            sys.stderr.write(f"[conn] {type(e).__name__}\n")
            self.close_connection = True


def main():
    sys.stderr.write(f"[tts] loading model, ref={os.path.basename(ref_path(DEFAULT_SPEAKER))}\n")
    get_tts()
    # 预热：CUDA 卷积算法选择等一次性成本，压在启动而不是压在用户的第一句话上
    # （实测：新进程首请求 first packet 17.2s，第二个请求 9.9s）。
    try:
        fd, dummy = tempfile.mkstemp(suffix=".wav", prefix="feiyu_warm_")
        os.close(fd)
        try:
            with _lock:
                get_tts().infer(spk_audio_prompt=ref_path(DEFAULT_SPEAKER), text="预热。", output_path=dummy)
        finally:
            try:
                os.remove(dummy)
            except OSError:
                pass
        sys.stderr.write("[tts] warmup done\n")
    except Exception:  # noqa: BLE001
        sys.stderr.write("[tts] warmup failed (continuing) " + traceback.format_exc() + "\n")
    try:
        httpd = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    except OSError:
        # 端口已被另一个实例占着 = 重复拉起（点按钮和首句话各 spawn 了一个）。
        # 静默退出，别留一个崩着的红字进程吓用户。
        sys.stderr.write(f"[tts] port {PORT} already in use, exiting quietly\n")
        return
    sys.stderr.write(f"[tts] ready on http://127.0.0.1:{PORT}\n")
    httpd.serve_forever()


if __name__ == "__main__":
    main()
