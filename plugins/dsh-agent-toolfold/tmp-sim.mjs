import { readFileSync } from "node:fs"
const fold=JSON.parse(readFileSync("fold.json","utf8"))
const wantFold=new Set(fold.map(x=>x.name))
const j=JSON.parse(readFileSync("C:\\Users\\NINGMEI\\AppData\\Local\\Temp\\dsh-spill-3udlWD\\session-949171aab678\\c9af46c61d30-cordis_inspect.txt","utf8"))
const tools=j.data.tools

let wouldFold=0, skipNoWant=[], skipNoParams=[], skipZeroKeys=[], wouldKeep=[]
for(const d of tools){
  if(!d||typeof d.name!=="string") continue
  if(!wantFold.has(d.name)){ skipNoWant.push(d.name); continue }
  const p=d.parameters
  if(!p||typeof p!=="object"){ skipNoParams.push(d.name); continue }
  const keys=p.properties?Object.keys(p.properties).length:0
  if(keys===0){ skipZeroKeys.push(d.name); continue }
  wouldFold++
}
console.log("总工具:", tools.length)
console.log("会折  :", wouldFold)
console.log("")
console.log("不在 fold.json 的 ("+skipNoWant.length+"):", skipNoWant.join(", "))
console.log("")
console.log("无 parameters 的 ("+skipNoParams.length+"):", skipNoParams.join(", "))
console.log("")
console.log("parameters 无 properties 的 ("+skipZeroKeys.length+"):", skipZeroKeys.join(", "))
