/**
 * dsh-agent-lean · 精简模式
 *
 * 一个条件性状态层：只在「精简模式」这个 agent preset 里挂载。
 * 第一版只做状态卡（读写工具 + 每步注入），不做历史折叠。
 *
 * 注入走 ctx.systemPrompt.context —— 和 dsh-agent-memory 同一根管子，
 * 但注册在 agent 自己的 scope 里，所以只有本 agent 看得见。
 *
 * 渲染与入参归一在 card.js（纯函数，可单独跑自检），
 * 折叠保护区在 fold.js（第二阶段 agent/pre-step 折叠时调用）。
 */

import { randomUUID } from 'node:crypto'
import {
  renderCard,
  renderWriteReceipt,
  stateSchema,
  normalizeState,
} from './card.js'
import { planFold, renderFoldMarker } from './fold.js'

const NAME = 'dsh-agent-lean'
const STATE_ORDER = 9

/** 折叠策略：水位到了才折，尾巴留够，折太小不值当。 */
const FOLD = {
  thresholdTokens: 20000,
  retainTokens: 24000,
  minFoldTokens: 6000,
}

/** sessionId -> 状态卡 */
const STATE = new Map()

function safeService(ctx, name) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(name) : null
  } catch {
    return null
  }
}

function keyOf(agent) {
  try {
    return agent && agent.id ? String(agent.id) : 'unknown'
  } catch {
    return 'unknown'
  }
}

/**
 * 到水位就把旧历史替换成一条带 seq 的路牌。
 * @returns {{start:number,end:number}|null} 折叠成功返回区间，否则 null
 */
function foldIfNeeded(ctx, agent) {
  const session = agent && agent.session
  if (!session || !session.surface || !Array.isArray(session.surface.nodes)) return null
  if (typeof session.eventAt !== 'function' || typeof session.append !== 'function') return null

  const meter = safeService(ctx, 'tokenMeter')
  if (!meter || typeof meter.measure !== 'function') return null

  const measurement = meter.measure(session)
  const total = Number(measurement && measurement.totalTokens)
  if (!Number.isFinite(total) || total < FOLD.thresholdTokens) return null

  const seqs = [...session.surface.nodes]
  const tokenMap = new Map()
  for (const node of Array.isArray(measurement.nodes) ? measurement.nodes : []) {
    tokenMap.set(node.seq, Number(node.tokens) || 0)
  }
  const plan = planFold(seqs, (seq) => session.eventAt(seq), (seq) => tokenMap.get(seq) || 0, {
    retainTokens: FOLD.retainTokens,
    minFoldTokens: FOLD.minFoldTokens,
  })
  if (!plan) return null

  const id = keyOf(agent)
  const message = {
    role: 'user',
    content: [{ type: 'text', text: renderFoldMarker({ ...plan, session: id }) }],
    source: { kind: 'lean-fold', form: 'notice', startSeq: plan.start, endSeq: plan.end, session: id },
    id: randomUUID(),
  }
  session.append('user/message', message, {
    surfaceOp: { op: 'replace', startSeq: plan.start, endSeq: plan.end },
    sourceEventSeqs: [plan.start, plan.end],
  })
  return { start: plan.start, end: plan.end, tokens: plan.tokens, count: plan.count }
}

export default {
  name: NAME,
  inject: ['tools'],
  apply(ctx) {
    // ---- 写状态卡 ----
    ctx.tools.register({
      name: 'lean_state_set',
      description:
        '写入本会话的状态卡。精简模式下每一步只带状态卡和最近几条事件，历史会被折叠——所以这张卡是模型唯一的记忆来源。每完成一小步就要更新一次。目标/此刻/上一步/下一步是覆盖写（没给就是没写）；traps 与 verified 是累积清单，新项追加、旧项保留，不必每次重述。读过并核实过的文件行号写进 verified，下一轮不必重读。',
      parameters: stateSchema,
      output: {
        schema: {
          type: 'object',
          properties: { ok: { type: 'boolean' }, delta: { type: 'string' } },
        },
        render: (_args, value) => [
          { type: 'text', text: String(value && value.delta ? value.delta : '状态卡已更新。') },
        ],
      },
      execute: async (args, exec) => {
        const id = keyOf(exec && exec.agent)
        const prev = STATE.get(id)
        const state = normalizeState(args, new Date().toISOString(), prev)
        STATE.set(id, state)
        // 只回变更摘要：整卡每步会自动注入，回显一遍等于同一份内容占两份 token。
        return { ok: true, delta: renderWriteReceipt(prev, state) }
      },
    })

    // ---- 读状态卡 ----
    ctx.tools.register({
      name: 'lean_state_get',
      description: '读回本会话当前的状态卡。一般不需要调用——它每步都会自动注入到提示里。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: { type: 'object', properties: { card: { type: 'string' } } },
        render: (_args, value) => [{ type: 'text', text: String(value && value.card ? value.card : '（空）') }],
      },
      execute: async (_args, exec) => {
        const id = keyOf(exec && exec.agent)
        return { card: renderCard(STATE.get(id)) }
      },
    })

    // ---- 折叠历史 ----
    // 每步开始前量一次水位；到水位就把「旧历史」替换成一条带 seq 的路牌。
    // 真实用户消息和 skill 目录不折；失败只记日志，不阻断本步。
    ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
      if (signal && signal.aborted) return next()
      try {
        const plan = foldIfNeeded(ctx, agent)
        if (plan) {
          const id = keyOf(agent)
          const prev = STATE.get(id)
          STATE.set(id, {
            ...(prev || { traps: [], verified: [] }),
            folded: { start: plan.start, end: plan.end, session: id },
          })
        }
      } catch (err) {
        try {
          const msg = err && err.message ? err.message : String(err)
          if (ctx.logger && typeof ctx.logger.warn === 'function') ctx.logger.warn('[dsh-agent-lean] fold failed: ' + msg)
        } catch {
          /* 日志器不可用也不阻断 */
        }
      }
      return next()
    })

    // ---- 每步注入 ----
    // 注册在 agent scope 里：只有本 agent 的提示会被改，别的会话不受影响。
    ctx.on('agent/created', function (payload) {
      const agent = payload && payload.agent
      const id = keyOf(agent)
      const scoped = this
      try {
        scoped.inject(['systemPrompt'], (s) => {
          s.systemPrompt.context({
            name: 'lean:state-card',
            order: STATE_ORDER,
            text: () => renderCard(STATE.get(id)),
          })
        })
      } catch {
        /* 注入失败不阻断 agent 启动 */
      }
    })

    // ---- 清理 ----
    ctx.on('agent/disposed', function (payload) {
      const agent = payload && payload.agent
      STATE.delete(keyOf(agent))
    })
  },
}
