// 全量实测：把「已折空壳」和「未折完整」都算进去。
// 之前 measure-now.mjs 有个漏洞：只统计了未折的完整 schema，
// 已折的 115 个空壳（仍有 name + description + parameters:{}）完全没计入。
// 这里改成分三类统计，并给出 GUI 口径（2.5 B/token）。
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const BPT = 2.5
const TMP = process.env.TEMP

function newestSpill() {
  const cands = readdirSync(TMP)
    .filter((d) => d.startsWith('dsh-spill-'))
    .map((d) => join(TMP, d))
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
if (!spill) { console.log('找不到 spill'); process.exit(1) }
const mt = statSync(spill).mtime
console.log('数据源:', spill)
console.log('时间  :', mt.toLocaleString('zh-CN'))
console.log('')

const j = JSON.parse(readFileSync(spill, 'utf8'))
const tools = j.data.tools
const B = (s) => Buffer.byteLength(s, 'utf8')

let shell = []   // 已折空壳（parameters 无 properties）
let full = []    // 未折完整
for (const t of tools) {
  const p = t.parameters || {}
  const n = p.properties ? Object.keys(p.properties).length : 0
  const b = B(JSON.stringify({ name: t.name, description: t.description, parameters: p }))
  if (n === 0) shell.push({ n: t.name, b })
  else full.push({ n: t.name, b })
}

const sb = shell.reduce((s, x) => s + x.b, 0)
const fb = full.reduce((s, x) => s + x.b, 0)

console.log(`工具总数: ${tools.length}`)
console.log('')
console.log('=== 三类构成（GUI 口径 /2.5）===')
console.log(`已折空壳  : ${String(shell.length).padStart(3)} 个  ${String(sb).padStart(6)} B  ≈ ${(sb / BPT / 1000).toFixed(1)}K  ← 之前漏算的就是这块`)
console.log(`未折完整  : ${String(full.length).padStart(3)} 个  ${String(fb).padStart(6)} B  ≈ ${(fb / BPT / 1000).toFixed(1)}K`)
console.log(`────────────────────────────────────`)
console.log(`schema 小计:        ${String(sb + fb).padStart(6)} B  ≈ ${((sb + fb) / BPT / 1000).toFixed(1)}K`)
console.log('')
console.log('=== 未折完整的明细 ===')
full.sort((a, b) => b.b - a.b).forEach((x) =>
  console.log(`  ${x.n.padEnd(22)} ${String(x.b).padStart(5)} B  ≈ ${(x.b / BPT / 1000).toFixed(2)}K`)
)
console.log('')
console.log('=== 已折空壳里最占地方的 15 个 ===')
shell.sort((a, b) => b.b - a.b).slice(0, 15).forEach((x) =>
  console.log(`  ${x.n.padEnd(22)} ${String(x.b).padStart(5)} B  ≈ ${(x.b / BPT / 1000).toFixed(2)}K`)
)
console.log('')
console.log(`空壳平均 ${(sb / shell.length).toFixed(0)} B/个 —— 想再降就得把 description 也砍掉`)
