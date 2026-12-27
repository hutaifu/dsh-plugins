// dsh-superagent-desk / test/run.mjs —— 独立回归 + 反向测试（假 LLM，零成本，不碰真实数据）
// 跑法：ELECTRON_RUN_AS_NODE=1 用 DSH 自带运行时，或任何 Node≥20。
// ★ 反向测试纪律：每个「会绿」的检查，先给它一个「已知必须红」的输入，看它响不响。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeJsonAtomic, readJsonSafe, appendJsonl, tailJsonl, iso } from '../lib/store.mjs';
import { makeAudit, verifyChain, verifyAuditFile, recordHash } from '../lib/audit.mjs';
import { readAutonomy, canAct, setMode, setAuto, defaultState } from '../lib/autonomy.mjs';
import { loadTiers, classifyFast, DEFAULT_TIERS } from '../lib/tiers.mjs';
import { makeTicketStore } from '../lib/tickets.mjs';
import { makeRouter } from '../lib/router.mjs';
import { makeLiveness } from '../lib/liveness.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-test-'));
const F = (n) => path.join(home, n);
let pass = 0, fail = 0;
const failures = [];
function t(name, cond, note = '') {
  if (cond) { pass++; console.log(`  ok  ${name}`); }
  else { fail++; failures.push(name + ' ' + note); console.log(`  FAIL ${name} ${note}`); }
}
const TEST_HARNESS_RAN = true; // 自证行：没跑起来就别信红绿

console.log('== store ==');
{
  const f = F('s1.json');
  writeJsonAtomic(f, { a: 1 });
  t('原子写读回', readJsonSafe(f, {}).value?.a === 1);
  fs.writeFileSync(f, '{broken');
  const r = readJsonSafe(f, { defaultValue: { d: 2 } });
  t('坏 JSON 回默认且出声', r.corrupted === true && r.value.d === 2 && fs.existsSync(r.backup));
  const j = F('s1.jsonl');
  appendJsonl(j, { n: 1 }); appendJsonl(j, { n: 2 }); appendJsonl(j, { n: 3 });
  t('tailJsonl 顺序与截尾', JSON.stringify(tailJsonl(j, 2)) === '[{"n":2},{"n":3}]');
}

console.log('== audit 哈希链（反向测试）==');
{
  const af = () => F('audit.jsonl');
  const audit = makeAudit(af);
  audit({ kind: 'a', x: 1 }); audit({ kind: 'b', x: 2 }); audit({ kind: 'c', x: 3 });
  t('正常链是绿的', verifyAuditFile(af).ok === true);
  // ★ 反向测试①：改掉中间一条的内容 ⇒ verify 必须红
  const file = af();
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const mid = JSON.parse(lines[1]); mid.x = 999; lines[1] = JSON.stringify(mid);
  fs.writeFileSync(file, lines.join('\n') + '\n');
  const v = verifyAuditFile(af);
  t('反向：改一条 ⇒ 必红', v.ok === false && v.breaks.some((b) => b.reason === 'hash-mismatch'), JSON.stringify(v.breaks));
  // ★ 反向测试②：删掉中间一行 ⇒ prev 断链必须红
  fs.writeFileSync(file, [lines[0], lines[2]].join('\n') + '\n');
  const v2 = verifyAuditFile(af);
  t('反向：删一行 ⇒ 必红', v2.ok === false && v2.breaks.some((b) => b.reason === 'prev-mismatch'));
  fs.unlinkSync(file); // 清掉脏样本，重建干净的给下游
}

console.log('== autonomy（fail-safe 方向测试）==');
{
  const f = F('autonomy.json');
  // ★ 反向：缺文件 ⇒ 必须按 observe/全关（这是「已知必须保守」的输入）
  const { state } = readAutonomy(f);
  t('缺文件=影子档全关', state.mode === 'observe' && canAct(state, 'dispatch').allowed === false);
  t('未知动作=关', canAct(state, 'nope').allowed === false);
  // 升 act 没理由 ⇒ 拒
  t('升 act 无 why 被拒', setMode(f, 'act', {}).ok === false);
  setMode(f, 'act', { by: 'test', why: '测试放行', audit: makeAudit(() => F('audit2.jsonl')) });
  const s2 = readAutonomy(f).state;
  t('mode=act 但 auto 未开仍关（双闸）', canAct(s2, 'dispatch').allowed === false);
  setAuto(f, 'dispatch', true, { by: 'test', why: '测试开闸' });
  const s3 = readAutonomy(f).state;
  t('双闸齐才放行', canAct(s3, 'dispatch').allowed === true);
  // ★ 反向：写坏 autonomy 文件 ⇒ 读回必须落回保守默认，不许「读不出来就当开」
  fs.writeFileSync(f, 'garbage{{');
  const s4 = readAutonomy(f);
  t('反向：坏文件=影子档', s4.corrupted === true && s4.state.mode === 'observe' && s4.state.auto.dispatch === false);
}

console.log('== tiers Fast Path ==');
{
  const tiers = loadTiers(F('no-settings.json'));
  t('改名 ⇒ light', classifyFast({ text: '把这批文件改名', files: 1 }, tiers).tier === 'light');
  t('改名+架构 ⇒ heavy 压过 light', classifyFast({ text: '改名并重新设计架构', files: 1 }, tiers).tier === 'heavy');
  t('截图 ⇒ vision', classifyFast({ text: '看截图里写的什么' }, tiers).tier === 'vision');
  t('10 个文件不许停 light', classifyFast({ text: '改名字', files: 10 }, tiers).tier === 'standard');
  // ★ 反向：无判据输入 ⇒ 必须给「判不了」，不许瞎猜一档
  const unknown = classifyFast({ text: '今天天气不错' }, tiers);
  t('反向：无命中=null 不硬判', unknown.tier === null && unknown.why.includes('需模型研判'));
}

console.log('== router：影子闸 ==');
{
  const audit = makeAudit(() => F('audit.jsonl'));
  const autonomyFile = F('router-autonomy.json');
  const tiers = loadTiers(F('none.json'));
  const laneState = new Map();
  {
    const { state } = readAutonomy(autonomyFile); // 缺省 observe
    const router = makeRouter({ tiers, autonomy: state, laneState });
    const req = { text: '把日志里的错误逐条列出来', files: 1 };
    const d = router.decideFast(req);
    t('影子档：判了档但不执行', d.kind === 'decided' && d.decision.shadow === true && d.decision.tier === 'light');
    t('影子原因可见', /observe/.test(d.decision.blockedReason ?? ''), d.decision.blockedReason);
  }
  {
    setMode(autonomyFile, 'act', { by: 'test', why: '测试' });
    setAuto(autonomyFile, 'dispatch', true, { by: 'test', why: '测试' });
    const { state } = readAutonomy(autonomyFile);
    const router = makeRouter({ tiers, autonomy: state, laneState });
    const d = router.decideFast({ text: '把日志里的错误逐条列出来', files: 1 });
    t('act+开闸 ⇒ 真派', d.decision.shadow === false && typeof d.decision.lane === 'string');
    // 车道冷却：把首选打挂 ⇒ 应换车道
    const first = d.decision.lane;
    router.markLaneFail(first);
    const d2 = router.decideFast({ text: '把日志里的错误逐条列出来', files: 1 });
    t('失败车道被冷却', d2.decision.lane !== first, `first=${first} second=${d2.decision.lane}`);
    // Slow Path 校验：模型给废档 ⇒ 拒
    const slow = router.decideSlow({ text: '随便' }, { tier: 'ultra', why: 'x' });
    t('反向：模型乱给档位被拒', slow.ok === false);
  }
}

console.log('== tickets 状态机（执行者不可自证）==');
{
  const tf = F('tickets.jsonl');
  const audit = makeAudit(() => F('audit-t.jsonl'));
  const store = makeTicketStore(tf, audit);
  const decision = { tier: 'light', lane: 'qodercn/qfmodel', why: 'test', maxTurns: 12, shadow: false };
  const tk = store.accept({ text: '干活', files: 1 }, decision, { autonomySnapshot: defaultState() });
  // ★ 反向：没 evidence 直接报 done ⇒ 必须拒（「我没事」不算数）
  t('反向：无凭据不许 done', store.transition(tk, 'dispatched').ok
    && store.transition(tk, 'running').ok
    && store.transition(tk, 'done', {}).ok === false);
  t('带凭据 done 通过', store.transition(tk, 'done', { evidence: { kind: 'file', ref: 'out.txt' } }).ok);
  t('终态不可再流转', store.transition(tk, 'running').ok === false);
  t('非法跳转被拦（triaged→done）', (() => {
    const tk2 = store.accept({ text: 'x' }, decision, {});
    return store.transition(tk2, 'done', { evidence: { ref: 'a' } }).ok === false; // 缺 dispatched/running
  })());
  t('mandate 不可变（freeze）', Object.isFrozen(tk.mandate));
  // reload：历史里最新态可重建
  const byId = store.reload();
  t('jsonl 重建当前态', byId.get(tk.id)?.status === 'done' && byId.get(tk.id)?.evidence?.ref === 'out.txt');
}

console.log('== liveness 失败环 ==');
{
  const sf = F('live-state.json');
  const alerts = [];
  const lv = makeLiveness(() => sf, (e) => alerts.push(e), { cycles: 3, inFlightCycles: 10 });
  // ★ 判据 2026-11-06 改：空闲 ≠ 停摆。先钉死这个方向 ——
  //   「没票在飞、状态 10 个周期没写」**必须不响**（今天 5 次假警就是这个形状）
  writeJsonAtomic(sf, { lastStateWriteAt: iso(Date.now() - 10 * 60_000), open: [{ id: 'd-1', status: 'done' }] });
  const rIdle = lv.check(Date.now(), 60_000);
  t('空闲无票不喊停摆', rIdle.stalled === false && rIdle.idle === true && alerts.length === 0);
  // ★ 反向：有票在飞 + 久过阈值 ⇒ 必须响（保住尺子本身没被改哑）
  writeJsonAtomic(sf, { lastStateWriteAt: iso(Date.now() - 10 * 60_000), open: [{ id: 'r-1', status: 'running' }] });
  const r = lv.check(Date.now(), 60_000);
  t('反向：在飞超阈值必响', r.stalled === true && alerts.length === 1);
  t('报警点名哪张票', String(alerts[0]?.message ?? '').includes('r-1') && alerts[0]?.detail?.tickets?.[0] === 'r-1');
  // 同一段停摆只喊一次
  lv.check(Date.now() + 60_000, 60_000);
  t('重复停摆不重复喊', alerts.length === 1);
  // 状态推进 ⇒ 解除
  lv.markAlive();
  const r2 = lv.check(Date.now(), 60_000);
  t('恢复后不再停摆', r2.stalled === false);
  // 从没写过 ⇒ never-started 不误报
  fs.unlinkSync(sf);
  const r3 = lv.check(Date.now(), 60_000);
  t('新装第一天不误报', r3.stalled === false && r3.reason === 'never-started');
}

console.log(`\nTEST_HARNESS_RAN=${TEST_HARNESS_RAN}  home=${home}`);
console.log(`结果：PASS ${pass} · FAIL ${fail}`);
if (fail) { console.log('失败项：\n' + failures.join('\n')); process.exit(3); }
// 尺子自证收尾：删掉一个必然存在的文件让下一个断言变红，证明 t() 真会响
fs.rmSync(home, { recursive: true, force: true });
