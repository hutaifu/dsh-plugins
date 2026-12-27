# -*- coding: utf-8 -*-
"""asar tool: list files matching a name, extract a file, or locate byte offsets -> file paths."""
import json, struct, sys, os

ASAR = r"D:\Users\NINGMEI\AppData\Local\Programs\DeepSeek Harness\resources\app.asar"

def load():
    f = open(ASAR, "rb")
    # asar header: [uint32 header_size][uint32 string_pickle_size][uint32 json_size][json + NUL pad]
    # content starts at 8 + header_size (header_size covers the payload after the first uint32)
    f.seek(0)
    h_size = struct.unpack("<I", f.read(4))[0]
    f.read(4)  # string pickle size
    j0 = struct.unpack("<I", f.read(4))[0]
    raw = f.read(j0)
    header = json.loads(raw.decode("utf-8").rstrip("\x00"))
    content_start = 8 + h_size
    return f, header, content_start

files = []
def walk(node, path):
    for name, meta in node.get("files", {}).items():
        p = path + "/" + name
        if "files" in meta:
            walk(meta, p)
        elif "offset" in meta:
            files.append((p, int(meta["offset"]), int(meta.get("size", 0))))

def cmd_list(pat):
    f, header, cs = load()
    walk(header, "")
    for p, off, size in files:
        if pat.lower() in p.lower():
            print(f"{p}  size={size} offset={off}")

def cmd_extract(path, out):
    f, header, cs = load()
    walk(header, "")
    for p, off, size in files:
        if p == path:
            f.seek(cs + off)
            data = f.read(size)
            os.makedirs(os.path.dirname(out), exist_ok=True)
            open(out, "wb").write(data)
            print(f"extracted {len(data)} bytes -> {out}")
            return
    print("not found:", path); sys.exit(1)

def cmd_which(offset):
    f, header, cs = load()
    walk(header, "")
    rel = offset - cs
    cands = [(p, off, size) for p, off, size in files if off <= rel < off + size]
    for p, off, size in cands:
        print(f"{p}  fileoff={rel-off} of size={size}")
    if not cands:
        print("no file contains absolute offset", offset, "(rel", rel, ")")

if __name__ == "__main__":
    c = sys.argv[1]
    if c == "list": cmd_list(sys.argv[2])
    elif c == "extract": cmd_extract(sys.argv[2], sys.argv[3])
    elif c == "which": cmd_which(int(sys.argv[2]))
