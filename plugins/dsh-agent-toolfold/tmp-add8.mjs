import { readFileSync, writeFileSync } from "node:fs"
const f="fold.json"
const arr=JSON.parse(readFileSync(f,"utf8"))
const have=new Set(arr.map(x=>x.name))
const add=[
  {name:"world_sync",         group:"认知账本", short:"因果图同步"},
  {name:"memw_fuse",          group:"记忆",     short:"融合重复记忆"},
  {name:"memw_decay",         group:"记忆",     short:"淡忘扫描"},
  {name:"memw_status",        group:"记忆",     short:"记忆重量统计"},
  {name:"memw_sync",          group:"记忆",     short:"同步记忆重量"},
  {name:"terminal_list",      group:"终端",     short:"列持久终端"},
  {name:"user_terminal_list", group:"终端",     short:"列用户终端"},
]
let n=0
for(const a of add){
  if(have.has(a.name)){ console.log("已有，跳过:",a.name); continue }
  arr.push(a); have.add(a.name); n++
}
writeFileSync(f, JSON.stringify(arr,null,2), "utf8")
console.log(`新增 ${n} 条，现在共 ${arr.length} 条`)
console.log("保留不折: tool_reveal（所有折叠工具的查询入口，折了没法查参数）")
