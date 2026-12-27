// 把 dsh-agent-toolfold 挂进 desktop profile。
// ★ 不用 PowerShell Set-Content：它会写 BOM，JSON.parse 直接抛（dsh-tool-trim/README.md 坑 1）。
import fs from 'node:fs'

const P = 'C:/Users/NINGMEI/.dsh/profiles/desktop/package.json'
const raw = fs.readFileSync(P, 'utf8').replace(/^\uFEFF/, '')
const j = JSON.parse(raw)

j.dependencies = j.dependencies || {}
j.dependencies['dsh-agent-toolfold'] = 'link:D:/dsh-workspace/dsh-agent-toolfold'
const bundles = j.dsh?.profile?.bundles
if (!Array.isArray(bundles)) throw new Error('package.json 里没有 dsh.profile.bundles')
if (!bundles.includes('dsh-agent-toolfold')) bundles.push('dsh-agent-toolfold')

fs.writeFileSync(P, JSON.stringify(j, null, 2) + '\n', 'utf8')
console.log('deps=', Object.keys(j.dependencies).length, 'bundles=', bundles.length, 'hasFold=', bundles.includes('dsh-agent-toolfold'))