// 量「工具定义」的两块：未折 schema + 目录块
import { readFileSync } from 'node:fs'

const SPILL =
  'C:\\Users\\NINGMEI\\AppData\\Local\\Temp\\dsh-spill-fNMjE3\\session-949171aab678\\f3621b08bccb-cordis_inspect.txt'
const FOLD = 'D:\\dsh-workspace\\dsh-agent-toolfold\\fold.json'

const cfg = JSON.parse(readFileSync(FOLD, 'utf8'))
const j = JSON.parse(readFileSync(SPILL, 'utf8'))
const tools = j.data.tools

const B = (s) => Buffer.byteLength(s, 'utf8')

// ── 1. 未折 schema ──
let kB = 0
let kN = 0
const keptList = []
for (const t of tools) {
  const p = t.parameters || {}
  const n = p.properties ? Object.keys(p.properties).length : 0
  if (n > 0) {
    const b = B(JSON.stringify({ name: t.name, description: t.description, parameters: p }))
    kB += b
    kN++
    keptList.push({ n: t.name, b })
  }
}

// ── 2. 目录块（复刻 renderBlock）──
const folded = new Set()
for (const t of tools) {
  const p = t.parameters || {}
  const n = p.properties ? Object.keys(p.properties).length : 0
  if (n === 0) folded.add(t.name)
}
const items = cfg.filter((x) => folded.has(x.name))
const groups = new Map()
for (const it of items) {
  const g = it.group || '其他'
  if (!groups.has(g)) groups.set(g, [])
  groups.get(g).push(it)
}

const HEAD =
  '【工具目录】下面 ' +
  items.length +
  ' 个工具**都在、都能直接调**，只是参数表没展开（省 context）。' +
  '要用某个：先 tool_reveal("名字") 查它要什么参数，然后照常调用——不需要申请、不需要重启。'

const linesWith = []
const linesWithout = []
for (const [g, arr] of groups) {
  linesWith.push(g + '：' + arr.map((it) => it.name + '（' + (it.short || '—') + '）').join(' · '))
  linesWithout.push(g + '：' + arr.map((it) => it.name).join(' · '))
}
const blockWith = HEAD + '\n' + linesWith.join('\n')
const blockWithout = HEAD + '\n' + linesWithout.join('\n')

const bB = B(blockWith)
const bB2 = B(blockWithout)

console.log('=== 工具定义两大块 ===')
console.log(`未折 schema (${kN} 个): ${kB} B ≈ ${Math.round(kB / 4)} token`)
console.log(`目录块     (${items.length} 个): ${bB} B ≈ ${Math.round(bB / 4)} token`)
console.log(`合计: ${kB + bB} B ≈ ${Math.round((kB + bB) / 4)} token`)
console.log('')
console.log(`目录块去掉（中文说明）后: ${bB2} B，省 ${bB - bB2} B ≈ ${Math.round((bB - bB2) / 4)} token`)
console.log('')
console.log('=== 目录块按组（带说明 / 不带说明）===')
for (const [g, arr] of groups) {
  const w = g + '：' + arr.map((it) => it.name + '（' + (it.short || '—') + '）').join(' · ')
  const wo = g + '：' + arr.map((it) => it.name).join(' · ')
  console.log(
    `  ${g.padEnd(10)} ${String(arr.length).padStart(3)} 个   ${String(B(w)).padStart(5)} B  →  ${String(B(wo)).padStart(5)} B`,
  )
}
console.log('')
console.log('=== 未折 schema 明细 ===')
keptList.sort((a, b) => b.b - a.b)
for (const x of keptList) console.log(`  ${x.n.padEnd(24)} ${String(x.b).padStart(5)} B`)
