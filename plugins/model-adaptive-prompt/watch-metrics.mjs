#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, watch, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const inputDir = resolve(process.argv[2] ?? join(root, 'exports'))
const statePath = join(root, 'metrics', '.import-state.json')
mkdirSync(inputDir, { recursive: true })
mkdirSync(dirname(statePath), { recursive: true })
let state = {}
const pending = new Set()
if (existsSync(statePath)) {
  try { state = JSON.parse(readFileSync(statePath, 'utf8').replace(/^\uFEFF/, '')) } catch { state = {} }
}
function persist() { writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n') }
function importFile(file) {
  const path = join(inputDir, file)
  if (!/\.jsonl?$/.test(file) || !existsSync(path) || pending.has(file)) return
  let stat
  try { stat = statSync(path) } catch { return }
  const signature = `${stat.size}:${stat.mtimeMs}`
  if (state[file] === signature) return
  pending.add(file)
  const child = spawn(process.execPath, [join(root, 'import-metrics.mjs'), path], { stdio: 'inherit' })
  child.on('exit', code => {
    pending.delete(file)
    if (code === 0) { state[file] = signature; persist() }
  })
}
for (const file of requireDir(inputDir)) importFile(file)
const watcher = watch(inputDir, (_event, file) => { if (file) setTimeout(() => importFile(String(file)), 250) })
console.log(JSON.stringify({ watching: inputDir, state: statePath }))
process.on('SIGINT', () => { watcher.close(); process.exit(0) })
function requireDir(dir) {
  try { return readdirSync(dir) } catch { return [] }
}
