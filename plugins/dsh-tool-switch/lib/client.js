/**
 * dsh-tool-switch —— 客户端半侧（桌面版 web composer dock 上的「⚙ 工具」按钮）
 * 手写 bundle，与官方插件产物同构：window.__ModuleLoader__.load({ id, factory })。
 */
window.__ModuleLoader__.load({
  id: 'dsh-tool-switch',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const { createPortal } = require('react-dom')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback } = React

    const ROUTE = '/tool-switch/state'
    const COLOR = {
      text: 'var(--dsw-alias-label-primary, #e6e6e6)',
      secondary: 'var(--dsw-alias-label-secondary, #b4b4b4)',
      accent: 'var(--dsw-alias-state-business-primary, #4d6bfe)',
      panel: 'var(--dsw-specific-input-major, #1e1e1e)',
      border: 'var(--dsw-alias-stroke-primary, #3a3a3a)',
      radius: 'var(--dsw-radius-panel, 16px)',
    }

    async function requestState(sessionId) {
      const res = await fetch(`${ROUTE}?session=${encodeURIComponent(sessionId)}`, { credentials: 'same-origin' })
      if (!res.ok) throw new Error(`读取失败 ${res.status}`)
      return res.json()
    }
    async function saveState(sessionId, disabled) {
      const res = await fetch(ROUTE, {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session: sessionId, disabled }),
      })
      if (!res.ok) throw new Error(`保存失败 ${res.status}`)
      return res.json()
    }

    function SlidersIcon({ size = 15 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round' },
        h('path', { d: 'M4 6h10M18 6h2M4 12h2M10 12h10M4 18h8M16 18h4' }),
        h('circle', { cx: 16, cy: 6, r: 2 }), h('circle', { cx: 8, cy: 12, r: 2 }), h('circle', { cx: 14, cy: 18, r: 2 }))
    }
    function CheckMark({ checked, locked }) {
      return h('span', {
        style: {
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          width: 14, height: 14, borderRadius: 3, flexShrink: 0,
          border: `1px solid ${locked ? COLOR.border : checked ? COLOR.accent : COLOR.secondary}`,
          background: checked ? COLOR.accent : 'transparent', color: '#fff', fontSize: 10, lineHeight: 1,
        },
      }, checked ? '✓' : '')
    }
    function ActionButton({ children, onClick, disabled, title }) {
      return h('button', {
        title, disabled, onClick,
        style: {
          border: `1px solid ${COLOR.border}`, background: 'transparent', color: disabled ? COLOR.secondary : COLOR.text,
          borderRadius: 6, padding: '3px 9px', fontSize: 12, cursor: disabled ? 'default' : 'pointer',
        },
      }, children)
    }

    function filterGroups(groups, needle) {
      const q = needle.trim().toLowerCase()
      if (!q) return groups
      return groups.map(g => ({
        ...g,
        tools: g.tools.filter(t => [t.name, t.label, t.description].some(s => String(s || '').toLowerCase().includes(q))),
      })).filter(g => g.tools.length > 0)
    }

    function renderToolTree({ state, needle, expanded, setExpanded, toggleGroup, toggleTool }) {
      const groups = filterGroups(state.groups, needle)
      const searching = needle.trim().length > 0
      if (!groups.length) return h('div', { style: { color: COLOR.secondary, padding: 16, fontSize: 13 } }, '没有匹配的工具')
      return h('div', null, groups.map(g => {
        const isOpen = searching || !!expanded[g.id]
        const closable = g.tools.filter(t => !t.locked)
        const offCount = closable.filter(t => !t.enabled).length
        const allOff = closable.length > 0 && offCount === closable.length
        return h('div', { key: g.id, style: { borderBottom: `1px solid ${COLOR.border}` } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, padding: '6px 10px' } },
            h('span', { onClick: () => setExpanded({ ...expanded, [g.id]: !isOpen }), style: { cursor: 'pointer', width: 14 } }, isOpen ? '▾' : '▸'),
            h('span', { onClick: () => setExpanded({ ...expanded, [g.id]: !isOpen }), style: { cursor: 'pointer', flex: 1, fontWeight: 600, fontSize: 13 } }, g.label),
            h('span', { style: { color: COLOR.secondary, fontSize: 12 } }, `${g.tools.length - offCount}/${g.tools.length}`),
            h(ActionButton, { title: '关掉整组', disabled: allOff, onClick: () => toggleGroup(g, 'off') }, '全关'),
            h(ActionButton, { title: '打开整组', disabled: offCount === 0, onClick: () => toggleGroup(g, 'on') }, '全开')
          ),
          isOpen && h('div', null, g.tools.map(t => h('label', {
            key: t.name, title: t.description,
            style: { display: 'flex', alignItems: 'flex-start', gap: 8, padding: '4px 12px 4px 30px', opacity: t.locked ? 0.6 : 1, cursor: t.locked ? 'default' : 'pointer', fontSize: 12 },
          },
            h('span', { onClick: (e) => { if (!t.locked) { e.preventDefault(); toggleTool(t) } } }, h(CheckMark, { checked: t.enabled, locked: t.locked })),
            h('span', null, h('code', { style: { fontSize: 12 } }, t.label), ' ',
              t.locked ? h('span', { style: { color: COLOR.secondary } }, '· 会话固定') : null,
              t.description ? h('div', { style: { color: COLOR.secondary, fontSize: 11, marginTop: 2 } }, t.description) : null)
          )))
        )
      }))
    }

    function ToolPanel({ sessionId, anchor, onClose, onModeChange }) {
      const [state, setState] = useState(null)
      const [phase, setPhase] = useState('loading')
      const [error, setError] = useState('')
      const [query, setQuery] = useState('')
      const [expanded, setExpanded] = useState({})
      const chain = useRef(Promise.resolve())

      const reload = useCallback(async () => {
        try { const s = await requestState(sessionId); setState(s); setPhase('ready'); setError(''); onModeChange?.(s) }
        catch (e) { setPhase('error'); setError(String(e?.message ?? e)) }
      }, [sessionId, onModeChange])
      useEffect(() => { reload() }, [reload])

      const commit = useCallback((nextDisabled) => {
        setState(prev => {
          const next = { ...prev, disabled: nextDisabled, mode: nextDisabled.length === 0 ? 'all' : 'custom' }
          onModeChange?.(next)
          return next
        })
        chain.current = chain.current.then(() => saveState(sessionId, nextDisabled))
          .then(s => { setState(prev => ({ ...prev, ...s })); setError('') })
          .catch(e => setError(String(e?.message ?? e)))
      }, [sessionId, onModeChange])

      const toggleTool = (t) => {
        if (!state) return
        const set = new Set(state.disabled)
        if (set.has(t.name)) set.delete(t.name); else set.add(t.name)
        commit([...set].sort())
      }
      const toggleGroup = (g, action) => {
        if (!state) return
        const set = new Set(state.disabled)
        for (const t of g.tools) { if (t.locked) continue; if (action === 'off') set.add(t.name); else set.delete(t.name) }
        commit([...set].sort())
      }
      const all = (action) => commit(action === 'off'
        ? state.groups.flatMap(g => g.tools.filter(t => !t.locked).map(t => t.name)).sort()
        : [])

      useEffect(() => {
        const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); onClose() } }
        window.addEventListener('keydown', onKey, true)
        return () => window.removeEventListener('keydown', onKey, true)
      }, [onClose])

      const pos = anchor ? anchor.getBoundingClientRect() : null
      const panelStyle = {
        position: 'fixed', zIndex: 2147483001, width: 396,
        top: pos ? Math.min(pos.top + 8, window.innerHeight - 80) : 80,
        left: pos ? Math.max(8, Math.min(pos.left, window.innerWidth - 404)) : 8,
        background: COLOR.panel, color: COLOR.text, border: `1px solid ${COLOR.border}`,
        borderRadius: COLOR.radius, boxShadow: '0 12px 40px rgba(0,0,0,.5)',
        display: 'flex', flexDirection: 'column', maxHeight: 'min(62vh, 560px)', fontSize: 13,
      }
      return h(React.Fragment, null,
        h('div', { onClick: onClose, style: { position: 'fixed', inset: 0, zIndex: 2147483000 } }),
        h('div', { style: panelStyle },
          h('div', { style: { display: 'flex', alignItems: 'center', padding: '12px 14px', borderBottom: `1px solid ${COLOR.border}` } },
            h('strong', { style: { flex: 1 } }, `本会话可用工具${state ? ` ${state.counts.enabled}/${state.counts.total}` : ''}`),
            h(ActionButton, { onClick: onClose, title: '关闭' }, '×')
          ),
          h('div', { style: { display: 'flex', gap: 6, padding: '8px 12px', alignItems: 'center', borderBottom: `1px solid ${COLOR.border}` } },
            h('input', {
              value: query, onChange: e => setQuery(e.target.value), placeholder: '搜索工具…',
              style: { flex: 1, minWidth: 0, background: 'transparent', border: `1px solid ${COLOR.border}`, borderRadius: 6, color: COLOR.text, padding: '5px 8px', outline: 'none' },
            }),
            h(ActionButton, { onClick: () => setExpanded(Object.fromEntries((state?.groups || []).map(g => [g.id, true]))) }, '展开'),
            h(ActionButton, { onClick: () => setExpanded({}) }, '收起'),
            h(ActionButton, { onClick: () => all('on') }, '全开'),
            h(ActionButton, { onClick: () => all('off') }, '全关')
          ),
          h('div', { style: { overflowY: 'auto', flex: 1 } },
            phase === 'loading' ? h('div', { style: { padding: 16, color: COLOR.secondary } }, '读取中…')
              : phase === 'error' ? h('div', { style: { padding: 16, color: '#f66' } }, error)
              : renderToolTree({ state, needle: query, expanded, setExpanded, toggleGroup, toggleTool })
          ),
          h('div', { style: { padding: '8px 14px', borderTop: `1px solid ${COLOR.border}`, color: COLOR.secondary, fontSize: 11 } },
            '改动从下一条消息开始生效；被关闭的工具模型既看不到也调用不了。',
            state?.missing?.length ? h('div', { style: { color: '#f90' } }, `状态里有 ${state.missing.length} 个当前不存在的工具名，已忽略`) : null
          )
        )
      )
    }

    function ToolSwitchButton(props) {
      const sessionId = props?.sessionId
      const btnRef = useRef(null)
      const [summary, setSummary] = useState({ mode: 'all', counts: { total: 0, disabled: 0 } })
      const [open, setOpen] = useState(false)
      const reload = useCallback(async () => {
        if (!sessionId) return
        try { const s = await requestState(sessionId); setSummary(s) } catch {}
      }, [sessionId])
      useEffect(() => { reload() }, [reload])
      const badge = summary.mode === 'custom' ? summary.counts.disabled : 0
      return h(React.Fragment, null,
        h('button', {
          ref: btnRef, onClick: () => setOpen(o => !o),
          title: badge ? `本会话已关闭 ${badge} 个工具（点开调整）` : '选择本会话里模型可用的工具',
          style: {
            display: 'inline-flex', alignItems: 'center', gap: 5,
            border: `1px solid ${badge ? COLOR.accent : COLOR.border}`,
            background: badge ? `${COLOR.accent}22` : 'transparent',
            color: badge ? COLOR.accent : COLOR.secondary,
            borderRadius: 999, padding: '3px 9px', fontSize: 12, cursor: 'pointer', whiteSpace: 'nowrap',
          },
        }, h(SlidersIcon), '工具', badge ? h('span', { style: { background: COLOR.accent, color: '#fff', borderRadius: 999, padding: '0 5px', fontSize: 10 } }, badge) : null),
        open && sessionId ? createPortal(
          h(ToolPanel, { sessionId, anchor: btnRef.current, onClose: () => { setOpen(false); reload() }, onModeChange: (s) => setSummary(s) }),
          document.body
        ) : null
      )
    }

    const inject = ['slots']
    function apply(ctx) {
      ctx.slots.inject('conversation.composer.dock', () =>
        ctx.slots.register(
          { name: 'conversation.composer.dock', id: 'dsh-tool-switch', order: 40, inject: (sessionId) => ({ sessionId }) },
          ToolSwitchButton
        )
      )
    }

    exports.apply = apply
    exports.inject = inject
    exports.__internals = { renderToolTree, filterGroups, ToolPanel, ToolSwitchButton, resolveTargetsFromTools: null }
    return module.exports
  },
})
