# dsh-agent-lean · 精简模式

一个新 agent preset：只在这个模式里，才会启用「状态卡 + 历史折叠」。

## 为什么要它

长会话慢，慢在每步都要把全部历史重喂一遍。实测某个 130 步的会话：上下文 286,574 token，
每步首 token 等 16.5 秒。把历史从推理里拿掉，比把它压小更彻底。

## 现在的状态

第一阶段（已实现）：注册 `精简模式` preset，挂一个状态层，提供两个工具：

| 工具 | 作用 |
|---|---|
| `lean_state_set` | 写入状态卡：目标 / 此刻在哪 / 上一步做了什么 / 下一步 / 已知的坑 / 已核实读过的位置 |
| `lean_state_get` | 读回当前状态卡（一般不需要，它每步注入） |

状态卡通过 `systemPrompt.context` 每步注入，注册在 agent 自己的 scope 里，
所以只有本会话看得见，别的会话不受影响。

## 三条从 ACP 抄来的纪律（2026-10-30）

抄自 [billion-context-dsh](https://github.com/Tyan66666/billion-context-dsh) 的实测结论：

1. **标源**：卡头写明「本卡由你上一轮自己写入，不是主人的话」。它的原话是
   `[Model-written summary — not user words]`，理由是模型会把摘要里的义务句当成用户原话执行。
   状态卡是同一个形状。
2. **verified**：记录已经核实读过的位置，下一轮不必重读。长会话真正吃 token 的不是历史，
   是反复重读同一个文件。
3. **回执短**：`lean_state_set` 只回「哪几个字段变了」，不回显整卡 ——
   整卡每步都会注入，回显等于同一份内容占两份 token。

## 自检

```powershell
node test\self-test.mjs
node test\host-sim.mjs
node test\preset-diff.mjs
node test\preset-diff-selftest.mjs
```

`self-test.mjs` 28 条断言，覆盖卡片渲染、回执长度、清单上限、折叠提示、入参归一、折叠保护区分类。
其中夹着反向用例（例如「不给 activeSeq 时用户回合不得被判为活动回合」「只给一半的折叠区间不得渲染」），
因为只验真命题的测试会给假绿。

`host-sim.mjs` 6 条，造一个最小的假 ctx，把 agent.js 真的 apply 一遍、真的调工具，
验「重启之后该有的行为」而不是「文件里写了什么」。它抓到过一个真 bug：
第二次写卡会把 verified 冲掉（见下）。

`preset-diff.mjs` 是那把「插件表有没有跟 standard 走散」的尺子。它拿 [index.js](index.js)
里硬编码的表，和 profile patch 里 preset-standard 的真实表逐项比对。当前结果：lean 30 项、standard 29 项，
**唯一差异是预期中的 `dsh-agent-lean/agent`**。这条差异是有意的，所以判绿。

`preset-diff-selftest.mjs` 6 条，验证上面那把尺子对「已知必须报错」的输入会响。
★ 这一条踩过一次真坑：最初比对逻辑和主流程住在同一个文件里，主流程跑完就 `process.exit(0)`，
自检 import 它时**主流程先退、断言根本没执行**，屏幕上却印着「✓ 两份一致」——
那正是「在跑，但报假信」。所以现在纯逻辑拆进 [test/diff.js](test/diff.js)，能被 import 而不产生副作用。

## 清单字段与覆盖字段

写入不是整体覆盖，两类字段分开处理：

| 字段 | 语义 | 理由 |
|---|---|---|
| `goal` / `where` / `did` / `next` | 覆盖：没给就是没写，旧值不保留 | 「此刻在哪」保留旧值只会误导 |
| `traps` / `verified` | 累积：新项追加、旧项保留、自动去重 | 它们是记录不是状态；跟着覆盖的话，某次写卡忘了带 verified，已核实的清单就没了 |

这个区分是自检抓出来的（2026-10-30）：第一版把所有字段都当覆盖字段，
`host-sim` 第二次写卡后 verified 消失，断言 `verified 没渲染` 直接红。

## 折叠保护区与第二阶段（已实现，2026-10-31）

[fold.js](fold.js) 定的是「哪些东西永远不许折」，并新增 `classifyNode / toolBalances / planFold / renderFoldMarker`：

| 判定 | 处理 | 为什么 |
|---|---|---|
| 真实用户消息（source.kind === 'user'） | 永不折 | 「用户说过的话」是不可再生资源 |
| skill 目录 | 永不折 | 它靠 digest 判定是否重发，压掉就永久丢失 |
| system/message（surface 首节点） | 永不折 | 那是系统提示词的载体 |
| 旧的 runtime-context / time-context 注入副本 | 可折 | 历史快照；宿主只重贴**当前**副本 |
| 助手正文、工具结果 | 可折 | 体积大头，且原文都还在会话日志里 |

agent.js 里挂了 `agent/pre-step`：总量过 20K token 才动手；从尾部保留约 24K 的原样
尾巴；切点必须工具配对平衡（不许劈开 assistant 的 tool-call 和它的 tool/result）；
区间内遇到不可折节点就缩段；可折部分不足 6K 就不折（不为小事写路牌）。
折叠用 `session.append('user/message', …, { surfaceOp: { op:'replace', startSeq, endSeq } })`
——和内置 compaction 同一根管子：原始事件留在日志里，只从可见 surface 摘掉，
路牌写着 `log:session-<id>#seq=<start>` 的回取指针。折叠区间同步写进状态卡。

★ 与内置 compaction 的分工：宿主在 70% 水位才用 LLM 做摘要式压缩（贵、有损）；
精简模式在 20K 就折掉纯机械可丢的历史（免费、无损、只留路牌），
所以正常情况下轮不到宿主出手。宿主那套仍作为兜底 —— 本插件只提前、不禁止。

失败策略：tokenMeter 取不到、区间不合法、append 报错 —— 一律只 warn，不阻断本步。
宁可这一轮不省 token，也不能让会话卡死。

自检覆盖（全部带反向用例）：self-test 39 条 + host-sim 12 条（其中 6 条走折叠路径：
水位未到不动 / 到了真 append 且不吞用户消息 / 全程保护区时尺子响 /
tokenMeter 缺席时静默透传 / 折叠区间进卡）+ preset-diff 双尺 6 条。

## 安装

```powershell
# 在 profile 里链接本地包
dsh plugin --profile desktop add link:D:/dsh-workspace/dsh-agent-lean
```

或手动：在 `profile/package.json` 的 dependencies 加
`"dsh-agent-lean": "link:D:/dsh-workspace/dsh-agent-lean"`，
并在 `dsh.profile.bundles` 里加 `"dsh-agent-lean"`，然后 `pnpm install`，重启 DSH。

## 使用

重启后，新会话的模式选择器里会出现「精简模式」。
选它，本鱼就会开始维护状态卡。其他模式一切照旧。

## 卸掉

从 `dsh.profile.bundles` 里删掉 `dsh-agent-lean`，重启即可。preset 会跟着消失。

## 设计上的三个取舍

1. 不每步裁，只在水位超阈值时裁 —— 老事件不会变，裁一次永久有效，不需要精确 hook。
2. 用户消息一条不动，只动助手正文和工具结果，且留 seq 路牌。
3. 状态卡必须由模型自己写 —— 规则不知道你在干什么。
