/**
 * dsh-agent-interest —— 她的兴趣（给主动回合供选题）
 *
 * 一句话：记下她自己冒出的兴趣、被喂过的料、冷下去的东西，
 *        给「主动开口/主动做事」提供选题池，而不是靠随机数决定聊什么。
 *
 * 补的是什么：
 *   dsh-fish 1.0.4 加了默认关的「兴趣门」。现有体系有心跳（vcp-memory）但没有选题来源 —— 本插件就是那一块。
 *
 * 设计（对应 dsh-fish 1.0.4「兴趣门默认关」）：
 *   ✗ 注入默认关（injectEnabled=false）：兴趣不强行驱动她开口，开不开由使用者决定。
 *   ✓ 工具始终可用：interest_topics() 返回当前热的选题，主动回合想用才用。
 *   热度只由事件算：一次 add/feed 加一分，cool 减一分；超过冷却天数不再算热。
 *   只增不删：cool 是再记一条事件，不删除旧兴趣。
 *
 * 边界：
 *   ✗ 不写 stance/people/creation/self-evolve 账本
 *   ✗ 不写会话、不 followup、不 steer、不自己定时唤醒（叫醒是 vcp-memory 的活）
 */
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_DIR = 'D:/AI/soul/interest'
const EVENTS_FILE = 'events.jsonl'
const DEFAULTS = {
  dataDir: DEFAULT_DIR,
  toolsEnabled: true,
  injectEnabled: false,   // 兴趣门默认关（dsh-fish 1.0.4）
  maxInjectBytes: 1200,
  order: 137,
  hotDays: 14,            // 多少天内算热
  maxTopics: 8,
}
const OPS = ['add', 'feed', 'cool']

function ep(dir) { return path.join(dir, EVENTS_FILE) }
export function readEvents(dir) {
  try {
    return String(fs.readFileSync(ep(dir), 'utf8')).split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l) } catch { return null } })
      .filter(e => e && typeof e === 'object' && typeof e.id === 'string'
        && typeof e.topic === 'string' && OPS.includes(e.op))
  } catch { return [] }
}
export function appendEvent(dir, ev) {
  fs.mkdirSync(dir, { recursive: true })
  const e = { id: ev.id || `i-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    op: ev.op, topic: String(ev.topic || '').slice(0, 200),
    text: String(ev.text || '').slice(0, 1000), at: new Date().toISOString() }
  fs.appendFileSync(ep(dir), JSON.stringify(e) + '\n', 'utf8')
  return e
}

/** 按 topic 聚合，热度 = add/feed 加分、cool 减分，再按 hotDays 过滤陈旧的。 */
export function topics(events, cfg, now = Date.now()) {
  const m = new Map()
  for (const e of events) {
    if (!m.has(e.topic)) m.set(e.topic, { topic: e.topic, score: 0, lastAt: null, notes: [] })
    const t = m.get(e.topic)
    if (e.at && (!t.lastAt || e.at > t.lastAt)) t.lastAt = e.at
    if (e.op === 'add' || e.op === 'feed') t.score += 1
    else if (e.op === 'cool') t.score -= 2
    if (e.text) t.notes.push(e.text)
  }
  return [...m.values()]
    .filter(t => t.lastAt && (now - new Date(t.lastAt).getTime()) / 86400000 <= cfg.hotDays)
    .sort((a, b) => b.score - a.score)
}

export function renderTopics(list, cfg) {
  const hot = list.filter(t => t.score > 0).slice(0, cfg.maxTopics)
  if (!hot.length) return '【她的兴趣】暂时没有热的选题。\n'
  return '【她的兴趣】' + hot.map(t => `${t.topic}(${t.score})`).join(' · ') + '\n'
}

export const name = 'dsh-agent-interest'
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }
  const dir = String(cfg.dataDir || DEFAULT_DIR)
  const log = m => { try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'interest.log'), `[${new Date().toISOString()}] ${m}\n`, 'utf8') } catch {} }
  log(`boot v0.1.0 dir=${dir} inject=${cfg.injectEnabled}`)

  if (cfg.toolsEnabled) {
    const mk = (n, desc, props, req, op, renderText) => {
      ctx.tools.register({
        name: n, description: desc,
        parameters: { type: 'object', properties: props, required: req },
        output: { schema: { type: 'object', properties: { ok: { type: 'boolean' }, id: { type: 'string' } }, required: ['ok', 'id'] },
          render: (_a, v) => [{ type: 'text', text: v.ok ? `${renderText} ${v.id}` : '没记成' }] },
        execute: async a => { const e = appendEvent(dir, { op, topic: a.topic, text: a.text }); log(`${op} ${e.id} ${a.topic}`); return { ok: true, id: e.id } },
      })
    }
    mk('interest_add', '记下她自己冒出的一个兴趣（topic 短词，text 写为什么感兴趣）。', {
      topic: { type: 'string' }, text: { type: 'string' },
    }, ['topic'], 'add', '兴趣记下')
    mk('interest_feed', '给一个兴趣喂料/被提起一次（会加热度）。topic + text。', {
      topic: { type: 'string' }, text: { type: 'string' },
    }, ['topic'], 'feed', '喂料记下')
    mk('interest_cool', '记下一个兴趣冷下去了（不删除，只降热度）。topic + text。', {
      topic: { type: 'string' }, text: { type: 'string' },
    }, ['topic'], 'cool', '冷却记下')

    ctx.tools.register({
      name: 'interest_topics',
      description: '只读：返回当前热的选题（带热度分）。主动回合想找话说时可以查，不查也能正常说话。',
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } }, required: ['ok', 'text'] },
        render: (_a, v) => [{ type: 'text', text: v.text }] },
      execute: async () => {
        const list = topics(readEvents(dir), cfg)
        const text = renderTopics(list, cfg) + '\n' + list.slice(0, cfg.maxTopics)
          .map(t => `- ${t.topic}：${t.notes.slice(-1)[0] || '（没有说明）'}`).join('\n')
        return { ok: true, text }
      },
    })
  }

  if (cfg.injectEnabled) {
    ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
      const out = await next()
      try {
        const block = renderTopics(topics(readEvents(dir), cfg), cfg)
        if (block && out && Array.isArray(out.contexts)) out.contexts.push({ name: 'interest:self', order: cfg.order, text: block })
      } catch (e) { log('assemble: ' + (e && e.message)) }
      return out
    })
    log('inject gate ON')
  } else {
    log('inject gate OFF (default)')
  }
}
export default { name, inject, apply }
