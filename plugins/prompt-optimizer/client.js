/**
 * DSH 提示词优化器（Prompt Optimizer）—— 浏览器半边。
 *
 * 在 composer 工具栏左侧（conversation.input.left，+ 号按钮之后、模型选择器左边的空白）
 * 挂一个 28px 胶囊按钮：点一下把草稿改写成结构化提示词并整段替换，10 秒内可一键撤销。
 *
 * 约束：无构建步骤，只用平台共享的 react，不 require 任何 @deepseek-ai/* 包；
 * 样式只用 --dsw-alias-* 主题变量；控件尺寸对齐宿主工具栏（28px 高、999px 圆角、13px 字）。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-prompt-optimizer',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'prompt-optimizer'
    const API = '/api/prompt-optimizer'
    /** 撤销窗口：与文案「10 秒内可撤销」保持一致。 */
    const UNDO_MS = 10000
    /** 前端等待上限，比宿主 45s 略长一点。 */
    const CLIENT_TIMEOUT_MS = 60000

    const zh = {
      'button.label': '优化提示词',
      'button.busy': '优化中',
      'button.undo': '撤销',
      'button.retry': '重试',
      'button.title': '把当前草稿补全、结构化、改写成可直接执行的提示词（不丢原始信息），点击直接替换，10 秒内可撤销',
      'button.titleUndo': '恢复优化前的草稿（引用卡片不会恢复）',
      'hint.model': '已用当前模型优化',
      'hint.fallback': '模型不可用，已用本地规则整理',
      'hint.undoWindow': '10 秒内可撤销',
      'hint.draftChanged': '草稿在优化期间被改动，结果未覆盖',
      'hint.busy': '正在改写草稿…',
      'hint.empty': '先写点内容再优化',
      'hint.failed': '优化失败',
      'stat.sections': '段',
      'stat.chars': '字',
    }

    const en = {
      'button.label': 'Improve prompt',
      'button.busy': 'Improving',
      'button.undo': 'Undo',
      'button.retry': 'Retry',
      'button.title': 'Complete and structure the draft into an executable prompt without dropping any original information. Replaces the draft in place; undo is available for 10 seconds.',
      'button.titleUndo': 'Restore the draft from before the rewrite (reference chips are not restored).',
      'hint.model': 'Rewritten with the current model',
      'hint.fallback': 'Model unavailable, so the local rule engine rewrote it',
      'hint.undoWindow': 'Undo is available for 10 seconds',
      'hint.draftChanged': 'The draft changed while rewriting, so the result was not applied.',
      'hint.busy': 'Rewriting the draft…',
      'hint.empty': 'Write something before improving it.',
      'hint.failed': 'Rewrite failed',
      'stat.sections': 'sections',
      'stat.chars': 'chars',
    }

    /** 选择器必须是模块级常量，返回原始值，避免每次渲染重新订阅。 */
    const selectDraft = (state) => state.draft
    const selectPhase = (state) => state.phase

    /** 优化完成后展示在按钮旁的效果摘要（结构段数 + 字数变化）。 */
    function describeStats(payload, t) {
      const parts = []
      const sections = Array.isArray(payload?.sections) ? payload.sections.length : 0
      if (sections > 0) parts.push(`${sections} ${t('stat.sections')}`)
      const before = Number(payload?.inputChars) || 0
      const after = Number(payload?.outputChars) || 0
      if (before > 0 && after > 0) parts.push(`${before}→${after} ${t('stat.chars')}`)
      return parts.join(' · ')
    }

    /** 星星图标：与宿主工具栏图标同尺寸、同 currentColor。 */
    function SparkIcon() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': true, focusable: 'false' },
        h('path', {
          d: 'M8 1.6l1.35 3.35L12.7 6.3 9.35 7.65 8 11 6.65 7.65 3.3 6.3 6.65 4.95 8 1.6z',
          fill: 'currentColor',
        }),
        h('path', {
          d: 'M12.4 10.2l.62 1.55 1.55.62-1.55.62-.62 1.55-.62-1.55L10.23 12.4l1.55-.62.62-1.55z',
          fill: 'currentColor',
          opacity: 0.75,
        }),
      )
    }

    /** 撤销图标。 */
    function UndoIcon() {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': true, focusable: 'false' },
        h('path', {
          d: 'M6.5 3.2L3 6.4l3.5 3.2V7.4h3.2a2.6 2.6 0 010 5.2H6.2v1.8h3.5a4.4 4.4 0 000-8.8H6.5V3.2z',
          fill: 'currentColor',
        }),
      )
    }

    /** 进行中图标。 */
    function BusyIcon() {
      return h(
        'svg',
        {
          viewBox: '0 0 16 16',
          width: 14,
          height: 14,
          'aria-hidden': true,
          focusable: 'false',
          style: { animation: 'dsh-po-spin 900ms linear infinite' },
        },
        h('circle', { cx: 8, cy: 8, r: 6, fill: 'none', stroke: 'currentColor', strokeOpacity: 0.3, strokeWidth: 2 }),
        h('path', { d: 'M8 2a6 6 0 016 6', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' }),
      )
    }

    /** 工具栏按钮本体。 */
    function OptimizeButton(props) {
      const useInput = props.useInput
      const inputActions = props.inputActions

      const draft = useInput(selectDraft)
      const phase = useInput(selectPhase)

      const [mode, setMode] = React.useState('idle') // idle | busy | undo | error
      const [hint, setHint] = React.useState('')
      const [hovered, setHovered] = React.useState(false)
      const [focused, setFocused] = React.useState(false)

      const undoRef = React.useRef(null)
      const timerRef = React.useRef(null)
      const abortRef = React.useRef(null)
      const latest = React.useRef({ draft, phase })
      latest.current = { draft, phase }

      const t = i18n.t
      const hasText = typeof draft === 'string' && draft.trim() !== ''
      const canWrite = phase === 'plain'
      const undoAvailable = mode === 'undo' && undoRef.current !== null && draft === undoRef.current.after
      const disabled = mode === 'busy' || (!undoAvailable && (!hasText || !canWrite))

      React.useEffect(
        () => () => {
          if (timerRef.current) clearTimeout(timerRef.current)
          if (abortRef.current) abortRef.current.abort()
        },
        [],
      )

      const clearUndo = () => {
        if (timerRef.current) clearTimeout(timerRef.current)
        timerRef.current = null
        undoRef.current = null
      }

      const runOptimize = async () => {
        const snapshot = latest.current
        const text = typeof snapshot.draft === 'string' ? snapshot.draft : ''
        if (!text.trim()) {
          setMode('error')
          setHint(t('hint.empty'))
          return
        }
        if (snapshot.phase !== 'plain') return

        setMode('busy')
        setHint(t('hint.busy'))
        const controller = new AbortController()
        abortRef.current = controller
        const timeout = setTimeout(() => controller.abort(), CLIENT_TIMEOUT_MS)
        try {
          const response = await fetch(API, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text }),
            signal: controller.signal,
          })
          const payload = await response.json().catch(() => null)
          if (!response.ok || !payload || payload.ok !== true) {
            throw new Error((payload && payload.error) || `HTTP ${response.status}`)
          }
          const optimized = typeof payload.optimized === 'string' ? payload.optimized : ''
          if (!optimized.trim()) throw new Error(t('hint.failed'))

          const now = latest.current
          if (now.phase !== 'plain') throw new Error(t('hint.busy'))
          if ((typeof now.draft === 'string' ? now.draft : '') !== text) {
            setMode('error')
            setHint(t('hint.draftChanged'))
            return
          }

          inputActions.setDraft(optimized)
          clearUndo()
          undoRef.current = { before: text, after: optimized }
          setMode('undo')
          const stats = describeStats(payload, t)
          const base = payload.engine === 'rule' ? t('hint.fallback') : t('hint.model')
          setHint(`${base}${stats ? ` · ${stats}` : ''} · ${t('hint.undoWindow')}`)
          timerRef.current = setTimeout(() => {
            timerRef.current = null
            undoRef.current = null
            setMode('idle')
            setHint('')
          }, UNDO_MS)
        } catch (error) {
          const aborted = controller.signal.aborted
          setMode('error')
          setHint(`${t('hint.failed')}：${aborted ? '超时' : String((error && error.message) || error)}`)
        } finally {
          clearTimeout(timeout)
          abortRef.current = null
        }
      }

      const runUndo = () => {
        const snapshot = undoRef.current
        clearUndo()
        setMode('idle')
        setHint('')
        if (!snapshot) return
        if (latest.current.phase !== 'plain') return
        inputActions.setDraft(snapshot.before)
      }

      const onClick = () => {
        if (disabled) return
        if (undoAvailable) runUndo()
        else runOptimize()
      }

      const label = mode === 'busy'
        ? t('button.busy')
        : undoAvailable
          ? t('button.undo')
          : mode === 'error'
            ? t('button.retry')
            : t('button.label')

      const background = hovered && !disabled
        ? 'var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2))'
        : 'transparent'

      const tone = mode === 'error'
        ? 'var(--dsw-alias-state-error-primary)'
        : undoAvailable
          ? 'var(--dsw-alias-label-primary)'
          : 'var(--dsw-alias-label-secondary)'
      const visibleHint = mode === 'undo' && !undoAvailable ? '' : hint

      return h(
        React.Fragment,
        null,
        h('style', null, '@keyframes dsh-po-spin{from{transform:rotate(0)}to{transform:rotate(360deg)}}'),
        h(
          'button',
          {
            type: 'button',
            'data-dsh-prompt-optimizer': '',
            'aria-label': label,
            'aria-busy': mode === 'busy' ? 'true' : undefined,
            'aria-disabled': disabled ? 'true' : undefined,
            disabled,
            title: undoAvailable
              ? `${hint || t('hint.model')} · ${t('button.titleUndo')}`
              : hint || t('button.title'),
            onMouseDown: (event) => event.preventDefault(),
            onClick,
            onMouseEnter: () => setHovered(true),
            onMouseLeave: () => setHovered(false),
            onFocus: () => setFocused(true),
            onBlur: () => setFocused(false),
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              flex: 'none',
              height: 28,
              padding: '0 10px',
              border: 'none',
              borderRadius: 999,
              background,
              color: tone,
              font: 'inherit',
              fontSize: 13,
              lineHeight: '20px',
              fontWeight: 500,
              whiteSpace: 'nowrap',
              cursor: disabled ? 'default' : 'pointer',
              opacity: disabled ? 0.5 : 1,
              boxShadow: focused ? '0 0 0 2px var(--dsw-alias-brand-primary)' : 'none',
              transition: 'background-color 100ms ease, color 100ms ease',
            },
          },
          mode === 'busy' ? h(BusyIcon, null) : undoAvailable ? h(UndoIcon, null) : h(SparkIcon, null),
          h('span', null, label),
        ),
        visibleHint
          ? h(
            'span',
            {
              role: 'status',
              'aria-live': 'polite',
              title: visibleHint,
              style: {
                fontSize: 12,
                lineHeight: '18px',
                color: mode === 'error'
                  ? 'var(--dsw-alias-state-error-primary)'
                  : 'var(--dsw-alias-label-secondary)',
                maxWidth: 320,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                flex: 'none',
              },
            },
            visibleHint,
          )
          : null,
      )
    }

    const i18n = { t: (key) => key }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-prompt-optimizer: dictionaries')
        i18n.t = ctx.locale.bind(NS)
        const t = i18n.t

        ctx.slots.inject('conversation.input.left', () =>
          ctx.slots.register(
            {
              name: 'conversation.input.left',
              id: 'prompt-optimizer',
              order: 20,
              label: () => t('button.label'),
            },
            OptimizeButton,
          ),
        )
      },
    }
  },
})
