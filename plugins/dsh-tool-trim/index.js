/**
 * dsh-tool-trim —— 用官方的 per-agent 工具限制，把「512 个会话里从未调用过」的工具
 * 从模型可见集合里去掉。
 *
 * ★ 为什么需要它（实测 2026-11-20）
 * --------------------------------
 * 当前会话每轮都发 92 个工具的 schema，合计 88,096 B ≈ 25,911 token。
 * 26 个工具在全部 512 个会话日志里一次都没被调用过，白占 15,577 B ≈ 4,581 token/轮。
 * 它们本身没问题，只是「此刻用不上」，应该在外部清单里待命，而不是每轮挂在模型眼前。
 *
 * ★ 为什么用 ctx.tools.restrict() 而不是关插件
 * -------------------------------------------
 * `ctx.tools.restrict({ allow })` 是 @deepseek-ai/dsh-tools 的官方接口：
 *   - 只在 agent 作用域上下文（agent.ctx）里调用，遮罩才只作用于该 agent
 *   - 限制相交；scope-local 注册的工具不受影响；返回精确的 disposer
 *   - 后到的工具（MCP 晚连、热插拔）默认可见 —— 这是从 deny 改成 allow 记法的关键
 *
 * ★ 2026-11-30 补强（对齐 dsh-tool-switch 的稳健做法）
 * ----------------------------------------------------
 *   1. 记「关闭集合」→ allow = restrictableNames − deny，后到工具默认可见
 *   2. 签名比对：allow 没变就不重装（每次重装都会让提示词前缀失效一次）
 *   3. tools/change 防抖重算：MCP 晚到、插件热插拔后 allow 可能过期
 *   4. ctx.effect 卸载撤销：插件卸载后不留遮罩
 *   5. agent/disposed 清理：会话结束释放记录
 * 审计日志与 fail-open（清单坏/接口缺 → 不裁）保持不变。
 */
import { readFileSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const name = 'dsh-tool-trim';

const HERE = dirname(fileURLToPath(import.meta.url));
export const Config = undefined;
const AUDIT_PATH = join(HERE, 'audit.log');

function audit(line) { try { appendFileSync(AUDIT_PATH, line + '\n', 'utf8'); } catch {} }

/** 读 deny 名单。读不到就不裁（宁可多付 token，也不要把工具全藏了）。 */
export function loadDenyList() {
  try {
    const parsed = JSON.parse(readFileSync(join(HERE, 'deny.json'), 'utf8'));
    const list = Array.isArray(parsed) ? parsed : parsed?.deny;
    if (!Array.isArray(list) || list.length === 0) return [];
    return list.filter((n) => typeof n === 'string' && n.length > 0);
  } catch (err) {
    console.warn('[dsh-tool-trim] 读不到 deny.json —— 不裁剪:', err?.message ?? err);
    return [];
  }
}

function sessionIdOf(agent) {
  const id = agent?.session?.id ?? agent?.id;
  return typeof id === 'string' ? id : undefined;
}

export function apply(ctx) {
  const denyList = loadDenyList();

  /** sessionId -> 活着的 agent */
  const live = new Map();
  /** sessionId -> { signature, dispose } */
  const installed = new Map();

  function viewOf(agent) {
    // DSH 0.4.x exposes the scoped view on the host tools service; older
    // builds exposed the same method through agent.ctx.tools. Support both.
    try {
      if (typeof ctx.tools?.view === 'function') return ctx.tools.view(agent);
      if (typeof agent?.ctx?.tools?.view === 'function') return agent.ctx.tools.view(agent);
    } catch { /* fail-open: no view means no restriction */ }
    return undefined;
  }

  /** 真正能被 restrict 遮掉的名字（继承的全局工具，不含 scope-local） */
  function restrictableOf(agent) {
    const v = viewOf(agent);
    return v?.restrictableNames instanceof Set ? v.restrictableNames : null;
  }

  /** 重算并重装。只有 allow 签名变了才真的动注册表。 */
  function syncSession(sessionId) {
    const agent = live.get(sessionId);
    if (!agent) { installed.delete(sessionId); return; }

    const restrictable = restrictableOf(agent);
    if (!restrictable) {
      audit(`${new Date().toISOString()} agent=${agent?.id ?? '?'} scope=? result=SKIP_NO_VIEW`);
      return;
    }
    // deny.json 是从 512 会话统计出来的，含当前环境不存在的工具名；只 restrict 本 scope 真实可见的。
    const effectiveDeny = denyList.filter((n) => restrictable.has(n));
    const missing = denyList.filter((n) => !restrictable.has(n));
    const allow = [...restrictable].filter((n) => !effectiveDeny.includes(n));
    if (allow.length === 0 || allow.length === restrictable.size) {
      // allow 为空 → restrict 抛错；allow 等于全集 → 没裁的必要，两者都跳过
      installed.delete(sessionId);
      audit(`${new Date().toISOString()} agent=${agent?.id ?? '?'} scope=? result=NOOP allow=${allow.length}/${restrictable.size}`);
      return;
    }
    // 签名只由「要隐藏的集合」决定：签名不变就不重装，避免无谓的提示词前缀失效
    const signature = effectiveDeny.slice().sort().join('\u0000');
    const current = installed.get(sessionId);
    if (current && current.signature === signature) return;
    if (current) { try { current.dispose(); } catch {} installed.delete(sessionId); }

    try {
      const dispose = agent.ctx.tools.restrict({ allow });
      installed.set(sessionId, { signature, dispose });
      const after = viewOf(agent);
      const afterVisible = after?.visible instanceof Map ? after.visible : null;
      const gone = effectiveDeny.filter((n) => !afterVisible || !afterVisible.has(n));
      const kept = effectiveDeny.filter((n) => afterVisible?.has(n));
      audit(`${new Date().toISOString()} agent=${agent?.id ?? '?'} ` +
        `restrictable=${restrictable.size} hidden=${gone.length} ` +
        `stillVisible=${kept.length} notInScope=${missing.length}` +
        (kept.length ? ` LEAK=${kept.join(',')}` : ''));
      console.log(`[dsh-tool-trim] agent "${agent?.id ?? '?'}" 隐藏 ${gone.length}/${denyList.length} 个从未调用的工具`);
    } catch (err) {
      console.warn('[dsh-tool-trim] restrict 失败（不裁）:', err?.message ?? err);
      audit(`${new Date().toISOString()} agent=${agent?.id ?? '?'} scope=? result=ERROR ${err?.message ?? err}`);
    }
  }

  function track(agent) {
    const sid = sessionIdOf(agent);
    if (!sid) return;
    live.set(sid, agent);
    syncSession(sid);
  }
  function forget(agent) {
    const sid = sessionIdOf(agent);
    if (!sid) return;
    live.delete(sid);
    const cur = installed.get(sid);
    if (cur) { try { cur.dispose(); } catch {} installed.delete(sid); }
  }

  // 无论清单读不读得到，都先注册回调（清单坏时正确行为是「注册了但不裁」）
  ctx.on('agent/created', (payload) => {
    const agent = payload?.agent ?? payload;
    if (agent == null) return;
    try { track(agent); } catch (err) { audit(`${new Date().toISOString()} track failed ${err?.message ?? err}`); }
  });
  ctx.on('agent/disposed', (payload) => {
    const agent = payload?.agent ?? payload;
    if (agent == null) return;
    try { forget(agent); } catch { /* 清理不抛 */ }
  });

  // 工具集合变化（MCP 晚连、插件热插拔）后 allow 可能过期：防抖重算
  let resyncTimer;
  ctx.effect(() => () => clearTimeout(resyncTimer), 'tool-trim: resync timer');
  ctx.on('tools/change', () => {
    clearTimeout(resyncTimer);
    resyncTimer = setTimeout(() => {
      for (const sid of [...live.keys()]) { try { syncSession(sid); } catch {} }
    }, 250);
    resyncTimer.unref?.();
  });

  // 插件卸载：撤掉自己装的所有遮罩，会话能力立即恢复
  ctx.effect(() => () => {
    for (const [, rec] of installed) { try { rec.dispose(); } catch {} }
    installed.clear();
    live.clear();
  }, 'tool-trim: restrictions');

  // 激活前已存在的会话也接上
  try { for (const agent of ctx.agents?.list?.() ?? []) track(agent); } catch {}
}

export default { name, apply };
