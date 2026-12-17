window.__ModuleLoader__.load({
  id: '@local/dsh-slash-stack',
  factory(require) {
    const React = require('react')
    const HOST_COMMANDS = new Set(['agent-teams', 'agent-teams-kimi', 'agent-teams-dsh-workflows', 'atp', 'clarify', 'find-plugin', 'multi', 'resume-guard', 'selfcheck', 'compact', 'export', 'plan', 'feedback', 'goal'])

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
        return sessionId ? resolveInput(ctx, resolveScope(ctx, sessionId)) : undefined
      } catch (_) { return undefined }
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
              const host = candidate && (typeof candidate.hint === 'string' || HOST_COMMANDS.has(name))
              if (host && /^[a-z][a-z0-9_-]*$/u.test(name)) {
                const input = resolveInputForPick(ctx, pick)
                if (input && typeof input.setDraft === 'function' && input.state && typeof input.state.getSnapshot === 'function') {
                  const state = input.state.getSnapshot()
                  const text = String(state && state.draft || '')
                  const idx = text.lastIndexOf('/')
                  const base = (idx >= 0 ? text.slice(0, idx) : text).replace(/\s+$/u, '')
                  input.setDraft((base ? base + '\n' : '') + '/' + name + ' ')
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

    function StackBehaviors(props) {
      const boundActx = props && props.actx
      const sessionId = props && props.sessionId
      const root = props && props.ctx
      const resolve = () => resolveInput(root, boundActx ?? resolveScope(root, sessionId))
      React.useEffect(() => {
        if (!root || (boundActx === undefined && sessionId === undefined)) return undefined
        const onKeyDown = (event) => {
          try {
            if (event.defaultPrevented || event.isComposing) return
            const target = event.target
            if (!(target instanceof HTMLElement) || !target.isContentEditable) return
            const input = resolve()
            if (!input || !input.state || typeof input.state.getSnapshot !== 'function') return
            if (typeof input.setDraft !== 'function' || typeof input.submit !== 'function') return
            const state = input.state.getSnapshot()
            if (!state) return

            // Enter on a stacked multi-line command draft -> run them all through /multi
            if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && state.phase === 'plain') {
              const lines = String(state.draft || '').split('\n').map((line) => line.trim()).filter(Boolean)
              const isHostLine = (line) => {
                const match = /^\/([a-z][a-z0-9_-]*)(?:\s|$)/iu.exec(line)
                return match !== null && (HOST_COMMANDS.has(match[1]) || match[1] === 'multi')
              }
              if (lines.length >= 2 && lines.every(isHostLine)) {
                event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation()
                input.setDraft('/multi ' + lines.join(' ;; ') + ' ')
                setTimeout(() => { try { input.submit('queue', 'enter') } catch (_) {} }, 0)
                return
              }
            }

            // "/" on a claimed empty command chip -> submit it, then reopen the menu
            if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey) {
              const claim = state.claim
              if (state.phase !== 'claimed' || !claim || typeof claim.token !== 'string') return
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
            }
          } catch (_) { /* never break typing */ }
        }
        window.addEventListener('keydown', onKeyDown, true)
        return () => window.removeEventListener('keydown', onKeyDown, true)
      }, [boundActx, sessionId, root])
      return null
    }

    return {
      name: 'dsh-slash-stack',
      inject: ['slots'],
      apply(ctx) {
        try {
          ctx.inject(['commandUi'], (scope) => {
            try { scope.effect(() => patchCommandUi(ctx, scope.commandUi), 'dsh-slash-stack: commands insert instead of fire') } catch (_) {}
          })
        } catch (_) {}
        try {
          ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
            name: 'conversation.input.overlay',
            id: 'slash-stack-behaviors',
            order: 1001,
            inject: (sessionId) => ({ sessionId, actx: resolveScope(ctx, sessionId), ctx }),
          }, StackBehaviors))
        } catch (_) {}
      },
    }
  },
})
