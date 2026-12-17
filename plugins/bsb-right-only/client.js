/**
 * dsh-bsb-right-only —— 把 dsh-better-sidebar 的底部工作台并入 DSH 原生右侧栏。
 *
 * 做两件事：
 * 1) 用样式隐藏底部的「底部面板」开关（header 里的方框带底线图标）与底部面板本身，
 *    并把底部面板对会话列的布局挤压（--dsh-sidebar-height）清零；
 * 2) 把底部面板里已经打开的页签迁移到 DSH 原生右侧栏（dsh-better-sidebar 的其余页签
 *    本来就已注册到原生右侧栏），迁完关闭底部页签。terminal-bottom 迁成原生终端页签。
 *    非当前会话的页签先记进「待迁移队列」（localStorage），等切到该会话时再落到右侧栏，
 *    避免页面刷新丢掉排队中的打开请求。
 *
 * 不改 dsh-better-sidebar 源码，卸载本插件即恢复原样。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-bsb-right-only',
  factory(require) {
    const STYLE_ID = 'dsh-bsb-right-only-style'
    const CSS = [
      '[data-dsh-bottom-toggle], [data-dsh-bottom-panel] { display: none !important; }',
      ':root { --dsh-sidebar-height: 0px !important; }',
      '#root [data-dsh-center-col] { margin-bottom: 0px !important; }',
    ].join('\n')
    const BSB_STATE_PREFIX = 'dsh-sidebar:v1:'
    const PENDING_KEY = 'dsh-bsb-right-only:pending:v1'
    const OLD_MARK_PREFIX = 'dsh-bsb-right-only:migrated:'

    function installStyle() {
      const old = document.getElementById(STYLE_ID)
      if (old !== null) old.remove()
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = CSS
      ;(document.head || document.documentElement).appendChild(style)
      return function () {
        try { style.remove() } catch (_) { /* 忽略 */ }
      }
    }

    /** 收集底部工作台 split 树里所有 leaf 的页签。 */
    function allTabsOf(node, out) {
      if (node === null || typeof node !== 'object') return
      if (node.kind === 'leaf' && Array.isArray(node.tabs)) {
        for (const tab of node.tabs) {
          if (tab !== null && typeof tab === 'object' && typeof tab.id === 'string' && typeof tab.type === 'string') {
            out.push(tab)
          }
        }
      }
      if (Array.isArray(node.children)) {
        for (const child of node.children) allTabsOf(child, out)
      }
    }

    function readJson(key, fallback) {
      try {
        const raw = window.localStorage.getItem(key)
        return raw === null ? fallback : JSON.parse(raw)
      } catch (_) {
        return fallback
      }
    }

    function writeJson(key, value) {
      try { window.localStorage.setItem(key, JSON.stringify(value)) } catch (_) { /* 忽略 */ }
    }

    function readPending() {
      const value = readJson(PENDING_KEY, {})
      return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
    }

    function writePending(value) {
      writeJson(PENDING_KEY, value)
    }

    function liveSessionIds(ctx) {
      try {
        const sessions = ctx.get('sessions')
        const snap = sessions && sessions.list && sessions.list.getSnapshot
          ? sessions.list.getSnapshot()
          : undefined
        const byId = snap && snap.byId ? Object.keys(snap.byId) : []
        return byId.length > 0 ? new Set(byId) : undefined
      } catch (_) {
        return undefined
      }
    }

    return {
      name: 'dsh-bsb-right-only',
      inject: ['slots'],
      apply(ctx) {
        // 1) 隐藏底部面板及其开关，并清零布局挤压。
        try {
          ctx.effect(installStyle, 'bsb-right-only: hide bottom panel')
        } catch (_) { installStyle() }

        // 2) 迁移底部页签。
        try {
          ctx.inject(['betterSidebar'], function (scope) {
            const service = scope.betterSidebar
            let stopped = false

            function activeSessionId() {
              try {
                const snap = service.getSnapshot()
                return snap && snap.sessionId
              } catch (_) {
                return undefined
              }
            }

            function seedOfTab(tab, type) {
              const seed = { type: type || tab.type }
              if (tab.title !== undefined) seed.title = tab.title
              if (tab.path !== undefined) seed.path = tab.path
              if (tab.url !== undefined) seed.url = tab.url
              if (tab.meta !== undefined) seed.meta = tab.meta
              return seed
            }

            function addPending(sessionId, seed) {
              const all = readPending()
              const list = Array.isArray(all[sessionId]) ? all[sessionId] : []
              const sig = JSON.stringify(seed)
              const exists = list.some(function (item) { return JSON.stringify(item) === sig })
              if (!exists) list.push(seed)
              all[sessionId] = list
              writePending(all)
            }

            /** 切到某会话时，把排队中的底部页签真正打开到原生右侧栏。 */
            function processPending(sessionId) {
              const all = readPending()
              const list = all[sessionId]
              if (!Array.isArray(list) || list.length === 0) return
              const right = ctx.get('sidebarRight')
              if (!right) return
              const remaining = []
              for (const seed of list) {
                if (seed === null || typeof seed !== 'object' || typeof seed.type !== 'string') continue
                try {
                  if (seed.type === 'terminal-bottom' || seed.type === 'terminal') {
                    if (typeof right.openTab === 'function') right.openTab('terminal', {})
                  } else {
                    service.openTab(seed, { sessionId })
                  }
                } catch (error) {
                  console.warn('[bsb-right-only] pending open failed', seed.type, error)
                  remaining.push(seed)
                }
              }
              if (remaining.length > 0) all[sessionId] = remaining
              else delete all[sessionId]
              writePending(all)
            }

            function migrateTab(sessionId, tab, isActive) {
              const type = tab.type
              if (type === 'diff') {
                try { service.closeTab(tab.id, { sessionId }) } catch (_) { /* 忽略 */ }
                return
              }
              const right = ctx.get('sidebarRight')
              if (!right) return

              if (type === 'terminal-bottom') {
                if (isActive) {
                  try {
                    if (typeof right.openTab === 'function') right.openTab('terminal', {})
                    service.closeTab(tab.id, { sessionId })
                  } catch (error) {
                    console.warn('[bsb-right-only] terminal migrate failed', error)
                  }
                } else {
                  addPending(sessionId, { type: 'terminal-bottom' })
                  try { service.closeTab(tab.id, { sessionId }) } catch (_) { /* 忽略 */ }
                }
                return
              }

              let enabled = true
              try { enabled = service.isTabEnabled(type) } catch (_) { enabled = true }
              const descriptor = (() => {
                try { return service.getTab(type) } catch (_) { return undefined }
              })()
              if (!enabled || descriptor === undefined || descriptor.bottomOnly === true) return

              const seed = seedOfTab(tab, type)
              if (isActive) {
                try {
                  service.openTab(seed, { sessionId })
                  service.closeTab(tab.id, { sessionId })
                } catch (error) {
                  console.warn('[bsb-right-only] tab migrate failed', type, error)
                }
              } else {
                addPending(sessionId, seed)
                try { service.closeTab(tab.id, { sessionId }) } catch (_) { /* 忽略 */ }
              }
            }

            function migrateSessionTabs(sessionId, bottomSplits) {
              if (typeof sessionId !== 'string' || sessionId === '') return
              const tabs = []
              allTabsOf(bottomSplits, tabs)
              if (tabs.length === 0) return
              const isActive = activeSessionId() === sessionId
              for (const tab of tabs) migrateTab(sessionId, tab, isActive)
            }

            function syncActive() {
              if (stopped) return
              try {
                const snap = service.getSnapshot()
                if (snap && snap.state && typeof snap.sessionId === 'string') {
                  migrateSessionTabs(snap.sessionId, snap.state.bottomSplits)
                  processPending(snap.sessionId)
                }
              } catch (error) {
                console.warn('[bsb-right-only] sync active failed', error)
              }
            }

            /** 兼容旧版迁移标记：把标记里的页签转成待迁移队列，避免刷新丢页签。 */
            function reconcileOldMarkers() {
              try {
                for (const key of Object.keys(window.localStorage)) {
                  if (!key.startsWith(OLD_MARK_PREFIX)) continue
                  const sessionId = key.slice(OLD_MARK_PREFIX.length)
                  const list = readJson(key, [])
                  if (Array.isArray(list)) {
                    for (const sig of list) {
                      if (typeof sig !== 'string') continue
                      const parts = sig.split('|')
                      const type = parts[0]
                      if (typeof type !== 'string' || type === '' || type === 'diff') continue
                      const seed = { type }
                      if (parts[2]) seed.path = parts[2]
                      if (type === 'terminal-bottom') seed.type = 'terminal-bottom'
                      addPending(sessionId, seed)
                    }
                  }
                  try { window.localStorage.removeItem(key) } catch (_) { /* 忽略 */ }
                }
              } catch (_) { /* 忽略 */ }
            }

            function scanPersisted() {
              if (stopped) return
              try {
                const live = liveSessionIds(ctx)
                const active = activeSessionId()
                for (const key of Object.keys(window.localStorage)) {
                  if (!key.startsWith(BSB_STATE_PREFIX)) continue
                  const sessionId = key.slice(BSB_STATE_PREFIX.length)
                  if (live !== undefined && !live.has(sessionId)) continue
                  if (sessionId === active) continue // 当前会话走 syncActive
                  const state = readJson(key, undefined)
                  if (state === null || typeof state !== 'object') continue
                  migrateSessionTabs(sessionId, state.bottomSplits)
                }
              } catch (error) {
                console.warn('[bsb-right-only] scan persisted failed', error)
              }
            }

            // 先把旧标记转成待迁移队列，再处理当前会话与其它会话。
            reconcileOldMarkers()
            syncActive()
            scanPersisted()
            try {
              scope.effect(function () {
                const off1 = service.subscribeState(syncActive)
                const off2 = typeof service.subscribe === 'function' ? service.subscribe(syncActive) : null
                return function () {
                  stopped = true
                  try { off1() } catch (_) { /* 忽略 */ }
                  try { if (off2) off2() } catch (_) { /* 忽略 */ }
                }
              }, 'bsb-right-only: migrate bottom tabs')
            } catch (_) {
              stopped = true
            }
            // 注册可能晚于服务注入（builtins 在 effect 后注册），补两次延迟扫描。
            try {
              const t1 = setTimeout(function () { reconcileOldMarkers(); syncActive(); scanPersisted() }, 400)
              const t2 = setTimeout(function () { reconcileOldMarkers(); syncActive(); scanPersisted() }, 1500)
              scope.effect(function () {
                return function () {
                  clearTimeout(t1)
                  clearTimeout(t2)
                }
              }, 'bsb-right-only: delayed migration retries')
            } catch (_) { /* 忽略 */ }
          })
        } catch (error) {
          console.warn('[bsb-right-only] inject betterSidebar failed', error)
        }
      },
    }
  },
})
