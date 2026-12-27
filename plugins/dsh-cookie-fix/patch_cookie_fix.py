# -*- coding: utf-8 -*-
"""
DSH 桌面版 cookie 431 根治补丁：把 cookieName() 的哈希后缀改成固定名。
原理：cookie 名原来 = "dsh-auth-" + base64url(sha256("127.0.0.1:<随机端口>"))
      → 每次启动端口不同 → 名字不同 → Chromium cookie 库无限累积 → Cookie 头撑爆 16KB → 431。
改法：等长原地替换，cookie 名固定为 "dsh-auth-session" + 填充，每次启动覆盖同一条。
      等长 → asar header 的 offset/size 全不变 → 不需要 repack。
安全：cookie 值本身仍带 HMAC 签名 + payload.authority 校验，固定名不削弱鉴权。
用法：
  py patch_cookie_fix.py            # 干跑：只验证定位与替换串，不写
  py patch_cookie_fix.py --apply    # 真写（要求 DSH 已退出；脚本会检查）
"""
import os, re, sys, time, shutil

ASAR = os.environ.get("PATCH_ASAR", r"D:\Users\NINGMEI\AppData\Local\Programs\DeepSeek Harness\resources\app.asar")

ORIG = b'COOKIE_PREFIX + encodeBase64Url(createHash("sha256").update(authority).digest())'

def build_replacement():
    # 结果表达式：COOKIE_PREFIX + "session……固定串"
    head = b'COOKIE_PREFIX + "session-fixed-cookie-name-pad-'
    pad_len = len(ORIG) - len(head) - 1  # -1 给收尾的双引号
    assert pad_len > 0, "head too long"
    repl = head + b"x" * pad_len + b'"'
    assert len(repl) == len(ORIG)
    return repl

REPL = build_replacement()

def main():
    apply = "--apply" in sys.argv
    data = open(ASAR, "rb").read()
    hits = [m.start() for m in re.finditer(re.escape(ORIG), data)]
    print(f"asar size        : {len(data)}")
    print(f"original pattern : {ORIG.decode()}")
    print(f"replacement      : {REPL.decode()}")
    print(f"lengths          : orig={len(ORIG)} repl={len(REPL)} equal={len(ORIG)==len(REPL)}")
    print(f"hits             : {len(hits)} at {hits}")
    if len(hits) != 1:
        print("!! 命中数不是 1，拒绝继续（可能官方已修 / 版本不同）")
        sys.exit(2)
    # 反向测试（尺子要验）：故意搜一个不该存在的串，必须 0 命中
    assert not re.search(re.escape(b'COOKIE_PREFIX + "session-fixed'), data), "already patched?"
    if not apply:
        print("dry-run only. 加 --apply 才真写。")
        return
    # 安全检查：DSH 进程必须已退出（subprocess 解析 tasklist；findstr 读不了中文是已知坑）
    if os.environ.get("PATCH_SKIP_PROCCHECK") == "1":
        print("proc check: SKIPPED via PATCH_SKIP_PROCCHECK (executor verified stop)")
    else:
        import subprocess
        out = subprocess.run(["tasklist", "/FI", "IMAGENAME eq DeepSeek Harness.exe", "/FO", "CSV", "/NH"],
                             capture_output=True, text=True, encoding="gbk", errors="replace").stdout
        alive = [l for l in out.splitlines() if "DeepSeek" in l]
        if alive:
            print(f"!! DSH 还有 {len(alive)} 个进程在跑，拒绝写")
            sys.exit(3)
    # 备份写到工作区（resources 目录禁止新建文件，18:18 实测 Errno 13）
    bakdir = os.environ.get("PATCH_BAKDIR") or os.path.dirname(os.path.abspath(__file__))
    bak = os.path.join(bakdir, "app.asar.bak-" + time.strftime("%Y%m%d%H%M%S"))
    shutil.copy2(ASAR, bak)
    print(f"backup -> {bak}")
    off = hits[0]
    with open(ASAR, "r+b") as f:
        f.seek(off)
        f.write(REPL)
    # 校验
    data2 = open(ASAR, "rb").read()
    ok = (len(data2) == len(data)
          and data2[off:off+len(REPL)] == REPL
          and not re.search(re.escape(ORIG), data2))
    print("verify size+content:", "OK" if ok else "FAILED")
    if not ok:
        shutil.copy2(bak, ASAR)
        print("校验失败，已自动回滚。")
        sys.exit(4)
    print("补丁完成。重启 DSH 两次后，cookie 库里 dsh-auth% 应恒为 1 条。")

if __name__ == "__main__":
    main()

