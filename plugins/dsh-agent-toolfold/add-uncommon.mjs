// 把「不常用 or 占用大」的工具补进 fold.json。
// 判断依据：先用 Tool.listTools 量出每个工具的 schema 字节数，
// 再按「是否每轮都碰」分两类。
//
// ★ 明确保留（不折）的，理由都是「用得太勤，折了要每次 tool_reveal，反而更贵」：
//   pwsh 3507B / apply_patch 1166B / edit 1153B / write 856B /
//   glob 750B / grep 702B / read 438B / ask_user_question 1419B /
//   todo_write 858B / web_search 448B / web_fetch 242B / job_output 615B
import { readFileSync, writeFileSync } from 'node:fs'

const FOLD = 'D:\\dsh-workspace\\dsh-agent-toolfold\\fold.json'
const SPILL =
  'C:\\Users\\NINGMEI\\AppData\\Local\\Temp\\dsh-spill-utPFSN\\session-949171aab678\\c3f5e0cc41de-cordis_inspect.txt'

// 用得太勤，保留完整 schema
const KEEP = new Set([
  'pwsh', 'apply_patch', 'edit', 'write', 'glob', 'grep', 'read',
  'ask_user_question', 'todo_write', 'web_search', 'web_fetch', 'job_output',
])

// 中文短名 + 分组。上下文里只显示 short，所以 short 要短（≤10 字）
const META = {
  codex_image_generate: ['图像', '出图/改图'],
  workflow: ['编排', '多代理脚本'],
  plugin_manager: ['插件', '装/开关插件'],
  schedule_create: ['定时', '建定时任务'],
  subagent: ['代理', '派子代理'],
  subagent_fork: ['代理', '派继承子代理'],
  schedule_edit: ['定时', '改/停定时'],
  present: ['交付', '标记交付物'],
  update_goal: ['目标', '改目标状态'],
  cordis_inspect: ['内核', '查运行时 API'],
  codex_subscription_preferences: ['模型', 'Codex 偏好'],
  predict_fb_commit: ['校准', '下赌约'],
  episodic_verify: ['经历', '复核经历'],
  terminal_open: ['终端', '开持久终端'],
  create_goal: ['目标', '建目标'],
  schedule_list: ['定时', '列定时任务'],
  wait_agent: ['代理', '等输入'],
  list_subagent_models: ['代理', '列子代理模型'],
  send_message: ['代理', '给代理发消息'],
  terminal_signal: ['终端', '发信号'],
  terminal_read: ['终端', '读终端输出'],
  memw_boost: ['记忆', '强化记忆'],
  user_terminal_read: ['终端', '读用户终端'],
  skill_outcome: ['技能', '报技能结果'],
  read_image: ['视觉', '读图'],
  job_kill: ['后台', '停后台任务'],
  skill: ['技能', '加载技能'],
  memw_recall: ['记忆', '按词召回'],
  terminal_close: ['终端', '关终端'],
  schedule_view: ['定时', '看定时任务'],
}

// 补：其余「不常用」的也一并折，只要不在 KEEP 里
const EXTRA = {
  update_goal: ['目标', '改目标状态'],
  codex_subscription_preferences: ['模型', 'Codex 偏好'],
}

// ── 读出当前运行时每个工具的字节数 ──
const j = JSON.parse(readFileSync(SPILL, 'utf8'))
const size = new Map()
for (const t of j.data.tools) {
  const p = t.parameters || {}
  const k = p.properties ? Object.keys(p.properties).length : 0
  if (k > 0) {
    size.set(
      t.name,
      Buffer.byteLength(JSON.stringify({ name: t.name, description: t.description, parameters: p })),
    )
  }
}

// ── 读现有配置 ──
const cur = JSON.parse(readFileSync(FOLD, 'utf8'))
const have = new Set(cur.map((x) => x.name))
const before = cur.length

// ── 算出要补的 ──
const toAdd = []
for (const [name, bytes] of [...size.entries()].sort((a, b) => b[1] - a[1])) {
  if (have.has(name)) continue
  if (KEEP.has(name)) continue
  const meta = META[name] || ['其他', '']
  toAdd.push({ name, group: meta[0], note: `约 ${bytes} B`, short: meta[1] || name })
}

let saved = 0
for (const x of toAdd) saved += size.get(x.name) || 0

// ── 写回 ──
const next = [...cur, ...toAdd]
writeFileSync(FOLD, JSON.stringify(next, null, 2) + '\n', 'utf8')

console.log(`原 ${before} 条 → 现 ${next.length} 条，新增 ${toAdd.length} 条`)
console.log(`预计再省 ${saved} B ≈ ${Math.round(saved / 4)} token（按 4B/token 粗估）`)
console.log('')
console.log('保留完整 schema 的（用得太勤）：')
for (const n of KEEP) {
  const b = size.get(n)
  if (b) console.log(`  ${n.padEnd(20)} ${String(b).padStart(5)} B`)
}
console.log('')
console.log('本次新增：')
for (const x of toAdd) console.log(`  ${x.name.padEnd(32)} ${x.note.padStart(12)}  ${x.group}/${x.short}`)
