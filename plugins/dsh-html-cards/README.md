# dsh-html-cards

在 DSH 的对话里，把 ```` ```html ```` 代码块就地渲染成真卡片：HTML / SVG / CSS 图形、图表、时间线、封面、艺术字。

这是对 [dsh-raw-html](https://github.com/plolpl789/dsh-raw-html)（VCP 视觉通感）思路的一次「换条路实现」：
不去改 DSH 的前端 bundle，而是在浏览器侧做第二层渲染。

## 为什么不用原版

原版 `dsh-raw-html` 的渲染能力靠 `patch/install-all.cjs` 把代码注入
`@deepseek-ai/dsh-web-frontend/dist/assets/index-*.js`。在 DSH `0.2.1-rc.3` 上这条路有两处硬障碍：

1. 那个 bundle 被包在 `resources/app.asar` 内，磁盘上没有可改副本，自动探测找不到它；
2. 0.2.1-rc.3 已把 markdown 渲染器从 `switch(node.type)` + `case"html"` 改成 mdast + 组件映射，
   补丁的全部锚点命中 0 次（实测，见 `../dsh-raw-html-兼容性诊断.md`）。

本插件不碰 asar、不碰安装包 —— DSH 升级不会失效，卸载即回滚。

## 怎么工作

- host（`lib/index.js`）：向系统提示词注入一段克制的输出协议，告诉模型「用户要卡片时怎么写」。
- client（`lib/client.js`）：在浏览器里挂一个 DOM 扫描器，认出像 HTML 的代码块，
  把它藏起来并在原位旁边挂一个 `sandbox` iframe（`srcdoc`），卡片就在里面渲染。
- iframe 用 `ResizeObserver` 把高度回报给父页面，所以卡片高度自适应。
- 每张卡右上角有「看源码」按钮，随时切回原始 HTML。

## 开关

输入框上方有一个 `卡片 ON / OFF` 小按钮（存在 `localStorage['dsh-html-cards.on']`）。
关掉后所有卡片立即撤掉、恢复代码块显示。

可信模式：`localStorage['dsh-html-cards.trusted'] = '1'` 时 iframe 会加上 `allow-same-origin`。
默认不加 —— 脚本照跑（在沙箱内），但碰不到对话页面。

## 判定规则（刻意保守）

一段代码块会被当卡片渲染，当且仅当：

1. 去掉空白后以块级标签开头（`div` / `svg` / `table` / `figure` / `style`…）；
2. 至少含 3 个开标签；
3. 语言标注（若有）是 `html` / `htm` / `xhtml` / `xml` / `svg`；
4. 内容看起来已写完（末尾是闭合标签，流式中途不渲染）。

所以普通代码、JSON、命令输出都不会被误伤。

## 已知边界

- iframe 是独立文档：拿不到 DSH 的字体、CSS 变量、主题令牌。卡片自己负责好看。
- 交互只能用纯 CSS（`:hover` / `:target` / `<details>`）或沙箱内脚本。
- 不引外部 CDN：图表用内联 SVG 画，离线也开得出来。
- **不要**在代码块里写空行 —— 空行会把一段 HTML 切成两块。

## 安装

```powershell
dsh plugin --profile desktop add D:\dsh-workspace\dsh-html-cards
# 重启 DSH，刷新页面（Ctrl+F5）
```

卸载：

```powershell
dsh plugin --profile desktop remove dsh-html-cards
```

## 调试

浏览器控制台：

```js
// 手动重扫一遍
window.__dshHtmlCards?.scanAll?.()
```

（`scanAll` 通过插件导出暴露，若取不到可直接开关一次按钮触发。）

## 许可

MIT
