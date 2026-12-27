# dsh-tool-switch（本地移植）

会话级工具可见性开关。输入框下方「⚙ 工具」按钮，按分组勾选本会话模型可用哪些工具。关掉的工具从提示词清单、PTC 绑定、执行集合三处同时消失（调用返回 `UNKNOWN_TOOL`），下一条消息生效。

## 三个入口，同一份状态

| 入口 | 用在哪 | 依赖 |
|---|---|---|
| `⚙ 工具` 按钮 | 桌面版 composer dock | webServer + client bundle |
| `/tools` 斜杠命令 | CLI / 网页 composer | ctx.commands |
| `tool_switch` 工具 | 任何入口（含 headless/QQ） | ctx.tools |

`tool_switch` 自己永远不会被关掉，留一条回来的路。

```
/tools                     看分组和当前开关
/tools off rea             关掉 rea 整组
/tools on mcp__rea__       按前缀整片打开
/tools all off | all on    全关 / 全开
/tools reset               全部恢复
```

## 状态

`~/.dsh-tool-switch/state.json`，按 sessionId 记「关掉了哪些」。删掉它等于全部恢复。记关闭集合而非开启集合，所以后到的 MCP 工具默认可见。

## 与 dsh-tool-trim 共存

两者都走 `ctx.tools.restrict`（限制相交）。trim 用 `deny={从未调用的工具}` 静态裁剪，本插件按会话动态开关。trim 的 allow 集合已排除它隐藏的工具，两者不会冲突：工具被任一方关掉即不可见。

## 原理

- `agent.ctx.tools.restrict({ allow })` 只对当前 agent 生效，遮罩同时作用于 schema 清单、PTC 绑定、执行集合。
- 监听 `agent/created`/`agent/disposed`/`tools/change`，新会话与工具集变化自动重算；只有 allow 真的变了才重装，避免白白让提示词前缀失效。
- 卸载时撤掉自己装的所有遮罩。

## 已知边界

- agent 作用域内注册的工具关不掉（标 `· 会话固定`），框架规定 `tools.restrict` 管不到。
- 只有按会话，没有全局默认；新会话默认全开。
- HTTP 路由只监听回环、无额外鉴权，只改「本会话能用哪些工具」，不碰凭证/文件/执行权限。

MIT。移植自 https://github.com/suqing114/dsh-tool-switch
