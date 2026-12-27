/**
 * dsh-agent-showcase —— 把她的作品渲染成看得见的东西
 *
 * 补的是什么：
 *   creation 只把作品记成一行文字（名字/种类/版本），看不到实物。本插件读 creation 账本，
 *   把一件作品渲染成一份自包含的 HTML 卡片（内嵌样式，离线可开），返回文件路径。
 *
 * 边界：只读 creation，一个字都不写进别家账本；不写会话；不联网。
 */
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_DIR = 'D:/AI/soul/showcase'
const DEFAULTS = {
  dataDir: DEFAULT_DIR,
  creationFile: 'D:/AI/soul/creation/events.jsonl',
  maxBodyChars: 20000,
}
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

function readCreation(file) {
  try { return String(fs.readFileSync(file, 'utf8')).split('\n').filter(Boolean)
    .map(l => { try { return JSON.parse(l) } catch { return null } })
    .filter(e => e && typeof e === 'object' && typeof e.id === 'string') } catch { return [] }
}

/** 从 creation 事件聚出作品（与 creation 插件同口径：work_new 建，work_version 加版）。 */
export function works(events) {
  const m = new Map()
  for (const e of events) {
    if (e.kind === 'work_new') m.set(e.id, { id: e.id, name: e.name || '(未命名)', kind: e.worksKind || 'other',
      versions: [], state: 'in-progress', notes: [] })
  }
  for (const e of events) {
    const w = m.get(e.work)
    if (!w) continue
    if (e.kind === 'work_version') w.versions.push({ text: e.text || '', at: e.at, file: e.file || '' })
    else if (e.kind === 'work_done') w.state = 'done'
    else if (e.kind === 'work_drop') w.state = 'dropped'
    if (e.text) w.notes.push({ kind: e.kind, text: e.text, at: e.at })
  }
  return m
}

const KIND_LABEL = { song: '曲子', story: '短篇', draw: '画', film: '影像', other: '作品' }
const STATE_LABEL = { 'in-progress': '进行中', done: '完成', dropped: '放下' }

/** 渲染一份自包含 HTML，零外链。 */
export function renderWork(w) {
  const versionHtml = w.versions.map((v, i) =>
    `<section class="v"><h3>第 ${i + 1} 版 <time>${esc(String(v.at || '').slice(0, 16))}</time></h3>
     <p>${esc(v.text || '（没有文字说明）')}</p>${v.file ? `<p class="file">文件：${esc(v.file)}</p>` : ''}</section>`).join('\n')
  const notesHtml = w.notes.filter(n => n.kind === 'work_done' || n.kind === 'work_drop')
    .map(n => `<p class="note">${STATE_LABEL[n.kind] || n.kind}：${esc(n.text)}</p>`).join('\n')
  const now = new Date().toISOString().slice(0, 10)
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>${esc(w.name)}</title>
<style>
:root{--bg:#0f1115;--panel:#181b21;--ink:#e6edf3;--sub:#8b949e;--accent:#e07a5f;--line:#30363d}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font-family:system-ui,"PingFang SC","Microsoft YaHei",sans-serif}
.wrap{max-width:760px;margin:0 auto;padding:48px 24px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:20px;padding:40px;box-shadow:0 16px 60px rgba(0,0,0,.45)}
.kicker{color:var(--accent);font-size:13px;letter-spacing:.18em;text-transform:uppercase}
h1{font-size:34px;margin:12px 0 6px;line-height:1.25}
.meta{color:var(--sub);font-size:13px;margin-bottom:28px}
.v{border-left:2px solid var(--accent);padding:6px 0 6px 18px;margin:18px 0}
.v h3{font-size:15px;margin:0 0 8px;font-weight:600}.v time{color:var(--sub);font-size:12px;font-weight:400;margin-left:8px}
.v p{margin:0;line-height:1.8;white-space:pre-wrap}.file{color:var(--accent);font-size:12px;margin-top:8px!important}
.note{color:var(--sub);font-size:13px;border-top:1px solid var(--line);padding-top:14px;margin-top:24px}
.empty{color:var(--sub);font-style:italic}footer{color:var(--sub);font-size:11px;margin-top:32px;text-align:right}
</style></head><body><div class="wrap"><div class="card">
<div class="kicker">${esc(KIND_LABEL[w.kind] || '作品')} · ${esc(STATE_LABEL[w.state] || w.state)}</div>
<h1>《${esc(w.name)}》</h1>
<div class="meta">${w.versions.length} 个版本 · 生成于 ${esc(now)} · 由 dsh-agent-showcase 渲染</div>
${versionHtml || '<p class="empty">还没有写下版本内容。</p>'}
${notesHtml}
<footer>她留下的东西 · 原文在 creation 账本里</footer>
</div></div></body></html>`
}

/** 作品索引页。 */
export function renderIndex(list) {
  const cards = list.map(w => `<a class="t" href="./${esc(w.file)}"><b>《${esc(w.name)}》</b><span>${esc(KIND_LABEL[w.kind] || '作品')} · ${esc(STATE_LABEL[w.state] || w.state)} · ${w.versions.length} 版</span></a>`).join('\n')
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>她的东西</title>
<style>body{background:#0f1115;color:#e6edf3;font-family:system-ui;margin:0;padding:40px}
h1{font-weight:600}.t{display:block;background:#181b21;border:1px solid #30363d;border-radius:12px;padding:16px 20px;margin:10px 0;text-decoration:none;color:inherit}
.t:hover{border-color:#e07a5f}.t b{display:block;font-size:18px;margin-bottom:4px}.t span{color:#8b949e;font-size:13px}</style></head>
<body><h1>她的东西</h1>${cards || '<p style="color:#8b949e">还没有留下东西。</p>'}</body></html>`
}

export const name = 'dsh-agent-showcase'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const dir = String(cfg.dataDir || DEFAULT_DIR)
  const log = m => { try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'showcase.log'), `[${new Date().toISOString()}] ${m}\n`, 'utf8') } catch {} }
  log(`boot v0.1.0 dir=${dir}`)

  ctx.tools.register({
    name: 'showcase_render',
    description: '把 creation 里的一件作品渲染成自包含 HTML 卡片（离线可开）。work 填作品 id；不带 work 则渲染全部并生成索引页。返回文件路径。',
    parameters: { type: 'object', properties: { work: { type: 'string' } } },
    output: { schema: { type: 'object', properties: { ok: { type: 'boolean' }, path: { type: 'string' }, count: { type: 'number' } }, required: ['ok', 'path'] },
      render: (_a, v) => [{ type: 'text', text: v.ok ? `渲染好了：${v.path}${v.count ? `（${v.count} 件）` : ''}` : '没渲染成' }] },
    execute: async a => {
      try {
        fs.mkdirSync(dir, { recursive: true })
        const all = works(readCreation(cfg.creationFile))
        let list
        if (a.work) { const w = all.get(a.work); list = w ? [w] : [] }
        else list = [...all.values()]
        if (!list.length) return { ok: false, path: '', count: 0 }
        const rendered = []
        for (const w of list) {
          const safe = String(w.name).replace(/[^\w\u4e00-\u9fa5-]/g, '_').slice(0, 40)
          const file = `作品-${safe}-${w.id.slice(-6)}.html`
          let html = renderWork(w)
          if (Buffer.byteLength(html, 'utf8') > cfg.maxBodyChars) html = html.slice(0, cfg.maxBodyChars) + '\n<!-- 已按预算截断 -->\n</div></body></html>'
          fs.writeFileSync(path.join(dir, file), html, 'utf8')
          rendered.push({ ...w, file })
        }
        fs.writeFileSync(path.join(dir, 'index.html'), renderIndex(rendered), 'utf8')
        const out = a.work ? path.join(dir, rendered[0].file) : path.join(dir, 'index.html')
        log(`render ${rendered.length} -> ${path.basename(out)}`)
        return { ok: true, path: out, count: rendered.length }
      } catch (e) { log('render failed: ' + (e && e.message)); return { ok: false, path: '', count: 0 } }
    },
  })
}
export default { name, inject, apply }
