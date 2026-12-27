import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {declareChecks,evaluateChecks} from './test-feed.mjs'
import {checkArtifact} from './artifact-check.mjs'

const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex')
function rows(dir,name){
  const file=path.join(dir,name+'.jsonl')
  return fs.existsSync(file)?fs.readFileSync(file,'utf8').split('\n').filter(Boolean).map(x=>JSON.parse(x)):[]
}
function bind(root,spec,sessionId,turn){
  if(!sessionId || sessionId==='default'|| !Number.isSafeInteger(turn)||turn<0 || spec?.scope!=='whole-task'|| !Array.isArray(spec.rules)||!spec.rules.length||spec.rules.length>32)throw Error('invalid contract or scope')
  const checks=spec.rules.map(r=>`${r.kind}:${hash(r)}`)
  if(new Set(checks).size!==checks.length)throw Error('duplicate rule')
  return {sessionId,turn,taskId:`${sessionId}:t${turn}`,strategy:spec.strategy,domain:`artifacts:${hash([fs.realpathSync(root),spec]).slice(0,40)}`,checks}
}
export function registerArtifacts(dir,root,spec,sessionId,turn){
  const c=bind(root,spec,sessionId,turn)
  if(rows(dir,'test-contracts').some(x=>x.taskId===c.taskId))throw Error('already registered')
  return declareChecks(dir,c)
}
export async function verifyArtifacts(dir,root,spec,sessionId,turn,runId,startedAt){
  const b=bind(root,spec,sessionId,turn)
  const matches=rows(dir,'test-contracts').filter(x=>x.taskId===b.taskId)
  const c=matches[0], now=Date.now()
  if(matches.length!==1||c.sessionId!==sessionId||c.runId!==runId||c.domain!==b.domain||c.strategy!==b.strategy||hash(c.checks)!==hash(b.checks))throw Error('binding mismatch')
  if(!Number.isSafeInteger(startedAt)||!Number.isSafeInteger(c.atMs)||c.atMs>startedAt||startedAt>now||now-c.atMs>=3600000)throw Error('expired or wrong turn')
  if(rows(dir,'test-receipts').some(x=>x.runId===runId))throw Error('already evaluated')
  const results=spec.rules.map(r=>checkArtifact(root,r))
  if(results.some(r=>r.status==='unknown'))return {results,receipts:[]}
  const audit=path.join(dir,`artifact-${hash(runId)}.json`)
  fs.writeFileSync(audit,JSON.stringify({sessionId,turn,runId,checks:c.checks,results,atMs:now}),{flag:'wx'})
  const tests=Object.fromEntries(c.checks.map((k,i)=>[k,()=>results[i].status==='pass']))
  return {results,receipts:await evaluateChecks(dir,c,tests)}
}
