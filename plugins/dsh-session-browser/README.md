# dsh-session-browser

把「会话自己的侧边浏览器」接进模型。三件事：

1. **每轮自动告知**：右侧栏浏览器当前在哪一页（标题 + URL），不用你再提醒。
2. **一个工具搞定控制**：`browser` —— status / read / eval / click / type / links / scroll / goto，一次调用完成。
3. **不碰调试端口**：不用 CDP、不用同源代理、不用记端口。

## 为什么以前那么麻烦

以前要控制侧栏浏览器，得走 CDP：先确认 `--remote-debugging-port` 是否有效 →
连 9222 → `Target.getTargets` → 找到 `type=webview` → attach → `Runtime.evaluate`。
五步起步，而且桌面版每次启动端口会变，`--remote-debugging-port` 还经常不监听。

## 现在怎么做

侧栏浏览器是 Electron 的 `<webview>`，由官方 client 插件挂在右栏。
本插件的 client 半和它在同一个 renderer / 同一个 document 里，
所以可以直接对它 `executeJavaScript` —— 登录态、SPA、路由都原样保留。

```
agent                host (index.js)              client (client.js)
  |  browser(read)  ->  动作总线 (HTTP 路由)  <- 每 320ms 领一次
  |                       |                        |
  |                       +--- /report <---------- 每 1.6s 报当前 url/title
  |  <---- text ----------+---- /result <------- webview.executeJavaScript(...)
```

## 工具

| action | 参数 | 作用 |
|---|---|---|
| `status` | — | 当前页面在哪（标题/URL/是否新鲜） |
| `open` | `url` | 侧栏没开就打开；已开则聚焦；可顺带导航 |
| `read` | `maxChars` | 整页可见文字 |
| `eval` | `code` | 在页面里跑 JS 并拿回值 |
| `click` | `selector` | 点一个元素 |
| `type` | `selector`,`text` | 填一个输入框 |
| `links` | — | 列出链接 |
| `scroll` | `delta` | 滚动 |
| `goto` | `url` | 换页 |

`open` 走的是**和用户同一批按钮**的 UI 路径：`layout.openRightbar` → 点右栏「浏览器」tab →
点「新标签页」→ 地址栏填地址并「前往」。

为什么不用 `sidebarRight.openTabFromTarget`：它有 `isTargetCurrent` 前置检查，
不满足时**静默 return**，什么都不做也不报错（实测踩过一次）。
主进程只认官方 client 插件申请的 lease，所以自己造 webview 也不行 —— 只能走这条 UI 路。

成本：依赖官方面板的类名和文案（`input.bZwPEG_address`、`_addTab_` 按钮、「浏览器」tab 文案）。
官方改版时这里要跟着改，改一处即可。

## 装完的判据

重启 DSH（不是刷新页面），然后：

1. 右侧栏点开浏览器（🌐），随便打开一页。
2. 问一句「你看下现在侧栏是什么页面」。
3. 通过：回答里有真实标题和 URL；`browser action=read` 能拿到页面文字。

## 边界（说清楚，不骗人）

- 只控制右侧栏那个官方浏览器面板里的页面。别的窗口、别的应用不管。
- 页面要加载完才能读；`about:blank` 说明还没导航。
- `goto` 仍然受 DSH 主进程的导航策略约束。
- 不读你在这台机器上输入的任何凭证；`read` 只取页面可见文字，需要登录的页面请在面板里自己登。
- 如果官方侧栏浏览器没打开，本插件不会自己造一个（lease 归官方插件），只提示你打开。

## 与 dsh-browser-panel 的关系

`dsh-browser-panel` 走的是另一条路：把目标页抓回来、重写资源、以自家 origin 发出去，
让 iframe 同源，再注入控制脚本。

它读得到「经它代理的页面」，但读不到你在侧栏里真实打开的内网系统页面：
代理抓的是宿主端的 HTML，页面的登录态、SPA 路由、接口请求都不在。

所以两者不是替代关系：
- 想看/控真实工作页面 → 本插件。
- 想给一个不需要登录的静态页做个面板 → browser-panel 的代理仍有意义。

本插件没有复用它的路由，也没有改它一个字节。
