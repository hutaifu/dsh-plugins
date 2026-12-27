// thoughts.mjs —— 从 assistant 的 reasoning 里抽「我的推理」：决定/教训/线头/预测。
// 移植自 dsh-hippocampus lib/thoughts.mjs（2026-11-05），筛子的核心一刀不少，注释里带着它踩过的坑。
// ★ 三条纪律：① 只进背景层，永远不进 trace（trace 只认原话）；② 只摘原句不改写，能拿回原文核对；
//   ③ 每条 ≤200 字、一轮 ≤3 条、注入时明说「这不是原话，是当时思考里的句子」。
// 为什么不把 reasoning 全存：reasoning 是正文的 4 倍，一半是事后合理化；全存=垃圾场+养出「演思考」。

const CLIP = 200
const MAX_PER_EVENT = 3

// 过程旁白不是内容（中英起手式都挡）
const NARRATION = /^(让我|我先|我们来|现在|接下来|先看|先读|先查|好[，,]|收到|明白|对，|行[，,]|OK\b|Now\b|Let me|Let's|Next\b|First\b|Then\b|My next step|Best next step|I should|I need to|I'll read|I will read|Rephrase\b|Rewrite\b|Tell him|Tell her|Tell them|I'll say|My reply|So:)/i

const WHY_RE = /(?:因为|原因是|理由是)(.{4,90})/

// 只认硬线索。第一版栽过：弱线索（单独的「应该」「如果」）在推理里太密，
// 把「我打算先看看」都记成决定。精准优先——这是背景层，宁少勿滥。
const CUES = [
  { kind: 'lesson', re: /教训|踩(?:过|到)?的坑|错在|根源(?:是|在)|问题(?:出|在)在|下次(?:要|得|别|应该)|以后(?:要|得|别再|别把)/ },
  { kind: 'open_loop', re: /待办[:：]|TODO[:：]|回头(?:再|补|弄|验)|先记着|下一步(?:要|做|是|得)|\bTODO\b/ },
  { kind: 'decision', re: /(?:我|我们)(?:决定|定下来|定了|改成|采用|放弃|排除|不做了)|就按(?:这个|这个方案|A|B|它)|(?:方案|取舍|原则)(?:是|定为)|\bI decided (?:to|that)\b|\bI chose\b|\bI['’]?ll go with\b|\bI went with\b|\bdecision:\s/i },
  { kind: 'prediction', re: /预计|估计|大概率|我猜(?:是|会|可能|应该|大概)|应该(?:会|能)|\bI expect (?:that|it|to|they|we|he|she)\b/i },
]

const QUOTEY = /@\S+|「|」|“|”|"[^"]{12,}"/
const LEAD_QUOTE = /^["'“”‘’「」『』]/
const SUBJECT = /(?:我|我们|\bI\b|\bwe\b)/i
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff]/g
const EN_CUE = /\bI decided (?:to|that)\b|\bI chose\b|\bI['’]?ll go with\b|\bI went with\b|\bdecision:\s/i
const RECORD_ACTION = /记进|写进|加一条|补一条|记一条|update\s+state\.md|add the|记到/i
// 日志行不是判断（#21 真事故：diag 行里正好有 `decision:` 字段名，被窄门捞进来当「决定」）。
// 判「形状」，别判「叫什么」——前缀白名单会被评审造的同形状负例全漏。
const LOG_LINE = new RegExp(
  '^\\s*T\\d{2}:\\d{2}:\\d{2}' +
  '|^\\s*\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}' +
  '|(?:^|\\s)session-[0-9a-f]{8}[0-9a-f-]*\\s*[：:]' +
  '|^\\[\\s*(?:sid|line)=' +
  '|^[^：:]{1,16}[：:]\\s*decision\\s*:', 'i')
const CLASS_NAME = /决定|教训|线头|预测/g
function looksLikeClassList(s) {
  for (const m of String(s).matchAll(CLASS_NAME)) {
    const around = String(s).slice(Math.max(0, m.index - 6), m.index + m[0].length + 6)
    if (/[/、]|「|」|"|“|”/.test(around)) return true
  }
  return false
}
function cjkRatio(s) {
  const n = (String(s).match(CJK) || []).length
  return n / (String(s).replace(/\s+/g, '').length || 1)
}
function clip(s, n = CLIP) {
  const t = String(s || '').trim()
  return t.length > n ? t.slice(0, n - 1) + '…' : t // 只截不改：折叠空白会让「原文子串」核不上
}
// 分号不算断——「我决定用 A；不用 B，因为…」是一句话的两半
function sentences(text) {
  return String(text || '')
    .split(/[。！？!?\n]+|\.\s+/)
    .map((s) => s.replace(/^[\s\-*·\d.、)）]+/, '').trim())
    .filter(Boolean)
}
function classify(s) {
  for (const c of CUES) if (c.re.test(s)) return c.kind
  return null
}
function normalize(s) {
  return String(s || '').replace(/[\s\u200b-\u200d\ufeff，,。.!！?？：:；;、"'"'（）()]/g, '').toLowerCase()
}
function keysOf(s) {
  const out = new Set()
  const t = normalize(s)
  for (let i = 0; i + 1 < t.length && out.size < 8; i++) {
    const bg = t.slice(i, i + 2)
    if (/^[我你他她它这那的了是很就把被让给对从到着过吗呢吧啊呀和跟与及等也都只还又再很太更最当每各某]/.test(bg)) continue
    out.add(bg)
  }
  return [...out]
}

export function extractThoughts(reasoning, { max = MAX_PER_EVENT, english = false } = {}) {
  const out = []
  const seen = new Set()
  for (let s of sentences(reasoning)) {
    if (s.length < 6 || s.length > 400) continue
    if (NARRATION.test(s)) continue
    if (LEAD_QUOTE.test(s)) continue
    if (QUOTEY.test(s)) continue
    if ((s.match(/"/g) || []).length % 2 === 1) continue
    if (cjkRatio(s) < 0.5 && !(english && EN_CUE.test(s))) continue
    if (RECORD_ACTION.test(s)) continue
    if (LOG_LINE.test(s)) continue
    if (looksLikeClassList(s)) continue
    if (/[|`]/.test(s)) continue // 代码/正则清单不是判断
    if (/[）)]$/.test(s) && !/[（(]/.test(s)) s = s.replace(/[）)]$/, '').trim()
    if (/[：:]$/.test(s)) continue // 清单抬头不是判断本身
    const kind = classify(s)
    if (!kind) continue
    const enDecision = english && EN_CUE.test(s)
    if (!enDecision && (kind === 'decision' || kind === 'prediction') && !SUBJECT.test(s)) continue
    if (kind === 'open_loop' && /下一步/.test(s) && !SUBJECT.test(s)) continue
    if (kind === 'open_loop' && s.length < 12 && !/[A-Za-z0-9#]/.test(s)) continue
    const text = clip(s)
    const key = normalize(text)
    if (!key || seen.has(key)) continue
    seen.add(key)
    const wm = String(s).match(WHY_RE)
    out.push({ kind, text, why: wm && wm[1] ? clip(wm[1], 90) : null, keys: keysOf(s) })
    if (out.length >= max) break
  }
  return out
}

export const KIND_LABEL = { decision: '决定', lesson: '教训', open_loop: '线头', prediction: '预测' }

// 一条 assistant 事件里的 reasoning 全文。没有就空串（区分「没判句」和「没跑」）。
export function reasoningOf(event) {
  if (!event || event.type !== 'assistant/message') return ''
  const msg = (event.data && event.data.message) || {}
  const blocks = Array.isArray(msg.content) ? msg.content : []
  const parts = []
  for (const b of blocks) if (b && b.type === 'reasoning' && b.text) parts.push(String(b.text))
  return parts.join('\n')
}

// 落盘一条的闸：必须有可指回的地方（会话 id + seq），孤儿不记。
export function canLocate(src) {
  if (!src) return false
  return typeof src.seq === 'number' || typeof src.line === 'number'
}
