import { readFileSync } from "node:fs"
const fold=JSON.parse(readFileSync("fold.json","utf8"))
const have=new Set(fold.map(x=>x.name))
const j=JSON.parse(readFileSync("C:\\Users\\NINGMEI\\AppData\\Local\\Temp\\dsh-spill-3udlWD\\session-949171aab678\\c9af46c61d30-cordis_inspect.txt","utf8"))
const B=s=>Buffer.byteLength(s,"utf8")
const targets=["world_sync","memw_fuse","memw_decay","memw_status","memw_sync","terminal_list","user_terminal_list","tool_reveal"]
console.log("名字".padEnd(20),"在名单","字节","描述首句")
console.log("-".repeat(90))
let total=0
for(const n of targets){
  const t=j.data.tools.find(x=>x.name===n)
  if(!t){ console.log(n.padEnd(20),"❌工具不存在"); continue }
  const b=B(JSON.stringify({name:t.name,description:t.description,parameters:t.parameters}))
  total+=b
  const first=(t.description||"").split(/[.。]/)[0].slice(0,60)
  console.log(n.padEnd(20),(have.has(n)?"是":"否").padEnd(6),String(b).padStart(5),first)
}
console.log("-".repeat(90))
console.log("合计:",total,"B ≈",(total/2.5/1000).toFixed(1),"K")
