import { readFileSync } from "node:fs"
const BPT=2.5
const fold=JSON.parse(readFileSync("fold.json","utf8"))
const byName=new Map(fold.map(x=>[x.name,x]))
const wantFold=new Set(fold.map(x=>x.name))
const j=JSON.parse(readFileSync("C:\\Users\\NINGMEI\\AppData\\Local\\Temp\\dsh-spill-3udlWD\\session-949171aab678\\c9af46c61d30-cordis_inspect.txt","utf8"))
const B=s=>Buffer.byteLength(s,"utf8")
const EMPTY={type:"object",properties:{}}
const firstSentence=(s,max)=>{const m=s.match(/[^.!?。！？]*[.!?。！？]/);const t=(m?m[0]:s).trim();return t.length>max?t.slice(0,max):t}
const shortDesc=n=>{const h=byName.get(n);return h?.short?h.short:`${n}（参数未展开，需要时用 tool_reveal 查）`}

let before=0, after=0, foldParams=0, foldDesc=0, slimDesc=0, keepFull=0
for(const d of j.data.tools){
  const orig={name:d.name,description:d.description,parameters:d.parameters}
  before+=B(JSON.stringify(orig))
  if(!wantFold.has(d.name)){ after+=B(JSON.stringify(orig)); keepFull++; continue }
  const p=d.parameters||{}
  const keys=p.properties?Object.keys(p.properties).length:0
  const hasParams=keys>0
  let desc=d.description||""
  let params=p
  if(hasParams){ params=EMPTY; foldParams++ }
  if(desc.length>40){ desc=shortDesc(d.name); foldDesc++ }
  else if(desc.length>120){ desc=firstSentence(desc,40); slimDesc++ }
  after+=B(JSON.stringify({name:d.name,description:desc,parameters:params}))
}
console.log(`改前 schema 总量: ${before} B ≈ ${(before/BPT/1000).toFixed(1)}K`)
console.log(`改后 schema 总量: ${after} B ≈ ${(after/BPT/1000).toFixed(1)}K`)
console.log(`省下           : ${before-after} B ≈ ${((before-after)/BPT/1000).toFixed(1)}K`)
console.log("")
console.log(`折参数 ${foldParams} 个 / 压描述 ${foldDesc} 个 / 保留原样 ${keepFull} 个`)
