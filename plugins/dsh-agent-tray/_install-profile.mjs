// 把 dsh-agent-tray 挂进 desktop profile（照 dsh-agent-toolfold 的那份改的）。
import fs from 'node:fs'

const P = 'C:/Users/NINGMEI/.dsh/profiles/desktop/package.json'
const raw = fs.readFileSync(P, 'utf8').replace(/^\uFEFF/, '')
const j = JSON.parse(raw)

j.dependencies = j.dependencies || {}
j.dependencies['dsh-agent-tray'] = 'link:D:/dsh-workspace/dsh-agent-tray'
const bundles = j.dsh?.profile?.bundles
if (!Array.isArray(bundles)) throw new Error('package.json 里没有 dsh.profile.bundles')
if (!bundles.includes('dsh-agent-tray')) bundles.push('dsh-agent-tray')

fs.writeFileSync(P, JSON.stringify(j, null, 2) + '\n', 'utf8')
console.log('bundles=', bundles.length, 'hasTray=', bundles.includes('dsh-agent-tray'), 'hasFold=', bundles.includes('dsh-agent-toolfold'), 'hasTrim=', bundles.includes('dsh-tool-trim'))