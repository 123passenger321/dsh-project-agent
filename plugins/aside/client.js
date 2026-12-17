/**
 * DSH 插话（Aside）—— 浏览器半边。
 *
 * 注册右侧栏「插话」页：一条主线之外的小对话。
 * 它的往来只存在自己的线程里，不读主对话、不写回主对话，
 * 所以不会成为后续上下文。
 *
 * 约束：无构建步骤，只用平台共享的 react；样式只用 --dsw-alias-* 主题变量。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-aside',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'aside'
    const ID = '@local/dsh-aside'
    const KIND = 'aside'
    const API = '/api/aside'

    const i18n = { t: (key) => key }
    let openAside = () => {}

    const zh = {
      'type.label': '插话',
      'guide.title': '插话',
      'guide.description': '主线之外小声插一句：独立成对话，不进后续上下文',
      notice: '旁听席 · 会读主线，但不计入上下文',
      'empty.title': '在主线之外，小声说一句',
      'empty.hint': '它会读主对话最近几条作为背景，但这里说的话不会写回主线，也不会成为后续上下文。',
      'toggle.readMain': '读主线',
      'context.prefix': '已带 ',
      'context.suffix': ' 条主线片段（只读）',
      'composer.placeholder': '写一句插话。Enter 发送，Shift+Enter 换行',
      'composer.hint': 'Enter 发送',
      'state.loading': '正在读取…',
      'state.thinking': '正在想…',
      'action.send': '发送',
      'action.clear': '清空',
      'action.clearConfirm': '再点一次清空',
      'action.copy': '复制',
      'action.copied': '已复制',
      'tool.label': '插话',
      'tool.title': '打开插话：主线之外的小对话，不进上下文',
      'error.prefix': '插话出错：',
    }

    const en = {
      'type.label': 'Aside',
      'guide.title': 'Aside',
      'guide.description': 'A small side conversation that never enters the main context',
      notice: 'Side channel - reads the main thread, never writes back',
      'empty.title': 'Say it aside, off the main thread',
      'empty.hint': 'It reads the latest main-thread messages as read-only background, but nothing written here goes back or becomes later context.',
      'toggle.readMain': 'Read main',
      'context.prefix': 'Read ',
      'context.suffix': ' context messages (read-only)',
      'composer.placeholder': 'Type an aside. Enter sends, Shift+Enter breaks the line',
      'composer.hint': 'Enter to send',
      'state.loading': 'Loading…',
      'state.thinking': 'Thinking…',
      'action.send': 'Send',
      'action.clear': 'Clear',
      'action.clearConfirm': 'Click again to clear',
      'action.copy': 'Copy',
      'action.copied': 'Copied',
      'tool.label': 'Aside',
      'tool.title': 'Open Aside: a side conversation outside the main context',
      'error.prefix': 'Aside error: ',
    }

    const S = {
      page: {
        display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0,
        background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)',
        fontSize: 13, lineHeight: 1.55, boxSizing: 'border-box',
      },
      notice: {
        display: 'flex', alignItems: 'center', gap: 8, padding: '10px 14px 0',
        fontSize: 11.5, color: 'var(--dsw-alias-label-secondary)', flex: '0 0 auto',
      },
      dot: { width: 6, height: 6, borderRadius: '50%', background: 'var(--dsw-alias-brand-primary)', flex: '0 0 auto' },
      list: {
        flex: '1 1 auto', minHeight: 0, overflowY: 'auto', padding: '10px 14px 14px',
        display: 'flex', flexDirection: 'column', gap: 10,
      },
      empty: { margin: 'auto 0', padding: '8px 2px' },
      emptyTitle: { margin: 0, fontSize: 14, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      emptyHint: { margin: '6px 0 0', fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      rowUser: { display: 'flex', justifyContent: 'flex-end' },
      rowAssistant: { display: 'flex', justifyContent: 'flex-start' },
      bubbleUser: {
        maxWidth: '86%', padding: '7px 11px', borderRadius: '12px 12px 4px 12px',
        background: 'var(--dsw-alias-brand-primary)', color: 'var(--dsw-alias-bg-base)',
      },
      bubbleAssistant: {
        maxWidth: '92%', padding: '8px 11px', borderRadius: '12px 12px 12px 4px',
        background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l1)',
      },
      bubbleText: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 13, lineHeight: 1.6 },
      meta: {
        display: 'flex', alignItems: 'center', gap: 8, marginTop: 4,
        fontSize: 10.5, color: 'var(--dsw-alias-label-secondary)', opacity: 0.85,
      },
      copy: {
        border: 'none', background: 'transparent', color: 'inherit', padding: 0,
        fontSize: 10.5, cursor: 'pointer', textDecoration: 'underline dotted',
      },
      thinking: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', fontStyle: 'italic' },
      error: {
        margin: '0 14px 8px', padding: '6px 10px', borderRadius: 8,
        border: '1px solid var(--dsw-alias-state-error-primary)',
        color: 'var(--dsw-alias-state-error-primary)', fontSize: 12, flex: '0 0 auto',
      },
      composer: {
        flex: '0 0 auto', display: 'flex', flexDirection: 'column', gap: 8,
        borderTop: '1px solid var(--dsw-alias-border-l1)', padding: '10px 12px 12px',
      },
      textarea: {
        width: '100%', boxSizing: 'border-box', resize: 'vertical', minHeight: 62, maxHeight: 180,
        padding: '8px 10px', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 10,
        background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)',
        font: 'inherit', lineHeight: 1.55, outline: 'none',
      },
      row: { display: 'flex', alignItems: 'center', gap: 8 },
      ghost: {
        padding: '4px 10px', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 8,
        background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
        font: 'inherit', fontSize: 12, cursor: 'pointer',
      },
      primary: {
        padding: '5px 12px', border: '1px solid transparent', borderRadius: 8,
        background: 'var(--dsw-alias-brand-primary)', color: 'var(--dsw-alias-bg-base)',
        font: 'inherit', fontSize: 12, fontWeight: 600, cursor: 'pointer',
      },
      primaryDisabled: { opacity: 0.45, cursor: 'default' },
      hintInline: { marginLeft: 'auto', fontSize: 11, color: 'var(--dsw-alias-label-secondary)' },
      ctxInfo: { marginLeft: 6, fontSize: 11, color: 'var(--dsw-alias-label-secondary)' },
      toggle: { display: 'flex', alignItems: 'center', gap: 4, fontSize: 11.5, color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer' },
      toolButton: {
        display: 'flex', alignItems: 'center', gap: 4, padding: '2px 7px', height: 24,
        border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 6, background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)', font: 'inherit', fontSize: 12,
        cursor: 'pointer', whiteSpace: 'nowrap',
      },
      markdown: { fontSize: 13, lineHeight: 1.6, wordBreak: 'break-word' },
      mdPara: { whiteSpace: 'pre-wrap', margin: '0 0 8px' },
      mdHeading: { fontWeight: 600, margin: '10px 0 6px', lineHeight: 1.4 },
      mdH1: { fontSize: 16 },
      mdH2: { fontSize: 15 },
      mdH3: { fontSize: 14 },
      mdH4: { fontSize: 13 },
      mdList: { margin: '0 0 8px', paddingLeft: 20 },
      mdListItem: { margin: '2px 0' },
      mdPre: {
        margin: '0 0 8px', padding: '8px 10px', borderRadius: 8, overflowX: 'auto',
        background: 'var(--dsw-alias-bg-layer-2)', fontSize: 12, lineHeight: 1.5,
      },
      mdCode: { fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', whiteSpace: 'pre' },
      mdInlineCode: {
        fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', fontSize: 12,
        padding: '1px 4px', borderRadius: 4, background: 'var(--dsw-alias-bg-layer-2)',
      },
      mdQuote: {
        margin: '0 0 8px', padding: '2px 10px', color: 'var(--dsw-alias-label-secondary)',
        borderLeft: '3px solid var(--dsw-alias-border-l1)',
      },
      mdHr: { border: 'none', borderTop: '1px solid var(--dsw-alias-border-l1)', margin: '10px 0' },
      mdLink: { color: 'var(--dsw-alias-brand-primary)', textDecoration: 'underline' },
      mdTableWrap: { overflowX: 'auto', margin: '0 0 8px' },
      mdTable: { borderCollapse: 'collapse', fontSize: 12, width: '100%' },
      mdTh: {
        textAlign: 'left', padding: '4px 8px', fontWeight: 600,
        borderBottom: '1px solid var(--dsw-alias-border-l1)',
      },
      mdTd: { padding: '4px 8px', borderBottom: '1px solid var(--dsw-alias-border-l1)' },
    }

    /** 小对话气泡图标。 */
    function AsideIcon(props) {
      const size = props && props.size ? props.size : 16
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
        h('path', {
          d: 'M4.5 6.5A2.5 2.5 0 0 1 7 4h10a2.5 2.5 0 0 1 2.5 2.5v7A2.5 2.5 0 0 1 17 16H9.8l-3.3 3.1A1 1 0 0 1 5 18.4V16.1a2.5 2.5 0 0 1-.5-1.5v-8.1Z',
          stroke: 'currentColor', strokeWidth: 1.5, strokeLinejoin: 'round',
        }),
        h('circle', { cx: 8.6, cy: 10, r: 1, fill: 'currentColor' }),
        h('circle', { cx: 12, cy: 10, r: 1, fill: 'currentColor' }),
        h('circle', { cx: 15.4, cy: 10, r: 1, fill: 'currentColor' }),
      )
    }

    function formatTime(ms) {
      const value = Number(ms)
      if (!Number.isFinite(value) || value <= 0) return ''
      try {
        const date = new Date(value)
        const hh = String(date.getHours()).padStart(2, '0')
        const mm = String(date.getMinutes()).padStart(2, '0')
        return hh + ':' + mm
      } catch (error) {
        return ''
      }
    }

    function sessionIdOf(props) {
      if (!props) return 'global'
      const direct = props.sessionId
      if (direct) return String(direct)
      const standard = props.standard
      if (standard && standard.sessionId) return String(standard.sessionId)
      return 'global'
    }

    const READ_MAIN_KEY = 'dsh-aside:read-main'

    function readStoredReadMain() {
      try {
        const raw = window.localStorage.getItem(READ_MAIN_KEY)
        return raw === null ? true : raw === '1'
      } catch (error) {
        return true
      }
    }

    function storeReadMain(value) {
      try {
        window.localStorage.setItem(READ_MAIN_KEY, value ? '1' : '0')
      } catch (error) {
        /* 存不了就保持内存状态 */
      }
    }

    async function copyText(text) {
      const value = String(text == null ? '' : text)
      if (!value) return false
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(value)
          return true
        }
      } catch (error) {
        /* 继续走兜底 */
      }
      try {
        const area = document.createElement('textarea')
        area.value = value
        area.style.position = 'fixed'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        document.execCommand('copy')
        document.body.removeChild(area)
        return true
      } catch (error) {
        return false
      }
    }

    /** 行内 Markdown：代码、粗体、斜体、链接；只产 React 节点，不拼 HTML。 */
    function renderInline(text) {
      const value = String(text == null ? '' : text)
      const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*|_[^_\n]+_|\[[^\]\n]+\]\([^)\s]+\))/g
      const nodes = []
      let last = 0
      let index = 0
      let match
      while ((match = re.exec(value))) {
        if (match.index > last) nodes.push(value.slice(last, match.index))
        const token = match[0]
        const key = 'i' + index
        index += 1
        if (token.startsWith('`')) {
          nodes.push(h('code', { key, style: S.mdInlineCode }, token.slice(1, -1)))
        } else if (token.startsWith('**') || token.startsWith('__')) {
          nodes.push(h('strong', { key }, token.slice(2, -2)))
        } else if (token.startsWith('*') || token.startsWith('_')) {
          nodes.push(h('em', { key }, token.slice(1, -1)))
        } else {
          const link = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/)
          if (link) {
            nodes.push(h('a', { key, href: link[2], target: '_blank', rel: 'noreferrer noopener', style: S.mdLink }, link[1]))
          } else {
            nodes.push(token)
          }
        }
        last = match.index + token.length
      }
      if (last < value.length) nodes.push(value.slice(last))
      return nodes
    }

    function isBlank(line) { return !String(line || '').trim() }
    function isFence(line) { return /^\s*```/.test(line) }
    function isHeading(line) { return /^\s{0,3}#{1,6}\s+/.test(line) }
    function isHr(line) { return /^\s{0,3}(-{3,}|\*{3,}|_{3,})\s*$/.test(line) }
    function isQuote(line) { return /^\s*>/.test(line) }
    function isBullet(line) { return /^\s*[-*•]\s+/.test(line) }
    function isOrdered(line) { return /^\s*\d+[.)]\s+/.test(line) }
    function isTableSep(line) {
      return /\|/.test(line) && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(line) && /---/.test(line)
    }
    function splitRow(line) {
      return String(line || '').trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim())
    }

    /** 极简 Markdown：标题/列表/代码块/引用/表格/分割线 + 行内样式。 */
    function renderMarkdown(text) {
      const lines = String(text == null ? '' : text).replace(/\r\n/g, '\n').split('\n')
      const out = []
      let i = 0
      let key = 0
      while (i < lines.length) {
        const line = lines[i]
        if (isBlank(line)) { i += 1; continue }

        if (isFence(line)) {
          const code = []
          i += 1
          while (i < lines.length && !isFence(lines[i])) { code.push(lines[i]); i += 1 }
          i += 1
          out.push(h('pre', { key: 'b' + key, style: S.mdPre }, h('code', { style: S.mdCode }, code.join('\n'))))
          key += 1
          continue
        }

        if (isHeading(line)) {
          const match = line.match(/^\s{0,3}(#{1,6})\s+(.*)$/)
          const level = Math.min(6, match[1].length)
          const style = Object.assign({}, S.mdHeading, level === 1 ? S.mdH1 : level === 2 ? S.mdH2 : level === 3 ? S.mdH3 : S.mdH4)
          out.push(h('div', { key: 'b' + key, style }, renderInline(match[2].replace(/\s+#+\s*$/, ''))))
          key += 1
          i += 1
          continue
        }

        if (isHr(line)) {
          out.push(h('hr', { key: 'b' + key, style: S.mdHr }))
          key += 1
          i += 1
          continue
        }

        if (isQuote(line)) {
          const buf = []
          while (i < lines.length && isQuote(lines[i])) {
            buf.push(lines[i].replace(/^\s*>\s?/, ''))
            i += 1
          }
          out.push(h('blockquote', { key: 'b' + key, style: S.mdQuote }, renderMarkdown(buf.join('\n'))))
          key += 1
          continue
        }

        if (/\|/.test(line) && i + 1 < lines.length && isTableSep(lines[i + 1])) {
          const header = splitRow(line)
          i += 2
          const rows = []
          while (i < lines.length && /\|/.test(lines[i]) && !isBlank(lines[i])) {
            rows.push(splitRow(lines[i]))
            i += 1
          }
          out.push(h('div', { key: 'b' + key, style: S.mdTableWrap },
            h('table', { style: S.mdTable },
              h('thead', null, h('tr', null, header.map((cell, cellIndex) => h('th', { key: 'h' + cellIndex, style: S.mdTh }, renderInline(cell))))),
              h('tbody', null, rows.map((row, rowIndex) => h('tr', { key: 'r' + rowIndex }, row.map((cell, cellIndex) => h('td', { key: 'c' + cellIndex, style: S.mdTd }, renderInline(cell))))))
            )
          ))
          key += 1
          continue
        }

        if (isBullet(line) || isOrdered(line)) {
          const ordered = isOrdered(line)
          const items = []
          while (i < lines.length && (ordered ? isOrdered(lines[i]) : isBullet(lines[i]))) {
            items.push(lines[i].replace(ordered ? /^\s*\d+[.)]\s+/ : /^\s*[-*•]\s+/, ''))
            i += 1
          }
          out.push(h(ordered ? 'ol' : 'ul', { key: 'b' + key, style: S.mdList },
            items.map((item, itemIndex) => h('li', { key: 'l' + itemIndex, style: S.mdListItem }, renderInline(item)))
          ))
          key += 1
          continue
        }

        const para = []
        while (i < lines.length && !isBlank(lines[i]) && !isFence(lines[i]) && !isHeading(lines[i])
          && !isHr(lines[i]) && !isQuote(lines[i]) && !isBullet(lines[i]) && !isOrdered(lines[i])
          && !(/\|/.test(lines[i]) && i + 1 < lines.length && isTableSep(lines[i + 1]))) {
          para.push(lines[i])
          i += 1
        }
        out.push(h('div', { key: 'b' + key, style: S.mdPara }, renderInline(para.join('\n'))))
        key += 1
      }
      return out
    }

    /** 右侧栏页签标题。 */
    function AsideTitle() {
      return h(
        'span',
        { style: { display: 'flex', alignItems: 'center', gap: 6 } },
        h(AsideIcon, { size: 14 }),
        h('span', null, i18n.t('type.label')),
      )
    }

    /** 正文：一条独立的小对话。 */
    function AsideBody(props) {
      const sessionId = sessionIdOf(props)
      const [messages, setMessages] = React.useState([])
      const [draft, setDraft] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [loading, setLoading] = React.useState(true)
      const [error, setError] = React.useState('')
      const [confirmClear, setConfirmClear] = React.useState(false)
      const [copiedId, setCopiedId] = React.useState('')
      const [contextCount, setContextCount] = React.useState(-1)
      const [readMain, setReadMain] = React.useState(readStoredReadMain)
      const listRef = React.useRef(null)
      const aliveRef = React.useRef(true)
      const requestRef = React.useRef(0)

      React.useEffect(() => {
        aliveRef.current = true
        return () => { aliveRef.current = false }
      }, [])

      const load = React.useCallback(async () => {
        const seq = ++requestRef.current
        setLoading(true)
        try {
          const response = await fetch(API + '?sessionId=' + encodeURIComponent(sessionId), {
            headers: { accept: 'application/json' },
          })
          const data = await response.json().catch(() => null)
          if (!aliveRef.current || seq !== requestRef.current) return
          if (data && data.ok === true) {
            setMessages(Array.isArray(data.messages) ? data.messages : [])
            setError('')
          } else {
            setError((data && data.error) || ('读取失败（HTTP ' + response.status + '）'))
          }
        } catch (failure) {
          if (aliveRef.current && seq === requestRef.current) {
            setError('读取失败：' + String((failure && failure.message) || failure))
          }
        } finally {
          if (aliveRef.current && seq === requestRef.current) setLoading(false)
        }
      }, [sessionId])

      React.useEffect(() => { void load() }, [load])

      React.useEffect(() => {
        const node = listRef.current
        if (node) node.scrollTop = node.scrollHeight
      }, [messages, busy])

      React.useEffect(() => {
        if (!confirmClear) return undefined
        const timer = setTimeout(() => setConfirmClear(false), 3000)
        return () => clearTimeout(timer)
      }, [confirmClear])

      React.useEffect(() => {
        if (!copiedId) return undefined
        const timer = setTimeout(() => setCopiedId(''), 1600)
        return () => clearTimeout(timer)
      }, [copiedId])

      async function send() {
        const text = draft.trim()
        if (!text || busy) return
        const seq = ++requestRef.current
        setBusy(true)
        setError('')
        setDraft('')
        setMessages((current) => current.concat([{ id: 'local-' + Date.now(), role: 'user', text, time: Date.now() }]))
        try {
          const response = await fetch(API, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'send', sessionId, text, useContext: readMain }),
          })
          const data = await response.json().catch(() => null)
          if (!aliveRef.current || seq !== requestRef.current) return
          if (data && Array.isArray(data.messages)) setMessages(data.messages)
          if (data && data.context && typeof data.context.count === 'number') setContextCount(data.context.count)
          if (!data || data.ok !== true) {
            setError((data && data.error) || ('发送失败（HTTP ' + response.status + '）'))
          }
        } catch (failure) {
          if (aliveRef.current && seq === requestRef.current) {
            setError('发送失败：' + String((failure && failure.message) || failure))
          }
        } finally {
          if (aliveRef.current && seq === requestRef.current) setBusy(false)
        }
      }

      async function clearThread() {
        if (busy) return
        if (!confirmClear) {
          setConfirmClear(true)
          return
        }
        setConfirmClear(false)
        const seq = ++requestRef.current
        setBusy(true)
        setError('')
        try {
          const response = await fetch(API, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'clear', sessionId }),
          })
          const data = await response.json().catch(() => null)
          if (!aliveRef.current || seq !== requestRef.current) return
          setMessages(data && Array.isArray(data.messages) ? data.messages : [])
          if (!data || data.ok !== true) setError((data && data.error) || ('清空失败（HTTP ' + response.status + '）'))
        } catch (failure) {
          if (aliveRef.current && seq === requestRef.current) {
            setError('清空失败：' + String((failure && failure.message) || failure))
          }
        } finally {
          if (aliveRef.current && seq === requestRef.current) setBusy(false)
        }
      }

      function onKeyDown(event) {
        if (!event || event.key !== 'Enter' || event.shiftKey) return
        const native = event.nativeEvent
        if (native && native.isComposing) return
        event.preventDefault()
        void send()
      }

      async function onCopy(message) {
        const ok = await copyText(message.text)
        if (ok) setCopiedId(message.id)
      }

      const canSend = !busy && Boolean(draft.trim())

      function renderMessage(message) {
        const mine = message.role === 'user'
        const copied = copiedId && copiedId === message.id
        return h(
          'div',
          { key: message.id || (message.role + '-' + message.time), style: mine ? S.rowUser : S.rowAssistant },
          h(
            'div',
            { style: mine ? S.bubbleUser : S.bubbleAssistant },
            mine
              ? h('div', { style: S.bubbleText }, String(message.text || ''))
              : h('div', { style: S.markdown }, renderMarkdown(message.text)),
            h(
              'div',
              { style: S.meta },
              h('span', null, formatTime(message.time)),
              mine
                ? null
                : h(
                    'button',
                    {
                      type: 'button',
                      style: S.copy,
                      onClick: () => void onCopy(message),
                      title: i18n.t('action.copy'),
                    },
                    copied ? i18n.t('action.copied') : i18n.t('action.copy'),
                  ),
            ),
          ),
        )
      }

      return h(
        'div',
        { style: S.page },
        h(
          'div',
          { style: S.notice },
          h('span', { style: S.dot }),
          h('span', null, i18n.t('notice')),
          contextCount >= 0
            ? h('span', { style: S.ctxInfo }, i18n.t('context.prefix') + contextCount + i18n.t('context.suffix'))
            : null,
        ),
        h(
          'div',
          { ref: listRef, style: S.list },
          loading ? h('p', { style: S.thinking }, i18n.t('state.loading')) : null,
          !loading && messages.length === 0 && !busy
            ? h(
                'div',
                { style: S.empty },
                h('p', { style: S.emptyTitle }, i18n.t('empty.title')),
                h('p', { style: S.emptyHint }, i18n.t('empty.hint')),
              )
            : null,
          messages.map(renderMessage),
          busy ? h('p', { style: S.thinking }, i18n.t('state.thinking')) : null,
        ),
        error
          ? h('div', { style: S.error, role: 'alert' }, i18n.t('error.prefix') + error)
          : null,
        h(
          'div',
          { style: S.composer },
          h('textarea', {
            style: S.textarea,
            rows: 3,
            value: draft,
            placeholder: i18n.t('composer.placeholder'),
            disabled: busy,
            onChange: (event) => setDraft(event.target.value),
            onKeyDown,
          }),
          h(
            'div',
            { style: S.row },
            h(
              'label',
              { style: S.toggle, title: i18n.t('toggle.readMain') },
              h('input', {
                type: 'checkbox',
                checked: readMain,
                disabled: busy,
                onChange: (event) => {
                  const next = Boolean(event.target.checked)
                  setReadMain(next)
                  storeReadMain(next)
                },
              }),
              h('span', null, i18n.t('toggle.readMain')),
            ),
            h(
              'button',
              {
                type: 'button',
                style: S.ghost,
                disabled: busy || messages.length === 0,
                onClick: () => void clearThread(),
              },
              confirmClear ? i18n.t('action.clearConfirm') : i18n.t('action.clear'),
            ),
            h('span', { style: S.hintInline }, i18n.t('composer.hint')),
            h(
              'button',
              {
                type: 'button',
                style: canSend ? S.primary : Object.assign({}, S.primary, S.primaryDisabled),
                disabled: !canSend,
                onClick: () => void send(),
              },
              i18n.t('action.send'),
            ),
          ),
        ),
      )
    }

    /** 输入框右侧的小按钮：打开插话。 */
    function AsideButton() {
      return h(
        'button',
        {
          type: 'button',
          style: S.toolButton,
          title: i18n.t('tool.title'),
          onClick: () => openAside(),
        },
        h(AsideIcon, { size: 14 }),
        h('span', null, i18n.t('tool.label')),
      )
    }

    return {
      inject: ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight'],
      apply(ctx) {
        i18n.t = ctx.locale.bind(NS)

        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-aside: dictionaries')

        openAside = () => {
          try {
            ctx.sidebarRight.openTab(KIND)
          } catch (error) {
            /* 右侧栏不可用时保持安静，不打断对话 */
          }
        }

        ctx.effect(
          () =>
            ctx.sidebarRightTabs.register({
              id: ID,
              kind: KIND,
              title: () => i18n.t('type.label'),
              guide: [
                {
                  id: 'aside',
                  order: 75,
                  title: () => i18n.t('guide.title'),
                  description: () => i18n.t('guide.description'),
                  icon: AsideIcon,
                },
              ],
            }),
          'dsh-aside: tab type',
        )

        ctx.effect(
          () =>
            ctx.slots.inject('sidebar.right.pane.tab', () =>
              ctx.slots.register({ name: 'sidebar.right.pane.tab', key: ID, locale: NS }, AsideBody),
            ),
          'dsh-aside: page body',
        )

        ctx.effect(
          () =>
            ctx.slots.inject('sidebar.right.pane.tab.title', () =>
              ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: ID, locale: NS }, AsideTitle),
            ),
          'dsh-aside: tab title',
        )

        ctx.effect(
          () =>
            ctx.slots.inject('conversation.input.right', () =>
              ctx.slots.register({ name: 'conversation.input.right', id: 'dsh-aside-tool', order: 10 }, AsideButton),
            ),
          'dsh-aside: composer button',
        )
      },
    }
  },
})
