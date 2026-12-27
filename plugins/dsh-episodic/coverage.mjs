import {assess} from './acceptance.mjs'
import {validSnapshot} from './decision.mjs'
export function coverage(rows,since,until=Date.now()){
  if(!Number.isFinite(since)||!Number.isFinite(until)||since>until)throw Error('invalid window')
  const tasks=new Map(),reasons={}
  for(const e of rows){
    const at=Date.parse(e.at)
    if(e.auto!==true||!e.taskId||!(at>=since&&at<=until))continue
    tasks.set(e.taskId,tasks.has(e.taskId)?null:e)
  }
  let accepted=0,artifacts=0
  for(const e of tasks.values()){
    const c=e?.contract,r=e?.receipts
    let why
    if(!e)why='重复任务'
    else if(e.terminal!=='completed')why='未正常完成'
    else if(e.snapshot){
      if(!c&&validSnapshot(e)){accepted++;artifacts++}
      else why='快照不可核验或冲突'
    }
    else if(!c)why='无已绑定条件记录'
    else if(c.taskId!==e.taskId||!e.taskId.startsWith(c.sessionId+':t'))why='绑定异常'
    else if(!Array.isArray(r)||!Array.isArray(c.checks)||r.length!==c.checks.length)why='回执不全或重复'
    else {
      const v=assess(c,r.map(x=>({...c,...x})))
      if(e.verified!==true||e.verifiedBy!=='local-test-feed'||!v.verified||v.outcome!==e.outcome||v.resultEvidence!==e.resultEvidence||r.some(x=>x.ref!==`test-receipts.jsonl#${c.runId}/${c.checks.indexOf(x.check)}`))why='自动证据不足或冲突'
      else {accepted++;if(c.domain?.startsWith?.('artifacts:'))artifacts++}
    }
    if(why)reasons[why]=(reasons[why]||0)+1
  }
  return {total:tasks.size,accepted,artifacts,ratio:tasks.size?accepted/tasks.size:null,reasons}
}
