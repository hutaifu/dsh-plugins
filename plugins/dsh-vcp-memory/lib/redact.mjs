// redact.mjs —— 落盘前的凭据脱敏。纯函数，零依赖，可单测。
//
// ═══ 为什么要有这个文件 ═══
// 2026-11-19 01:08 查出来：观察日志 8 行、索引 2 行里躺着实打实的 API key。
// 原因是两处都原样落盘：
//   - recall-observe.jsonl 记 q（用户原话前 120 字）
//   - hub/index/words.jsonl 记会话正文
// 有人把 key 粘进对话，就一路写进了磁盘。
//
// 凭据不读、不复述、不交出 —— 这是硬线。被自己的日志记住，同样是漏。
//
// ═══ 判据 ═══
// 这个函数只在**落盘前**跑。它不负责「发现有人发了 key」（那是另一件事），
// 只负责「不要把它写下去」。
//
// ★ 必须做反向测试：喂一条假 key，确认输出里没有它。做了才算数。

/** 常见的 key 前缀。宁可错杀，不可放过。 */
const PATTERNS = [
  // OpenAI / 通用 sk-
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  // 本项目里见到的那种 oc_sk_
  /\boc_sk_[A-Za-z0-9_-]{16,}/g,
  // Google API
  /\bAIza[A-Za-z0-9_-]{30,}/g,
  // GitHub
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g,
  // Slack
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  // 智谱 / 一般 Bearer 后面跟的长串
  /\bBearer\s+[A-Za-z0-9._-]{20,}/g,
  // 形如 xxxxxx.yyyyyy 的 JWT（三段）
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  // 32 位以上纯十六进制串，前后有等号/冒号/引号（常见于配置）
  /(?<=[=:]\s*["']?)[a-f0-9]{32,}(?=["']?)/gi,
]

const PLACEHOLDER = '[REDACTED]'

/**
 * 把文本里的疑似凭据替换掉。
 * @param {string} text 原文
 * @returns {string} 脱敏后的文本（没有命中就是原样返回）
 */
export function redact(text) {
  if (typeof text !== 'string' || !text) return text
  let out = text
  for (const pat of PATTERNS) {
    out = out.replace(pat, PLACEHOLDER)
  }
  return out
}

/** 对象的所有字符串字段都过一遍（浅层，够用） */
export function redactObj(obj) {
  if (!obj || typeof obj !== 'object') return obj
  if (Array.isArray(obj)) return obj.map(redactObj)
  const out = {}
  for (const [k, v] of Object.entries(obj)) {
    out[k] = typeof v === 'string' ? redact(v) : (v && typeof v === 'object' ? redactObj(v) : v)
  }
  return out
}

/** 这条文本里有没有疑似凭据（不落盘时用来计数告警，不打印内容） */
export function hasSecret(text) {
  if (typeof text !== 'string' || !text) return false
  return PATTERNS.some(p => { p.lastIndex = 0; return p.test(text) })
}
