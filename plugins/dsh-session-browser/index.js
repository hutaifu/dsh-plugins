// dsh-session-browser — 宿主半。
//
// 解决的问题：
//   以前 agent 想「看一眼侧边浏览器里的页面」，得先找端口、再连 CDP、再找 target、
//   再 attach、再 evaluate —— 四步，而且桌面版重启就换端口。
//   现在只有一个工具：browser。一次调用拿到页面文字。
//
// 为什么这样做（而不是 CDP）：
//   侧栏浏览器是 Electron 的 <webview>，官方 client 用 lease 把它挂在右栏。
//   client 插件和它在同一个 renderer 里，可以直接对它 executeJavaScript ——
//   不需要调试端口，不需要同源代理，登录态和 SPA 都原样保留。
//   本插件只做总线：client 上报「当前是哪一页」，agent 下发动作，client 执行并回传。
//
// 两条铁律（踩过的）：
//   1. 所有异步出口必须 catch —— 未捕获 rejection 会被判 fatal load failure。
//   2. 端口绝不写死：client 用 location.origin，宿主用 webServer 现取。

export const name = 'dsh-session-browser'

// ★ 必须声明：写未注入的 ctx 属性会抛错，并静默杀掉整个插件的激活
//   （第一次装就中了这一枪：cannot get property "tools" without inject）。
export const inject = ['tools']

const VERSION = '0.1.0'

// 动作名不再做服务端白名单校验：host 只负责转发，认不认识由 client 判断。
// ★ 这样以后加动作只改 client.js（刷新页面即可），不必再为「host 不认识这个名字」重启。
const KINDS = ['status', 'open', 'newtab', 'closetab', 'goto', 'read', 'eval', 'click', 'type', 'links', 'scroll', 'title', 'screenshot']

const DEFAULTS = {
  pollTimeoutMs: 12000,
  maxText: 40000,
  staleAfterMs: 15000,
}

function json(res, code, payload) {
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  })
  res.end(JSON.stringify(payload))
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
      if (body.length > limit) {
        reject(new Error('body too large'))
        req.destroy()
      }
    })
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) }

  // 当前侧栏页面：client 每隔一两秒上报一次。
  const state = {
    url: '',
    title: '',
    present: false,
    clientAt: 0,
    reportedAt: 0,
  }

  // 动作总线：agent 投递 → client 领取 → client 回传结果。
  const pending = []
  const results = new Map()
  let actionSeq = 0

  const fresh = () => state.present && Date.now() - state.clientAt < cfg.staleAfterMs

  function renderMarker() {
    const age = state.clientAt ? Date.now() - state.clientAt : Infinity
    if (state.present && age < cfg.staleAfterMs) {
      return [
        '【侧栏浏览器】已打开，当前页：' + (state.title || '(无标题)'),
        '  URL: ' + (state.url || '(未知)'),
        '  工具：browser（action=status/read/eval/click/type/links/scroll/goto/screenshot）。页面就在用户眼前，不用再问地址。',
      ].join('\n')
    }
    if (state.present) {
      return '【侧栏浏览器】有 webview 但已 ' + Math.round(age / 1000) + ' 秒没上报（窗口可能被隐藏或页面正在加载）。要读内容先试 browser action=status。'
    }
    return '【侧栏浏览器】没打开。用户说「页面」时，先让他点右侧栏的浏览器（🌐）打开目标页；没打开之前读不到任何内容。'
  }

  function submit(action) {
    const item = { ...action, id: ++actionSeq, at: Date.now() }
    item.kind = String(item.kind || 'status')
    if (item.kind !== 'status' && item.kind !== 'title') pending.push(item)
    return item
  }

  function waitResult(id, timeoutMs) {
    if (id === undefined) return Promise.resolve(null)
    return new Promise((resolve) => {
      const startedAt = Date.now()
      const tick = () => {
        const hit = results.get(id)
        if (hit) {
          results.delete(id)
          return resolve(hit)
        }
        if (Date.now() - startedAt > timeoutMs) return resolve({ ok: false, error: 'timeout', timeout: true })
        setTimeout(tick, 120)
      }
      tick()
    })
  }

  // ── 路由：给 client 半用的状态总线 ─────────────────────────────
  ctx.inject(['webServer'], (scope) => {
    const offs = []
    const route = (path, handler) => {
      offs.push(
        scope.webServer.register({
          kind: 'exact',
          path,
          handler: (req, res) => {
            Promise.resolve(handler(req, res)).catch((err) => {
              try {
                json(res, 500, { ok: false, message: String((err && err.message) || err) })
              } catch (e) {}
            })
          },
        }),
      )
    }

    route('/session-browser/ping', (req, res) =>
      json(res, 200, { ok: true, version: VERSION, routes: 6 }),
    )

    route('/session-browser/state', (req, res) =>
      json(res, 200, {
        ok: true,
        present: state.present,
        fresh: fresh(),
        url: state.url,
        title: state.title,
        reportedAt: state.reportedAt,
        ageMs: state.clientAt ? Date.now() - state.clientAt : null,
        pending: pending.length,
      }),
    )

    // client 每次看到页面变化就报一次；服务端只记，不触发动作。
    route('/session-browser/report', async (req, res) => {
      if (req.method !== 'POST') return json(res, 405, { ok: false })
      const parsed = JSON.parse((await readBody(req, 16384)) || '{}')
      const url = typeof parsed.url === 'string' ? parsed.url.slice(0, 4096) : ''
      const title = typeof parsed.title === 'string' ? parsed.title.slice(0, 512) : ''
      const present = parsed.present === true
      const changed = url !== state.url || title !== state.title || present !== state.present
      state.url = url
      state.title = title
      state.present = present
      state.clientAt = Date.now()
      if (changed) state.reportedAt = Date.now()
      json(res, 200, { ok: true, changed })
    })

    // client 领一条待执行动作。
    route('/session-browser/action/poll', (req, res) => {
      json(res, 200, { action: pending.shift() || null, at: Date.now() })
    })

    route('/session-browser/action', async (req, res) => {
      if (req.method !== 'POST') return json(res, 405, { ok: false })
      const a = JSON.parse((await readBody(req, 65536)) || '{}')
      if (typeof a.kind !== 'string' || a.kind.length === 0) return json(res, 400, { ok: false, message: 'bad kind' })
      const item = submit(a)
      json(res, 200, { ok: true, id: item.id })
    })

    route('/session-browser/action/result', async (req, res) => {
      if (req.method === 'POST') {
        const j = JSON.parse((await readBody(req, 2 * 1024 * 1024)) || '{}')
        if (j.id !== undefined) {
          results.set(j.id, { ok: j.ok === true, data: j.data, error: j.error, at: Date.now() })
          if (results.size > 64) {
            const oldest = results.keys().next().value
            results.delete(oldest)
          }
        }
        return json(res, 200, { ok: true })
      }
      const u = new URL(req.url, 'http://x')
      const id = Number(u.searchParams.get('id'))
      json(res, 200, results.get(id) || { pending: true })
    })

    return () => {
      for (const off of offs) {
        try {
          off && off()
        } catch (e) {}
      }
      pending.length = 0
      results.clear()
    }
  })

  // ── 每轮把「侧栏现在在哪一页」推到模型眼前 ──────────────────────
  ctx.on('system-prompt/assemble', async (assembly, aCtx, next) => {
    const out = await next()
    try {
      const list = Array.isArray(out.contexts) ? out.contexts : (out.contexts = [])
      list.push({ name: 'session-browser:now', order: 8, text: renderMarker() })
    } catch (e) {}
    return out
  })

  // ── 唯一的工具 ────────────────────────────────────────────────
  // ★ 用动态 inject 包一层，不只是静态声明。
  //   静态声明若不生效（例如 loader 把 default 导出当插件本体），
  //   这里仍会在 tools 服务可用时才调用，不会在 apply 期间碰 ctx.tools。
  ctx.inject(['tools'], (scope) => {
    scope.tools.register({
    name: 'browser',
    description:
      '操作会话自己的侧边浏览器（右侧栏那个 🌐 面板里的真实页面）。' +
      'action=open 没有就打开、有就导航（可带 url）；newtab 强制再开一个新标签页（可带 url）；' +
      'closetab 关闭空标签页（默认只关「开始」，target 可指定标签文案或 all）；' +
      'status 看当前在哪一页；read 取整页可见文字；eval 在页面里跑一段 JS 并拿回值；' +
      'click/type 按 CSS 选择器操作；links 列链接；scroll 滚动；goto 换页；' +
      'screenshot 对当前显示的页面原生截图（返回 PNG dataURL，不弹窗、不走独立 Chrome）。' +
      '一次调用就完成，不需要 CDP、端口或分步操作。用户说「你看下页面」时先用 status，再 read；' +
      '侧边栏没开时先 open。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: KINDS,
          description: '要做什么。默认 status。',
        },
        url: { type: 'string', description: 'goto 的目标地址。' },
        selector: { type: 'string', description: 'click/type 的 CSS 选择器。' },
        text: { type: 'string', description: 'type 要写入的文本。' },
        code: { type: 'string', description: 'eval 要执行的 JS 表达式（自动 return）。' },
        delta: { type: 'number', description: 'scroll 的像素数，默认 600。' },
        target: {
          type: 'string',
          description: 'closetab 关哪个：默认 blank（只关「开始」空页），也可写标签文案或 all。',
        },
        maxChars: { type: 'number', description: 'read/links 最多返回多少字符，默认 40000。' },
        ms: { type: 'number', description: '等多久结果，默认 12000ms。' },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          url: { type: 'string' },
          title: { type: 'string' },
          data: {},
          error: { type: 'string' },
          hint: { type: 'string' },
          text: { type: 'string' },
        },
      },
      render: (_args, value) => [
        {
          type: 'text',
          text:
            typeof value.text === 'string'
              ? value.text
              : JSON.stringify(value, null, 2),
        },
      ],
    },
    execute: async (args = {}) => {
      const action = String(args.action || 'status')
      const base = {
        action,
        url: state.url,
        title: state.title,
        present: state.present,
        fresh: fresh(),
      }
      const fail = (error, hint) => ({
        ...base,
        ok: false,
        error,
        hint: hint || '',
        text: '失败：' + error + (hint ? '\n' + hint : ''),
      })

      try {
        if (!KINDS.includes(action)) return fail('未知动作 ' + action)

        if (action === 'status') {
          return {
            ...base,
            ok: true,
            text: renderMarker(),
          }
        }

        // open / newtab 的语义是「没有就开一个」，所以不能因为当前没打开而拒绝。
        if (action !== 'open' && action !== 'newtab' && (!state.present || !fresh())) {
          return fail(
            state.present ? '侧栏浏览器没有响应（可能被隐藏或正在加载）' : '侧栏浏览器没有打开',
            '用 browser action=open 让助手自己开；或者你在右侧栏点开浏览器（🌐）。',
          )
        }

        // title 不需要页面执行，直接由 client 报的状态给。
        if (action === 'title') {
          return { ...base, ok: true, text: state.title || '(无标题)' }
        }

        const item = submit({
          kind: action,
          url: args.url,
          selector: args.selector,
          text: args.text,
          code: args.code,
          delta: args.delta,
          maxChars: args.maxChars,
          target: args.target,
        })
        const res = await waitResult(item.id, Number(args.ms || cfg.pollTimeoutMs))

        if (!res) return fail('没有拿到结果')
        if (res.timeout) {
          return fail(
            '等了 ' + Number(args.ms || cfg.pollTimeoutMs) + 'ms 页面没回话',
            '页面可能卡住；试 action=status 看它还在不在，或让用户刷新。',
          )
        }
        if (!res.ok) {
          return {
            ...base,
            ok: false,
            error: String(res.error || '执行失败'),
            text: '页面里执行失败：' + String(res.error || ''),
          }
        }

        const data = res.data
        let text
        if (typeof data === 'string') text = data.slice(0, cfg.maxText)
        else text = JSON.stringify(data, null, 2).slice(0, cfg.maxText)

        return { ...base, ok: true, data, text }
      } catch (e) {
        return fail(String((e && e.message) || e))
      }
    },
    })
  })

  ctx.logger?.info?.('dsh-session-browser ' + VERSION + ' ready')
}
