import { readFileSync } from "node:fs"
const f="C:\\Users\\NINGMEI\\AppData\\Local\\Temp\\dsh-spill-3udlWD\\session-949171aab678\\c9af46c61d30-cordis_inspect.txt"
const j=JSON.parse(readFileSync(f,"utf8"))
const B=s=>Buffer.byteLength(s,"utf8")
for(const n of ["pwsh","workflow","plugin_manager","ask_user_question"]){
  const t=j.data.tools.find(x=>x.name===n)
  if(!t) continue
  const db=B(t.description||"")
  const pb=B(JSON.stringify(t.parameters||{}))
  console.log(`${n}: 总 ${B(JSON.stringify({name:t.name,description:t.description,parameters:t.parameters}))} B`)
  console.log(`   description: ${db} B  (${(t.description||"").length} 字)`)
  console.log(`   parameters : ${pb} B`)
  console.log(`   描述前 100 字: ${(t.description||"").slice(0,100)}`)
  console.log("")
}
