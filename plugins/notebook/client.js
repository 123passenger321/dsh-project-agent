/**
 * DSH 笔记本（Notebook）v2 —— 浏览器半边。
 *
 * 注册 `notebook` 右侧栏页：四个分区（待你回答 / 问答记录 / 我写的 / DSH 写的）。
 * DSH 遇到不明确的事会用 notebook_ask 把问题写进笔记本，用户在这里回答或忽略，
 * 回答会在下一轮注入里被读到。
 *
 * 约束：无构建步骤，只能用平台共享的 react，不 require 任何 @deepseek-ai/* 包；
 * 样式只用 --dsw-alias-* 主题变量。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-notebook',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'notebook'
    const ID = '@local/dsh-notebook'
    const KIND = 'notebook'
    const API = '/api/notebook'

    const zh = {
      'type.label': '笔记本',
      'guide.title': '笔记本',
      'guide.description': '写下让 DSH 记住的工作笔记',
      title: '笔记本',
      subtitle: 'DSH 每轮都先读这里的笔记；不清楚的事它会在这里问你。',
      'add.placeholder': '写一条笔记，例如项目约定、环境坑、协作偏好…',
      'add.submit': '添加笔记',
      'section.open': '待你回答',
      'section.answered': '问答记录',
      'section.user': '我写的',
      'section.dsh': 'DSH 写的',
      'empty.open': '现在没有待回答的问题。',
      'empty.answered': '还没有问答记录。',
      'empty.user': '还没有你写的笔记。',
      'empty.dsh': 'DSH 还没写过笔记。',
      'badge.user': '我',
      'badge.dsh': 'DSH',
      'badge.question': '问',
      'badge.answer': '答',
      'badge.error': '笔记本接口异常',
      'q.context': '背景',
      'action.edit': '编辑',
      'action.save': '保存',
      'action.cancel': '取消',
      'action.delete': '删除',
      'action.deleteConfirm': '确认删除',
      'action.refresh': '刷新',
      'action.collapse': '折叠',
      'action.expand': '展开',
      'action.collapseAll': '全部折叠',
      'action.expandAll': '全部展开',
      'action.showMore': '展开全文',
      'action.showLess': '收起',
      'action.answer': '回答',
      'action.editAnswer': '修改答案',
      'answer.update': '保存新答案',
      'action.ignore': '忽略',
      'answer.placeholder': '写下你的答案，DSH 下一轮会按它执行…',
      'state.loading': '正在读取笔记本…',
      'state.error': '读写出错',
      'state.timeout': '读取超时（8 秒没有响应）',
      'state.missing': '笔记本接口没有响应（HTTP 404），刷新一次窗口再试。',
      'state.answering': '提交中…',
      'time.now': '刚刚',
      'time.minutes': ' 分钟前',
      'time.hours': ' 小时前',
      'time.days': ' 天前',
      'hint.model': '这些笔记不进聊天记录，但会随每一轮自动送给 DSH。',
      'hint.ask': '笔记里说不清或互相矛盾时，DSH 会把问题记在这里等你回答。',
    }

    const en = {
      'type.label': 'Notebook',
      'guide.title': 'Notebook',
      'guide.description': 'Notes that DSH reads before every task',
      title: 'Notebook',
      subtitle: 'DSH reads these notes before every turn and asks its questions here.',
      'add.placeholder': 'Write a note: project conventions, environment quirks, preferences…',
      'add.submit': 'Add note',
      'section.open': 'Waiting for you',
      'section.answered': 'Answered',
      'section.user': 'Written by me',
      'section.dsh': 'Written by DSH',
      'empty.open': 'No questions waiting for an answer.',
      'empty.answered': 'No answered questions yet.',
      'empty.user': 'No notes written by you yet.',
      'empty.dsh': 'DSH has not written a note yet.',
      'badge.user': 'Me',
      'badge.dsh': 'DSH',
      'badge.question': 'Q',
      'badge.answer': 'A',
      'badge.error': 'Notebook endpoint error',
      'q.context': 'Context',
      'action.edit': 'Edit',
      'action.save': 'Save',
      'action.cancel': 'Cancel',
      'action.delete': 'Delete',
      'action.deleteConfirm': 'Confirm delete',
      'action.refresh': 'Refresh',
      'action.collapse': 'Collapse',
      'action.expand': 'Expand',
      'action.collapseAll': 'Collapse all',
      'action.expandAll': 'Expand all',
      'action.showMore': 'Show more',
      'action.showLess': 'Show less',
      'action.answer': 'Answer',
      'action.editAnswer': 'Edit answer',
      'answer.update': 'Save answer',
      'action.ignore': 'Ignore',
      'answer.placeholder': 'Write the answer; DSH follows it from the next turn…',
      'state.loading': 'Loading notebook…',
      'state.error': 'Request failed',
      'state.timeout': 'Read timed out (no response in 8s)',
      'state.missing': 'The notebook endpoint did not respond (HTTP 404); reload the window and retry.',
      'state.answering': 'Submitting…',
      'time.now': 'just now',
      'time.minutes': ' min ago',
      'time.hours': ' h ago',
      'time.days': ' d ago',
      'hint.model': 'Notes stay out of the transcript, but are handed to DSH before every turn.',
      'hint.ask': 'When the notes are unclear or conflicting, DSH records the question here.',
    }

    /** apply() 时绑定到当前语言的翻译函数。 */
    const i18n = { t: (key) => key }

    const S = {
      page: {
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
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
      header: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 },
      title: { margin: 0, fontSize: 15, fontWeight: 600, letterSpacing: 0.2 },
      subtitle: { margin: '2px 0 0', fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      hint: { margin: 0, fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      card: {
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: '10px 12px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 12,
        background: 'var(--dsw-alias-bg-layer-1)',
      },
      questionCard: {
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: '10px 12px',
        border: '1px solid var(--dsw-alias-brand-primary)',
        borderRadius: 12,
        background: 'var(--dsw-alias-bg-layer-1)',
      },
      textarea: {
        width: '100%',
        boxSizing: 'border-box',
        resize: 'vertical',
        minHeight: 64,
        padding: '8px 10px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 10,
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        lineHeight: 1.55,
        outline: 'none',
      },
      rowEnd: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8 },
      button: {
        padding: '4px 10px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 8,
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        font: 'inherit',
        fontSize: 12,
        cursor: 'pointer',
      },
      primary: {
        padding: '5px 12px',
        border: '1px solid transparent',
        borderRadius: 8,
        background: 'var(--dsw-alias-brand-primary)',
        color: 'var(--dsw-alias-bg-base)',
        font: 'inherit',
        fontSize: 12,
        fontWeight: 600,
        cursor: 'pointer',
      },
      primaryDisabled: { opacity: 0.45, cursor: 'default' },
      danger: {
        padding: '4px 10px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 8,
        background: 'transparent',
        color: 'var(--dsw-alias-state-error-primary)',
        font: 'inherit',
        fontSize: 12,
        cursor: 'pointer',
      },
      sectionTitle: {
        margin: '4px 0 0',
        fontSize: 12,
        fontWeight: 600,
        color: 'var(--dsw-alias-label-secondary)',
        letterSpacing: 0.4,
      },
      noteHead: { display: 'flex', alignItems: 'center', gap: 8 },
      badgeUser: {
        padding: '1px 7px',
        borderRadius: 999,
        fontSize: 11,
        fontWeight: 600,
        background: 'var(--dsw-alias-brand-primary)',
        color: 'var(--dsw-alias-bg-base)',
      },
      badgeDsh: {
        padding: '1px 7px',
        borderRadius: 999,
        fontSize: 11,
        fontWeight: 600,
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-secondary)',
        border: '1px solid var(--dsw-alias-border-l1)',
      },
      badgeQuestion: {
        padding: '1px 7px',
        borderRadius: 999,
        fontSize: 11,
        fontWeight: 600,
        background: 'transparent',
        color: 'var(--dsw-alias-brand-primary)',
        border: '1px solid var(--dsw-alias-brand-primary)',
      },
      badgeAnswer: {
        padding: '1px 7px',
        borderRadius: 999,
        fontSize: 11,
        fontWeight: 600,
        background: 'transparent',
        color: 'var(--dsw-alias-state-success-primary)',
        border: '1px solid var(--dsw-alias-state-success-primary)',
      },
      time: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' },
      grow: { flex: 1 },
      body: { whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0 },
      context: { margin: 0, fontSize: 12, color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'pre-wrap' },
      error: {
        padding: '8px 12px',
        borderRadius: 10,
        border: '1px solid var(--dsw-alias-state-error-primary)',
        color: 'var(--dsw-alias-state-error-primary)',
        background: 'var(--dsw-alias-bg-layer-1)',
        fontSize: 12,
        whiteSpace: 'pre-wrap',
      },
      muted: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12, margin: 0 },
      empty: {
        padding: '12px',
        borderRadius: 10,
        border: '1px dashed var(--dsw-alias-border-l1)',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: 12,
        textAlign: 'center',
      },
    }

    /**
     * 笔记本状态信号：有待回答的问题、或接口异常时，图标要能看出区别。
     * 页面在 load/mutate 之后推一次；插件加载时先拉一次，再定时与窗口聚焦时刷新。
     */
    const signal = { state: { open: 0, error: false, loaded: false }, listeners: new Set() }

    function publishSignal(next) {
      const current = signal.state
      if (current.open === next.open && current.error === next.error && current.loaded === next.loaded) return
      signal.state = next
      for (const listener of signal.listeners) listener()
    }

    function publishFromNotes(notes) {
      const open = notes.filter((note) => note.kind === 'question' && note.status === 'open').length
      publishSignal({ open, error: false, loaded: true })
    }

    function subscribeSignal(listener) {
      signal.listeners.add(listener)
      return () => {
        signal.listeners.delete(listener)
      }
    }

    function useSignal() {
      const [state, setState] = React.useState(signal.state)
      React.useEffect(() => {
        setState(signal.state)
        return subscribeSignal(() => setState(signal.state))
      }, [])
      return state
    }

    /** 后台刷新待答数量；失败只标红，不抛错、不吵人。 */
    async function refreshSignal() {
      try {
        const response = await fetch(API, { headers: { accept: 'application/json' } })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const data = await response.json()
        publishFromNotes(Array.isArray(data?.notes) ? data.notes : [])
      } catch {
        publishSignal({ ...signal.state, error: true, loaded: true })
      }
    }

    /** 笔记本字形；有待答问题显示计数角标，接口异常显示红色叹号。 */
    function NotebookIcon() {
      const { open, error } = useSignal()
      const badge = error ? '!' : open > 9 ? '9+' : open > 0 ? String(open) : ''
      return h(
        'span',
        { style: { position: 'relative', display: 'inline-flex', width: 24, height: 24, flex: '0 0 auto' } },
        h(
          'svg',
          {
            viewBox: '0 0 24 24',
            width: 20,
            height: 20,
            style: { position: 'absolute', left: 0, top: 0 },
            'aria-hidden': true,
            fill: 'none',
            stroke: error ? 'var(--dsw-alias-state-error-primary)' : 'currentColor',
            strokeWidth: 1.6,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
          },
          h('path', { d: 'M6.5 3.5h10a1.5 1.5 0 0 1 1.5 1.5v14a1.5 1.5 0 0 1-1.5 1.5h-10z' }),
          h('path', { d: 'M6.5 3.5v17' }),
          h('path', { d: 'M10 8.5h5' }),
          h('path', { d: 'M10 12h5' }),
        ),
        badge
          ? h(
              'span',
              {
                'aria-label': error ? i18n.t('badge.error') : `${i18n.t('section.open')} ${open}`,
                style: {
                  position: 'absolute',
                  top: 0,
                  right: 0,
                  minWidth: 13,
                  height: 13,
                  padding: '0 3px',
                  borderRadius: 999,
                  fontSize: 9,
                  lineHeight: '13px',
                  fontWeight: 700,
                  textAlign: 'center',
                  background: error
                    ? 'var(--dsw-alias-state-error-primary)'
                    : 'var(--dsw-alias-brand-primary)',
                  color: 'var(--dsw-alias-bg-base)',
                  boxSizing: 'border-box',
                  pointerEvents: 'none',
                  zIndex: 1,
                },
              },
              badge,
            )
          : null,
      )
    }

    /** 右侧栏 tab 标题：图标 + 文字 + 状态点。 */
    function NotebookTitle() {
      const { open, error } = useSignal()
      return h(
        'span',
        { style: { display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 } },
        h(NotebookIcon, null),
        h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, i18n.t('type.label')),
        error || open > 0
          ? h('span', {
              'aria-hidden': true,
              style: {
                width: 6,
                height: 6,
                borderRadius: 999,
                flex: '0 0 auto',
                background: error ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-brand-primary)',
              },
            })
          : null,
      )
    }

    /** 相对时间；一周以上退回本地日期。 */
    function formatWhen(iso) {
      const time = Date.parse(iso)
      if (!Number.isFinite(time)) return ''
      const diff = Date.now() - time
      const minute = 60 * 1000
      if (diff < minute) return i18n.t('time.now')
      if (diff < 60 * minute) return `${Math.floor(diff / minute)}${i18n.t('time.minutes')}`
      if (diff < 24 * 60 * minute) return `${Math.floor(diff / (60 * minute))}${i18n.t('time.hours')}`
      if (diff < 7 * 24 * 60 * minute) return `${Math.floor(diff / (24 * 60 * minute))}${i18n.t('time.days')}`
      return new Date(time).toLocaleDateString()
    }

    /** 调 /api/notebook（8 秒无响应按超时处理，避免页面一直停在“正在读取”）。 */
    async function callApi(options, timeoutMs = 8000) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null
      let response
      try {
        response = await fetch(API, controller ? { ...options, signal: controller.signal } : options)
      } catch (error) {
        if (error && error.name === 'AbortError') throw new Error(i18n.t('state.timeout'))
        throw new Error(`${i18n.t('state.error')}：${error?.message ?? error}`)
      } finally {
        if (timer) clearTimeout(timer)
      }
      if (response.status === 404) {
        let where = API
        try {
          where = `${new URL(API, location.href).pathname} @ ${location.origin}`
        } catch {
          where = API
        }
        throw new Error(`${i18n.t('state.missing')}（${where}）`)
      }
      let data
      try {
        data = await response.json()
      } catch {
        throw new Error(`HTTP ${response.status}`)
      }
      if (!response.ok || !data?.ok) throw new Error(data?.error || `HTTP ${response.status}`)
      return data
    }

    /** 按更新时间倒序。 */
    function byUpdatedDesc(a, b) {
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
    }

    /** 笔记本页。 */
    function NotebookBody() {
      const [state, setState] = React.useState({ loading: true, error: '', notes: [] })
      const [draft, setDraft] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [editingId, setEditingId] = React.useState('')
      const [editingText, setEditingText] = React.useState('')
      const [confirmId, setConfirmId] = React.useState('')
      const [answers, setAnswers] = React.useState({})
      const [answerEditingId, setAnswerEditingId] = React.useState('')
      const [answerDrafts, setAnswerDrafts] = React.useState({})
      // 分区折叠状态持久化；长笔记的展开只在本次打开期间有效。
      const [collapsed, setCollapsed] = React.useState(() => {
        try {
          const raw = window.localStorage.getItem('dsh-notebook/collapsed')
          return raw ? JSON.parse(raw) || {} : {}
        } catch {
          return {}
        }
      })
      const [expandedNotes, setExpandedNotes] = React.useState({})
      const persistCollapsed = (next) => {
        try {
          window.localStorage.setItem('dsh-notebook/collapsed', JSON.stringify(next))
        } catch {
          /* 存不了就只在本会话生效 */
        }
        return next
      }
      const toggleSection = (key) => setCollapsed((current) => persistCollapsed({ ...current, [key]: !current[key] }))
      const setAllCollapsed = (value) =>
        setCollapsed(() => persistCollapsed({ open: value, answered: value, user: value, dsh: value, compose: value }))
      const anyExpanded = ['open', 'answered', 'user', 'dsh'].some((key) => !collapsed[key])

      /** 长文本折叠：超过 220 字或 6 行时默认收起，给「展开全文 / 收起」。 */
      const renderBody = (text, id) => {
        const value = String(text == null ? '' : text)
        const isLong = value.length > 220 || value.split('\n').length > 6
        const expanded = Boolean(expandedNotes[id])
        if (!isLong) return h('p', { style: S.body }, value)
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
          h('p', { style: expanded ? S.body : { ...S.body, maxHeight: '7.6em', overflow: 'hidden' } }, value),
          h(
            'button',
            {
              type: 'button',
              style: { ...S.button, alignSelf: 'flex-start', padding: '0 6px', fontSize: 11 },
              onClick: () => setExpandedNotes((current) => ({ ...current, [id]: !expanded })),
            },
            i18n.t(expanded ? 'action.showLess' : 'action.showMore'),
          ),
        )
      }

      const load = React.useCallback(async () => {
        setState((current) => ({ ...current, loading: true, error: '' }))
        let lastError = ''
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          try {
            const data = await callApi({ headers: { accept: 'application/json' } })
            const notes = Array.isArray(data.notes) ? data.notes : []
            setState({ loading: false, error: '', notes })
            publishFromNotes(notes)
            return
          } catch (error) {
            lastError = String(error?.message ?? error)
            if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt === 1 ? 300 : 900))
          }
        }
        setState({
          loading: false,
          error: `${lastError}（已重试 3 次；点「刷新」再试，仍不行就 F5 刷一次窗口）`,
          notes: [],
        })
        publishSignal({ ...signal.state, error: true, loaded: true })
      }, [])

      React.useEffect(() => {
        void load()
      }, [load])

      const mutate = React.useCallback(async (action, payload) => {
        setBusy(true)
        try {
          const data = await callApi({
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action, ...payload }),
          })
          const notes = Array.isArray(data.notes) ? data.notes : []
          setState({ loading: false, error: '', notes })
          publishFromNotes(notes)
          return true
        } catch (error) {
          setState((current) => ({ ...current, error: String(error?.message ?? error) }))
          publishSignal({ ...signal.state, error: true, loaded: true })
          return false
        } finally {
          setBusy(false)
        }
      }, [])

      const submitAdd = async () => {
        const text = draft.trim()
        if (!text || busy) return
        if (await mutate('add', { text })) setDraft('')
      }

      const submitEdit = async () => {
        const text = editingText.trim()
        if (!text || busy) return
        if (await mutate('update', { id: editingId, text })) {
          setEditingId('')
          setEditingText('')
        }
      }

      const submitDelete = async (id) => {
        if (busy) return
        if (await mutate('delete', { id })) setConfirmId('')
      }

      const submitAnswer = async (id) => {
        const answer = (answers[id] || '').trim()
        if (!answer || busy) return
        if (await mutate('answer', { id, answer })) {
          setAnswers((current) => ({ ...current, [id]: '' }))
        }
      }

      /** 修改已经给出的答案。 */
      const submitAnswerUpdate = async (id) => {
        const answer = (answerDrafts[id] || '').trim()
        if (!answer || busy) return
        if (await mutate('answer-update', { id, answer })) {
          setAnswerEditingId('')
          setAnswerDrafts((current) => ({ ...current, [id]: '' }))
        }
      }

      const submitDismiss = async (id) => {
        if (busy) return
        await mutate('dismiss', { id })
      }

      const questions = state.notes.filter((note) => note.kind === 'question')
      const openQuestions = questions.filter((note) => note.status === 'open').sort(byUpdatedDesc)
      const answeredQuestions = questions.filter((note) => note.status === 'answered').sort(byUpdatedDesc)
      const userNotes = state.notes.filter((note) => note.kind !== 'question' && note.author === 'user').sort(byUpdatedDesc)
      const dshNotes = state.notes.filter((note) => note.kind !== 'question' && note.author === 'dsh').sort(byUpdatedDesc)

      /** 普通笔记卡片（可编辑、可删除）。 */
      const renderNote = (note) => {
        const editing = editingId === note.id
        const confirming = confirmId === note.id
        return h(
          'div',
          { key: note.id, style: S.card },
          h(
            'div',
            { style: S.noteHead },
            h('span', { style: note.author === 'user' ? S.badgeUser : S.badgeDsh }, i18n.t(note.author === 'user' ? 'badge.user' : 'badge.dsh')),
            h('span', { style: S.time }, formatWhen(note.updatedAt)),
            h('span', { style: S.grow }),
            editing
              ? null
              : h(
                  'button',
                  {
                    type: 'button',
                    style: S.button,
                    disabled: busy,
                    onClick: () => {
                      setConfirmId('')
                      setEditingId(note.id)
                      setEditingText(note.text)
                    },
                  },
                  i18n.t('action.edit'),
                ),
            confirming
              ? [
                  h(
                    'button',
                    { key: 'confirm', type: 'button', style: S.danger, disabled: busy, onClick: () => void submitDelete(note.id) },
                    i18n.t('action.deleteConfirm'),
                  ),
                  h(
                    'button',
                    { key: 'cancel', type: 'button', style: S.button, disabled: busy, onClick: () => setConfirmId('') },
                    i18n.t('action.cancel'),
                  ),
                ]
              : h(
                  'button',
                  {
                    type: 'button',
                    style: S.danger,
                    disabled: busy || editing,
                    onClick: () => {
                      setEditingId('')
                      setConfirmId(note.id)
                    },
                  },
                  i18n.t('action.delete'),
                ),
          ),
          editing
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                h('textarea', {
                  value: editingText,
                  rows: 4,
                  style: S.textarea,
                  disabled: busy,
                  onChange: (event) => setEditingText(event.target.value),
                }),
                h(
                  'div',
                  { style: S.rowEnd },
                  h('button', { type: 'button', style: S.button, disabled: busy, onClick: () => setEditingId('') }, i18n.t('action.cancel')),
                  h(
                    'button',
                    {
                      type: 'button',
                      style: busy || !editingText.trim() ? { ...S.primary, ...S.primaryDisabled } : S.primary,
                      disabled: busy || !editingText.trim(),
                      onClick: () => void submitEdit(),
                    },
                    i18n.t('action.save'),
                  ),
                ),
              )
            : renderBody(note.text, note.id),
        )
      }

      /** 待回答的问题卡片。 */
      const renderOpenQuestion = (note) =>
        h(
          'div',
          { key: note.id, style: S.questionCard },
          h(
            'div',
            { style: S.noteHead },
            h('span', { style: S.badgeQuestion }, i18n.t('badge.question')),
            h('span', { style: S.time }, formatWhen(note.updatedAt)),
            h('span', { style: S.grow }),
            h('button', { type: 'button', style: S.button, disabled: busy, onClick: () => void submitDismiss(note.id) }, i18n.t('action.ignore')),
          ),
          renderBody(note.text, note.id),
          note.context ? h('p', { style: S.context }, `${i18n.t('q.context')}：${note.context}`) : null,
          h('textarea', {
            value: answers[note.id] || '',
            rows: 3,
            placeholder: i18n.t('answer.placeholder'),
            style: S.textarea,
            disabled: busy,
            onChange: (event) => setAnswers((current) => ({ ...current, [note.id]: event.target.value })),
          }),
          h(
            'div',
            { style: S.rowEnd },
            h(
              'button',
              {
                type: 'button',
                style: busy || !(answers[note.id] || '').trim() ? { ...S.primary, ...S.primaryDisabled } : S.primary,
                disabled: busy || !(answers[note.id] || '').trim(),
                onClick: () => void submitAnswer(note.id),
              },
              i18n.t('action.answer'),
            ),
          ),
        )

      /** 已回答的问题卡片。 */
      const renderAnsweredQuestion = (note) => {
        const confirming = confirmId === note.id
        const editingAnswer = answerEditingId === note.id
        const draft = answerDrafts[note.id] == null ? note.answer || '' : answerDrafts[note.id]
        return h(
          'div',
          { key: note.id, style: S.card },
          h(
            'div',
            { style: S.noteHead },
            h('span', { style: S.badgeQuestion }, i18n.t('badge.question')),
            h('span', { style: S.time }, formatWhen(note.updatedAt)),
            h('span', { style: S.grow }),
            confirming
              ? [
                  h(
                    'button',
                    { key: 'confirm', type: 'button', style: S.danger, disabled: busy, onClick: () => void submitDelete(note.id) },
                    i18n.t('action.deleteConfirm'),
                  ),
                  h('button', { key: 'cancel', type: 'button', style: S.button, disabled: busy, onClick: () => setConfirmId('') }, i18n.t('action.cancel')),
                ]
              : [
                  editingAnswer
                    ? null
                    : h(
                        'button',
                        {
                          key: 'edit-answer',
                          type: 'button',
                          style: S.button,
                          disabled: busy,
                          onClick: () => {
                            setConfirmId('')
                            setAnswerEditingId(note.id)
                            setAnswerDrafts((current) => ({ ...current, [note.id]: note.answer || '' }))
                          },
                        },
                        i18n.t('action.editAnswer'),
                      ),
                  h(
                    'button',
                    {
                      key: 'delete',
                      type: 'button',
                      style: S.danger,
                      disabled: busy || editingAnswer,
                      onClick: () => setConfirmId(note.id),
                    },
                    i18n.t('action.delete'),
                  ),
                ],
          ),
          renderBody(note.text, note.id),
          note.context ? h('p', { style: S.context }, `${i18n.t('q.context')}：${note.context}`) : null,
          editingAnswer
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                h('textarea', {
                  value: draft,
                  rows: 4,
                  style: S.textarea,
                  disabled: busy,
                  onChange: (event) => setAnswerDrafts((current) => ({ ...current, [note.id]: event.target.value })),
                }),
                h(
                  'div',
                  { style: S.rowEnd },
                  h(
                    'button',
                    {
                      type: 'button',
                      style: S.button,
                      disabled: busy,
                      onClick: () => {
                        setAnswerEditingId('')
                        setAnswerDrafts((current) => ({ ...current, [note.id]: '' }))
                      },
                    },
                    i18n.t('action.cancel'),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      style: busy || !String(draft).trim() ? { ...S.primary, ...S.primaryDisabled } : S.primary,
                      disabled: busy || !String(draft).trim(),
                      onClick: () => void submitAnswerUpdate(note.id),
                    },
                    i18n.t('answer.update'),
                  ),
                ),
              )
            : h(
                'div',
                { style: { ...S.noteHead, alignItems: 'flex-start' } },
                h('span', { style: S.badgeAnswer }, i18n.t('badge.answer')),
                h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: 2, flex: 1, minWidth: 0 } },
                  renderBody(note.answer || '', 'answer-' + note.id),
                  note.answerUpdatedAt
                    ? h('span', { style: { ...S.time, fontSize: 11 } }, `${i18n.t('action.editAnswer')} · ${formatWhen(note.answerUpdatedAt)}`)
                    : null,
                ),
              ),
        )
      }

      const section = (key, titleKey, items, emptyKey, render) => {
        const isCollapsed = Boolean(collapsed[key])
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
          h(
            'button',
            {
              type: 'button',
              onClick: () => toggleSection(key),
              'aria-expanded': !isCollapsed,
              title: i18n.t(isCollapsed ? 'action.expand' : 'action.collapse'),
              style: {
                ...S.sectionTitle,
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                width: '100%',
                padding: 0,
                border: 'none',
                background: 'transparent',
                cursor: 'pointer',
                textAlign: 'left',
                font: 'inherit',
                fontSize: 12,
              },
            },
            h('span', { style: { width: 12, fontSize: 11, color: 'var(--dsw-alias-label-secondary)' } }, isCollapsed ? '▸' : '▾'),
            h('span', null, `${i18n.t(titleKey)} · ${items.length}`),
          ),
          isCollapsed ? null : items.length ? items.map(render) : h('div', { style: S.empty }, i18n.t(emptyKey)),
        )
      }

      return h(
        'div',
        { style: S.page },
        h(
          'div',
          { style: S.header },
          h('div', null, h('h2', { style: S.title }, i18n.t('title')), h('p', { style: S.subtitle }, i18n.t('subtitle'))),
          h(
            'div',
            { style: { display: 'flex', gap: 6, flex: '0 0 auto' } },
            h(
              'button',
              {
                type: 'button',
                style: S.button,
                onClick: () => setAllCollapsed(anyExpanded),
                title: i18n.t(anyExpanded ? 'action.collapseAll' : 'action.expandAll'),
              },
              i18n.t(anyExpanded ? 'action.collapseAll' : 'action.expandAll'),
            ),
            h('button', { type: 'button', style: S.button, disabled: busy || state.loading, onClick: () => void load() }, i18n.t('action.refresh')),
          ),
        ),
        h(
          'div',
          { style: S.card },
          h('textarea', {
            value: draft,
            rows: 3,
            placeholder: i18n.t('add.placeholder'),
            style: S.textarea,
            disabled: busy,
            onChange: (event) => setDraft(event.target.value),
          }),
          h(
            'div',
            { style: S.rowEnd },
            h(
              'button',
              {
                type: 'button',
                style: busy || !draft.trim() ? { ...S.primary, ...S.primaryDisabled } : S.primary,
                disabled: busy || !draft.trim(),
                onClick: () => void submitAdd(),
              },
              i18n.t('add.submit'),
            ),
          ),
        ),
        state.error ? h('div', { style: S.error }, `${i18n.t('state.error')}：${state.error}`) : null,
        state.loading ? h('p', { style: S.muted }, i18n.t('state.loading')) : null,
        section('open', 'section.open', openQuestions, 'empty.open', renderOpenQuestion),
        section('answered', 'section.answered', answeredQuestions, 'empty.answered', renderAnsweredQuestion),
        section('user', 'section.user', userNotes, 'empty.user', renderNote),
        section('dsh', 'section.dsh', dshNotes, 'empty.dsh', renderNote),
        h('p', { style: S.hint }, i18n.t('hint.ask')),
        h('p', { style: S.hint }, i18n.t('hint.model')),
      )
    }

    return {
      inject: ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight'],
      apply(ctx) {
        i18n.t = ctx.locale.bind(NS)
        const t = i18n.t

        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-notebook: dictionaries')

        ctx.effect(
          () =>
            ctx.sidebarRightTabs.register({
              id: ID,
              kind: KIND,
              title: () => t('type.label'),
              guide: [
                {
                  id: 'notebook',
                  order: 60,
                  title: () => t('guide.title'),
                  description: () => t('guide.description'),
                  icon: NotebookIcon,
                },
              ],
            }),
          'dsh-notebook: tab type',
        )

        ctx.effect(
          () =>
            ctx.slots.inject('sidebar.right.pane.tab', () =>
              ctx.slots.register({ name: 'sidebar.right.pane.tab', key: ID, locale: NS }, NotebookBody),
            ),
          'dsh-notebook: page body',
        )

        ctx.effect(
          () =>
            ctx.slots.inject('sidebar.right.pane.tab.title', () =>
              ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: ID, locale: NS }, NotebookTitle),
            ),
          'dsh-notebook: tab title',
        )

        // 起始页卡片：自绘，带状态（待答数量 / 接口异常），比默认卡片更显眼。
        const GuideCard = (props) => {
          const { open, error } = useSignal()
          const title = props?.title || t('guide.title')
          const description = props?.description || t('guide.description')
          const openPage = () => {
            let before
            try {
              before = ctx.sidebarRight.active?.()
            } catch {
              before = undefined
            }
            ctx.sidebarRight.openTab(KIND)
            if (before && before.id && before.kind === 'guide') {
              try {
                ctx.sidebarRight.close(before.id)
              } catch {
                /* 关不掉就留着 */
              }
            }
          }
          return h(
            'button',
            {
              type: 'button',
              onClick: openPage,
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                width: '100%',
                padding: '10px 12px',
                border: `1px solid ${error ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-border-l1)'}`,
                borderRadius: 14,
                background: 'var(--dsw-alias-bg-layer-1)',
                color: 'inherit',
                font: 'inherit',
                textAlign: 'left',
                cursor: 'pointer',
              },
            },
            h(NotebookIcon, null),
            h(
              'span',
              { style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: 1 } },
              h('span', { style: { fontSize: 13, fontWeight: 600 } }, title),
              h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, description),
            ),
            error || open > 0
              ? h(
                  'span',
                  {
                    style: {
                      flex: '0 0 auto',
                      padding: '1px 8px',
                      borderRadius: 999,
                      fontSize: 11,
                      fontWeight: 600,
                      background: error ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-brand-primary)',
                      color: 'var(--dsw-alias-bg-base)',
                    },
                  },
                  error ? i18n.t('badge.error') : `${i18n.t('section.open')} ${open}`,
                )
              : null,
          )
        }

        ctx.effect(
          () =>
            ctx.slots.inject('sidebar.right.tab.guide.entry', () =>
              ctx.slots.register({ name: 'sidebar.right.tab.guide.entry', key: ID }, GuideCard),
            ),
          'dsh-notebook: guide card',
        )

        // 状态信号：先拉一次，之后 30 秒轮询 + 窗口聚焦时刷新，供图标角标使用。
        void refreshSignal()
        ctx.effect(() => {
          const timer = setInterval(() => {
            void refreshSignal()
          }, 30000)
          const onFocus = () => {
            void refreshSignal()
          }
          window.addEventListener('focus', onFocus)
          return () => {
            clearInterval(timer)
            window.removeEventListener('focus', onFocus)
          }
        }, 'dsh-notebook: status signal')
      },
    }
  },
})
