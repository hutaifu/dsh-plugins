import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'

// Trusted local harness only. Declare before turn/start, evaluate before turn/end.
export function declareChecks(dir,{sessionId,turn,strategy,domain='',checks}) {
  const text = s => typeof s==='string' && s.trim() && s.length<=160
  if (!text(sessionId) || sessionId==='default' || !Number.isSafeInteger(turn) || turn<0 || !text(strategy) || strategy.trim().length<4 || !Array.isArray(checks) || !checks.length || checks.length>64 || !checks.every(text) || new Set(checks).size!==checks.length) throw Error('Invalid test contract')
  const contract={sessionId,taskId:`${sessionId}:t${turn}`,runId:randomUUID(),strategy,domain,checks:[...checks],atMs:Date.now()}
  fs.appendFileSync(path.join(dir,'test-contracts.jsonl'),JSON.stringify(contract)+'\n')
  return Object.freeze({...contract,checks:Object.freeze(contract.checks)})
}

export async function evaluateChecks(dir,contract,tests) {
  const {sessionId,taskId,runId,checks}=contract
  const results=[]
  for (const check of checks) {
    if (!Object.hasOwn(tests,check) || typeof tests[check]!=='function') continue
    const value=await tests[check]() // thrown exceptions are infrastructure errors, not verdicts
    if (typeof value!=='boolean') continue
    const row={sessionId,taskId,runId,check,status:value?'pass':'fail',atMs:Date.now(),ref:`test-receipts.jsonl#${runId}/${checks.indexOf(check)}`}
    fs.appendFileSync(path.join(dir,'test-receipts.jsonl'),JSON.stringify(row)+'\n')
    results.push(row)
  }
  return results
}
