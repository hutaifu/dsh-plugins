// test-autospeak-gate.mjs —— 验「哪些正文该念、哪些不该念」。
//
// 反向测试的对象是**真实造成重叠的那类内容**（带表格的诊断文），
// 不是我自己编的干净句子。尺子只量干净的输入，就会给出假绿。

import assert from 'node:assert'
import { shouldSpeak, speechOf } from './lib/autospeak.mjs'

const msg = (text) => ({ content: [{ type: 'text', text }] })
let pass = 0
const ok = (name) => { pass += 1; console.log('  ✓ ' + name) }

// ── 必须拦下（这是 2026-11-29 造成叠音的那类）──
const withTable = msg(`你这句"重叠"，让我先摆一个被忽略的反证：

| 文件 | 大小 | 时间 | 是谁 |
|---|---|---|---|
| \`5306bbc1…\` | **333KB** | 15:18:11 | **autoSpeak 念我的正文** |
| （另一路正在播） | | | feiyu-voice 念 see-now 那句 |

所以重叠不是同一句话响两遍。`)
assert.equal(shouldSpeak(withTable), false, '带表格的诊断文不该念')
ok('带表格的长文 → 不念（正是造成重叠的那种）')

const withCode = msg(`修法如下：

\`\`\`js
const playedHere = true
\`\`\`

这就好了。`)
assert.equal(shouldSpeak(withCode), false, '带代码块的不该念')
ok('带代码块 → 不念')

const withPaths = msg('改动在 `D:/dsh-workspace/dsh-feiyu-voice/index.mjs` 的 `speakText` 里，' +
  '`play.js` 的 `playFile` 也要看，还有 `play-lock.mjs` 的 `withAudioLock`，' +
  '以及 `autospeak.mjs` 的 `speechOf` 和 `shouldSpeak`，共五处。')
assert.equal(shouldSpeak(withPaths), false, '堆路径的不该念')
ok('一堆路径/反引号 → 不念')

const emptyish = msg('```\ncode only\n```')
assert.equal(shouldSpeak(emptyish), false, '只剩代码的没得念')
ok('清洗后人话太少 → 不念')

const blank = msg('   ')
assert.equal(shouldSpeak(blank), false)
ok('空消息 → 不念')

// ── 必须照念（不能把该出声的也拦掉）──
const short = msg('修好了，你试试看。')
assert.equal(shouldSpeak(short), true, '短句该念')
ok('短句 → 照念')

const oneTable = msg('只有一行 | 这样的 | 不算表格，只是句中竖线，这句不长，应该念出来。')
assert.equal(shouldSpeak(oneTable), true, '一行竖线不算表格')
ok('单行竖线 → 不算表格，照念')

// ── 长度上限 ──
const long = msg('这是一段很长的回复。' + '后面还有很多很多内容。'.repeat(40))
const spoken = speechOf(long, 500)
assert.ok(spoken.length <= 120, `长文只念第一句且 ≤120 字，实际 ${spoken.length}`)
ok(`长文截到 ≤120 字（实际 ${spoken.length}）`)

const shortSpeak = speechOf(short, 500)
assert.equal(shortSpeak, '修好了，你试试看。')
ok('短句完整念出，不截断')

console.log(`\nautospeak 闸门：${pass} 项全过（反向 5 + 正向 4）`)
