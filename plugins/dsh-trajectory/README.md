# dsh-trajectory —— 步级过程信号与执行监控

## 职责

给**长任务**记过程账：`traj_open` 开一个被监控的任务后，宿主每次工具执行
（`tools/post-execute`，宿主 await 的 waterfall）自动落一条**确定性指纹步**；
事中能看出「停滞/空转」「错误-恢复配对」「无进展」「漂移」，
`traj_close` 关闭时给出**候选决定性步**归因。全程零 LLM 调用、零外部依赖。

## 它补的是哪块空白

现有 ~49 个插件的学习信号全是**结果级**的（calibration：判断→对错；
prediction-feedback：预测→结果；self-evolve：反馈→规则）。几百步的任务里
**哪一步决定了结局、是不是在原地打转、有没有悄悄偏离目标**——没有任何一块在记。
长程 agent 研究给的答案是更密的步级信号 + 执行监控（当前瓶颈在执行监控而非计划生成），
本插件就是这块。

## 账本文件（全部只增不删，默认 `D:/AI/soul/trajectory/`）

| 文件 | 内容 |
|---|---|
| `tasks.jsonl` | 任务：开一条 `{id, goal, startedAt, note}`；关一条终态 `{id, endedAt, verdict, steps, closedBy, diagnosis}`。同 id 后行覆盖前行（读取时合并）。 |
| `steps.jsonl` | 步：`{id, taskId, at, tool, ok, chars, ms, sig}`。`sig = 工具名:sha1(规范化关键参数)[0:10]`——**不落参数原文、不落文件内容**；拿不到的字段记 null；无在办任务时 `taskId: null` 归孤儿桶。 |
| `trajectory.log` | 挂载时一行 `boot ...`，此后每个有写入的动作一行。日志失败静默。 |

## 工具清单

- `traj_open(goal, note?)` — 开启被监控任务，返回 id。
- `traj_close(taskId?, verdict, note?)` — 关闭并落诊断（verdict: success/failure/partial/abandoned/unknown）。
- `traj_now()` — 在办任务实时体检：步数、工具种数、空转/无进展告警、漂移读数。
- `traj_explain(taskId?, limit?)` — 过程诊断：工具分布、错误/恢复计数、前 3 条候选决定性步。
- `traj_stats(days?)` — 跨任务趋势：任务数、平均步数、失败率、空转率、人工介入代理趋势。

有在办任务时在 `system-prompt/assemble` 注入 `trajectory:self` 块
（order 151，≤ `maxInjectBytes`=900 字节）；无在办任务**什么都不注入**。

## 判定口径

- **空转**：同一 `sig` 在最近 30 步窗口内重复 ≥ `thrashRepeat`(3) 次。
- **错误-恢复配对**：失败步后 3 步内出现成功步；同 `sig` 为强配对，仅同工具为弱配对（重试变体）；成功方是候选决定性步。
- **无进展**：连续 ≥ `noProgressSteps`(8) 步既无新工具也无新 sig（近似「没摸到新目标」）。
- **漂移**：goal 分词（termsOf 思路：小写、切非字词、去停用词、去重）在近 15 步的 tool/sig 词表中的命中率，< `driftThreshold`(0.06) 报警。
- **关键步归因**：恢复成功方(+3) > 错后首个成功(+2) > 新工具首现(+1) > 新 sig 首现(+0.5)，取前 3。

## 已知局限（诚实声明）

- **漂移是启发式，不是测量**：词面命中依赖目标与工具/参数指纹的字面重合，
  目标写得抽象或工具名与目标语域无关时会误报/漏报。
- **关键步归因给的是候选，不是因果结论**：需要人工复核，输出文案里已明说。
- 「无进展」以「新 sig/新工具」近似「新目标」：改同一文件不同位置会被算作有进展，
  反复读同一处会被算作无进展——粒度就到指纹这一层。
- 不记宿主内部推理，只记工具调用；纯思考步不可见。
- `traj_` 开头的自身工具不入账（避免自反馈噪声）。
- 孤儿步（未 open 就干活）不回溯归属，只在诊断里报条数。
