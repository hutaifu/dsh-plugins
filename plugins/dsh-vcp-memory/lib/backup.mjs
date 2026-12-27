// backup.mjs —— hub + 账本的定期保险。防的是「一手层单点」。
// 移植自 dsh-hippocampus lib/backup.mjs 的三条原则（2026-11-05）：
//   ① 不动源：只读、只复制，绝不删改库里的任何文件；
//   ② 没变就不抄：签名一样就跳过 —— 守夜人每 15 分钟跑一轮，不该每轮写一份；
//   ③ 每份都是完整的：恢复 = 整份拷回去，不需要懂格式。
// 备份放 hub/backups/（不放 soul，soul 是账本本体目录）。
// 体积：words.jsonl ~十几 MB × 3 份，够得着但划算 —— 账本和索引丢了才是不可逆的。
import fs from 'node:fs'
import path from 'node:path'

// 抄的东西：账本（真相）+ 索引三件套 + 自我层 + 命中账 + thoughts。
// 会话日志（sessions/）不抄 —— 那是 DSH 的地盘，且体积是 GB 级。
const FILES = [
  'soul/02-墨.jsonl',
  'hub/index/words.jsonl',
  'hub/index/summaries.jsonl',
  'hub/index/files.jsonl',
  'hub/index/hits.json',
  'hub/index/thoughts.jsonl',
  'hub/SELF.md',
]

// rel 的约定：'soul/xxx' → P.soul/xxx；'hub/yyy' → P.hub/yyy。就这两条路，别再拼 dirname。
export function absOf(P, rel) {
  return rel.startsWith('soul/') ? path.join(P.soul, rel.slice(5)) : path.join(P.hub, rel.slice(4))
}

function sigOf(P) {
  const parts = []
  for (const rel of FILES) {
    try { const s = fs.statSync(absOf(P, rel)); parts.push(`${s.size}:${Math.round(s.mtimeMs)}`) } catch { parts.push('') }
  }
  return parts.join('|')
}

const STAMP_RE = /^\d{8}-\d{6}(-\d{3})?(-[a-z0-9]{4})?$/
// 毫秒进名字：同一秒做两份时，排序才不会把刚做的当最老的删掉（hippocampus 自测撞过的坑）

export function listBackups(root) {
  try {
    return fs.readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && STAMP_RE.test(e.name))
      .map((e) => e.name).sort()
  } catch { return [] }
}

export function makeBackup(P, { keep = 3, force = false, now = new Date() } = {}) {
  const root = path.join(P.hub, 'backups')
  const sig = sigOf(P)
  const prev = listBackups(root)
  if (!force && prev.length) {
    const last = path.join(root, prev[prev.length - 1])
    let lastSig = ''
    try { lastSig = JSON.parse(fs.readFileSync(path.join(last, '.sig'), 'utf8')).sig || '' } catch { /* 没签名就重抄 */ }
    if (lastSig && lastSig === sig) return { created: false, dir: last, reason: '没变，跳过' }
  }
  fs.mkdirSync(root, { recursive: true })
  const p2 = (n) => String(n).padStart(2, '0')
  const ts = `${now.getFullYear()}${p2(now.getMonth() + 1)}${p2(now.getDate())}-${p2(now.getHours())}${p2(now.getMinutes())}${p2(now.getSeconds())}-${String(now.getMilliseconds()).padStart(3, '0')}`
  let out = path.join(root, ts)
  if (fs.existsSync(out)) out = path.join(root, `${ts}-${Math.random().toString(36).slice(2, 6)}`)
  fs.mkdirSync(out, { recursive: true })
  let copied = 0
  for (const rel of FILES) {
    const src = absOf(P, rel)
    if (!fs.existsSync(src)) continue
    const dest = path.join(out, rel)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.copyFileSync(src, dest)
    copied++
  }
  fs.writeFileSync(path.join(out, '.sig'), JSON.stringify({ sig, copied }), 'utf8')
  const all = listBackups(root)
  for (const old of all.slice(0, Math.max(0, all.length - keep))) {
    try { fs.rmSync(path.join(root, old), { recursive: true, force: true }) } catch { /* 删不掉留着，不碰库本体 */ }
  }
  return { created: true, dir: out, copied }
}
