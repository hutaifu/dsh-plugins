/**
 * dsh-agent-freehand · FreeHand 模式（preset 注册器）
 *
 * 照 MSRA FreeHand（arXiv:2612.02442）的理念做的一个 agent preset：
 * 把 harness 里「替模型做决定」的预设尽量拆掉，只留 shell + 模型自己管的上下文。
 *
 * 四条原则（对应论文的四个决策点）：
 *   策略 —— persona.prefix 就是完整系统提示（complete: true），
 *           其余 section（deployment suffix、工具说明、时间上下文……）全部压掉；
 *           提示词只描述运行环境，不写工作流、不写行为规则。
 *   执行 —— 只挂一个持久 shell 工具（Windows 用 pwsh）。不给 read/write/edit/glob/grep，
 *           文件与检索由模型自己用命令拼。
 *   记忆 —— DSH 的 session transcript 本来就是完整历史落盘，
 *           模型用 shell 就能读能改，不需要额外插件。
 *   开销 —— 每轮照常由 token-meter / 会话统计给出用量，模型自己看着办。
 *
 * ★ 自动压缩默认不挂（与 FreeHand 一致：压缩由模型自己决定），
 *   想开就把下面 compaction group 的 disabled 改掉。
 *
 * 只在「选中该模式」的会话里生效，别的会话一点都不受影响。
 */

const NAME = 'dsh-agent-freehand'
const PRESET_ID = 'freehand'

/**
 * FreeHand 的系统提示：约 200 词，纯描述，不立规矩。
 * 与 prompt.md 同源 —— 改一处记得改另一处，test/self-test.mjs 会核对。
 */
const PERSONA_PROMPT = `You are a coding agent. The harness runs one loop: it sends you the conversation,
executes the tool you call, and appends the result. Nothing else is decided for you.

You have one tool: \`pwsh(command, timeout_s?)\`. It is a persistent PowerShell shell;
state such as the current directory and exported environment variables survives between
calls. You choose each call's timeout. To read a file, write one, edit one, search,
install software, or look at an image, write the command or script yourself.
Long-running work can be started in the background and checked later with another command.

Your context is a file on disk. The harness writes each turn back to it; edit, shorten,
or delete parts of it as you see fit, and the next turn uses your version. When you want
to see a file or an image, arrange for the relevant text to be in this conversation.

At the end of every turn the harness appends one line showing turn number, context size,
tokens, cost, and elapsed time. Use it when deciding whether another turn or a larger
read is worth it.

When the task is done, reply without calling a tool. That reply ends the run.`

/** 持久 PowerShell 工具的描述：压到最短，只说清楚「这是什么」。 */
const PWSH_DESCRIPTION = 'Run commands in a persistent PowerShell shell. State persists across calls.'

function plugins() {
  const win = process.platform === 'win32'
  return [
    /* ---- 1. 策略：完整提示即全部，压掉所有其它 section ---- */
    {
      id: 'persona',
      name: '@deepseek-ai/dsh-persona',
      config: {
        prefix: PERSONA_PROMPT,
        complete: true,
        includeRuntimeContext: false,
      },
    },

    /* ---- 2. 执行：一个 shell，没有别的 ---- */
    {
      id: 'persistent-shell',
      name: 'cordis:group',
      group: true,
      isolate: { terminals: true },
      config: [
        { id: 'pty', name: '@deepseek-ai/dsh-terminal' },
        {
          id: 'terminal-bash',
          name: '@deepseek-ai/dsh-terminal-bash',
          disabled: win,
          config: { timeoutMs: 300000 },
        },
        {
          id: 'persistent-bash',
          name: '@deepseek-ai/dsh-tool-bash-persistent',
          disabled: win,
          config: { timeoutMs: 300000, description: PWSH_DESCRIPTION },
        },
        {
          id: 'terminal-pwsh',
          name: '@deepseek-ai/dsh-terminal-bash',
          disabled: !win,
          config: { shellDialect: 'pwsh', timeoutMs: 300000 },
        },
        {
          id: 'persistent-pwsh',
          name: '@deepseek-ai/dsh-tool-pwsh-persistent',
          disabled: !win,
          config: { timeoutMs: 300000, description: PWSH_DESCRIPTION },
        },
      ],
    },

    /* ---- 3. 压缩：默认关（FreeHand 默认也不压缩，交给模型）----
     * 想启用：把这一行的 disabled 去掉即可，行为等同 minimal preset。 */
    {
      id: 'compaction',
      name: 'cordis:group',
      group: true,
      disabled: true,
      isolate: { compaction: true },
      config: [
        { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
        { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
      ],
    },
  ]
}

export default {
  name: NAME,
  inject: ['agentPresets'],
  apply(ctx) {
    const disposer = ctx.agentPresets.register({
      id: PRESET_ID,
      name: 'FreeHand',
      description:
        '照 FreeHand 理念的极简模式：约 200 词纯描述性提示、只有 shell 一个工具、不自动压缩、不写行为规则。模型越强越该用它，弱模型反而会掉分。',
      order: 4,
      plugins: plugins(),
    })
    Promise.resolve(disposer).catch((err) => {
      const msg = err && err.message ? err.message : String(err)
      try {
        ctx.logger.warn('[dsh-agent-freehand] preset 注册失败: ' + msg)
      } catch {
        console.warn('[dsh-agent-freehand] preset 注册失败: ' + msg)
      }
    })
  },
}
