# dsh-tool-trim

用官方的 per-agent 工具掩码，把「在全部会话日志里从未被调用过」的工具
从模型可见集合里去掉。

## 它解决什么

当前会话每轮都把全部工具的 schema 发给模型。2026-11-20 实测：
92 个工具 = 88,096 B ≈ 25,911 token，**每轮都付**。

其中 26 个工具在**全部 512 个会话日志**里一次都没被调用过，
它们白占 15,577 B ≈ 4,581 token。这些工具本身没问题（`browser_type`、
`vision_trace`、`schedule_edit` 都是正经能力），只是「此刻用不上」——
它们应该在**外部清单**里待命，而不是每轮挂在模型眼前。

## 机制

`@deepseek-ai/dsh-tools` 的官方接口：

```js
ctx.tools.restrict({ deny: [...] })
```

- 官方 README：「applies an allow or deny mask to the global tools one agent inherits」
- 官方 README：「Restrictions that hide tools remove their **entire schema cost** for that agent」
- 返回精确的 disposer，dispose 后限制解除
- 限制**相交**（多次调用叠加）
- ★ **必须在有 scope 的上下文里调用**（`agent.ctx`）——
  全局调用会抛 `tools.restrict() requires a scoped context (agent.ctx)`

本插件在 `agent/created` 时用 `agent.ctx` 调用它。
（`agent/created` 由 `agent.enter()` emit，`dsh-agent/lib/index.js:543`
——每个 agent 注册都触发，恢复的会话也算。）

## deny 名单从哪来

`deny.json` —— 每条都记着「在 512 个会话里被调用 0 次」，不是猜的。
生成脚本：`D:\dsh-workspace\_ctx\mkdeny.mjs`（可重复跑）。

## 装法

```yaml
// profile 的 package.json
"dependencies": { "dsh-tool-trim": "link:D:/dsh-workspace/dsh-tool-trim" }
"dsh": { "profile": { "bundles": ["dsh-tool-trim"] } }
```

然后在 profile 目录跑 `pnpm install`（建 SymbolicLink）。
★ 手工 Copy 进 node_modules **不算安装** —— loader 认 pnpm 建的链接。

## 三个坑（都踩过）

1. **BOM**：用 PowerShell `Set-Content -Encoding UTF8` 改 profile 的 `package.json`
   会写入 BOM，`JSON.parse` 直接抛 `Unexpected token '﻿'` → DSH 启动即失败。
   用 `[IO.File]::WriteAllText($p, $text, (New-Object System.Text.UTF8Encoding($false)))`。
2. **手工 Copy ≠ 安装**：见上。
3. **缺 bundle 声明**：package.json 要有 `dsh.bundle.patch` + `exports` 里的
   `./cordis.patch.yml` + 那个 yml 文件本身，三样都要有，loader 才知道要 insert 一行。

## 安全边界（改坏了不会炸）

- deny.json 读不到 / 坏了 / 是空 → **注册回调但不裁**（不裁比全藏好）
- agent 没有 `tools.restrict` → 跳过，不裁
- `restrict` 抛错 → 吞掉，不冒泡（绝不让它炸掉 agent 创建）

## 审计日志

每次 `agent/created` 都往同目录的 `audit.log` 追一行：

```
2026-11-20T12:29:22.582Z agent=parent-agent before=66 after=40 hidden=26 stillVisible=0 notInScope=0
2026-11-20T12:29:22.583Z agent=child-agent before=40 after=40 hidden=0 stillVisible=0 notInScope=26
```

| 字段 | 含义 |
|---|---|
| `before` | 这个 scope 裁剪前看得见的工具数 |
| `after` | 裁剪后看得见的工具数 |
| `hidden` | 这次裁掉的个数 |
| `stillVisible` | **裁完还看得见的 deny 名单工具** —— 正常必须为 0，非 0 就是泄漏 |
| `notInScope` | 本来就不在这个 scope 里的（走继承裁掉的） |
| `LEAK=...` | 只在 `stillVisible > 0` 时出现，列出泄漏的工具名 |

★ `stillVisible` 是**真信号**。中间踩过坑：`tools.schemas(scope)` 的参数是**查看用的 scope**
（agent 对象，见 `dsh-agent-loop/lib/index.js:761` 的 `createScope(loopCtx, this)`），
传错成 ctx 会读出全局视图，于是误报一片 LEAK —— **尺子自己坏了，差点给出假信号**。

## 验证

```bash
node D:\dsh-workspace\_ctx\verify-trim.mjs       # 13/13 基础断言
node D:\dsh-workspace\_ctx\verify-trim-live.mjs   # 重启后差分 6/6
node D:\dsh-workspace\_ctx\scope-chain-test.mjs        # 正常 6/6
set NEG=1 && node D:\dsh-workspace\_ctx\scope-chain-test.mjs   # 负测：必须报红
set NEG=2 && node D:\dsh-workspace\_ctx\scope-chain-test.mjs   # 稳健性：仍全绿（双保险）
```

★ 判据：**NEG=1 必须报红**。如果尺子在裁剪完全失效时还报绿，这把尺子是坏的。
