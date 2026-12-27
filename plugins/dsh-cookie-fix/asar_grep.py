# -*- coding: utf-8 -*-
"""Extract a byte window around the literal needle inside app.asar (raw scan, no header parse)."""
import sys
ASAR = r"D:\Users\NINGMEI\AppData\Local\Programs\DeepSeek Harness\resources\app.asar"
needle = sys.argv[1].encode()
before = int(sys.argv[2]) if len(sys.argv) > 2 else 1500
after = int(sys.argv[3]) if len(sys.argv) > 3 else 2500
maxhits = int(sys.argv[4]) if len(sys.argv) > 4 else 8
import re
data = open(ASAR, "rb")
# stream in chunks to handle 182MB
CH = 64 * 1024 * 1024
pos = 0
prev = b""
found = 0
with open(ASAR, "rb") as f:
    buf = b""
    base = 0
    while True:
        chunk = f.read(CH)
        if not chunk:
            break
        buf = buf[-8:] + chunk if buf else chunk
        for m in re.finditer(re.escape(needle), buf):
            a = max(0, m.start() - before)
            b = min(len(buf), m.end() + after)
            print(f"@@@ offset={base + m.start()}")
            print(buf[a:b].decode("utf-8", "replace"))
            print("@@@END")
            found += 1
            if found >= maxhits:
                sys.exit(0)
        base += len(chunk) - (8 if True else 0)
        # keep tail for overlap: simpler—recompute base as absolute of buf start
        # buf started at (previous base + 8?) — do exact: store absolute start
print("no hits")
