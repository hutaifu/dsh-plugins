# dsh-tooltype-tolerant

一次性根治 DSH 工具「非字符串参数报 `must be a number/array/object/boolean`」这一类问题。

## 根因

当前模型的 function-calling 通道会把工具参数里的 number / array / object / boolean 序列化成字符串。
DSH 的 `defineTool` 用严格 JSON Schema 校验（`validateJsonSchemaValue`），于是拒绝：
`"revision" must be a number`、`"queries" must be an array`、`"meta" must be an object`……

受影响的都是「DSH 插件工具」：`update_goal`(revision:number)、`job_output`(wait:bool/timeout:number)、
`workflow`(meta/args:object)、`web_search`(queries:array) 等。
harness 原生工具（read 的 offset/limit 等）走另一条通道，类型保真，所以没事。

之前的 `dsh-websearch-tolerant` 只给 `web_search` 打了个 scoped 补丁，其它工具仍裸着。
本插件从根上一次性覆盖全部工具。

## 做法

在 `tools/pre-execute`（dispatch 前唯一的全局 waterfall 拦截点，`prepend` 最早执行）里：

1. 用 `ctx.tools.get(exec.name, exec.agent)` 取该工具编译后的 parameters schema；
2. 按 schema 把 `exec.arguments` 里被揉坏的字符串归位回声明类型：
   - `number`/`integer`：`"2"` → `2`（非法/丢精度则原样放过）
   - `boolean`：`"true"`/`"false"` → `true`/`false`
   - `object`/`array`：JSON 字符串 → `JSON.parse` 后的结构，并递归归位子字段
    - `oneOf`/`anyOf`：JSON 串优先还原成结构分支（web_search 的 queries 等）
3. 已是正确的类型原样放过；无法安全转换的原样放过，让宿主报真实语义错误。

只改类型不改合法值，不改 DSH 安装文件、不碰 ASAR，可在 Plugins 面板卸载回滚。

## 关键坑

1. **`inject` 必须写进 default export**：`export default { name, inject, apply }`。
   cordis 加载器读 default export；只写命名导出会导致 `ctx.tools` 未注入。
2. **prepend 必须最早**：本插件要在 `checkGuards`、其它 pre-execute 审核之前归位，故 `{ prepend: true }`。
3. 本插件挂的是**全局** `ctx.on('tools/pre-execute')`，`application: applied` 后**立即对当前会话生效**，
   不像 `dsh-websearch-tolerant`（挂在 `agent/created`，需重启或新开会话才对新 agent 生效）。

## 验证

安装后（实测无需重启）：
- 直接调 `update_goal` 传数字 revision 不再报 `must be a number`；
- `workflow` 传 meta 对象、`job_output` 传 wait 布尔都不再报类型错；
- 单测：`_test.mjs`（13 项全过）。

## 来源

workspace: `D:\ai模型探索\dsh-tooltype-tolerant`
安装方式: `plugin_manager install_bundle`，目标为本目录绝对路径。
