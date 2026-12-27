// 按 GUI 口径实测工具定义占用。
// 关键：GUI 的 token 换算约 2.5 B/token（不是本鱼之前用的 4）。
//   校验：40,275 B ÷ 16,500 = 2.44（对应主人说的 16.5k）
//         37,481 B ÷ 15,000 = 2.50（对应主人说的 15K）
// 所以下面同时给 B 和 /2.5 的 token。
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const TMP = process.env.TEMP
const BPT = 2.5 // bytes per token，GUI 口径

// 找最新的 spill 目录（重启后目录名会变）
function newestSpill() {
  const base = TMP
  const cands = readdirSync(base)
    .filter((d) => d.startsWith('dsh-spill-'))
    .map((d) => join(base, d))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
  for (const dir of cands) {
    const walk = (p, depth = 0) => {
      if (depth > 3) return []
      let out = []
      for (const e of readdirSync(p, { withFileTypes: true })) {
        const fp = join(p, e.name)
        if (e.isDirectory()) out = out.concat(walk(fp, depth + 1))
        else if (e.name.includes('cordis_inspect') && e.name.endsWith('.txt')) out.push(fp)
      }
      return out
    }
    const files = walk(dir)
    if (files.length) return files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]
  }
  return null
}

const spill = newestSpill()
if (!spill) {
  console.log('找不到 spill 文件')
  process.exit(1)
}
console.log('数据源:', spill)
console.log('修改时间:', statSync(spill).mtime.toLocaleString('zh-CN'))
console.log('')

const cfg = JSON.parse(readFileSync('D:\\dsh-workspace\\dsh-agent-toolfold\\fold.json', 'utf8'))
const j = JSON.parse(readFileSync(spill, 'utf8'))
const tools = j.data.tools
const want = new Set(cfg.map((x) => x.name))
const B = (s) => Buffer.byteLength(s, 'utf8')

const KEEP = new Set([
  'pwsh', 'ask_user_question', 'apply_patch', 'edit', 'write', 'glob', 'grep', 'read',
  'todo_write', 'web_search', 'web_fetch', 'job_output',
])

let folded = []
let kept = []
for (const t of tools) {
  const p = t.parameters || {}
  const n = p.properties ? Object.keys(p.properties).length : 0
  if (n === 0) continue
  const b = B(JSON.stringify({ name: t.name, description: t.description, parameters: p }))
  if (want.has(t.name) && !KEEP.has(t.name)) folded.push({ n: t.name, b })
  else kept.push({ n: t.name, b })
}

const fb = folded.reduce((s, x) => s + x.b, 0)
const kb = kept.reduce((s, x) => s + x.b, 0)

// 目录块：按当前 index.js 的实现（只列名字，不挂说明）
const afterFold = tools.filter((t) => {
  const p = t.parameters || {}
  const n = p.properties ? Object.keys(p.properties).length : 0
  return n === 0 || (want.has(t.name) && !KEEP.has(t.name))
})
const foldedNames = new Set(afterFold.map((t) => t.name))
const items = cfg.filter((x) => foldedNames.has(x.name))
const groups = new Map()
for (const it of items) {
  const g = it.group || '其他'
  if (!groups.has(g)) groups.set(g, [])
  groups.get(g).push(it)
}
const HEAD =
  `【工具目录】${items.length} 个工具都在、都能直接调，只是参数表没展开。要用某个：先 tool_reveal("名字") 查参数，再照常调。`
const lines = []
for (const [g, arr] of groups) lines.push(g + '：' + arr.map((it) => it.name).join('·'))
const catalogB = B(HEAD + '\n' + lines.join('\n'))

const totalB = kb + catalogB

console.log('=== 当前工具定义（GUI 口径 /2.5）===')
console.log(`未折完整 schema : ${String(kept.length).padStart(3)} 个  ${String(kb).padStart(6)} B  ≈ ${(kb / BPT / 1000).toFixed(1)}K token`)
console.log(`目录块          : ${String(items.length).padStart(3)} 个  ${String(catalogB).padStart(6)} B  ≈ ${(catalogB / BPT / 1000).toFixed(1)}K token`)
console.log(`─────────────────────────────────────────────`)
console.log(`合计            :         ${String(totalB).padStart(6)} B  ≈ ${(totalB / BPT / 1000).toFixed(1)}K token`)
console.log('')
console.log('（若按本鱼之前错的 /4 算，会得到', (totalB / 4 / 1000).toFixed(1) + 'K —— 那个数是错的）')
console.log('')

console.log('=== 未折的完整 schema（按大小）===')
kept.sort((a, b) => b.b - a.b).forEach((x) =>
  console.log(`  ${x.n.padEnd(22)} ${String(x.b).padStart(5)} B  ≈ ${(x.b / BPT / 1000).toFixed(2)}K`)
)
console.log('')
console.log('=== 若把这些也折了，能省多少 ===')
const extraCandidates = kept.filter((x) => !['pwsh', 'ask_user_question'].includes(x.n))
const extraB = extraCandidates.reduce((s, x) => s + x.b, 0)
console.log(`  折掉除 pwsh/ask_user_question 外的 ${extraCandidates.length} 个：省 ${extraB} B ≈ ${(extraB / BPT / 1000).toFixed(1)}K token`)
console.log(`  那样总量变成 ≈ ${((totalB - extraB) / BPT / 1000).toFixed(1)}K token`)
