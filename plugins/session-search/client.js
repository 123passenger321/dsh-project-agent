/**
 * 对话搜索 —— 浏览器半边。
 *
 * 在 DSH 右侧栏注册一个面板：默认只搜「你当前打开的那个会话」，直接读它的会话日志，
 * 不打开会话、不占上下文；另可切到「全部会话」。命中带 [序号 角色]，点命中或标题直接跳到那个会话。
 * 不 require 任何 @deepseek-ai/* 包；只用平台共享的 react 与 --dsw-alias-* 主题变量。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-session-search',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const ID = '@local/dsh-session-search'
    const KIND = 'session-search'
    const API = '/api/session-search'
    const NS = 'session-search'
    const i18n = { t: (key) => key }
    const zh = {
      'tab.title': '对话搜索',
      'guide.title': '对话搜索',
      'guide.description': '在当前会话里按关键词查找，命中片段直接看',
    }
    const en = {
      'tab.title': 'Chat Search',
      'guide.title': 'Chat Search',
      'guide.description': 'Keyword search in the open session, with jump-to-message',
    }

    const S = {
      page: {
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        height: '100%',
        minHeight: 0,
        overflowY: 'auto',
        padding: '14px 16px 28px',
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 13,
        lineHeight: 1.55,
        boxSizing: 'border-box',
      },
      title: { margin: 0, fontSize: 15, fontWeight: 600 },
      subtitle: { margin: '2px 0 0', fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      row: { display: 'flex', gap: 6 },
      input: {
        flex: 1,
        minWidth: 0,
        padding: '6px 9px',
        fontSize: 13,
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        outline: 'none',
        boxSizing: 'border-box',
      },
      button: {
        flex: '0 0 auto',
        padding: '6px 12px',
        fontSize: 13,
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-brand-primary)',
        background: 'var(--dsw-alias-brand-primary)',
        color: 'var(--dsw-alias-bg-base)',
        cursor: 'pointer',
      },
      ghost: {
        padding: '3px 8px',
        fontSize: 12,
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        cursor: 'pointer',
      },
      status: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      error: { fontSize: 12, color: 'var(--dsw-alias-state-error-primary)' },
      card: {
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        padding: '10px 12px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 10,
        background: 'var(--dsw-alias-bg-layer-1)',
        cursor: 'pointer',
      },
      cardHead: { display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'baseline' },
      cardTitle: { margin: 0, fontSize: 13, fontWeight: 600, wordBreak: 'break-word' },
      meta: { flex: '0 0 auto', fontSize: 11, color: 'var(--dsw-alias-label-secondary)' },
      hit: {
        fontFamily: 'var(--dsw-alias-font-mono, monospace)',
        fontSize: 12,
        color: 'var(--dsw-alias-label-secondary)',
        wordBreak: 'break-word',
        whiteSpace: 'pre-wrap',
        cursor: 'pointer',
        borderRadius: 6,
        padding: '2px 4px',
      },
      link: { color: 'var(--dsw-alias-brand-primary)', cursor: 'pointer', textDecoration: 'underline' },
      mark: { background: 'rgba(255, 196, 0, 0.38)', color: 'inherit', borderRadius: 3, padding: '0 1px' },
      seq: { color: 'var(--dsw-alias-brand-primary)', marginRight: 4 },
      empty: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', padding: '12px 0' },
    }

    const ctxRef = { ctx: null }

    function getCurrentSessionId() {
      const ctx = ctxRef.ctx
      if (!ctx) return ''
      try {
        const mounted = ctx.sidebarRight && ctx.sidebarRight.mounted
        if (mounted && typeof mounted.getSnapshot === 'function') {
          const value = mounted.getSnapshot()
          if (typeof value === 'string' && value) return value
        }
      } catch (err) { /* ignore */ }
      try {
        const active = ctx.sidebarRight && typeof ctx.sidebarRight.active === 'function' ? ctx.sidebarRight.active() : null
        if (active && typeof active.sessionId === 'string' && active.sessionId) return active.sessionId
      } catch (err) { /* ignore */ }
      return ''
    }

    /** 跳到某个会话（打开它的对话），返回 { ok, error }。 */
    function openSession(sessionId) {
      const ctx = ctxRef.ctx
      const raw = String(sessionId || '').trim()
      if (!ctx || !raw) return { ok: false, error: '会话 id 为空' }
      // 两种历史写法（`<uuid>` / `session-<uuid>`）都试一遍。
      const candidates = [raw]
      if (raw.indexOf('session-') === 0) candidates.push(raw.slice(8))
      else candidates.push('session-' + raw)
      let service = null
      try { service = ctx.uiWorkspace || (ctx.get ? ctx.get('uiWorkspace') : null) } catch (err) { service = null }
      if (!service || typeof service.openSession !== 'function') {
        try { void navigator.clipboard.writeText(raw) } catch (err) { /* ignore */ }
        return { ok: false, error: '没拿到 uiWorkspace 服务（已复制会话 id）' }
      }
      let lastError = ''
      for (const id of candidates) {
        try {
          service.openSession(id)
          return { ok: true, id }
        } catch (err) {
          lastError = err && err.message ? err.message : String(err)
        }
      }
      try { void navigator.clipboard.writeText(raw) } catch (err) { /* ignore */ }
      return { ok: false, error: '跳转失败：' + lastError }
    }

    function normalizeId(id) {
      return String(id || '').replace(/^session-/, '')
    }

    /** 高亮一下目标消息，便于肉眼找到。 */
    function flash(el) {
      try {
        const old = el.style.boxShadow
        el.style.boxShadow = '0 0 0 3px rgba(255, 196, 0, 0.55)'
        el.style.borderRadius = '8px'
        setTimeout(function () { el.style.boxShadow = old }, 1600)
      } catch (err) { /* ignore */ }
    }

    function turnNumberOf(button) {
      const label = button && button.getAttribute ? (button.getAttribute('aria-label') || '') : ''
      const m = /\d+/.exec(label)
      return m ? Number(m[0]) : null
    }

    /** DSH 聊天自带的「轮次导航」轨道（nav 里一排 button[data-index]）；它知道所有轮，能加载历史再跳。 */
    function turnRail() {
      if (typeof document === 'undefined') return null
      const navs = document.querySelectorAll('nav[aria-label]')
      for (let i = 0; i < navs.length; i++) {
        const label = navs[i].getAttribute('aria-label') || ''
        if (!/轮|turn/i.test(label)) continue
        const b = navs[i].querySelector('button[data-index]')
        if (b && /\d+/.test(b.getAttribute('aria-label') || '')) return navs[i]
      }
      return null
    }

    function railScroller(nav) {
      let el = nav.querySelector('button[data-index]')
      while (el && el !== nav) {
        if (el.scrollHeight > el.clientHeight + 2) return el
        el = el.parentElement
      }
      return nav
    }

    function findTurnButton(nav, turn) {
      const buttons = nav.querySelectorAll('button[data-index]')
      for (let i = 0; i < buttons.length; i++) {
        if (turnNumberOf(buttons[i]) === turn) return buttons[i]
      }
      return null
    }

    /**
     * 让主对话跳到第 turn 轮：
     *  1) 该轮节点已在 DOM → 直接 scrollIntoView；
     *  2) 否则用它自己的轮次导航轨道：先滚轨道把目标 mark 滚进视口，再点它（DSH 会负责加载历史并滚动）。
     * 返回 true 表示已发起定位。
     */
    function scrollToTurn(turn) {
      if (turn === undefined || turn === null || typeof document === 'undefined') return false
      const direct = document.querySelector('[data-chat-turn="' + turn + '"]')
      if (direct && typeof direct.scrollIntoView === 'function') {
        direct.scrollIntoView({ block: 'center', behavior: 'smooth' })
        flash(direct)
        return true
      }
      const nav = turnRail()
      if (!nav) return false
      const scroller = railScroller(nav)
      let tries = 0
      let stopped = false
      function step() {
        if (stopped) return
        const button = findTurnButton(nav, turn)
        if (button) { button.click(); return }
        if (tries++ > 40) { stopped = true; return }
        const buttons = nav.querySelectorAll('button[data-index]')
        let first = null
        let last = null
        for (let i = 0; i < buttons.length; i++) {
          const index = Number(buttons[i].getAttribute('data-index'))
          const t = turnNumberOf(buttons[i])
          if (!Number.isFinite(index) || t === null) continue
          if (!first || index < first.index) first = { index: index, turn: t }
          if (!last || index > last.index) last = { index: index, turn: t }
        }
        if (!first || !last) { stopped = true; return }
        const span = last.index - first.index
        const stepPer = span > 0 && last.turn !== first.turn ? (last.turn - first.turn) / span : 1
        let estimate
        if (turn < first.turn) estimate = first.index - (first.turn - turn) / (stepPer || 1)
        else if (turn > last.turn) estimate = last.index + (turn - last.turn) / (stepPer || 1)
        else estimate = Math.round((first.index + last.index) / 2)
        scroller.scrollTop = Math.max(0, estimate * 10 - (scroller.clientHeight || 0) / 2)
        setTimeout(step, 80)
      }
      step()
      return true
    }

    /** 点击命中：同会话 → 定位到该轮；别的会话 → 打开它，再定位到该轮。 */
    function jumpTo(sessionId, turn) {
      const current = getCurrentSessionId()
      const same = current && normalizeId(current) === normalizeId(sessionId)
      if (same) {
        const scrolled = scrollToTurn(turn)
        return { ok: true, same: true, scrolled }
      }
      const result = openSession(sessionId)
      if (result.ok && turn !== undefined && turn !== null) {
        let tries = 0
        const timer = setInterval(function () {
          tries += 1
          if (scrollToTurn(turn) || tries >= 12) clearInterval(timer)
        }, 400)
      }
      return result
    }

    async function getJson(query) {
      const res = await fetch(API + '?' + query, { method: 'GET', cache: 'no-store' })
      const data = await res.json().catch(function () { return {} })
      if (!res.ok || !data.ok) throw new Error(data.error || 'HTTP ' + res.status)
      return data
    }

    function fmtTime(ms) {
      if (!ms) return ''
      const date = new Date(ms)
      if (!Number.isFinite(date.getTime())) return ''
      const pad = (n) => String(n).padStart(2, '0')
      const now = new Date()
      const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()
      if (sameDay) return '今天 ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
      return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
    }

    // —— 纯渲染：给一个 view 就出界面，便于本地测试（本机没有 react 依赖时也能跑）——
    function renderPanel(view) {
      const busy = view.busy === true
      const scope = view.scope === 'all' ? 'all' : 'current'
      const data = view.data || null
      const status = view.status || null
      const error = view.error || ''
      const notice = view.notice || ''
      const expanded = view.expanded || {}
      const indexed = status && Number.isFinite(status.indexed) ? status.indexed : 0
      const progress = status && status.progress ? status.progress : null
      const building = !!(status && status.building)
      const results = data && Array.isArray(data.results) ? data.results : []
      const statusLine = scope === 'current'
        ? '只在当前打开的会话里搜（直接读会话日志，不打开会话、不占上下文）'
        : building
          ? '正在索引：' + (progress ? progress.done + '/' + progress.total : '…') + ' 个会话'
          : '全部会话 · 已索引 ' + indexed + ' 个'

      return h(
        'div',
        { style: S.page },
        h('div', null,
          h('h2', { style: S.title }, i18n.t('tab.title')),
          h('p', { style: S.subtitle }, '在会话里找说过的话。空格分隔多个词＝都要命中。'),
        ),
        h('div', { style: S.row },
          h('input', {
            style: S.input,
            value: view.query || '',
            placeholder: '关键词，例如：门控融合 / 训练平台 端口',
            onChange: function (event) { view.onQuery && view.onQuery(event.target.value) },
            onKeyDown: function (event) { if (event.key === 'Enter') view.onSearch && view.onSearch() },
          }),
          h('button', { style: S.button, onClick: function () { view.onSearch && view.onSearch() }, disabled: busy }, busy ? '搜索中' : '搜索'),
        ),
        h('div', { style: { display: 'flex', gap: 6 } },
          [['current', '本会话'], ['all', '全部会话']].map(function (pair) {
            const active = scope === pair[0]
            return h('button', { key: pair[0], style: active ? S.button : S.ghost, onClick: function () { view.onScope && view.onScope(pair[0]) } }, pair[1])
          }),
        ),
        scope === 'current'
          ? h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
            h('span', { style: S.meta }, '范围'),
            [['talk', '对话'], ['user', '我'], ['tool', '工具输出'], ['any', '全部']].map(function (pair) {
              const active = (view.role || 'talk') === pair[0]
              return h('button', { key: pair[0], style: active ? S.button : S.ghost, onClick: function () { view.onRole && view.onRole(pair[0]) } }, pair[1])
            }),
          )
          : null,
        h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' } },
          h('span', { style: S.status }, statusLine),
          scope === 'all'
            ? h('button', { style: S.ghost, onClick: function () { view.onRebuild && view.onRebuild() }, title: '重新扫描全部会话' }, '重建索引')
            : null,
        ),
        error ? h('div', { style: S.error }, String(error)) : null,
        notice ? h('div', { style: S.status }, String(notice)) : null,
        data && data.ready === false ? h('div', { style: S.empty }, '索引还在建，建好后重试这一搜。') : null,
        data && data.ready !== false && results.length === 0 ? h('div', { style: S.empty }, '没有命中。换个词试试（空格分隔多个词＝都要命中）。') : null,
        data && data.ready !== false && data.scope === 'current' && results.length > 0
          ? h('div', { style: S.status }, '在「' + (data.sessionTitle || '当前会话') + '」里共 ' + (data.occurrences || (results[0] && results[0].hits ? results[0].hits.length : 0)) + ' 处命中，分布在 ' + (data.messages || (results[0] && results[0].hits ? results[0].hits.length : 0)) + ' 条消息里（' + (data.took || 0) + ' ms，按时间顺序，一条消息一行）· 点任意一行跳过去')
          : null,
        data && data.ready !== false && data.scope !== 'current' && results.length > 0
          ? h('div', { style: S.status }, '命中 ' + data.matched + ' 个会话（' + (data.took || 0) + ' ms），显示前 ' + results.length + ' 个 · 点标题跳过去')
          : null,
        results.map(function (item, itemIndex) {
          const title = item && item.title ? item.title : '(无标题)'
          const hits = item && Array.isArray(item.hits) ? item.hits : []
          const open = expanded[item && item.sessionId]
          const single = data && data.scope === 'current'
          const shown = single ? hits : (open ? hits : hits.slice(0, 2))
          const jump = function (turn) { if (item && item.sessionId) view.onOpen && view.onOpen(item.sessionId, turn) }
          return h('div', {
            key: (item && item.sessionId) || 'r' + itemIndex,
            style: S.card,
            onClick: function () { jump(undefined) },
            title: '点击跳转到这个会话',
          },
            h('div', { style: S.cardHead },
              h('h3', { style: Object.assign({}, S.cardTitle, S.link) }, title),
              h('span', { style: S.meta }, fmtTime(item && item.lastAt) + (item && item.turns ? ' · ' + item.turns + ' 轮' : '') + (single && hits.length ? ' · ' + hits.length + ' 条消息' : '')),
            ),
            shown.map(function (hit, index) {
              const role = hit && hit.role ? '[' + (hit.seq === undefined ? '' : hit.seq + ' ') + hit.role + '] ' : ''
              const badge = hit && hit.count > 1 ? ' ×' + hit.count : ''
              const text = (hit && hit.text) || ''
              const hl = hit && Array.isArray(hit.hl) ? hit.hl : null
              const body = hl && hl[0] >= 0
                ? [text.slice(0, hl[0]), h('mark', { key: 'm', style: S.mark }, text.slice(hl[0], hl[0] + hl[1])), text.slice(hl[0] + hl[1])]
                : text
              return h('div', {
                key: ((item && item.sessionId) || 'r' + itemIndex) + '-' + index,
                style: S.hit,
                onClick: function (event) {
                  if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                  jump(hit && hit.turn)
                },
                title: '点击跳转到这一条消息',
              }, h('span', { style: S.seq }, role + badge), body)
            }),
            h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', marginTop: 2 } },
              !single && hits.length > 2
                ? h('button', {
                  style: S.ghost,
                  onClick: function (event) {
                    if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                    if (view.onToggle) view.onToggle(item && item.sessionId)
                  },
                }, open ? '收起' : '展开全部 ' + hits.length + ' 处')
                : null,
              h('button', {
                style: S.ghost,
                onClick: function (event) {
                  if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                  if (item && item.sessionId) {
                    try { void navigator.clipboard.writeText(item.sessionId) } catch (err) { /* ignore */ }
                  }
                },
              }, '复制会话 id'),
              h('span', { style: S.meta }, (item && item.sessionId ? item.sessionId.slice(0, 26) : '') + '…'),
            ),
          )
        }),
      )
    }

    function Panel() {
      const [query, setQuery] = React.useState('')
      const [scope, setScope] = React.useState('current')
      const [role, setRole] = React.useState('talk')
      const [data, setData] = React.useState(null)
      const [status, setStatus] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const [expanded, setExpanded] = React.useState({})

      const refreshStatus = React.useCallback(async function () {
        try {
          setStatus(await getJson('status=1&sessionId=' + encodeURIComponent(getCurrentSessionId())))
        } catch (err) { /* status 只是提示 */ }
      }, [])

      React.useEffect(function () { void refreshStatus() }, [refreshStatus])

      const building = !!(status && status.building)
      React.useEffect(function () {
        if (!building) return undefined
        const timer = setInterval(function () { void refreshStatus() }, 1500)
        return function () { clearInterval(timer) }
      }, [building, refreshStatus])

      const search = React.useCallback(async function () {
        const text = String(query || '').trim()
        if (!text) { setError('先输入关键词'); return }
        setBusy(true)
        setError('')
        try {
          const next = await getJson(
            'q=' + encodeURIComponent(text) +
            '&sessionId=' + encodeURIComponent(getCurrentSessionId()) +
            '&scope=' + encodeURIComponent(scope) +
            '&role=' + encodeURIComponent(scope === 'current' ? role : 'any'),
          )
          setData(next)
          setStatus(next)
          setExpanded({})
          if (next && next.error) setError(next.error)
        } catch (err) {
          setError(err && err.message ? err.message : String(err))
        } finally {
          setBusy(false)
        }
      }, [query, scope, role])

      const rebuild = React.useCallback(async function () {
        try {
          await fetch(API + '?sessionId=' + encodeURIComponent(getCurrentSessionId()), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'rebuild' }),
          })
          setStatus(function (prev) { return prev ? Object.assign({}, prev, { building: true }) : prev })
        } catch (err) { /* ignore */ }
      }, [])

      return renderPanel({
        query: query,
        scope: scope,
        role: role,
        data: data,
        status: status,
        busy: busy,
        error: error,
        notice: notice,
        expanded: expanded,
        onQuery: setQuery,
        onSearch: function () { void search() },
        onScope: function (next) { setScope(next) },
        onRole: function (next) { setRole(next) },
        onRebuild: function () { void rebuild() },
        onOpen: function (sessionId, turn) {
          const result = jumpTo(sessionId, turn)
          if (result && result.same) {
            setNotice(result.scrolled
              ? '正在跳到第 ' + (turn === undefined ? '?' : turn) + ' 轮…'
              : '已在当前会话里，但没找到聊天里的轮次导航（对话可能还没加载完，稍等再点一次）')
          } else if (result && result.ok) {
            setNotice('已切到该会话' + (turn !== undefined && turn !== null ? '，正在跳到第 ' + turn + ' 轮…' : ''))
          } else {
            setNotice((result && result.error) || '跳转失败')
          }
        },
        onToggle: function (sessionId) {
          setExpanded(function (prev) {
            const next = Object.assign({}, prev)
            next[sessionId] = !next[sessionId]
            return next
          })
        },
      })
    }

    class PanelBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: '' }
      }
      static getDerivedStateFromError(error) {
        return { error: error && error.message ? error.message : String(error) }
      }
      render() {
        if (this.state.error) return h('div', { style: S.page }, h('div', { style: S.error }, '面板出错：' + this.state.error))
        return this.props.children
      }
    }

    function PanelSafe(props) {
      return h(PanelBoundary, null, h(Panel, props))
    }

    function SearchIcon(props) {
      const size = (props && props.size) || 18
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('circle', { cx: 10.5, cy: 10.5, r: 6.5 }),
        h('path', { d: 'M15.4 15.4 L21 21' }),
      )
    }

    function PanelTitle() {
      return h('span', { style: { fontSize: 12 } }, i18n.t('tab.title'))
    }

    function GuideCard() {
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: 1 } },
        h('span', { style: { fontSize: 13, fontWeight: 600 } }, i18n.t('guide.title')),
        h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, i18n.t('guide.description')),
      )
    }

    return {
      inject: ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight', 'uiWorkspace'],
      __renderPanel: renderPanel, // 供本地渲染测试使用；平台会忽略未知字段
      __openSession: openSession,
      __jumpTo: jumpTo,
      __scrollToTurn: scrollToTurn,
      apply(ctx) {
        ctxRef.ctx = ctx
        i18n.t = ctx.locale.bind(NS)
        ctx.effect(function () { return ctx.locale.register(NS, { zh: zh, en: en }) }, 'dsh-session-search: dictionaries')

        ctx.effect(function () {
          return ctx.sidebarRightTabs.register({
            id: ID,
            kind: KIND,
            title: function () { return i18n.t('tab.title') },
            guide: [{
              id: 'session-search',
              order: 91,
              title: function () { return i18n.t('guide.title') },
              description: function () { return i18n.t('guide.description') },
              icon: SearchIcon,
            }],
          })
        }, 'dsh-session-search: tab type')

        ctx.effect(function () {
          return ctx.slots.inject('sidebar.right.pane.tab', function () {
            return ctx.slots.register({ name: 'sidebar.right.pane.tab', key: ID, locale: NS }, PanelSafe)
          })
        }, 'dsh-session-search: page body')

        ctx.effect(function () {
          return ctx.slots.inject('sidebar.right.pane.tab', function () {
            return ctx.slots.register({ name: 'sidebar.right.pane.tab', key: KIND, locale: NS }, PanelSafe)
          })
        }, 'dsh-session-search: page body (kind key)')

        ctx.effect(function () {
          return ctx.slots.inject('sidebar.right.pane.tab.title', function () {
            return ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: ID, locale: NS }, PanelTitle)
          })
        }, 'dsh-session-search: tab title')

        ctx.effect(function () {
          return ctx.slots.inject('sidebar.right.tab.guide.entry', function () {
            return ctx.slots.register({ name: 'sidebar.right.tab.guide.entry', key: ID }, GuideCard)
          })
        }, 'dsh-session-search: guide card')
      },
    }
  },
})
