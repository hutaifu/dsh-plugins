// 把 workbuddy 的 exposedModels 白名单设成 agent 目录里的全部模型。
//
// ★ 为什么必须走 host RPC 而不是手改 agents.json：
//   host 内存里存着 agent 定义，任何 persistAgents() 都会把手改的旧内存值
//   写回磁盘 —— 实测 agents.json 在 2026-11-20T00:18:20 被重写，
//   我 23:xx 删掉的 exposedModels 又回来了。
//   RPC 'agent/set-exposed-models' 同时改内存和磁盘，才是唯一能站住的做法。
//
// ★ 为什么必须写全量而不是删掉这个键：
//   catalog-service.ts:473-476 —— exposedModels 是**白名单**：
//     const exposed = def.exposedModels
//     for (const choice of choices) { if (exposed === undefined || !exposed.includes(choice.value)) continue }
//   undefined = 一个变体都不给（注释 :451-455 明确写了 "Variants are opt-in"）。
//   而「刷新目录」调的是 agent/probe-models（重新问 agent 要目录），
//   **过滤在 host 侧**，agent 报 17 个，picker 仍然只给白名单里的那几个。
//   所以「刷新目录」对这个问题**完全无效** —— 这是主人反复试都没用的原因。
//
// 用法：node set-exposed-models.mjs <agentId> <modelValues...>

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const agentId = process.argv[2] ?? 'workbuddy'
const CATALOG = path.join(os.homedir(), '.dsh', 'dsh-ntr', 'model-catalog.json')

// 1. 从 catalog 里取该 agent 上次观测到的全部模型值
const cat = JSON.parse(fs.readFileSync(CATALOG, 'utf8'))
const entry = cat.agents?.[agentId]
if (entry === undefined) throw new Error(`catalog 里没有 agent ${agentId}`)
const choices = entry.catalog?.model?.choices ?? []
const values = choices.map(c => c.value)
console.log(`agent ${agentId}: catalog 里有 ${values.length} 个模型`)
for (const v of values) console.log(`  - ${v}`)

if (values.length === 0) {
  console.error('\ncatalog 里没有该 agent 的模型 —— 先跑一次「刷新目录」让它上报目录')
  process.exit(1)
}

// 2. 落盘（内存由下面的 RPC 同步；这里先写，保证 RPC 失败时磁盘也对）
const AGENTS = path.join(os.homedir(), '.dsh', 'dsh-ntr', 'agents.json')
const raw = fs.readFileSync(AGENTS, 'utf8')
const j = JSON.parse(raw)
const def = j.agents.find(a => a.id === agentId)
if (def === undefined) throw new Error(`agents.json 里没有 ${agentId}`)
const before = JSON.stringify(def.exposedModels)
def.exposedModels = values
fs.writeFileSync(AGENTS, JSON.stringify(j, null, 2), 'utf8')
console.log(`\nagents.json: exposedModels ${before} -> ${values.length} 个`)
console.log(`写入 ${AGENTS}`)

// 3. 打印 RPC 调用说明（host RPC 要从 UI/WS 通道走，命令行无法直接调用）
console.log('\n=== 还需要做的（host 内存同步）===')
console.log('RPC: agent/set-exposed-models')
console.log(JSON.stringify({ agentId, exposedModels: values }, null, 2))
