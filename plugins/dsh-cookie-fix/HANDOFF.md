# DSH 桌面版 cookie 撑爆 431 —— 根治方案交接

状态：**根因已用源码二次确认；根治补丁已设计好，未实施。**
时间：2026-11-01 17:45（会话 edbf3112 换气截断前的落盘）

## 1. 根因（源码级证据）

asar 内 `lib/types/browser-auth.js`（app.asar 绝对偏移 22589724 / 22592296 两段上下文已核对）：

```js
const COOKIE_PREFIX = "dsh-auth-";
function cookieName(authority) {
    return COOKIE_PREFIX + encodeBase64Url(createHash("sha256").update(authority).digest());
}
```

- `authority` = `127.0.0.1:<随机端口>`（本次是 55686）。host 每次启动换端口 → cookie 名每次不同。
- `sessionCookie()` 写 `Max-Age=30天`，Chromium 存进
  `%APPDATA%\@deepseek-ai\dsh-desktop\Network\Cookies`，应用从不清理。
- 每次启动 +1 条（名字不同、域相同 → 全部随请求发送）。攒到 ~70 条时 Cookie 头 16117B，
  越过 Node http 默认 maxHeaderSize 16384B → host 回 431 → 主进程 `!response.ok`
  抛 `desktop welcome: Web authentication failed` → 崩溃弹窗。
- 已排除：登录凭据（在 `.dsh\.credentials.yaml`，无关）、代理（Clash 10-31 后未运行）、
  host 本身健康（手动拉起 303/200 正常）。
- Node 侧 `maxHeaderSize` 在应用代码里不可配置（asar 全文搜 `DSH_PORT`/`webPort`/`desktopPort` 均无命中；
  唯一 `maxHeaderSize` 命中是 got 库的 client option，无关）。

## 2. 方案 B（根治，推荐）：asar 原地等长补丁

把 cookie 名改成固定值，让每次启动**覆盖同一条 cookie** 而不是新增：

```
原： COOKIE_PREFIX + encodeBase64Url(createHash("sha256").update(authority).digest())
改： COOKIE_PREFIX + ("session"/*…………补空格到等长…………*/)
```

- 关键：**替换必须与原字节串等长** → asar header 的 offset/size 全部不变 →
  不需要 repack asar，直接对 `resources\app.asar` 做二进制原地替换。
- 安全性：cookie 值本身带 HMAC 签名 + payload.authority 校验（decodeCookie 已读），
  固定名不削弱鉴权；Chromium 按域隔离（127.0.0.1）仍在。
- 读写共用同一个 `cookieName()`，改一处两端一致。
- 操作步骤（下一轮做）：
  1. 完全退出 DSH 桌面版（沙箱内进程先保住——**从独立 cmd 延迟执行**，见方案 A 的脚本模式）。
  2. 备份 `app.asar` → `app.asar.bak-<ts>`（182MB，同盘 rename+copy）。
  3. 用 Python 在 asar 里定位 `COOKIE_PREFIX + encodeBase64Url(createHash("sha256")` 这段
     （工具已备好：`py dsh-cookie-fix\asar_grep.py "COOKIE_PREFIX" 2200 3000 4`，命中 offset 22589724/22592296）。
  4. 等长替换写入；校验文件总大小不变。
  5. 重启应用两次（模拟两次启动），确认 cookie 库里 `dsh-auth%` 只有 ≤2 条（新旧名各一，旧的会过期）。
- 风险与回滚：自动更新（app-update.yml 存在）会覆盖补丁——覆盖即说明官方可能已修；
  若未修且更新后复发，重打一次补丁即可。回滚 = 还原 .bak。

## 3. 方案 A（兜底，零侵入）：每周自动清 cookie

- 现成清理脚本 `clean-cookies.js` **不在本工作区**（上个会话没落在这台目录；本会话搜过 D:\dsh-workspace 无命中）。
- 替代实现：Python 3.12（`py -3` = C:\Users\NINGMEI\.dsh\bili-duty\python\python.exe，标准库带 sqlite3）
  打开 `%APPDATA%\@deepseek-ai\dsh-desktop\Network\Cookies`，
  `DELETE FROM cookies WHERE name LIKE 'dsh-auth%'`，先复制备份。
- 用 schtasks 每周日跑一次；跑之前检测 DSH 进程，若在跑则**跳过并下小时重试**（避免写锁冲突）。
- 注意：应用运行时 SQLite 被 Chromium 持有，可能锁库——清理脚本要在应用退出时才有意义，
  所以 schtasks 触发时间选低频+可失败重试，或干脆挂在快捷方式启动前（launcher 包装）。

## 4. 本会话已备好/已验证的东西

| 物 | 用途 |
|---|---|
| `dsh-cookie-fix\asar_grep.py` | 在 182MB asar 里按字面串捞上下文（已跑通，尺子响过） |
| `dsh-cookie-fix\asar.py` | asar header 解析/列文件/抽取（header pickle 偏移还没调对，方案 B 用不到它，可弃） |
| 崩溃时 cookie 库实测 | 71 条 dsh-auth-*、头 16117B、阈值 16384B（上轮压测 15689 过 / 16352 挂） |

## 4.5 补丁点唯一性（17:47 实测，方案 B 的决定性前提）

- 全 asar 扫 `COOKIE_PREFIX + encodeBase64Url` → **只有 1 个命中**：offset 22592296，即 `cookieName()` 函数体。
- 全 asar 扫 `"dsh-auth-";` → **只有 1 个命中**：offset 22589724，即 `const COOKIE_PREFIX` 定义。
- 结论：改 `cookieName()` 一处即可，读写两端共用；无其他构造点。
- 等长替换建议（原串 76 字节）：
  `COOKIE_PREFIX + encodeBase64Url(createHash("sha256").update(authority).digest())`
  → `COOKIE_PREFIX + ("session" + (""/*pad……凑满原长度*/))`
  （具体填充写法以 Python 脚本算出的精确字节数为准，替换后必须校验 asar 总大小不变。）

## 6. 18:15 演练结果（方案 B 已在副本上全绿）

- `patch_cookie_fix.py` 在 `test-copy.asar`（真 asar 的 1:1 副本）上 `--apply`：备份→写→校验 size+content OK。
- 反向测试：对已打补丁的副本再跑一次 → hits=0 → 拒绝写入 exit 2。**尺子响了。**
- 干跑（真 asar）：hits=1 @22592296，替换串等长 80 字节，确认无误伤。
- `executor.py` 已备好：杀 DSH → 等解锁 → 备份+清 cookie 库 dsh-auth% → 打补丁 → 重启 DSH → 自删计划任务。
- 正式执行 = 注册并触发一次性计划任务 `DSHCookiePatch`（在 DSH 之外运行，不会被连带杀掉）。
- 执行后验收：连开两次应用 → `SELECT COUNT(*) FROM cookies WHERE name LIKE 'dsh-auth%'` 恒 ≤2。

## 5. 下一步（按序）

1. 写方案 B 的补丁脚本（Python：定位→等长替换→校验大小不变），先**干跑**打印将改的字节区间。
2. 写一个**脱离会话的独立执行器**（计划任务或延迟 cmd）：退出 DSH → 备份 → 打补丁 → 重启 DSH。
   因为补丁不能由被它重启的进程自己执行。
3. 实测：连开两次应用 → 查 cookie 库条数不再 +1 → 长跑无复发。
4. （可选）给官方提 issue：固定 cookie 名或启动时清理，二选一；附本文件 §1 的证据链。

## 7. 18:18 首次实弹执行：失败（原因全定位，修法已定）

executor 全流程跑通（杀→清→补→重启），补丁没打上，三个原因：
1. resources 目录**不允许新建文件**：copy2 备份 app.asar.bak-* 报 Errno 13。
   → 修法：备份写到 dsh-cookie-fix 目录（patch 脚本支持 PATCH_BAKDIR，或改死路径）。
   ★ 未验证：对**已存在的** app.asar 做 r+b 原地写是否也被 ACL 拒 —— 下次跑见分晓；
   若也拒，需提权跑（schtasks /RL HIGHEST）或让用户管理员终端跑一次。
2. cookie 清理 WinError 32：taskkill 后 42s 仍有 1 个进程活着（DSH 有自动重启/守护）。
   → 修法：杀两遍（杀→等→再杀），或先停守护再杀。
3. bat 里的中文 rem 在 GBK 代码页炸（无害）；patch 的进程检查别用 findstr（读不了中文），
   用 subprocess tasklist 解析。
4. 佐证：executor 重启应用后 GUI 端口 55686→50379（新 host 新随机端口 = 理论再中一次）。
5. 计划任务 DSHCookiePatch 已自删。恢复后按 §5+§7 修 executor 再跑。
