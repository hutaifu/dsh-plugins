# dsh-agent-toolfold

> **工具全集常驻，参数按需展开。**
> 所有工具都「在」、都能直接调；只是不把每个工具的完整参数表都塞进上下文。

---

## 它解决什么

工具一多，光是 schema 就吃掉几万 token —— 本机 186 个工具的完整定义是 107,315 B ≈ 31,500 token，
每轮都要付。

想省，但不能省掉「知道有这东西」和「能调」。于是做法是：

- **名字和一句话描述**留在上下文里（192 条 ≈ 20 KB，可以接受）
- **参数 schema（大头）**收起，要哪个就 `tool_reveal("名字")` 现场问
- **执行能力完全不动** —— 收起的是说明书，不是螺丝刀

---

## ★ 为什么不能用 `restrict`（走过的弯路）

第一版用的是官方 `ctx.tools.restrict({ deny })`，把工具从模型可见集合里「摘掉」。
省是省了，但摘掉之后**工具真的调不了了**：

```
调 episodic_record → Error: unknown tool "episodic_record"
```

查 `@deepseek-ai/dsh-tools` 才知道 `restrict` 是**准入集过滤**，它同时砍两样东西：

| 位置 | 代码 | 效果 |
|---|---|---|
| `view()` L477–492 | `layers.every(l => l.admits(name))` | 描述没了 |
| `resolve()` L542–557 | `admitted` 只从 `view.visible` 来 | 执行也没了 |
| `definitions()` L579 | `toolSet.view(scope)` | 同一个准入集 |

**「藏了但还能调」用 restrict 根本做不到。** 这个设计前提一开始就是错的。

---

## 正路：包装 `describe()`

工具定义送到模型面前，只经过一条路：

```js
// dsh-tools L418–424
ctx.systemPrompt.tools(({ scope, toolSet }) => {
  const description = this.selectExecutor(scope).describe(this.definitions(scope, toolSet))
  ...
})
```

`describe()` 是**唯一出口**，而它不参与执行：

```js
// dsh-tool-executor-native L12–14
describe(tools) { return { schemas: tools.map(d => projectToolSchema(d, false)) } }
execute(input) { return executeToolBatch(input, this.pipeline, this.maxParallel) }
```

再加两条：

- `definitions()` L579–581 直接读注册表，**与 executor 是谁无关**
- `pipeline.js` L710 只校验 `tool.output.schema`，**从不校验入参 `parameters`**

结论：**把 parameters 换成 `{}`，模型看不见参数了，工具照样能调。**
参数 schema 在 DSH 里只是给模型看的说明书，不是执行的关口。

### 怎么装上

`setExecutor` 每个 scope 只许一个（L600 会抛错），所以不去抢，而是**就地替换 `root.executor`**：

```js
const ghost = Object.create(real)   // 原型委托，其余字段全沿真身
ghost.describe = (tools) => ({ ...real.describe(tools), schemas: slimmed })
tools.root.executor = ghost
```

`selectExecutor()` 每次现取 `record.executor`，读得到。`ghost.execute()` 走原型链，
就是真身那个 `execute` —— 执行路径一个字没改。

`describe` 里顺手把**真实的完整定义**抄进 `st.full`，这就是 `tool_reveal` 的数据源。

---

## 机制表

| 时机 | 做什么 |
|---|---|
| `apply()` | 确认 `root.executor` → 换成 ghost；注册 `tool_reveal` |
| `agent/created` | 再确认一次（executor 可能晚于本包注册） |
| `describe()` | 把 fold.json 上、且这一轮真存在的工具 → `parameters: {}`；真定义抄进 `st.full` |
| `system-prompt/assemble` | 末尾注入【工具目录】（名字 + 一句话 + 「都能直接调」） |
| `tool_reveal(name)` | 从 `st.full` 取真参数打印；明说「可以照常调用」 |

**清单只列真被折了参数的**（`st.hidden`）。没折的列出来就是骗人。

---

## 装

```yaml
# profiles/<name>/package.json
"dependencies": { "dsh-agent-toolfold": "link:D:/dsh-workspace/dsh-agent-toolfold" }
"dsh": { "profile": { "bundles": [ ..., "dsh-agent-toolfold" ] } }
```

```bash
cd <profile 目录> && pnpm install
# 重启 DSH
```

★ **和 `dsh-tool-trim` 不再冲突** —— 本包已经不碰 `restrict` 了。
不过 trim 是「藏了就真没了」，语义与本包相反，**别同时开**。

---

## 验

```bash
node test-fold.mjs     # 29 个断言，全绿 exit 0
```

尺子用假宿主（假 ctx 实现了 `root.executor` / `define` / `register` / `on()`），
测的是本包逻辑，不是 DSH 内部。重点那几条：

- 折叠工具 `parameters` 变空 ✔
- **折叠工具名仍在 schemas 里、一个都没丢** ✔ ← 这条是「还能调」的根
- `ghost.execute` 直通真身，入参原样 ✔
- `tool_reveal` 能拿回 `situation` / `action` 这些真参数 ✔

装完后在真实会话里看三件：

1. 提示词里出现【工具目录】，条数与 fold.json 对得上
2. 直接调目录里的某工具（如 `see_now`）→ **必须能跑通**
3. `tool_reveal(随便乱写)` → **必须报错并给候选**

---

## 安全边界（坏也不会把工具弄没）

- `fold.json` 读不到 / 坏 / 空 → 不折，日志写清原因
- `root.executor` 不存在 / 没有 `describe` → 跳过包装，工具原样
- 包装抛错 → 吞掉，`audit.log` 记一行，保持不折
- `assemble` 全程 try/catch —— 装配期抛错会毁掉整个回合，绝不冒泡
- 重复包装有 `GHOST` 记号挡住，不会套娃

最关键的一条：**所有失败路径的默认结果都是「不折」**，也就是说工具一定还在、一定能调，
只是可能多付一点 token。宁可多花钱，不可把工具弄丢。

---

## 配置（`cordis.patch.yml` 可传 `config:`）

| 项 | 默认 | 说明 |
|---|---|---|
| `enabled` | true | 总开关 |
| `blockOrder` | 170 | 目录段排序（vcp-memory 用 132/133） |
| `blockMaxBytes` | 24000 | 目录预算；192 条实测 20,129 B |
| `toolName` | `tool_reveal` | 查参数的工具名 |
| `emptyParameters` | `{}` | 折叠后填什么 |
| `slimDescription` | false | 是否也砍描述（默认不砍，用户只要求藏参数） |
| `slimDescriptionMax` | 120 | 砍描述时的字数上限 |

---

## 边界（说清，免得当成 bug）

```
✗ 不自己决定「此刻该给哪些工具」—— 那是引力场的事
✗ 不做场景判断：要不要查参数是模型的决定
✗ 不动执行路径：execute 走原型链直通真身
```

---

## 出处与许可

思路来自 [VCP / VCPToolBox](https://github.com/lioensky/VCPToolBox)（CC BY-NC-SA 4.0）的
「工具折叠」一节。本包**不含其任何代码**。

MIT。
