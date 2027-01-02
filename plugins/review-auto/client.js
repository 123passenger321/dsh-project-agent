/**
 * Review-page preset auto-switch (browser half).
 *
* The review page creates or reuses a blank conversation without naming an
* agent preset, then retains it with source `forgeReview`. When such a blank
 * conversation appears before its first turn, select the merged `project`
 * preset (the all-in-one Project Lead that also covers code review) on
* the Host. Sessions that already started, or are not retained by the review
 * page, are left untouched. Selection failures are logged once and never
 * retried in a loop.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-review-auto',
  factory() {
    const PRESET_ID = 'project'
    const SOURCE = 'forgeReview'

    function isReviewTarget(row) {
      if (!row || row.blank !== true) return false
      const count = row.retainedBy ? row.retainedBy[SOURCE] : undefined
      if (!(typeof count === 'number' && count > 0)) return false
      return row.projectionValues?.agentPreset !== PRESET_ID
    }

    /** @param {{ list: any, select: (sessionId: string, preset: string) => Promise<any> }} deps */
    function createReviewSwitcher(deps, log = { info: () => {}, warn: () => {} }) {
      const tried = new Set()
      let active = true
      const scan = () => {
        if (!active) return
        let snapshot
        try { snapshot = deps.list.getSnapshot() } catch { return }
        const ids = Array.isArray(snapshot?.ids) ? snapshot.ids : Object.keys(snapshot?.byId ?? {})
        for (const id of ids) {
          const row = snapshot.byId?.[id]
          if (!isReviewTarget(row) || tried.has(id)) continue
          tried.add(id)
          Promise.resolve()
            .then(() => deps.select(id, PRESET_ID))
            .then((result) => {
              if (!active) return
              if (result && result.ok === true) log.info('review preset selected for ' + id)
              else log.warn('review preset selection refused for ' + id + ': ' + String(result?.error?.message ?? result?.error ?? 'unknown'))
            })
            .catch((error) => {
              if (!active) return
              log.warn('review preset selection failed for ' + id + ': ' + (error instanceof Error ? error.message : String(error)))
            })
        }
      }
      const stop = deps.list.subscribe(scan)
      scan()
      return () => {
        active = false
        stop()
      }
    }

    function apply(ctx) {
      const sessions = ctx.sessions ?? ctx.get?.('sessions')
      const remote = ctx.remote ?? ctx.get?.('remote')
      const select = remote?.agentPresets?.select
      if (!sessions?.list || typeof select !== 'function') {
        console.warn('[dsh-review-auto] sessions or remote.agentPresets is unavailable; auto-switch disabled')
        return
      }
      const logger = {
        info: (message) => { if (typeof console !== 'undefined' && console.info) console.info('[dsh-review-auto] ' + message) },
        warn: (message) => { if (typeof console !== 'undefined' && console.warn) console.warn('[dsh-review-auto] ' + message) },
      }
      const dispose = () => {
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => {
            const stop = createReviewSwitcher({ list: sessions.list, select: (id, preset) => select.call(remote.agentPresets, id, preset) }, logger)
            return stop
          }, 'dsh-review-auto: switch review-page conversations')
        } else {
          createReviewSwitcher({ list: sessions.list, select: (id, preset) => select.call(remote.agentPresets, id, preset) }, logger)
        }
      }
      dispose()
    }

    const plugin = {
      name: 'dsh-review-auto',
      inject: ['sessions', 'remote', 'remote:agentPresets'],
      apply,
    }
    plugin.__test = { PRESET_ID, SOURCE, isReviewTarget, createReviewSwitcher, apply }
    return plugin
  },
})
