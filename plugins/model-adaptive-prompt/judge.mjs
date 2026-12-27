#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const [recordFile, verdictFile] = process.argv.slice(2)
if (!recordFile || !verdictFile) {
  console.error('Usage: node judge.mjs <candidate.json> <judge.json>')
  process.exit(2)
}
function readJson(file) { return JSON.parse(readFileSync(resolve(file), 'utf8').replace(/^\uFEFF/, '')) }
const record = readJson(recordFile)
const verdict = readJson(verdictFile)
if (typeof verdict.approved !== 'boolean') throw new Error('judge.approved must be boolean')
if (typeof verdict.reason !== 'string' || verdict.reason.trim().length < 10) throw new Error('judge.reason must contain at least 10 characters')
if (verdict.reason.length > 2000) throw new Error('judge.reason exceeds 2000 characters')
if (verdict.risks !== undefined && !Array.isArray(verdict.risks)) throw new Error('judge.risks must be an array')
record.judge = {
  approved: verdict.approved,
  status: verdict.approved ? 'approved' : 'rejected',
  reason: verdict.reason.trim(),
  risks: (verdict.risks ?? []).map(String).slice(0, 20),
  judgedAt: new Date().toISOString(),
  judgeModel: verdict.judgeModel ? String(verdict.judgeModel) : 'unknown',
}
writeFileSync(resolve(recordFile), JSON.stringify(record, null, 2) + '\n')
console.log(JSON.stringify({ updated: true, candidate: record.candidate, judge: record.judge }, null, 2))
