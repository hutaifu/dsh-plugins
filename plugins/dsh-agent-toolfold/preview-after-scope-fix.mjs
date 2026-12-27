// 预演：visibleDefinitions 修好作用域后，能折多少、省多少。
// 输入 = 当前运行时真实 schema（165 个）+ 新 fold.json。
import { readFileSync } from 'node:fs'

const SPILL =
  'C:\\Users\\NINGMEI\\AppData\\Local\\Temp\\dsh-spill-fNMjE3\\session-949171aab678\\f3621b08bccb-cordis_inspect.txt'
const FOLD = 'D:\\dsh-workspace\\dsh-agent-toolfold\\fold.json'

const cfg = JSON.parse(readFileSync(FOLD, 'utf8'))
const j = JSON.parse(readFileSync(SPILL, 'utf8'))
const tools = j.data.tools
const want = new Set(cfg.map((x) => x.name))
const B = (s) => Buffer.byteLength(s, 'utf8')

// 本鱼故意保留的常用工具（不进名单，永不折叠）
const KEEP = new Set([
  'pwsh', 'ask_user_question', 'apply_patch', 'edit', 'write', 'glob', 'grep', 'read',
  'todo_write', 'web_search', 'web_fetch', 'job_output',
])

let willFold = []
let willKeep = []
for (const t of tools) {
  const p = t.parameters || {}
  const n = p.properties ? Object.keys(p.properties).length : 0
  if (n === 0) continue
  const b = B(JSON.stringify({ name: t.name, description: t.description, parameters: p }))
  if (want.has(t.name) && !KEEP.has(t.name)) willFold.push({ n: t.name, b })
  else willKeep.push({ n: t.name, b })
}

const fb = willFold.reduce((s, x) => s + x.b, 0)
const kb = willKeep.reduce((s, x) => s + x.b, 0)

console.log('=== 修好作用域后，预期 ===')
console.log(`新折 ${willFold.length} 个，省 ${fb} B ≈ ${Math.round(fb / 4)} token`)
console.log(`仍留完整 schema ${willKeep.length} 个，${kb} B`)
console.log('')

// 目录块（新版：只列名字）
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
const newBlock = B(HEAD + '\n' + lines.join('\n'))

console.log(`目录块（新版，${items.length} 个只列名字）: ${newBlock} B ≈ ${Math.round(newBlock / 4)} token`)
console.log('')
const total = kb + newBlock
console.log('=== 最终工具定义总量 ===')
console.log(`  ${total} B ≈ ${Math.round(total / 4)} token`)
console.log(`  （改动前 77,841 B / 改完前 37,481 B / 现在预期 ${total} B）`)
console.log('')
console.log('=== 仍留完整 schema 的 ===')
willKeep.sort((a, b) => b.b - a.b).forEach((x) => console.log(`  ${x.n.padEnd(22)} ${String(x.b).padStart(5)} B`))
console.log('')
console.log('=== 新折掉的 ===')
willFold.sort((a, b) => b.b - a.b).forEach((x) => console.log(`  ${x.n.padEnd(22)} ${String(x.b).padStart(5)} B`))
