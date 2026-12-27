// dsh-superagent-desk / lib/store.mjs —— 原子写 + jsonl 追加（纪律照 butler-core，代码自写）
//
// 铁律：
//   1. 原子写：同目录临时文件 → rename 覆盖；失败保留 .tmp 并抛错，绝不退化为直接写目标。
//   2. fail-safe 读：文件缺失 → defaultValue；坏 JSON → 备份损坏文件 + 返回 defaultValue + 记一笔。
//   3. jsonl 追加：单行 JSON；读尾部用字节窗口，不整文件读（审计链会一直长）。
import fs from 'node:fs';
import path from 'node:path';

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function iso(ts = Date.now()) {
  return new Date(ts).toISOString();
}

function tmpPath(file) {
  return `${file}.${process.pid}.${Date.now()}.tmp`;
}

/** 原子写文本：tmp → fsync → rename。Windows 上 rename 目标存在会失败一次，重试覆盖。 */
export function writeTextAtomic(file, text) {
  ensureDir(path.dirname(file));
  const tmp = tmpPath(file);
  let fd;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeFileSync(fd, text, 'utf8');
    try { fs.fsyncSync(fd); } catch { /* 某些卷不支持 fsync，rename 仍原子 */ }
    fs.closeSync(fd);
    fd = undefined;
    try {
      fs.renameSync(tmp, file);
    } catch (e) {
      if (e.code !== 'EPERM' && e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
      // Windows：目标被占用时 rename 可能瞬败，退避重试 3 次
      let done = false;
      for (let i = 0; i < 3 && !done; i++) {
        const t0 = Date.now(); while (Date.now() - t0 < 50) { /* spin */ }
        try { fs.renameSync(tmp, file); done = true; } catch (e2) { if (i === 2) throw e2; }
      }
    }
    return { ok: true, file };
  } catch (e) {
    return { ok: false, file, error: e?.message ?? String(e), tmpKept: fs.existsSync(tmp) ? tmp : null };
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

export function writeJsonAtomic(file, obj) {
  return writeTextAtomic(file, JSON.stringify(obj, null, 2) + '\n');
}

/**
 * 读 JSON。缺失 → defaultValue；损坏 → 把原件挪成 <file>.corrupt-<ts> 再回 defaultValue。
 * 返回 { value, corrupted }，调用方对 corrupted 必须记账，不许静默。
 */
export function readJsonSafe(file, { defaultValue = null } = {}) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { value: defaultValue, corrupted: false, missing: true };
    throw e;
  }
  try {
    return { value: JSON.parse(raw), corrupted: false, missing: false };
  } catch {
    const bak = `${file}.corrupt-${Date.now()}`;
    try { fs.renameSync(file, bak); } catch { /* 挪不动也照样回默认 */ }
    return { value: defaultValue, corrupted: true, backup: bak, missing: false };
  }
}

/** 追加一行 jsonl（O_APPEND；审计链专用，失败返回 {ok:false} 不抛）。 */
export function appendJsonl(file, rec) {
  try {
    ensureDir(path.dirname(file));
    fs.appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8');
    return { ok: true, file };
  } catch (e) {
    return { ok: false, file, error: e?.message ?? String(e) };
  }
}

/** 读 jsonl 尾部 n 条（从文件尾按块往前收，够 n 条即停）。 */
export function tailJsonl(file, n = 20) {
  let st;
  try { st = fs.statSync(file); } catch { return []; }
  const out = [];
  const CHUNK = 64 * 1024;
  let pos = st.size;
  let carry = '';
  while (pos > 0 && out.length < n) {
    const size = Math.min(CHUNK, pos);
    pos -= size;
    const buf = Buffer.alloc(size);
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, buf, 0, size, pos); } finally { fs.closeSync(fd); }
    const text = buf.toString('utf8') + carry;
    const lines = text.split('\n');
    carry = lines.shift(); // 首行可能被截断，留到下一块拼
    for (let i = lines.length - 1; i >= 0 && out.length < n; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      try { out.unshift(JSON.parse(line)); } catch { out.unshift({ raw: line, unparsable: true }); }
    }
  }
  if (carry && out.length < n) {
    try { out.unshift(JSON.parse(carry)); } catch { /* 截断首行放不下就丢 */ }
  }
  return out;
}

/** 读 jsonl 最后一行的某个字段（哈希链锚点用；失败 null）。 */
export function lastJsonlField(file, field) {
  const t = tailJsonl(file, 1);
  const last = t[0];
  return last && typeof last[field] === 'string' ? last[field] : null;
}

/** 读改写 JSON（带默认值；写回原子）。fn 收到当前值（或 defaultValue 的克隆），返回新值。 */
export function updateJson(file, fn, { defaultValue = {} } = {}) {
  const { value } = readJsonSafe(file, { defaultValue: JSON.parse(JSON.stringify(defaultValue)) });
  const next = fn(value);
  const r = writeJsonAtomic(file, next);
  return { ...r, value: next };
}
