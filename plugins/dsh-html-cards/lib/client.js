window.__ModuleLoader__.load({
	id: "dsh-html-cards",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

		const react = require("react");
		const h = react.createElement;

		/** 本地存储键：渲染开关。 */
		const LS_ON = "dsh-html-cards.on";
		/** 本地存储键：可信模式（iframe 放行脚本 + 同源）。 */
		const LS_TRUSTED = "dsh-html-cards.trusted";
		/** 开关变化时广播的事件名。 */
		const EVT = "dsh-html-cards:changed";
		/** 注入样式的元素 id。 */
		const STYLE_ID = "dsh-html-cards-style";
		/** 容器 class。 */
		const WRAP_CLS = "dsh-html-cards";
		/** 原代码块被收起时加上的 class。 */
		const SRC_CLS = "dsh-html-cards-src";

		// ── 基础工具 ──────────────────────────────────────────────────────────

		function readFlag(key, fallback) {
			try {
				const raw = window.localStorage.getItem(key);
				return raw === null ? fallback : raw === "1";
			} catch {
				return fallback;
			}
		}

		function writeFlag(key, value) {
			try {
				window.localStorage.setItem(key, value ? "1" : "0");
			} catch {
				/* 隐私模式忽略 */
			}
		}

		function broadcast() {
			try {
				window.dispatchEvent(new CustomEvent(EVT));
			} catch {
				/* 忽略 */
			}
		}

		/** 便宜的内容指纹：内容变了才重建 iframe。 */
		function fingerprint(text) {
			let acc = 0;
			for (let i = 0; i < text.length; i += 1) {
				acc = (acc * 31 + text.charCodeAt(i)) | 0;
			}
			return `${text.length}:${acc}`;
		}

		// ── 判定：这段代码文本该不该当卡片渲染 ────────────────────────────────

		/** 允许作为卡片根的开标签。 */
		const ROOT_TAG = /^\s*<(div|section|figure|svg|table|article|main|aside|header|footer|style|p|ul|ol|blockquote|h[1-4])\b/i;

		/**
		 * 语言标注（DSH 用 shiki，class 通常是 language-xxx）。
		 * @returns 小写语言名，取不到时空串。
		 */
		function languageOf(pre, code) {
			const cls = `${code.className || ""} ${pre.className || ""}`;
			const hit = /(?:language|lang)-([a-z0-9]+)/i.exec(cls);
			return hit === null ? "" : hit[1].toLowerCase();
		}

		/**
		 * 判定规则（刻意保守，宁可少渲染也不误伤）：
		 *  1. 以块级标签开头；
		 *  2. 至少有 3 个开标签；
		 *  3. 语言标注若是明确的非 HTML 语言，直接拒绝。
		 */
		function looksLikeCard(text, language) {
			if (typeof text !== "string") return false;
			const trimmed = text.trim();
			if (trimmed.length < 24 || trimmed.length > 400000) return false;
			if (language && language !== "html" && language !== "htm" && language !== "xhtml" && language !== "xml" && language !== "svg") {
				return false;
			}
			if (!ROOT_TAG.test(trimmed)) return false;
			const opens = trimmed.match(/<[a-zA-Z][\w:-]*\b/g);
			if (opens === null || opens.length < 3) return false;
			return true;
		}

		/** 流式输出时内容可能还没写完：末尾不是闭合标签就先不动。 */
		function looksComplete(text) {
			const trimmed = text.trim();
			if (trimmed.length === 0) return false;
			if (!trimmed.endsWith(">")) return false;
			const lastOpen = trimmed.lastIndexOf("<");
			return lastOpen === -1 || trimmed.indexOf(">", lastOpen) !== -1;
		}

		// ── iframe 文档 ───────────────────────────────────────────────────────

		/** 隔离子文档模板：透明背景、跟随父页面字体、自报高度。 */
		function buildSrcdoc(html, id) {
			const font = "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif";
			return `<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><style>
:root{color-scheme:light dark}
html,body{margin:0;padding:0;background:transparent}
body{font-family:${font};font-size:14px;line-height:1.6;color:inherit;overflow:hidden}
img,svg{max-width:100%}
</style></head><body>${html}<script>
(function(){
	var id=${JSON.stringify(id)};
	function report(){
		try{
			var de=document.documentElement;
			var b=document.body;
			var hh=Math.max(de?de.scrollHeight:0,b?b.scrollHeight:0);
			parent.postMessage({__dshHtmlCards:1,id:id,height:hh},'*');
		}catch(e){}
	}
	try{new ResizeObserver(report).observe(document.documentElement)}catch(e){}
	window.addEventListener('load',report);
	setTimeout(report,60);setTimeout(report,300);setTimeout(report,900);
})();
<\/script></body></html>`;
		}

		// ── 渲染管理 ──────────────────────────────────────────────────────────

		/**
		 * 代码块 → 渲染记录。
		 * 用 Map 而非 WeakMap：需要遍历做孤儿清扫（WeakMap 不可遍历）。
		 * pre 被 React 丢弃时在 sweepOrphans 里主动删除，不会无限增长。
		 */
		const rendered = new Map();
		/** 帧 id → iframe。 */
		const frames = new Map();
		let frameSeq = 0;

		function injectStyle() {
			if (document.getElementById(STYLE_ID) !== null) return;
			const style = document.createElement("style");
			style.id = STYLE_ID;
			style.textContent = `
.${WRAP_CLS}{margin:10px 0;border:1px solid rgba(127,127,127,.28);border-radius:12px;overflow:hidden;background:rgba(127,127,127,.05);box-shadow:0 1px 2px rgba(0,0,0,.06)}
.${WRAP_CLS}>.bar{display:flex;align-items:center;gap:8px;padding:5px 10px;font-size:12px;color:rgba(127,127,127,.95);border-bottom:1px solid rgba(127,127,127,.18);user-select:none}
.${WRAP_CLS}>.bar>.tag{font-weight:600;letter-spacing:.02em}
.${WRAP_CLS}>.bar>.spacer{flex:1}
.${WRAP_CLS}>.bar>button{appearance:none;border:1px solid rgba(127,127,127,.32);background:transparent;color:inherit;font:inherit;padding:2px 8px;border-radius:6px;cursor:pointer}
.${WRAP_CLS}>.bar>button:hover{background:rgba(127,127,127,.14)}
.${WRAP_CLS}>.frame>iframe{display:block;width:100%;border:0;background:transparent}
.${WRAP_CLS}.show-src>.frame{display:none}
.${SRC_CLS}{display:none!important}
`;
			document.head.appendChild(style);
		}

		/**
		 * 把「源码收起 / 卡片展示」这一个状态同时施加到源码与卡片上。
		 * 必须幂等，并且每次扫描都重放 —— React 重建 DOM 时会抹掉我们加过的 class。
		 */
		function syncVisibility(record) {
			const { wrap, anchor, showSource, tag } = record;
			if (showSource) {
				wrap.classList.add("show-src");
				anchor.classList.remove(SRC_CLS);
			} else {
				wrap.classList.remove("show-src");
				anchor.classList.add(SRC_CLS);
			}
			if (tag !== null && tag !== undefined) {
				tag.textContent = showSource ? "源码" : "卡片";
			}
		}

		/** 拆掉一个代码块的渲染产物，并把源码放出来。 */
		function teardown(pre) {
			const record = rendered.get(pre);
			if (record === undefined) return;
			try {
				record.anchor.classList.remove(SRC_CLS);
			} catch {
				/* 节点可能已脱离文档 */
			}
			try {
				record.wrap.remove();
			} catch {
				/* 已随 React 一起移除 */
			}
			if (record.frameId !== null) frames.delete(record.frameId);
			rendered.delete(pre);
		}

		/** 插一张卡。 */
		function mount(pre, text) {
			const anchor = pre.closest(".md-code-block") ?? pre;
			const sig = fingerprint(text);
			const existing = rendered.get(pre);
			if (existing !== undefined) {
				if (existing.sig === sig && existing.wrap.isConnected) {
					existing.anchor = anchor;
					return;
				}
				teardown(pre);
			}

			// 防残留：anchor 前面若已经躺着一张卡（上一次迭代留下的孤儿），先清掉。
			const neighbour = anchor.previousElementSibling;
			if (neighbour !== null && neighbour.classList.contains(WRAP_CLS)) neighbour.remove();

			if (anchor.parentNode === null) return;
			injectStyle();

			const frameId = `hc-${++frameSeq}`;
			const iframe = document.createElement("iframe");
			iframe.setAttribute("data-html-cards-frame", frameId);
			iframe.setAttribute("sandbox", readFlag(LS_TRUSTED, false) ? "allow-scripts allow-same-origin" : "allow-scripts");
			iframe.setAttribute("loading", "lazy");
			iframe.setAttribute("title", "HTML 卡片");
			iframe.style.height = "120px";
			iframe.srcdoc = buildSrcdoc(text, frameId);

			const frameBox = document.createElement("div");
			frameBox.className = "frame";
			frameBox.appendChild(iframe);

			const srcButton = document.createElement("button");
			srcButton.type = "button";
			srcButton.textContent = "看源码";
			srcButton.title = "显示/隐藏原始 HTML";

			const wrap = document.createElement("div");
			wrap.className = WRAP_CLS;
			wrap.setAttribute("data-dsh-html-cards", "1");

			const bar = document.createElement("div");
			bar.className = "bar";
			const tag = document.createElement("span");
			tag.className = "tag";
			tag.textContent = "卡片";
			const spacer = document.createElement("span");
			spacer.className = "spacer";
			bar.appendChild(tag);
			bar.appendChild(spacer);
			bar.appendChild(srcButton);

			wrap.appendChild(bar);
			wrap.appendChild(frameBox);

			const record = { sig, wrap, frameId, anchor, showSource: false, tag };
			srcButton.addEventListener("click", () => {
				record.showSource = !record.showSource;
				srcButton.textContent = record.showSource ? "看卡片" : "看源码";
				syncVisibility(record);
			});

			// 卡片放在源码块「前面」：这样切到源码时，标题栏仍在顶部，
			// 「看卡片」按钮不会掉到源码下面去。
			anchor.parentNode.insertBefore(wrap, anchor);
			rendered.set(pre, record);
			frames.set(frameId, iframe);
			syncVisibility(record);
		}

		/**
		 * 清扫孤儿：不属于任何活记录的卡片容器一律删掉。
		 * 这是「滚动后源码冒出来、卡片位置重叠」的根因修复 ——
		 * React 丢弃旧代码块时只删自己的节点，我们插进去的兄弟节点会留在原地变成孤儿。
		 */
		function sweepOrphans() {
			// 1. 记录里 pre 或 wrap 任一脱离文档 → 这一对已经死了。
			for (const [pre, record] of rendered) {
				if (!pre.isConnected || !record.wrap.isConnected) {
					try {
						record.anchor.classList.remove(SRC_CLS);
					} catch {
						/* 忽略 */
					}
					frames.delete(record.frameId);
					rendered.delete(pre);
				}
			}
			// 2. 页面上没有被活记录持有的卡片容器，移除。
			const owned = new Set();
			for (const record of rendered.values()) owned.add(record.wrap);
			for (const wrap of document.querySelectorAll(`.${WRAP_CLS}`)) {
				if (!owned.has(wrap)) wrap.remove();
			}
		}

		/** 开关关掉时清场。 */
		function clearAll() {
			for (const record of rendered.values()) {
				try {
					record.anchor.classList.remove(SRC_CLS);
				} catch {
					/* 忽略 */
				}
				try {
					record.wrap.remove();
				} catch {
					/* 忽略 */
				}
			}
			rendered.clear();
			frames.clear();
			for (const wrap of document.querySelectorAll(`.${WRAP_CLS}`)) wrap.remove();
			for (const stale of document.querySelectorAll(`.${SRC_CLS}`)) stale.classList.remove(SRC_CLS);
		}

		/** 全页扫一遍（幂等，可高频调用）。 */
		function scanAll() {
			if (!readFlag(LS_ON, true)) {
				clearAll();
				return;
			}
			sweepOrphans();
			for (const pre of document.querySelectorAll("pre")) {
				const code = pre.querySelector("code") ?? pre;
				const text = code.textContent ?? "";
				const language = languageOf(pre, code);
				if (!looksLikeCard(text, language) || !looksComplete(text)) {
					teardown(pre);
					continue;
				}
				mount(pre, text);
				const record = rendered.get(pre);
				// 关键：每次扫描都重放可见性，抵消 React 对 class 的重置。
				if (record !== undefined && record.wrap.isConnected) syncVisibility(record);
			}
		}

		// ── 组件 ──────────────────────────────────────────────────────────────

		/** 输入框上方的开关按钮。 */
		function HtmlCardsToggle() {
			const [enabled, setEnabled] = react.useState(() => readFlag(LS_ON, true));
			react.useEffect(() => {
				const sync = () => setEnabled(readFlag(LS_ON, true));
				window.addEventListener(EVT, sync);
				return () => window.removeEventListener(EVT, sync);
			}, []);
			const onClick = () => {
				const next = !readFlag(LS_ON, true);
				writeFlag(LS_ON, next);
				setEnabled(next);
				broadcast();
			};
			return h(
				"button",
				{
					type: "button",
					onClick,
					title: enabled ? "HTML 卡片渲染：已开启（点击关闭）" : "HTML 卡片渲染：已关闭（点击开启）",
					style: {
						appearance: "none",
						font: "inherit",
						fontSize: "12px",
						padding: "2px 8px",
						borderRadius: "6px",
						cursor: "pointer",
						border: "1px solid rgba(127,127,127,.32)",
						background: enabled ? "rgba(120,170,255,.18)" : "transparent",
						color: "inherit",
						opacity: enabled ? 1 : 0.65,
					},
				},
				enabled ? "卡片 ON" : "卡片 OFF",
			);
		}

		/** 无 UI 的扫描器：挂在整帧浮层上，负责观察 DOM 与调整高度。 */
		function HtmlCardsEngine() {
			react.useEffect(() => {
				let timer = null;
				const kick = () => {
					if (timer !== null) return;
					timer = window.setTimeout(() => {
						timer = null;
						try {
							scanAll();
						} catch (error) {
							console.warn("[html-cards] 扫描失败", error);
						}
					}, 160);
				};

				const observer = new MutationObserver(kick);
				observer.observe(document.body, { childList: true, subtree: true, characterData: true });

				const onMessage = (event) => {
					const data = event.data;
					if (data === null || typeof data !== "object" || data.__dshHtmlCards !== 1) return;
					const iframe = frames.get(data.id);
					if (iframe === undefined) return;
					const height = Number(data.height);
					if (!Number.isFinite(height) || height <= 0) return;
					iframe.style.height = `${Math.min(Math.max(height + 2, 40), 4000)}px`;
				};

				window.addEventListener("message", onMessage);
				window.addEventListener(EVT, kick);
				kick();

				return () => {
					observer.disconnect();
					if (timer !== null) window.clearTimeout(timer);
					window.removeEventListener("message", onMessage);
					window.removeEventListener(EVT, kick);
				};
			}, []);
			return null;
		}

		// ── 注册 ──────────────────────────────────────────────────────────────

		const inject = ["slots"];

		function apply(ctx) {
			ctx.slots.inject("conversation.composer.dock", () =>
				ctx.slots.register(
					{
						name: "conversation.composer.dock",
						id: "html-cards-toggle",
						order: 62,
					},
					HtmlCardsToggle,
				),
			);
			ctx.slots.inject("shell.overlay", () =>
				ctx.slots.register(
					{
						name: "shell.overlay",
						id: "html-cards-engine",
						order: 55,
					},
					HtmlCardsEngine,
				),
			);
		}

		exports.apply = apply;
		exports.inject = inject;
		exports.HtmlCardsToggle = HtmlCardsToggle;
		exports.HtmlCardsEngine = HtmlCardsEngine;
		exports.scanAll = scanAll;
		return module.exports;
	},
});