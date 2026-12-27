/**
 * dsh-auto-backup —— 自动备份她的人格数据
 *
 * 一句话：定时/手动把四份账本、三本抄本、profile 配置打成一个带清单的快照，
 *        默认擦空凭据，只留最近 N 份，恢复只给清单、绝不自动覆盖。
 *
 * 补的是什么：
 *   dsh-fish 1.0.1 的自动备份 + 脱敏云备份。现有体系只有一个一次性脚本 `_ctx/backup-full.mjs`，
 *   没有插件化的、会自己跑的、带凭据擦除的备份 —— 本插件就是这一块。
 *
 * 设计（对应 dsh-fish 1.0.1/1.0.3）：
 *   ✓ 定时（默认每 24h，可关）+ 手动工具两条路
 *   ✓ 默认擦空凭据：只复制白名单文件，且对内容做脱敏（SESSDATA / cookie / token 等）
 *   ✓ 只留最近 N 份（默认 7）；清理只发生在本插件自己的备份目录里
 *   ✗ 恢复只列清单，不自动覆盖任何文件 —— 真要恢复由人按清单手动做
 *   ✗ 不联网、不上传任何地方（云备份涉及外部服务，不擅自做）
 *
 * 边界：
 *   ✗ 不碰四份源账本（只读）
 *   ✗ 不写 profile / soul 的任何现行文件（只写自己的备份目录）
 *   ✗ 不写会话、不 followup
 */
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_DIR = 'D:/AI/backup/stance'
const DEFAULTS = {
  dataDir: DEFAULT_DIR,
  autoEveryHours: 24,     // 0 = 关定时
  keep: 7,
  maxList: 10,
  profileFile: 'C:/Users/NINGMEI/.dsh/profiles/desktop/package.json',
  sources: [
    ['stance/events', 'D:/AI/soul/stance/events.jsonl'],
    ['people/events', 'D:/AI/soul/people/events.jsonl'],
    ['people/她认识的人', 'D:/AI/soul/people/她认识的人.md'],
    ['creation/events', 'D:/AI/soul/creation/events.jsonl'],
    ['creation/她的东西', 'D:/AI/soul/creation/她的东西.md'],
    ['interest/events', 'D:/AI/soul/interest/events.jsonl'],
  ],
}
const SECRET = /(SESSDATA|bili_jct|DedeUserID|cookie|token|Bearer|api[_-]?key|password)\s*[:=]\s*["']?[^"'\s,}]+/gi

/** 脱敏：把凭据值换成 ***，原文不进备份。 */
export function scrub(text) {
  return String(text).replace(SECRET, (m, k) => `${k}=***`)
}

/** 打一份快照。返回清单对象，不修改任何源文件。 */
export function snapshot(cfg, now = new Date()) {
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  const dir = path.join(cfg.dataDir, stamp)
  fs.mkdirSync(dir, { recursive: true })
  const files = []
  const targets = [...cfg.sources]
  if (cfg.profileFile) targets.push(['profile/package.json', cfg.profileFile])
  for (const [label, src] of targets) {
    try {
      const data = scrub(fs.readFileSync(src, 'utf8'))
      const dest = path.join(dir, label.replace(/[^\w\u4e00-\u9fa5./-]/g, '_') + '.bak')
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.writeFileSync(dest, data, 'utf8')
      files.push({ label, bytes: Buffer.byteLength(data, 'utf8') })
    } catch { /* 源文件不存在就跳过，清单里不列，不制造假成功 */ }
  }
  const manifest = { id: stamp, at: now.toISOString(), files, scrubbed: true, restoredByTool: false }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  return manifest
}

/** 只留最近 keep 份，删的是本插件目录里的旧快照。 */
export function prune(cfg, now = Date.now()) {
  let dirs = []
  // 只把自己命名格式的快照算进保留预算，别家的目录不参与也不删
  try { dirs = fs.readdirSync(cfg.dataDir, { withFileTypes: true })
    .filter(d => d.isDirectory() && /^\d{4}-\d{2}-\d{2}T/.test(d.name)).map(d => d.name).sort() } catch { return [] }
  const removed = []
  for (const name of dirs.slice(0, Math.max(0, dirs.length - cfg.keep))) {
    try { fs.rmSync(path.join(cfg.dataDir, name), { recursive: true, force: true }); removed.push(name) } catch {}
  }
  return removed
}

/** 列快照清单（只读，不恢复）。 */
export function list(cfg) {
  try {
    return fs.readdirSync(cfg.dataDir, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => {
        try { return JSON.parse(fs.readFileSync(path.join(cfg.dataDir, d.name, 'manifest.json'), 'utf8')) }
        catch { return { id: d.name, at: '', files: [], broken: true } }
      })
      .sort((a, b) => String(b.at).localeCompare(String(a.at)))
      .slice(0, cfg.maxList)
  } catch { return [] }
}

export function renderList(rows) {
  if (!rows.length) return '【备份】还没有快照。\n'
  const lines = ['【备份】快照清单（只列，不自动恢复）']
  for (const m of rows) {
    lines.push(`- ${m.id} · ${m.files ? m.files.length : 0} 个文件 · 脱敏${m.scrubbed ? '是' : '否'}${m.broken ? ' · 清单损坏' : ''}`)
  }
  lines.push('要恢复请按清单里的数据目录手动拷回，插件不会覆盖现行文件。')
  return lines.join('\n') + '\n'
}

export const name = 'dsh-auto-backup'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const dir = String(cfg.dataDir || DEFAULT_DIR)
  cfg.dataDir = dir
  const log = m => { try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'backup.log'), `[${new Date().toISOString()}] ${m}\n`, 'utf8') } catch {} }
  log(`boot v0.1.0 dir=${dir} auto=${cfg.autoEveryHours}h keep=${cfg.keep}`)

  const doBackup = (label) => {
    const m = snapshot(cfg)
    const removed = prune(cfg)
    log(`snapshot ${m.id} files=${m.files.length} pruned=${removed.length}${label ? ' label=' + label : ''}`)
    return m
  }

  ctx.tools.register({
    name: 'backup_now',
    description: '手动打一份人格数据快照（账本+抄本+profile 配置），自动擦空凭据、只留最近 N 份。',
    parameters: { type: 'object', properties: { label: { type: 'string' } } },
    output: { schema: { type: 'object', properties: { ok: { type: 'boolean' }, id: { type: 'string' }, count: { type: 'number' } }, required: ['ok', 'id', 'count'] },
      render: (_a, v) => [{ type: 'text', text: v.ok ? `快照 ${v.id} 完成（${v.count} 个文件，已脱敏）` : '备份没成' }] },
    execute: async a => { const m = doBackup(a.label); return { ok: true, id: m.id, count: m.files.length } },
  })

  ctx.tools.register({
    name: 'backup_list',
    description: '只读列出快照清单。不自动恢复、不覆盖任何现行文件。',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } }, required: ['ok', 'text'] },
      render: (_a, v) => [{ type: 'text', text: v.text }] },
    execute: async () => ({ ok: true, text: renderList(list(cfg)) }),
  })

  if (cfg.autoEveryHours > 0) {
    const timer = setInterval(() => {
      try { doBackup('auto') } catch (e) { log('auto failed: ' + (e && e.message)) }
    }, cfg.autoEveryHours * 3600 * 1000)
    if (timer && typeof timer.unref === 'function') timer.unref()
    log('auto timer on')
  } else {
    log('auto timer off')
  }
}
export default { name, inject, apply }
