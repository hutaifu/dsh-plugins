#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'

const root = dirname(fileURLToPath(import.meta.url))
const required = ['index.js', 'evolve.mjs', 'suggest.mjs', 'judge.mjs', 'import-metrics.mjs', 'watch-metrics.mjs', 'evolution.json', 'prompts/rules.json', 'prompts/default.md']
const checks = []
for (const relative of required) checks.push({ check: `exists:${relative}`, ok: existsSync(join(root, relative)) })
for (const relative of required.filter(file => file.endsWith('.js') || file.endsWith('.mjs'))) {
  const result = spawnSync(process.execPath, ['--check', join(root, relative)], { encoding: 'utf8' })
  checks.push({ check: `syntax:${relative}`, ok: result.status === 0, detail: result.stderr.trim() || undefined })
}
for (const relative of ['evolution.json', 'prompts/rules.json']) {
  try { JSON.parse(readFileSync(join(root, relative), 'utf8').replace(/^\uFEFF/, '')); checks.push({ check: `json:${relative}`, ok: true }) }
  catch (error) { checks.push({ check: `json:${relative}`, ok: false, detail: error.message }) }
}
const hashes = {}
try {
  const rules = JSON.parse(readFileSync(join(root, 'prompts/rules.json'), 'utf8').replace(/^\uFEFF/, ''))
  for (const rule of rules) {
    if (typeof rule.file !== 'string') continue
    const path = join(root, 'prompts', rule.file)
    if (existsSync(path)) hashes[rule.file] = createHash('sha256').update(readFileSync(path)).digest('hex')
  }
} catch {}
const failed = checks.filter(item => !item.ok)
const report = { ok: failed.length === 0, root, checked: checks.length, failed: failed.length, checks, promptHashes: hashes, at: new Date().toISOString() }
console.log(JSON.stringify(report, null, 2))
process.exit(failed.length ? 1 : 0)
