import fs from 'node:fs'

const P = 'C:/Users/NINGMEI/.dsh/profiles/desktop/package.json'
const j = JSON.parse(fs.readFileSync(P, 'utf8').replace(/^\uFEFF/, ''))
j.dependencies = j.dependencies || {}
j.dependencies['dsh-agent-toollog'] = 'link:D:/dsh-workspace/dsh-agent-toollog'
const bundles = j.dsh?.profile?.bundles
if (!Array.isArray(bundles)) throw new Error('no dsh.profile.bundles')
if (!bundles.includes('dsh-agent-toollog')) bundles.push('dsh-agent-toollog')
fs.writeFileSync(P, JSON.stringify(j, null, 2) + '\n', 'utf8')
console.log('bundles=', bundles.length, 'toollog=', bundles.includes('dsh-agent-toollog'), 'tray=', bundles.includes('dsh-agent-tray'), 'fold=', bundles.includes('dsh-agent-toolfold'), 'trim=', bundles.includes('dsh-tool-trim'))