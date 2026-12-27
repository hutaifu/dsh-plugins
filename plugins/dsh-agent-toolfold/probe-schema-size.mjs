// 量出「工具定义」这块到底被谁占了。
// 思路：从 fold.json 的配置出发，结合 DSH 真实 registry 里每个工具的 schema，
// 算出折叠后仍留在上下文里的部分，按工具排序。
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const FOLD = 'D:\\dsh-workspace\\dsh-agent-toolfold\\fold.json'
const cfg = JSON.parse(readFileSync(FOLD, 'utf8'))
const byName = new Map(cfg.map((x) => [x.name, x]))

console.log(`fold.json 里登记 ${cfg.length} 个工具`)

// ── 找 dsh-tools 的 registry ──
const req = createRequire(import.meta.url)
const ASAR = 'D:\\Users\\NINGMEI\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar'
let toolsMod
try {
  toolsMod = req(`${ASAR}\\node_modules\\@deepseek-ai\\dsh-tools\\lib\\index.js`)
} catch (e) {
  console.log('直接 require asar 失败:', e.message)
}

// 换个路子：读 profile 的 node_modules 看有没有
const PROFILE_NM = 'C:\\Users\\NINGMEI\\.dsh\\profiles\\desktop\\node_modules'
console.log('registry 模块是否可加载:', !!toolsMod)
