# 逐块到达时间探测：POST /tts_stream，读 HTTP 分块，打印每块到达时刻。
# 判据：第二块与第一块的间隔 ≈0 ⇒ 服务端一锅炖（分段失效）；间隔数秒 ⇒ 分段正常。
import json, sys, time, urllib.request

TEXT = sys.argv[1] if len(sys.argv) > 1 else "主人，我把这几天的账都翻了一遍。声音慢的根子不在模型本身，在流式分段上。以前首句合成完就能出声，现在得等整段跑完才吐字。我今天把它修好，修完再拿实测数字给你看。"
SPK = sys.argv[2] if len(sys.argv) > 2 else "ningyao"

body = json.dumps({"text": TEXT, "speaker": SPK}).encode("utf-8")
req = urllib.request.Request("http://127.0.0.1:8766/tts_stream", data=body,
                             headers={"content-type": "application/json"})
t0 = time.time()
resp = urllib.request.urlopen(req, timeout=900)
stream = resp.fp  # 原始 socket 文件对象，读到底为止（不等整包）
arrivals = []
total = 0
buf = b""
while True:
    # 极简 chunked 解析：先读一行十六进制长度，再读该长度数据 + CRLF
    line = stream.readline()
    if not line:
        break
    try:
        n = int(line.strip(), 16)
    except ValueError:
        continue
    if n == 0:
        break
    data = b""
    while len(data) < n:
        part = stream.read(n - len(data))
        if not part:
            break
        data += part
    stream.read(2)  # CRLF
    arrivals.append(round(time.time() - t0, 2))
    total += len(data)
    if len(arrivals) >= 40:
        break
resp.close()

seg = len(TEXT)
print(f"text_chars={seg} speaker={SPK} total={total}B pieces={len(arrivals)}")
print("arrival:", arrivals)
if len(arrivals) >= 2:
    gaps = [round(arrivals[i] - arrivals[i - 1], 2) for i in range(1, len(arrivals))]
    print("gaps:", gaps)
audio_s = round(total / 2 / 22050, 1)
print(f"audio≈{audio_s}s first={arrivals[0] if arrivals else 'NONE'}s")
