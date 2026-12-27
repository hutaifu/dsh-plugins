/**
 * Model-adaptive prompt plugin for DeepSeek Harness.
 *
 * Registers one system-prompt section whose text is resolved at every
 * assembly: it reads the current model selection, matches rules in
 * prompts/rules.json, and injects the corresponding markdown file
 * (re-read from disk each time, so edits apply on the next step).
 */
import { statSync, readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const packageDir = dirname(fileURLToPath(import.meta.url))

/** Resolve the prompts library directory: config override > sibling dir > DSH_HOME default. */
function resolvePromptsDir(config) {
  const candidates = [
    config?.promptsDir,
    join(packageDir, 'prompts'),
    join(process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? '', '.dsh'), 'model-prompts'),
  ].filter(Boolean)
  for (const dir of candidates) {
    if (existsSync(dir)) return dir
  }
  return candidates[candidates.length - 1]
}

/** Match one model id against a rule pattern (substring, case-insensitive). */
function matches(pattern, modelId) {
  return modelId.toLowerCase().includes(String(pattern).toLowerCase())
}

export const inject = ['systemPrompt']

export function apply(ctx, config) {
  const promptsDir = resolvePromptsDir(config)
  const log = ctx.logger('model-adaptive-prompt')

  /** Cached rule file mtime to avoid re-parsing on every assembly. */
  let rulesCache = { mtimeMs: -1, rules: [] }
  /** Cached markdown text keyed by path with mtime validation. */
  const fileCache = new Map()

  function loadRules() {
    const rulesPath = join(promptsDir, 'rules.json')
    try {
      const stat = existsSync(rulesPath) ? statSync(rulesPath) : null
      if (!stat) return []
      if (stat.mtimeMs === rulesCache.mtimeMs) return rulesCache.rules
      const parsed = JSON.parse(readFileSync(rulesPath, 'utf8').replace(/^\uFEFF/, ''))
      if (!Array.isArray(parsed)) throw new Error('rules.json must be an array')
      rulesCache = { mtimeMs: stat.mtimeMs, rules: parsed }
      return parsed
    } catch (error) {
      log.warn('failed to load rules.json: %s', error.message)
      return []
    }
  }

  function readPromptFile(file) {
    if (typeof file !== 'string' || file.includes('\\0') || file.includes('..') || file.includes('/') || file.includes('\\')) {
      log.warn('rejected unsafe prompt filename: %s', String(file))
      return null
    }
    const path = join(promptsDir, file)
    try {
      const stat = statSync(path)
      const cached = fileCache.get(path)
      if (cached && cached.mtimeMs === stat.mtimeMs) return cached.text
      const text = readFileSync(path, 'utf8')
      fileCache.set(path, { mtimeMs: stat.mtimeMs, text })
      return text
    } catch (error) {
      log.warn('failed to read prompt file "%s": %s', file, error.message)
      return null
    }
  }

  /** Pick the first rule whose patterns match; returns { file, rule } or null. */
  function selectRule(modelId) {
    if (!modelId || typeof modelId !== 'string') return null
    for (const rule of loadRules()) {
      const patterns = Array.isArray(rule.match) ? rule.match : [rule.match]
      if (patterns.some(pattern => pattern !== undefined && matches(pattern, modelId))) {
        return rule
      }
    }
    return null
  }

  /** Extract a compact model id from the assembly context. */
  function resolveModelId(context) {
    const selection = context?.modelSelection ?? context?.session?.modelSelection
    if (typeof selection === 'string') return selection
    if (selection && typeof selection === 'object') {
      return selection.model ?? selection.modelId ?? selection.id ?? selection.name ?? ''
    }
    return ''
  }

  ctx.systemPrompt.section({
    name: 'model-adaptive:discipline',
    order: 250,
    text: (context) => {
      const modelId = resolveModelId(context)
      const rule = selectRule(modelId)
      const file = rule?.file ?? (config?.defaultFile ?? 'default.md')
      const body = readPromptFile(file)
      if (!body || body.trim().length === 0) return ''
      const maxChars = Number(config?.maxChars ?? 12000)
      if (Number.isFinite(maxChars) && maxChars > 0 && body.length > maxChars) {
        log.warn('prompt file "%s" exceeds maxChars=%d; skipped', file, maxChars)
        return ''
      }
      return body.trim()
    },
    interpolate: false,
    replacement: 'The model-adaptive discipline instructions have changed.',
    retirement: 'The model-adaptive discipline instructions no longer apply.',
  })

  log.info('model-adaptive-prompt active; prompts dir: %s', promptsDir)
}
