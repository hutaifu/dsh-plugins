# dsh-inject-audit —— 注入块出处审计 / 按成本回收

## 职责

只做一件事：**度量每轮注入 system prompt 的每个块「花了多少、有没有被用上」**。

- 在 `system-prompt/assemble` 捕获：先 `await next()`，再防御性遍历 `out.contexts`，
  每个块记一行账（谁注入的、order、字节数、内容 sha1 指纹、首 80 字）。
- 在宿主 `session/event` 攒本轮回答，`turn/end` 时对当轮块做**免费的字面判定**，命中的记入 uses 账本。
- 提供 `audit_*` 四个只读工具做排名、死重、趋势查询。

边界：**本插件只度量，不折叠、不裁剪、不 suppress 任何别人的块**——
低相关块的折叠是 `dsh-workspace` 的职责，两边不重叠。

## 为什么需要

~30 个插件各自每轮往提示里塞一块，各有预算、各有 order，但没有任何人知道
哪一块**真的影响过回答**。历次瘦身靠目测和猜，还出过「插件装了但从不挂载、
`apply()` 一次都没跑」的事故（见《插件开发约定》规则三）。
本插件把猜换成证据：浪费字节排名直接把最大的问题顶到第一行。

## 账本（默认 `D:/AI/soul/injectaudit/`）

| 文件 | 内容 |
|---|---|
| `blocks.jsonl` | 每轮每块一行：`{id, turn, at, name, order, bytes, hash, chars, head}`。hash 是内容 12 位 sha1（同内容跨轮重复一眼可查）；head 只存首 80 字，眼验用，不整块倾倒。 |
| `uses.jsonl` | 每个判为 used 的块一行：`{id, turn, at, matched:[命中的token]}`，可审计判定依据。 |
| `state.json` | 计数器：`lastTurn`（已记录到第几轮）、`lastJudgedTurn`（判定闭合到第几轮）、`blockRows`/`useRows`、`updatedAt`。 |
| `injectaudit.log` | 运行日志。**没有 `boot ...` 行 = 没挂载**（调试第一查这里）。 |

轮转：`blocks.jsonl` 行数达到 `maxRows`（默认 20000）时，保留尾部一半，
临时文件写好后 `rename` 原子覆盖——崩在 rename 前原账本原样，不会写坏。

## 工具清单

| 工具 | 作用 |
|---|---|
| `audit_show(days?, limit?)` | 按源排名：注入轮数、总字节、被用上轮次占比、**浪费字节**（已判轮次中从未命中的块），按浪费降序 + 一词判语（核心/有用/边缘/死重/待观察）。 |
| `audit_source(name, limit?)` | 某源最近的 head，眼验它到底塞了什么。 |
| `audit_dead(maxAgeHours?)` | 两类死重：静默超过 N 小时没产出的源（挂了不干活）；同 hash 连续 ≥`staleTurns`(20) 轮一字不变的块——每轮注入同一句话，几乎肯定是死重。 |
| `audit_trend(days?)` | 每日注入总字节与命中率，看瘦身是不是真的在起效。 |

## 判据是什么

判定不调 LLM，纯字面、确定性、可重放：

1. **分词**：回答与块都切成 token（中文串拆二字组；拉丁取 ≥3 字符词，小写；数字取 ≥2 位串）。
2. **distinctive（有区分度）**：一个 token 在本轮所有块中的出现块数
   `<= max(1, floor(块数/3))` 才算区分度——出现在很多块里的词（「系统」「用户」）携带零信号，打折掉。
   **用户本轮 query 里就有的词也不算**——回答重复用户的话不证明块被用上（那叫回显）。
3. **used 条件**（满足其一）：
   - 块的 distinctive token 在回答中出现 `>= minDistinctHits`（默认 2）个；
   - 块含**专名/数字**（首字母大写拉丁词、数字串），且在回答中**逐字**出现。
4. 命中的 token 记进 `uses.jsonl.matched`，判定依据可回查。

回答从哪来：钩的是宿主**真实存在**的 `session/event`（emit 派发 `(session, event)`；
宿主 dsh-session 源码 `callbackArgs=[this,event]`，dsh-hippocampus 同款用法为证）。
`assistant/message` 攒正文，`turn/end` 闭合判定。**兜底**：若回答没攒到（进程重启、
钩子缺失），则在**下一轮 assemble 开头**对上一轮补判；补判也没等到回答的轮次
**不计入分母**（宁可不判，不冤枉）。`agent/turn-stopping` 钩子存在但 payload 只有
`{turn, signal}`、没有回答文本，故不用于判定。

## 已知局限（务必读）

- **字面命中 ≠ 真的被用上。** 本判据量的是「回答有没有**提及**块里的词」，
  不是因果贡献：块可能影响了推理但回答没复述它的词（假阴），也可能词是被顺嘴 echo
  而非实际采信（假阳）。它是**淘汰排序的证据**，不是判决书——先用浪费排名圈嫌疑人，
  再用 `audit_source` 眼验，最后才决定下线谁。
- 判定按「最近一次 assemble 的 pending」匹配，多会话并发时可能张冠李戴（记为局限，不做会话路由）。
- `turn` 是本插件自己的 assemble 计数，不等于宿主的 session turn。
- 数字/专名逐字规则对中英混排偏保守：全小写专名（如 `redis`）走 token 通道，不算 verbatim。
- 注入默认关（`injectEnabled: false`）——审计插件自己往提示里加噪音是笑话；
  开启后也只推**最差一家**且不超过 `maxInjectBytes`(500) 字节，`order: 152`。

## 挂载自检

1. `package.json` + `cordis.patch.yml` 齐（规则三）；
2. 重启后查 `D:/AI/soul/injectaudit/injectaudit.log` 有 `boot v0.1.0` 行；
3. 跑一轮对话后 `audit_show` 应有块记录。

零 npm 依赖，Node 20+ 内建（node:fs / node:path / node:crypto）。
