#!/usr/bin/env node
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const candidates = join(root, 'candidates')
function safe(value) {
  if (!/^[a-zA-Z0-9._-]+$/.test(value)) throw new Error(`unsafe name: ${value}`)
  return value
}
const [command, ...args] = process.argv.slice(2)
const options = {}
for (let i = 0; i < args.length; i++) {
  if (!args[i].startsWith('--')) continue
  const [key, ...rest] = args[i].slice(2).split('=')
  options[key] = rest.length ? rest.join('=') : args[i + 1]?.startsWith('--') ? '' : args[++i]
}
if (command !== 'create') {
  console.error('Usage: node suggest.mjs create --model=name --file=prompt.md --evidence=evidence.json --metrics=metrics.json')
  process.exit(2)
}
for (const key of ['model', 'file', 'evidence', 'metrics']) if (!options[key]) throw new Error(`missing --${key}`)
const model = safe(options.model)
const file = safe(basename(options.file))
const readJson = file => JSON.parse(readFileSync(resolve(file), 'utf8').replace(/^\uFEFF/, ''))
const evidence = readJson(options.evidence)
const metrics = readJson(options.metrics)
const candidate = `${model}-${new Date().toISOString().replaceAll(':', '').replaceAll('.', '')}`
mkdirSync(candidates, { recursive: true })
const source = resolve(options.file)
const target = join(candidates, file)
const content = readFileSync(source)
const sha256 = createHash('sha256').update(content).digest('hex')
copyFileSync(source, target)
const record = {
  model, candidate, file, sha256, createdAt: new Date().toISOString(),
  evidence: Array.isArray(evidence) ? evidence : [evidence], metrics,
  judge: { approved: false, status: 'pending', reason: '' },
}
const recordPath = join(candidates, `${candidate}.json`)
writeFileSync(recordPath, JSON.stringify(record, null, 2) + '\n')
console.log(JSON.stringify({ candidate, prompt: target, record: recordPath, next: `评审后更新 ${recordPath} 的 judge.approved` }, null, 2))
