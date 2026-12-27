# dsh-frontier —— 能力前沿自测（autonomy-time 风格）

给 DSH 的自改进环补上缺的那把尺：**系统在固定可靠性阈值下，能独立做多长的任务**，
以及这条前沿曲线的**增速**。不发起任何模型调用 —— 全部从已有账本事后重建。

## 它测什么

- 一个"任务"从证据里重建：plan 账本的拆解、episodic 情节、skill 轨迹候选、v4 会话日志的真人发言分段。
- 难度轴 = 任务长度（步数，缺步数退轮数），按 log-ish 分桶：`1-2 / 3-5 / 6-15 / 16-40 / 41-100 / >100`。
- 每桶算成功率（分母只含已判定任务 ok/partial/fail，unknown 不计但列出）。
- **frontier50** = 成功率 ≥ 0.5 的最大桶下界；**frontier80** 同理 ≥ 0.8。
  已判样本 < `minPerBucket`（默认 3）的桶标 `insufficient`，**不许**定义前沿。
- 每次重算追加一条 `snapshots.jsonl`，趋势 = 最新快照对比约 `windowDays` 天前的那条，
  **差值永远带两侧样本量**，缺一侧就不报差值只报状态。

账本（全部在 `dataDir`，默认 `D:/AI/soul/frontier`）：

- `tasks.jsonl` —— 重建的任务（派生数据，每次重算**全量重写**，保持幂等）
- `snapshots.jsonl` —— 每次重算一行快照（只增，趋势靠它）
- `frontier.log` —— boot / 重算 / 钩子异常日志

## 工具

| 工具 | 作用 |
|---|---|
| `frontier_report(windowDays?, refresh?)` | 重算并打印分桶表、frontier50/80、可重建数 |
| `frontier_trend(days?)` | 快照历史与位移；样本太薄会明说下不了结论 |
| `frontier_gap()` | 每个外账本：读到几条、几条能成任务、缺哪个字段 —— 告诉主人哪个插件该改进记录 |
| `frontier_export(limit?)` | 任务清单 jsonl 文本，供人工核对口径 |

## 上下文注入

`system-prompt/assemble`（order 153）注入两行前沿摘要，**仅当**最近快照
未超 `staleAfterHours`（48h）**且**可分桶任务 ≥ `minTasks`（8）。
否则一个字都不注入 —— "数据还不够"这种话不值得占提示预算。
注入条目是 `{name, order, text}` 对象（约定一/四：形状对宿主有意义）。

## 定时重算

`apply` 内 `setInterval(recomputeMinutes=720)` + 启动后 30s 补算一次，
两者都 `unref()`（仿 dsh-auto-backup / dsh-agent-echo，不拖住进程退出）。

## 各源的口径与偏差（重要，读数字前必读）

- **plan**：长度 = 拆解的步骤数（不是实际执行数）；verdict 来自 status（done→ok、abandoned→fail、active→unknown）；**turns/toolCalls/interventions 记 null** —— 账本里没有这个证据。
- **episodic**：只有 outcome，能定 verdict（success/failure/mixed→partial），**完全没有长度证据** → 一条都进不了分桶。
- **trajectory（skill 候选）**：**幸存者偏差** —— 只有一轮走通的才会被蒸馏入册，verdict 恒为 ok。它只能证明"做过这么长的"，不能证明可靠性。
- **session**：真人发言（`user/message` 且 `source.kind==='user'`）开任务；`runtime-context`/`schedule`/`plugin:*` 等注入不算人。段未收线又来真人发言、或已收线但发言命中纠正语（沿用 dsh-calibration 的保守正则）→ 记一次 intervention。verdict 看该段最后一个 `turn/end` 的 reason：completed→ok、error→fail、interrupted/aborted→partial、无收线→unknown。这是**唯一**能测出 interventions 的源。
- calibration / predictfb / selfmodel / stance / consolidate / curiosity 的账本在 `frontier_gap` 里只体检不产任务：它们缺的是**任务身份与长度证据**（没有"这一步属于哪个任务"的关联字段）。

## 局限（诚实声明）

1. **重建任务不是受控基准**。没有统一起点、没有标准判分，verdict 是从各家账本的口径借来的，跨源不完全可比。
2. **难度只用长度近似**。一个 30 步的机械重复可能比 5 步的难题容易；长度曲线混淆了"任务变长"与"任务变难"。
3. **这测的是 harness，不只测模型**。会话源的任务长短很大程度由主人怎么切需求决定；换个人用，前沿就挪。
4. **上升可能是活变简单了，不是变强了**。窗口里混入更多小任务会把 p50 拉低、把小桶样本垫大，读数会变"好看"。对比时永远看分桶明细，别只看单个数。
5. **幸存者源（trajectory）会系统性抬高成功率** —— 它只记走通的。frontier50 若主要由它支撑，读数不可信（frontier_gap 里会看到）。
6. 会话 `.zstd` 需要带 `zstdDecompressSync` 的 node（≥22.15）。老 node 独立进程里跑时 `.zstd` 逐个跳过并计入 gap 报告，纯文本会话仍可读。
7. `tasks.jsonl` 是派生账本，重写即丢历史快照里的任务明细 —— 想留档请用 `frontier_export` 定期导出。

## 配置

`dataDir / enabled / maxInjectBytes(600) / order(153) / windowDays(30) / minPerBucket(3) / minTasks(8) / staleAfterHours(48) / recomputeMinutes(720)`，
外加各源目录 `planDir / episodicDir / skillDir / sessionsDir / gapOnlyDirs` 与 `maxSessionFiles / maxSessionMB`。
对外还导出纯函数 `reconstructTasks(cfg)`、`computeSnapshot(...)`、`reconstructSessionTasks(...)`，别的插件和测试可以直接 import。

## 运行

```
node --check index.js
node test.mjs        # 合成 fixture 写在系统临时目录，不碰真实账本
```
