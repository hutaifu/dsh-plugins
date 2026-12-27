import fs from 'node:fs'

const P = 'C:/Users/NINGMEI/.dsh/profiles/desktop/package.json'
const j = JSON.parse(fs.readFileSync(P, 'utf8').replace(/^\uFEFF/, ''))
j.dependencies = j.dependencies || {}
j.dependencies['dsh-agent-flowlock'] = 'link:D:/dsh-workspace/dsh-agent-flowlock'
const b = j.dsh?.profile?.bundles
if (!Array.isArray(b)) throw new Error('no dsh.profile.bundles')
if (!b.includes('dsh-agent-flowlock')) b.push('dsh-agent-flowlock')
fs.writeFileSync(P, JSON.stringify(j, null, 2) + '\n', 'utf8')
console.log('bundles=', b.length, 'flowlock=', b.includes('dsh-agent-flowlock'), 'tray=', b.includes('dsh-agent-tray'), 'fold=', b.includes('dsh-agent-toolfold'), 'toollog=', b.includes('dsh-agent-toollog'), 'trim=', b.includes('dsh-tool-trim'))