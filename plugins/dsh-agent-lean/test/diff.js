/**
 * 预设比对 · 纯逻辑（不碰文件、不碰 process、不 exit）
 *
 * ★ 为什么单独一个文件：最早这套逻辑住在 preset-diff.mjs 里，
 *   而那里的顶层代码跑完就 process.exit(0) —— 自检 import 它时，
 *   **主流程先跑、先退，断言根本没执行**，屏幕上却打印着「✓ 两份一致」。
 *   那是 2026-10-29 gate 那个形状的复刻：跑起来、报绿、其实什么都没测。
 *   所以纯逻辑必须能被 import 而不产生副作用。
 */

/** lean 唯一被允许的「多出来的那一行」——状态层本体。 */
export const INTENDED_EXTRA = 'dsh-agent-lean/agent'

/**
 * 比对两份插件 name 列表。
 * @param {string[]} lean
 * @param {string[]} std
 */
export function diffTables(lean, std) {
  const onlyStd = std.filter((x) => !lean.includes(x))
  const onlyLean = lean.filter((x) => !std.includes(x))
  const unexpectedExtra = onlyLean.filter((x) => x !== INTENDED_EXTRA)
  const missingIntended = !onlyLean.includes(INTENDED_EXTRA)
  const ok = !onlyStd.length && !unexpectedExtra.length && !missingIntended
  return { onlyStd, onlyLean, unexpectedExtra, missingIntended, ok }
}

/** 展平一个 cordis plugins 数组（group 递归取 config）。 */
export function flatten(list, out = []) {
  for (const it of list) {
    if (!it) continue
    if (it.group === true && Array.isArray(it.config)) {
      flatten(it.config, out)
    } else if (it.name) {
      out.push(it.name)
    }
  }
  return out
}

/**
 * 从 profile patch 的文本里抠出某个 preset 段的所有包名。
 * @param {string} text
 * @param {string} presetId 例如 'preset-standard'
 */
export function namesFromPresetSection(text, presetId) {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((l) => new RegExp(`^\\s*-\\s*id:\\s*${presetId}\\s*$`).test(l))
  if (start < 0) throw new Error('profile patch 里找不到 ' + presetId + ' 段')

  const names = []
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^- id:\s*/.test(lines[i])) break
    const m = lines[i].match(/name:\s*['"]?(.+?)['"]?\s*$/)
    if (!m) continue
    const v = m[1].trim()
    // 过滤掉纯标识（subagent / subagent_fork / cordis 这种是 config 值不是包名）
    if (v.startsWith('@') || v.startsWith('dsh-')) names.push(v)
  }
  return names
}
