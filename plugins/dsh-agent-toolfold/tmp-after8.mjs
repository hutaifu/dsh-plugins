import { readFileSync } from "node:fs"
const BPT=2.5
const fold=JSON.parse(readFileSync("fold.json","utf8"))
const byName=new Map(fold.map(x=>[x.name,x]))
const wantFold=new Set(fold.map(x=>x.name))
const j=JSON.parse(readFileSync("C:\\Users\\NINGMEI\\AppData\\Local\\Temp\\dsh-spill-3udlWD\\session-949171aab678\\c9af46c61d30-cordis_inspect.txt","utf8"))
const B=s=>Buffer.byteLength(s,"utf8")
const EMPTY={type:"object",properties:{}}
const shortDesc=n=>{const h=byName.get(n);return h?.short?h.short:`${n}（参数未展开，需要时用 tool_reveal 查）`}
let foldPart=0, keepPart=0, keepList=[]
for(const d of j.data.tools){
  const p=d.parameters||{}
  const keys=p.properties?Object.keys(p.properties).length:0
  if(!wantFold.has(d.name)){
    const b=B(JSON.stringify({name:d.name,description:d.description,parameters:p}))
    keepPart+=b; keepList.push({n:d.name,b}); continue
  }
  const desc=(d.description||"").length>40?shortDesc(d.name):(d.description||"")
  foldPart+=B(JSON.stringify({name:d.name,description:desc,parameters:keys>0?EMPTY:p}))
}
const total=foldPart+keepPart
console.log("=== 加入 7 个后的模拟 ===")
console.log(`已折工具 : ${String(foldPart).padStart(6)} B ≈ ${(foldPart/BPT/1000).toFixed(1)}K`)
console.log(`保留完整 : ${String(keepPart).padStart(6)} B ≈ ${(keepPart/BPT/1000).toFixed(1)}K`)
console.log(`合计     : ${String(total).padStart(6)} B ≈ ${(total/BPT/1000).toFixed(1)}K   (之前 12.0K)`)
console.log("")
console.log("还剩", keepList.length, "个未折:")
keepList.sort((a,b)=>b.b-a.b).forEach(x=>console.log(`  ${x.n.padEnd(22)} ${String(x.b).padStart(5)} B ≈ ${(x.b/BPT/1000).toFixed(2)}K`))
