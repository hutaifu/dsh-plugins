/**
 * 预设比对尺 · 反向测试
 *
 * 尺子自己做出来还不算数 —— 得先证明它对「已知必须报错」的输入会响。
 * 2026-10-30 这一版踩过一次：比对逻辑住在 preset-diff.mjs 里，
 * 而那里的顶层跑完就 process.exit(0)，自检 import 它时主流程先退、断言根本没跑，
 * 屏幕上却印着「✓ 两份一致」。所以现在只 import 无副作用的一层（diff.js）。
 *
 * 跑法：node test/preset-diff-selftest.mjs
 */

import assert from 'node:assert/strict'
import { diffTables, namesFromPresetSection, INTENDED_EXTRA } from './diff.js'

const results = []
function check(name, fn) {
  try {
    fn()
    results.push(['PASS', name])
  } catch (err) {
    results.push(['FAIL', name + ' :: ' + (err && err.message ? err.message : String(err))])
  }
}

const base = ['a', 'b', 'c']

check('正向：只有预期那一项多出 → 判绿', () => {
  const d = diffTables([...base, INTENDED_EXTRA], base)
  assert.equal(d.ok, true, '应判为一致')
  assert.deepEqual(d.unexpectedExtra, [])
})

check('反向：lean 少一项 → 必须报出来', () => {
  const d = diffTables(['a', 'b'], base)
  assert.equal(d.ok, false, '少了 c 不能判绿')
  assert.deepEqual(d.onlyStd, ['c'])
})

check('反向：lean 多出一项不是预期那项 → 必须报出来', () => {
  const d = diffTables([...base, INTENDED_EXTRA, 'dsh-bogus'], base)
  assert.equal(d.ok, false, '多余的 bogus 不能判绿')
  assert.deepEqual(d.unexpectedExtra, ['dsh-bogus'])
})

check('反向：lean 缺状态层 → 必须报出来', () => {
  const d = diffTables(base, base)
  assert.equal(d.ok, false, '缺 ' + INTENDED_EXTRA + ' 不能判绿')
  assert.equal(d.missingIntended, true)
})

check('反向：lean 空表 → 必须报出缺项', () => {
  const d = diffTables([], ['a'])
  assert.equal(d.ok, false, '空表必须报出缺项')
  assert.deepEqual(d.onlyStd, ['a'])
})

check('段解析：只收包名、不收 config 值', () => {
  const yml = [
    '- id: preset-standard',
    '  config:',
    '    - id: tool-fs',
    "      name: '@deepseek-ai/dsh-tool-fs'",
    '    - id: tool-subagent',
    '      config: { toolName: subagent }',
    '- id: another-entry',
    '    - id: x',
    "      name: '@deepseek-ai/should-not-leak'",
  ].join('\n')
  const names = namesFromPresetSection(yml, 'preset-standard')
  assert.ok(names.includes('@deepseek-ai/dsh-tool-fs'), '应收到 tool-fs')
  assert.ok(!names.includes('@deepseek-ai/should-not-leak'), '下一个 entry 的包不能漏进来')
})

const failed = results.filter((r) => r[0] === 'FAIL')
for (const [s, n] of results) console.log(s + '  ' + n)
console.log('')
console.log(failed.length ? `✗ ${failed.length} 条失败` : `✓ 尺子反向测试 ${results.length} 条全过`)
process.exit(failed.length ? 1 : 0)
