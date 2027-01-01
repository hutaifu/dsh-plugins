import { readFileSync } from "node:fs"
const f="C:\\Users\\NINGMEI\\AppData\\Local\\Temp\\dsh-spill-3udlWD\\session-949171aab678\\c9af46c61d30-cordis_inspect.txt"
const j=JSON.parse(readFileSync(f,"utf8"))
const B=s=>Buffer.byteLength(s,"utf8")
const BPT=2.5
let before=0, after=0, n=0
for(const t of j.data.tools){
  const p=t.parameters||{}
  const k=p.properties?Object.keys(p.properties).length:0
  if(k===0) continue
  const raw=t.description||""
  before+=B(JSON.stringify({name:t.name,description:raw,parameters:p}))
  // 模拟压到 120 字符
  const short=raw.length>120?raw.slice(0,120):raw
  after+=B(JSON.stringify({name:t.name,description:short,parameters:p}))
  n++
}
console.log(`未折 ${n} 个工具：`)
console.log(`  现在 : ${before} B ≈ ${(before/BPT/1000).toFixed(1)}K`)
console.log(`  压后 : ${after} B ≈ ${(after/BPT/1000).toFixed(1)}K`)
console.log(`  省   : ${before-after} B ≈ ${((before-after)/BPT/1000).toFixed(1)}K`)
