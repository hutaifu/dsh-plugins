import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'

export function checkArtifact(root,rule) {
  const unknown=reason=>({status:'unknown',reason})
  if (!rule || typeof rule.file!=='string' || !rule.file || /[:\0]/.test(rule.file) || path.isAbsolute(rule.file) || rule.file.split(/[\\/]/).includes('..')) return unknown('invalid-path')
  const {kind,expected,keys}=rule
  if(kind==='contains') {
    if(typeof expected!=='string'||!expected.trim())return unknown('invalid-expectation')
  } else if(kind!=='json-equals'||!Array.isArray(keys)||!keys.length||keys.some(k=>typeof k!=='string'||!k)||!(expected===null||['boolean','string'].includes(typeof expected)||Number.isFinite(expected)))return unknown('invalid-rule')
  try {
    const base=fs.realpathSync(root),target=fs.realpathSync(path.resolve(base,rule.file))
    const rel=path.relative(base,target)
    if(!rel||rel.startsWith('..')||path.isAbsolute(rel))return unknown('outside-root')
    const st=fs.statSync(target)
    if(!st.isFile()||st.size>1048576)return unknown('unsupported-file')
    const data=fs.readFileSync(target)
    const text=new TextDecoder('utf-8',{fatal:true}).decode(data)
    const digest=createHash('sha256').update(data).digest('hex')
    const result=ok=>({status:ok?'pass':'fail',digest})
    if(kind==='contains')return result(text.includes(expected))
    let obj=JSON.parse(text)
    for(const key of keys){
      if(!obj||typeof obj!=='object'||!Object.hasOwn(obj,key))return result(false)
      obj=obj[key]
    }
    return result(obj===expected)
  } catch(e){return unknown(e instanceof SyntaxError?'invalid-json':'unreadable')}
}
