# -*- coding: utf-8 -*-
"""
独立执行器（由 Windows 任务计划程序在 DSH 之外拉起，避免被应用退出时连带杀掉）：
  1. 退出 DSH 全部进程
  2. 等 app.asar / cookie 库解锁
  3. 备份并清空 cookie 库里的 dsh-auth% 残留（防旧随机名 cookie 继续撑头）
  4. 调 patch_cookie_fix.py --apply 打等长补丁（失败自动回滚）
  5. 重启 DSH
  6. 自删计划任务
日志：同目录 executor.log
"""
import os, subprocess, sys, time, shutil, sqlite3

HERE = os.path.dirname(os.path.abspath(__file__))
LOG = os.path.join(HERE, "executor.log")
ASAR = r"D:\Users\NINGMEI\AppData\Local\Programs\DeepSeek Harness\resources\app.asar"
EXE = r"D:\Users\NINGMEI\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe"
COOKIEDB = os.path.expandvars(r"%APPDATA%\@deepseek-ai\dsh-desktop\Network\Cookies")
TASK = "DSHCookiePatch"

def log(msg):
    line = time.strftime("[%m-%d %H:%M:%S] ") + msg
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(line + "\n")
    print(line)

def dsh_procs():
    out = subprocess.run(["tasklist", "/FI", "IMAGENAME eq DeepSeek Harness.exe", "/FO", "CSV", "/NH"],
                         capture_output=True, text=True, encoding="gbk", errors="replace").stdout
    return [l for l in out.splitlines() if "DeepSeek" in l]

def main():
    log("=== executor start ===")
    # 防呆：如果补丁已经打过，直接重启走人
    data = open(ASAR, "rb").read()
    if b'COOKIE_PREFIX + "session-fixed' in data:
        log("already patched, skip")
    else:
        # 1+2. 退出 DSH：杀→等→再杀，最多 3 轮（18:18 实测一轮杀不干净）
        for round in range(3):
            subprocess.run(["taskkill", "/F", "/T", "/IM", "DeepSeek Harness.exe"], capture_output=True)
            log(f"taskkill round {round+1} issued")
            for i in range(30):
                time.sleep(1)
                if not dsh_procs():
                    break
            left = len(dsh_procs())
            log(f"after round {round+1}: procs left = {left}")
            if left == 0:
                break
        # 真闸门：r+b 打开 app.asar（文件锁 + ACL 一起验）
        unlocked = False
        for i in range(15):
            try:
                with open(ASAR, "r+b"):
                    unlocked = True
                break
            except OSError as e:
                log(f"r+b try {i+1}: {e.__class__.__name__} {e.errno}")
                time.sleep(2)
        if not unlocked:
            log("!! asar not writable (locked or ACL), abort; relaunch unpatched")
            subprocess.Popen([EXE])
            finish()
            return
        log("asar r+b: OK")
        # 3. cookie 库清理（备份后删 dsh-auth%）
        try:
            if os.path.exists(COOKIEDB):
                bak = COOKIEDB + ".bak-" + time.strftime("%Y%m%d%H%M%S")
                shutil.copy2(COOKIEDB, bak)
                con = sqlite3.connect(COOKIEDB)
                cur = con.execute("DELETE FROM cookies WHERE name LIKE 'dsh-auth%'")
                con.commit()
                n = cur.rowcount
                con.close()
                log(f"cookie db cleaned: {n} rows removed, backup={os.path.basename(bak)}")
            else:
                log("cookie db not found (ok)")
        except Exception as e:
            log(f"cookie clean failed (continue): {e}")
        # 4. 打补丁
        r = subprocess.run([sys.executable, os.path.join(HERE, "patch_cookie_fix.py"), "--apply"],
                           capture_output=True, text=True, encoding="utf-8", errors="replace")
        log("patch rc=%d\n%s\n%s" % (r.returncode, r.stdout, r.stderr))
    # 5. 重启 DSH
    subprocess.Popen([EXE, "--no-sandbox"] if False else [EXE])
    log("DSH relaunched")
    finish()

def finish():
    subprocess.run(["schtasks", "/Delete", "/TN", TASK, "/F"], capture_output=True)
    log("=== executor done, task deleted ===")

if __name__ == "__main__":
    main()
