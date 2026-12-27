// lib/autospeak.mjs —— 从助手消息里抠出「该念的那段话」。
//
// 只念给人听的正文：代码块、表格、链接地址、Markdown 符号都去掉，
// 否则扬声器会把一堆反引号和竖线念出来。

/** 消息 content 可能是字符串，也可能是 ContentBlock[]。取其中所有 text 块。 */
export function extractAssistantText(message) {
  if (!message) return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

/**
 * 把 Markdown 正文清成「适合朗读」的纯文本。
 * 刻意保守：只做不会读错意思的删减。
 */
export function sanitizeForSpeech(text) {
  if (typeof text !== 'string' || text.trim() === '') return ''
  let s = text

  // 围栏代码块整段删掉（代码念出来没意义）
  s = s.replace(/```[\s\S]*?```/g, ' ')
  // 行内代码保留文字，去掉反引号
  s = s.replace(/`([^`]*)`/g, '$1')
  // 链接只留标题
  s = s.replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, '$1')
  // 裸 URL 删掉
  s = s.replace(/https?:\/\/\S+/g, ' ')
  // 图片语法整个删掉
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
  // 表格行：分隔符换成停顿
  s = s.replace(/^\s*\|.*\|\s*$/gm, (line) => line.replace(/\|/g, '，'))
  // 标题、引用、列表符号
  s = s.replace(/^\s{0,3}#{1,6}\s+/gm, '')
  s = s.replace(/^\s*>\s?/gm, '')
  s = s.replace(/^\s*[-*+]\s+/gm, '')
  // 强调与删除线
  s = s.replace(/\*\*([^*]+)\*\*/g, '$1')
  s = s.replace(/__([^_]+)__/g, '$1')
  s = s.replace(/(^|\W)\*([^*\n]+)\*(?=\W|$)/g, '$1$2')
  s = s.replace(/~~([^~]+)~~/g, '$1')
  // HTML 标签
  s = s.replace(/<[^>]+>/g, ' ')
  // 空白归一
  s = s.replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim()
  return s
}

/**
 * 从消息里直接拿到「可朗读文本」。
 *
 * ★ 2026-11-29 改了取句策略（原来"短回复全念、长回复念第一句"，实测有问题）：
 *
 * 现场是：主人让 see-now 说一句，结果**两条声音撞在一起**——see-now 那句，
 * 加 autoSpeak 正在念的**我的长篇正文**（实测同时 2 个 ffplay，那条音频 333KB）。
 * 根因不是锁（锁是串行的），是**autoSpeak 念得太多了**：
 * 带表格、带代码块、带一堆路径的诊断文，本来就不是"说给耳朵听"的东西。
 *
 * 现在的判据：
 *   1. **含表格/代码块/大量路径的长文 → 直接不念**（`shouldSpeak` 判定），
 *      这类内容念出来既难听又长，还会压住别的发声方；
 *   2. 要念的，**只念第一句**，而且限 **120 字**——耳朵能接住的就这么多。
 *
 * 想看原文的用眼睛看，声道的职责是"提个醒"，不是"朗读文档"。
 */
export function speechOf(message, maxChars) {
  const raw = sanitizeForSpeech(extractAssistantText(message))
  if (!raw) return ''

  /**
   * ★ 「整段念」的门槛必须按**耳朵**定，不按 maxChars 定（原来两者混用）。
   *
   * 实测教训：maxChars 默认 500 是"屏幕上能看多少"的口径，
   * 拿它当"能念多长"，结果 490 字的正文被整段念完 —— 念二十多秒，
   * 压着 see-now 正在说的那句，听起来就是"重叠"。
   *
   * 现在：不超过 SPEAK_WHOLE(120) 字才整段念；超过就只念第一句，同样限 120 字。
   * maxChars 仍然尊重（它可以让这个门更窄），但**不能让它变宽**。
   */
  const SPEAK_WHOLE = 120
  const whole = Math.min(SPEAK_WHOLE, Math.max(40, Number(maxChars) || SPEAK_WHOLE))
  if (raw.length <= whole) return raw

  const stop = raw.search(/[。！？!?]|\n/)
  const first = (stop === -1 ? raw : raw.slice(0, stop + 1)).trim()
  return first.length > SPEAK_WHOLE ? first.slice(0, SPEAK_WHOLE) : first
}

/**
 * 这条消息**该不该念**。
 *
 * 分开成一个函数，是因为判据要看**原文**（有没有表格/代码块），
 * 而 `speechOf` 拿到的已经是被清洗过的文本 —— 那时表格和代码块早被删了，
 * 判不出来"这原本是一篇带表格的文档"。
 *
 * @param {object} message assistant 消息
 * @param {number} [maxChars]
 * @returns {boolean}
 */
export function shouldSpeak(message, maxChars) {
  const source = extractAssistantText(message)
  if (!source.trim()) return false

  // 代码块：整段念出来是噪音（还常带路径、命令）
  if (/```/.test(source)) return false
  // Markdown 表格：两行以上带管道的行 = 在念表格，不该出声
  const tableRows = (source.match(/^\s*\|.*\|\s*$/gm) || []).length
  if (tableRows >= 2) return false
  // 一堆路径/反引号长文：念出来也是噪音（反引号 5 个以上基本是技术文档）
  if ((source.match(/`/g) || []).length >= 10) return false

  // 清洗后剩不下几个人话，也别念
  const spoken = speechOf(message, maxChars)
  return spoken.replace(/[\s，。、；：！？,.;:!?]/g, '').length >= 6
}
