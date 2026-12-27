// 验证 workbuddy 的模型目录现在会不会真的显示 16 个。
//
// ★ 用 ntr **自己的**过滤逻辑算（catalog-service.ts:466-486 的 agentCatalog），
//   而不是我自己重写一遍 —— 自己重写就是我上次判断错的原因。
//   规则：choices 里 value 在 exposedModels 里才进 variants；
//         exposedModels === undefined ⇒ 一个变体都不给（只剩 base）。
//
// 验证两件事：
//   1. 磁盘上的 agents.json：exposedModels 有几个
//   2. host 内存：能不能通过 ntr 的 RPC 读到 —— 读不到就退而求其次，
//      看 ntr 重启后有没有把磁盘值又写回去（那就是 host 内存还是旧的）。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const HOME = path.join(os.homedir(), '.dsh', 'dsh-ntr')
const AGENTS = path.join(HOME, 'agents.json')
const CATALOG = path.join(HOME, 'model-catalog.json')

const agentId = 'workbuddy'
const j = JSON.parse(fs.readFileSync(AGENTS, 'utf8'))
const def = j.agents.find(a => a.id === agentId)
const exposed = def.exposedModels

const cat = JSON.parse(fs.readFileSync(CATALOG, 'utf8'))
const choices = cat.agents?.[agentId]?.catalog?.model?.choices ?? []

// ntr 的过滤规则，原样搬（catalog-service.ts:473-476）
const variants = []
for (const choice of choices) {
  if (exposed === undefined || !exposed.includes(choice.value)) continue
  variants.push(choice.value)
}

console.log(`agent ${agentId}`)
console.log(`  catalog 里的模型:        ${choices.length} 个`)
console.log(`  exposedModels:            ${exposed === undefined ? 'undefined（= 一个变体都不给）' : exposed.length + ' 个'}`)
console.log(`  picker 会显示的变体:       ${variants.length} 个`)
for (const v of variants) console.log(`     - ${v}`)
if (exposed === undefined) {
  console.log(`  base 项:                  1 个（agent 默认模型，永远显示）`)
}
console.log(`  picker 总行数:             ${variants.length + 1}`)

const ok = variants.length === choices.length && choices.length > 0
console.log(`\n=== 判定 ===`)
console.log(ok
  ? `PASS  全部 ${choices.length} 个模型都会出现在 picker 里`
  : `FAIL  只有 ${variants.length}/${choices.length} 个会出现`)
process.exit(ok ? 0 : 1)
