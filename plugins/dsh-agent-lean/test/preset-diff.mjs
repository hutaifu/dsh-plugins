/**
 * 精简模式 · 插件表一致性检查（可执行入口）
 *
 * 精简模式的 index.js 把 standard 的插件表硬编码抄了一份。
 * 这种「抄一份」有一个必然会迟到的坏法：DSH 升级后 standard 变了，
 * 精简模式这一份不会跟着变，而且不会报错 —— 它只是悄悄地少几个能力、多几个废行。
 *
 * 这个脚本就是那把尺子。纯逻辑在 diff.js（那一个能被 import 而不产生副作用）。
 *
 * 跑法：node test/preset-diff.mjs
 * 退出码：0 = 一致（多出的只有状态层）；1 = 有实质差异
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { diffTables, flatten, namesFromPresetSection, INTENDED_EXTRA } from './diff.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const LEAN_ROOT = join(HERE, '..')
const PROFILE_PATCH = 'C:/Users/NINGMEI/.dsh/profiles/desktop/cordis.patch.yml'

async function leanTable() {
  // ★ Windows 上 import() 只认 file:// URL，直接给 "D:\..." 会报
  //   ERR_UNSUPPORTED_ESM_URL_SCHEME。这条踩过。
  const mod = await import(pathToFileURL(join(LEAN_ROOT, 'index.js')).href)
  let captured = null
  const fakeCtx = {
    agentPresets: {
      register(entry) {
        captured = entry
        return () => {}
      },
    },
    logger: { warn() {} },
    console,
  }
  mod.default.apply(fakeCtx)
  if (!captured || !Array.isArray(captured.plugins)) throw new Error('没抓到 lean 的插件表')
  return flatten(captured.plugins)
}

const lean = (await leanTable()).sort()
const std = namesFromPresetSection(readFileSync(PROFILE_PATCH, 'utf8'), 'preset-standard').sort()
const d = diffTables(lean, std)

console.log('lean 插件表：' + lean.length + ' 项')
console.log('standard  :  ' + std.length + ' 项')
console.log('')

if (d.ok) {
  console.log('✓ 两份一致（lean 仅多出预期的 ' + INTENDED_EXTRA + '）')
  process.exit(0)
}

if (d.onlyStd.length) {
  console.log('✗ standard 有、lean 没有（少掉的能力）：')
  for (const x of d.onlyStd) console.log('    - ' + x)
}
if (d.unexpectedExtra.length) {
  console.log('✗ lean 多出了不该有的行：')
  for (const x of d.unexpectedExtra) console.log('    + ' + x)
}
if (d.missingIntended) {
  console.log('✗ lean 缺少状态层 ' + INTENDED_EXTRA + '（精简模式靠它工作）')
}
process.exit(1)
