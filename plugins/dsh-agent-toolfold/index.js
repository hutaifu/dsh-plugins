// dsh-agent-toolfold —— 「工具全集常驻、参数按需」在 DSH 里的实现。
//
// ── 要的是什么 ──
//   所有工具都要**知道存在**、都要**能调**；只是别把每个工具的完整参数表都塞进上下文。
//   要参数时能随时查到（tool_reveal），查到之后照样能调。
//
// ── 走过的两条死路（都实测过，别再回去）──
//
//   ① ctx.tools.restrict({ deny }) —— 藏了就真没了
//      restrict 是准入集过滤，同时砍掉「prompt 里的描述」和「能不能执行」。
//      实测：折叠后调 episodic_record → Error: unknown tool "episodic_record"。
//
//   ② 包装 root.executor 的 describe() —— DSH 0.3.0-rc.2 起不存在了
//      dsh-tools 里 definitions() / executor / describe() 全部消失（grep 零命中），
//      tools?.root?.executor 永远 undefined，于是从 2026-12-14 起
//      audit.log 里刷了 1066 次 `wrap=SKIP reason=no_root_executor`，折叠 100% 失效。
//
// ── 现在的正路：就地改 definition.parameters ──
//   dsh-tools defineTool()：
//     const parameters = parameterSchemaSpecToJsonSchema(options.parameters)   ← 局部常量
//     const validate   = (args) => validateJsonSchemaValue(parameters, args, "") ← 闭包捕获它
//     const tool = { name, description, parameters, ..., execute(args){ validate(args); ... } }
//   → validate 用的是**那个局部常量**，与 tool.parameters 只是同一引用的两个字段。
//     给 tool.parameters 赋**新对象**后，两者分叉：校验仍用原 schema，投影用新 schema。
//
//   dsh-tools projectToolSchema()：只读 {name, description, parameters, deferLoading}
//   → 模型看到的参数表就是新对象（折叠生效），执行与校验**完全不受影响**。
//
//   为什么改得动：getAll(scope) 返回 registry 里的**原始对象引用**——
//   shared.js listToolCandidates() 只是 [...candidates.values()].flatMap(...)，不复制；
//   mergeToolCandidate() / resolveToolCandidates() 也都直接返回原引用。
//
// ── 为什么不走另外两条看起来更"正规"的路 ──
//   ✗ systemPrompt.tools(provider)：多个 provider 是**纯叠加**，不去重。
//     dsh-system-prompt L646 visibleLayers.flatMap(...) + L657 collected.push(...schemas)
//     dsh-tools 自己在构造函数里已经注册了一个 provider（L458-464），
//     再注册一个会让同一批工具出现两遍，schema 翻倍，比不折更贵。
//   ✗ tools.setRoot(registry)：L722 每个 scope 只许一个 root，原生 registry 已占位，抢会抛错。
//
// ── 边界（说清，免得当成 bug）──
//   ✗ 不决定「此刻该给哪些工具」。那是引力场的事，本包只做「全集常驻 + 参数按需」。
//   ✗ 不改 fold.json 的语义：在榜上的工具→参数折叠；不在榜上的（常驻白名单）→ 原样。
//   ✗ 拿不到定义 / 折叠抛错 → 不折（宁可多付 token，不许把工具弄坏）。
//   ✔ 与 dsh-tool-trim 不冲突：本包不碰 restrict。
//
// 自检：`node probe-inplace.mjs`（5 项断言，验证折叠生效且执行/校验不受影响）。

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-agent-toolfold'
// ★ 只 inject tools。
//   曾经试过同时 inject systemPrompt，想借它的 tools 提供者拿到装配时的真实 scope，
//   好让 getAll(scope) 看到作用域内的工具（149 → 165）。
//   2026-12-15 实测失败两次：
//     1) 不加 inject → `cannot get property "systemPrompt" without inject`
//     2) 加了 inject → `Cannot read properties of undefined (reading 'tools')`
//        （服务名没错，systemPrompt 的 super(ctx,"systemPrompt") 在 dsh-system-prompt L453；
//         是这个插件加载时 systemPrompt 服务还没就绪）
//   结论：这条路要么改插件加载顺序，要么等服务就绪回调，都会动到启动时序。
//   为了省几 KB 冒「DSH 起不来」的风险不划算，就此打住。
//   现在 getAll(undefined) 只覆盖全局层 149 个工具，作用域内那 16 个折不到。
export const inject = ['tools']

// ★ 不 import @deepseek-ai/schemastery 与 @deepseek-ai/dsh-tools。
//   为什么：本包是 link 装进 profile 的，Node 会按**真实路径**（D:\dsh-workspace\...）解析
//   裸包名，那里没有 profile 的 node_modules，import 直接崩在加载阶段（2026-11-23 实测）。
export const Config = undefined

const DEFAULT_CFG = {
  enabled: true,
  blockOrder: 170,
  // 全量清单（192 条）实测 ~20,129 B，24000 留余量。
  blockMaxBytes: 24000,
  toolName: 'tool_reveal',
  // 折叠后 parameters 换成什么。{} = 最省，且 DSH 不校验入参，不影响执行。
  emptyParameters: {},
  // ★ 描述也砍到「它是什么」为止（2026-12-09 用户定）：
  //   上下文里只需要知道有这个能力、大致干什么；引擎策略/注意事项/坑
  //   全部留在完整定义里，要用时 tool_reveal 查。
  //   实测：178 个折叠工具的描述合计 55,968 B，占整个工具 schema 的 74%。
  slimDescription: true,
  slimDescriptionMax: 24,
  // 描述被砍了之后，这些工具的「怎么用」只在 tool_reveal 里。给个兜底：
  // 没描述的工具不硬造句子，留空即可（目录段已经说清楚去哪查）。
  keepEmptyDescription: true,
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const AUDIT_PATH = path.join(HERE, 'audit.log')

/** 已折工具的真实 parameters，name -> 原始引用。用于 tool_reveal 与卸载还原。 */

function audit(line) {
  try {
    fs.appendFileSync(AUDIT_PATH, `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    /* 审计失败不冒泡 */
  }
}

// 模块被 import 的那一刻就记一笔 —— 用来区分「模块没加载」和「加载了但 apply 没跑」。
audit(`MODULE-LOADED pid=${process.pid}`)

// ─────────────────────────── 纯函数（可单测） ───────────────────────────

/**
 * 读折叠清单。
 * 读不到 / 空 / 格式不对 → 返回空数组（= 不折），并给出一句原因。
 * @returns {{ list: Array<{name:string,group:string,note:string}>, err: string|null }}
 */
export function loadFold(dir = HERE) {
  const file = path.join(dir, 'fold.json')
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (e) {
    return { list: [], err: `读不到 fold.json（${e?.code || e?.message}）` }
  }
  let parsed
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
  } catch (e) {
    return { list: [], err: `fold.json 不是合法 JSON（${e.message}）` }
  }
  const arr = Array.isArray(parsed) ? parsed : parsed?.fold
  if (!Array.isArray(arr) || arr.length === 0) {
    return { list: [], err: 'fold.json 里没有 fold 数组，或它是空的' }
  }
  const list = arr
    .filter((x) => x && typeof x.name === 'string' && x.name.trim())
    .map((x) => ({
      name: x.name.trim(),
      group: typeof x.group === 'string' ? x.group : '其他',
      note: typeof x.note === 'string' ? x.note : '',
      // short = 人手写的中文短名（≤10 字），上下文里只用这个
      short: typeof x.short === 'string' ? x.short.trim() : '',
    }))
  return { list, err: list.length ? null : 'fold.json 里没有有效条目' }
}

/**
 * 把用户给的片段解析成清单里的一整名。
 * 支持：完整名 / 等价后缀（browser_type → mcp__nuphus-mcp__browser_type）/
 *      大小写与分隔符容错（Browser-Type）。
 * @returns {{ok:true,name:string,how:string} | {ok:false,why:string,candidates:string[]}}
 */
export function resolveFoldName(input, names) {
  const raw = String(input ?? '').trim()
  if (!raw) return { ok: false, why: '名字是空的', candidates: [] }
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  const want = norm(raw)

  const exact = names.find((n) => norm(n) === want)
  if (exact) return { ok: true, name: exact, how: 'exact' }

  const suffix = names.filter((n) => norm(n).endsWith('_' + want))
  if (suffix.length === 1) return { ok: true, name: suffix[0], how: 'suffix' }

  const contains = names.filter((n) => norm(n).includes(want))
  if (contains.length === 1) return { ok: true, name: contains[0], how: 'contains' }

  const near = (suffix.length ? suffix : contains).slice(0, 6)
  return {
    ok: false,
    why: near.length ? `"${raw}" 能对上 ${near.length} 个，不唯一` : `清单里没有 "${raw}"`,
    candidates: near,
  }
}

/**
 * 从 restrict() 的报错消息里学出「本 profile 真实存在的工具名」。
 *
 * @deprecated 现在不再用 restrict 折叠，这个函数只在自检/测试里保留。
 *   老实现靠它自愈「fold.json 混进别的 profile 的工具名 → 整张 deny 表作废」的问题。
 *   新实现根本不提交 deny 表，脏名字的杀伤力从「全废」降成「那一条不起作用」。
 * @returns {Set<string>|null} 解析不到就返回 null
 */
export function parseKnownTools(message) {
  const msg = String(message ?? '')
  const m = msg.match(/known global tools:\s*([\s\S]+)$/)
  if (!m) return null
  const set = new Set(
    m[1]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  )
  return set.size ? set : null
}

/** 描述首句截断：清单只留一句话。 */
export function firstSentence(text, max = 18) {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  if (!s) return ''
  const cut = s.split(/(?<=[。！？；.!?;])/)[0] || s
  const head = cut.replace(/[。！？；.!?;]+$/, '')
  return head.length > max ? head.slice(0, max) + '…' : head
}

/**
 * 去掉描述开头重复的工具名。
 * 为什么：很多工具描述以自己的名字起头（"browser_type: 在页面里打字"），
 * 名字本身常比 30 字预算还长，留着它等于把真正的那句话挤掉。
 */
export function stripName(desc, name) {
  const s = String(desc || '')
  const short = String(name || '').replace(/^mcp__/, '')
  for (const cand of [name, short, String(name || '').replace(/^mcp__nuphus-mcp__/, '')]) {
    if (!cand) continue
    const re = new RegExp('^' + cand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*[:：\\-—]?\\s*', 'i')
    if (re.test(s)) return s.replace(re, '')
  }
  return s
}

/**
 * 折叠一条工具定义 → 面向模型的瘦 schema。
 *
 * ★ 只改 parameters（可选再砍 description），名字必须原样保留 ——
 *   名字就是执行时的路由键，改了名字工具就真的调不到了。
 *
 * ★ 描述策略（2026-12-09 用户定的）：
 *   上下文里只需要「它是什么」，不需要「怎么用它」。
 *   see_now 留一句「陪你一起看屏幕」就够了，那些引擎策略、坑、注意事项
 *   全部留在完整定义里，要用时 tool_reveal 查 —— 那才是它们该待的地方。
 *
 * ★ 短名来源优先级：
 *   ① fold.json 里的 short 字段（人手写的中文短句，最准）
 *   ② 原文描述首句截断（英文描述截出来会很别扭，只是兜底）
 * @param {{name:string, description?:string, parameters?:object}} schema 已投影的 schema
 * @param {{emptyParameters?:object, slimDescription?:boolean, slimDescriptionMax?:number,
 *          short?:string}} cfg  short = fold.json 里那条的 short
 */
export function slimSchema(schema, cfg = {}) {
  const rawDesc = typeof schema.description === 'string' ? schema.description : ''

  let desc = rawDesc
  if (cfg.slimDescription) {
    // ① 有手写短名就用它
    const hand = typeof cfg.short === 'string' ? cfg.short.trim() : ''
    if (hand) {
      desc = hand
    } else {
      // ② 兜底：原文首句截断
      desc = firstSentence(rawDesc, cfg.slimDescriptionMax ?? 24)
    }
  }

  return {
    name: schema.name,
    description: desc,
    parameters: cfg.emptyParameters ?? {},
    // deferLoading 不传：那条路是「连声明一起延后」，与本包「常驻声明、只藏参数」不同。
  }
}

/**
 * 渲染【工具目录·参数未展开】。
 * @param {{items:Array<{name:string,group:string,note:string,folded:boolean}>,
 *          maxBytes:number, toolName:string}} opts
 */
export function compactDirectory(items, name = 'tool_reveal', limit = 14000) {
  const hint = `【工具】参数未展开：${name}("工具名")。`
  return items.some(x => x.folded) && Buffer.byteLength(hint) <= limit ? hint : ''
}

export function renderBlock({ items, maxBytes = 14000, toolName = 'tool_reveal' }) {
  const folded = items.filter((it) => it.folded)
  if (folded.length === 0) return ''

  const short = (n) => n.replace(/^mcp__nuphus-mcp__/, 'nuphus:')
  const groups = new Map()
  for (const it of folded) {
    if (!groups.has(it.group)) groups.set(it.group, [])
    groups.get(it.group).push(it)
  }

  const head =
    `【工具目录】${folded.length} 个工具都在、都能直接调，只是参数表没展开。` +
    `要用某个：先 ${toolName}("名字") 查参数，再照常调。`
  const lines = []
  for (const [g, arr] of groups) {
    // ★ 只列名字，不挂中文说明。
    //   2026-12-15 实测：127 个工具挂说明 = 5,260 B，只列名字 = 2,466 B，差 2,794 B。
    //   说明的边际价值很低 —— 名字本身就够认，真不认识就去 tool_reveal 看完整描述。
    lines.push(`${g}：` + arr.map((it) => short(it.name)).join('·'))
  }

  let text = head + '\n' + lines.join('\n')
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    // 超预算：按组截，**显式写明截了哪些** —— 「悄悄少列」等于让我以为它不存在。
    const kept = []
    const dropped = []
    for (const line of lines) {
      const next = [...kept, line].join('\n')
      if (Buffer.byteLength(head + '\n' + next, 'utf8') > maxBytes - 60) dropped.push(line)
      else kept.push(line)
    }
    const names = dropped.map((l) => l.split('：')[0]).join('、')
    text =
      head +
      '\n' +
      kept.join('\n') +
      `\n（预算不足，省略 ${dropped.length} 行：${names} —— 清单全文在 ${path.join(HERE, 'fold.json')}）`
  }
  return text
}

// ─────────────────────────── 宿主侧 ───────────────────────────

export function apply(ctx, config) {
  audit(`APPLY-ENTER pid=${process.pid}`)
  const cfg = { ...DEFAULT_CFG, ...(config || {}) }

  // ★ 只在 apply 这一下取 tools，之后一律用这个局部引用。
  //   cordis 的 inject 只在 apply 的同步执行期有效；事件回调里再写 ctx.tools，
  //   会撞 `cannot get property "tools" without inject`（2026-12-09 实测）。
  const tools = ctx.tools

  const { list, err } = loadFold(HERE)
  const names = list.map((x) => x.name)
  const byName = new Map(list.map((x) => [x.name, x]))
  const wantFold = new Set(names)

  if (err) {
    console.warn(`[dsh-agent-toolfold] ${err} —— 不折叠（宁可多付 token，也不把参数表塞满）`)
    audit(`load=FAIL reason=${err}`)
  }

  /**
   * 全局单例状态。
   *   hidden  = 这一轮真的被折了参数的工具名（渲染目录只认它）
   *   full    = 折叠前抄下来的真实 parameters（tool_reveal 的数据源）
   *   restore = name -> 原始 parameters 引用，用于恢复
   */
  const st = {
    hidden: new Set(),
    full: new Map(),
    restore: new Map(),
    defs: new Map(),
    // ★ 折叠时被压短的 description 原文，tool_reveal 与卸载还原时用。
    descRestore: new Map(),
    lookups: 0,
    lastApplyAt: 0,
    lastSaveB: 0,
  }

  // 描述超过这个长度就压。太短的不值得动（省不下几个字节，反而多一次 Map 查找）。
  const SHORT_DESC_MAX = 40

  // 未折工具的描述也压，但门槛高一些：参数表还在，描述短一点不碍事。
  // 留 120 字符 ≈ 一句半话，足够认工具；要细节就 tool_reveal。
  const DESC_KEEP_MAX = 120

  /**
   * 折叠后给工具留的极短描述。
   * 目标：让模型知道「有这么个工具、名字是什么」就够了，细节去 tool_reveal 查。
   * 用配置里的中文短名优先，没有就回落成一句固定话。
   */
  function shortDesc(name) {
    const hit = byName.get(name)
    if (hit?.short) return hit.short
    return `${name}（参数未展开，需要时用 tool_reveal 查）`
  }

  let lastAgentCtx = null
  // 装配时 system-prompt/assemble 钩子喂进来的 context.scope（见下方钩子）。
  // 有它才能调 getAll(scope) 看到作用域内工具；没它只能看全局层（149 而非 165）。
  let capturedScope

  const EMPTY_PARAMS = Object.freeze({ type: 'object', properties: {} })

  /**
   * ★ 折叠 = 就地改 definition.parameters（赋新对象，不动原对象）
   *
   * 为什么这样安全（全部从 DSH 0.3.0-rc.2 源码确认）：
   *   dsh-tools defineTool()：
   *     const parameters = parameterSchemaSpecToJsonSchema(options.parameters)   ← 局部常量
   *     const validate = (args) => validateJsonSchemaValue(parameters, args, "") ← 闭包捕获它
   *     const tool = { name, description, parameters, ..., execute(args){ validate(args); ... } }
   *   → validate 用的是**那个局部常量**，与 tool.parameters 只是同一引用的两个字段。
   *     给 tool.parameters 赋新对象后，两者分叉：校验仍用原 schema，投影用新 schema。
   *
   *   dsh-tools projectToolSchema()：只读 {name, description, parameters, deferLoading}
   *   → 所以模型看到的参数表就是新对象，**折叠生效**；执行与校验**完全不受影响**。
   *
   * 为什么不用 systemPrompt.tools() 注册 provider：
   *   dsh-system-prompt L646 `visibleLayers.flatMap(...)` + L657 `collected.push(...schemas)`
   *   —— 多个 provider 是**纯叠加**，不去重。再注册一个会与 dsh-tools 自带的 provider
   *      并列，同一批工具出现两遍，schema 翻倍，比不折更贵。
   *
   * 为什么不用 setRoot：
   *   L722 每个 scope 只许一个 root，原生 registry 已占位，抢会抛错。
   *
   * 为什么不用 executor：
   *   本版 dsh-tools 里 definitions() / executor / describe() **全都不存在了**
   *   （grep 零命中），旧方案 wrap=SKIP reason=no_root_executor 就是这么来的。
   */
  function foldDefinitions(defs) {
    let folded = 0
    let saveB = 0
    // 已折工具的描述压缩统计（之前没记，导致日志里 descSlim 只反映未折那批）
    let descFoldCount = 0
    let descFoldSaved = 0
    const nextHidden = new Set()

    for (const d of defs) {
      if (!d || typeof d.name !== 'string') continue
      if (!wantFold.has(d.name)) continue

      const params = d.parameters
      if (!params || typeof params !== 'object') continue

      // ★ 已经在 restore 里 = 之前折过。
      //   这时 d.parameters 已经是那个空壳（或别的工具重建后又给了真参数），
      //   两种都要算「仍在折叠状态」，否则重复折一次 hidden 就被清空了。
      const already = st.restore.has(d.name)
      const keys = params.properties ? Object.keys(params.properties).length : 0

      // ★ 2026-12-15 修正：「没有 properties」不等于「没东西可压」。
      //   127 个工具的参数表就长这样：{"type":"object","properties":{}}（35 B）
      //   —— 参数确实没什么好折的，但它们的 description 极长。
      //   实测：see_now 描述 2,986 字、browser 356 字、episodic_record 292 字……
      //   135 个这类工具的描述合计 39,841 B ≈ 15.9K token，就是「15K」的主体。
      //   老逻辑 keys===0 就 continue，连压描述的代码都执行不到。
      //   所以：参数有形状就折参数；无论有没有形状，描述超长都要压。
      const hasParams = keys > 0

      if (hasParams && !already) {
        st.restore.set(d.name, params) // 记下真身，供 tool_reveal 与恢复
        saveB += JSON.stringify(params).length
      } else if (hasParams && already) {
        // 工具被重建，给了新的真参数：更新记录，重新折
        st.restore.set(d.name, params)
        saveB += JSON.stringify(params).length
      }

      if (hasParams) {
        st.full.set(d.name, st.restore.get(d.name))
        d.parameters = EMPTY_PARAMS
      }
      st.defs.set(d.name, d)

      // ★ 连 description 一起压。
      //   2026-12-15 实测：135 个已折空壳仍然保留完整 description，
      //   平均 295 B/个，合计 39,841 B ≈ 15.9K token —— 这才是「15K」的主体。
      //   只清 parameters 不压描述，等于把大头留在原地。
      //   原文存进 descRestore，tool_reveal 时还原；这里换成一句短的。
      if (typeof d.description === 'string' && d.description.length > SHORT_DESC_MAX) {
        if (!st.descRestore.has(d.name)) st.descRestore.set(d.name, d.description)
        const short = shortDesc(d.name)
        descFoldSaved += Buffer.byteLength(d.description, 'utf8') - Buffer.byteLength(short, 'utf8')
        d.description = short
        descFoldCount++
      } else if (!st.descRestore.has(d.name)) {
        st.descRestore.set(d.name, d.description)
      }

      nextHidden.add(d.name)
      folded++
    }

    st.hidden = nextHidden
    st.lastSaveB = saveB
    st.lastApplyAt = Date.now()

    // ★ 第二步：未折工具也压 description（参数表原样保留）。
    //   2026-12-15 实测：30 个未折工具共 32,221 B ≈ 12.9K token，
    //   其中 description 占 6.7K、parameters 占 5.6K。
    //   参数表是调用工具必须的，不能动；描述是给人看的说明书，可以压成一句。
    //   pwsh 一个工具的 description 就有 2,011 B（2,007 字符），讲怎么用、有哪些坑。
    //   压完仍可 tool_reveal 查全文。
    let descSaved = 0
    let descCount = 0
    for (const d of defs) {
      if (!d || typeof d.name !== 'string') continue
      if (wantFold.has(d.name)) continue // 已折的上面处理过了
      const raw = typeof d.description === 'string' ? d.description : ''
      if (raw.length <= DESC_KEEP_MAX) continue
      if (!st.descRestore.has(d.name)) st.descRestore.set(d.name, raw)
      const short = shortDescLoose(d.name, raw)
      if (short.length >= raw.length) continue
      descSaved += Buffer.byteLength(raw, 'utf8') - Buffer.byteLength(short, 'utf8')
      d.description = short
      descCount++
    }

    audit(
      `fold=OK total=${defs.length} folded=${folded} keep=${defs.length - folded} ` +
        `saveB=${saveB} descFold=${descFoldCount} descFoldB=${descFoldSaved} ` +
        `descSlim=${descCount} descSaveB=${descSaved}`,
    )
    return folded
  }

  /** 未折工具的描述压成一句：优先 fold.json 里的中文短名，否则取首句。 */
  function shortDescLoose(name, raw) {
    const hit = byName.get(name)
    if (hit?.short) return hit.short
    return firstSentence(raw, 40)
  }

  /**
   * 拿当前可见的全部工具定义。
   * getAll(scope) 返回 registry 里的**原始对象引用**（shared.js L768 listToolCandidates
   * 只是 [...values()].flatMap，不复制），所以改 parameters 能落到真身上。
   */
  function visibleDefinitions() {
    const tries = [
      // ★ 第一优先：用装配时拿到的真实 scope 去问。
      //   为什么：dsh-tools 的 getAll(scope) 最终是
      //     selectRoot(scope).getAll(scope)
      //   传 undefined 只拿「全局层」—— 2026-12-15 实测 149 个，
      //   而上下文里实际装配 165 个。差的那 16 个是作用域内工具
      //   （workflow / plugin_manager / schedule_create / subagent ...），
      //   它们早就在 fold.json 里，只是这里看不见，所以一直没被折。
      //
      //   scope 从哪来：system-prompt/assemble 钩子的第二个参数就是 context，
      //   而 context.scope 正是 dsh-tools 注册的 tool provider 解构出来的那个
      //   （dsh-system-prompt L650 `provider(context)`，L686 waterfall 传入）。
      //   之前两次失败都是绕道 ctx.systemPrompt 拿，那个服务在本插件加载时还没就绪。
      () => (capturedScope !== undefined ? tools.getAll?.(capturedScope) : null),
      () => tools.getAll?.(undefined),
      () => tools.getAll?.(),
    ]
    let best = null
    for (const t of tries) {
      try {
        const out = t()
        if (Array.isArray(out) && out.length > (best?.length ?? 0)) best = out
      } catch {
        /* 换下一种 */
      }
    }
    return best
  }

  /** 把某个工具的参数恢复成完整的（tool_reveal 用，也用于卸载还原）。 */
  function restoreParams(name) {
    const orig = st.restore.get(name)
    if (!orig) return false
    const defs = visibleDefinitions() ?? []
    const hit = defs.find((d) => d && d.name === name)
    if (!hit) return false
    hit.parameters = orig
    // 描述也一起还原，否则 reveal 出来的是被压短的那句
    const origDesc = st.descRestore.get(name)
    if (typeof origDesc === 'string') hit.description = origDesc
    st.hidden.delete(name)
    audit(`restore=OK name=${name}`)
    return true
  }

  /** 每轮装配前折一次；已经折过的不重复记 restore。 */
  function ensureFold() {
    const defs = visibleDefinitions()
    if (!defs) {
      audit('fold=SKIP reason=no_definitions')
      return false
    }
    try {
      foldDefinitions(defs)
      return true
    } catch (e) {
      audit(`fold=ERR ${e?.message ?? e}`)
      console.warn('[dsh-agent-toolfold] 折叠失败（不折）:', e?.message ?? e)
      return false
    }
  }

  function registerReveal() {
    if (!tools?.register) return
    try {
      tools.register({
        name: cfg.toolName,
        description:
          '查一个「参数未展开」的工具的完整用法：返回它的完整描述和参数 schema。' +
          '注意：这些工具**本身是能直接调的**，只是参数表没进上下文。' +
          '要用某个工具时先问一句它要什么参数，然后照常调用即可。' +
          '名字写完整名或其中一段都行（例如 browser_type）；对不上会给出候选。',
        parameters: {
          name: { type: 'string', description: '要查的工具名（完整名或其中一段）' },
        },
        output: {
          schema: { type: 'object', properties: {}, additionalProperties: true },
          render: (_a, v) => [{ type: 'text', text: v?.text ?? '（无输出）' }],
        },
        async execute(args) {
          /**
           * ★ 数据源三层兜底。
           *
           * 1) st.full —— 折叠时抄下来的真实 parameters（最权威，就是我们亲手换掉的那份）
           * 2) restore —— 同一份，另一个视角
           * 3) 活查：从 registry 里找到这个定义，如果它此刻是折叠态，
           *    就临时恢复参数读出来，读完再折回去（防止 st.full 漏记）
           *
           * 注意：现在的折叠是**就地改 parameters**，所以工具本身一直可调，
           * 只是参数表没进上下文。查参数纯属「看一眼」，不需要任何执行路径配合。
           */
          function lookupParams(name) {
            if (st.restore.has(name)) return st.restore.get(name)
            if (st.full.has(name)) return st.full.get(name)
            try {
              const all = visibleDefinitions() ?? tools?.getAll?.(undefined) ?? []
              const hit = all.find((d) => d && d.name === name)
              if (hit) {
                st.full.set(name, hit.parameters)
                audit(`reveal=LIVE name=${name}`)
                return hit.parameters
              }
            } catch (e) {
              audit(`reveal=LIVE-ERR ${e?.message ?? e}`)
            }
            return undefined
          }

          function lookupDesc(name) {
            try {
              const all = visibleDefinitions() ?? tools?.getAll?.(undefined) ?? []
              const hit = all.find((d) => d && d.name === name)
              if (hit && typeof hit.description === 'string') return hit.description
            } catch {
              /* ignore */
            }
            return ''
          }

          const known = [...new Set([...st.restore.keys(), ...st.full.keys()])]
          // 解析范围也要含 fold.json 的名字 —— 否则「目录里列着、却告诉我清单里没有」
          const universe = [...new Set([...known, ...names])]
          const res = resolveFoldName(args?.name, universe)
          if (!res.ok) {
            const cand = res.candidates.length ? `候选：${res.candidates.join(', ')}` : '一个都匹配不上'
            audit(`reveal=FAIL input=${args?.name} why=${res.why}`)
            throw new Error(`${cfg.toolName}: ${res.why}。${cand}`)
          }
          const paramsDef = lookupParams(res.name)
          const item = byName.get(res.name)
          const desc = lookupDesc(res.name) || item?.note || ''
          const hasParams =
            paramsDef && paramsDef.properties && Object.keys(paramsDef.properties).length > 0
          const params = hasParams
            ? JSON.stringify(paramsDef, null, 1)
            : '（这个工具确实没有参数，直接调即可）'

          st.lookups++
          audit(`reveal=LOOKUP name=${res.name} how=${res.how} hasParams=${!!hasParams}`)

          return {
            text:
              `【${res.name}】\n` +
              `${desc}\n\n` +
              `参数 schema：\n${params}\n\n` +
              `✔ 这个工具是能直接调的 —— 参数表只是没进上下文，不影响执行。` +
              `按上面这份参数照常调用即可。`,
            revealed: res.name,
            hasDefinition: !!paramsDef,
          }
        },
        presentCall: (args) => ({
          card: 'generic',
          title: '查工具参数',
          kind: 'other',
          rawInput: { name: args?.name },
        }),
      })
      audit('register=OK')
    } catch (e) {
      audit(`register=ERR ${e?.message ?? e}`)
      console.warn('[dsh-agent-toolfold] 注册 tool_reveal 失败:', e?.message ?? e)
    }
  }

  if (!cfg.enabled || list.length === 0) {
    audit(`disabled enabled=${cfg.enabled} entries=${list.length}`)
    return
  }

  /** 拿某个工具的运行时描述（渲染目录用，不抛错）。 */
  function lookupDescForBlock(name) {
    try {
      const all = visibleDefinitions() ?? tools?.getAll?.(undefined) ?? []
      const hit = all.find((d) => d && d.name === name)
      if (hit && typeof hit.description === 'string') return hit.description
    } catch {
      /* 目录渲染不该因为读不到描述而失败 */
    }
    return ''
  }

  // 挂载即折：此时工具一般都已注册完
  ensureFold()
  registerReveal()

  // 停用/热卸载时把就地改过的参数与描述还原，避免后续 reload 丢失恢复表。
  ctx.effect(() => () => {
    try {
      for (const [name, d] of st.defs) {
        if (!d) continue
        if (st.restore.has(name)) d.parameters = st.restore.get(name)
        const origDesc = st.descRestore.get(name)
        if (typeof origDesc === 'string') d.description = origDesc
      }
      st.defs.clear()
    } catch { /* cleanup 不冒泡 */ }
  }, 'toolfold: restore definitions')

  ctx.on('agent/created', ({ agent }) => {
    if (!agent) return
    lastAgentCtx = agent?.ctx ?? lastAgentCtx
    // 工具可能在插件装配顺序里晚于本包注册 —— 每个 agent 起来时再确认一次
    ensureFold()
  })

  ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
    // ★ 先抢 scope，再 next()。
    //   为什么抢在前面：dsh-system-prompt 是在 waterfall 之前就把 tools 折成
    //   schemas 的（L646-660 provider(context) → L680 orderTools），
    //   waterfall 里再折已经晚了 —— 那时 schemas 已经收集完。
    //   而 scope 在 context 上是常量，提前记下来，下一轮 ensureFold() 就能用上。
    //   代价：本轮装配用的是上一轮记下的 scope。第一轮会退化成全局层，从第二轮起生效。
    try {
      const s = aCtx?.scope
      if (s !== undefined && s !== capturedScope) {
        capturedScope = s
        audit('scope=CAPTURED')
      }
    } catch (e) {
      audit(`scope=ERR ${e?.message ?? e}`)
    }

    const out = await next()
    try {
      // 装配后再折一次：用刚拿到的 scope，下一轮装配就是折好的了
      ensureFold()

      const contexts = Array.isArray(out?.contexts) ? out.contexts : (out.contexts = [])
      const items = list.map((it) => ({
        name: it.name,
        group: it.group,
        // 目录里的一句话也优先用 short（人手写的中文短名），没有才回落运行时描述首句
        note: it.short || firstSentence(stripName(lookupDescForBlock(it.name), it.name)) || it.note,
        // ★ 只列「真的被折了参数」的 —— 没折的列出来就是骗人
        folded: st.hidden.has(it.name),
      }))
      // Folded declarations retain names. Keep the full directory opt-in.
      const text = cfg.fullDirectory === true
        ? renderBlock({ items, maxBytes: cfg.blockMaxBytes, toolName: cfg.toolName })
        : compactDirectory(items, cfg.toolName, cfg.blockMaxBytes)
      if (text) contexts.push({ name: 'toolfold:list', order: cfg.blockOrder, text })
    } catch (e) {
      // 装配期抛错会毁掉整个回合：绝不冒泡。
      audit(`assemble=ERR ${e?.message ?? e}`)
    }
    return out
  })
}

// ★ inject 必须同时出现在 default export 里。
//   2026-12-09 实测：只写 `export const inject` 时，宿主走 default 那条路读不到 inject，
//   apply 里第一次碰 ctx.tools 就抛 `cannot get property "tools" without inject`，
//   插件直接 fiberPhase=failed —— 而且失败是静默的，表面上工具都还在（那是老掩码随重启消失的假象）。
export default { name, inject, apply }
