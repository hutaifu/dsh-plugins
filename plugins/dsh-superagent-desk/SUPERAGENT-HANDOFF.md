# superagent 自我管理改造 · 交接（2026-11-06 11:57 · worker 空壳子已修复并实测）

## 结论一句话

**worker 从「空壳子」变成「能干活」了。** 11:49 重启后实测：新 worker 会话 header 带 `agentPreset:"standard"`，工具表从 116 → 144，`write / edit / read / glob / grep / pwsh` 全数到位。判死链条（reaper）与守活链条（liveness）在生产环境同时验证：一张票在飞 8 分钟无状态写出，`missedCycles=16、inFlight=1、stalled=false、lastAlertAt=null` —— 旧代码这会儿已经喊第五遍假警了。

## ★ 重启后复验（票 tmw4cfp9l-1，2026-11-06 10:30 那次重启）

| 环节 | 证据 |
|---|---|
| 派工 | 02:16:37Z accept→dispatched→running（pid 9208 = 新进程） |
| 干活 | `_probe\sa-cwd-verify.txt` 15 字节，内容 `worker-has-cwd`，写入 10:17:09 |
| 回报 | 02:28:08Z `done` |
| 收尸 | `reap.ok` elapsedMs **697687**（11.6 分钟）→ `reap.disposed` |
| **cwd** | 会话落在 `sessions\--D-dsh-workspace--\sa-worker-tmw4cfp9l-1`，**不在 `_no-cwd`** |
| liveness | 全程零假警（含 inFlight=1 的 11.6 分钟里） |

`_no-cwd` 下如今只剩旧票 `tmw4bbwgg-1` 一个（那是修复前的历史产物，留作对照，不删）。

## 闭环证据（tmw4bbwgg-1）

| 环节 | 证据 |
|---|---|
| 派工 | `tickets.jsonl` seq2 `dispatched` + seq3 `running`（01:45:40Z），worker ref `sa-worker-tmw4bbwgg-1` |
| 干活 | `D:\dsh-workspace\_probe\sa-e2e.txt` 存在，27 字节，内容 `superagent-self-managed-ok`，写入 9:50:37 |
| 回报 | `tickets.jsonl` seq4 `done`（01:56:09Z），result「已写入指定的一行文字，并回读验证内容相符」，evidence 指向该文件 |
| 收尸 | 审计 `reap.ok`（01:56:16，elapsedMs 635662）→ `reap.disposed`（01:56:16） |
| 会话 | 日志 50753B → 190946B，mtime 9:56:16 |

★ 我 09:48 报「未闭环」是错的 —— 拿 9:45 的中途快照下了结论。**worker 在跑不等于失败；看结果要看结局，不看中途。**

## 这一轮修的两件事

### 1. liveness 假警（真 bug，今天 5 次）
- 旧判据：「连续 N 周期没写出新状态 ⇒ 停摆」。**它把「看板闲着」和「看板死了」判成同一件事。**
- 施展条件正好相反：今天两次假警发生在 worker **正常干活**时（票在 running、10 分钟没回报被当停摆）。
- 新判据（`lib/liveness.mjs`）：先问「有票在飞吗」——
  - 没票在飞 ⇒ 空闲，**一个都不报**；
  - 有票在飞 ⇒ 只有久到超过 reaper 的耐心（默认 60×30s=30min）才报，那时是**守工的那个也坏了**。
- 阈值压在 reaper 之上，理由写在文件头：reaper 已经是第一道闸，看板再喊更短的只会喊假警。
- 已清掉盘上 `desk-state.json` 的残留 `stalled:true`（备份 `.bak-before-liveness-fix-20261106`）。

### 2. worker 没有工作目录
- `CreateAgentOptions.meta.cwd` 才是宿主的入口（`lib/types/index.d.ts:64`，注释原文「validated absolute `cwd`」）。`AgentOptions` 里没有这个字段 —— 之前翻 README 得出的「无处可传」结论是看错了地方。
- 新增 `resolveWorkerCwd()`：`config.workerCwd` → 插件所在工作区 → 不传（**宁可缺，不传个坏路径**），验不过记审计。
- 不传的后果是会话落进 `sessions\_no-cwd\`（tmw4bbwgg-1 就是这样）。

★ 注意：cwd 缺失**不是**这次失败的原因 —— worker 没 cwd 也把活干完了。加它是为了以后相对路径有依据。

## 验收数字

- 回归 `test/run.mjs`：**PASS 34 · FAIL 0**（旧 liveness 两条断言跟着新判据改了；「必响」那条保留，尺子没被改哑）
- 冒烟 `test/smoke.mjs`：**全绿**，含 4 条 liveness 尺子自验（空闲不喊 / 在飞必响且点名 / 同一段只喊一次 / 刚跑不喊）+ cwd 断言（`cwd=D:\dsh-workspace` 真的传出去了）

## 未闭环 / 待重启生效

**代码停在 11:40，宿主 11:31:14 加载的是 11:28 那一版 —— `agentPreset` 这条要重启才吃得到。**

### 今天挖出的四个洞，按发现顺序

| # | 洞 | 症状 | 修法 | 状态 |
|---|---|---|---|---|
| 1 | worker 没 cwd | 会话落 `_no-cwd`，相对路径无依据 | `resolveWorkerCwd()` + `meta.cwd` | 已生效 |
| 2 | 空闲被判停摆 | liveness 假警 5 次 | 判据改「有票在飞吗」 | 已生效 |
| 3 | ~~报错退场不算 idle~~ | ~~以为 worker 报错就死了~~ | ~~轮询 `agent.status`~~ | **已回滚，见下** |
| 4 | **worker 没套 preset** | 工具表 116 条无一个文件工具 | `resolveAgentPreset()` + `meta.agentPreset` | **待重启** |

### 第 3 个洞：我判错了，已回滚（11:28）

原来记的「worker 因 TRANSPORT 死掉，票挂 running」是误读。真发生的事：

`tmw4dvkrp-1` 的 `seq=14` 只是**一次尝试**失败（`raccoon: transport error: fetch failed`，
带 `retryPolicy` 和 `next()`）。**agent 会重试。** 我 11:06 只看到这一条就手工把票判成 `failed`——
90 秒后产出文件 `_probe\sa-grace-verify.txt` 出现（11:07:59），票在 03:13:04Z 自己 `done`，
审计 `reap.ok elapsedMs=975145`。

依据：`dsh-agent/lib/types/runtime-types.d.ts:160-165` —— `whenIdle()` 契约是「等整个 agent
活动静默」，本身就跟着重试走；`:239-248` —— `agent/request-error` 带 `retryPolicy`。

**所以 `whenIdle()` + `idleTimeoutMs` 上限就够了。加 `status` 轮询是给「正在重试」的 worker
多造一把刀。** `pollSettled` / `waitUntilRunning` 已删除，冒烟里那条轮询反向测试换成了说明注释。

### 第 4 个洞：worker 是个空壳子（11:39 找到，11:57 实测修复 ✅）

**症状**：`tmw4eibjw-1` 七步没调过一次 `write`，只能去 `terminal_open`（本机 `PTY shell
exited during startup`）→ `subagent_codex`（initialize 失败）→ `spawn_teammate`，20 分钟零产出，
03:31:07 被 reaper 判死（这次判死是对的，文件确实不存在）。

**根因**：`dispatchWorker` 的 `agents.create` 只传了 `meta.cwd`，没传 `meta.agentPreset`。

**证据链**（对比 session header 第一行）：

| 会话 | header |
|---|---|
| lead `session-89ec07a7…` | `…"cwd":"D:\\dsh-workspace","isSeeded":false,"delegationDepth":0,"agentPreset":"standard"` |
| `sa-worker-tmw4eibjw-1` | `…"cwd":"D:\\dsh-workspace","isSeeded":false,"delegationDepth":0}`（**无 agentPreset**） |

两边工具表都是 116 条，但内容不同：worker 那 116 条**全是插件工具**（bili / nuphus / mnemon / sa_*），
`write` / `edit` / `read` / `glob` / `grep` / `pwsh` 一个都没有。lead 有。

字段出处：`CreateAgentOptions.meta.agentPreset`
（`dsh-agent/lib/types/index.d.ts:70`）。preset 定义见
`dsh-agent-presets/presets/standard/preset.yml:2` —— 原文「支持文件编辑、Shell、文件与网页检索」。

**修法**：新增 `resolveAgentPreset()`，默认 `standard`；`config.agentPreset` 可覆盖，
传 `''` 或 `false` 可退回空壳子（只作调试用）。

**旁证 —— `tmw4dvkrp-1` 是怎么侥幸成功的**：它绕去桌面操控，
`desktop_input` 往一个真 PowerShell 窗口打字（step10/13），再 `desktop_window_screenshot`
+ `desktop_perceive` + `desktop_vision` 截图自证（step11/12/14/15/16），17 步才写出一行。
那不是可依赖的路。`tmw4eibjw-1` 没绕去桌面，就卡死了。

### 重启后验收（11:49 起，票 tmw4fqrps-1）

1. ✅ session header 有 `"agentPreset":"standard"` —— `sa-worker-tmw4fqrps-1` 第一行实证。
2. ✅ 工具表 116 → **144**，`write / edit / read / glob / grep / pwsh` 全数到位（request/header 逐条核过）。
3. ⏳ 票本身还在飞：worker 第一步请求遇到上游 `finish:error`，agent 自己 `llm/retry`（seq17-18，retry=1）。**这正是洞 3 回滚时说的行为 —— 报错一次 ≠ 退场，whenIdle 跟着重试走，reaper 不提前动手。** 结局由 reaper 自动收（done 或 30 分钟超时 auto-fail），不用人碰。
4. ✅ liveness 在生产环境经受住了：ticket 在飞 8 分钟无状态写出，`missedCycles=16 < 60、stalled=false、lastAlertAt=null`，alert log 自 02:02 后零新增 —— 旧代码此时已喊了 5 次假警。

**★ 中途踩的坑（11:43 记过一笔）**：第一次只加 `meta.agentPreset` 不管用 —— 那只是 header 元数据；
必须同时传 `setup`，在里面调 `agentPresets.mount(agentCtx, id)`（`dsh-agent-presets/lib/index.js:1499`）才真的把插件装进 agent 的 scope。冒烟加了双断言（setup 是函数 + mount 被调到且 presetId=standard），第二条当场抓出假 ctx 缺 `agentPresets` 服务，补了 mock。

## 文件清单

- `index.js` — `resolveWorkerCwd()` + `resolveAgentPreset()`，`dispatchWorker` 传 `meta.cwd` 与 `meta.agentPreset`
- `lib/liveness.mjs` — 判据重写（空闲 vs 在飞分开问）
- `lib/reaper.mjs` — 回滚到 `whenIdle` + 超时上限（删了 status 轮询兜底）
- `test/run.mjs` — liveness 断言跟着新判据
- `test/smoke.mjs` — 记录 `createCalls`、加 cwd 断言、加 `agentPreset` 断言、liveness 尺子自验
- `lib/autonomy.mjs` — 未改

## 验收数字（11:39 跑的）

- 冒烟 `test/smoke.mjs`：**全绿**，含新增 `ok  worker 套了 agentPreset=standard（文件类工具的来源）`
- 回归 `test/run.mjs`：**PASS 34 · FAIL 0**

★ 但这两条只证明「传了」，不等于「真跑一遍」。第 4 个洞的真验收要重启后派票（见上）。

## 纪律（不再犯）

- 绝不在 profile 目录手跑 pnpm/npm（11-05 事故根因）。
- 插件激活要验三样：无 `skipping profile bundle` / 插件自有 apply 证据 / inject 服务名在本机存在。
- **观测不到 ≠ 已死**：worker 还在写日志就是活着。「中途安静」不许读成「失败」。
- **尺子要注入已知错误**：改判据时，必须同时保留一条「已知必须报警」的断言，否则等于把检查改哑了还不知道。
- 只看 `lastWriteAt` 判活，在「本来就空闲」的组件上一定误报 —— 先问「这时候该不该有产出」。
