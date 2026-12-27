#!/usr/bin/env python3
"""test_batcher.py —— 验「安静满 N 秒才合成一条」这件事真的成立。

★ 这是反向测试，不是「跑一遍没报错」：
  1. 攒三句 → 立刻查文件：**必须**还是空的（证明它没有逐句写）
  2. 等满安静时间 → 查文件：**必须**只有一条，且三句都在里面
  3. 「还在说话」时不许发：每 0.3 秒加一句、持续超过安静时间 → 仍应是空的
  4. 收工 flush：攒着的必须发出去（不能吞掉最后一句）
  5. 空句子不刷新计时器（噪声不该让计时器永远不静）
"""
import json
import os
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
os.environ["DSH_VIDEO_CACHE_DIR"] = tempfile.mkdtemp(prefix="mic-batcher-")

import mic  # noqa: E402

CHAT = mic.CHAT_FILE
SILENCE = 1.0        # 测试用 1 秒，别等 10 秒（逻辑相同，只是数字小）

passed = 0


def ok(name):
    global passed
    passed += 1
    print("  ✓ " + name)


def lines():
    if not os.path.exists(CHAT):
        return []
    out = []
    with open(CHAT, "r", encoding="utf-8") as f:
        for ln in f:
            ln = ln.strip()
            if ln:
                out.append(json.loads(ln))
    return out


def reset():
    if os.path.exists(CHAT):
        os.remove(CHAT)


print("chat 文件：", CHAT)

# ---- 1. 攒着不发 ----
reset()
b = mic.Batcher(silence=SILENCE).start()
b.add("我们今天下午三点")
b.add("在会议室讨论项目进度")
b.add("要准备三个文档和两份报表")
time.sleep(0.3)
assert lines() == [], "★ 攒句期间不该写文件（说明还在逐句发）"
ok("攒三句 → 文件仍是空的（没有逐句写）")

# ---- 2. 安静满 → 合成一条 ----
time.sleep(SILENCE + 0.8)
got = lines()
assert len(got) == 1, f"★ 应该只有一条，实际 {len(got)} 条：{got}"
text = got[0]["text"]
assert "三点" in text and "会议室" in text and "三个文档" in text, f"★ 三句没都在里面：{text}"
assert got[0]["role"] == "user", "role 应该是 user"
assert got[0].get("source") == "mic", f"source 应该是 mic：{got[0]}"
ok(f"安静满 {SILENCE:g}s → 合成一条，三句都在（{len(text)} 字）")

# ---- 3. 还在说就不许发 ----
reset()
b2 = mic.Batcher(silence=SILENCE).start()
for i in range(8):                      # 连续 2.4 秒，超过 silence
    b2.add(f"第{i}句")
    time.sleep(0.3)
assert lines() == [], f"★ 一直在说话却发出去了：{lines()}"
ok("持续说话（超过安静时间）→ 不发（计时器被新句子重置）")

# ---- 4. 收工 flush 不能吞最后一句 ----
n = b2.stop()
time.sleep(0.2)
got = lines()
assert len(got) == 1, f"★ 收工应该发出攒着的那些，实际 {len(got)} 条"
assert got[0]["text"].count("句") == 8, f"★ 8 句应该都在：{got[0]['text']}"
ok("收工 flush → 攒着的 8 句一起发出（没吞最后一句）")

# ---- 5. 空句子不刷新计时器 ----
reset()
b3 = mic.Batcher(silence=SILENCE).start()
b3.add("真的一句话")
time.sleep(0.6)
b3.add("")                              # 空：不该重置
b3.add("   ")                           # 空白：同样不该重置
time.sleep(SILENCE - 0.2)               # 距第一句已经超过 silence
got = lines()
assert len(got) == 1, f"★ 空句子拖住了发送（计时器被空句刷新）：{lines()}"
ok("空句子不重置计时器（噪声不会让计时永远不静）")
b3.stop()

print(f"\n全部通过：{passed} 项")
