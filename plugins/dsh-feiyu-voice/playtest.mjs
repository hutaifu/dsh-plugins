import { playFile } from './lib/play.js'

const file = process.argv[2]
console.log('file:', file)
const p = await playFile(file)
console.log('play result:', JSON.stringify(p))
process.exit(p.ok ? 0 : 1)
