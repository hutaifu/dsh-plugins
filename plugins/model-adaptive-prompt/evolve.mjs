#!/usr/bin/env node
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const prompts = join(root, 'prompts')
const candidates = join(root, 'candidates')
const history = join(root, 'history')
const metricsDir = join(root, 'metrics')
const runsPath = join(metricsDir, 'runs.jsonl')
const auditPath = join(root, 'history', 'audit.jsonl')
function audit(event) {
  mkdirSync(history, { recursive: true })
  appendFileSync(auditPath, JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n', 'utf8')
}
const policy = JSON.parse(readFileSync(join(root, 'evolution.json'), 'utf8')).policy

function safeName(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(value)) throw new Error(`unsafe filename: ${value}`)
  return value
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
function loadRecord(file) {
  const path = resolve(file)
  const record = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
  for (const key of ['model', 'candidate', 'metrics', 'judge']) if (record[key] === undefined) throw new Error(`missing ${key}`)
  return { path, record }
}
function assess(record) {
  const m = record.metrics
  const success = Number(m.successRate)
  const regressions = Number(m.regressions ?? 0)
  const runs = Number(m.runs)
  const baseTokens = Number(m.baselineTokens)
  const candidateTokens = Number(m.candidateTokens)
  const improvement = baseTokens > 0 ? (baseTokens - candidateTokens) / baseTokens : 0
  const regressionRate = runs > 0 ? regressions / runs : 1
  const reasons = []
  if (runs < policy.minRuns) reasons.push(`runs ${runs} < ${policy.minRuns}`)
  if (success < policy.minSuccessRate) reasons.push(`successRate ${success} < ${policy.minSuccessRate}`)
  if (regressionRate > policy.maxRegressionRate) reasons.push(`regressionRate ${regressionRate} > ${policy.maxRegressionRate}`)
  if (improvement < policy.minTokenImprovement) reasons.push(`token improvement ${improvement} < ${policy.minTokenImprovement}`)
  if (policy.requireJudge && record.judge.approved !== true) reasons.push('judge approval missing')
  return { eligible: reasons.length === 0, improvement, regressionRate, reasons }
}
function historyPath(model, file) {
  const stamp = new Date().toISOString().replaceAll(':', '').replaceAll('.', '')
  return join(history, `${safeName(model)}-${stamp}-${safeName(file)}`)
}
function summarizeRuns() {
  if (!existsSync(runsPath)) return { runs: 0, models: {} }
  const rows = readFileSync(runsPath, 'utf8').split(/\r?\n/).map(line => line.replace(/^\uFEFF/, '').trim()).filter(Boolean).map(line => JSON.parse(line))
  const seen = new Set()
  let duplicateRows = 0
  for (const row of rows) {
    const fingerprint = JSON.stringify([row.at, row.model, row.promptVersion, row.task, row.tokens, row.toolCalls, row.success])
    if (seen.has(fingerprint)) duplicateRows++
    seen.add(fingerprint)
  }
  const models = {}
  for (const row of rows) {
    const item = models[row.model] ??= { runs: 0, successes: 0, regressions: 0, tokens: 0, toolCalls: 0, retries: 0, durationMs: 0 }
    item.runs++; item.successes += row.success ? 1 : 0; item.regressions += row.regression ? 1 : 0
    item.tokens += Number(row.tokens ?? 0); item.toolCalls += Number(row.toolCalls ?? 0)
    item.retries += Number(row.retries ?? 0); item.durationMs += Number(row.durationMs ?? 0)
  }
  for (const item of Object.values(models)) {
    item.successRate = item.successes / item.runs; item.regressionRate = item.regressions / item.runs
    item.avgTokens = item.tokens / item.runs; item.avgToolCalls = item.toolCalls / item.runs
    item.avgRetries = item.retries / item.runs; item.avgDurationMs = item.durationMs / item.runs
  }
  return { runs: rows.length, duplicateRows, uniqueRuns: rows.length - duplicateRows, models }
}

const [command, ...args] = process.argv.slice(2)
if (command === 'record') {
  const input = JSON.parse(readFileSync(resolve(args[0]), 'utf8'))
  for (const key of ['model', 'promptVersion', 'success', 'tokens', 'toolCalls']) if (input[key] === undefined) throw new Error(`missing metric field: ${key}`)
  const record = { at: input.at ?? new Date().toISOString(), model: String(input.model), promptVersion: String(input.promptVersion), task: String(input.task ?? ''), success: toBoolean(input.success), tokens: Number(input.tokens), toolCalls: Number(input.toolCalls), retries: Number(input.retries ?? 0), durationMs: Number(input.durationMs ?? 0), regression: toBoolean(input.regression ?? false) }
  if (!Number.isFinite(record.tokens) || !Number.isFinite(record.toolCalls)) throw new Error('tokens and toolCalls must be numbers')
  mkdirSync(metricsDir, { recursive: true }); appendFileSync(runsPath, JSON.stringify(record) + '\n', 'utf8')
  console.log(JSON.stringify({ recorded: true, file: runsPath, record }, null, 2))
} else if (command === 'summary') {
  console.log(JSON.stringify(summarizeRuns(), null, 2))
} else if (command === 'assess') {
  const { record } = loadRecord(args[0]); console.log(JSON.stringify({ candidate: record.candidate, ...assess(record) }, null, 2))
} else if (command === 'promote') {
  const { record } = loadRecord(args[0]); const verdict = assess(record)
  if (!verdict.eligible) throw new Error(`candidate rejected: ${verdict.reasons.join('; ')}`)
  if (policy.autoPromote !== true && args[1] !== '--force') throw new Error('autoPromote=false; pass --force after human review')
  const file = safeName(record.file); const source = join(candidates, file); const target = join(prompts, file)
  if (!existsSync(source)) throw new Error(`candidate file not found: ${source}`)
  mkdirSync(history, { recursive: true }); if (existsSync(target)) copyFileSync(target, historyPath(record.model, file)); copyFileSync(source, target)
  record.promotedAt = new Date().toISOString(); record.verdict = verdict
  audit({ action: 'promote', model: record.model, candidate: record.candidate, file, sha256: record.sha256 ?? null, verdict })
  writeFileSync(join(candidates, `${safeName(record.candidate)}.promoted.json`), JSON.stringify(record, null, 2) + '\n')
  console.log(JSON.stringify({ promoted: true, target, ...verdict }, null, 2))
} else if (command === 'rollback') {
  const [model, file, historyFile] = args; const source = join(history, safeName(historyFile)); const target = join(prompts, safeName(file))
  if (!existsSync(source)) throw new Error(`history file not found: ${source}`); copyFileSync(source, target)
  audit({ action: 'rollback', model, file, historyFile })
  console.log(JSON.stringify({ rolledBack: true, model, target, source }, null, 2))
} else if (command === 'list') {
  console.log(JSON.stringify(readdirSync(candidates).filter(file => file.endsWith('.json')), null, 2))
} else {
  console.error('Usage: node evolve.mjs record <metrics.json> | summary | assess <candidate.json> | promote <candidate.json> [--force] | rollback <model> <prompt-file> <history-file> | list')
  process.exit(2)
}
