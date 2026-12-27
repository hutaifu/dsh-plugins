// dsh-superagent-desk / lib/tickets.mjs —— Ticket + 不可变 Mandate 状态机
//
// 抄官方 super-agent 原型的领域模型（思想，非代码）：
//   - Ticket：已受理的工作单元。只有 triage（判定环）能创建。
//   - Mandate：accept 时固化的授权书 —— 档位(tier)、车道、范围、strength(明确/推断)、
//     规则命中、发放时的 autonomy 快照。**不可变**：之后改配置不影响已发的票；
//     要扩权 = 开新票，旧凭证永远不改。
//   - 「等人」是一等公民状态：waiting-person 不是错误，是可恢复态。
//   - 执行者不可自证：worker 说「做完了」不算数，必须有产出凭据（evidence）才算 done。
//
// 存储：tickets.jsonl 全量追加（每票最新一行为准）+ 状态快照由调用方落 tickets-state.json。
// 单进程内用 Map 做当前态，jsonl 是不可变历史。
import { iso, appendJsonl, tailJsonl, readJsonSafe, writeJsonAtomic } from './store.mjs';

export const STATUSES = [
  'submitted',    // 刚进来，还没判
  'triaged',      // 判完档（有 tier 了），影子模式停在这
  'would-dispatch', // 影子档记的账：本应派给 X —— 人工复核这条后再升 act
  'dispatched',   // 派出去了（记了 worker 引用）
  'running',      // worker 在跑（有心跳/产出更新）
  'waiting-person', // 等人类回答/验收（一等公民态，不是失败）
  'done',         // 有产出凭据地完成
  'failed',       // 跑砸了（带 error）
  'cancelled',    // 人显式 stop（执行者不能自己宣布这个）
  'archived',
];

/** 终态：不再自动流转。 */
export const FINAL = new Set(['done', 'failed', 'cancelled', 'archived']);

export function makeTicketStore(ticketsFile, audit = null) {
  let seq = 0;

  /** 受理：建票 + 固化 mandate。mandate 一旦返回就不再改。 */
  function accept(req, decision, { strength = 'explicit', rule = null, autonomySnapshot = null } = {}) {
    const id = `t${Date.now().toString(36)}-${(++seq).toString(36)}`;
    const ticket = {
      id,
      at: iso(),
      status: decision.shadow ? 'would-dispatch' : 'triaged',
      req,                       // 原始诉求 {text, files?, needsVision?, source?}
      mandate: Object.freeze({   // ★ 不可变凭证
        ticketId: id,
        tier: decision.tier,
        lane: decision.lane,
        strength,                // explicit=人点的头 / inferred=规则推断的
        rule,                    // 命中的判据（why 给人看）
        maxTurns: decision.maxTurns ?? null,
        autonomy: autonomySnapshot, // 放行瞬间的闸门快照（事后能回答「当时是什么档」）
        issuedAt: iso(),
      }),
      worker: null,              // {kind:'subagent'|'session', ref, startedAt}
      events: [],                // 状态流转史
      evidence: null,            // done 必须有：{kind:'file'|'output'|'log', ref}
      result: null,
    };
    record(ticket, 'accept', { shadow: decision.shadow === true, why: decision.why });
    return ticket;
  }

  /** 状态流转（唯一入口）。from 校验防跳变；写 jsonl + 审计。 */
  function transition(ticket, to, detail = {}) {
    if (!STATUSES.includes(to)) return { ok: false, error: `未知状态 ${to}` };
    const from = ticket.status;
    if (FINAL.has(from)) return { ok: false, error: `终态 ${from} 不可流转（要重开就建新票）` };
    // 合法流转表：治「跳状态」—— dispatched 直接跳 done 是不许的（缺 running）
    const legal = {
      submitted: ['triaged', 'would-dispatch', 'cancelled'],
      triaged: ['dispatched', 'waiting-person', 'cancelled', 'failed'],
      'would-dispatch': ['triaged', 'archived', 'cancelled'], // 人工复核升 act 后重回 triaged 再派
      dispatched: ['running', 'waiting-person', 'failed', 'cancelled'],
      running: ['waiting-person', 'done', 'failed', 'cancelled'],
      'waiting-person': ['running', 'done', 'cancelled', 'failed'],
    };
    if (!(legal[from] ?? []).includes(to)) {
      return { ok: false, error: `非法流转 ${from} → ${to}` };
    }
    // ★ done 的硬门槛：执行者不可自证。没有 evidence 不许 done。
    if (to === 'done' && !detail.evidence) {
      return { ok: false, error: 'done 需要产出凭据 evidence（不信「我没事」，去看它有没有产出）' };
    }
    ticket.status = to;
    if (detail.evidence) ticket.evidence = detail.evidence;
    if (detail.result) ticket.result = detail.result;
    if (detail.worker) ticket.worker = { ...ticket.worker, ...detail.worker };
    record(ticket, to, detail);
    return { ok: true, ticket };
  }

  function record(ticket, action, detail) {
    ticket.events.push({ at: iso(), action, ...detail });
    appendJsonl(ticketsFile, { ticketId: ticket.id, seq: ticket.events.length, at: iso(), action, status: ticket.status, ticket });
    if (audit) audit({ kind: 'ticket', ticketId: ticket.id, action, status: ticket.status });
  }

  /** 从 jsonl 重建当前态（每票取最后一行）。 */
  function reload() {
    const lines = tailJsonl(ticketsFile, Number.MAX_SAFE_INTEGER);
    const byId = new Map();
    for (const l of lines) if (l?.ticketId && l?.ticket) byId.set(l.ticketId, l.ticket);
    return byId;
  }

  function snapshot(byId) {
    const list = [...byId.values()];
    return {
      updatedAt: iso(),
      count: list.length,
      byStatus: list.reduce((m, t) => { m[t.status] = (m[t.status] ?? 0) + 1; return m; }, {}),
      byTier: list.reduce((m, t) => { const k = t.mandate?.tier ?? '?'; m[k] = (m[k] ?? 0) + 1; return m; }, {}),
      open: list.filter((t) => !FINAL.has(t.status)).map((t) => ({ id: t.id, status: t.status, tier: t.mandate?.tier, text: String(t.req?.text ?? '').slice(0, 80), at: t.at })),
    };
  }

  return { accept, transition, reload, snapshot, record };
}
