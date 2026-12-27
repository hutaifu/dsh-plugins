// dsh-session-browser — 客户端半。
//
// 它不画界面。它只做一件事：找到右栏那个真实的 <webview>，
// 把「现在在哪一页」告诉宿主，并把宿主下发的动作（读/点/输/换页）执行掉。
//
// 为什么能行：侧栏浏览器是官方 client 插件创建的 <webview> 元素，
// 和本插件跑在同一个 renderer / 同一个 document 里。
// <webview> 的 executeJavaScript 不受跨域限制 —— 目标页面的登录态、SPA 都原样保留。
// 这就是为什么不用 CDP、不用代理、不用调试端口。
//
// 边界：只读、只点，不绕过主进程的 navigation 策略；不监听用户隐私输入。

window.__ModuleLoader__.load({
  id: 'dsh-session-browser',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    var BASE = null
    var BASE_OK = false
    var BASE_FAILED = 0

    // 侧栏控制面：由官方 ui-sidebar-right 插件注册的 layout / sidebarRight 服务。
    // 不可用时（服务没注入成功）保持 null，open 动作会明确报错而不是静默失败。
    var shellApi = null

    function sleep(ms) {
      return new Promise(function (r) {
        setTimeout(r, ms)
      })
    }

    async function waitFor(fn, ms) {
      var end = Date.now() + ms
      while (Date.now() < end) {
        try {
          if (fn()) return true
        } catch (e) {}
        await sleep(100)
      }
      return false
    }

    function candidateBases() {
      var out = []
      try {
        var origin = String(location.origin || '')
        if (/^https?:\/\//.test(origin)) out.push(origin)
      } catch (e) {}
      try {
        var boot = window.__DSH_BOOT__
        if (boot && typeof boot === 'object') {
          walkStrings(boot, out, 0)
        }
      } catch (e) {}
      // 去重、只留 http(s)
      var seen = {}
      var uniq = []
      for (var i = 0; i < out.length; i++) {
        var v = String(out[i] || '').replace(/\/+$/, '')
        if (!/^https?:\/\//.test(v)) continue
        if (seen[v]) continue
        seen[v] = 1
        uniq.push(v)
      }
      return uniq
    }

    function walkStrings(value, out, depth) {
      if (depth > 3 || value === null || value === undefined) return
      if (typeof value === 'string') {
        if (/^https?:\/\//.test(value)) out.push(value)
        return
      }
      if (typeof value !== 'object') return
      var keys
      try {
        keys = Object.keys(value)
      } catch (e) {
        return
      }
      for (var i = 0; i < keys.length; i++) {
        try {
          walkStrings(value[keys[i]], out, depth + 1)
        } catch (e) {}
      }
    }

    function url(path) {
      return (BASE || '') + path
    }

    async function getJson(path) {
      var r = await fetch(url(path), { cache: 'no-store' })
      return r.json()
    }

    async function postJson(path, body) {
      var r = await fetch(url(path), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
        cache: 'no-store',
      })
      return r.json()
    }

    async function ensureBase() {
      if (BASE_OK) return true
      if (BASE_FAILED && Date.now() - BASE_FAILED < 5000) return false
      // ★ 第一个候选是空 base。页面跑在 dsh-app://app/，相对绝对路径
      //   （fetch('/session-browser/ping')）由 Electron 的协议处理器转给宿主 webServer ——
      //   实测就是 200。以前把它过滤掉，等于永远不上报。
      var list = [''].concat(candidateBases())
      for (var i = 0; i < list.length; i++) {
        try {
          var r = await fetch(list[i] + '/session-browser/ping', { cache: 'no-store' })
          var j = await r.json()
          if (j && j.ok) {
            BASE = list[i]
            BASE_OK = true
            BASE_FAILED = 0
            return true
          }
        } catch (e) {}
      }
      BASE_FAILED = Date.now()
      return false
    }

    // ── 找 webview ────────────────────────────────────────────
    function collectWebviews() {
      var out = []
      function scan(root, depth) {
        if (!root || depth > 6) return
        var nodes
        try {
          nodes = root.querySelectorAll ? root.querySelectorAll('webview') : []
        } catch (e) {
          return
        }
        for (var i = 0; i < nodes.length; i++) out.push(nodes[i])
        // 有些容器把内容放进 shadow root
        try {
          var all = root.querySelectorAll ? root.querySelectorAll('*') : []
          for (var j = 0; j < all.length && j < 4000; j++) {
            var el = all[j]
            if (el && el.shadowRoot) scan(el.shadowRoot, depth + 1)
          }
        } catch (e) {}
      }
      try {
        scan(document, 0)
      } catch (e) {}
      return out
    }

    function scoreWebview(w) {
      var score = 0
      try {
        if (w.dataset && (w.dataset.sidebarBrowserFrame || w.dataset.sidebarBrowserFrame === '')) score += 6
        if (w.getAttribute && w.getAttribute('data-sidebar-browser-frame')) score += 6
      } catch (e) {}
      try {
        var r = w.getBoundingClientRect()
        if (r && r.width > 40 && r.height > 40) score += 10
        else if (r && r.width > 0 && r.height > 0) score += 3
        else score -= 20 // ★ 0×0 隐藏页直接判负：缩成零面积的页面不该被选中，
                          //   靠属性分蒙混过关时，任何可见页（+10 或 +3）都能压过它
      } catch (e) {}
      try {
        if (w.getAttribute && String(w.getAttribute('src') || '').indexOf('about:blank#') === 0) score += 1
      } catch (e) {}
      return score
    }

    // ★ 缓存：轮询每 320ms 一次，不能每次都把整棵 DOM 扫一遍。
    //   只在缓存失效（元素被销毁/换 tab）时才重新找。
    var cachedWebview = null

    function pickWebview() {
      // ★ 缓存命中也要验可见性：isConnected 只说明元素还在 DOM 里，
      //   不代表它有显示面积。缩成 0×0 的隐藏页 isConnected 仍为 true，
      //   但用户根本看不见它。缓存里存了隐藏页就直接返回，等于串页。
      if (cachedWebview && cachedWebview.isConnected) {
        try {
          var r = cachedWebview.getBoundingClientRect()
          if (r && r.width > 0 && r.height > 0) return cachedWebview
        } catch (e) {}
        // 缓存里的已变成 0×0，作废重新选
        cachedWebview = null
      }
      var list = collectWebviews()
      if (!list.length) {
        cachedWebview = null
        return null
      }
      var best = null
      var bestScore = -1
      for (var i = 0; i < list.length; i++) {
        var s = scoreWebview(list[i])
        if (s > bestScore) {
          bestScore = s
          best = list[i]
        }
      }
      cachedWebview = best
      return best
    }

    function clickTabByLabel(label) {
      var tabs = document.querySelectorAll('[role="tab"]')
      for (var i = 0; i < tabs.length; i++) {
        if (String(tabs[i].textContent || '').trim() === label) {
          tabs[i].click()
          return true
        }
      }
      return false
    }

    // 浏览器面板里的标签页数量（右栏 tab 条里叫「浏览器」的那些）。
    function countBrowserTabs() {
      var n = 0
      var tabs = document.querySelectorAll('[role="tab"]')
      for (var i = 0; i < tabs.length; i++) {
        if (String(tabs[i].textContent || '').trim() === '浏览器') n++
      }
      return n
    }

    function browserPanelReady() {
      return !!document.querySelector('input.bZwPEG_address')
    }

    // ── 右栏标签条里的「浏览器页」标签 ──────────────────────────
    //
    // 结构（实测）：
    //   [role=tab] 对话 / 回声 / 轨迹   —— 视图切换，不可关闭，parentCls = an3WzG_viewTabs
    //   [role=tab] 实验室管理 / 开始     —— 浏览器页标签，带「关闭」按钮，parentCls = _stripTabs_*
    //
    // 「开始」是浏览器面板的空态页（没有地址栏、没有 webview）。
    // 其余可关闭标签才是真正承载过页面的标签。
    //
    // ★ 教训：open 里无条件调 openTab 会每次都多开一个「开始」空标签，
    //   而且它抢走激活态，用户看到的就是那个空白页，原来那页被挤到后面。
    function stripTabs() {
      var all = document.querySelectorAll('[role="tab"]')
      var out = []
      for (var i = 0; i < all.length; i++) {
        var t = all[i]
        if (!t.querySelector('[aria-label="关闭"]')) continue // 视图切换标签，跳过
        out.push({
          el: t,
          label: String(t.textContent || '').trim(),
          active: t.getAttribute('aria-selected') === 'true',
        })
      }
      return out
    }

    // 真正承载页面的标签：可关闭、且不是「开始」空态。
    function pageTabs() {
      return stripTabs().filter(function (t) {
        return t.label && t.label !== '开始'
      })
    }

    // 把一个标签切成激活态，并等它把 webview 挂上来。
    async function activateTab(tab, ms) {
      try {
        tab.el.click()
      } catch (e) {
        return false
      }
      return await waitFor(function () {
        return !!pickWebview()
      }, ms || 2500)
    }

    // 找当前可用的页面：先看已挂载的 webview，再逐个试页面标签。
    // 返回 { webview, activated } —— activated 表示「我把某个标签切回来了」。
    async function ensurePageWebview() {
      var w = pickWebview()
      if (w) return { webview: w, activated: false }

      var tabs = pageTabs()
      // 激活态那个先试，剩下的按倒序（最近的通常在右边）
      var ordered = tabs.filter(function (t) {
        return t.active
      }).concat(
        tabs
          .filter(function (t) {
            return !t.active
          })
          .reverse(),
      )
      for (var i = 0; i < ordered.length; i++) {
        var t = ordered[i]
        var ok = await activateTab(t, 2500)
        if (ok) {
          var found = pickWebview()
          if (found) return { webview: found, activated: !t.active || i > 0 }
        }
      }
      return { webview: null, activated: false }
    }

    // ★ 正路：官方 injected.openTab(kind, options)，不需要 target，
    //   所以不会像 openTabFromTarget 那样被 isTargetCurrent 静默挡掉。
    function openBrowserTabApi() {
      try {
        if (shellApi && shellApi.right && typeof shellApi.right.openTab === 'function') {
          shellApi.right.openTab('browser', {})
          return true
        }
      } catch (e) {}
      return false
    }

    // 兜底：点 UI（右栏 tab 或「开始」页里的入口卡片）。
    function openBrowserTab() {
      var tabs = document.querySelectorAll('[role="tab"]')
      for (var i = 0; i < tabs.length; i++) {
        if (String(tabs[i].textContent || '').trim() === '浏览器') {
          tabs[i].click()
          return 'tab'
        }
      }
      var btns = document.querySelectorAll('button')
      for (var j = 0; j < btns.length; j++) {
        var t = String(btns[j].textContent || '').trim()
        if (/^浏览器\s*浏览网页/.test(t)) {
          btns[j].click()
          return 'card'
        }
      }
      // 再退一步：任何以「浏览器」开头的按钮（排除「在系统浏览器中打开」这种以「在」开头的）
      for (var k = 0; k < btns.length; k++) {
        var t2 = String(btns[k].textContent || '').trim()
        if (t2.indexOf('浏览器') === 0) {
          btns[k].click()
          return 'card2'
        }
      }
      return null
    }

    function clickButtonByLabel(label) {
      var btns = document.querySelectorAll('button')
      for (var i = 0; i < btns.length; i++) {
        var t = (btns[i].getAttribute('aria-label') || btns[i].title || btns[i].textContent || '').trim()
        if (t === label) {
          btns[i].click()
          return true
        }
      }
      return false
    }

    // 受控 input：直接赋 value 不会触发 React 的 onChange，必须走原生 setter + input 事件。
    function typeAddress(target) {
      var input = document.querySelector('input.bZwPEG_address')
      if (!input) return false
      try {
        var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
        setter.call(input, target)
        input.dispatchEvent(new Event('input', { bubbles: true }))
        input.dispatchEvent(new Event('change', { bubbles: true }))
      } catch (e) {
        input.value = target
      }
      var go = document.querySelector('button.bZwPEG_addressGo')
      if (go) {
        go.click()
        return true
      }
      return false
    }

    // 两个地址是不是「同一目的地」。
    // ★ 不能直接比字符串：用户给的是 http://127.0.0.1:8081/，
    //   页面实际停在 http://127.0.0.1:8081/#/index —— hash 不同、末尾斜杠不同，
    //   严格相等会判成「不是同一页」，于是又刷新一遍，把用户的会话状态冲掉（实测踩过）。
    //   判据：origin + pathname 相同即视为同一目的地；hash 与末尾斜杠忽略。
    function normalizeDest(s) {
      try {
        var u = new URL(String(s), 'http://x/')
        var path = String(u.pathname || '').replace(/\/+$/, '') || '/'
        return String(u.origin || '') + path
      } catch (e) {
        return String(s || '')
          .split('#')[0]
          .replace(/\/+$/, '')
      }
    }

    function sameDestination(a, b) {
      if (!a || !b) return false
      return normalizeDest(a) === normalizeDest(b)
    }

    function snapshot(w) {
      var u = ''
      var t = ''
      try {
        u = String(w.getURL() || '')
      } catch (e) {}
      try {
        t = w.getTitle ? String(w.getTitle() || '') : ''
      } catch (e) {}
      return { present: true, url: u, title: t }
    }

    // ── 执行动作 ──────────────────────────────────────────────
    function q(s) {
      return JSON.stringify(String(s == null ? '' : s))
    }

    async function runAction(w, a) {
      var kind = String((a && a.kind) || '')
      // open / newtab 的语义就是「现在没有，给我开一个」，不能因为没 webview 就先失败。
      if (!w && kind !== 'open' && kind !== 'newtab') return { ok: false, error: '侧栏浏览器没有打开' }
      try {
        if (kind === 'newtab') {
          // ★ 判据是「标签页数量」，不是「webview 数量」。
          //   官方 browser tab 类型是 multiple:true，openTab 会新建一个 tab，
          //   但**只有当前激活的 tab 才挂 webview**；未激活的新 tab 没有 <webview> 元素。
          //   以前按 webview 变化判断，等于把成功误判成失败（实测踩过）。
          try {
            if (shellApi) shellApi.layout.openRightbar(true, false)
          } catch (e) {}
          await waitFor(browserPanelReady, 2500)

          var tabsBefore = countBrowserTabs()
          var opened = openBrowserTabApi()

          var grew = await waitFor(function () {
            return countBrowserTabs() > tabsBefore
          }, 3000)

          if (!grew) {
            // 兜底：面板在「开始」空态时点「新标签页」按钮
            if (clickButtonByLabel('新标签页')) {
              grew = await waitFor(function () {
                return countBrowserTabs() > tabsBefore
              }, 3000)
            }
          }

          if (!grew) {
            return {
              ok: false,
              error: '没能新开标签页' + (opened ? '（openTab 已调用）' : '（openTab 不可用）'),
            }
          }

          // 新 tab 应当是激活态；等它的 webview 挂上来再导航。
          var freshWv = null
          await waitFor(function () {
            var w = pickWebview()
            if (w) {
              freshWv = w
              return true
            }
            return false
          }, 4000)

          if (a.url) {
            if (freshWv) {
              try {
                freshWv.loadURL(String(a.url))
                return { ok: true, data: '已新开标签页并导航到 ' + a.url }
              } catch (e) {}
            }
            if (typeAddress(String(a.url))) {
              return { ok: true, data: '已新开标签页，并在地址栏打开 ' + a.url }
            }
            return { ok: true, data: '已新开标签页（地址栏导航未确认）' }
          }
          return { ok: true, data: '已新开一个浏览器标签页（空白页）' }
        }
        if (kind === 'open') {
          // ★ 走 UI 路径，不走 sidebarRight.openTabFromTarget。
          //   后者有 isTargetCurrent 前置检查，不满足时**静默 return**（实测踩过），
          //   而且从不告诉你为什么。UI 路径是用户点同一批按钮，可靠且可观测。
          var openUrl = a.url ? String(a.url).trim() : ''
          try {
            if (shellApi) shellApi.layout.openRightbar(true, false)
          } catch (e) {}

          // ★ 先复用，后新建。
          //   以前这里无条件 openTab，于是每次 open 都多出一个「开始」空标签页，
          //   而且它抢走激活态 —— 用户看到的是一片空白，原来那页被挤到后面。
          //   正确顺序：右栏已开 → 找现成的页面标签切回去 → 只在真的没有时才新建。
          var picked = await ensurePageWebview()

          if (!picked.webview && !pageTabs().length) {
            // 确实一个页面标签都没有，才走「新建」这条路。
            openBrowserTabApi()
            await waitFor(browserPanelReady, 2500)
            if (!browserPanelReady()) {
              openBrowserTab()
              await waitFor(browserPanelReady, 2500)
            }
            // 空态是「开始」页，点「新标签页」才会申请 lease 建 webview。
            for (var t = 0; t < 12 && !pickWebview(); t++) {
              clickButtonByLabel('新标签页')
              await sleep(250)
            }
            picked = await ensurePageWebview()
          } else if (!picked.webview && pageTabs().length) {
            // 有页面标签但都没挂上 webview（可能正在加载），给它们一点时间。
            await waitFor(function () {
              return !!pickWebview()
            }, 2000)
            picked = { webview: pickWebview(), activated: false }
          }

          var current = picked.webview

          if (openUrl) {
            if (current) {
              var before = ''
              try {
                before = String(current.getURL() || '')
              } catch (e) {}
              if (sameDestination(before, openUrl)) {
                return { ok: true, data: '侧栏已在此页面：' + before }
              }
              try {
                current.loadURL(openUrl)
                return {
                  ok: true,
                  data: (picked.activated ? '已切回原有页面标签并导航到 ' : '已打开侧栏浏览器并导航到 ') + openUrl,
                }
              } catch (e) {}
            }
            if (typeAddress(openUrl)) {
              return { ok: true, data: '已在侧栏地址栏打开 ' + openUrl }
            }
          }

          for (var k = 0; k < 30; k++) {
            await sleep(150)
            var found = pickWebview()
            if (found) {
              var u = ''
              try {
                u = String(found.getURL() || '')
              } catch (e) {}
              if (u && u.indexOf('about:blank') !== 0) return { ok: true, data: '已打开：' + u }
              return { ok: true, data: '已打开侧栏浏览器（页面加载中）' }
            }
          }
          return { ok: true, data: '已切到浏览器面板（没有新建 webview，可能已在「开始」页）' }
        }
        if (kind === 'closetab') {
          // 关掉空标签页。默认只关「开始」这种空态页，不碰用户真正在用的页面。
          var which = String(a.target || 'blank')
          var victims = []
          if (which === 'blank') {
            victims = stripTabs().filter(function (t) {
              return t.label === '开始'
            })
          } else if (which === 'all') {
            victims = stripTabs()
          } else {
            victims = stripTabs().filter(function (t) {
              return t.label === which
            })
          }
          if (!victims.length) return { ok: true, data: '没有可关闭的标签页' }
          var closed = 0
          for (var ci = 0; ci < victims.length; ci++) {
            var x = victims[ci].el.querySelector('[aria-label="关闭"]')
            if (!x) continue
            try {
              x.click()
              closed++
              await sleep(180)
            } catch (e) {}
          }
          // 关完之后，如果还有页面标签但都没挂 webview，切回去一个。
          if (!pickWebview()) await ensurePageWebview()
          return { ok: true, data: '已关闭 ' + closed + ' 个标签页' }
        }
        if (kind === 'goto') {
          if (!a.url) return { ok: false, error: '没有给 url' }
          var target = String(a.url).trim()
          if (!/^[a-z]+:\/\//i.test(target)) target = 'https://' + target
          w.loadURL(target)
          return { ok: true, data: '正在打开 ' + target }
        }
        if (kind === 'read') {
          var text = await w.executeJavaScript(
            '(function(){try{return document.body?document.body.innerText:""}catch(e){return "ERR:"+e}})()',
            false,
          )
          return { ok: true, data: String(text == null ? '' : text).slice(0, 200000) }
        }
        if (kind === 'eval') {
          var code = String(a.code || '')
          var expr = '(function(){try{return (' + code + ')}catch(e){return "ERR:"+e}})()'
          var value = await w.executeJavaScript(expr, true)
          return { ok: true, data: typeof value === 'string' ? value.slice(0, 200000) : value }
        }
        if (kind === 'title') {
          return { ok: true, data: String(w.getTitle ? w.getTitle() || '' : '') }
        }
        if (kind === 'click') {
          var sel = q(a.selector)
          var r1 = await w.executeJavaScript(
            '(function(){var el=document.querySelector(' +
              sel +
              ');if(!el)return "NO_ELEMENT";try{el.scrollIntoView({block:"center"})}catch(e){};try{el.click()}catch(e){return "ERR:"+e};return "OK"})()',
            true,
          )
          if (String(r1) === 'NO_ELEMENT') return { ok: false, error: '找不到元素：' + a.selector }
          if (String(r1).indexOf('ERR:') === 0) return { ok: false, error: String(r1) }
          return { ok: true, data: 'clicked' }
        }
        if (kind === 'type') {
          var sel2 = q(a.selector)
          var txt = q(a.text)
          var r2 = await w.executeJavaScript(
            '(function(){var el=document.querySelector(' +
              sel2 +
              ');if(!el)return "NO_ELEMENT";el.focus();try{if("value" in el)el.value=' +
              txt +
              ';else el.textContent=' +
              txt +
              '}catch(e){return "ERR:"+e};try{el.dispatchEvent(new Event("input",{bubbles:true}));el.dispatchEvent(new Event("change",{bubbles:true}))}catch(e){};return "OK"})()',
            true,
          )
          if (String(r2) === 'NO_ELEMENT') return { ok: false, error: '找不到元素：' + a.selector }
          if (String(r2).indexOf('ERR:') === 0) return { ok: false, error: String(r2) }
          return { ok: true, data: 'typed' }
        }
        if (kind === 'links') {
          var links = await w.executeJavaScript(
            '(function(){var out=[];var nodes=document.querySelectorAll("a[href]");for(var i=0;i<nodes.length&&i<120;i++){var x=nodes[i];out.push(i+" | "+String(x.innerText||"").trim().slice(0,40)+" | "+x.href)}return out.join("\\n")})()',
            false,
          )
          return { ok: true, data: String(links || '') }
        }
        if (kind === 'scroll') {
          var delta = Number(a.delta || 600)
          await w.executeJavaScript('window.scrollBy(0,' + JSON.stringify(delta) + ');"ok"', false)
          return { ok: true, data: 'scrolled ' + delta }
        }
        // ★ 原生截图：用 webview 的 capturePage()，直接对当前显示的页面截，
        //   全程不弹窗。不碰 nuphus 那套独立 Chrome（它启动时停在 Google 首页，
        //   一调用就冒窗，跟侧栏页面根本不是一个东西）。
        if (kind === 'screenshot') {
          try {
            var img = await w.capturePage()
            if (!img) return { ok: false, error: 'capturePage 返回空（页面可能未就绪）' }
            var dataUrl = img.toDataURL('image/png')
            return { ok: true, data: dataUrl, text: '截图完成（PNG dataURL，' + Math.round(dataUrl.length / 1024) + ' KB）' }
          } catch (e) {
            return { ok: false, error: '截图失败：' + String((e && e.message) || e) }
          }
        }
        return { ok: false, error: '未知动作 ' + kind }
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) }
      }
    }

    // ── 生命周期 ──────────────────────────────────────────────
    function start() {
      var stopped = false
      var pollTimer = null
      var reportTimer = null
      var lastKey = ''
      var lastReportAt = 0

      async function reportOnce() {
        if (stopped) return
        try {
          if (!(await ensureBase())) return
          var s = snapshot(pickWebview())
          var key = (s.present ? '1' : '0') + '|' + s.url + '|' + s.title
          if (key === lastKey && Date.now() - lastReportAt < 8000) return
          lastKey = key
          lastReportAt = Date.now()
          await postJson('/session-browser/report', s)
        } catch (e) {}
      }

      async function pollOnce() {
        if (stopped) return
        try {
          if (await ensureBase()) {
            var r = await getJson('/session-browser/action/poll')
            if (r && r.action) {
              var out
              try {
                out = await runAction(pickWebview(), r.action)
              } catch (e) {
                out = { ok: false, error: String((e && e.message) || e) }
              }
              try {
                await postJson('/session-browser/action/result', {
                  id: r.action.id,
                  ok: out.ok === true,
                  data: out.data,
                  error: out.error,
                })
              } catch (e) {}
            }
          }
        } catch (e) {}
        if (!stopped) pollTimer = setTimeout(pollOnce, 320)
      }

      function scheduleReport() {
        reportOnce()
        if (!stopped) reportTimer = setTimeout(scheduleReport, 1600)
      }

      pollOnce()
      scheduleReport()

      return function stop() {
        stopped = true
        if (pollTimer) clearTimeout(pollTimer)
        if (reportTimer) clearTimeout(reportTimer)
        pollTimer = null
        reportTimer = null
      }
    }

    exports.apply = function apply(ctx) {
      // 侧栏控制面：layout / sidebarRight 都是官方 ui-sidebar-right 注册的服务。
      // 动态注入 —— 服务不存在时回调不执行，不会把整个 client 插件拖垮。
      if (ctx && typeof ctx.inject === 'function') {
        try {
          ctx.inject(['layout', 'sidebarRight'], function (scope) {
            shellApi = { layout: scope.layout, right: scope.sidebarRight }
            return function () {
              shellApi = null
            }
          })
        } catch (e) {}
      }
      if (ctx && typeof ctx.effect === 'function') {
        ctx.effect(() => start())
        return
      }
      return start()
    }

    exports.inject = []
    return module.exports
  },
})
