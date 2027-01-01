import { readFileSync } from "node:fs"
const j=JSON.parse(readFileSync("C:\\Users\\NINGMEI\\AppData\\Local\\Temp\\dsh-spill-3udlWD\\session-949171aab678\\c9af46c61d30-cordis_inspect.txt","utf8"))
const B=s=>Buffer.byteLength(s,"utf8")
for(const n of ["see_now","browser","episodic_record","say","tool_reveal","flow_lock"]){
  const t=j.data.tools.find(x=>x.name===n)
  if(!t){console.log(n,"不在");continue}
  console.log(`${n}:`)
  console.log(`  parameters = ${JSON.stringify(t.parameters)}`)
  console.log(`  desc 长度  = ${(t.description||"").length} 字`)
  console.log("")
}
