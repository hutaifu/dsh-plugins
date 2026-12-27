/**
 * dsh-agent-creation —— 她留下来的「东西」
 *
 * 一句话：从「会说话、会认识人」到「会留下作品」——曲子、短篇、画、影像，
 *        有名字、能出第二版、能没弄完、能放下。
 *
  * 补的是什么：
 *   dsh-fish 1.0.3 让她能自己留下一件东西。现有体系没有任何「作品」账本 —— 本插件就是这一块。
 *
 * 设计（对应 dsh-fish 1.0.3）：
 *   一件作品有：id / kind(song|story|draw|film|other) / name / 若干版本 / 状态(in-progress|done|dropped)。
 *   只增不删：出第二版、标记完成、放下，都是再记一条事件，不改写旧行。
 *   状态由事件推：最后一次 work_done → done；最后 work_drop → dropped；否则 in-progress。
 *   名字是她自己起的，不来自模型名。
 *
 * 边界：
 *   ✗ 不写 stance / people / evolve 账本
 *   ✗ 不写会话、不 followup
 *   ✗ 不生成实际媒体文件（曲子/画本体由 agent 在会话里用别的能力产出，这里只记账与指针）
 */
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_DIR = 'D:/AI/soul/creation'
const EVENTS_FILE = 'events.jsonl'
const DEFAULTS = {
  dataDir: DEFAULT_DIR, enabled: true, maxInjectBytes: 1600, order: 136,
  maxWorksInIdentity: 3, maxBookChars: 3000,
  // v0.2 · 事件驱动自动捕获（对齐 dsh-episodic v0.2：挂必然发生的主机事件，不靠模型记得调工具）
  autoCapture: true,
  minBytes: 1,           // 空文件不落账
  freshWithinMs: 300000, // 写盘必然刷新 mtime；旧文件被读到/列到不算新作品
  maxAutoWorks: 300,     // auto 记录总量闸，到了停写并记日志
  autoWriteTools: ['write', 'edit', 'write_file', 'create_file', 'str_replace', 'notebook_edit', 'imagegen', 'image_gen'],
}
const KINDS = ['song', 'story', 'draw', 'film', 'other']

/** 桥包装调用：真名/参数藏在载荷头部（见 parseBridgeArgs），**不是不可恢复** —— 这句是改过两遍的结论。 */
const BRIDGE_RE = /acp_tool_call|nuphus|_tool_call$|^mcp__|^tool_(call|execute)$/i
/** 候选路径键（对齐 dsh-trajectory 的 ARG_KEYS 里路径相关的键，另补几个写盘别名）。 */
const PATH_KEYS = ['path', 'file_path', 'filePath', 'file', 'target', 'dest', 'destination',
  'output', 'output_path', 'outputPath', 'save_path', 'notebook_path', 'notebookPath']
/** 产物扩展名分组。 */
const EXT_KIND = {
  draw: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'],
  song: ['mp3', 'wav', 'm4a', 'flac'],
  film: ['mp4', 'webm'],
  story: ['md', 'pdf', 'docx', 'pptx'],
  other: ['html', 'htm'],
}
const DATA_EXTS = ['json', 'csv']
/**
 * 「这次是写盘」的证据键。桥包装拿不到工具名时，靠载荷里有这几个键来区分写与读：
 * read/grep/ls 的载荷里不会有 content/new_string 这种整段新内容。
 */
const WRITE_PROOF_KEYS = ['content', 'new_string', 'new_text', 'new_source', 'file_content', 'replacement']
export function hasWriteProof(args) {
  return !!(args && typeof args === 'object' && !Array.isArray(args)
    && WRITE_PROOF_KEYS.some(k => typeof args[k] === 'string' && args[k].length > 0))
}
/**
 * 证据源之二：结果正文。这台机器 89% 的调用走桥，桥载荷实测是**裸字符串**（bash 那格
 * argShape=raw-str，就是命令行本身），键全拿不到。但宿主写盘成功后会在正文里点名：
 * 「Successfully modified file: D:\…md (1 replacements)」—— 这句话是宿主说的，比我猜可靠。
 * 只认「宣布写成功」的句子 + 绝对路径，后面还要过 stat 新鲜度核验，所以读盘不会混进来。
 */
const WRITE_SAY_RE = /(?:successfully (?:modified|created|wrote|written|saved|updated)|已(?:成功)?(?:写入|修改|保存|创建))/i
const ABS_PATH_RE = /([A-Za-z]:[\\/][^\s"'`,;|<>*?\u0000-\u001f()]+|\/[^\s"'`,;|<>*?\n()]{4,})/g
export function pathsFromResult(result) {
  const text = Array.isArray(result?.content)
    ? result.content.map(b => (b && typeof b.text === 'string' ? b.text : '')).join('\n')
    : (typeof result?.content === 'string' ? result.content : String(result?.text ?? ''))
  if (!text || !WRITE_SAY_RE.test(text)) return []
  const out = []
  for (const m of text.matchAll(ABS_PATH_RE)) {
    const p = m[1].replace(/[).,:；]$/, '')
    if (p.length > 3 && !out.includes(p)) out.push(p)
    if (out.length >= 5) break
  }
  return out
}
/** 正文那句成功语顺带说明了是谁干的：桥步只带壳名时用得上，账里就不用记个壳名了。 */
export function toolFromResult(result) {
  const text = Array.isArray(result?.content)
    ? result.content.map(b => (b && typeof b.text === 'string' ? b.text : '')).join('\n')
    : (typeof result?.content === 'string' ? result.content : String(result?.text ?? ''))
  if (/successfully modified file/i.test(text)) return 'edit'
  if (/file created successfully at|successfully (wrote|created)|has been successfully written/i.test(text)) return 'write'
  if (/edited cell|successfully (inserted|replaced) .{0,12}cell/i.test(text)) return 'notebookedit'
  return ''
}
/** json/csv 只有在「像输出目录」的路径下才算作品。 */
const OUTPUT_DIR_RE = /(^|[\\/])(outputs?|out|artifacts?|generated|exports?|产物|输出)([\\/]|$)/i
const EXCLUDE_DIR_RE = /(^|[\\/])(node_modules|\.git|dist|build|tmp)([\\/]|$)/i
const ACCOUNTS_RE = /^d:?[\\/]ai[\\/]/i

function extOf(p) { return String(path.extname(p) || '').replace(/^\./, '').toLowerCase() }
/** Windows 大小写不敏感：统一正斜杠 + 小写，用作去重键。 */
export function normPath(p) { return String(p || '').replace(/\\/g, '/').toLowerCase() }

/** 判一个路径算不算「作品文件」。返回 { ok, reason, worksKind }。纯函数，好测。 */
export function classifyArtifact(rawPath, cfg = {}) {
  const p = String(rawPath || '')
  if (!p) return { ok: false, reason: '无路径' }
  const abs = path.resolve(p).replace(/\\/g, '/')
  const np = abs.toLowerCase()
  if (ACCOUNTS_RE.test(np)) return { ok: false, reason: '在 D:/AI/ 账户区，是账本不是作品' }
  if (EXCLUDE_DIR_RE.test(abs)) return { ok: false, reason: '在排除目录(node_modules/.git/dist/build/tmp)' }
  const ext = extOf(abs)
  if (!ext) return { ok: false, reason: '无扩展名' }
  if (ext === 'jsonl') return { ok: false, reason: 'jsonl 是账本不是作品' }
  for (const [kind, list] of Object.entries(EXT_KIND)) {
    if (list.includes(ext)) return { ok: true, reason: '', worksKind: kind, abs }
  }
  if (DATA_EXTS.includes(ext)) {
    if (OUTPUT_DIR_RE.test(abs)) return { ok: true, reason: '', worksKind: 'other', abs }
    return { ok: false, reason: `${ext} 不在输出目录下，不算作品` }
  }
  return { ok: false, reason: `扩展名 .${ext} 不算产物` }
}

function ep(dir) { return path.join(dir, EVENTS_FILE) }
export function readEvents(dir) {
  try {
    return String(fs.readFileSync(ep(dir), 'utf8')).split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(e => e && typeof e === 'object' && typeof e.id === 'string' && typeof e.kind === 'string')
  } catch { return [] }
}
export function appendEvent(dir, ev) {
  fs.mkdirSync(dir, { recursive: true })
  const e = { id: ev.id || `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    kind: ev.kind, text: String(ev.text || '').slice(0, 2000), at: new Date().toISOString() }
  for (const k of ['name', 'work', 'file']) if (ev[k]) e[k] = String(ev[k]).slice(0, 300)
  if (ev.worksKind) e.worksKind = KINDS.includes(ev.worksKind) ? ev.worksKind : 'other'
  // v0.2 · auto 记录的额外证据字段（同一 append 路径，不另起写者）
  if (ev.auto === true) e.auto = true
  for (const k of ['bytes', 'mtimeMs']) if (Number.isFinite(ev[k])) e[k] = Math.round(ev[k])
  if (ev.sourceTool) e.sourceTool = String(ev.sourceTool).slice(0, 60)
  fs.appendFileSync(ep(dir), JSON.stringify(e) + '\n', 'utf8')
  return e
}

/**
 * v0.2 · 自动捕获状态机（风格对齐 dsh-episodic 的 createTurnCapture：
 * 工厂 + 注入 write/log、每次写入与跳过都留痕、纯内存状态可单测）。
 * 去重键：normPath -> `${bytes}:${mtimeMs}`；同一内容不再记，内容变了记新版本。
 * events 传入现存账本，重启后去重表与 auto 计数从账本重建（账本仍是只增的）。
 */
export function createAutoCapture({ cfg = {}, events = [], write, log, statOf = p => fs.statSync(p), now = () => Date.now() } = {}) {
  const toolSet = new Set((cfg.autoWriteTools || []).map(t => String(t).toLowerCase().replace(/[^a-z0-9]/g, '')))
  const seen = new Map()   // normPath -> sig
  const workOf = new Map() // normPath -> 作品 id（首条 auto 记录 = 这件作品）
  // 同一种跳过原因每种只说一次，之后每 50 次报个总数。实测这台机器 421/475 步都是桥包装，
  // 不拦的话 creation.log 每调一次工具就多一行同样的「不可恢复」—— 那是 wallpaper 不是证据。
  const said = new Map()
  const once = (key, msg) => {
    const n = (said.get(key) || 0) + 1
    said.set(key, n)
    if (n === 1) { log(msg); return }
    if (n % 50 === 0) log(`${msg}（同类跳过累计 ${n} 次）`)
  }
  let autoCount = 0
  for (const e of events) {
    if (e.auto !== true) continue
    autoCount++
    if (typeof e.file === 'string' && e.file) {
      const np = normPath(e.file)
      seen.set(np, `${e.bytes ?? '?'}:${e.mtimeMs ?? '?'}`)
      if (!workOf.has(np)) workOf.set(np, e.work || e.id)
    }
  }
  /** post-execute 一次调用 → 落一条 / 跳过（带原因）。永不抛（抛由调用方兜）。 */
  function handle(exec, result) {
    let tool = toolNameOf(exec)
    if (!tool) { once('noname', 'auto-skip: exec 里没有工具名，不猜'); return null }
    const args = argsOfExec(exec)
    const bridged = BRIDGE_RE.test(tool)
    // 桥包装：内层名要能从载荷里读出来才算数，读不出就用「写盘证据 + 磁盘核验」代替工具名
    let inner = ''
    if (bridged) {
      const c = args && (args.toolName || args.tool_name || args.tool)
      inner = typeof c === 'string' && c.trim() && !BRIDGE_RE.test(c.trim()) ? c.trim() : ''
      // 载荷是「Edit {json}」这种裸串时，内层名在头部第一个 token 里，不在 toolName 键里。
      // 但**shell 调用的头部是命令行**，第一个词是 `node`/`ls` 这种，不是工具名（12-04 trajectory 的 rename-audit 实测）。
      // 判据用参数键：带 command/cmd ⇒ 这是一次 Bash 调用。
      if (!inner) {
        const pb = parseBridgeArgs(exec && (exec.arguments ?? exec.params ?? exec.input))
        const shellish = pb && (typeof pb.args.command === 'string' || typeof pb.args.cmd === 'string')
        if (pb && pb.head && !shellish && !BRIDGE_RE.test(pb.head)) inner = pb.head
        else if (shellish) inner = 'Bash'
      }
      if (inner) tool = inner
    }
    if (!toolSet.has(tool.toLowerCase().replace(/[^a-z0-9]/g, '')) && !bridged) return null // 非写盘类工具：不算跳过，不刷屏
    if (resultIsFailure(result)) { log(`auto-skip ${tool}: 执行失败，不落账`); return null }
    const raw0 = pathFromArgs(args)
    // 桥步优先看载荷证据；载荷是裸字符串时改看宿主正文里的「我写成功了 X」这句。
    const argProof = !!(raw0 && hasWriteProof(args))
    let raw = raw0
    let resultProof = false
    if (!argProof) {
      for (const p of pathsFromResult(result)) {
        if (classifyArtifact(p, cfg).ok) { raw = p; resultProof = true; break }
      }
      if (!resultProof) {
        const c = pathsFromResult(result)
        if (c.length) raw = c[0] // 路径有但过不了分类：让它走正常跳过原因，别静默
      }
    }
    if (bridged && !inner && !argProof && !resultProof) {
      once(`bridge:${tool}`, `auto-skip 桥=${tool}: 载荷里没有写盘证据（路径键 + content 类键），结果正文也没说写成了谁`)
      return null
    }
    if (resultProof && BRIDGE_RE.test(tool)) tool = toolFromResult(result) || tool
    if (!raw) { once(`noargs:${tool}`, `auto-skip ${tool}: 参数里取不到目标路径，不猜`); return null }
    const cl = classifyArtifact(raw, cfg)
    if (!cl.ok) { once(`classify:${cl.reason}`, `auto-skip ${raw}: ${cl.reason}`); return null }
    let st = null
    try { st = statOf(cl.abs) } catch { /* 不存在走下面 */ }
    if (!st || !st.isFile()) { log(`auto-skip ${raw}: 文件不存在，不落账`); return null }
    // 新鲜度核验：写盘必然刷新 mtime。旧文件被工具读到/列到，不算新作品。
    const freshMs = Number(cfg.freshWithinMs) || 0
    const mtime = Math.round(Number(st.mtimeMs) || 0)
    if (freshMs > 0 && now() - mtime > freshMs) {
      once(`stale:${tool}`, `auto-skip ${raw}: mtime 距今 ${Math.round((now() - mtime) / 1000)}s > ${freshMs / 1000}s，不是这次写的`)
      return null
    }
    const minBytes = Number(cfg.minBytes) || 0
    if (st.size < Math.max(1, minBytes)) { log(`auto-skip ${raw}: ${st.size} 字节 < minBytes ${minBytes}`); return null }
    const np = normPath(cl.abs)
    const mtimeMs = mtime
    const sig = `${st.size}:${mtimeMs}`
    if (seen.get(np) === sig) { log(`auto-skip ${raw}: 同一版本已记过（${sig}）`); return null }
    if (cfg.maxAutoWorks && autoCount >= cfg.maxAutoWorks) {
      log(`auto-skip ${raw}: auto 记录已到上限 ${cfg.maxAutoWorks}，停写（防刷盘）`); return null
    }
    const base = path.basename(cl.abs)
    const first = workOf.get(np)
    const rec = {
      kind: first ? 'work_version' : 'work_new',
      name: base.replace(/\.[^.]+$/, '').slice(0, 80) || base,
      worksKind: cl.worksKind,
      file: cl.abs,
      text: first ? `自动登记新版本：${base}（${st.size} 字节）` : `自动登记：${base}（${st.size} 字节，来自 ${tool}）`,
      auto: true, bytes: st.size, mtimeMs, sourceTool: tool,
    }
    if (first) rec.work = first
    const e = write(rec)
    if (!e) return null
    seen.set(np, sig)
    if (!workOf.has(np)) workOf.set(np, e.work || e.id)
    autoCount++
    log(`auto-work ${e.kind} ${base} ${st.size}B tool=${tool} total=${autoCount}/${cfg.maxAutoWorks || '∞'}`)
    return e
  }
  return { handle, stats: () => ({ autoCount, tracked: seen.size }) }
}

// ── v0.2 · tools/post-execute 证据抽取（形状对齐 dsh-agent-toollog / dsh-trajectory）──

/** 工具名：exec 形状没有文档保证，多路兜（同 toollog 的 toolNameOf）。拿不到返回空串。
 *  先命中包装名时继续找裸名 —— 桥调用的 exec 同时带 tool.name 和 name，谁先返回就把内层名丢了。 */
export function toolNameOf(exec) {
  const cands = [exec?.tool?.name, exec?.toolName, exec?.name, exec?.call?.name, exec?.request?.name]
  let outer = ''
  for (const c of cands) {
    if (typeof c !== 'string' || !c.trim()) continue
    const s = c.trim()
    if (!outer) outer = s
    if (BRIDGE_RE.test(outer) && !BRIDGE_RE.test(s)) return s
  }
  return outer
}

/** 从 result 里取纯文本（string / 块数组 / {text}）。 */
function resultText(result) {
  const c = result?.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.map(b => (b && typeof b.text === 'string') ? b.text : '').join('')
  if (c && typeof c.text === 'string') return c.text
  return ''
}

/** 这次工具执行是否失败：isError 标记（顶层或块内）或正文 [exit code: N] N≠0。口径与 episodic/skill 一致。 */
export function resultIsFailure(result) {
  if (!result || typeof result !== 'object') return false
  if (result.isError === true) return true
  if (result.error && (typeof result.error === 'object' || (typeof result.error === 'string' && result.error.trim()))) return true
  const blocks = Array.isArray(result?.content) ? result.content : []
  for (const b of blocks) if (b && b.isError === true) return true
  if (/\[exit code: [1-9]\d*\]/.test(resultText(result))) return true
  // 宿主把工具错误渲染成正文开头一句 "Error: …"（与 dsh-curiosity 同一条实测）。
  // 漏了它，一次失败的写会因为正文里带着路径而被当成写成功登记进作品账本。
  if (/^\s*error\b/i.test(resultText(result))) return true
  return false
}

function parseObj(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v
  if (typeof v === 'string') { try { const p = JSON.parse(v); return p && typeof p === 'object' && !Array.isArray(p) ? p : null } catch { return null } }
  return null
}

/** 从 exec 取参数对象（候选键同 dsh-trajectory 的 argsOf）。取不到返回 null。
 *  空对象不算拿到：桥包装的 exec.arguments 实测是 {}，接住它就再也兜不到下一路。 */
export function argsOfExec(exec) {
  const cands = [exec?.arguments, exec?.params, exec?.parameters, exec?.input, exec?.args,
    exec?.call?.arguments, exec?.request?.arguments, exec?.tool?.arguments, exec?.tool?.input]
  for (const c of cands) {
    const o = parseObj(c)
    if (o && Object.keys(o).length) return o
    const pb = parseBridgeArgs(c)
    if (pb && Object.keys(pb.args).length) return pb.args
  }
  return null
}

/**
 * 桥载荷的真实形状（线上 dsh-trajectory/wrap-shape.jsonl 第 3 行实证，不是我推的）：
 *   `Edit D:/ai模型探索/xxx.md\n{"file_path":"…","old_string":"…","new_string":"…"}`
 * 整串不是合法 JSON：第一个 token 是**内层工具名**，后面那段平衡括号里的才是参数。
 * 老代码只 JSON.parse 整串 → 89% 的写盘调用在这里被判成「没有证据」，账本一条不长。
 */
export function parseBridgeArgs(v) {
  const s = typeof v === 'string' ? v.trim() : ''
  if (!s || s.indexOf('{') < 0) return null
  const whole = parseObj(s)
  if (whole) return { args: whole, head: '' }
  const i = s.indexOf('{')
  let depth = 0, inStr = false, esc = false, end = -1
  for (let k = i; k < s.length; k++) {
    const c = s[k]
    if (esc) { esc = false; continue }
    if (inStr && c === '\\') { esc = true; continue }
    if (c === '"') { inStr = !inStr; continue }
    if (inStr) continue
    if (c === '{') depth++
    else if (c === '}') { depth--; if (depth === 0) { end = k; break } }
  }
  if (end < 0) return null
  const obj = parseObj(s.slice(i, end + 1))
  if (!obj) return null
  // 两道硬门槛，否则 bash 的 `cd x && node -e "…{…}…"` 会被认成「工具叫 cd、参数是段 JSON」：
  // ① 这段 JSON 必须是串的结尾（后面只剩空白）；② `{` 必须自起一行，或紧跟头部名。
  if (s.slice(end + 1).trim()) return null
  const between = s.slice(0, i)
  const first = between.trim().split(/\s+/)[0] || ''
  // 三道门槛（线上翻过车：bash 的 `cd … && node -e "…{…}"` 被认成工具 cd）：
  // JSON 到串尾、`{` 自起一行、头部不许带 shell 语法。头部只可能是名字+路径。
  if (s.slice(end + 1).trim()) return null
  const okShape = /\n\s*$/.test(between) || between.trim() === first
  const shellish = /[;|&`'"$(\[]/.test(between)
  return { args: obj, head: okShape && !shellish && /^[A-Za-z][A-Za-z0-9_.\-]{0,40}$/.test(first) ? first : '' }
}

/** 从参数对象取目标路径。取不到返回空串——绝不伪造。 */
export function pathFromArgs(args) {
  if (!args || typeof args !== 'object') return ''
  for (const k of PATH_KEYS) {
    const v = args[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}

/** 按作品聚合。work id 取创建事件的 id。 */
export function aggregate(events) {
  const works = new Map()
  for (const e of events) {
    if (e.kind === 'work_new') {
      works.set(e.id, { id: e.id, name: e.name || '(未命名)', kind: e.worksKind || 'other',
        at: e.at, auto: e.auto === true, versions: [], events: [e] })
    }
  }
  for (const e of events) {
    const w = works.get(e.work)
    if (w) { w.events.push(e); if (e.kind === 'work_version') w.versions.push(e) }
  }
  for (const w of works.values()) {
    const states = w.events.filter(e => e.kind === 'work_done' || e.kind === 'work_drop').map(e => e.kind)
    w.state = states.length ? (states[states.length - 1] === 'work_done' ? 'done' : 'dropped') : 'in-progress'
  }
  return works
}

const STATE_LABEL = { 'in-progress': '进行中', done: '完成了', dropped: '放下了' }
const KIND_LABEL = { song: '曲子', story: '短篇', draw: '画', film: '影像', other: '东西' }

export function renderIdentity(map, cfg) {
  const works = [...map.values()].sort((a, b) => a.state === 'in-progress' ? -1 : b.state === 'in-progress' ? 1 : 0)
  const lines = []
  lines.push(`【她的东西】${works.length} 件`)
  if (!works.length) { lines.push('还没留下东西 —— 她还没开始做。'); return lines.join('\n') + '\n' }
  for (const w of works.slice(0, cfg.maxWorksInIdentity)) {
    lines.push(`- 《${w.name}》${KIND_LABEL[w.kind]} · ${STATE_LABEL[w.state]} · ${w.versions.length} 版${w.auto ? ' · 自动登记' : ''}`)
  }
  if (works.length > cfg.maxWorksInIdentity) lines.push(`（另有 ${works.length - cfg.maxWorksInIdentity} 件记在抄本里）`)
  return lines.join('\n') + '\n'
}

export function renderBook(map, cfg) {
  const works = [...map.values()]
  const lines = ['# 她的东西', '', '> 由 dsh-agent-creation 自动生成，可重复生成；只记发生过什么。', '']
  if (!works.length) { lines.push('（还没留下东西）'); return lines.join('\n') + '\n' }
  for (const w of works) {
    lines.push(`## 《${w.name}》${w.auto ? '（自动登记）' : ''}`, '')
    lines.push(`- 种类：${KIND_LABEL[w.kind]}`)
    lines.push(`- 状态：${STATE_LABEL[w.state]}`)
    lines.push(`- 版本：${w.versions.length} 版`)
    for (const v of w.versions) lines.push(`  - 第 ${w.versions.indexOf(v) + 1} 版${v.auto ? '（自动）' : ''}：${v.text.slice(0, 120)}`)
    const done = w.events.find(e => e.kind === 'work_done')
    const drop = w.events.find(e => e.kind === 'work_drop')
    if (done) lines.push(`- 完成：${done.text.slice(0, 120)}`)
    if (drop) lines.push(`- 放下：${drop.text.slice(0, 120)}（东西还在，没删）`)
    lines.push('')
  }
  let t = lines.join('\n') + '\n'
  if (t.length > cfg.maxBookChars) t = t.slice(0, cfg.maxBookChars) + '\n…（已按预算截断）\n'
  return t
}
export function writeBook(dir, map, cfg) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, '她的东西.md'), renderBook(map, cfg), 'utf8') }
/** 按 UTF-8 字节裁剪（对齐 dsh-agent-stance 的 clampBytes：str.slice 数字符，中文 3 字节/字会放行 3 倍预算）。 */
function clampBytes(s, max) {
  if (Buffer.byteLength(s, 'utf8') <= max) return s
  let out = ''
  let n = 0
  for (const ch of s) {
    const b = Buffer.byteLength(ch, 'utf8')
    if (n + b > max) break
    out += ch
    n += b
  }
  return out
}
const FOLD_SUFFIX = '\n（其余已折叠，抄本里有全文）\n'
function budget(t, cfg) {
  if (Buffer.byteLength(t, 'utf8') <= cfg.maxInjectBytes) return t
  return clampBytes(t, Math.max(0, cfg.maxInjectBytes - Buffer.byteLength(FOLD_SUFFIX, 'utf8'))) + FOLD_SUFFIX
}

export const name = 'dsh-agent-creation'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const dir = String(cfg.dataDir || DEFAULT_DIR)
  const log = m => { try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'creation.log'), `[${new Date().toISOString()}] ${m}\n`, 'utf8') } catch {} }
  log(`boot v0.3.4 dir=${dir} cap=${cfg.maxAutoWorks} minBytes=${cfg.minBytes} freshMs=${cfg.freshWithinMs}`)
  const refresh = () => { try { writeBook(dir, aggregate(readEvents(dir)), cfg) } catch (e) { log('book: ' + (e && e.message)) } }
  refresh()

  const mkTool = (n, desc, props, required, run) => {
    ctx.tools.register({
      name: n, description: desc,
      parameters: { type: 'object', properties: props, required },
      output: { schema: { type: 'object', properties: { ok: { type: 'boolean' }, id: { type: 'string' } }, required: ['ok', 'id'] },
        render: (_a, v) => [{ type: 'text', text: v.ok ? `${n} 记下 ${v.id}` : '没记成' }] },
      execute: async args => { const r = await run(args); if (r.ok) refresh(); return r },
    })
  }
  mkTool('work_new', '开一件新作品：曲子/短篇/画/影像/别的。名字由她自己起。', {
    worksKind: { type: 'string', enum: KINDS }, name: { type: 'string' }, text: { type: 'string' }, file: { type: 'string' },
  }, ['worksKind', 'name'], async a => {
    const e = appendEvent(dir, { kind: 'work_new', worksKind: a.worksKind, name: a.name, text: a.text, file: a.file })
    log(`new ${e.id} ${a.name}`); return { ok: true, id: e.id }
  })
  mkTool('work_version', '给一件作品出下一版：work 填作品 id，text 写这版做了什么。', {
    work: { type: 'string' }, text: { type: 'string' }, file: { type: 'string' },
  }, ['work', 'text'], async a => {
    const e = appendEvent(dir, { kind: 'work_version', work: a.work, text: a.text, file: a.file })
    log(`version ${e.id} of ${a.work}`); return { ok: true, id: e.id }
  })
  mkTool('work_done', '把一件作品标成完成：work 填 id，text 写收尾的话。', {
    work: { type: 'string' }, text: { type: 'string' },
  }, ['work'], async a => {
    const e = appendEvent(dir, { kind: 'work_done', work: a.work, text: a.text }); log(`done ${a.work}`); return { ok: true, id: e.id }
  })
  mkTool('work_drop', '把一件作品放下（东西还在，不删）：work 填 id，text 写为什么放下。', {
    work: { type: 'string' }, text: { type: 'string' },
  }, ['work'], async a => {
    const e = appendEvent(dir, { kind: 'work_drop', work: a.work, text: a.text }); log(`drop ${a.work}`); return { ok: true, id: e.id }
  })
  ctx.tools.register({
    name: 'work_read',
    description: '只读核对她留下的作品。带 work 只看一件。全文在「她的东西.md」抄本里。',
    parameters: { type: 'object', properties: { work: { type: 'string' } } },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } }, required: ['ok', 'text'] },
      render: (_a, v) => [{ type: 'text', text: v.text || '（还没留下东西）' }],
    },
    execute: async a => {
      let m = aggregate(readEvents(dir))
      if (a.work) { const w = m.get(a.work); m = new Map(w ? [[a.work, w]] : []) }
      return { ok: true, text: budget(renderBook(m, cfg), cfg) }
    },
  })

  if (cfg.enabled) {
    ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
      const out = await next()
      try {
        const block = budget(renderIdentity(aggregate(readEvents(dir)), cfg), cfg)
        if (block && out && Array.isArray(out.contexts)) out.contexts.push({ name: 'creation:self', order: cfg.order, text: block })
      } catch (e) { log('assemble: ' + (e && e.message)) }
      return out
    })
    log('hooks registered')
  }

  // ── v0.2 · 事件驱动自动捕获（对齐 dsh-episodic：挂必然发生的主机事件，不靠模型记得调工具）──
  // tools/post-execute 是 waterfall：必须调用 next() 并返回其 promise（写法见 dsh-agent-toollog/index.js:121）。
  if (cfg.enabled && cfg.autoCapture) {
    const cap = createAutoCapture({
      cfg, events: readEvents(dir), log,
      write: rec => {
        try { return appendEvent(dir, rec) } catch (e) { log('auto write failed: ' + (e && e.message)); return null }
      },
    })
    ctx.on('tools/post-execute', async (exec, result, next) => {
      try { const e = cap.handle(exec, result); if (e) refresh() } catch (e) { log('auto: err ' + (e && e.message)) }
      return await next()
    })
    log(`autoCapture on: hooks registered: assemble + tools/post-execute (minBytes=${cfg.minBytes} cap=${cfg.maxAutoWorks} tracked=${cap.stats().tracked} auto=${cap.stats().autoCount})`)
  } else {
    log(`autoCapture off (enabled=${!!cfg.enabled} autoCapture=${!!cfg.autoCapture})`)
  }
}
export default { name, inject, apply }
