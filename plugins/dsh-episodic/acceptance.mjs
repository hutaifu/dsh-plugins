// Only consume predeclared checks from the same run. Caller validates receipt origin.
export function assess(contract, receipts) {
  const unknown = {outcome:'unknown', verified:false}
  const valid = x => typeof x === 'string' && x.trim().length > 0 && x.length <= 256
  const keys = ['sessionId','taskId','runId']
  if (!contract || !keys.every(k=>valid(contract[k])) || !Array.isArray(receipts)) return unknown
  const checks = contract.checks
  if (!Array.isArray(checks) || !checks.length || checks.length > 64 || !checks.every(valid) || new Set(checks).size !== checks.length) return unknown
  const seen = new Map()
  for (const r of receipts) {
    if (!r || !keys.every(k=>contract[k]===r[k]) || !checks.includes(r.check)) continue
    if (!valid(r.ref) || !['pass','fail'].includes(r.status)) return unknown
    if (seen.has(r.check) && seen.get(r.check).status !== r.status) return {...unknown, conflict:true}
    seen.set(r.check,{check:r.check,status:r.status,ref:r.ref})
  }
  if (seen.size !== checks.length) return unknown
  const failed = checks.filter(k=>seen.get(k).status==='fail')
  return {outcome:failed.length?'failure':'success',verified:true,receipts:[...seen.values()],
    resultEvidence:`${contract.runId}: ${seen.size-failed.length}/${seen.size} passed`,
    ...(failed.length ? {replan:correction(failed)} : {})}
}

function correction(failed) {
  const hints = new Map([
    ['list-hides-steps','检查列表是否返回编号、是否误入步骤展开分支'],
    ['detail-restores-steps','对照计划编号和存储的 steps，检查详情是否遗漏步骤'],
    ['detail-preserves-constraints','核对 anchor.doneWhen、outOfScope 与详情输出']
  ])
  return failed.slice(0,3).map(k=>`${k.slice(0,60)}：${hints.get(k)||'按回执复现并比较预期与实际值'}`).join('；')+'；修正后用新 runId 重跑全部验收项。'
}
// Only offer a hint on explicit recall. Never execute a remembered action.
export function transferHint(rows,query) {
  const q=String(query||'').trim().toLowerCase()
  if(q.length<2) return ''
  const groups=new Map(), blocked=new Set()
  for(const e of rows){
    const c=e.contract
    if(e.conflict || (e.verified && e.outcome!=='success')) blocked.add(e.taskId)
    if(!c || typeof c.domain!=='string' || !c.domain.trim() || typeof c.strategy!=='string') continue
    const key=JSON.stringify([c.domain,c.strategy])
    if(!groups.has(key)) groups.set(key,{c,tasks:new Set(),runs:new Set(),sessions:new Set(),bad:false})
    const g=groups.get(key)
    if(e.conflict || (e.verified && e.outcome!=='success')) g.bad=true
    if(e.verified!==true || e.verifiedBy!=='local-test-feed' || e.outcome!=='success' || e.taskId!==c.taskId || !e.taskId?.startsWith(c.sessionId+':t') || e.action!==c.strategy || !Array.isArray(e.receipts)) continue
    if(e.receipts.some(r=>!r?.ref?.startsWith?.(`test-receipts.jsonl#${c.runId}/`))) continue
    const v=assess(c,e.receipts.map(r=>({...c,check:r.check,status:r.status,ref:r.ref})))
    if(v.outcome!=='success' || v.resultEvidence!==e.resultEvidence || g.tasks.has(e.taskId) || g.runs.has(c.runId)) continue
    g.tasks.add(e.taskId);g.runs.add(c.runId);g.sessions.add(c.sessionId)
  }
  for(const {c,tasks,sessions,bad} of groups.values()){
    if(bad || sessions.size<2 || [...tasks].some(id=>blocked.has(id))) continue
    if(q!==c.domain.toLowerCase() && !(q.length>=4 && c.strategy.toLowerCase().includes(q))) continue
    return `参考策略（${c.domain}，${tasks.size} 个任务、${sessions.size} 个会话；本次需重新验证）：${c.strategy}`
  }
  return ''
}
