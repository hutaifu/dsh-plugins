// dsh-agent-toolfold —— VCP「工具折叠」在 DSH 里能落的那一半。
//
// ── VCP 那一层是什么 ──
//   VCP.md §5.6：三百多个工具不可能全塞进上下文，引力场按语境只注入「可能用得上」的，
//   其余的靠 {{VCPDynamicTools}} 那份**清单**待命（DynamicToolBridge 负责那份清单）。
//   一句话：**清单常驻，schema 按需。**
//
// ── DSH 这边缺哪一半 ──
//   dsh-tool-trim 已经用官方 ctx.tools.restrict() 把 27 个「512 个会话里 0 调用」的工具
//   从模型可见集合里摘掉了 —— 省 15,847 B ≈ 4,661 token/轮。
//   但摘掉之后**清单没留下**：我不知道 browser_type / vision_trace / schedule_edit 存在，
//   除非特意去翻 tool-index 技能。省了 token，也断了「知道有这东西」。
//
//   这个包补的就是那份清单，并加一个进来的门：tool_reveal。
//
// ── 三件事 ──
//   ① agent/created  → 先快照（拿描述），再 restrict（deny = 折叠名单），再注册 tool_reveal
//   ② system-prompt/assemble → 末尾注入【工具清单·未展开】（名字 · 一句话 · 怎么展开）
//   ③ tool_reveal(name) → dispose 旧掩码，用「少一个」的新掩码重打，校验它真的进视野了
//
// ── 边界（说清，免得当成 bug）──
//   ✗ 不自己决定「此刻该给哪些工具」。那是引力场，本包只提供**清单 + 手动展开**。
//   ✗ 不碰场景判断：展开是你自己的决定，不是插件的。
//   ✗ 不改 dsh-tool-trim。两个包同时装 = 两层掩码相交，**tool_reveal 会失效**
//     （deny 还在，展开也看不见）。装这个就要关那个，README 里写清了。
//   ✗ 清单坏掉 / restrict 不可用 → 不裁（宁可多付 token，不许把工具全藏了）。
//
// ── 一个诚实的限制 ──
//   assemble 那边要认「这是哪个 agent」才能用它的 revealed 集合。DSH 的 assembly 形状
//   没有文档保证，所以这里做多路探测；探测不到就按「一个都没展开」渲染清单 ——
//   那是**多列几行**，不会少列（少列才会让我以为某个工具不存在）。

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-agent-toolfold'
export const inject = ['tools']

// ★ 不 import @deepseek-ai/schemastery 与 @deepseek-ai/dsh-tools。
//   为什么：本包是 link 装进 profile 的，Node 会按**真实路径**（D:\dsh-workspace\...）解析
//   裸包名，那里没有 profile 的 node_modules，import 直接崩在加载阶段 —— 2026-11-23 实测
//   `Cannot find package '@deepseek-ai/schemastery' imported from D:\dsh-workspace\...`。
//   替代：Config 留空（cordis 会把 config 原样传进来，apply 里自己兜默认值），
//   工具描述直接用普通对象注册（dsh-hippocampus 也是这么注册的，宿主接受）。
export const Config = undefined

const DEFAULT_CFG = {
  enabled: true,
  blockOrder: 170,
  // 2026-11-23 实测：1400 B 装不下 27 条（浏览器一族就 20 条），被截掉「桌面」「定时」两行。
  // 2400 B 是实测够用的最低值；超了仍按组截并写明。
  blockMaxBytes: 20000,
  toolName: 'tool_reveal',
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const AUDIT_PATH = path.join(HERE, 'audit.log')

function audit(line) {
  try {
    fs.appendFileSync(AUDIT_PATH, `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    /* 审计失败不冒泡 */
  }
}

// ─────────────────────────── 纯函数（可单测） ───────────────────────────

/**
 * 读折叠清单。
 * 读不到 / 空 / 格式不对 → 返回空数组（= 不裁），并给出一句原因。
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
 * 渲染【工具清单·未展开】。
 * @param {{items:Array<{name:string,group:string,note:string,visible:boolean}>, revealed:Set<string>|string[],
 *          maxBytes:number, toolName:string}} opts
 */
export function renderBlock({ items, revealed, maxBytes = 1400, toolName = 'tool_reveal' }) {
  const rev = revealed instanceof Set ? revealed : new Set(revealed || [])
  const folded = items.filter((it) => it.visible && !rev.has(it.name))
  if (folded.length === 0) return ''

  const short = (n) => n.replace(/^mcp__nuphus-mcp__/, 'nuphus:')
  const groups = new Map()
  for (const it of folded) {
    if (!groups.has(it.group)) groups.set(it.group, [])
    groups.get(it.group).push(it)
  }

  const head =
    `【工具清单·未展开】${folded.length} 个工具此刻不在工具表里（省 schema），` +
    `名字和用途我照样知道。要用哪个就调 ${toolName}(name)，下一轮起它出现在工具表里。`
  const lines = []
  for (const [g, arr] of groups) {
    lines.push(`${g}：` + arr.map((it) => `${short(it.name)}（${it.note || '—'}）`).join(' · '))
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
    const names = dropped
      .map((l) => l.split('：')[0])
      .join('、')
    text =
      head +
      '\n' +
      kept.join('\n') +
      `\n（预算不足，省略 ${dropped.length} 行：${names} —— 清单全文在 ${path.join(HERE, 'fold.json')}）`
  }
  return text
}

// ─────────────────────────── 宿主侧 ───────────────────────────

function findAgent(assembly, aCtx) {
  const cands = [
    assembly?.agent,
    assembly?.ctx?.agent,
    assembly?.state?.agent,
    aCtx?.agent,
    aCtx?.scope?.agent,
    aCtx?.parent?.agent,
  ]
  for (const c of cands) {
    if (c && typeof c === 'object' && (c.id || c.session)) return c
  }
  return null
}

export function apply(ctx, config) {
  const cfg = { ...DEFAULT_CFG, ...(config || {}) }

  const { list, err } = loadFold(HERE)
  const names = list.map((x) => x.name)
  const byName = new Map(list.map((x) => [x.name, x]))

  if (err) {
    console.warn(`[dsh-agent-toolfold] ${err} —— 不折叠（宁可多付 token，也不把工具全藏了）`)
    audit(`load=FAIL reason=${err}`)
  }

  /** agentId → { agent, actx, snapshot:Map<name,desc>, revealed:Set, maskDispose, registered } */
  const states = new Map()
  const seenAgents = new WeakSet()

  function stateFor(agent) {
    const key = String(agent?.id || agent?.session?.id || 'anon')
    let st = states.get(key)
    if (!st) {
      st = { agent, actx: agent?.ctx, snapshot: new Map(), revealed: new Set(), maskDispose: null, registered: false }
      states.set(key, st)
    }
    return st
  }

  function snapshotOf(st) {
    try {
      const schemas = st.actx?.tools?.schemas?.(st.agent) ?? []
      for (const t of schemas) {
        if (t?.name && typeof t.description === 'string') st.snapshot.set(t.name, t.description)
      }
    } catch (e) {
      audit(`snapshot=ERR ${e?.message ?? e}`)
    }
  }

  function applyMask(st) {
    if (!st.actx?.tools?.restrict) {
      audit(`mask=SKIP agent=${st.agent?.id ?? '?'} reason=no_restrict`)
      return
    }
    const deny = names.filter((n) => !st.revealed.has(n))
    try {
      if (st.maskDispose) {
        st.maskDispose()
        st.maskDispose = null
      }
      if (deny.length === 0) {
        audit(`mask=EMPTY agent=${st.agent?.id ?? '?'}（全展开了，掩码已解除）`)
        return
      }
      st.maskDispose = st.actx.tools.restrict({ deny })
      const after = new Set((st.actx.tools.schemas?.(st.agent) ?? []).map((t) => t?.name))
      const leaked = deny.filter((n) => after.has(n))
      audit(
        `mask=OK agent=${st.agent?.id ?? '?'} deny=${deny.length} visible=${after.size}` +
          (leaked.length ? ` LEAK=${leaked.join(',')}` : ''),
      )
    } catch (e) {
      audit(`mask=ERR agent=${st.agent?.id ?? '?'} ${e?.message ?? e}`)
      console.warn('[dsh-agent-toolfold] restrict 失败（不裁）:', e?.message ?? e)
    }
  }

  function registerReveal(st) {
    if (st.registered || !st.actx?.tools?.register) return
    st.registered = true
    try {
      st.actx.tools.register({
        name: cfg.toolName,
          description:
            '把提示末尾【工具清单·未展开】里的某个工具展开：它下一步会出现在工具表里。' +
            '清单里的工具此刻是真拿不到，不是藏起来逗你。' +
            '名字写完整名或其中一段都行（例如 browser_type）；对不上会报错并给出候选。',
          parameters: {
            name: { type: 'string', description: '要展开的工具名（完整名或其中一段）' },
          },
          output: {
            schema: { type: 'object', properties: {}, additionalProperties: true },
            render: (_a, v) => [{ type: 'text', text: v?.text ?? '（无输出）' }],
          },
          async execute(args) {
            const res = resolveFoldName(args?.name, names)
            if (!res.ok) {
              const cand = res.candidates.length ? `候选：${res.candidates.join(', ')}` : '清单里一个都匹配不上'
              audit(`reveal=FAIL input=${args?.name} why=${res.why}`)
              throw new Error(`${cfg.toolName}: ${res.why}。${cand}。清单全文：${path.join(HERE, 'fold.json')}`)
            }
            const item = byName.get(res.name)
            if (st.revealed.has(res.name)) {
              return { text: `${res.name} 早就展开了。`, revealed: res.name, already: true }
            }
            st.revealed.add(res.name)
            applyMask(st)

            let visibleNow = false
            try {
              visibleNow = (st.actx.tools.schemas?.(st.agent) ?? []).some((t) => t?.name === res.name)
            } catch {
              /* 读不到就说读不到，见下 */
            }
            const left = names.filter((n) => !st.revealed.has(n)).length
            audit(`reveal=OK name=${res.name} how=${res.how} visible=${visibleNow} left=${left}`)

            if (!visibleNow) {
              // 不撒谎：掩码改了但它没进视野（比如另有插件也在裁）。
              return {
                text:
                  `${res.name} 已从本包清单里划掉（${item.note || '—'}），但它**还没进工具表**。` +
                  `常见原因：另有插件（如 dsh-tool-trim）也在裁同一批工具，两层掩码相交。` +
                  `当前还剩 ${left} 个折叠。`,
                revealed: res.name,
                visibleNow,
                remaining: left,
              }
            }
            const shortName = res.name.replace(/^mcp__nuphus-mcp__/, 'nuphus:')
            return {
              text: `已展开 ${shortName}（${item.note || '—'}）。下一步的请求里它就在工具表了，还剩 ${left} 个折叠。`,
              revealed: res.name,
              visibleNow,
              remaining: left,
            }
          },
          presentCall: (args) => ({
            card: 'generic',
            title: '展开工具',
            kind: 'other',
            rawInput: { name: args?.name },
          }),
      })
    } catch (e) {
      audit(`register=ERR ${e?.message ?? e}`)
      console.warn('[dsh-agent-toolfold] 注册 tool_reveal 失败:', e?.message ?? e)
    }
  }

  if (cfg.enabled && list.length) {
    ctx.on('agent/created', ({ agent }) => {
      if (!agent || seenAgents.has(agent)) return
      seenAgents.add(agent)
      const st = stateFor(agent)
      snapshotOf(st)
      applyMask(st)
      registerReveal(st)
    })
  }

  ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
    const out = await next()
    if (!cfg.enabled || list.length === 0) return out
    try {
      const agent = findAgent(assembly, aCtx)
      const st = agent ? states.get(String(agent.id || agent.session?.id || 'anon')) : null
      const contexts = Array.isArray(out?.contexts) ? out.contexts : (out.contexts = [])

      const items = list.map((it) => ({
        name: it.name,
        group: it.group,
        note: firstSentence(stripName(st?.snapshot.get(it.name) || '', it.name)) || it.note,
        // 只列「这个 scope 本来有」的；不在 scope 里的列了也是骗人
        visible: st ? st.snapshot.has(it.name) : true,
      }))
      const text = renderBlock({
        items,
        revealed: st?.revealed ?? [],
        maxBytes: cfg.blockMaxBytes,
        toolName: cfg.toolName,
      })
      if (text) contexts.push({ name: 'toolfold:list', order: cfg.blockOrder, text })
    } catch (e) {
      // 装配期抛错会毁掉整个回合：绝不冒泡。
      audit(`assemble=ERR ${e?.message ?? e}`)
    }
    return out
  })
}

export default { name, apply }