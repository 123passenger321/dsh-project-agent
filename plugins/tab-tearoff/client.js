window.__ModuleLoader__.load({
  id: '@local/dsh-tab-tearoff',
  factory(require) {
    // The stock dockkit float is 380x300. When a tab is dragged out of the
    // right sidebar we intercept the pointerup before dockkit's handler and
    // ask the public sidebarRight service to float the same tab at a large
    // page-sized rect. If the service is missing or throws, we do nothing and
    // the native behavior (a small float) still runs.
    const HINT_ID = 'dsh-tab-tearoff-hint'
    const MIN_DRAG = 6
    const MARGIN = 24
    let api
    let drag = null
    let hint = null

    function closest(el, sel) {
      return el && typeof el.closest === 'function' ? el.closest(sel) : null
    }

    function inSurface(x, y) {
      const list = document.querySelectorAll('[data-dockkit-surface]')
      for (const el of list) {
        const r = el.getBoundingClientRect()
        if (r.width <= 0 || r.height <= 0) continue
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return true
      }
      return false
    }

    function bigRect(x, y) {
      const vw = window.innerWidth || 1280
      const vh = window.innerHeight || 800
      const width = Math.round(Math.min(1280, Math.max(720, vw * 0.78)))
      const height = Math.round(Math.min(1000, Math.max(560, vh * 0.82)))
      const maxX = Math.max(MARGIN, vw - width - MARGIN)
      const maxY = Math.max(MARGIN, vh - height - MARGIN)
      const left = Math.round(Math.min(Math.max(MARGIN, x - width / 2), maxX))
      const top = Math.round(Math.min(Math.max(MARGIN, y - 40), maxY))
      return { x: left, y: top, width, height }
    }

    function showHint(show) {
      if (!show) {
        if (hint !== null) { hint.remove(); hint = null }
        return
      }
      if (hint !== null) return
      hint = document.createElement('div')
      hint.id = HINT_ID
      hint.textContent = '松开：在大页面中打开'
      Object.assign(hint.style, {
        position: 'fixed', left: '50%', top: '18px', transform: 'translateX(-50%)',
        zIndex: '2147483647', padding: '6px 14px', borderRadius: '999px',
        background: 'rgba(20,20,24,.9)', color: '#fff',
        font: '12px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif',
        pointerEvents: 'none', boxShadow: '0 4px 16px rgba(0,0,0,.35)',
      })
      document.body.appendChild(hint)
    }

    function reset() {
      drag = null
      showHint(false)
    }

    function onDown(event) {
      if (event.button !== 0 || event.isPrimary === false) return
      const tab = closest(event.target, '[data-dockkit-tab]')
      if (tab === null || !tab.dataset.dockkitTab) return
      if (closest(tab, '[data-dockkit-pane]') === null) return
      drag = {
        pointerId: event.pointerId,
        tabId: tab.dataset.dockkitTab,
        startX: event.clientX,
        startY: event.clientY,
        moved: false,
      }
    }

    function onMove(event) {
      if (drag === null || event.pointerId !== drag.pointerId) return
      if (!drag.moved && Math.abs(event.clientX - drag.startX) + Math.abs(event.clientY - drag.startY) >= MIN_DRAG) drag.moved = true
      if (drag.moved) showHint(!inSurface(event.clientX, event.clientY))
    }

    function onUp(event) {
      if (drag === null || event.pointerId !== drag.pointerId) return
      const current = drag
      const outside = current.moved && !inSurface(event.clientX, event.clientY)
      const service = api
      if (!outside || service === undefined || typeof service.float !== 'function') { reset(); return }
      try {
        service.float(current.tabId, bigRect(event.clientX, event.clientY))
        event.preventDefault()
        event.stopPropagation()
        if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation()
        // dockkit's pointerup listener does its own drag cleanup. We stopped that
        // listener, so replay the cancel path to abort its window listeners and
        // clear data-dockkit-pointer without letting it float the tab again.
        try {
          window.dispatchEvent(new PointerEvent('pointercancel', { pointerId: event.pointerId, bubbles: true }))
        } catch (error) { /* older engine */ }
      } catch (error) {
        // Service refused (no mounted session, tab not docked, ...): leave the
        // native dockkit handler untouched.
      }
      reset()
    }

    function onCancel() { reset() }

    // Dockkit clips a tab strip once its tabs no longer fit, and scroll-into-view
    // keeps moving the active tab; tabs that scroll out to the left become
    // unreachable because the strip has no wheel or scrollbar affordance. Map
    // the wheel over the strip to its horizontal scroll, so every tab stays
    // reachable without hunting for the clipped edge.
    const STRIP_TABS = '[data-dockkit-strip-tabs]'
    const STRIP = '[data-dockkit-strip]'

    /** Nearest scrollable tab list for an event target (falls back to the strip). */
    function stripTabsFor(target) {
      const tabs = closest(target, STRIP_TABS)
      if (tabs !== null) return tabs
      const strip = closest(target, STRIP)
      return strip === null ? null : strip.querySelector(STRIP_TABS)
    }

    /** Wheel delta in pixels: lines and pages are converted against the strip width. */
    function wheelPixels(event, viewport) {
      const delta = typeof event.deltaY === 'number' ? event.deltaY : 0
      if (event.deltaMode === 1) return delta * 16
      if (event.deltaMode === 2) return delta * Math.max(1, viewport)
      return delta
    }

    function onWheel(event) {
      if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return
      const tabs = stripTabsFor(event.target)
      if (tabs === null) return
      const max = tabs.scrollWidth - tabs.clientWidth
      if (!(max > 1)) return
      const delta = wheelPixels(event, tabs.clientWidth)
      if (delta === 0) return
      const next = Math.min(max, Math.max(0, tabs.scrollLeft + delta))
      if (next === tabs.scrollLeft) return
      tabs.scrollLeft = next
      event.preventDefault()
    }

    function attach() {
      window.addEventListener('pointerdown', onDown, true)
      window.addEventListener('pointermove', onMove, true)
      window.addEventListener('pointerup', onUp, true)
      window.addEventListener('pointercancel', onCancel, true)
      window.addEventListener('wheel', onWheel, { capture: true, passive: false })
    }
    function detach() {
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('pointerup', onUp, true)
      window.removeEventListener('pointercancel', onCancel, true)
      window.removeEventListener('wheel', onWheel, { capture: true })
      reset()
    }

    return {
      name: 'dsh-tab-tearoff',
      inject: ['sidebarRight'],
      apply(ctx) {
        try { api = ctx.sidebarRight } catch (error) { api = undefined }
        if (api === undefined) {
          try {
            ctx.inject(['sidebarRight'], (scope) => {
              api = scope.sidebarRight || (typeof scope.get === 'function' ? scope.get('sidebarRight') : undefined)
            })
          } catch (error) { /* native behavior remains */ }
        }
        attach()
        try {
          ctx.effect(() => () => { detach() })
        } catch (error) { /* no effect scope: listeners stay for this page lifetime */ }
      },
      __test: { bigRect, inSurface, wheelPixels },
    }
  },
})
