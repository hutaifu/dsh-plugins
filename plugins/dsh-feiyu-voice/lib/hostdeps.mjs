// lib/hostdeps.mjs —— 从宿主那棵树里取 @deepseek-ai/*（拿不到就退到自己的依赖）。
//
// 桌面版 profile 的 node_modules 里通常只有 schemastery，没有 dsh-tools；
// 而插件一顶层裸 import 它们，整条插件就会「failed to import」而不激活。
// 这里的策略：
//   ① 先按可能的宿主位置逐个找包（Electron 的 resourcesPath、Profile 树、$DSH_HOST_MODULES）；
//   ② 找不到再裸 import（自己 node_modules 里装的那份）；
//   ③ schemastery 彻底拿不到 → 没有 Config，但插件照常加载。

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SELF_MODULES = join(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', '@deepseek-ai')

export function candidateRoots() {
  const out = []
  const push = (p) => { if (p && !out.includes(p)) out.push(p) }
  push(process.env.DSH_HOST_MODULES)

  // Electron 主进程里 process.resourcesPath 指向安装包的 resources 目录
  const resources = process.resourcesPath
  if (resources) {
    push(join(resources, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai'))
    push(join(resources, 'app', 'dsh', 'node_modules', '@deepseek-ai'))
  }

  const appdata = process.env.APPDATA
  if (appdata) push(join(appdata, 'npm', 'node_modules', '@deepseek-ai'))

  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  try {
    for (const p of readdirSync(join(dshHome, 'profiles'))) {
      push(join(dshHome, 'profiles', p, 'node_modules', '@deepseek-ai'))
    }
  } catch { /* 没有 profile 目录就算了 */ }

  push(SELF_MODULES)
  return out
}

function entryUrlFor(root, name) {
  try {
    const dir = join(root, name)
    const pkgFile = join(dir, 'package.json')
    if (!existsSync(pkgFile)) return null
    const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
    const dot = pkg.exports?.['.']
    const rel = typeof dot === 'string' ? dot : (dot?.import || dot?.default || pkg.module || pkg.main)
    if (!rel) return null
    const file = join(dir, String(rel).replace(/^\.\//, ''))
    return existsSync(file) ? pathToFileURL(file).href : null
  } catch { return null }
}

async function fromHostTree(name, log) {
  for (const root of candidateRoots()) {
    if (root === SELF_MODULES) continue
    const url = entryUrlFor(root, name)
    if (!url) continue
    try {
      const mod = await import(url)
      log(`${name}：从宿主树取到`)
      return mod
    } catch { /* 下一个候选 */ }
  }
  return null
}

/** 拿不到宿主 dsh-tools 时的本地等价实现：只做 object 必须有 additionalProperties 的校验。 */
function localDefineTool(options, log) {
  const check = (schema, where) => {
    if (!schema || typeof schema !== 'object') return
    if (schema.type === 'object' && schema.additionalProperties === undefined) {
      throw new Error(`defineTool(${options.name}): ${where} 是 object 却没写 additionalProperties`)
    }
    for (const [k, v] of Object.entries(schema.properties || {})) check(v, `${where}.properties.${k}`)
  }
  check(options.parameters, 'parameters')
  check(options.output?.schema, 'output.schema')
  log?.(`dsh-tools 拿不到 —— 用本地等价实现顶上了（工具 ${options.name}）`)
  return options
}

export async function loadHostDeps() {
  const notes = []
  const log = (m) => notes.push(m)

  let zMod = await fromHostTree('schemastery', log)
  if (!zMod) {
    try {
      zMod = await import('@deepseek-ai/schemastery')
      log('schemastery：宿主树里没有，用自己依赖里那份')
    } catch {
      log('⚠️ schemastery 彻底拿不到 —— 没有 Config，设置页降级（插件本体照常跑）')
    }
  }
  const z = zMod?.default ?? zMod ?? null

  let dtMod = await fromHostTree('dsh-tools', log)
  if (!dtMod) {
    try {
      dtMod = await import('@deepseek-ai/dsh-tools')
      log('dsh-tools：宿主树里没有，用自己依赖里那份')
    } catch {
      log('dsh-tools 拿不到 —— 用本地等价实现顶上')
      dtMod = null
    }
  }
  const defineTool = dtMod?.defineTool || ((options) => localDefineTool(options, log))

  return { z, defineTool, notes }
}
