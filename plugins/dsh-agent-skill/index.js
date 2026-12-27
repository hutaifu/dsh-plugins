/**
 * dsh-agent-skill —— 她学会的操作（技能沉淀 + 失败回退）
 *
 * 补的是什么：
 *   stance/people/creation/interest/life 都只「记下来」，没有一处把「走通的做法」固化成
 *   下次能直接用的技能。dsh-world 的 procedure 机制做了这件事但绑在它的整套世界上 ——
 *   本插件把它单独拿出来：她把走顺的步骤存成 procedure，下次 procedure_run 直接回放。
 *
 * 设计（对齐 dsh-world 的 procedure 思路）：
 *   ✓ 走通的操作按 分类/名字 存成 JSON，每类有她自己写的 目录.md
 *   ✓ 工具列表固定：先 skill_catalog 查目录，再 skill_run("分类/操作") 回放
 *   ✓ 操作坏了会说出来（skill_fail），最新版不行时依次退回最近 2 个旧版
 *   ✓ 标了 onAlarm 的在闹钟前自动跑（由 vcp-memory 的 callAlarm 触发时她自己决定调不调）
 *   ✓ 只增不删：改版是新增版本，旧版留着可回退
 *
 * v0.2 升级（2026-12-01，AGI 方向·经验自动沉淀）：
 *   旧版只能"她想起来才手动 skill_save"。本版新增：捕获一轮里的工具执行轨迹，
 *   一轮走通就自动蒸馏成技能**候选**（不直接入库，先让她审），
 *   再用 skill_candidates 查看、skill_accept 提升成正式技能。
 *   这样"做过一次"就能沉淀成"下次能直接用"，技能库会自己长。
 *
 * 边界：不写别家账本、不改会话、不注册 llm/stream 钩子、不替她判断"走通了没有"。
 *
 * v0.4 升级（2026-12-10，AGI 方向·技能的成功率账本与触发词召回）：
 *   v0.2/0.3 能存技能、能回放、能失败回退，但技能库**没有一本账记「这个操作到底好不好用」**——
 *   存了十个技能，哪个值得优先用、哪个该降权，全凭印象。本版对齐 V8 技能库：
 *     · 成功率账本 —— skill_outcome 报告回放结果（成功/失败），按技能聚合
 *     · Laplace 平滑 —— (成功数+1)/(总回放+2)，小样本不极端，可信度可算
 *     · 触发词召回 —— skill_catalog 支持 query，按「名称命中×3 + 说明命中×2 + 步骤命中×1」
 *       打分，命中阈值以上才返回，按可信度重排，高成功率技能优先浮上来
 *   边界不变：不替她判断走通与否（回放结果仍由她报告），不改写历史版本。
 */
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_DIR = 'D:/AI/soul/skill'
const DEFAULTS = { dataDir: DEFAULT_DIR, enabled: true, maxInjectBytes: 1200, order: 139, maxSteps: 40, maxSkillsInIdentity: 5, minTools: 3, maxCandidates: 10, episodicDir: 'D:/AI/soul/episodic', matchThreshold: 1 }

function safe(s) { return String(s ?? '').replace(/[^\w\u4e00-\u9fa5./-]/g, '_').slice(0, 120) }
function procPath(dir, cat, name) { return path.join(dir, 'procedures', safe(cat), `${safe(name)}.json`) }
function indexPath(dir) { return path.join(dir, 'versions.jsonl') }
function readJsonl(f) {
  try { return String(fs.readFileSync(f, 'utf8')).split('\n').filter(Boolean)
    .map(l => { try { return JSON.parse(l) } catch { return null } })
    .filter(x => x && typeof x === 'object') } catch { return [] }
}
function appendJsonl(f, o) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, JSON.stringify(o) + '\n', 'utf8') }

/** v0.3 · 技能失败也留一条带结果的情节经验，供 consolidate 提炼（只追加）。 */
export function appendFailureEpisode(dir, cfg, key, why, fb) {
  try {
    const f = path.join(String((cfg && cfg.episodicDir) || 'D:/AI/soul/episodic'), 'episodes.jsonl')
    const e = {
      id: `ep-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      situation: `回放技能「${key}」失败`,
      action: `skill_run ${key}`,
      outcome: 'failure',
      lesson: String(why || '').slice(0, 300) || (fb.length ? '可退回旧版：' + fb[0].version : '无旧版可退，需重走一遍'),
      tags: ['skill', 'failure', safe(key)],
      at: new Date().toISOString(),
    }
    appendJsonl(f, e)
    return e
  } catch { return null }
}

/** 版本账本：每次 save 记一行，失败回退也记一行。 */
export function readVersions(dir) { return readJsonl(indexPath(dir)).filter(x => typeof x.key === 'string') }
export function recordVersion(dir, key, file, note) {
  const v = { id: `v-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    key, file, note: String(note || '').slice(0, 300), at: new Date().toISOString() }
  appendJsonl(indexPath(dir), v); return v
}

/** 保存一个 procedure：写 JSON + 记版本。同名会新增版本，不覆盖旧文件。 */
export function saveProcedure(dir, cat, name, steps, opts = {}) {
  const key = `${safe(cat)}/${safe(name)}`
  const list = Array.isArray(steps) ? steps.slice(0, opts.maxSteps || DEFAULTS.maxSteps).map(s => String(s).slice(0, 500)) : []
  if (!list.length) return { ok: false, error: '没有步骤' }
  const stamp = Date.now().toString(36)
  const file = path.join(dir, 'procedures', safe(cat), `${safe(name)}.${stamp}.json`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const doc = { key, category: safe(cat), name: safe(name), steps: list,
    onAlarm: !!opts.onAlarm, where: String(opts.where || 'agent').slice(0, 40),
    name_given: String(opts.given || '').slice(0, 120), createdAt: new Date().toISOString() }
  fs.writeFileSync(file, JSON.stringify(doc, null, 2), 'utf8')
  const v = recordVersion(dir, key, path.relative(dir, file).replace(/\\/g, '/'), doc.name_given || `第 ${readVersions(dir).filter(x => x.key === key).length + 1} 次`)
  return { ok: true, key, version: v.id, file }
}

/** 列出每个 分类/操作 的最新版本（从版本账本推）。 */
export function catalog(dir) {
  // 只有带 file 的记录才是真实 procedure；失败记要（file 为空）不参与
  const versions = readVersions(dir).filter(v => v.file)
  const latest = new Map()
  for (const v of versions) latest.set(v.key, v)  // 后写覆盖 → 取最新
  return [...latest.entries()].map(([key, v]) => {
    const [cat, name] = key.split('/')
    let doc = {}
    try { doc = JSON.parse(fs.readFileSync(path.join(dir, v.file), 'utf8')) } catch {}
    return { key, category: cat, name, note: v.note, onAlarm: !!doc.onAlarm, where: doc.where || 'agent' }
  })
}

/** 回放：读最新版本或指定版本的步骤。 */
export function runProcedure(dir, key, versionId) {
  const versions = readVersions(dir).filter(v => v.key === key && v.file)
  if (!versions.length) return { ok: false, error: `没有这个操作：${key}` }
  const v = versionId ? versions.find(x => x.id === versionId) : versions[versions.length - 1]
  if (!v) return { ok: false, error: `没有这个版本：${versionId}` }
  try {
    const doc = JSON.parse(fs.readFileSync(path.join(dir, v.file), 'utf8'))
    return { ok: true, version: v.id, steps: doc.steps, onAlarm: doc.onAlarm, where: doc.where }
  } catch (e) { return { ok: false, error: '读不出来：' + (e && e.message) } }
}

/** 失败回退：返回最近 2 个旧版（含当前版之前的两版），供她挑一个重跑。 */
export function fallbacks(dir, key) {
  const versions = readVersions(dir).filter(v => v.key === key && v.file)
  if (versions.length <= 1) return []
  return versions.slice(-3, -1).reverse().map(v => {
    let steps = []
    try { steps = JSON.parse(fs.readFileSync(path.join(dir, v.file), 'utf8')).steps } catch {}
    return { version: v.id, note: v.note, steps }
  })
}

// ── v0.2 经验自动沉淀（AGI 方向·从成功轨迹学技能）──────────
// 旧版只能"她想起来才手动 skill_save"。但真正的技能学习是：做过一次、走通了，
// 就应该自动长出候选，下次直接复用。本版新增：
//   · 捕获一轮里的工具执行轨迹（工具名 + 成败），turn 结束时若整轮走通，
//     自动蒸馏成一条技能**候选**（不直接入库，先让她审）。
//   · skill_candidates 列出待审候选，skill_accept 把候选提升成正式 procedure。
// 边界：候选只是"建议"，不自动执行、不覆盖她手动存的技能。

const CANDIDATES_FILE = 'candidates.jsonl'
function candidatesPath(dir) { return path.join(dir, CANDIDATES_FILE) }

export function readCandidates(dir) {
  return readJsonl(candidatesPath(dir)).filter(c => typeof c.id === 'string')
}

export function addCandidate(dir, cat, name, steps, summary, why) {
  const id = `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const c = {
    id, category: safe(cat), name: safe(name),
    steps: (Array.isArray(steps) ? steps : []).slice(0, 40).map(s => String(s).slice(0, 500)),
    summary: String(summary || '').slice(0, 300),
    why: String(why || '').slice(0, 200),
    at: new Date().toISOString(),
    accepted: false,
  }
  if (!c.steps.length) return null
  appendJsonl(candidatesPath(dir), c)
  return c
}

export function acceptCandidate(dir, id, given) {
  const list = readCandidates(dir)
  const c = list.find(x => x.id === id)
  if (!c) return { ok: false, error: '没有这个候选' }
  const r = saveProcedure(dir, c.category, c.name, c.steps, { given: given || c.summary, where: 'agent' })
  if (r.ok) {
    c.accepted = true
    fs.writeFileSync(candidatesPath(dir), list.map(x => JSON.stringify(x)).join('\n') + '\n', 'utf8')
  }
  return r
}

// ── v0.4 技能成功率账本 + 触发词召回（AGI 方向·技能也会被评价）──────────
// v0.2/0.3 存了技能、能回放、能回退，但没有一本账记「这个操作到底好不好用」。
// 本版对齐 V8 技能库的成功率账本重排：
//   · skill_outcome 报告一次回放结果（success/failure），按技能聚合
//   · Laplace 平滑算可信度：(成功数+1)/(总回放+2)，小样本不极端
//   · skill_catalog 支持 query 触发词召回：名称命中×3 + 说明命中×2 + 步骤命中×1，
//     命中阈值以上才返回，按可信度重排，高成功率技能优先

const SUCCESS_FILE = 'success.jsonl'
function successPath(dir) { return path.join(dir, SUCCESS_FILE) }

export function readSuccesses(dir) {
  return readJsonl(successPath(dir)).filter(x => typeof x.key === 'string')
}

/** 记录一次技能回放结果：ok=true 成功，false 失败。返回累计统计。 */
export function recordOutcome(dir, key, ok, why) {
  const row = {
    id: `so-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    key, ok: !!ok, why: String(why || '').slice(0, 200),
    at: new Date().toISOString(),
  }
  appendJsonl(successPath(dir), row)
  return skillStats(dir)[key] || { ok: true, total: 1, rate: ok ? 1 : 0 }
}

/** Laplace 平滑的可信度：(成功+1)/(总数+2)。返回每个技能的统计。 */
export function skillStats(dir) {
  const byKey = new Map()
  for (const r of readSuccesses(dir)) {
    if (!byKey.has(r.key)) byKey.set(r.key, { key: r.key, ok: 0, fail: 0 })
    const s = byKey.get(r.key)
    if (r.ok) s.ok += 1; else s.fail += 1
  }
  const out = {}
  for (const [key, s] of byKey) {
    const total = s.ok + s.fail
    out[key] = { key, ok: s.ok, fail: s.fail, total, rate: (s.ok + 1) / (total + 2) }
  }
  return out
}

/** 触发词召回打分：名称命中×3 + 说明命中×2 + 步骤命中×1，按可信度重排。 */
export function matchRecall(dir, list, query, stats, cfg) {
  const q = String(query || '').toLowerCase().trim()
  if (!q) return list.map(s => ({ ...s, _rate: (stats[s.key] || {}).rate ?? 0.5 }))
  const tokens = q.split(/[\s,，、;；]+/).filter(t => t.length >= 2)
  const scored = []
  for (const s of list) {
    let score = 0
    const name = s.name.toLowerCase()
    const note = (s.note || '').toLowerCase()
    for (const t of tokens) {
      if (name.includes(t)) score += 3
      if (note.includes(t)) score += 2
    }
    // 步骤命中：读最新版本的 steps 做轻量匹配
    let stepHit = 0
    try {
      const v = readVersions(dir).filter(x => x.key === s.key && x.file).slice(-1)[0]
      if (v) {
        const doc = JSON.parse(fs.readFileSync(path.join(dir, v.file), 'utf8'))
        const steps = (doc.steps || []).join(' ').toLowerCase()
        for (const t of tokens) if (steps.includes(t)) stepHit += 1
      }
    } catch {}
    score += stepHit * 1
    const rate = (stats[s.key] || {}).rate ?? 0.5
    if (score >= cfg.matchThreshold) scored.push({ ...s, _score: score, _rate: rate })
  }
  scored.sort((a, b) => b._score - a._score || b._rate - a._rate)
  return scored
}

/** 从一轮工具轨迹蒸馏候选技能：取成功工具序列，生成分类/名字/步骤。 */
export function distillCandidate(traj, cfg) {
  const okSteps = traj.filter(t => t.ok).map(t => t.tool)
  if (okSteps.length < cfg.minTools) return null
  // 分类：取第一个工具名的前缀（如 pwsh/read/edit），没有就归"通用"
  const first = okSteps[0] || 'general'
  const cat = first.length > 4 ? first.slice(0, 6) : '通用'
  const name = `${cat}·${okSteps.length}步流程`
  const steps = okSteps.map((t, i) => `${i + 1}. ${t}`)
  const summary = `一轮里连续走通的 ${okSteps.length} 步：${okSteps.slice(0, 5).join(' → ')}${okSteps.length > 5 ? ' …' : ''}`
  return { cat, name, steps, summary }
}

/** 从 tool/result 抽正文（对齐 claim-gate 的口径）。 */
function extractTrajBody(result) {
  if (!result) return ''
  if (typeof result === 'string') return result
  const direct = result.result
  if (typeof direct === 'string') return direct
  if (direct && typeof direct === 'object') return JSON.stringify(direct)
  const m = result.message
  if (!m) return ''
  const blocks = Array.isArray(m.content) ? m.content : []
  const out = []
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue
    if (typeof b.text === 'string') out.push(b.text)
    else if (Array.isArray(b.content)) {
      for (const c of b.content) if (c && typeof c.text === 'string') out.push(c.text)
    }
  }
  return out.join('\n')
}

/** 该 tool/result 是否失败：宿主失败标记或 isError。 */
function isTrajError(result) {
  if (!result) return false
  const m = result.message
  const blocks = Array.isArray(m && m.content) ? m.content : []
  return blocks.some(b => b && b.isError === true)
}

/** 重写分类目录（她自己写的说明；这里只从 procedure 元数据生成骨架）。 */
/**
 * tools/result 的调用名。桥接上线后 exec.name 就是桥名（线上 skill.log 侧证：
 * 12-03 还有 10 条 pwsh 序列的自动候选，12-04 一条没有 —— 全被 TRAJ_TOOLS 挡了）。
 * 解不出 ⇒ '桥'：它不在 TRAJ_TOOLS 里，等于这条不采 —— 宁可不采，不把桥名当工具序列写进候选技能。
 */
const WRAPPER_RE = /acp_tool_call|nuphus|_tool_call$|^mcp__|^tool_(call|execute)$/i
export function callNameOf(exec) {
  const cands = [
    typeof exec?.tool === 'string' ? exec.tool : exec?.tool?.name,
    exec?.name, exec?.toolName,
  ].map(v => (typeof v === 'string' ? v.trim() : '')).filter(Boolean)
  const plain = cands.find(v => !WRAPPER_RE.test(v))
  if (plain) return plain
  if (!cands.length) return ''
  const raw = [exec?.arguments, exec?.params, exec?.input].find(v => typeof v === 'string') || ''
  // 先认「载荷自己报了内层工具名」，再看 command/cmd（`{"toolName":"pwsh","command":"ls"}` 是 pwsh 在跑命令）
  const k = raw.match(/"tool(?:Name|_name)"\s*:\s*"([^"\\]{1,60})"/)
  if (k && !WRAPPER_RE.test(k[1])) return k[1]
  if (/"(?:command|cmd)"\s*:/.test(raw)) return 'Bash'
  const m = raw.match(/^([A-Za-z][A-Za-z0-9_.\-]{0,40})\s*\n\s*\{/)
  if (m && !WRAPPER_RE.test(m[1])) return m[1]
  return '桥'
}

export function rebuildIndexes(dir) {
  const byCat = new Map()
  for (const s of catalog(dir)) {
    if (!byCat.has(s.category)) byCat.set(s.category, [])
    byCat.get(s.category).push(s)
  }
  const root = path.join(dir, 'procedures')
  fs.mkdirSync(root, { recursive: true })
  for (const [cat, items] of byCat) {
    const d = path.join(root, safe(cat))
    fs.mkdirSync(d, { recursive: true })
    const text = [`# ${cat}`, '', '> 由 dsh-agent-skill 生成；列出已学会的操作。', '',
      ...items.map(s => `- ${s.name} — ${s.note}${s.onAlarm ? '（闹钟前跑）' : ''}`), ''].join('\n')
    fs.writeFileSync(path.join(d, '目录.md'), text, 'utf8')
  }
}

export function renderIdentity(list, cfg) {
  if (!list.length) return '【她学会的操作】还没有 —— 走通一件事后就能存下来。\n'
  const lines = ['【她学会的操作】']
  for (const s of list.slice(0, cfg.maxSkillsInIdentity)) lines.push(`- ${s.key}${s.onAlarm ? '（闹钟前跑）' : ''}`)
  if (list.length > cfg.maxSkillsInIdentity) lines.push(`（另有 ${list.length - cfg.maxSkillsInIdentity} 个）`)
  return lines.join('\n') + '\n'
}

export const name = 'dsh-agent-skill'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const dir = String(cfg.dataDir || DEFAULT_DIR)
  const log = m => { try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'skill.log'), `[${new Date().toISOString()}] ${m}\n`, 'utf8') } catch {} }
  log(`boot v0.4.0 dir=${dir}`)
  const refresh = () => { try { rebuildIndexes(dir) } catch (e) { log('index: ' + (e && e.message)) } }
  refresh()

  const reg = (n, desc, props, req, schema, renderText, exec) => ctx.tools.register({
    name: n, description: desc, parameters: { type: 'object', properties: props, required: req },
    output: { schema: { type: 'object', properties: schema, required: ['ok'] }, render: renderText }, execute: exec,
  })

  reg('skill_save', '把一个走通的操作存成可回放的技能：cat 分类、name 操作名、steps 步骤数组、where=agent|desktop|screen、onAlarm 闹钟前跑。同名会新增版本，旧版留着回退。', {
    cat: { type: 'string' }, name: { type: 'string' }, steps: { type: 'array', items: { type: 'string' } },
    where: { type: 'string' }, onAlarm: { type: 'boolean' }, note: { type: 'string' },
  }, ['cat', 'name', 'steps'],
    { ok: { type: 'boolean' }, key: { type: 'string' }, version: { type: 'string' }, error: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.ok ? `存下了 ${v.key}（${v.version}）` : `没存成：${v.error || ''}` }],
    async a => { const r = saveProcedure(dir, a.cat, a.name, a.steps, { where: a.where, onAlarm: a.onAlarm, given: a.note, maxSteps: cfg.maxSteps }); if (r.ok) refresh(); log(`save ${r.key} ${r.version || ''}`); return r })

  reg('skill_catalog', '列出她已经学会的操作（分类/名字/成功率/闹钟标记）。可选 query 触发词，按「名称命中×3 + 说明命中×2 + 步骤命中×1」打分、按可信度重排，命中阈值以上才返回。先查这个，再决定回放哪个。', {
    query: { type: 'string' },
  }, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const list = catalog(dir)
      const stats = skillStats(dir)
      const matched = matchRecall(dir, list, a.query, stats, cfg)
      if (a.query) {
        if (!matched.length) return { ok: true, text: `没有命中「${a.query}」的技能` }
        const lines = matched.map(s => `- ${s.key} [可信度${(s._rate * 100).toFixed(0)}%] ${s.note}`)
        return { ok: true, text: lines.join('\n') }
      }
      return { ok: true, text: list.length ? list.map(s => `- ${s.key} [${(stats[s.key]?.rate ?? 0.5) * 100 | 0}%] [${s.where}]${s.onAlarm ? '（闹钟前跑）' : ''}`).join('\n') : '暂无技能' }
    })

  reg('skill_run', '回放一个学会的操作：key 填「分类/操作」，按返回的 steps 一步步做。可选 version 指定旧版。', {
    key: { type: 'string' }, version: { type: 'string' },
  }, ['key'],
    { ok: { type: 'boolean' }, steps: { type: 'array', items: { type: 'string' } }, error: { type: 'string' }, version: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.ok ? `回放 ${v.version}：\n${(v.steps || []).map((s, i) => `${i + 1}. ${s}`).join('\n')}` : `回放失败：${v.error || ''}` }],
    async a => runProcedure(dir, a.key, a.version))

  reg('skill_fail', '报告一个操作走坏了：key 填分类/操作，why 写哪一步坏了。会返回最近 2 个旧版供回退，失败本身也记进版本账本。', {
    key: { type: 'string' }, why: { type: 'string' },
  }, ['key'],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const fb = fallbacks(dir, a.key)
      recordVersion(dir, a.key, '', `失败回退记要：${String(a.why || '').slice(0, 200)}`)
      recordOutcome(dir, a.key, false, a.why)
      log(`fail ${a.key} ${a.why || ''}`)
      appendFailureEpisode(dir, cfg, a.key, a.why, fb)
      const text = fb.length
        ? `这个操作坏了。可退回旧版：\n${fb.map(f => `- ${f.version}：${f.steps.join(' → ')}`).join('\n')}`
        : '这个操作坏了，但没有旧版可退 —— 重新走一遍再存。'
      return { ok: true, text }
    })

  reg('skill_outcome', '报告一次技能回放的结果，记入成功率账本：key 填分类/操作，ok=true 表示走通、false 表示走坏，why 可选说明。用 Laplace 平滑算可信度，高成功率技能在 skill_catalog 里优先浮上来。', {
    key: { type: 'string' }, ok: { type: 'boolean' }, why: { type: 'string' },
  }, ['key', 'ok'],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const s = recordOutcome(dir, a.key, a.ok, a.why)
      log(`outcome ${a.key} ok=${a.ok} -> rate=${(s.rate * 100).toFixed(0)}%`)
      return { ok: true, text: `已记入成功率账本：${a.key} 可信度 ${(s.rate * 100).toFixed(0)}%（成功 ${s.ok} / 失败 ${s.fail} / 共 ${s.total}）` }
    })

  reg('skill_candidates', '列出从成功轨迹自动蒸馏出、还没审的技能候选（分类/名字/步骤摘要）。觉得有用就用 skill_accept 提升成正式技能。', {}, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async () => {
      const list = readCandidates(dir).filter(c => !c.accepted).slice(-cfg.maxCandidates)
      if (!list.length) return { ok: true, text: '暂无待审的技能候选 —— 走通一个多步任务后会自动长出。' }
      const lines = list.map(c => `- [${c.id}] ${c.category}/${c.name}：${c.summary}`)
      return { ok: true, text: lines.join('\n') }
    })

  reg('skill_accept', '把一条技能候选提升为正式技能：id 候选 id，note 可选说明。提升后下次 skill_run 就能直接回放。', {
    id: { type: 'string' }, note: { type: 'string' },
  }, ['id'],
    { ok: { type: 'boolean' }, key: { type: 'string' }, version: { type: 'string' }, error: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.ok ? `已提升为技能 ${v.key}（${v.version}）` : `没提升：${v.error || ''}` }],
    async a => {
      const r = acceptCandidate(dir, a.id, a.note)
      if (r.ok) { refresh(); log(`accept ${a.id} -> ${r.key}`) }
      return r
    })

  if (cfg.enabled) {
    // ── v0.2 经验自动沉淀：捕获一轮里的工具执行轨迹，turn 结束蒸馏候选 ──
    // tools/result 是 emit（非瀑布），签名 (exec, result)，无 next。
    // 只记"执行类"工具，避免把读文件当技能步骤。
    const TRAJ_TOOLS = /^(pwsh|bash|shell|exec|run|npm|pnpm|yarn|node|python|pip|git|docker|deploy|build|test|apply_patch|edit|write|delete|move|copy|install|uninstall|configure|restart|stop|start|kill|curl|wget|ssh|scp|make|cargo|go|tsc|eslint|prettier|skill_save|skill_run|skill_accept)$/i
    let traj = []

    ctx.on('tools/result', (exec, result) => {
      try {
        if (!exec || !result) return
        const name = callNameOf(exec)
        if (!TRAJ_TOOLS.test(String(name || ''))) return
        const body = extractTrajBody(result)
        const failed = /\[exit code: [1-9]\d*\]/.test(body) || isTrajError(result)
        traj.push({ tool: String(name), ok: !failed })
        if (traj.length > 60) traj = traj.slice(-60)
      } catch (e) { log('traj failed: ' + (e && e.message)) }
    })

    ctx.on('agent/turn-stopping', () => {
      try {
        if (!traj.length) { traj = []; return }
        const d = distillCandidate(traj, cfg)
        if (d) {
          const c = addCandidate(dir, d.cat, d.name, d.steps, d.summary, '自动蒸馏：一轮走通的工具序列')
          if (c) log(`candidate ${c.id} ${c.category}/${c.name}`)
        }
        traj = []
      } catch (e) { log('distill failed: ' + (e && e.message)) }
    })

    ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
      const out = await next()
      try {
        const alarms = catalog(dir).filter(s => s.onAlarm)
        const block = alarms.length ? renderIdentity(alarms, cfg) : ''
        if (block && out && Array.isArray(out.contexts)) out.contexts.push({ name: 'skill:self', order: cfg.order, text: block })
      } catch (e) { log('assemble: ' + (e && e.message)) }
      return out
    })
    log('hooks registered')
  }
}
export default { name, inject, apply }
