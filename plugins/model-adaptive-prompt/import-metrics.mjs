#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const outDir = join(root, 'metrics')
const out = join(outDir, 'runs.jsonl')
const input = process.argv[2]
if (!input) {
  console.error('Usage: node import-metrics.mjs <dsh-export.json|jsonl>')
  process.exit(2)
}
const sourcePath = resolve(input)
const raw = readFileSync(sourcePath, 'utf8').replace(/^\uFEFF/, '')
const sourceHash = createHash('sha256').update(raw).digest('hex')
const statePath = join(outDir, '.imported-sources.json')
const auditPath = join(outDir, 'import-audit.jsonl')
function audit(event) {
  mkdirSync(outDir, { recursive: true })
  appendFileSync(auditPath, JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n', 'utf8')
}
let imported = {}
if (existsSync(statePath)) {
  try { imported = JSON.parse(readFileSync(statePath, 'utf8').replace(/^\uFEFF/, '')) } catch { imported = {} }
}
if (imported[sourceHash]) {
  audit({ result: 'skipped', reason: 'duplicate-source', source: sourcePath, sourceHash, importedAt: imported[sourceHash] })
  console.log(JSON.stringify({ skipped: true, reason: 'duplicate-source', source: sourcePath, sourceHash, importedAt: imported[sourceHash] }, null, 2))
  process.exit(0)
}
const parsed = input.toLowerCase().endsWith('.jsonl')
  ? raw.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
  : JSON.parse(raw)
const rows = Array.isArray(parsed) ? parsed : Array.isArray(parsed.runs) ? parsed.runs : [parsed]
function first(row, keys, fallback) {
  for (const key of keys) {
    const value = key.split('.').reduce((current, part) => current?.[part], row)
    if (value !== undefined && value !== null) return value
  }
  return fallback
}
function toBoolean(value, fallback = false) {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase()
    if (['true', '1', 'yes', 'on'].includes(s)) return true
    if (['false', '0', 'no', 'off', ''].includes(s)) return false
  }
  return fallback
}
const normalized = rows.map(row => ({
  at: first(row, ['at', 'createdAt', 'timestamp', 'startedAt'], new Date().toISOString()),
  model: String(first(row, ['model', 'modelId', 'modelName'], 'unknown')),
  promptVersion: String(first(row, ['promptVersion', 'systemPromptVersion'], 'unknown')),
  task: String(first(row, ['task', 'title', 'sessionId'], '')),
  success: toBoolean(first(row, ['success', 'completed', 'passed'], false)),
  tokens: Number(first(row, ['tokens', 'totalTokens', 'usage.total_tokens'], 0)),
  toolCalls: Number(first(row, ['toolCalls', 'tool_call_count', 'tools'], 0)),
  retries: Number(first(row, ['retries', 'retryCount'], 0)),
  durationMs: Number(first(row, ['durationMs', 'duration', 'elapsedMs'], 0)),
  regression: toBoolean(first(row, ['regression', 'failedRegression'], false)),
  source: resolve(input),
}))
for (const row of normalized) {
  for (const key of ['tokens', 'toolCalls', 'retries', 'durationMs']) {
    if (!Number.isFinite(row[key]) || row[key] < 0) throw new Error(`invalid ${key} for ${row.task}`)
  }
}
mkdirSync(outDir, { recursive: true })
for (const row of normalized) appendFileSync(out, JSON.stringify(row) + '\n', 'utf8')
imported[sourceHash] = new Date().toISOString()
writeFileSync(statePath, JSON.stringify(imported, null, 2) + '\n', 'utf8')
audit({ result: 'imported', source: sourcePath, sourceHash, rows: normalized.length })
console.log(JSON.stringify({ imported: normalized.length, output: out, source: sourcePath, sourceHash }, null, 2))
