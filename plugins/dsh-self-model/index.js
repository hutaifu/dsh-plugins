/**
 * dsh-self-model —— 动态能力自画像（2026-12-01 新建）
 *
 * 职责单一：让智能体**对自己能力的边界有数**。
 * 记录三类自我认知，每条都带真实证据、随结果演化：
 *   · strong —— 擅长/可靠的（有成功证据支撑）
 *   · weak   —— 不擅长/易出错的（有失败证据支撑）
 *   · avoid  —— 该避开的（有有害证据支撑）
 *
 * 它补的是什么（对齐 AGI 能力维度里的「自我模型 / 元认知」）：
 *   现有栈里 dsh-agent-memory 注入的是**静态 SELF.md**（人写的清单，不会随经历变），
 *   dsh-calibration 量**判断准不准**（准确率维度）。但还有一块没人管：
 *   「我擅长什么、不擅长什么、什么该绕开」——这是**能力边界的自我模型**，
 *   要带证据、会随真实结果升降，不是静态口号。本插件就是这块。
 *
 * 设计要点：
 *   ✓ 三类条目都带 evidence（证据指针/说明），无证据的条目只数不写进注入段
 *   ✓ 证据计数：被真实结果支持几次就升，被推翻就降（软调整，不硬删）
 *   ✓ 只增不删：条目写 jsonl，升降权不改原文
 *   ✗ 不替模型判断自己行不行、不改别家账本、不碰会话。
 */
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_DIR = 'D:/AI/soul/selfmodel'

const DEFAULTS = {
  dataDir: DEFAULT_DIR,
  enabled: true,
  maxInjectBytes: 1200,
  order: 145,
  maxItemsInject: 6,
  minEvidenceToPromote: 1,   // 至少几条证据才摆进注入段
}

const MODEL_FILE = 'selfmodel.jsonl'

const KINDS = ['strong', 'weak', 'avoid']
const KIND_LABEL = { strong: '擅长', weak: '不擅长', avoid: '该避开' }

function safe(s) { return String(s ?? '').replace(/[^\w一-龥.\-/]{1,}|[\s]{1,}/g, '_').replace(/_+/g, '_').slice(0, 80) }
function modelPath(dir) { return path.join(dir, MODEL_FILE) }

function readJsonl(f) {
  try {
    return String(fs.readFileSync(f, 'utf8')).split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(x => x && typeof x === 'object')
  } catch { return [] }
}
function appendJsonl(f, o) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, JSON.stringify(o) + '\n', 'utf8') }

export function readModel(dir) {
  return readJsonl(modelPath(dir)).filter(e => typeof e.id === 'string' && KINDS.includes(e.kind))
}

export function recordEntry(dir, kind, text, evidence) {
  const k = KINDS.includes(kind) ? kind : 'strong'
  const id = `sm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const e = {
    id, kind: k,
    text: String(text || '').trim().slice(0, 200),
    evidence: String(evidence || '').slice(0, 300),
    hits: 0, misses: 0,
    at: new Date().toISOString(),
  }
  if (!e.text) return null
  appendJsonl(modelPath(dir), e)
  return e
}

/** 记一次证据：verdict=confirm 支持该条目（升权），refute 推翻（降权）。 */
export function recordEvidence(dir, entryId, verdict, note) {
  const list = readModel(dir)
  const e = list.find(x => x.id === entryId)
  if (!e) return null
  if (verdict === 'refute') e.misses += 1
  else e.hits += 1
  e.evidence = String(note || e.evidence).slice(0, 300)
  fs.writeFileSync(modelPath(dir), list.map(x => JSON.stringify(x)).join('\n') + '\n', 'utf8')
  return e
}

/** 渲染注入段：有证据支撑的条目，按证据强度排序。 */
export function renderSelfModel(entries, cfg) {
  const withEvidence = entries.filter(e => (e.hits + e.misses) >= cfg.minEvidenceToPromote)
  if (!withEvidence.length) {
    const total = entries.length
    return total
      ? `【能力自画像】记了 ${total} 条，但都还没拿到真实证据支撑 —— 用 self_model_evidence 补证据，有证据的才会摆进来。\n`
      : '【能力自画像】还没有记录 —— 从真实经历里用 self_model_record 记下擅长/不擅长/该避开的事，带上证据。\n'
  }
  // 排序：有证据的按净证据数降序，无证据的不进注入段
  const sorted = [...withEvidence].sort((a, b) => (b.hits - b.misses) - (a.hits - a.misses))
  const lines = ['【能力自画像】']
  for (const e of sorted.slice(0, cfg.maxItemsInject)) {
    const net = e.hits - e.misses
    const tag = net >= 0 ? `证据 ${e.hits} 次支持` : `被推翻 ${e.misses} 次`
    lines.push(`- [${KIND_LABEL[e.kind]}] ${e.text}（${tag}）`)
  }
  if (withEvidence.length > cfg.maxItemsInject) lines.push(`（另有 ${withEvidence.length - cfg.maxItemsInject} 条记在账本里）`)
  const text = lines.join('\n') + '\n'
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > cfg.maxInjectBytes) return text.slice(0, cfg.maxInjectBytes) + '\n…（自画像按预算折叠，全量在账本里）\n'
  return text
}

export const name = 'dsh-self-model'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const dir = String(cfg.dataDir || DEFAULT_DIR)
  const log = m => { try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'selfmodel.log'), `[${new Date().toISOString()}] ${m}\n`, 'utf8') } catch {} }

  log(`boot v0.1.0 dir=${dir} enabled=${cfg.enabled}`)

  const reg = (n, desc, props, req, schema, renderText, exec) => ctx.tools.register({
    name: n, description: desc,
    parameters: { type: 'object', properties: props, required: req },
    output: { schema: { type: 'object', properties: schema, required: ['ok'] }, render: renderText },
    execute: exec,
  })

  reg('self_model_record', '记一条能力自画像：kind 类型（strong 擅长 / weak 不擅长 / avoid 该避开）、text 内容、evidence 证据（指针或说明）。无证据的条目只数不写进注入段。', {
    kind: { type: 'string' }, text: { type: 'string' }, evidence: { type: 'string' },
  }, ['kind', 'text'],
    { ok: { type: 'boolean' }, id: { type: 'string' }, kind: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.ok ? `记下自画像 ${v.id}（${v.kind}）` : '没记成' }],
    async a => { const e = recordEntry(dir, a.kind, a.text, a.evidence); if (e) log(`record ${e.id} ${e.kind}`); return e ? { ok: true, id: e.id, kind: e.kind } : { ok: false, id: '', kind: '' } })

  reg('self_model_evidence', '给一条自画像补真实证据：entry_id 条目 id、verdict 判定（confirm 支持该条目 / refute 推翻）、note 证据说明。支持几次升权，被推翻降权，无证据的不进注入段。', {
    entry_id: { type: 'string' }, verdict: { type: 'string' }, note: { type: 'string' },
  }, ['entry_id', 'verdict'],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      const e = recordEvidence(dir, a.entry_id, a.verdict, a.note)
      if (!e) return { ok: false, text: '没记成（条目不存在）' }
      log(`evidence ${e.id} ${a.verdict}`)
      const net = e.hits - e.misses
      return { ok: true, text: `自画像 ${e.id} 证据更新：支持 ${e.hits} / 推翻 ${e.misses}（净 ${net}）` }
    })

  reg('self_model_read', '只读查看能力自画像：带 kind 只看一类（strong/weak/avoid），不带列出全部。长篇全文在账本里。', {
    kind: { type: 'string' },
  }, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async a => {
      let entries = readModel(dir)
      if (a.kind) entries = entries.filter(e => e.kind === a.kind)
      if (!entries.length) return { ok: true, text: '没有自画像记录' }
      const lines = entries.map(e => `- [${KIND_LABEL[e.kind]}] ${e.text}（支持 ${e.hits} / 推翻 ${e.misses}）${e.evidence ? ' · ' + e.evidence.slice(0, 40) : ''}`)
      return { ok: true, text: lines.join('\n') }
    })

  reg('self_model_review', '复盘能力自画像：列出各条目的证据强度，标出哪些有证据支撑、哪些被推翻、哪些还没证据。只读。', {}, [],
    { ok: { type: 'boolean' }, text: { type: 'string' } },
    (_a, v) => [{ type: 'text', text: v.text }],
    async () => {
      const entries = readModel(dir)
      if (!entries.length) return { ok: true, text: '还没有自画像记录' }
      const lines = entries.map(e => {
        const net = e.hits - e.misses
        const state = net > 0 ? '有证据支撑' : net < 0 ? '被推翻' : '无证据'
        return `- [${KIND_LABEL[e.kind]}] ${e.text}：${state}（${e.hits}/${e.misses}）`
      })
      return { ok: true, text: lines.join('\n') }
    })

  if (cfg.enabled) {
    ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
      const out = await next()
      try {
        const block = renderSelfModel(readModel(dir), cfg)
        if (block && out && Array.isArray(out.contexts)) {
          out.contexts.push({ name: 'self-model:self', order: cfg.order, text: block })
        }
      } catch (e) { log('assemble failed: ' + (e && e.message)) }
      return out
    })
    log('hooks registered')
  }
}

export default { name, inject, apply }
