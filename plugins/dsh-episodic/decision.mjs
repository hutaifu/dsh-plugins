// Pure parser; only a complete, direct, read-only check request can qualify.
export function decide(text){
  const skip={eligible:false,rules:[]}
  if(typeof text!=='string'||text.length>4096)return skip
  const parts=text.trim().split(/\r?\n/)
  if(parts.length>8)return skip
  const rules=[], seen=new Set()
  for(const line of parts){
    const m=/^(?:请)?检查[ ]*([\p{L}\p{N}_/-]+\.(?:txt|md|json))\s*(?:包含\s*|字段\s*([\p{L}\p{N}_.-]+)\s*等于\s*)(.+)$/u.exec(line.trim())
    if(!m||m[1].split('/').some(s=>!s||s.startsWith('.')||/^(?:aux|nul|con|prn|com\d|lpt\d)(?:\.|$)/i.test(s)))return skip
    const [,file,key,raw]=m
    let expected
    try{expected=JSON.parse(raw)}catch{return skip}
    if(typeof expected==='number'&&!Number.isSafeInteger(expected))return skip
    if(expected!==null&&!['string','boolean','number'].includes(typeof expected))return skip
    if(typeof expected==='string'&&(!expected.trim()||expected.length>256))return skip
    if(key?(!file.endsWith('.json')||key.split('.').some(k=>!k)):typeof expected!=='string')return skip
    const id=JSON.stringify([file.toLowerCase(),key||expected,key!==undefined])
    if(seen.has(id))return skip
    seen.add(id)
    rules.push(Object.freeze(key?{file,kind:'json-equals',keys:Object.freeze(key.split('.')),expected}:{file,kind:'contains',expected}))
  }
  return Object.freeze({eligible:true,rules:Object.freeze(rules)})
}
import {randomUUID,createHash} from 'node:crypto'
import {checkArtifact} from './artifact-check.mjs'
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex')
export function snapshotEvidence(taskId,s){
  return `${s.runId}: ${s.results.filter(x=>x.status==='pass').length}/${s.count} passed; ${hash([taskId,s.standard,s.at,s.results])}`
}
export function validSnapshot(e){
  const s=e?.snapshot
  if(!s||s.taskId!==e.taskId||e.verified!==true||e.verifiedBy!=='direct-artifact-check'||e.terminal!=='completed'||e.failures!==0||e.interventions!==0||!(e.toolCalls>0)||e.toolCalls!==e.toolResults)return false
  if(!Number.isSafeInteger(s.at)||!Number.isSafeInteger(s.count)||s.count<1||s.count>8||!Array.isArray(s.results)||s.results.length!==s.count||!/^[a-f0-9]{64}$/.test(s.standard)||!/^[-a-f0-9]{36}$/.test(s.runId))return false
  if(s.results.some(x=>!['fail','pass'].includes(x?.status)||!/^[a-f0-9]{64}$/.test(x.digest)))return false
  return e.outcome===(s.results.some(x=>x.status==='fail')?'failure':'success')&&e.resultEvidence===snapshotEvidence(e.taskId,s)
}
export function freezeRequest(message,sid,turn,root,at){
  if(message?.source?.kind!=='user'||message.role!=='user'||!Array.isArray(message.content)||message.content.length!==1||message.content[0]?.type!=='text')return null
  if(typeof sid!=='string'||!sid.trim()||sid==='default'||!Number.isSafeInteger(turn)||turn<0||!root||!Number.isSafeInteger(at))return null
  const {eligible,rules}=decide(message.content[0].text)
  if(!eligible)return null
  return Object.freeze({sessionId:sid,taskId:`${sid}:t${turn}`,runId:randomUUID(),at,root,rules,standard:hash([root,rules])})
}
export function inspectRequest(plan,sid,turn,root,now){
  if(!plan||plan.sessionId!==sid||plan.taskId!==`${sid}:t${turn}`||root!==plan.root||!Number.isSafeInteger(now)||now<plan.at||now-plan.at>=3600000||hash([root,plan.rules])!==plan.standard)return {outcome:'unknown',verified:false}
  const results=plan.rules.map(r=>checkArtifact(root,r))
  const failed=results.findIndex(x=>x.status==='fail')
  if(results.some(x=>x.status==='unknown'))return {outcome:'unknown',verified:false,results}
  const r=plan.rules[failed]
  return {outcome:r?'failure':'success',verified:true,results,...(r?{replan:`核对 ${r.file} ${r.keys?'字段 '+r.keys.join('.')+' 的值与类型':'的原文与大小写'}；修正后重新发送原检查请求。`}:{})}
}
