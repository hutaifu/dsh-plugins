// dsh-superagent-desk / lib/reaper.mjs —— 自我管理的核心一环
//
// 病灶（11-06 主人点破）：旧实现 dispatch 完就撒手，全押 worker 自觉调 sa_report。
// worker 不回报 → 票永远卡 running → 只能靠人盯。那还是「人管会话」。
//
// 这个模块补的不是提示词，是架构：派工后由宿主侧守着一个 worker 直到它停下，
// 然后自己收尸 —— 有回报的按回报，没回报的判「未回报」并回收，
// 最后 dispose 掉 worker 会话（会话不留在列表里占着）。
//
// ★ 全程不经过任何会话的上下文：它活在宿主进程里，只读写盘上的 ticket。
// ★ 所有异步出口包 catch —— 未捕获 rejection 会被 host 判成 fatal load failure。
import { setTimeout as delay } from 'node:timers/promises';

export const REAP_DEFAULTS = {
  // 等 worker 空闲的上限（毫秒）。到点还在跑 → 判超时回收，不无限等。
  idleTimeoutMs: 30 * 60 * 1000,
  // 回收后是否拆掉 worker 会话（释放列表位与资源）。默认拆 —— 「会话由模型管」的落点。
  disposeWorker: true,
  // ★ 最小宽限：即使观察到「空闲」，也先等这么久再从「未回报」下结论。
  //   理由（11-06 实测脆弱点）：whenIdle() 可能在 worker 刚建好、还没起步时就 resolve，
  //   那时票当然还没被 sa_report 改过 —— 立刻判失败会误杀一个正要干活的 worker。
  //   宽限期内 worker 还有机会自己回报；过了宽限仍然没回报，才算真空闲。
  minRunMs: 20 * 1000,
  // ★ 轮询 agent.status 的间隔。worker 从 running 掉回 idle 就说明这一轮结束了 ——
  //   这是比 whenIdle() 更硬的信号（上游报错退场也算）。见文件尾 pollSettled。
  pollEveryMs: 2 * 1000,
};

// ★ 2026-11-06 11:28：曾在此实现 pollSettled/waitUntilRunning（轮询 agent.status 当兜底），
//   已删除 —— 理由见 reapWorker 里那段回滚说明。whenIdle() 的契约已经包含重试期，
//   再按 status 判「结束」会把正在重试的 worker 误杀。

/**
 * 守一个 worker 直到它停下，然后自己收结果。
 * 不阻塞调用方（派工要立刻返回 ticket），所以调用方 fire-and-forget 即可。
 *
 * @param {object} p
 * @param {object} p.handle       agents.create 返回的 handle
 * @param {object} p.ticket       当前票（引用；store.transition 会改写它）
 * @param {object} p.store        ticket store
 * @param {Function} p.audit      审计落账
 * @param {object} [p.opts]
 * @param {Function} [p.persist]  票状态变更后落盘
 * @param {Function} [p.onReaped] 收尸后的回调（喂看板）
 */
export async function reapWorker({ handle, ticket, store, audit, opts = {}, persist, onReaped }) {
  const cfg = { ...REAP_DEFAULTS, ...opts };
  const agent = handle?.agent ?? handle;
  const startedAt = Date.now();
  let timedOut = false;
  let observedIdle = false;
  let settledByPoll = false; // true = 是轮询 status 发现它已停下（比 whenIdle 更硬的信号）

  try {
    if (agent && typeof agent.whenIdle === 'function') {
      // ★ 2026-11-06 11:28 回滚说明：我曾在 11:06 加了一个「轮询 agent.status」的兜底，
      //   理由是「一张票报 TRANSPORT 后一直挂 running」。那是误诊 ——
      //   whenIdle() 的契约是「等整个 agent 活动静默」，而 agent/request-error 带 retryPolicy，
      //   失败会被重试、重试期间仍是活跃活动，所以 whenIdle 本来就会等到最后。
      //   真实情况是那张票自己重试了 16 分钟后 done（reap.ok ms=975145），
      //   是**我**看单条 finish:error 就手工判了失败，杀了它。
      //   轮询 status 只会给「等重试」的正常 worker 多造一把刀 —— 已删。
      //   唯一需要的是超时上限，防真挂死。
      await Promise.race([
        agent.whenIdle(),
        delay(cfg.idleTimeoutMs).then(() => { timedOut = true; }),
      ]);
      observedIdle = !timedOut;
    } else {
      // ★ 观测不到「空闲」时不许猜。没有 whenIdle 的宿主/测试桩，只能等超时兜底；
      //   立刻判失败等于「观测不到就宣布它死了」，那比不跑更坏（会误杀正跑着的 worker）。
      await delay(cfg.idleTimeoutMs);
      timedOut = true;
    }
  } catch (e) {
    audit?.({ kind: 'reap.idle-error', ticketId: ticket.id, error: String(e?.message ?? e) });
  }

  // ★ 最小宽限：观察到「空闲」但还没到 minRunMs，说明这可能是「刚建好就空」的假空闲。
  //   再等余下的宽限期 —— 期间 worker 若自己回报，下面就会被认作已回报；否则才按真空闲处理。
  if (observedIdle && !timedOut) {
    const elapsed = Date.now() - startedAt;
    const remain = cfg.minRunMs - elapsed;
    if (remain > 0) {
      audit?.({ kind: 'reap.grace', ticketId: ticket.id, waitMs: remain, elapsedMs: elapsed });
      await delay(remain);
    }
  }

  // 判断 worker 有没有自己回报过：ticket.status 会被 sa_report 改掉。
  const reported = ticket.status === 'done' || ticket.status === 'failed' || ticket.status === 'waiting-person';

  try {
    if (!reported) {
      const why = timedOut
        ? `worker 超时（${Math.round(cfg.idleTimeoutMs / 1000)}s）且未回报`
        : settledByPoll
          ? 'worker 已停下（status 落回 idle）但未回报 —— 多半是异常退场'
          : 'worker 已空闲但未回报';
      const r = store.transition(ticket, 'failed', { error: why, reapedBy: 'host' });
      audit?.({ kind: 'reap.auto-fail', ticketId: ticket.id, reason: why, settledByPoll, elapsedMs: Date.now() - startedAt, ok: r?.ok !== false });
    } else {
      audit?.({ kind: 'reap.ok', ticketId: ticket.id, status: ticket.status, elapsedMs: Date.now() - startedAt });
    }
  } catch (e) {
    audit?.({ kind: 'reap.transition-error', ticketId: ticket.id, error: String(e?.message ?? e) });
  }

  // 收工拆会话：worker 不该留在会话列表里等主人清理。
  if (cfg.disposeWorker) {
    try {
      if (typeof handle?.dispose === 'function') await handle.dispose();
      audit?.({ kind: 'reap.disposed', ticketId: ticket.id });
    } catch (e) {
      audit?.({ kind: 'reap.dispose-error', ticketId: ticket.id, error: String(e?.message ?? e) });
    }
  }

  try { persist?.(); } catch { /* noop */ }
  try { onReaped?.({ ticket, reported, timedOut }); } catch { /* noop */ }
  return { reported, timedOut, status: ticket.status };
}
