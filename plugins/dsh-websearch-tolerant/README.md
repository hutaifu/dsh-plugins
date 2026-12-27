# dsh-websearch-tolerant

根治 DSH 里 `web_search` 的 `"queries" must be an array` 问题。

## 背景

根因不在 DSH：当前模型的 function-calling 会把 JSON 数组 / 嵌套对象参数序列化成字符串，
宿主严格 JSON Schema 校验因此拒绝 `web_search` 的 `queries: string[]`。
（同一个毛病也会让 `workflow` 的 `meta` 对象报 "must be an object"。）

## 做法

用官方 `ctx.tools.register()` 在 **agent scope** 覆盖注册同名 `web_search`：
- schema 用 `oneOf` 同时接受 `string` / `string[]`；
- execute 里把各种形态（真数组 / 单字符串 / JSON 字符串化的数组 / `{query}` / `{queries}`）统一归一化成数组，并过滤 null/空查询；缺少查询时明确报错；
- 再走官方 `ctx.web.search` 通道，结果与官方工具一致。

不修改 DSH 安装文件、不碰 ASAR，可通过 Plugins 面板禁用/移除回滚。

## 关键坑（务必记住）

1. **inject 必须写进 default export**：
   `export default { name, inject, apply }`。
   cordis 加载器读的是 default export；只写命名导出 `export const inject` 时，
   `ctx.web` 不会被注入，工具执行时报 `cannot get property "web" without inject`。
   本插件命名导出和 default 都写了 inject，双保险。

2. **覆盖注册挂在 `agent/created`**：装插件/改代码后必须**重启 DSH**（或新开会话），
   让新 agent 触发该事件并加载最新代码。

## 验证

重启后：
- `tool_reveal("web_search")` 应显示 `queries` 是 `oneOf`（string / array）。
- 调用 `web_search`，`queries` 传数组或字符串都应返回结果。

## 来源

workspace: `D:\ai模型探索\dsh-websearch-tolerant`
安装方式: `plugin_manager install_bundle`，已 link 进 desktop profile。
