// diag-session.mjs —— 只读诊断：不写任何东西。
// 目的：在跑真修复之前，先看清当前日志到底有几个坏消息、是哪几条。

import { readFileSync, statSync, existsSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';

const file = process.argv[2] ||
  'C:/Users/NINGMEI/.dsh/sessions/--D-dsh-workspace--/session-fa1ed090-c186-4361-9f77-9697c6d2e28d/session.v4.jsonl.zstd';
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

console.log('file: ' + file);
if (!existsSync(file)) { console.error('NOT FOUND'); process.exit(1); }
console.log('size: ' + statSync(file).size + ' bytes');
console.log('mtime: ' + statSync(file).mtime.toISOString());

function frames(buf) {
  const out = []; let i = buf.indexOf(MAGIC, 0);
  while (i >= 0) {
    const n = buf.indexOf(MAGIC, i + 4);
    out.push(buf.subarray(i, n === -1 ? buf.length : n));
    i = n;
  }
  return out;
}

const lines = []; let failed = 0;
for (const f of frames(readFileSync(file))) {
  try {
    for (const line of zstdDecompressSync(f).toString('utf8').split('\n')) {
      if (line.trim()) lines.push(line);
    }
  } catch { failed++; }
}
console.log('lines: ' + lines.length + '  undecodable frames: ' + failed);

function slotsOf(e) {
  const d = e?.data;
  if (!d || typeof d !== 'object') return [];
  if (e.type === 'user/message') return [d];
  if (['developer/message', 'system/message', 'assistant/message', 'tool/result'].includes(e.type)) return [d.message];
  if (e.type === 'agent/inbox/spliced') return Array.isArray(d.inserted) ? d.inserted : [];
  if (e.type === 'session/title-llm-request') return Array.isArray(d.messages) ? d.messages : [];
  return [];
}

const bad = [];
for (const line of lines) {
  let e; try { e = JSON.parse(line); } catch { console.error('UNPARSABLE LINE'); process.exit(2); }
  for (const m of slotsOf(e)) {
    if (!m || typeof m !== 'object') { bad.push({ seq: e.seq, type: e.type, why: 'not-an-object' }); continue; }
    const s = m.source;
    if (!s || typeof s !== 'object' || typeof s.kind !== 'string' || !s.kind || s.kind === 'plugin') {
      bad.push({
        seq: e.seq, type: e.type, why: s ? 'kind=' + JSON.stringify(s.kind) : 'no-source',
        role: m.role, hasId: !!m.id, text: String(m.content?.[0]?.text ?? m.text ?? '').slice(0, 60),
      });
    }
  }
}

console.log('messages missing source: ' + bad.length);
for (const b of bad) {
  console.log(`  seq=${b.seq} type=${b.type} role=${b.role} hasId=${b.hasId} ${b.why}`);
  if (b.text) console.log(`      内容: ${b.text}`);
}

const seqs = [...new Set(bad.map((b) => b.seq))];
console.log('\n涉及 seq: ' + (seqs.join(', ') || '(无)'));
console.log(bad.length === 0 ? '\n>>> 当前日志是干净的，不需要修。' : '\n>>> 需要修复。');
