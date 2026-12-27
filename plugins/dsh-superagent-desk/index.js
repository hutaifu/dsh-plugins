// dsh-superagent-desk / index.js —— 宿主半：统一看板 + 分任务分模型调度 + 影子闸
//
// 三条血泪铁律（11-04 pet-bridge 炸应用换来的，逐条落在这里）：
//   ① web 端口绝不写死 —— 每次请求现取 ctx.webServer.port；
//   ② 摸任何 ctx 服务前先进 inject 名单；未声明的属性一律不碰；
//   ③ 所有异步出口包 catch —— 未捕获 rejection = 宿主判 fatal load failure，整个应用起不来。
//
// 分工是架构层的：本插件的 apply() 只做「判定 + 派单 + 记账」，执行永远在 worker 会话里。
export const name = 'dsh-superagent-desk';
// tools 有活例（dsh-feiyu-voice index.mjs:32 顶层 inject=['tools','webServer']，say 工具已可用）。
// agents 不进顶层 inject：vcp-memory:330 实测它是「ctx.inject(['agents'], scope=>...)」回调式软取，
// 顶层名字若解析不到会让整插件被 skip（正是这插件从未激活的嫌疑）。改成 ctx.get('agents') 运行期软取：
// 取不到只禁「真派工」，影子记账与看板照常。
export const inject = ['webServer', 'tools'];

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { iso, writeJsonAtomic, readJsonSafe } from './lib/store.mjs';
import { makeAudit, tailAudit, verifyAuditFile } from './lib/audit.mjs';
import { readAutonomy, setMode, setAuto, canAct, describe as describeAutonomy, selfManagedState } from './lib/autonomy.mjs';
import { loadTiers, LANE_NOTES, TIER_ORDER } from './lib/tiers.mjs';
import { makeTicketStore } from './lib/tickets.mjs';
import { makeRouter } from './lib/router.mjs';
import { makeLiveness } from './lib/liveness.mjs';
import { reapWorker, REAP_DEFAULTS } from './lib/reaper.mjs';

const PLUGIN = 'dsh-superagent-desk';
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));

// 模块级面包屑：import 成功就写盘。判据在重启后看这个文件 ——
// 有字 = 模块被 import 了，死在 inject/apply 之间（服务名解析问题）；
// 没这个文件 = import 本身失败（模块/依赖解析问题）。猜是猜不出来的，让它自己交代。
try {
  fs.appendFileSync(path.join(os.homedir(), '.dsh', 'sa-load-trace.log'),
    `${iso()} module-evaluated ${PLUGIN}\n`);
} catch { /* 面包屑本身不许把模块带崩 */ }

function safe(fn, label, log) {
  try { return fn(); } catch (e) { try { log(`[${PLUGIN}] ${label} 异常：${e?.message ?? e}`); } catch { /* noop */ } return undefined; }
}

export function apply(ctx, config = {}) {
  try { fs.appendFileSync(path.join(os.homedir(), '.dsh', 'sa-load-trace.log'), `${iso()} apply-entered\n`); } catch { /* noop */ }
  const log = (m) => safe(() => ctx.logger?.debug?.(`[${PLUGIN}] ${m}`), 'log', () => {});
  const home = config.home ?? path.join(os.homedir(), '.dsh', 'superagent');
  safe(() => fs.mkdirSync(home, { recursive: true }), 'mkdir', log);

  const P = {
    autonomy: path.join(home, 'autonomy.json'),
    settings: path.join(home, 'settings.json'),
    tickets: path.join(home, 'tickets.jsonl'),
    state: path.join(home, 'desk-state.json'),
    alert: path.join(home, 'sa-alert.log'),
    auditMonth: () => path.join(home, 'audit', `${new Date().toISOString().slice(0, 7)}.jsonl`),
  };
  const alert = (entry) => safe(() => fs.appendFileSync(P.alert, `${iso()} ${entry.level ?? 'info'} [${entry.source ?? PLUGIN}] ${entry.message}\n`), 'alert', log);
  const audit = makeAudit(P.auditMonth, (m) => alert({ level: 'warn', source: 'audit', message: m }));

  const store = makeTicketStore(P.tickets, audit);
  // 落默认 autonomy 文件（缺则建；有则不动）——「装在、会动、没人叫」的反制：状态必须在盘上可见。
  safe(() => { if (!fs.existsSync(P.autonomy)) writeJsonAtomic(P.autonomy, selfManagedState()); }, 'autonomy-init', log);
  // 失败环：判据是「有票在飞、且久到超过守工阈值」才喊（空闲不喊 —— 空闲不是停摆，见 lib/liveness.mjs 头注）
  const liveness = makeLiveness(() => P.state, (e) => { alert(e); audit({ kind: 'alert', ...e }); }, {
    cycles: config.livenessCycles ?? 3,
    inFlightCycles: config.livenessInFlightCycles ?? 60,
  });
  const laneState = new Map(); // 进程内冷却表（重启清零可接受）
  let byId = safe(() => store.reload(), 'reload', log) ?? new Map();
  let defineTool = null;
  let reentr = false;

  // ── 任务环：提交 → 判 → （影子记账 / 真派 worker） ─────────────────────
  async function processTicket(req) {
    const autonomy = readAutonomy(P.autonomy).state;
    const router = makeRouter({ tiers: loadTiers(P.settings), autonomy, laneState });
    let d = router.decideFast(req);
    if (d.kind === 'need-slow') {
      // Slow Path：交模型研判。宿主侧用「本会话之外的轻判定」= 先按 standard 兜底记账，
      // 不在这里同步等 LLM（看板不能因为一个票的研判卡住；模型研判交给 router 会话自己发起）。
      // ★ 兜底档也走 router.pickLane（12-06）：以前写死 standard.lanes[0]，
      //   等于 Fast Path 无命中就固定吃付费车道第一名 —— 和「优先免费的」裁定相反。
      d = (() => {
        const tiersNow = loadTiers(P.settings);
        const pl = router.pickLane('standard') ?? { lane: tiersNow.standard.lanes[0] };
        return { kind: 'decided', decision: { tier: 'standard', lane: pl.lane, why: 'Fast Path 无命中，默认 standard、车道免费优先（可人工改档重开）', shadow: !canAct(autonomy, 'dispatch').allowed, blockedReason: canAct(autonomy, 'dispatch').reason, strength: 'inferred', maxTurns: 40 } };
      })();
    }
    const decision = d.decision;
    const ticket = store.accept(req, decision, {
      strength: decision.strength ?? 'inferred',
      rule: decision.why,
      autonomySnapshot: { mode: autonomy.mode, dispatch: autonomy.auto?.dispatch === true },
    });
    byId.set(ticket.id, ticket);
    persistDesk();
    if (decision.shadow) {
      audit({ kind: 'ticket.would-dispatch', ticketId: ticket.id, tier: decision.tier, lane: decision.lane, reason: decision.blockedReason });
      return { ticket, dispatched: false, shadow: true, reason: decision.blockedReason };
    }
    // 真派：起 worker 会话（Router 不干活 —— 执行永远在别的会话里）
    const dispatched = await dispatchWorker(ticket, decision).catch((e) => {
      safe(() => store.transition(ticket, 'failed', { error: e?.message ?? String(e) }), 'transition', log);
      persistDesk();
      return null;
    });
    if (!dispatched) router.markLaneFail(decision.lane);
    return { ticket, dispatched: !!dispatched, shadow: false };
  }

  /**
   * worker 的工作目录。规矩：宿主要的是「validated absolute cwd」，所以这里先验再传。
   * 优先级：config.workerCwd → 本插件所在的工作区 → 不传（宁可缺，不传个坏路径）。
   * 不传的后果是会话落进 sessions\_no-cwd\（实测就是这样），所以验不过要留痕。
   * ★ 排除：插件若被装进 profile 的 node_modules 下，dirname 会退成 node_modules ——
   *   那不是工作区，传出去等于把 worker 关进仓库目录里。这种候选一律跳过。
   */
  function resolveWorkerCwd() {
    const cand = [];
    const cfg = config.workerCwd;
    if (typeof cfg === 'string' && cfg.trim()) cand.push(path.resolve(cfg.trim()));
    const ws = path.dirname(PLUGIN_DIR);
    if (ws) cand.push(path.resolve(ws));
    for (const c of cand) {
      try {
        if (!path.isAbsolute(c)) continue;
        const base = path.basename(c).toLowerCase();
        if (base === 'node_modules' || base === 'profiles') continue; // 不是工作区
        if (fs.statSync(c).isDirectory()) return c;
      } catch { /* 下一个候选 */ }
    }
    safe(() => audit({ kind: 'worker.cwd-missing', ticket: null, cand: cand.slice(0, 3) }), 'audit', log);
    return null;
  }

  /**
   * worker 该套哪个 preset。默认 standard —— 只有 standard 带全套文件工具
   * （write / edit / read / glob / grep / pwsh）。minimal 只给一个持久 shell，
   * 而 terminal_open 在本机实测起不来（PTY shell exited during startup）。
   * config.agentPreset 可覆盖；传 '' 或 false 表示不套 preset（回到空壳子，仅调试用）。
   */
  function resolveAgentPreset() {
    const cfg = config.agentPreset;
    if (cfg === false || (typeof cfg === 'string' && !cfg.trim())) {
      safe(() => audit({ kind: 'worker.preset-skipped', ticket: null }), 'audit', log);
      return null;
    }
    return typeof cfg === 'string' ? cfg.trim() : 'standard';
  }

  async function dispatchWorker(ticket, decision) {
    const [provider, ...rest] = String(decision.lane ?? '').split('/');
    const model = rest.join('/');
    if (!provider || !model) throw new Error(`车道名不合法：${decision.lane}`);
    const sessionId = `sa-worker-${ticket.id}`;
    const agents = typeof ctx.get === 'function' ? ctx.get('agents') : null;
    if (!agents || typeof agents.create !== 'function') throw new Error('本机宿主没有可用的 agents 服务，真派工被禁（影子记账不受影响）');
    // ★ worker 也要有明确的工作目录：不传 meta.cwd，会话会被塞进 sessions\_no-cwd\，
    //   相对路径全无依据（实测 tmw4bbwgg-1 就是这样落盘 50KB 的）。
    //   CreateAgentOptions.meta.cwd = 宿主要求的「validated absolute cwd」，所以这里先自检再传。
    const cwd = resolveWorkerCwd();
    // ★ 必须带 agentPreset，否则 worker 是个「空壳子」。
    //   实测 tmw4eibjw-1 / tmw4f9igg-1：不给 preset 时会话 header 无 agentPreset 字段，
    //   工具表 116 条全是插件工具（bili / nuphus / mnemon / sa_*），
    //   却**没有 write / edit / read / glob / grep / pwsh** —— 文件类工具一个都没有。
    //   后果：T02「写一行字」这种活，worker 只能去 terminal_open（PTY 起不来）
    //   → subagent_codex（initialize 失败）→ spawn_teammate，绕一圈 20 分钟零产出。
    //   而 tmw4dvkrp-1 侥幸成功，是因为它绕去桌面操控（desktop_input 往真 PowerShell 窗口打字）；
    //   那是 17 步、靠截图 OCR 自证 —— 不是可依赖的路。
    //   对照组：lead 自己的 header 有 "agentPreset":"standard"，116 工具 + 全套文件工具。
    //   证据：session header 对比；preset 定义见 dsh-agent-presets/presets/standard/preset.yml
    //   「支持文件编辑、Shell、文件与网页检索」。
    //   preset id 可被 config.agentPreset 覆盖，默认 standard。
    //   ★★ 关键：只传 meta.agentPreset 是**不够的**。
    //   meta.agentPreset 只是写进 session header 的元数据（agent-preset projection 从
    //   header.agentPreset 读，见 dsh-agent-presets/lib/index.js:1074），
    //   真正把 agent 挂到 preset 上的动作是 CreateAgentOptions.setup 里调
    //   agentPresets.mount(agentCtx, id) —— 它把 agent 的 scope key 绑到该 preset
    //   的 standing composition 上（index.js:1499 `async mount(agentCtx, id)`）。
    //   不调 mount = 只是「记了个名字」，一个插件都没装进来。11:41 实测：
    //   只加 meta 之后新票 tmw4fgb4n-2 的 header 仍无 agentPreset、仍无 write 工具。
    const agentPreset = resolveAgentPreset();
    const presets = typeof ctx.get === 'function' ? ctx.get('agentPresets') : null;
    const presetSetup =
      agentPreset && presets && typeof presets.mount === 'function'
        ? async (agentCtx) => { await presets.mount(agentCtx, agentPreset); }
        : undefined;
    if (agentPreset && presetSetup === undefined) {
      safe(() => audit({ kind: 'worker.preset-unavailable', ticket: ticket.id, agentPreset }), 'audit', log);
    }
    const handle = await agents.create({
      sessionId,
      ...(cwd || agentPreset ? { meta: { ...(cwd ? { cwd } : {}), ...(agentPreset ? { agentPreset } : {}) } } : {}),
      ...(presetSetup ? { setup: presetSetup } : {}),
      agentOptions: { provider, model },
    });
    const a = handle?.agent ?? handle;
    if (!a || typeof a.steer !== 'function') throw new Error('agents.create 没拿到可 steer 的 agent');
    safe(() => store.transition(ticket, 'dispatched', { worker: { kind: 'agent', ref: sessionId, provider, model } }), 'transition', log);
    safe(() => store.transition(ticket, 'running', {}), 'running', log);
    const brief = [
      `[superagent 工单 ${ticket.id}] 你是 worker，只做这一张票，别管看板别的。`,
      `任务：${ticket.req.text}`,
      `档位 ${ticket.mandate.tier}（理由：${ticket.mandate.rule}）。最多 ${ticket.mandate.maxTurns ?? 40} 步。`,
      '做完必须调 sa_report 工具回报：ticketId、result（一段话说清交付）、evidence（产出文件路径或命令输出摘要 —— 没有凭据不许说完成）。',
      '需要人拍板就调 sa_ask；干砸了如实 sa_report 失败，别粉饰。',
    ].join('\n');
    const llm = await loadLlm();
    const msg = llm.createUserMessage({
      content: [{ type: 'text', text: brief }],
      source: { kind: `plugin:${PLUGIN}`, form: 'notice', summary: `superagent 工单 ${ticket.id}` },
    });
    const src = msg?.source;
    const srcOk = src && typeof src === 'object' && !Array.isArray(src) && typeof src.kind === 'string' && src.kind.length > 0 && src.kind !== 'plugin';
    if (!srcOk) throw new Error('source.kind 自检没过，拒绝发送（会写坏会话）');
    a.steer(msg);
    persistDesk();

    // ★ 自我管理：派完立刻有人守着。worker 停下（回报 / 超时 / 空转完）后自动收尸并拆会话。
    //   不等人来清理 —— 会话的生命周期由宿主侧闭环，而不是靠主人盯着列表。
    //   fire-and-forget：绝不让派工被等待拖慢（派工要立刻返回 ticket）。
    void reapWorker({
      handle,
      ticket,
      store,
      audit,
      opts: {
        idleTimeoutMs: Number(config.reapIdleTimeoutMs ?? REAP_DEFAULTS.idleTimeoutMs),
        disposeWorker: config.reapDisposeWorker !== false,
        minRunMs: Number(config.reapMinRunMs ?? REAP_DEFAULTS.minRunMs),
        pollEveryMs: Number(config.reapPollEveryMs ?? REAP_DEFAULTS.pollEveryMs),
      },
      persist: persistDesk,
      onReaped: ({ ticket: t, reported, timedOut }) => {
        safe(() => log(`收工 ${t.id}：${reported ? `worker 已回报（${t.status}）` : timedOut ? '超时未回报→判失败' : '空闲未回报→判失败'}`), 'reap-log', log);
        // 只在真失败时标车道失败；成功回报不该被记成坏车道（否则好车道会被自己拉黑）。
        if (!reported || t.status !== 'done') safe(() => makeRouter({ tiers: loadTiers(P.settings), autonomy: readAutonomy(P.autonomy).state, laneState }).markLaneFail(decision.lane), 'lane', log);
      },
    }).catch((e) => { safe(() => audit({ kind: 'reap.crash', ticketId: ticket.id, error: String(e?.message ?? e) }), 'audit', log); });
    return handle;
  }

  // 动态取包入口：读 package.json 的 main，用 pathToFileURL（Windows 裸路径 import 必挂，这是本机实测坑）
  async function importHostPkg(name) {
    const candidates = [];
    const profiles = path.join(os.homedir(), '.dsh', 'profiles');
    if (fs.existsSync(profiles)) {
      candidates.push(path.join(profiles, 'node_modules', '@deepseek-ai', name));
      for (const d of fs.readdirSync(profiles)) {
        const p = path.join(profiles, d, 'node_modules', '@deepseek-ai', name);
        if (fs.existsSync(p)) candidates.push(p);
      }
    }
    candidates.push(path.join(path.dirname(PLUGIN_DIR), name));
    for (const c of candidates) {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(c, 'package.json'), 'utf8'));
        const main = pkg.main || 'index.js';
        return await import(pathToFileURL(path.join(c, main)).href);
      } catch { /* 下一个候选 */ }
    }
    // 最后试裸名（真被 link: 解析到时可用）
    return await import(name);
  }

  async function loadLlm() {
    if (apply._llm) return apply._llm;
    apply._llm = await importHostPkg('dsh-llm');
    return apply._llm;
  }

  function persistDesk() {
    if (reentr) return; reentr = true;
    try {
      const snap = store.snapshot(byId);
      const st = readJsonSafe(P.state, { defaultValue: {} }).value ?? {};
      Object.assign(st, snap, { liveness: st.liveness ?? null });
      writeJsonAtomic(P.state, st);
      liveness.markAlive();
    } catch (e) {
      alert({ level: 'warn', source: 'desk', message: `状态落盘失败：${e?.message ?? e}` });
    } finally { reentr = false; }
  }

  // ── 工具（tools 服务；defineTool 动态取，optional peer） ────────────────
  async function getDefineTool() {
    if (defineTool) return defineTool;
    const mod = await importHostPkg('dsh-tools');
    defineTool = mod.defineTool;
    if (!defineTool) throw new Error('dsh-tools 里没有 defineTool 导出');
    return defineTool;
  }

  // 宽松输出 schema（本机实测坑 2016-10-26 修正记：严格 schema 的 required 关键字会让整条插件不激活）
  const looseOutput = (renderText) => ({
    schema: { type: 'object', properties: {}, additionalProperties: true },
    render: (_args, value) => [{ type: 'text', text: renderText(value) }],
  });
  const toolDefs = [
    {
      name: 'sa_submit',
      description: '向 superagent 派一张工单。派单即自主：宿主按「分任务分模型」自动定档并直接起 worker 会话（机械活走免费/便宜车道，硬骨头才上强推理），worker 跑完由宿主自动收结果并拆会话，全程不需要人放行。想只看不动，用 sa_gate mode=observe。',
      parameters: {
        text: { type: 'string', description: '任务描述（一句话说清要做什么、产出是什么）' },
        files: { type: 'number', description: '预计涉及文件数（帮判档）' },
        needs_vision: { type: 'boolean', description: '是否要看图' },
        explicit: { type: 'boolean', description: '主人当场点名要干的活传 true（mandate strength=explicit）' },
      },
      output: looseOutput((v) => `票 ${v.ticketId}：档 ${v.tier ?? '?'} → ${v.lane ?? '?'} · ${v.status}${v.shadow ? '（影子记账，未执行）' : v.dispatched ? '（已派 worker）' : ''}`),
      async execute(args) {
        const r = await processTicket({ text: String(args?.text ?? ''), files: args?.files, needsVision: args?.needs_vision, explicit: args?.explicit === true, source: 'tool' });
        return { ticketId: r.ticket.id, tier: r.ticket.mandate.tier, lane: r.ticket.mandate.lane, status: r.ticket.status, dispatched: r.dispatched, shadow: r.shadow, reason: r.reason ?? null, why: r.ticket.mandate.rule };
      },
    },
    {
      name: 'sa_report',
      description: 'worker 完工回报。done 必须带 evidence（产出文件路径/命令输出摘要）—— 执行者不可自证，没有凭据不算完成。',
      parameters: {
        ticket_id: { type: 'string' },
        result: { type: 'string', description: '交付内容一段话' },
        evidence: { type: 'string', description: '产出凭据：文件路径 或 可核对的命令输出摘要' },
        failed: { type: 'boolean', description: '干砸了传 true 并说 error' },
        error: { type: 'string' },
      },
      output: looseOutput((v) => (v.ok ? `票 ${v.ticket_id ?? ''} 记为 ${v.status}` : `回报被拒：${v.error}`)),
      async execute(args) {
        const tk = byId.get(String(args?.ticket_id ?? ''));
        if (!tk) return { ok: false, error: `票 ${args?.ticket_id} 不存在` };
        const to = args?.failed ? 'failed' : 'done';
        const r = safe(() => store.transition(tk, to, {
          result: args?.result ?? null,
          evidence: args?.evidence ? { kind: 'report', ref: String(args.evidence).slice(0, 2000) } : undefined,
          error: args?.error ?? null,
        }), 'transition', log);
        if (r && !r.ok) return { ok: false, error: r.error };
        if (!args?.failed) safe(() => makeRouter({ tiers: loadTiers(P.settings), autonomy: readAutonomy(P.autonomy).state, laneState }).markLaneOk(tk.mandate.lane), 'lane', log);
        persistDesk();
        return { ok: true, status: tk.status, ticket_id: tk.id };
      },
    },
    {
      name: 'sa_ask',
      description: 'worker 把票挂成「等人」态（一等公民状态，不是失败）：需要主人拍板/验收/给信息时用。',
      parameters: { ticket_id: { type: 'string' }, question: { type: 'string' } },
      output: looseOutput((v) => (v.ok === false ? `挂起失败：${v.error ?? '流转不允许'}` : '票已挂成等人态')),
      async execute(args) {
        const tk = byId.get(String(args?.ticket_id ?? ''));
        if (!tk) return { ok: false, error: '票不存在' };
        const r = safe(() => store.transition(tk, 'waiting-person', { question: args?.question ?? '' }), 'transition', log);
        persistDesk();
        audit({ kind: 'ticket.waiting', ticketId: tk.id, question: String(args?.question ?? '').slice(0, 300) });
        return r ?? { ok: false };
      },
    },
    {
      name: 'sa_gate',
      description: '查看/调整看板自主闸门。不带参数=只读现状。升 act 或开闸必须带 why（落审计：谁在什么时候为什么放宽）。',
      parameters: {
        mode: { type: 'string', description: 'observe（影子，默认）| act' },
        action: { type: 'string', description: '自动动作：dispatch | retryFailed | notifyUser' },
        on: { type: 'boolean' },
        why: { type: 'string', description: '放宽闸门必须给理由' },
      },
      output: looseOutput((v) => `档位 ${v.mode}；auto: ${(v.auto ?? []).map((a) => `${a.id}=${a.allowed ? '开' : '关'}`).join(' ')}`),
      async execute(args) {
        if (args?.mode) setMode(P.autonomy, args.mode, { by: 'sa_gate', why: args?.why ?? null, audit });
        if (args?.action) setAuto(P.autonomy, args.action, args?.on === true, { by: 'sa_gate', why: args?.why ?? null, audit });
        const { state } = readAutonomy(P.autonomy);
        return describeAutonomy(state);
      },
    },
    {
      name: 'sa_status',
      description: '看看板现状：全部票（含影子账）、tier/车道占比、自主闸门、审计链健康、最近告警。',
      parameters: { limit: { type: 'number', description: 'open 票最多列几条，默认 20' } },
      output: looseOutput((v) => `票 ${v.desk?.count ?? 0} 张 · 档 ${v.autonomy?.mode} · 审计 ${v.audit?.ok ? '好' : '红'}（${v.audit?.count ?? 0} 条）`),
      async execute(args) {
        const { state } = readAutonomy(P.autonomy);
        const chain = safe(() => verifyAuditFile(P.auditMonth), 'chain', log);
        return {
          desk: store.snapshot(byId),
          autonomy: describeAutonomy(state),
          tiers: TIER_ORDER.map((t) => ({ tier: t, lanes: loadTiers(P.settings)[t].lanes, note: LANE_NOTES[loadTiers(P.settings)[t].lanes[0]] ?? '' })),
          audit: chain ? { ok: chain.ok, count: chain.count, breaks: chain.breaks.slice(0, 5) } : null,
          alerts: safe(() => fs.readFileSync(P.alert, 'utf8').split('\n').filter(Boolean).slice(-5), 'alerts', log) ?? [],
        };
      },
    },
  ];

  // tools 注册异步（defineTool 动态 import）：整条链每步都 catch，防 unhandled rejection 炸宿主。
  (async () => {
    try {
      const def = await getDefineTool();
      for (const t of toolDefs) safe(() => ctx.tools.register(def({ ...t })), `tool:${t.name}`, log);
      log(`tools registered: ${toolDefs.map((t) => t.name).join(', ')}`);
    } catch (e) { log(`工具注册失败（不致命，看板仍可只读）：${e?.message ?? e}`); }
  })();

  // ── web 路由：看板页 + JSON（端口每次现取，绝写死） ────────────────────
  const deskHtmlPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'web', 'desk.html');
  safe(() => ctx.webServer?.register?.({
    kind: 'prefix',
    path: '/sa',
    handler: async (req, res) => {
      try {
        const u = new URL(req.url, 'http://127.0.0.1');
        const send = (code, type, body) => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); };
        if (u.pathname === '/sa' || u.pathname === '/sa/' || u.pathname === '/sa/desk') {
          return send(200, 'text/html; charset=utf-8', fs.readFileSync(deskHtmlPath, 'utf8'));
        }
        if (u.pathname === '/sa/state.json') {
          const { state } = readAutonomy(P.autonomy);
          return send(200, 'application/json', JSON.stringify({
            desk: store.snapshot(byId), tickets: [...byId.values()].slice(-120).map((t) => ({ ...t, events: t.events.slice(-8) })),
            autonomy: describeAutonomy(state),
            audit: safe(() => { const c = verifyAuditFile(P.auditMonth); return { ok: c.ok, count: c.count }; }, 'v', log),
            at: iso(),
          }));
        }
        if (u.pathname === '/sa/audit.json') {
          return send(200, 'application/json', JSON.stringify(tailAudit(P.auditMonth, Number(u.searchParams.get('n') ?? 50))));
        }
        if (u.pathname === '/sa/tiers.json') {
          const tiers = loadTiers(P.settings);
          return send(200, 'application/json', JSON.stringify(TIER_ORDER.map((t) => ({ tier: t, label: tiers[t].label, lanes: tiers[t].lanes, costNote: tiers[t].costNote, maxTurns: tiers[t].maxTurns }))));
        }
        return send(404, 'text/plain', 'not found');
      } catch (e) {
        try { res.writeHead(500, { 'content-type': 'text/plain' }); res.end(String(e?.message ?? e)); } catch { /* closed */ }
      }
    },
  }), 'route', log);

  // ── tick：30s 一次 —— 失败环 + 通知（waiting-person 攒着，act 档才推） ──
  const timer = setInterval(() => safe(() => {
    const lv = liveness.check(Date.now(), 30_000);
    // 「活着」= 没停摆（空闲也算活着）。只有确认停摆才不进去。
    if (lv.known && !lv.stalled) {
      const { state } = readAutonomy(P.autonomy);
      if (canAct(state, 'notifyUser').allowed) {
        const waiting = [...byId.values()].filter((t) => t.status === 'waiting-person');
        if (waiting.length) alert({ level: 'info', source: 'notify', message: `看板有 ${waiting.length} 张票等人（可让 router 会话去处理）` });
      }
    }
  }, 'tick', log), 30_000);
  if (typeof timer?.unref === 'function') timer.unref();

  ctx.effect?.(() => () => { try { clearInterval(timer); } catch { /* noop */ } });
  persistDesk();
  log(`loaded(home=${home}, mode=${readAutonomy(P.autonomy).state.mode})`);
  return { processTicket, store, P };
}
