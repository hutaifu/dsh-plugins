// dsh-superagent-desk / lib/audit.mjs —— 哈希链审计（append-only，唯一写入口）
//
// 为什么：看板会派活、会改票状态。没有一条改不动的流水，事后就回答不了
// 「这条动作是谁、为什么、什么时候放的」。每条带 prev（上一条 hash）+ hash（本条）。
// 任何删除/改写都会在 verifyChain 时暴露 —— 尺子先反向测试：注入一条已知改写，必须红。
import crypto from 'node:crypto';
import path from 'node:path';
import { appendJsonl, lastJsonlField, tailJsonl, ensureDir } from './store.mjs';

export function recordHash(rec) {
  const { hash, ...rest } = rec ?? {};
  return crypto.createHash('sha256').update(JSON.stringify(rest), 'utf8').digest('hex');
}

/**
 * @param {Function} auditFile () => 当月 jsonl 路径（函数：跨月自动换文件）
 * @param {Function} [noteFailure] (msg) => void  写失败必须出声（进告警环），不许静默
 */
export function makeAudit(auditFile, noteFailure = null) {
  return function append(entry) {
    try {
      const file = auditFile();
      ensureDir(path.dirname(file));
      const rec = { at: new Date().toISOString(), pid: process.pid, ...entry };
      rec.prev = lastJsonlField(file, 'hash');
      rec.hash = recordHash(rec);
      const r = appendJsonl(file, rec);
      if (!r.ok && noteFailure) noteFailure(`审计写入失败：${r.error}`);
      return r;
    } catch (e) {
      if (noteFailure) noteFailure(`审计异常：${e?.message ?? e}`);
      return { ok: false, error: e?.message ?? String(e) };
    }
  };
}

export function tailAudit(auditFile, n = 20) {
  return tailJsonl(auditFile(), n);
}

/** 链自检：每条 prev 必须等于上一条 hash；链首 prev 为 null。返回 {ok, breaks, count}。 */
export function verifyChain(lines) {
  const breaks = [];
  let prev = null;
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    count += 1;
    const rec = lines[i];
    if (rec?.unparsable) { breaks.push({ line: i + 1, reason: 'json' }); continue; }
    if ((rec?.prev ?? null) !== prev) breaks.push({ line: i + 1, reason: 'prev-mismatch', expected: prev, actual: rec?.prev ?? null });
    const want = recordHash(rec);
    if (rec?.hash !== want) breaks.push({ line: i + 1, reason: 'hash-mismatch', expected: want, actual: rec?.hash ?? null });
    prev = rec?.hash ?? null;
  }
  return { ok: breaks.length === 0, breaks, count };
}

/** 读全链并验（文件通常不大；大了再上分月窗口）。 */
export function verifyAuditFile(auditFile) {
  const lines = tailJsonl(auditFile(), Number.MAX_SAFE_INTEGER);
  return verifyChain(lines);
}
