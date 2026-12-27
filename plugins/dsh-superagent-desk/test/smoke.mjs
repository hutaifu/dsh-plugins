// dsh-superagent-desk / test/smoke.mjs —— 假 ctx 冒烟台：在真重启之前，先验「加载不炸 + 影子环端到端」
// 跑法同 run.mjs（DSH 自带 node）。不碰真实 profile。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../index.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-smoke-'));
const logs = [];
const registered = { routes: [], tools: [] };
let steerCalls = [];
let createCalls = [];
let mountCalls = [];

const fakeCtx = {
  get(name) {
    if (name === 'agents') return this.agents;
    if (name === 'agentPresets') return this.agentPresets; // worker 组装要走它，别让它是空
    return null;
  },
  logger: { debug: (m) => logs.push(m), info: (m) => logs.push(m) },
  webServer: { port: 0, register: (r) => { registered.routes.push(r.path); return () => {}; } },
  tools: { register: (t) => { registered.tools.push(t?.name ?? String(t)); return () => {}; } },
  // ★ 假的 agentPresets：只记 mount 被调过 —— 真插件装什么叫由真宿主负责，
  //   这里验的是「我方有没有把 mount 那条路走通」。
  agentPresets: {
    mount: async (agentCtx, id) => { mountCalls.push({ agentCtx, id }); return { id }; },
  },
  agents: {
    create: async (opts) => {
      createCalls.push(opts);
      const { sessionId } = opts;
      // 宿主是「create 之后调 setup，成功才发布」。这里照做，才能验 mount 真被执行。
      if (typeof opts.setup === 'function') await opts.setup({ fake: 'agentCtx' });
      return {
        agent: {
          steer: (msg) => { steerCalls.push({ sessionId, kind: msg?.source?.kind }); },
        },
        dispose: () => {},
      };
    },
  },
  effect: () => {},
};

const config = { home: path.join(home, 'desk'), reapIdleTimeoutMs: 1500 };
let api;
try {
  api = apply(fakeCtx, config);
  console.log('ok  apply() 同步返回没抛');
} catch (e) {
  console.log('FAIL apply() 抛了：', e); process.exit(3);
}
// 等异步工具注册链走完
await new Promise((r) => setTimeout(r, 300));
console.log(`registered routes=${registered.routes.join(',')} tools=${registered.tools.length}`);
if (!registered.routes.includes('/sa')) { console.log('FAIL 路由没挂上'); process.exit(3); }

// ── 影子环：显式切 observe，提交 ⇒ 必须 would-dispatch、零 steer ──
// （11-06 起出厂态是自我管理 act+dispatch，所以影子环要先把闸门显式拨回 observe 才测得出来）
const autoFile = path.join(config.home, 'autonomy.json');
{
  const { writeJsonAtomic, readJsonSafe } = await import('../lib/store.mjs');
  const cur = readJsonSafe(autoFile, { defaultValue: {} }).value ?? {};
  writeJsonAtomic(autoFile, {
    schemaVersion: 1, mode: 'observe',
    auto: { dispatch: false, retryFailed: false, notifyUser: false },
    updatedAt: new Date().toISOString(), updatedBy: 'smoke:force-observe',
    lastWhy: '冒烟：显式验影子环',
  });
}
const t1 = await api.processTicket({ text: '把这批文件改名', files: 1, explicit: true, source: 'smoke' });
console.log(`shadow: status=${t1.ticket.status} dispatched=${t1.dispatched} reason=${t1.reason ?? ''}`);
if (t1.ticket.status !== 'would-dispatch' || t1.dispatched !== false || steerCalls.length !== 0) { console.log('FAIL 影子环不干净'); process.exit(3); }
console.log('ok  影子档：判了 light 档、记了账、一次没派');

// ── 放双闸 ⇒ 真派：必须 agents.create + steer，且 source.kind 合规 ──
// 通过私有路径拿 autonomy 文件直接写（smoke 允许走内部；正式路径是 sa_gate 工具）
const { writeJsonAtomic } = await import('../lib/store.mjs');
const st = JSON.parse(fs.readFileSync(autoFile, 'utf8'));
st.mode = 'act'; st.auto.dispatch = true;
writeJsonAtomic(autoFile, st);
const t2 = await api.processTicket({ text: '把这批文件改名', files: 1, explicit: true, source: 'smoke' });
console.log(`act: status=${t2.ticket.status} dispatched=${t2.dispatched} steer=${JSON.stringify(steerCalls)}`);
if (t2.dispatched !== true || steerCalls.length !== 1) { console.log('FAIL act 没真派'); process.exit(3); }
if (steerCalls[0].kind !== 'plugin:dsh-superagent-desk') { console.log('FAIL source.kind 不合规'); process.exit(3); }
if (t2.ticket.status !== 'running') { console.log('FAIL 状态没走到 running'); process.exit(3); }
// ★ worker 必须带工作目录（不传 meta.cwd 会被塞进 sessions\_no-cwd\：tmw4bbwgg-1 就是这么落盘的）
const cw = createCalls[0]?.meta?.cwd;
if (typeof cw !== 'string' || !path.isAbsolute(cw) || !fs.statSync(cw).isDirectory()) {
  console.log(`FAIL worker 没拿到有效绝对 cwd（got=${JSON.stringify(cw)}）`); process.exit(3);
}
console.log(`ok  act 双闸：起了 worker 会话、steer 的 source.kind 合规、状态 running、cwd=${cw}`);
// ★ worker 必须套 preset。不套的话工具面里没有 write/edit/read/glob/grep/pwsh —— 只能靠
//   terminal_open（本机起不来）或桌面操控兜着走。tmw4eibjw-1 就这样 20 分钟零产出被 reaper 判死。
const ap = createCalls[0]?.meta?.agentPreset;
if (ap !== 'standard') { console.log(`FAIL worker 没套 standard preset（got=${JSON.stringify(ap)}）`); process.exit(3); }
console.log(`ok  worker 套了 agentPreset=${ap}（文件类工具的来源）`);
// ★ 只有 meta.agentPreset 不够 —— 那只是写进 header 的元数据。真正装插件的是 setup 里调
//   agentPresets.mount()。11:41 实测：只加 meta 之后新票 tmw4fgb4n-2 的 header 仍无
//   agentPreset、仍无 write 工具。所以这里必须断言 setup 是个函数。
if (typeof createCalls[0]?.setup !== 'function') {
  console.log('FAIL worker 拿了 setup 缺档：只传 meta.agentPreset 不会装任何插件（got=' + JSON.stringify(createCalls[0]?.setup) + '）');
  process.exit(3);
}
console.log('ok  worker 带了 setup（会真调 agentPresets.mount，不只是记名字）');
// 光有 setup 还不够 —— 它必须真的把 mount 走通。宿主是先 setup 成功才发布 agent 的，
// 所以这里 mount 记录为空 = 等于没装。
if (mountCalls.length === 0) { console.log('FAIL setup 没真调 agentPresets.mount（worker 还是空壳子）'); process.exit(3); }
if (mountCalls[0].id !== 'standard') { console.log(`FAIL mount 的 preset 不是 standard（got=${JSON.stringify(mountCalls[0].id)}）`); process.exit(3); }
console.log(`ok  mount 真被执行：presetId=${mountCalls[0].id}（这一步才是「装插件」）`);

// ── 看板落盘 + 审计链 ──
const stateFile = path.join(config.home, 'desk-state.json');
const desk = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
if (!desk.open?.length && !desk.byStatus) { console.log('FAIL desk-state 没落'); process.exit(3); }
const auditFiles = fs.readdirSync(path.join(config.home, 'audit'));
console.log(`ok  desk-state 有读数（count=${desk.count}）；审计文件 ${auditFiles.length} 个`);

// ── 回报环：done 无凭据必须拒 ──
const tk2 = t2.ticket;
const bad = api.store.transition(tk2, 'done', {});
if (bad.ok !== false) { console.log('FAIL 无凭据 done 居然过了'); process.exit(3); }
const good = api.store.transition(tk2, 'done', { evidence: { kind: 'file', ref: 'out.txt' }, result: 'ok' });
if (!good.ok) { console.log('FAIL 带凭据 done 被拒', good.error); process.exit(3); }
console.log('ok  执行者不可自证：无凭据 done 拒、有凭据过');

// ── 失败环的尺子：先注入已知必须报的错，看它响不响 ──
// （SELF 10-29：不响的尺子比没尺子更坏 —— 它会给你一个「绿」）
{
  const { makeLiveness } = await import('../lib/liveness.mjs');
  const lvFile = path.join(home, 'lv-probe.json');
  const fired = [];
  const lv = makeLiveness(() => lvFile, (e) => fired.push(e), { cycles: 3, inFlightCycles: 10 });
  const NOW = Date.parse('2026-11-06T12:00:00Z');
  const write = (obj) => writeJsonAtomic(lvFile, obj);
  const base = (over) => ({ lastStateWriteAt: new Date(NOW - 30 * 60 * 1000).toISOString(), open: [], ...over });

  // ① 空闲（没有票在飞）+ 半小时没写 → **不许报**（今天 5 次假警就是这个形状）
  write(base({ open: [{ id: 'x-1', status: 'done' }, { id: 'x-2', status: 'would-dispatch' }] }));
  lv.check(NOW, 30_000);
  if (fired.length !== 0) { console.log(`FAIL 空闲被误判成停摆（喊了 ${fired.length} 次）`); process.exit(3); }
  console.log('ok  空闲无票：半小时没写也不喊（假警根因已堵）');

  // ② 反向：有票在飞 + 久过阈值 → **必须报**（证明尺子没被改哑）
  write(base({ open: [{ id: 'y-1', status: 'running' }] }));
  lv.check(NOW, 30_000);
  if (fired.length !== 1) { console.log(`FAIL 该报的没报（fired=${fired.length}）—— 尺子被改哑了`); process.exit(3); }
  if (!String(fired[0].message).includes('y-1')) { console.log('FAIL 报警没点名哪张票'); process.exit(3); }
  console.log(`ok  在飞超阈值必报：${fired[0].message.slice(0, 40)}…`);

  // ③ 同一段停摆只喊一次（不刷屏）
  lv.check(NOW + 30_000, 30_000);
  if (fired.length !== 1) { console.log(`FAIL 同一段停摆喊了 ${fired.length} 次`); process.exit(3); }
  console.log('ok  同一段停摆只喊一次');

  // ④ 有票在飞但刚推进过 → 不喊（长任务正常在跑）
  write({ lastStateWriteAt: new Date(NOW).toISOString(), open: [{ id: 'z-1', status: 'running' }] });
  lv.check(NOW + 60_000, 30_000);
  if (fired.length !== 1) { console.log('FAIL 刚开始跑的票被喊了'); process.exit(3); }
  console.log('ok  在飞但刚推进：不喊');
}

// ── 收尸的宽限期：注入「whenIdle 立刻返回但票没回报」⇒ 不许立刻判失败 ──
// （11-06 实测脆弱点：假空闲会误杀正要干活的 worker）
{
  const { reapWorker } = await import('../lib/reaper.mjs');
  const { makeTicketStore } = await import('../lib/tickets.mjs');
  const mkStore = () => makeTicketStore(path.join(home, 'reap-tickets.jsonl'), () => {});
  const audit = (e) => auditEntries.push(e);
  const auditEntries = [];

  // ① 反向：假空闲 + minRunMs 宽限内 worker 自己回报 ⇒ 必须认作 done，不许判失败
  {
    const store = mkStore();
    const t = store.accept({ text: '宽限测试', files: 0, explicit: true, source: 'smoke' }, { tier: 'light', lane: 'a/b', why: 'x' }, {});
    // 状态机：triaged→done 非法，必须先走到 running 才能 done（run.mjs 有这条断言）
    store.transition(t, 'dispatched', {});
    store.transition(t, 'running', {});
    setTimeout(() => { try { store.transition(t, 'done', { evidence: { kind: 'file', ref: 'x' }, result: 'ok' }); } catch { /* ignore */ } }, 200);
    const r = await reapWorker({
      handle: { agent: { whenIdle: async () => {} }, dispose: async () => {} },
      ticket: t, store, audit, opts: { idleTimeoutMs: 1000, minRunMs: 800, disposeWorker: false },
    });
    if (!r.reported || t.status !== 'done') { console.log(`FAIL 宽限期内回报被误杀（status=${t.status}）`); process.exit(3); }
    console.log('ok  收尸宽限：假空闲不立刻判死，宽限内回报照收');
  }

  // ② 对照：宽限期过完仍无回报 ⇒ 必须判失败（证明宽限不是把闸拆了）
  {
    const store = mkStore();
    const t = store.accept({ text: '宽限反向', files: 0, explicit: true, source: 'smoke' }, { tier: 'light', lane: 'a/b', why: 'x' }, {});
    const r = await reapWorker({
      handle: { agent: { whenIdle: async () => {} }, dispose: async () => {} },
      ticket: t, store, audit, opts: { idleTimeoutMs: 1000, minRunMs: 500, disposeWorker: false },
    });
    if (r.reported || t.status !== 'failed') { console.log(`FAIL 宽限过后仍不判失败（status=${t.status}）`); process.exit(3); }
    console.log('ok  收尸反向：宽限过后没回报照样判失败（闸没拆）');
  }

  // ③ 已删除（2026-11-06 11:28）：原先测「whenIdle 卡住时靠轮询 status 判失败」。
  //    那次加固是误诊，已回滚 —— whenIdle() 的契约包含重试期，
  //    按 status 判「结束」会误杀正在重试的 worker。见 lib/reaper.mjs 回滚说明。
}

console.log(`\nSMOKE 全绿。home=${home}`);
fs.rmSync(home, { recursive: true, force: true });
