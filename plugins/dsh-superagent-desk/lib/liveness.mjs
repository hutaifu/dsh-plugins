// dsh-superagent-desk / lib/liveness.mjs —— 失败环（比「不跑」更坏的是「在跑，但报假信」）
//
// ★ 2026-11-06 改判据：原来的「连续 N 周期没写出新状态 ⇒ 停摆」是**错的尺子**。
//   它把「看板闲着」和「看板死了」判成同一件事。今天它报了 5 次假警，其中两次
//   发生在 worker 正在正常干活的时候（票在 running，10 分钟没回报，被当成停摆）。
//   空闲时没有票可写，本来就不该有新状态 —— 那是正常，不是失败。
//
// 新的判据分两问，各问各的：
//   ① 有票在飞吗？（dispatched / running）
//      没有 → 空闲。不报警，一个都不报。看板本来大部分时间就该是安静的。
//   ② 有票在飞，那它有多久没推进了？
//      短 → 正常在干活，不报警（长任务本来就慢）。
//      超过 inFlightCycles → 连 reaper 的耐心都过了，说明**守工的那个也坏了** —— 这才报。
//
// ★ 为什么阈值要压在 reaper 之上：reaper 已经是「worker 多久没动静就判失败」的那道闸。
//   看板这一层再去喊一次更短的，只会喊出假警。所以这里只在 reaper 也失灵的场合响。
//
// 同一段停摆只喊一次（否则每轮一条，人会直接把通道关掉）；状态一推进自动解除。
// 从没写出过状态 ⇒ never-started，不喊停摆（新装第一天不该误报）。
import { iso, readJsonSafe, writeJsonAtomic } from './store.mjs';

export const DEFAULT_CYCLES = 3;
/** 在飞的票超过这么多周期没推进才喊 —— 默认 60×30s=30min，与 reaper 的 idleTimeout 对齐。 */
export const DEFAULT_IN_FLIGHT_CYCLES = 60;
/** 哪些状态算「有活在飞」。would-dispatch / done / failed 都不算。 */
const IN_FLIGHT = new Set(['dispatched', 'running']);

/**
 * @param {Function} stateFile () => 状态 json 路径（含 lastStateWriteAt / open）
 * @param {Function} [alertFn] (entry) => void
 */
export function makeLiveness(stateFile, alertFn = null, { cycles = DEFAULT_CYCLES, inFlightCycles = DEFAULT_IN_FLIGHT_CYCLES } = {}) {
  /**
   * 每轮 tick 调一次。
   * @param {number} now ms
   * @param {number} intervalMs 采样周期（取最短 job 间隔）
   * @returns {{known:boolean, stalled:boolean, idle:boolean, missedCycles:number, inFlight:number, message?:string}}
   */
  function check(now = Date.now(), intervalMs = 60_000) {
    const { value } = readJsonSafe(stateFile(), { defaultValue: null });
    const lastRaw = value?.lastStateWriteAt ?? null;
    const last = lastRaw ? Date.parse(lastRaw) : null;
    const prevStalled = value?.liveness?.stalled === true;
    const open = Array.isArray(value?.open) ? value.open : [];
    const inFlight = open.filter((t) => IN_FLIGHT.has(t?.status));
    const result = { known: false, stalled: false, idle: false, missedCycles: 0, inFlight: inFlight.length };

    if (last === null) {
      // 从没写出过状态：never-started。第一次写状态前不报警。
      result.reason = 'never-started';
      result.idle = inFlight.length === 0;
    } else {
      result.known = true;
      const missed = Math.floor((now - last) / intervalMs);
      result.missedCycles = Math.max(0, missed);
      if (inFlight.length === 0) {
        // ① 没活干 → 空闲。空闲不是停摆，绝不报警。
        result.idle = true;
      } else {
        // ② 有活干 → 只有久到超过 reaper 的耐心才喊（那时是守工的那个坏了）。
        result.stalled = missed >= inFlightCycles;
      }
    }

    if (result.stalled && !prevStalled) {
      const ids = inFlight.map((t) => t.id).slice(0, 5).join(',');
      result.message = `有 ${inFlight.length} 张票在飞（${ids}），已 ${result.missedCycles} 个周期（每 ${Math.round(intervalMs / 1000)}s）没有推进 —— 超过守工阈值，疑似 reaper 也失灵`;
      if (alertFn) alertFn({ level: 'error', source: 'sa-liveness', message: result.message, detail: { missedCycles: result.missedCycles, inFlightCycles, tickets: inFlight.map((t) => t.id) } });
    }

    // 把本次读数落回状态（liveness 段），供下一轮比对「是否首次喊」
    try {
      const cur = readJsonSafe(stateFile(), { defaultValue: {} }).value ?? {};
      cur.liveness = {
        stalled: result.stalled,
        idle: result.idle,
        missedCycles: result.missedCycles,
        inFlight: result.inFlight,
        threshold: cycles,
        inFlightCycles,
        intervalMs,
        lastAlertAt: result.stalled && !prevStalled ? iso(now) : (result.stalled ? (value?.liveness?.lastAlertAt ?? null) : null),
        checkedAt: iso(now),
      };
      writeJsonAtomic(stateFile(), cur);
    } catch { /* 读数落盘失败不影响本轮判定 */ }

    return result;
  }

  /** 每轮 tick 成功落盘时调：推进 lastStateWriteAt（= 「有票推进过」的产出心跳）。 */
  function markAlive(now = Date.now()) {
    try {
      const cur = readJsonSafe(stateFile(), { defaultValue: {} }).value ?? {};
      cur.lastStateWriteAt = iso(now);
      writeJsonAtomic(stateFile(), cur);
      return true;
    } catch {
      return false;
    }
  }

  return { check, markAlive };
}
