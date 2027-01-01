import { readFileSync } from "node:fs"
const j=JSON.parse(readFileSync("C:\\Users\\NINGMEI\\AppData\\Local\\Temp\\dsh-spill-3udlWD\\session-949171aab678\\c9af46c61d30-cordis_inspect.txt","utf8"))
const t=j.data.tools.find(x=>x.name==="pwsh")
console.log("=== description 全文 ===")
console.log(t.description)
console.log("")
console.log("=== parameters ===")
console.log(JSON.stringify(t.parameters,null,2))
