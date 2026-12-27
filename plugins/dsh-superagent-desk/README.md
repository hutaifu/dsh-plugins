# dsh-superagent-desk · superagent 看板（v0.1.0）

一个窗口管所有会话：任务提交自动分档派工，分任务分模型，影子闸默认，哈希链审计。

思想来源（借鉴纪律、全部重写，未用其代码）：
- 官方《Super-agent 设计探索》(2026-10-31)：Router/Worker 分工焊进架构、Ticket+不可变 Mandate、两级过滤、「等人」一等公民、执行者不可自证、影子模式默认。
- kira905 dsh-butler-core：observe/act 双闸 fail-safe、哈希链审计、失败环（只认状态推进不认自述）、原子写。
- 主人 2026-11-05 点名：分任务分模型 —— 机械活扔免费/便宜车道（qfmodel 等），硬骨头才上 x1 强推理。

## 装（本机已按此装好，2026-11-05）

1. `package.json` dependencies 加 `"dsh-superagent-desk": "link:D:/dsh-workspace/dsh-superagent-desk"`；
2. `dsh.profile.bundles` 数组尾部加 `"dsh-superagent-desk"`；
3. `node_modules\dsh-superagent-desk` 建 junction → `D:\dsh-workspace\dsh-superagent-desk`（本机 pnpm install 会挂在无关的 dsh-agent-clock 上，link 手工等效）；
4. 重启 DSH 生效。

## 用

- 会话里直接说活 → 我调 `sa_submit`；或你点名「提交工单：xxx」。
- 看板：`http://127.0.0.1:<DSH端口>/sa/desk`（端口每次启动都变，从 GUI 同源打开最稳）。
- 影子期（默认 observe）：票只记 `would-dispatch`，零执行。人工复核看板后说「放行派工」，
  我调 `sa_gate mode=act + action=dispatch on=true --why`，之后提交的票才真派 worker。
- 状态：`sa_status`；worker 完工必须带凭据（`sa_report evidence=...`），无凭据的「完成」会被拒。

## 数据

全在 `~/.dsh/superagent/`：autonomy.json / desk-state.json / tickets.jsonl / audit/<月>.jsonl / sa-alert.log。

## 验证（已跑，2026-11-05）

- `test/run.mjs`：32 项全绿（含 7 条反向测试：改审计必红、删行必红、坏文件必落保守档、无凭据 done 必拒、乱给档位必拒、停摆必响、新装不误报）。
- `test/smoke.mjs`：假 ctx 端到端全绿 —— 影子环零执行、act 环真起 worker 会话且 source.kind 自检合规。
- 跑法：`ELECTRON_RUN_AS_NODE=1 "<DSH安装目录>\DeepSeek Harness.exe" test/run.mjs`。

## 不做什么

- 不跑别人签的 exe；不动凭据；不做交易。
- 默认 observe：没人工放行前，它记账但不动手 —— 「主动行为先影子后灰度」。
