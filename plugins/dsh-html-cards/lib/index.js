/**
 * dsh-html-cards — 在 DSH 对话里把 ```html 代码块渲染成真卡片。
 *
 * 设计前提（2026-10-28 实测）：DSH 0.2.1-rc.3 的 markdown 渲染器封在 app.asar 里的
 * 941 KB bundle 内，插件拿不到「html 节点怎么渲染」这个钩子，官方补丁锚点也全部失效。
 * 所以本插件不碰渲染器、不碰安装包，改在浏览器侧做第二层：认出消息里的 HTML 代码块，
 * 在它旁边挂一个沙箱 iframe 就地渲染。DSH 升级不会失效，卸载即回滚。
 *
 * 宿主（host）半侧只做一件事：向系统提示词注入一段克制的输出协议，
 * 让模型知道「用户要卡片时怎么写」。渲染开关在浏览器侧（localStorage），与协议独立。
 *
 * @module dsh-html-cards
 */

/** Cordis 插件名（也是插件页显示的行名）。 */
export const name = 'dsh-html-cards'

/** 依赖的系统提示词注册表。 */
export const inject = ['systemPrompt']

/** 协议段落名（全局唯一）。 */
export const PROTOCOL_SECTION = 'html-cards:protocol'

/**
 * 注入给模型的输出协议。
 * 刻意写得很短：只在「用户明确要可视化」时才触发，避免把普通回答也变成卡片。
 */
export const PROTOCOL_TEXT = `## 卡片渲染（本机已装 dsh-html-cards）

本机聊天界面能把你输出的 \`\`\`html 代码块就地渲染成真实界面（沙箱 iframe，含 HTML/SVG/CSS）。

什么时候用：用户明确要一张卡片、图表、时间线、装饰性排版、封面、艺术字、示意图，或者你已经用文字说不清结构时。
其余情况一律用普通 Markdown —— 一张卡片的价值来自「换来用」，不是来自「显得花」。

写法：
- 只写一段完整、自洽的 HTML 片段，用三反引号 + html 标注包起来。
- 根元素建议 \`<div id="vcp-root">\`；片段内**不要出现空行**（空行会把卡片切碎）。
- 自绘优先：图表用内联 SVG / CSS 画，不引外部 CDN（离线也开得出来）。
- 窄容器友好：宽度按 600~760px 设计，左右留白 20px 起。
- 颜色要能同时看清：深底用浅字，别写死只有一种主题才好看的颜色。

限制（写之前就知道，别硬试）：
- iframe 里没有 DSH 的样式和字体，它是一张独立的网页面。
- \`script\` 会被执行但处于沙箱内，拿不到对话页面；需要交互就用纯 CSS（:hover / :target / details）。
- 不渲染 Markdown，只渲染 HTML 本身。`

/**
 * 宿主侧入口。
 * @param ctx - Cordis 上下文。
 * @param config - 插件配置（cordis.patch.yml 里的 config）。
 */
export function apply(ctx, config) {
  const enabled = !config || config.enabled !== false
  if (!enabled) {
    ctx.logger?.info?.('[html-cards] 协议注入已停用（config.enabled: false）')
    return
  }
  // text 支持函数：每次组装提示词时重新求值，改常量后下次请求即生效。
  ctx.effect(
    () => ctx.systemPrompt.section({
      name: PROTOCOL_SECTION,
      order: 920,
      text: () => PROTOCOL_TEXT,
      interpolate: false,
    }),
    'dsh-html-cards: protocol section',
  )
}
