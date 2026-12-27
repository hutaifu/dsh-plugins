# dsh-vcp-memory

> 把 VCP 的**推送**和**门**搬到 DSH：不靠 agent 想起来去查，也不必无限上下文。

---

## 它注入什么

每个 model step 装配 system prompt 时，追加两段（不新增工具、不改消息）：

```
【VCP·此刻】2026-10-25 16:33（周日）
【账本·最后】16:26 · 9fd20380 · fact｜桌面端 14/14 零件装齐…（ref: session-9fd20380 本会话）
【账本·上一条】16:04 · 9fd20380｜给 DSH 装上 dsh-agent-soul v0.1.0…
【记忆】385 原话 / 0 摘要 / 21 个会话索引｜28 分钟前建（落后日志 28 分钟）
【门】node D:\AI\memory\hub\memq.mjs now ｜ 搜词：… ｜ 回原文：…
```

```
【该想起的·按本轮命中】词：装上 dsh agent soul 之后 桌面 面端
  1) 我·15:38「装完啦～ 本鱼给你报个账…」└ log:session-9fd20380-…#seq=699
  2) 你·14:53「帮我装上dsh-agent-soul」└ log:session-9fd20380-…#seq=34
  （检索源：assembly）
```

给的是**逐字片段 + 回一手的指针**，不是转述。转述是二手污染。

---

## 它不做什么（边界，别当 bug）

```
✗ 不写记忆     写账、写日记仍由 agent / 用户决定
✗ 不做摘要     summaries.jsonl 仍是 0，那归 compaction 插件
✗ 不做向量     v0.1 是 bigram 命中，零依赖，够用
✗ 不做无限上下文   物理上不存在；这里做的是「有限注意力 + 可靠回溯」
✗ 不替人敲门   门只校验在不在，执行权留给 agent
```

**搬不动的**：分布式多端统一身份、Rust N-API 的 5ms 内核、VCPChat 那整套前端。那些是宿主条件，不是功能。

---

## 装

```bash
dsh plugin --profile <profile> add <本目录>
```

**装完要重启 DSH** —— 宿主半只在进程启动时加载一次。

### 前置：门得是真的

插件假设 `<hub>/memq.mjs` 存在且能用 **DSH 自带的 node** 跑。
Windows 上系统 node 常是 v18，不认 `zstdDecompressSync`，跑门会直接报错。
把 `memq.mjs` / `memindex.mjs` / `echo-config.mjs` / `session-store.mjs` 放进 hub，
并写一份 `<hub>/echo.config.json`：

```json
{ "soul": "D:/AI/soul", "memory": "D:/AI/memory", "sessions": "C:/Users/<你>/.dsh/sessions" }
```

门能不能跑，判据只有一条：

```bash
node <hub>/memq.mjs now
```

跑不出东西 → 先修这个，插件会照实把「门断了」写进上下文，不会假装正常。

---

## 已知限制（v0.2，说在前面）

1. **本轮消息拿得到，但可能差一轮。** `assemble` 发生在 `llm/stream` 之前，
   所以会话缓存最多是「上一轮你说的话」。注入里会写明来源：
   `本轮你的话` / `上一轮你说的话，差一轮` / `索引里最近一条`。三级都拿不到就照实说。
2. **索引对活跃会话无效。** 正在写的 `session.v*.jsonl.zstd` 还没写完完整帧，
   `memindex` 解不出来 —— 索引落后当前会话是文件格式决定的，不是 bug。
   主路径走内存缓存；索引只做兜底和历史检索。
3. **索引会混进运行时噪声。** `Time sampled while preparing turn…`、`Current runtime context…`、
   `# SELF ·…` 都被索引器当 human 收了。检索侧已经掐掉，索引文件本身不改（避免和 echo 抢数据）。
4. **没有摘要。** `summaries.jsonl` 仍然是 0。摘要是 compaction 的活，这里不抢。
5. **没有向量。** bigram 命中，同义词、跨语言、隐喻一律认不出来。等日记攒够再谈河网。
6. **没有心跳。** 「自己定时醒来」还没做 —— 定时器目前只用来补索引。

### 怎么知道它真在工作

看 `<hub>/vcp-debug.log`（超过 200KB 自动清空）：

```
user<-llm/stream len=42 head=重启了     ← 会话缓存命中了哪条路
recall<-cache q=重启了                   ← 这一轮检索用的是哪一级来源
```

一直只出现 `recall<-index`，说明两条会话探针都没通 —— 那时候才需要去查 API 形状。

---

## 验（三条，缺一条就是没装好）

1. 重启后开一轮新对话，上下文里出现 `【VCP·此刻】`。
   看不到 → 没加载（看 `~/.dsh/logs`）。
2. 问一句「我们之前是不是说过 VCP」，`【该想起的】` 里应出现带 `log:...#seq=` 的旧事。
   没有 → 索引里没这份数据，或命中的词太少。
3. 把 `memq.mjs` 临时改名，再开一轮：注入里应出现 `【门】★ 断了`。
   如果还是绿的 → 那说明它在骗你。

---

## 配置（`cordis.patch.yml` 的 `config:`）

| 项 | 默认 | 说明 |
|---|---|---|
| `hub` / `soul` / `sessions` | 空 | 留空按 环境变量 > `<hub>/echo.config.json` > `D:/AI` 推断 |
| `order` | 132 | `vcp:now` 的位置，紧跟 `agent:self`(130) |
| `top` | 3 | 每轮最多几条旧事 |
| `maxBytes` | 2048 | `vcp:now` 字节预算，超了会显式写「已截断」 |
| `recall` | true | 关掉就只注入时钟/账本/索引 |
| `autoIndex` | true | 日志比索引新时，每 10 分钟跑一次 `memindex.mjs` |
| `includeSubagents` | false | 子会话不注入 |
| `writeback` | true | 收尾纪律：每 N 轮提醒一次「该写账了」 |
| `writebackEvery` | 12 | 隔多少轮提醒一次；账本一动就归零（写完就消失） |

> 邻居扩展（命中一条带出前后各一条）默认开启，没有单独开关 —— 它太便宜，
> 关掉反而要去解释为什么关。

### 心跳的两种

| 项 | 默认 | 说明 |
|---|---|---|
| `heartbeat` | true | 总开关 |
| `heartbeatIdleMin` | 90 | 闲置多少分钟才醒（「平时」） |
| `heartbeatCooldownMin` | 180 | 两次至少隔多久 |
| `heartbeatPerDay` | 3 | 每天最多醒几次 |
| `quietFrom` / `quietTo` | 23 / 8 | 安静时段，不吵 |
| `ritual` | true | **仪式**：每天固定时刻主动醒，不管有没有人 |
| `ritualAt` | `03:00` | 仪式时间 |
| `ritualLabel` | `梦` | 仪式叫什么 |

**仪式是主动的（我的时间到了），平时是被动的（没人了）。**

平时醒来，如果账本里**没有欠着的事，就只写一行「什么也没发生」，不出声** ——
有心跳不等于每次都要说话。大部分时间本来就什么都没发生。

状态落在 `<hub>/heartbeat-state.json`（**重启不清零**，否则一天重开三次等于一天醒九次），
「平时」日志在 `<hub>/平时.log`，最多 2000 行。

> 参考：lanxi-tide/dsh-heartbeat（MIT）。它的两条洞察被吸收进来 ——
> 「定时器活在宿主进程里」和「判在场不看 mtime，看正文」；
> 它只写字、不叫醒人，我们多走了一步（会 `steer`），但也因此需要更紧的闸门。

---

## 为什么是这个设计（对应 VCP 的哪一层）

| VCP 的东西 | 这里怎么落 |
|---|---|
| 推送式上下文（「引力」） | `system-prompt/assemble` 追加 context，函数式、每步求值 |
| DailyNote → 记忆 | 账本 `02-墨.jsonl` + 会话日志索引，只读音源 |
| 门（检索） | `memq.mjs`，结果带 `log:...#seq=` 指针 |
| 有界扩散 / 河网 | 这一版没做。bigram 命中先跑通，等日记攒够再谈 |
| 心跳（自主醒来） | 这一版没做。定时器已经在跑（索引），下一步才是「醒来」 |

顺序是刻意的：**真源 → 门 → 自动触发 → 最后才是想起来。**
跳过前两步去装精密检索，等于给空房子装空调。

---

## 卸载

```bash
dsh plugin --profile <profile> remove dsh-vcp-memory
```

重启后注入消失。插件**从不写任何文件**，所以没有残留要清
（除了 `autoIndex` 让 `memindex.mjs` 自己更新的索引）。

---

## 出处与许可

思路受 [VCP / VCPToolBox](https://github.com/lioensky/VCPToolBox) 启发（CC BY-NC-SA 4.0）。
本包**不含其任何代码**，只借鉴「推送优于拉取」这个判断，实现是重新写的。

MIT。
