/**
 * dsh-agent-lean · 精简模式（preset 注册器）
 *
 * 这个文件由 profile 加载（bundle），只做一件事：往 agentPresets 里注册一个新模式。
 * 真正的行为在 agent.js 里，那个文件只在「精简模式」的会话内被加载 ——
 * 所以别的会话一点都不会受影响。
 */

const NAME = 'dsh-agent-lean'
const PRESET_ID = 'lean'

/**
 * 精简模式的插件表。
 * 抄自 standard preset 的上游定义（2026-10-25 从 cordis.patch.yml 导出比对），
 * 唯一差异是末尾多挂了一个 dsh-agent-lean/agent。
 */
function plugins() {
  const win = process.platform === 'win32'
  return [
    {
      id: 'persona',
      name: '@deepseek-ai/dsh-persona',
      config: { prefix: 'You are a coding agent powered by the {{model}} model.' },
    },
    { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65536 } },
    { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
    { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash', disabled: win },
    { id: 'tool-pwsh', name: '@deepseek-ai/dsh-tool-pwsh', disabled: !win },
    { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' },
    { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
    { id: 'tool-jobs', name: '@deepseek-ai/dsh-tool-jobs' },
    { id: 'tool-schedule', name: '@deepseek-ai/dsh-tool-schedule' },
    { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem' },
    { id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' },
    { id: 'command-goal', name: '@deepseek-ai/dsh-command-goal' },
    { id: 'tool-goal', name: '@deepseek-ai/dsh-tool-goal' },
    {
      id: 'planning',
      name: 'cordis:group',
      group: true,
      isolate: { planMode: true },
      config: [
        {
          id: 'plan-mode',
          name: '@deepseek-ai/dsh-plan-mode',
          config: {
            section:
              'You are in plan mode. Stay in plan mode until the user approves your plan through exit_plan_mode or switches the session mode. Do not edit, write, or otherwise carry out the plan; explore with non-mutating reads only, then present a complete plan through exit_plan_mode.',
          },
        },
      ],
    },
    {
      id: 'compaction',
      name: 'cordis:group',
      group: true,
      isolate: { compaction: true, toolResultPruner: true },
      config: [
        { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
        { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
        {
          id: 'tool-result-pruner',
          name: '@deepseek-ai/dsh-compaction-tool-result-pruner',
          config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 },
        },
      ],
    },
    {
      id: 'delegation',
      name: 'cordis:group',
      group: true,
      isolate: { workflowEngine: true },
      config: [
        { id: 'tool-subagent-control', name: '@deepseek-ai/dsh-tool-subagent-control' },
        {
          id: 'tool-subagent',
          name: '@deepseek-ai/dsh-tool-subagent',
          config: { provider: 'spawn', toolName: 'subagent', modelSelection: true, modelDiscovery: true },
        },
        { id: 'tool-subagent-fork', name: '@deepseek-ai/dsh-tool-subagent', config: { provider: 'fork', toolName: 'subagent_fork' } },
        { id: 'workflow-ptc', name: '@deepseek-ai/dsh-workflow-ptc', config: { provider: 'spawn' } },
        { id: 'tool-workflow', name: '@deepseek-ai/dsh-tool-workflow' },
      ],
    },
    { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user' },
    { id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: { allowParallelInProgress: true } },
    { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', config: { fetch: true, searchTimeoutMs: 60000 } },
    { id: 'present', name: '@deepseek-ai/dsh-tool-present' },
    { id: 'tool-plugin-manager', name: '@deepseek-ai/dsh-plugin-manager/tools', disabled: true },
    { id: 'tool-plugin-market', name: '@deepseek-ai/dsh-plugin-market/tools', disabled: true },

    /* ★ 精简模式的全部差异就在这里：多挂一个状态层。 */
    { id: 'lean-agent', name: 'dsh-agent-lean/agent' },
  ]
}

export default {
  name: NAME,
  inject: ['agentPresets'],
  apply(ctx) {
    const disposer = ctx.agentPresets.register({
      id: PRESET_ID,
      name: '精简模式',
      description: '每步只带状态卡和最近几条事件，长历史折叠成一条路牌。适合长会话、连续操作、游戏这类「状态比历史重要」的活。',
      order: 10,
      plugins: plugins(),
    })
    Promise.resolve(disposer).catch((err) => {
      const msg = err && err.message ? err.message : String(err)
      try {
        ctx.logger.warn('[dsh-agent-lean] preset 注册失败: ' + msg)
      } catch {
        console.warn('[dsh-agent-lean] preset 注册失败: ' + msg)
      }
    })
  },
}
