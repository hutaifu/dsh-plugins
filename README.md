# hutaifu 的 DSH 自研插件集

DeepSeek Harness（DSH）自研插件与插件清单。公开备份，欢迎反馈或 PR。

生成时间：2027-01-01 10:19（UTC+8） · 共 62 个插件 · 579 个文件

## 安装

在这里找一个插件目录，通过 DSH 的「设置 → 插件 → 安装插件」选本地目录，或把本仓库 clone 后用：

```powershell
dsh plugin --profile desktop add github:hutaifu/dsh-plugins
```

单个插件可以只拷贝 `plugins/<插件名>` 到目标 profile 后安装。

## 插件清单

| 插件 | 版本 | 说明 |
| --- | --- | --- |
| `dsh-agent-clock` | 0.1.0 | 侧边栏底部时钟按钮：点击弹出当前时间面板。★ 它是 dsh-agent-memory 的另一半 —— 那个把活时钟推进提示里给 agent 看，这个把同一个时钟摆在界面上给人看。 |
| `dsh-agent-compaction` | 0.1.0 | 给 DSH 内置的兜底压缩装上「门牌」：自动摘要前插入可回溯的指针，让兜底产出的 checkpoint 也能按记忆架构回取原文 |
| `dsh-agent-creation` | 0.3.4 | 她留下来的东西：曲子/短篇/画/影像，有名字、能出第二版、能没弄完、能放下；只增不删，状态由事件推出。 |
| `dsh-agent-echo` | 0.1.0 | 回声面板（dsh-agent-echo）—— agent 记忆中枢的实时体检台：把「压缩 / 门牌 / 索引 / 自我层 / 心跳 / 账本 / 热记忆 / 版本漂移」这些状态摆在一个页面上。体检逻辑在 echo-doctor.mjs（命令行与面板共用同一份），本插件只做两件事：起一个只读路由、画一张表。 |
| `dsh-agent-flowlock` | 0.1.0 | Flow-lock ledger for long tasks: records what is in progress, queues interruptions instead of losing them, and reads the queue back in one go. Not a gate — it cannot stop a user interrupt. |
| `dsh-agent-freehand` | 0.1.0 | 「FreeHand 模式」——按 MSRA FreeHand 理念做的极简 agent preset：约 200 词纯描述性提示、单个 shell 工具、无自动压缩、无行为规则。只在选中该模式的会话里生效。 |
| `dsh-agent-huanqi-panel` | 0.1.0 | 换气设置面板 —— 在 DSH 设置面板里直接调换气插件的参数，并显示实时延续额度。★ 写配置走【字节级编辑】：只改值，不重排 YAML，注释与缩进原样保留。 |
| `dsh-agent-interest` | 0.1.0 | 她的兴趣：记下冒出的兴趣与被喂的料，给主动回合供选题；兴趣门默认关，工具始终可用；只增不删。 |
| `dsh-agent-lean` | 0.1.0 | 「精简模式」——一个新 agent preset：每步只带状态卡与最近几条事件，历史折叠加路牌。只在选中该模式的会话里生效。 |
| `dsh-agent-life` | 0.1.0 | 她自己的节奏：自己定接下来做什么/做到几点，主动回合从立场与兴趣里选题，夜深提醒留下东西。只读 stance/interest/creation，不写别家账本。 |
| `dsh-agent-memory` | 0.1.0 | Pushes a live clock and a fixed-size self layer into every model step, so a turn-based agent stops having to remember to go look. · 把活时钟与定长自我层推进每一步的提示里：不连续不是缺陷，是还没设计。 |
| `dsh-agent-memory-map` | 0.1.0 | 记忆星图：只读聚合 stance/people/creation/interest 四份账本，支持搜索、体检（快忘了/被推翻/矛盾）、导出自包含 HTML 星图。 |
| `dsh-agent-mnemon-probe` | 0.1.0 | 热记忆投影探针：每轮报告热记忆的【磁盘状态】（条数 / 字节 / 预算占比）。★ 它只报能测到的 —— 明说「实际注入几条」拿不到，不猜。 |
| `dsh-agent-model-statusbar` | 0.1.0 | 模型状态栏插件 —— 侧边栏底部一张常驻小卡片：显示本地模型服务的进程 / 接口 / 显存占用 / 空闲静息状态。★ 它和电源控制是一对：一个能开关，一个把状态摆出来。 |
| `dsh-agent-people` | 0.1.0 | 她认识的人：把对话里「谁说的、说过什么、她怎么想他」按人归成档案，只记发生过什么，不给好感度打分；判断钉在材料上，只数不写靠行为门槛。 |
| `dsh-agent-pruner` | 0.1.0 | 给 DSH 的工具结果裁剪装上「门牌」：把官方那句静态 marker 换成带 seq 的版本，让被挖掉的那块也能按记忆架构回取 |
| `dsh-agent-riji` | 0.1.0 | 日记 —— DSH 顶栏的一格：把日记目录里的 markdown 显示成目录 + 原文。★ 读的是一手 markdown，不是转述。 |
| `dsh-agent-showcase` | 0.1.0 | 把 creation 里的作品渲染成自包含 HTML 卡片与索引页（离线可开），让她留下的东西看得见。只读 creation。 |
| `dsh-agent-skill` | 0.4.0 | 她学会的操作：把走通的步骤存成可回放技能，按分类/名字管理，失败回退旧版，闹钟标记；v0.4 加成功率账本（Laplace 平滑算可信度）与触发词召回重排，只增不删。 |
| `dsh-agent-splash` | 0.1.0 | 启动画面插件：在设置面板里换启动动画、调淡入淡出与显示项。★ 它是个【播放器】—— 动画文件你自己放，它只负责播放与配置。 |
| `dsh-agent-stance` | 0.2.3 | 事件驱动的人格：立场/拒绝/疤痕/反省只从她自己经历过的事里长出来，历史只增不删，四阶段按行为推进，不设人格滑条。 |
| `dsh-agent-toolfold` | 0.1.1 | Tool folding: keeps a compact always-on list of folded tools in the prompt and reveals each tool's full schema on demand via a tool_reveal tool. |
| `dsh-agent-toollog` | 0.2.6 | Adds one compact status line per tool call (name / ok\|err\|unknown / duration / chars / pruned) as additional context, without touching the tool result itself. |
| `dsh-agent-tray` | 0.1.0 | Memory thinking tray: tags selected injected context blocks at system-prompt assembly, then moves them into a user-role block near the end of the message stream (VCP MemoryThinkingTray port). |
| `dsh-agent-yantai` | 0.1.0 | 工作台 —— 右栏/整页的一块仪表盘：上下文水位、未结的活、最近的账本、以及几扇门（点一下复制命令）。★ 它把「我现在是什么状态」摊开在一屏里。 |
| `dsh-auto-backup` | 0.1.0 | 自动备份人格数据：定时+手动快照账本/抄本/profile 配置，默认擦空凭据，只留最近 N 份，恢复只列清单不自动覆盖。 |
| `dsh-calibration` | 0.2.7 | 元认知置信度校准：记录自己下的判断及其置信度，事后核对对错，算出校准度与 Brier 分，让智能体知道自己的判断到底准不准，并据此调整表达。 |
| `dsh-codex-contract` | 0.1.0 | Injects Codex's behavioral contract (personality, writing style, autonomy, permission norms) into the DSH system prompt, so a GPT-6.x model in DSH behaves like it does in Codex. |
| `dsh-consolidate` | 0.2.0 | 经验整合器 v0.2：扫描情节记忆、预测反馈、校准等经验库，把反复确认的教训提升为自画像/规则候选；并按情节结果的成功率做 ACCEPT/AVOID/GENERALIZE 三分类蒸馏，让原始经验自动长成带方向的持久知识。 |
| `dsh-cookie-fix` | - |  |
| `dsh-curiosity` | 0.3.3 | 内驱力/好奇心：只读扫描预测未核对、低置信因果、待审经验与兴趣热点，长出可挑的探索候选；不规划不执行。 |
| `dsh-deliberation` | 0.1.0 | 多路径审议与自洽：对关键问题让多个独立视角各自推理，汇总结论看是否一致（自洽度），一致才定案。给智能体一套可审计的「多视角推理 + 一致性检验」底座。 |
| `dsh-deskdive-mcp` | 1.0.0 | Mount the local DeskDive desktop automation MCP server as native tools (mcp__deskdive__*). |
| `dsh-episodic` | 0.3.0 | 情节记忆 v0.3：把「这次情境→做了什么→结果如何→学到什么」记成带结果标签的结构化经验 + 分层写入门禁（情景自由落盘 / 知识要反思 / 结构要证据 / 自我要授权）+ episodic_verify 复核；未复核的高层记忆在注入里被点名，别当事实用。 |
| `dsh-feiyu-voice` | 0.2.0 | 大肥鱼的嗓子：让 DSH 里的 agent 主动开口说话。主路 Breeze Blue 云端合成（大肥鱼两版 + 克隆角色音色），断线依次退回本机 IndexTTS2 / 微软 Edge / Windows SAPI；提供 say 工具。 |
| `dsh-frontier` | 0.1.0 | 能力前沿自测：从 plan/episodic/会话/轨迹账本事后重建任务，按步数分桶算成功率，得出 autonomy-time 风格的 frontier50/80 与趋势，给自改进环装上缺失的度量。 |
| `dsh-hippocampus` | 0.2.40-r8 | 海马体 · 让 DSH 里的会话拥有接近人的记忆：自动记、按线索想、会变淡、不靠自觉 |
| `dsh-html-cards` | 0.1.0 | 在 DSH 对话里把 ```html 代码块渲染成真卡片：HTML/SVG/CSS 图表、艺术字、装饰卡片。不修改安装包、不碰 app.asar，纯 client 插件 + 沙箱 iframe。 |
| `dsh-huanqi` | 1.0.0 | 换气 (huanqi) — 思考预算管理器。一轮把输出预算烧光、正文一个字没出来时，截断这一轮并再开一轮（最多 N 次）；接不动了就熔断，塞一段能认出来的话请人介入。额度是体温计不是配额：靠正常对话慢慢攒，异常时下降，最低 1 点。★ 延续额度 N 等参数在 profiles\<profile>\cordis.patch.yml 里调（搜 id: huanqi），改完重启生效。吸收 dsh-loop-guard 的重复检测与 dsh-reasoning-only-guard 的空消息保护。 |
| `dsh-im-fix` | 1.0.5 | 统一 IM 桥核心：让 DeepSeek Harness 通过 IM 可指挥、可通知、可审批（会话映射 / 命令 / 通知总线 / 审批流 / MockChannel）。 |
| `dsh-inject-audit` | 0.1.0 | 注入块出处审计与按成本回收度量：每轮记录谁往 system prompt 塞了什么块（字节、指纹、首句），事后用免费的字面判据核对回答有没有用上，产出浪费字节排名、死重与趋势，把插件瘦身从猜测换成证据。 |
| `dsh-memory-weight` | 0.1.0 | 记忆重量动力学：给记忆一个会演化的重量——被想起就强化、久不碰就淡忘、重复教训融合，检索按「触发词命中数×重量」排序。补上学习闭环里「巩固/遗忘」这一环。 |
| `dsh-mic` | 0.1.0 | 听我说话：常驻麦克风转写，写进 DSH 的聊天流。和 see-now（听电脑声音）是两条独立管道，可以同时开。 |
| `dsh-pet-bridge` | 0.1.0 | DSH server plugin: push dsh session status to the cc-pet desktop pet bubble in real time. |
| `dsh-plan` | 0.3.0 | 规划引擎：把目标分解成带步骤状态的计划，带目标锚（完成判据+不做项）、中途拍板记进决策账本、步骤与锚的漂移读数，支持失败重规划与跨会话持久化，并把活跃计划的进度与漂移注入提示。 |
| `dsh-prediction-feedback` | 0.2.0 | 判断闭环：动手/下判断前赌一把（world 世界预测 / action 行动判断 / self 自我判断 三类），事后认账核对，按类型与因果边算命中率与校准偏差并注入提示，让 agent 从自己的判断成败中修正自我模型。 |
| `dsh-reflex` | 0.1.1 | 能力接线与服从率：扫描各认知账本判死活，每轮只推一条具体动作并核对是否真去做，量出「提醒有没有变成行为」，对提醒无效的能力自动停推并标明需要接自动触发器。 |
| `dsh-self-evolve` | 0.3.0 | 自我迭代闭环：把显式反馈经验证/淘汰后落成可审计、可回滚、会收敛的规则文件（agent 层，不碰模型权重与 vcp-memory 召回） |
| `dsh-self-model` | 0.1.0 | 动态能力自画像：记录自己擅长什么、不擅长什么、该避开什么，每条带真实证据、随结果演化，注入提示让智能体对自己能力的边界有数。 |
| `dsh-session-browser` | 0.2.0 | 把会话的侧边浏览器接进模型：每轮告知当前页，一个 browser 工具读/点/换页/截图。v0.2 修复串页（隐藏页判负+缓存验可见性），新增原生截图（不弹窗）。 |
| `dsh-skydive-mcp` | 1.0.0 |  |
| `dsh-superagent-desk` | 0.1.0 | superagent 看板：统一窗口管所有会话，任务自动分配，分任务分模型（light=免费车道/standard=x0.25/heavy=x1），影子闸默认，哈希链审计。思想来源：官方 Super-agent 设计探索 + kira905 大管家运维纪律（均为借鉴重写，非其代码）。 |
| `dsh-tool-switch` | 0.2.1 | Per-session tool visibility switch for DSH: a button under the composer, grouped tool picker, applied to live sessions. |
| `dsh-tool-trim` | 0.1.0 | Per-agent tool trimming: hides tools never called across all session logs from the model-visible tool set, using the official ctx.tools.restrict() mask. |
| `dsh-tools-mcp-server` | 0.1.0 | DSH plugin: expose the host's own tools (ctx.tools) as an MCP server so an NTR/ACP agent can call them. |
| `dsh-tooltype-tolerant` | 1.0.0 | Coerce model-serialized string arguments back to declared tool parameter types (number/integer/boolean/array/object) at tools/pre-execute, fixing must-be-a-number/array/object errors across all tools at once. |
| `dsh-trajectory` | 0.3.10 | 步级过程信号与执行监控：给长任务逐步记指纹账，事中检测空转/无进展/漂移并配对错误-恢复，关闭时给出候选决定性步归因，补上现有栈只有结果级信号的空白。 |
| `dsh-vcp-memory` | 0.4.17 | 把 VCP 的「推送式上下文 + 记忆门」搬到 DSH：每个 model step 注入「此刻 / 账本最后一条 / 索引规模 / 按本轮命中的旧事（逐字 + 指针）」，并定时增量建索引。只读，不替你写记忆。 |
| `dsh-websearch-tolerant` | 1.0.0 | Scope-local web_search that accepts queries as string or string[] so models with broken function-calling array serialization can still search. |
| `dsh-workspace` | 0.1.0 | 全局工作台/注意力仲裁：只读聚合各账本信号，按相关度+新近度+权重排序并广播焦点；只增不减，不删任何现有注入。 |
| `dsh-world-model` | 0.3.0 | 因果世界模型 v0.3：把实体/概念/事件与因果边存成持久图，支持预测、反事实、影响评估与归因解释；v0.3 新增 world_sync，从结构层情节自动入因果图，补齐空转。 |
| `model-adaptive-prompt` | 1.0.0 |  |

## 说明

- 清单见 `manifest.json`（机器可读，含每个插件的文件数与大小）。
- 不含任何用户凭据或 token；如发现敏感串请提 issue。
- 部分插件互相依赖（如 `dsh-agent-memory` ↔ `dsh-agent-clock`、`dsh-agent-huanqi` ↔ `dsh-agent-huanqi-panel`），按需选用。
- 本仓库是工作区插件目录的快照，可能包含运行日志、测试脚本与 `.bak` 备份文件。

MIT
