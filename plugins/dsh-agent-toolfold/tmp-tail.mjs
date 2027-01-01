import { readFileSync } from "node:fs"
const a=JSON.parse(readFileSync("fold.json","utf8"))
a.slice(-8).forEach(x=>console.log(" ",JSON.stringify(x)))
console.log("总条数:",a.length)
