# dsh-agent-freehand · FreeHand 模式

按 MSRA FreeHand（[arXiv:2612.02442](https://arxiv.org/abs/2612.02442)，[microsoft/FreeHand](https://github.com/microsoft/FreeHand)）的理念，给 DSH 加的一个 agent preset。

FreeHand 的论点是：主流 harness 在模型看到任务**之前**就替它定好了四件事——策略（长提示里的工作流）、工具（几十个专用工具）、超时、上下文压缩时机。这些对弱模型是拐杖，对前沿模型是牢笼。本 preset 把这四层预设尽量拆掉。

## 它和其他模式差在哪

| 维度 | standard | minimal | **freehand** |
|---|---|---|---|
| 系统提示 | 人设 + 工具说明 + 指令文件 + 时间 + 计划模式…… | 一句话 | **约 200 词，纯运行描述，`complete: true` 压掉其余全部 section** |
| 工具 | ~15 个 | 2 个（持久 shell + 文件编辑） | **1 个（持久 pwsh），文件/检索/看图全自己用命令拼** |
| 工具描述 | 逐条详细 | 逐条详细 | **shell 描述压到一行** |
| 指令文件 | AGENTS.md 自动载入 | 不载入 | **不载入** |
| 自动压缩 | 开 + 工具结果裁剪 | 开 | **默认关** |
| 运行环境上下文 | 开 | 关 | **关** |

## 三条设计取舍

1. **`persona.complete: true` 是核心开关。** 它让 prefix 成为**整个**系统提示，`dsh-system-prompt` 的其它 section（deployment suffix、工具引导段等）全部不渲染；再配 `includeRuntimeContext: false` 连每步的运行快照也压掉。这是 DSH 里唯一能做到「只留 200 词」的机制。
2. **只挂一个工具，不挂 `tool-fs`。** FreeHand 的「薄」有很大一部分薄在「没有 read/write/edit/glob/grep」——模型得自己写命令。所以这里连 `minimal` 都有的文件编辑工具也不给。
3. **压缩默认关。** FreeHand 默认也不压缩，把裁剪权留给模型。想要保底就在 `index.js` 里把 `compaction` 那组的 `disabled: true` 去掉。

## 装

```powershell
# 本机 profile（desktop）
cd D:\dsh-workspace\dsh-agent-freehand
# 用 plugin_manager 装：
#   action: install_bundle
#   target: D:\dsh-workspace\dsh-agent-freehand
```

装完在新会话的 Agent 选择里会多出 **FreeHand**（order 4，排在 minimal 之后）。

## 自检

```powershell
node test/self-test.mjs
```

核对：preset 注册结构、`complete: true`、工具表只有 shell、没有多余工具行、压缩默认关、`prompt.md` 与 `index.js` 的提示词一致、词数在 180–240。

## 适用边界（照抄论文的结论，别忽略）

- **前沿模型上占优，弱模型上会掉分。** FreeHand 论文自己的反转实验：Terminal-Bench 4 上弱模型配官方 harness 反而高 5–7 个点。模型得能自己管住上下文和超时，这套减法才成立。
- **没有沙箱、没有逐条审批**（与 FreeHand 一致：命令以当前用户权限跑）。DSH 的沙箱/审批是 Host 层的能力，本 preset 不启用它们——要隔离就自己在别处兜底。
- 论文的分数是作者自报、未经同行评审。这里抄的是**理念**，不是它的成绩单。

## 文件

| 文件 | 作用 |
|---|---|
| `index.js` | preset 注册器与插件表（全部逻辑在这） |
| `prompt.md` | 系统提示全文，与 `index.js` 里的 `PERSONA_PROMPT` 同源 |
| `cordis.patch.yml` | 让 profile 加载本插件 |
| `test/self-test.mjs` | 静态自检 |

> 改提示词记得**两处一起改**，自检会拦下漂移。
