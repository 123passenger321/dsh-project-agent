window.__ModuleLoader__.load({
  id: '@local/dsh-slash-advance',
  factory(require) {
    const React = require('react')

    function resolveScope(ctx, sessionId) {
      try {
        const sessions = ctx.get('sessions')
        return sessions && typeof sessions.scope === 'function' ? sessions.scope(sessionId) : undefined
      } catch (_) { return undefined }
    }

    function resolveInput(ctx, actx) {
      try {
        const conversation = ctx.get('conversation')
        return conversation && conversation.input ? conversation.input.for(actx) : undefined
      } catch (_) { return undefined }
    }

    function resolveInputForPick(ctx, pick) {
      try {
        const sessionId = pick && pick.session && pick.session.sessionId
        if (!sessionId) return undefined
        return resolveInput(ctx, resolveScope(ctx, sessionId))
      } catch (_) { return undefined }
    }

    /**
     * 旧版 v0.1.1 的 submit 补丁会在「claimed + 空参数 + 回车」时把 chip 退成普通文字，
     * 导致指令永远不执行。这里只在该状态把 source 改成 'click' 绕过它；其它回车原样透传。
     */
    function neutralizeClaimedEnter(input) {
      try {
        if (!input || typeof input.submit !== 'function' || input.submit.__slashAdvancePass === true) return
        const previous = input.submit
        const wrapped = function (mode, source, third) {
          try {
            if (source === 'enter' && input.state && typeof input.state.getSnapshot === 'function') {
              const snapshot = input.state.getSnapshot()
              const claim = snapshot && snapshot.claim
              if (snapshot && snapshot.phase === 'claimed' && claim && typeof claim.token === 'string'
                && String(snapshot.draft || '').trim() === claim.token.trim()) {
                return previous.call(input, mode, 'click', third)
              }
            }
          } catch (_) {}
          return previous.call(input, mode, source, third)
        }
        try { Object.defineProperty(wrapped, '__slashAdvancePass', { value: true }) } catch (_) {}
        input.submit = wrapped
      } catch (_) {}
    }

    function patchCommandUi(ctx, commandUi) {
      if (!commandUi) return () => {}
      const nativeCandidates = commandUi.candidates
      const nativeDispatch = commandUi.dispatch

      const wrappedCandidates = typeof nativeCandidates === 'function'
        ? function (session, req) {
            try {
              const request = req && typeof req === 'object' ? { ...req, position: 'leading' } : req
              if (request && typeof request.query === 'string' && request.query.startsWith('/')) {
                request.query = request.query.replace(/^\/+/, '')
              }
              return nativeCandidates.call(commandUi, session, request)
            } catch (_) {
              return nativeCandidates.call(commandUi, session, req)
            }
          }
        : nativeCandidates
      if (typeof nativeCandidates === 'function') commandUi.candidates = wrappedCandidates

      const wrappedDispatch = typeof nativeDispatch === 'function'
        ? function (pick) {
            try {
              const candidate = pick && pick.candidate
              const name = candidate && String(candidate.name || '')
              if (pick && pick.position === 'inline' && candidate && typeof candidate.hint === 'string'
                && /^[a-z][a-z0-9_-]*$/u.test(name)) {
                const input = resolveInputForPick(ctx, pick)
                if (input && typeof input.setDraft === 'function' && input.state && typeof input.state.getSnapshot === 'function') {
                  const state = input.state.getSnapshot()
                  const text = String(state && state.draft || '')
                  const idx = text.lastIndexOf('/')
                  const base = (idx >= 0 ? text.slice(0, idx) : text).replace(/\s+$/u, '').trim()
                  input.setDraft(('/' + name + ' ' + base).trimEnd() + ' ')
                  if (typeof input.focus === 'function') { try { input.focus() } catch (_) {} }
                  return 'handled'
                }
              }
            } catch (_) { /* fall back to native */ }
            return nativeDispatch.call(commandUi, pick)
          }
        : nativeDispatch
      if (typeof nativeDispatch === 'function') commandUi.dispatch = wrappedDispatch

      return () => {
        if (typeof nativeCandidates === 'function' && commandUi.candidates === wrappedCandidates) commandUi.candidates = nativeCandidates
        if (typeof nativeDispatch === 'function' && commandUi.dispatch === wrappedDispatch) commandUi.dispatch = nativeDispatch
      }
    }

    /**
     * 待执行 chip 状态下按 "/"：先真正提交当前指令（等价回车），结算回 plain 后
     * 自动放入 "/" 打开下一条菜单；失败停在 claimed 1.5 秒后清掉重开。
     *
     * 关键：slot 的 inject 收到的是 sessionId（字符串），不是 actx；
     * 必须用 sessions.scope(sessionId) 换出 actx，conversation.input.for(actx) 才不会抛错。
     */
    function PendingSlashAdvance(props) {
      const boundActx = props && props.actx
      const sessionId = props && props.sessionId
      const root = props && props.ctx
      const resolve = () => {
        const actx = boundActx ?? resolveScope(root, sessionId)
        const input = resolveInput(root, actx)
        if (input) neutralizeClaimedEnter(input)
        return input
      }
      React.useEffect(() => {
        if (!root || (boundActx === undefined && sessionId === undefined)) return undefined
        try { resolve() } catch (_) {}
        const onKeyDown = (event) => {
          try {
            if (event.defaultPrevented || event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return
            const target = event.target
            if (!(target instanceof HTMLElement) || !target.isContentEditable) return
            const input = resolve()
            if (!input || !input.state || typeof input.state.getSnapshot !== 'function') return
            if (typeof input.setDraft !== 'function' || typeof input.submit !== 'function') return
            const state = input.state.getSnapshot()
            const claim = state && state.claim
            if (!state || state.phase !== 'claimed' || !claim || typeof claim.token !== 'string') return
            if (String(state.draft || '').trim() !== claim.token.trim()) return
            event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation()
            input.submit('queue', 'enter')
            let opened = false
            const open = () => {
              if (opened) return
              const snapshot = input.state.getSnapshot()
              if (!snapshot || snapshot.phase !== 'plain') return
              opened = true
              setTimeout(() => {
                try { input.setDraft('/') } catch (_) {}
                try { input.focus() } catch (_) {}
              }, 30)
            }
            let off
            try { off = input.state.subscribe(() => { try { open() } catch (_) {} }) } catch (_) {}
            setTimeout(() => {
              try { if (typeof off === 'function') off() } catch (_) {}
              if (opened) return
              opened = true
              try { input.setDraft('') } catch (_) {}
              setTimeout(() => {
                try { input.setDraft('/') } catch (_) {}
                try { input.focus() } catch (_) {}
              }, 0)
            }, 1500)
          } catch (_) { /* 绝不打断输入框 */ }
        }
        window.addEventListener('keydown', onKeyDown, true)
        return () => window.removeEventListener('keydown', onKeyDown, true)
      }, [boundActx, sessionId, root])
      return null
    }

    return {
      name: 'dsh-slash-advance',
      inject: ['slots'],
      apply(ctx) {
        try {
          ctx.inject(['commandUi'], (scope) => {
            try {
              scope.effect(() => patchCommandUi(ctx, scope.commandUi), 'dsh-slash-chip-demote: command catalog')
            } catch (_) { /* 保持原行为 */ }
          })
        } catch (_) { /* 保持原行为 */ }
        try {
          ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
            name: 'conversation.input.overlay',
            id: 'slash-pending-advance-v2',
            order: 1000,
            inject: (sessionId) => ({ sessionId, actx: resolveScope(ctx, sessionId), ctx }),
          }, PendingSlashAdvance))
        } catch (_) { /* 保持原行为 */ }
      },
    }
  },
})