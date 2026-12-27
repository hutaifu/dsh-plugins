# -*- coding: utf-8 -*-
"""Scan the DSH desktop app.asar for files containing a needle, print file path + context.
asar layout: 8-byte pickle header, then JSON header, then concatenated file contents.
"""
import json, struct, sys, re

ASAR = r"D:\Users\NINGMEI\AppData\Local\Programs\DeepSeek Harness\resources\app.asar"
needle = (sys.argv[1] if len(sys.argv) > 1 else "dsh-auth-").encode()

f = open(ASAR, "rb")
# pickle: uint32 headerSize(pickle: payload size), then uint32 string size, then uint32 json size...
# Standard asar: 4 bytes pickle size field (=4), then header string pickle.
def read_pickle_size(fh):
    # first uint32 = size of the pickle payload
    n = struct.unpack("<I", fh.read(4))[0]
    # next uint32 = payload length (string pickle)
    payload_len = struct.unpack("<I", fh.read(4))[0]
    json_len = struct.unpack("<I", fh.read(4))[0]
    hdr = fh.read(json_len)
    fh.seek(0)
    # actual header block size is 8 + aligned payload; base offset:
    block = struct.unpack("<I", fh.read(4))[0]
    hdr2_len = struct.unpack("<I", fh.read(4))[0]
    hdr2 = fh.read(hdr2_len)
    # pad to 4-byte alignment of (4 + hdr2_len)? asar pads header string to 4 bytes
    return json.loads(hdr2.decode("utf-8")), fh.tell()

header, content_start = read_pickle_size(f)
# content_start must be aligned: asar pads with nulls to 4-byte boundary relative to after first 4 bytes
# recompute: total header block = pickle size field (4) + payload; payload = 4(hdr str len)+4(json len)+json + padding
f.seek(0)
p0 = struct.unpack("<I", f.read(4))[0]   # size of pickle payload
s0 = struct.unpack("<I", f.read(4))[0]   # string pickle size field
j0 = struct.unpack("<I", f.read(4))[0]   # json length
js = f.read(j0)
header = json.loads(js.decode("utf-8"))
# content starts after 4 + p0, aligned up to 4
content_start = 4 + p0
# asar aligns data start to 4 bytes; p0 already includes padding
print("content_start:", content_start, file=sys.stderr)

files = []
def walk(node, path):
    for name, meta in node.get("files", {}).items():
        p = path + "/" + name
        if "files" in meta:
            walk(meta, p)
        elif "offset" in meta:
            files.append((p, int(meta["offset"]), int(meta.get("size", 0))))
walk(header, "")

hits = 0
for p, off, size in files:
    if not p.endswith((".js", ".mjs", ".cjs", ".json", ".yaml", ".yml", ".md")):
        continue
    if size <= 0 or size > 40_000_000:
        continue
    f.seek(content_start + off)
    data = f.read(size)
    idxs = [m.start() for m in re.finditer(re.escape(needle), data)]
    if idxs:
        print(f"=== {p}  size={size}  hits={len(idxs)}")
        for i in idxs[:6]:
            a = max(0, i - 260); b = min(len(data), i + 320)
            seg = data[a:b].decode("utf-8", "replace")
            print("  ---", seg.replace("\n", "\n      "))
        hits += 1
        if hits >= 12:
            break
f.close()
