/**
 * dsh-agent-memory-map —— 一张看得见的记忆星图
 *
 * 一句话：把散在 stance/people/creation/interest 四份账本里的事件聚到一张盘上，
 *        能搜索、能体检（快忘了/被推翻/矛盾）、能存成一张自带 HTML 的图。
 *
 * 补的是什么：
 *   dsh-fish 1.1.2 的 /memory-map。现有体系没有任何「把记忆摊开看」的入口 —— 本插件就是那一块。
 *
 * 设计（对应 dsh-fish 1.1.2）：
 *   只读 ✗ 一个字都不写进别家的账本。不写会话、不 followup。
 *   搜索 kind:/topic:/who:/before:/after: + 正文，和 dsh-fish 同款语法。
 *   体检 三组：快忘了（久未提起）/ 被推翻（reflect=overturn 或 work_drop）/ 矛盾（同 who 的 mismatch）。
 *   存图 生成一份自包含 HTML（内嵌 SVG + 原事件表），落在数据目录里，不依赖任何外部资源。
 *   空盘时明说「这里还空着」，不把空读成坏。
 *
 * 边界：
 *   ✗ 不改四份源账本的任何一行
 *   ✗ 不做向量、不做聚类算法（按 kind×时间桶简单分桶就够）
 *   ✗ 不注册注入段（星图是主动查看的，不该每轮塞上下文）
 */
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_DIR = 'D:/AI/soul/memory-map'
const SOURCES = {
  stance: 'D:/AI/soul/stance/events.jsonl',
  people: 'D:/AI/soul/people/events.jsonl',
  creation: 'D:/AI/soul/creation/events.jsonl',
  interest: 'D:/AI/soul/interest/events.jsonl',
}
const DEFAULTS = {
  dataDir: DEFAULT_DIR,
  sources: SOURCES,
  staleDays: 30,
  maxNodes: 240,
  maxTableRows: 40,
}

function readOne(file) {
  try {
    return String(fs.readFileSync(file, 'utf8')).split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(e => e && typeof e === 'object' && typeof e.id === 'string')
      .map(e => ({ ...e, _src: path.basename(path.dirname(file)) }))
  } catch { return [] }
}

/** 把四份账本聚成节点数组，按时间排序。 */
export function loadNodes(cfg) {
  const all = []
  for (const [name, file] of Object.entries(cfg.sources)) {
    for (const e of readOne(file)) all.push({ ...e, _ledger: name })
  }
  return all.sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')))
}

/** 搜索：kind:/topic:/who:/before:/after: + 正文自由词。 */
export function search(nodes, query) {
  if (!query || !query.trim()) return nodes
  const q = query.trim()
  const kv = {}
  const free = []
  for (const tok of q.split(/\s+/)) {
    const m = tok.match(/^(kind|topic|who|before|after):(.+)$/)
    if (m) kv[m[1]] = m[2].toLowerCase()
    else free.push(tok.toLowerCase())
  }
  return nodes.filter(n => {
    if (kv.kind && !String(n.kind || '').toLowerCase().includes(kv.kind)) return false
    if (kv.topic && !String(n.topic || n.anchor || '').toLowerCase().includes(kv.topic)) return false
    if (kv.who && !String(n.who || '').toLowerCase().includes(kv.who)) return false
    if (kv.before && String(n.at || '').slice(0, 10) >= kv.before) return false
    if (kv.after && String(n.at || '').slice(0, 10) <= kv.after) return false
    const text = [n.text, n.name, n.who, n.topic].filter(Boolean).join(' ').toLowerCase()
    return free.every(w => text.includes(w))
  })
}

/** 体检：快忘了 / 被推翻 / 矛盾。只报数+代表，不改账本。 */
export function health(nodes, cfg, now = Date.now()) {
  const stale = nodes.filter(n => {
    const age = n.at ? (now - new Date(n.at).getTime()) / 86400000 : 0
    return age >= cfg.staleDays
  })
  const overturned = nodes.filter(n =>
    (n.kind === 'reflect' && n.verdict === 'overturn') || n.kind === 'work_drop' || n.kind === 'stance')
  const contradictions = nodes.filter(n => n.kind === 'mismatch')
  return {
    stale: stale.length, overturned: overturned.length, contradictions: contradictions.length,
    samples: {
      stale: stale.slice(-3).map(n => n.text),
      overturned: overturned.slice(-3).map(n => n.text),
      contradictions: contradictions.slice(-3).map(n => `${n.who}: ${n.text}`),
    },
  }
}

function label(n) { return n.name ? `《${n.name}》${n.text || ''}` : String(n.text || '') }

/** 文本视图：给工具读，不进上下文。 */
export function renderView(nodes, cfg, query) {
  const list = search(nodes, query)
  const lines = []
  lines.push(`【记忆星图】${nodes.length} 颗 · 这次显示 ${Math.min(list.length, cfg.maxTableRows)} 颗`)
  if (!nodes.length) { lines.push('这里还空着 —— 她还没开始记。'); return lines.join('\n') + '\n' }
  for (const n of list.slice(-cfg.maxTableRows)) {
    lines.push(`- ${String(n.at || '').slice(0, 10)} [${n._ledger}/${n.kind} ${n.id}] ${label(n).slice(0, 80)}`)
  }
  if (list.length > cfg.maxTableRows) lines.push(`（还有 ${list.length - cfg.maxTableRows} 颗，缩小搜索范围或用存图看全貌）`)
  return lines.join('\n') + '\n'
}

/** 自包含 HTML：内嵌 SVG 盘 + 事件表，零依赖，可离线打开。 */
export function renderHtml(nodes, cfg, query) {
  const list = search(nodes, query).slice(-cfg.maxNodes)
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  const R = 380, cx = 420, cy = 420
  const dots = list.map((n, i) => {
    const idx = list.length > 1 ? i / (list.length - 1) : 0.5
    const ang = idx * Math.PI * 2 - Math.PI / 2
    const r = 80 + idx * R * 0.55
    const x = (cx + Math.cos(ang) * r).toFixed(1)
    const y = (cy + Math.sin(ang) * r).toFixed(1)
    const color = ({ stance: '#e07a5f', people: '#3d405b', creation: '#81b29a', interest: '#f2cc8f' })[n._ledger] || '#999'
    return `<circle class="dot" data-i="${i}" cx="${x}" cy="${y}" r="4" fill="${color}"><title>${esc(label(n))}</title></circle>`
  }).join('\n')
  const rows = list.map((n, i) =>
    `<tr data-i="${i}"><td>${esc(String(n.at || '').slice(0, 10))}</td><td>${esc(n._ledger)}/${esc(n.kind)}</td><td>${esc(n.id)}</td><td>${esc(label(n))}</td></tr>`
  ).join('\n')
  const now = new Date().toISOString().slice(0, 10)
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>记忆星图</title>
<style>body{background:#0d1117;color:#e6edf3;font-family:system-ui;margin:0;padding:20px}
 svg{width:840px;height:840px;max-width:100%}table{border-collapse:collapse;width:100%;font-size:13px}
 td,th{border-bottom:1px solid #30363d;padding:6px 8px;text-align:left;vertical-align:top}
 .dot{cursor:pointer}.dot:hover,.dot.sel{stroke:#fff;stroke-width:2}
 #q{background:#161b22;color:#e6edf3;border:1px solid #30363d;padding:8px;width:360px;border-radius:6px}
 .muted{color:#8b949e}</style></head><body>
<h2>记忆星图 <span class="muted">· ${list.length} 颗 · ${esc(now)}</span></h2>
<input id="q" placeholder="搜索 kind:判断 topic:梦 who:老周 before:11.1 after:10.20" value="${esc(query || '')}">
<div id="stat" class="muted"></div>
<svg viewBox="0 0 840 840">${['信任', '自主', '主动', '整合'].map((s, i) =>
    `<circle cx="${cx}" cy="${cy}" r="${80 + i * 100}" fill="none" stroke="#30363d" stroke-dasharray="3 6"/>`).join('')}
${dots}</svg>
<table><thead><tr><th>日期</th><th>来源/类</th><th>id</th><th>内容</th></tr></thead><tbody id="tb">${rows}</tbody></table>
<script>
const q=document.getElementById('q'),tb=document.getElementById('tb'),dots=[...document.querySelectorAll('.dot')];
function flt(){const k=q.value.toLowerCase().trim();let n=0;
 [...tb.rows].forEach((r,i)=>{const show=!k||r.textContent.toLowerCase().includes(k);r.style.display=show?'':'none';
  dots[i].style.display=show?'':'none';if(show)n++;});document.getElementById('stat').textContent=n+' 颗可见';}
q.addEventListener('input',flt);dots.forEach(d=>d.addEventListener('click',()=>{const i=+d.dataset.i;
 dots.forEach(x=>x.classList.remove('sel'));d.classList.add('sel');const r=tb.rows[i];
 r.scrollIntoView({behavior:'smooth',block:'center'});r.style.background='#1f6feb44';setTimeout(()=>r.style.background='',2000);}));flt();
</script></body></html>`
}

export const name = 'dsh-agent-memory-map'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const dir = String(cfg.dataDir || DEFAULT_DIR)
  const log = m => { try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'memory-map.log'), `[${new Date().toISOString()}] ${m}\n`, 'utf8') } catch {} }
  log(`boot v0.1.0 sources=${Object.keys(cfg.sources).join(',')}`)

  ctx.tools.register({
    name: 'memory_map_view',
    description: '只读：看记忆星图上的节点。可带 query 搜索，语法 kind:/topic:/who:/before:/after: + 正文词。',
    parameters: { type: 'object', properties: { query: { type: 'string' } } },
    output: { schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } }, required: ['ok', 'text'] },
      render: (_a, v) => [{ type: 'text', text: v.text }] },
    execute: async a => ({ ok: true, text: renderView(loadNodes(cfg), cfg, a.query) }),
  })

  ctx.tools.register({
    name: 'memory_map_health',
    description: '只读体检：快忘了的 / 被推翻的 / 互相矛盾的，各报数和代表。不改任何账本。',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } }, required: ['ok', 'text'] },
      render: (_a, v) => [{ type: 'text', text: v.text }] },
    execute: async () => {
      const h = health(loadNodes(cfg), cfg)
      const sec = (label, n, arr) => `- ${label}：${n}${arr.length ? '｜' + arr.join(' / ') : '（暂时没有）'}`
      return { ok: true, text: '【体检】\n' + [sec('快忘了的', h.stale, h.samples.stale),
        sec('被推翻的', h.overturned, h.samples.overturned),
        sec('互相矛盾的', h.contradictions, h.samples.contradictions)].join('\n') + '\n' }
    },
  })

  ctx.tools.register({
    name: 'memory_map_export',
    description: '把当前星图存成一份自包含 HTML（内嵌 SVG + 事件表，离线可开），返回文件路径。可带 query 只存筛选结果。',
    parameters: { type: 'object', properties: { query: { type: 'string' } } },
    output: { schema: { type: 'object', properties: { ok: { type: 'boolean' }, path: { type: 'string' } }, required: ['ok', 'path'] },
      render: (_a, v) => [{ type: 'text', text: v.ok ? `星图已存到 ${v.path}` : '没存成' }] },
    execute: async a => {
      try {
        fs.mkdirSync(dir, { recursive: true })
        const f = path.join(dir, `星图-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Date.now().toString(36).slice(-4)}.html`)
        fs.writeFileSync(f, renderHtml(loadNodes(cfg), cfg, a.query), 'utf8')
        log(`export ${path.basename(f)}`)
        return { ok: true, path: f }
      } catch (e) { log('export failed: ' + (e && e.message)); return { ok: false, path: '' } }
    },
  })
}
export default { name, inject, apply }
