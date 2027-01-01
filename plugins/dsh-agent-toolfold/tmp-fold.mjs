import { readFileSync } from "node:fs"
const j=JSON.parse(readFileSync("fold.json","utf8"))
const arr=Array.isArray(j)?j:(j.tools||j.items||Object.values(j)[0])
console.log("总条数:", arr.length)
console.log("第一条样例:", JSON.stringify(arr[0]))
console.log("")
for(const n of ["workflow","plugin_manager","schedule_create","subagent","pwsh","see_now"]){
  const hit=arr.find(x=>x.name===n)
  console.log(n.padEnd(18), hit?JSON.stringify(hit):"❌ 不在名单")
}
