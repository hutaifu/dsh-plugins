// dsh-superagent-desk / lib/router.mjs —— 判定环（Router 不干活：只出决定，不碰执行）
//
// 两级过滤（抄官方 Fast/Slow Path，规则写成代码不写成提示词）：
//   1. Fast Path：可量化判据（tiers.classifyFast）。命中即定档，零 token 消耗。
//   2. Slow Path：没命中 ⇒ 交模型研判（本模块只产出「需要研判」的请求单，
//      由宿主半拿 LLM 跑，把结论喂回 decideSlow —— 模块本身不调模型，保持可测）。
//   3. 车道分配：tier.lanes 轮转 + 冷却（失败车道 10 分钟内不再选，治「拿挂了的渠道反复撞」）。
//   4. 影子闸：autonomy 不放行时 decision.shadow=true —— 票照样建、账照样记，dispatch 不执行。
import { classifyFast, laneCost } from './tiers.mjs';
import { canAct } from './autonomy.mjs';

const COOLDOWN_MS = 10 * 60 * 1000;

/**
 * @param {{tiers:object, autonomy:object, laneState:Map<string,{failAt:number}>, now?:()=>number}} env
 */
export function makeRouter(env) {
  const now = env.now ?? (() => Date.now());

  function pickLane(tier) {
    const lanes = env.tiers[tier]?.lanes ?? [];
    if (!lanes.length) return null;
    const fresh = lanes.filter((l) => {
      const s = env.laneState.get(l);
      return !s || now() - s.failAt > COOLDOWN_MS;
    });
    const pool = fresh.length ? fresh : lanes; // 全冷却也选（fail-open 派活，但记一笔）
    // ★ 排序两级键：先比价（免费永远压付费，主人 12-06 裁定「优先用免费的」），
    //   同价再比失败数。laneCost 未登记的车道按付费(2)保守计。
    pool.sort((a, b) => {
      const ca = laneCost(a), cb = laneCost(b);
      if (ca !== cb) return ca - cb;
      const sa = env.laneState.get(a);
      const sb = env.laneState.get(b);
      return (sa?.failCount ?? 0) - (sb?.failCount ?? 0);
    });
    return { lane: pool[0], allCooling: fresh.length === 0 };
  }

  /** Fast Path 判定。返回 {kind:'decided'|'need-slow', decision?, slowRequest?} */
  function decideFast(req) {
    const c = classifyFast(req, env.tiers);
    if (c.tier === null) {
      // 代码判不了 ⇒ Slow Path：给模型一张研判请求单（任务文本 + 候选档位说明）
      return {
        kind: 'need-slow',
        slowRequest: {
          text: String(req.text ?? '').slice(0, 2000),
          candidates: Object.entries(env.tiers).map(([t, v]) => ({ tier: t, label: v.label, note: v.costNote })),
          instruction: '只回一个 JSON：{"tier":"light|standard|heavy|vision","why":"一句话"}。判据：这活要不要真思考。不需要高智力的一律 light。',
        },
      };
    }
    return { kind: 'decided', decision: finalize(req, c) };
  }

  /** Slow Path 结论回流后定案（校验模型别乱给档）。 */
  function decideSlow(req, slow) {
    if (!slow || !env.tiers[slow.tier]) return { ok: false, error: `模型给了无效档 ${slow?.tier}` };
    const c = { tier: slow.tier, why: `模型研判：${slow.why ?? '无理由'}`, matched: [] };
    return { ok: true, decision: finalize(req, c) };
  }

  function finalize(req, c) {
    const pl = pickLane(c.tier);
    const gate = canAct(env.autonomy, 'dispatch');
    return {
      tier: c.tier,
      lane: pl?.lane ?? null,
      why: c.why,
      allCooling: pl?.allCooling ?? true,
      maxTurns: env.tiers[c.tier].maxTurns,
      // ★ 影子：闸门不放行 ⇒ 这不是失败，是「记下来，等复核」
      shadow: !gate.allowed,
      blockedReason: gate.allowed ? null : gate.reason,
      strength: req?.explicit === true ? 'explicit' : 'inferred',
    };
  }

  function markLaneFail(lane) {
    const s = env.laneState.get(lane) ?? { failCount: 0, failAt: 0 };
    s.failCount += 1;
    s.failAt = now();
    env.laneState.set(lane, s);
  }

  function markLaneOk(lane) {
    const s = env.laneState.get(lane);
    if (s) s.failCount = Math.max(0, s.failCount - 1); // 成功一次抵消一次失败
  }

  return { decideFast, decideSlow, markLaneFail, markLaneOk, pickLane };
}
