// dsh-superagent-desk / lib/autonomy.mjs —— 自主矩阵（档位 + 双闸 + fail-safe 缺省即关）
//
// 抄的是 butler-core 的纪律，不是它的代码：
//   mode=observe（影子）：triage 照做、只写 would-dispatch 记账，派活一律不执行。默认值。
//   mode=act：允许真派活，但仍要 auto.dispatch 显式 true（双闸）。
//   任何一处缺失 / 损坏 / 不是显式 true ⇒ 按「关」处理。宁可少派一次活。
//   每次放宽闸门必须带 by/why，并落一行审计 —— 「谁在什么时候为什么放行的」有据可查。
import { readJsonSafe, writeJsonAtomic, iso } from './store.mjs';

export const SCHEMA = 1;
export const MODES = ['observe', 'act'];

/** 自动动作闸门（不是 job；是真动手与否的逐项开关）。 */
export const AUTO_ACTIONS = {
  dispatch: { label: '自动把票派给 worker 会话（真执行）' },
  retryFailed: { label: '失败票自动重派（同一 mandate 上限 1 次）' },
  notifyUser: { label: '主动通知主人（waiting-person 等）' },
};

/**
 * 保守默认（fail-safe）：缺文件 / 文件写坏 / 读不出来 ⇒ 一律 observe + 全关。
 * ★ 这条是安全底线，不许因为「要自我管理」而放宽 —— 读不出状态时宁可不动。
 * 自我管理态由 selfManagedState() 显式给出，只用于「首次落盘」，不参与兜底。
 */
export function defaultState(now = Date.now()) {
  const auto = {};
  for (const id of Object.keys(AUTO_ACTIONS)) auto[id] = false;
  return {
    schemaVersion: SCHEMA,
    mode: 'observe',
    auto,
    updatedAt: iso(now),
    updatedBy: null,
    lastWhy: null,
  };
}

/**
 * 自我管理出厂态（11-06 主人裁定：会话由模型自己管，不由人管）。
 * dispatch 开 —— 模型判完档就自己派，不等放行；
 * retryFailed / notifyUser 仍关 —— 重派重复烧钱、通知打扰人，留人开。
 * ★ 只用于首次落盘；不能当兜底默认（否则读坏文件就等于全自动放开）。
 */
export function selfManagedState(now = Date.now()) {
  const s = defaultState(now);
  s.mode = 'act';
  s.auto.dispatch = true;
  s.updatedBy = 'default:self-managed';
  s.lastWhy = '出厂即自我管理：模型判档后自行派 worker，跑完由宿主自动收尸拆会话；重派与通知仍需人工开闸。';
  return s;
}

function normalize(raw) {
  const d = defaultState();
  if (!raw || typeof raw !== 'object') return d;
  const out = { ...d, ...raw };
  out.auto = { ...d.auto, ...(raw.auto && typeof raw.auto === 'object' ? raw.auto : {}) };
  if (!MODES.includes(out.mode)) out.mode = 'observe';
  out.schemaVersion = SCHEMA;
  return out;
}

export function readAutonomy(file) {
  const { value, corrupted, backup } = readJsonSafe(file, { defaultValue: defaultState() });
  return { state: normalize(value), corrupted, backup };
}

/** 派活动作是否放行。返回 {allowed, reason}，reason 给看板和日志用。 */
export function canAct(state, action) {
  if (!AUTO_ACTIONS[action]) return { allowed: false, reason: `未登记的自动动作 ${action}` };
  if (state?.mode !== 'act') return { allowed: false, reason: `当前档位 ${state?.mode ?? 'observe'}（需 act）` };
  if (state?.auto?.[action] !== true) return { allowed: false, reason: `auto.${action} 未开启` };
  return { allowed: true, reason: null };
}

function persist(file, state, { by, why, audit }) {
  state.updatedAt = iso();
  state.updatedBy = by ?? null;
  state.lastWhy = why ?? null;
  const w = writeJsonAtomic(file, state);
  if (audit) audit({ kind: 'autonomy.write', mode: state.mode, by: by ?? null, why: why ?? null, file });
  return { ...w, state };
}

export function setMode(file, mode, { by = 'unknown', why = null, audit } = {}) {
  if (!MODES.includes(mode)) return { ok: false, error: `档位必须是 ${MODES.join(' / ')}` };
  const { state } = readAutonomy(file);
  state.mode = mode;
  // 降档不需要理由；升档（observe→act）必须有 why —— 没人点头的放宽不算数
  if (mode === 'act' && !why) return { ok: false, error: '升 act 必须给 why（为什么放宽闸门）' };
  return persist(file, state, { by, why, audit });
}

export function setAuto(file, action, enabled, { by = 'unknown', why = null, audit } = {}) {
  if (!AUTO_ACTIONS[action]) return { ok: false, error: `自动动作 ${action} 未登记（拒绝写入）` };
  if (enabled === true && !why) return { ok: false, error: '开闸必须给 why' };
  const { state } = readAutonomy(file);
  state.auto[action] = enabled === true;
  return persist(file, state, { by, why, audit });
}

export function describe(state) {
  return {
    mode: state.mode,
    modeNote: state.mode === 'observe'
      ? '影子模式：分档照做、只记 would-dispatch，不派任何活'
      : 'act：可派活，仍需逐项 auto 放行',
    auto: Object.entries(AUTO_ACTIONS).map(([id, meta]) => ({
      id, label: meta.label,
      raw: state.auto?.[id] === true,
      allowed: canAct(state, id).allowed,
    })),
    updatedAt: state.updatedAt ?? null,
    updatedBy: state.updatedBy ?? null,
    lastWhy: state.lastWhy ?? null,
  };
}
