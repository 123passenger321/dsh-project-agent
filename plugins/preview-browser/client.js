/**
 * 预览浏览器模式（dsh-preview-browser）—— 浏览器半边。
 *
 * 给 DSH 文档预览加三件事：
 * 1) 全屏：浮动预览窗口和右侧栏预览页都能一键铺满窗口（Esc 退出）；
 * 2) 缩放：Ctrl+滚轮 / Ctrl+加号减号0 缩放当前预览内容（50%–300%）；
 * 3) 底部页面栏：注册进 shell.bottom，列出当前会话所有已打开的预览页，点击切换、×关闭，
 *    并带缩放与全屏快捷按钮。
 *
 * 不改 DSH 源码：只用公开插槽 + dockkit 的 data-* 属性 + 一份自己的样式。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-preview-browser',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const ID = '@local/dsh-preview-browser'
    const NS = 'previewBrowser'
    const STYLE_ID = 'dsh-preview-browser-style'
    const ZOOM_STORE_KEY = 'dsh-preview-browser:zoom:v1'
    const FS_ATTR = 'data-dsh-preview-fs'
    const FS_BTN_ATTR = 'data-dsh-preview-fs-btn'
    const ZOOM_MIN = 0.5
    const ZOOM_MAX = 3
    const ZOOM_STEP = 0.1
    const BAR_HEIGHT = 34
    const PREVIEW_KIND = 'text'
    const FILE_PREFIX = 'dsh-resource://file/'
    const SEP = String.fromCharCode(0)

    const zh = {
      'bar.label': '预览页',
      'bar.float': '浮动窗口',
      'bar.close': '关闭此预览页',
      'bar.zoomIn': '放大预览 (Ctrl + / Ctrl+滚轮)',
      'bar.zoomOut': '缩小预览 (Ctrl - / Ctrl+滚轮)',
      'bar.zoomReset': '恢复 100% (Ctrl 0)',
      'bar.nativeZoom': '此页使用自带缩放 (Ctrl+滚轮)',
      'bar.fullscreen': '全屏显示',
      'bar.exitFullscreen': '退出全屏 (Esc)',
      'action.fullscreen': '全屏显示',
      'action.exitFullscreen': '退出全屏 (Esc)',
    }
    const en = {
      'bar.label': 'Previews',
      'bar.float': 'Floating window',
      'bar.close': 'Close preview',
      'bar.zoomIn': 'Zoom in (Ctrl + / Ctrl+wheel)',
      'bar.zoomOut': 'Zoom out (Ctrl - / Ctrl+wheel)',
      'bar.zoomReset': 'Reset to 100% (Ctrl 0)',
      'bar.nativeZoom': 'This page uses its built-in zoom (Ctrl+wheel)',
      'bar.fullscreen': 'Fullscreen',
      'bar.exitFullscreen': 'Exit fullscreen (Esc)',
      'action.fullscreen': 'Fullscreen',
      'action.exitFullscreen': 'Exit fullscreen (Esc)',
    }

    const ICON_EXPAND = `<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 6V3.2C2 2.54 2.54 2 3.2 2H6"/><path d="M10 2h2.8c.66 0 1.2.54 1.2 1.2V6"/><path d="M14 10v2.8c0 .66-.54 1.2-1.2 1.2H10"/><path d="M6 14H3.2C2.54 14 2 13.46 2 12.8V10"/></svg>`
    const ICON_SHRINK = `<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 2v2.6c0 .77-.63 1.4-1.4 1.4H2"/><path d="M10 2v2.6c0 .77.63 1.4 1.4 1.4H14"/><path d="M14 10h-2.6c-.77 0-1.4.63-1.4 1.4V14"/><path d="M2 10h2.6c.77 0 1.4.63 1.4 1.4V14"/></svg>`

    const CSS = [
      '[data-dsh-preview-fs-btn], .dsh-preview-icon-btn { display: inline-flex; flex: none; align-items: center; justify-content: center; width: 28px; height: 28px; padding: 6px; color: var(--dsw-alias-label-secondary); line-height: 1; background: transparent; border: none; border-radius: var(--dsw-radius-sm); cursor: pointer; }',
      '[data-dsh-preview-fs-btn] svg, .dsh-preview-icon-btn svg { width: 15px; height: 15px; }',
      '@media (hover: hover) { [data-dsh-preview-fs-btn]:hover, .dsh-preview-icon-btn:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); } }',
      '[data-dockkit-float][data-dsh-preview-fs] { position: fixed !important; left: var(--dsh-windows-sidebar-width, 0px) !important; top: var(--dsh-windows-titlebar-height, var(--dsh-frame-top-clearance, 0px)) !important; width: calc(100vw - var(--dsh-windows-sidebar-width, 0px)) !important; height: calc(100dvh - var(--dsh-windows-titlebar-height, var(--dsh-frame-top-clearance, 0px)) - var(--dsh-preview-bar-height, 0px)) !important; max-width: none !important; max-height: none !important; z-index: 65 !important; border-radius: 0 !important; box-shadow: none !important; }',
      '[data-dockkit-host=float]:has([data-dsh-preview-fs]) { z-index: 65 !important; }',
      '[data-dockkit-float][data-dsh-preview-fs] [data-dockkit-float-resize] { display: none !important; }',
      '[data-dockkit-float][data-dsh-preview-fs] > [data-dockkit-float-grip] { cursor: default; }',
      '.dsh-preview-bar { display: flex; align-items: center; gap: 8px; box-sizing: border-box; height: 34px; min-height: 34px; padding: 0 8px 0 10px; background: var(--dsw-alias-bg-base); border-top: 0.5px solid var(--dsw-alias-border-l3); color: var(--dsw-alias-label-secondary); font-family: var(--dsw-font-family, system-ui, sans-serif); font-size: 12px; line-height: 1; user-select: none; }',
      '.dsh-preview-bar-label { display: inline-flex; align-items: center; gap: 6px; flex: none; padding-right: 4px; color: var(--dsw-alias-label-secondary); }',
      '.dsh-preview-bar-count { display: inline-flex; align-items: center; justify-content: center; min-width: 16px; height: 16px; padding: 0 4px; border-radius: 999px; background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); font-size: 10px; }',
      '.dsh-preview-bar-tabs { display: flex; align-items: center; gap: 4px; flex: 1 1 auto; min-width: 0; overflow-x: auto; overflow-y: hidden; padding: 2px; scrollbar-width: none; }',
      '.dsh-preview-bar-tabs::-webkit-scrollbar { display: none; }',
      '.dsh-preview-chip { display: inline-flex; align-items: center; gap: 6px; flex: 0 0 auto; height: 26px; max-width: 190px; padding: 0 4px 0 8px; border-radius: 8px; color: var(--dsw-alias-label-secondary); background: transparent; cursor: pointer; outline: none; }',
      '.dsh-preview-chip:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }',
      '.dsh-preview-chip:focus-visible { box-shadow: inset 0 0 0 1px var(--dsw-alias-border-l2); }',
      '.dsh-preview-chip.is-active { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-markdown-tag); }',
      '.dsh-preview-chip-title { min-width: 0; overflow: hidden; font-size: 12px; white-space: nowrap; text-overflow: ellipsis; }',
      '.dsh-preview-chip-badge { flex: none; font-size: 11px; color: var(--dsw-alias-label-tertiary); }',
      '.dsh-preview-chip-close { display: inline-flex; align-items: center; justify-content: center; flex: none; width: 24px; height: 24px; padding: 6px; border: none; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer; }',
      '.dsh-preview-chip-close:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); }',
      '.dsh-preview-chip-close svg { width: 12px; height: 12px; }',
      '.dsh-preview-fileglyph { display: inline-flex; align-items: center; justify-content: center; flex: none; min-width: 22px; height: 17px; padding: 0 4px; border-radius: 4px; background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); font-size: 10px; font-weight: 700; letter-spacing: 0.02em; }',
      '.dsh-preview-bar-note { display: inline-flex; align-items: center; height: 26px; padding: 0 8px; color: var(--dsw-alias-label-tertiary); font-size: 11px; white-space: nowrap; }',
      '.dsh-preview-bar-controls { display: flex; align-items: center; gap: 2px; flex: none; }',
      '.dsh-preview-bar-btn, .dsh-preview-bar-zoom { display: inline-flex; align-items: center; justify-content: center; height: 26px; min-width: 26px; padding: 0 5px; border: none; border-radius: 7px; background: transparent; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1; cursor: pointer; }',
      '.dsh-preview-bar-btn svg { width: 14px; height: 14px; }',
      '.dsh-preview-bar-btn:hover:not(:disabled), .dsh-preview-bar-zoom:hover:not(:disabled) { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); }',
      '.dsh-preview-bar-btn:disabled, .dsh-preview-bar-zoom:disabled { opacity: 0.4; cursor: default; }',
      '.dsh-preview-bar-btn.is-active { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); }',
      '.dsh-preview-bar-zoom { min-width: 44px; font-variant-numeric: tabular-nums; }',
      '.dsh-preview-bar-sep { width: 1px; height: 16px; margin: 0 3px; background: var(--dsw-alias-border-l3); }',
    ].join(String.fromCharCode(10))

    function clampZoom(value) {
      const n = Number(value)
      if (!Number.isFinite(n)) return 1
      return Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, n)) * 10) / 10
    }
    function stepZoom(value, delta) {
      const n = Number(value)
      return clampZoom((Number.isFinite(n) ? n : 1) + Number(delta || 0))
    }
    function isPreviewRecord(record) {
      return !!record && record.kind === PREVIEW_KIND && typeof record.contentId === 'string' && record.contentId.indexOf(FILE_PREFIX) === 0
    }
    function basenameOf(contentId) {
      const s = String(contentId || '')
      const i = s.lastIndexOf('/')
      const raw = i >= 0 ? s.slice(i + 1) : s
      const clean = raw.split('?')[0].split('#')[0]
      try { return decodeURIComponent(clean) || clean || raw } catch (_) { return clean || raw }
    }
    function fileLabel(title) {
      const name = String(title || '')
      const dot = name.lastIndexOf('.')
      const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
      if (ext === 'md' || ext === 'markdown') return 'MD'
      if (ext === 'pdf') return 'PDF'
      if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif'].indexOf(ext) >= 0) return 'IMG'
      if (['doc', 'docx', 'rtf'].indexOf(ext) >= 0) return 'DOC'
      if (['xls', 'xlsx', 'csv', 'tsv'].indexOf(ext) >= 0) return 'XLS'
      if (['ppt', 'pptx'].indexOf(ext) >= 0) return 'PPT'
      if (['html', 'htm', 'xml'].indexOf(ext) >= 0) return 'WEB'
      if (['json', 'yaml', 'yml', 'toml', 'ini'].indexOf(ext) >= 0) return 'CFG'
      if (['txt', 'log'].indexOf(ext) >= 0) return 'TXT'
      if (['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'cs', 'java', 'c', 'cpp', 'h', 'go', 'rs', 'sh', 'ps1', 'sql', 'css'].indexOf(ext) >= 0) return 'CODE'
      return 'FILE'
    }
    function qsa(selector, root) {
      try { return Array.prototype.slice.call((root || document).querySelectorAll(selector)) } catch (_) { return [] }
    }

    function FsIcon(props) {
      const exit = !!(props && props.exit)
      const paths = exit
        ? ['M6 2v2.6c0 .77-.63 1.4-1.4 1.4H2', 'M10 2v2.6c0 .77.63 1.4 1.4 1.4H14', 'M14 10h-2.6c-.77 0-1.4.63-1.4 1.4V14', 'M2 10h2.6c.77 0 1.4.63 1.4 1.4V14']
        : ['M2 6V3.2C2 2.54 2.54 2 3.2 2H6', 'M10 2h2.8c.66 0 1.2.54 1.2 1.2V6', 'M14 10v2.8c0 .66-.54 1.2-1.2 1.2H10', 'M6 14H3.2C2.54 14 2 13.46 2 12.8V10']
      return h('svg', { viewBox: '0 0 16 16', width: 15, height: 15, fill: 'none', stroke: 'currentColor', strokeWidth: 1.35, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        paths.map(function (d, i) { return h('path', { key: i, d: d }) }))
    }
    function CloseIcon() {
      return h('svg', { viewBox: '0 0 16 16', width: 12, height: 12, fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', 'aria-hidden': true },
        h('path', { d: 'M4 4l8 8M12 4l-8 8' }))
    }
    function BarGlyph() {
      return h('svg', { viewBox: '0 0 16 16', width: 13, height: 13, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('rect', { x: 1.8, y: 2.5, width: 12.4, height: 11, rx: 2 }),
        h('path', { d: 'M1.8 6h12.4' }),
        h('path', { d: 'M4.2 11h2.4M8.4 11h3.4' }))
    }
    function FileGlyph(props) {
      return h('span', { className: 'dsh-preview-fileglyph', 'aria-hidden': true }, fileLabel(props && props.name))
    }

    function createController(ctx, t) {
      const sb = ctx.sidebarRight
      const listeners = new Set()
      const zoomMap = new Map()
      const fullscreenTabs = new Set()
      let lastPreviewTabId = ''
      let processRaf = 0
      let stopped = false
      let observer = null

      try {
        const raw = window.localStorage.getItem(ZOOM_STORE_KEY)
        if (raw) {
          const obj = JSON.parse(raw)
          if (obj && typeof obj === 'object') {
            for (const k of Object.keys(obj)) {
              const v = Number(obj[k])
              if (Number.isFinite(v)) zoomMap.set(k, clampZoom(v))
            }
          }
        }
      } catch (_) { /* 本地存储不可用就只在内存里记 */ }

      function saveZoom() {
        try {
          const obj = {}
          for (const pair of zoomMap.entries()) obj[pair[0]] = pair[1]
          window.localStorage.setItem(ZOOM_STORE_KEY, JSON.stringify(obj))
        } catch (_) { /* ignore */ }
      }
      function subscribe(fn) {
        listeners.add(fn)
        return function () { listeners.delete(fn) }
      }
      function emit() {
        for (const fn of Array.from(listeners)) { try { fn() } catch (_) { /* ignore */ } }
      }
      function zoomKey(sessionId, tabId) { return String(sessionId || '') + SEP + String(tabId || '') }
      function getZoom(sessionId, tabId) {
        const v = zoomMap.get(zoomKey(sessionId, tabId))
        return v === undefined ? 1 : v
      }

      function mountedSessionId() {
        try {
          const m = sb && sb.mounted
          const v = m && typeof m.getSnapshot === 'function' ? m.getSnapshot() : m
          return typeof v === 'string' ? v : ''
        } catch (_) { return '' }
      }
      function panelForSession(sessionId) {
        if (!sessionId) return document
        for (const p of qsa('[data-sidebar-right-panel]')) {
          if (p.getAttribute('data-sidebar-right-session') === sessionId) return p
        }
        return document
      }
      function sessionIdOfEl(el) {
        if (el && el.closest) {
          const panel = el.closest('[data-sidebar-right-panel]')
          if (panel) {
            const sid = panel.getAttribute('data-sidebar-right-session')
            if (sid) return sid
          }
        }
        return mountedSessionId()
      }
      function floatTabId(floatEl) {
        if (!floatEl) return ''
        const c = floatEl.getAttribute('data-dockkit-content')
        if (c) return c
        for (const el of qsa('[data-sidebar-right-tab]', floatEl)) {
          const id = el.getAttribute('data-sidebar-right-tab')
          if (id) return id
        }
        return ''
      }
      function floatOfTab(tabId, scope) {
        if (!tabId) return null
        const root = scope || panelForSession(mountedSessionId())
        for (const f of qsa('[data-dockkit-float]', root)) {
          if (f.getAttribute('data-dockkit-content') === tabId || floatTabId(f) === tabId) return f
        }
        return null
      }
      function tabIdOfContent(content) {
        if (!content || !content.closest) return ''
        const holder = content.closest('[data-sidebar-right-tab]')
        if (holder) {
          const id = holder.getAttribute('data-sidebar-right-tab')
          if (id) return id
        }
        const sec = content.closest('[data-dockkit-content]')
        return sec ? (sec.getAttribute('data-dockkit-content') || '') : ''
      }
      function tabIdOfElement(el) {
        if (!el || !el.closest) return ''
        const content = el.closest('[data-textpreview-content]')
        if (content) return tabIdOfContent(content)
        const holder = el.closest('[data-sidebar-right-tab]')
        if (holder) return holder.getAttribute('data-sidebar-right-tab') || ''
        const f = el.closest('[data-dockkit-float]')
        if (f) return floatTabId(f)
        return ''
      }
      function previewContentOfTab(tabId) {
        for (const content of qsa('[data-textpreview-content]')) {
          if (tabIdOfContent(content) === tabId) return content
        }
        return null
      }
      function isSbFullscreen() {
        try { return !!(sb && typeof sb.isFullscreen === 'function' && sb.isFullscreen()) } catch (_) { return false }
      }
      function fsFloatEl(scope) {
        const root = scope || document
        const list = qsa('[data-dockkit-float][' + FS_ATTR + ']', root)
        return list.length > 0 ? list[list.length - 1] : null
      }
      function fullscreenFloatTabId() {
        const f = fsFloatEl(panelForSession(mountedSessionId()))
        return f ? floatTabId(f) : ''
      }
      function anyFullscreen() {
        if (fsFloatEl(panelForSession(mountedSessionId()))) return true
        return isSbFullscreen()
      }
      function isNativeZoomTab(tabId) {
        if (!tabId) return false
        const content = previewContentOfTab(tabId)
        return !!(content && content.querySelector('[data-document-zoom-frame]'))
      }
      function isTabFullscreen(tabId) {
        if (!tabId) return false
        const f = floatOfTab(tabId)
        if (f) return f.hasAttribute(FS_ATTR)
        return isSbFullscreen()
      }

      function updateFloatButton(floatEl) {
        if (!floatEl) return
        const header = floatEl.querySelector('[data-dockkit-float-grip]')
        if (!header) return
        const btn = header.querySelector('[' + FS_BTN_ATTR + ']')
        if (!btn) return
        const fs = floatEl.hasAttribute(FS_ATTR)
        const state = fs ? '1' : '0'
        if (btn.getAttribute('data-fs-state') === state) return
        btn.setAttribute('data-fs-state', state)
        const label = fs ? t('action.exitFullscreen') : t('action.fullscreen')
        btn.title = label
        btn.setAttribute('aria-label', label)
        btn.innerHTML = fs ? ICON_SHRINK : ICON_EXPAND
      }
      function toggleFloatFullscreen(floatEl, force) {
        if (!floatEl) return
        const tabId = floatTabId(floatEl)
        const next = force === undefined ? !floatEl.hasAttribute(FS_ATTR) : !!force
        if (next) {
          if (isSbFullscreen()) { try { if (typeof sb.exitFullscreen === 'function') sb.exitFullscreen() } catch (_) { /* ignore */ } }
          floatEl.setAttribute(FS_ATTR, '')
          if (tabId) fullscreenTabs.add(tabId)
        } else {
          floatEl.removeAttribute(FS_ATTR)
          if (tabId) fullscreenTabs.delete(tabId)
        }
        updateFloatButton(floatEl)
        emit()
      }
      function syncFloatFullscreen() {
        const floats = qsa('[data-dockkit-float]')
        for (const f of floats) {
          const tid = floatTabId(f)
          if (!tid) continue
          if (fullscreenTabs.has(tid)) {
            if (!f.hasAttribute(FS_ATTR)) f.setAttribute(FS_ATTR, '')
          } else if (f.hasAttribute(FS_ATTR)) {
            f.removeAttribute(FS_ATTR)
          }
          updateFloatButton(f)
        }
        if (fullscreenTabs.size > 0) {
          const alive = new Set()
          for (const f of floats) { const tid = floatTabId(f); if (tid) alive.add(tid) }
          for (const tid of Array.from(fullscreenTabs)) { if (!alive.has(tid)) fullscreenTabs.delete(tid) }
        }
      }
      function ensureFloatButtons() {
        for (const f of qsa('[data-dockkit-float]')) {
          const header = f.querySelector('[data-dockkit-float-grip]')
          if (!header) continue
          let btn = header.querySelector('[' + FS_BTN_ATTR + ']')
          if (!btn) {
            btn = document.createElement('button')
            btn.type = 'button'
            btn.setAttribute(FS_BTN_ATTR, '')
            btn.className = 'dsh-preview-fs-btn'
            btn.addEventListener('pointerdown', function (e) { e.stopPropagation() })
            btn.addEventListener('click', function (e) {
              e.stopPropagation()
              e.preventDefault()
              const now = Date.now()
              if (now - (btn.__dshLastClick || 0) < 350) return
              btn.__dshLastClick = now
              const currentFloat = btn.closest('[data-dockkit-float]')
              if (currentFloat) toggleFloatFullscreen(currentFloat)
            })
            const dockBtn = header.querySelector('[data-dockkit-float-dock]')
            if (dockBtn && dockBtn.parentNode === header) header.insertBefore(btn, dockBtn)
            else header.appendChild(btn)
          }
          updateFloatButton(f)
        }
      }
      function applyZoomToContent(content, z) {
        if (!content || !content.style) return
        if (Math.abs(z - 1) < 0.001) content.style.removeProperty('zoom')
        else content.style.setProperty('zoom', String(z))
      }
      function applyAllZooms() {
        for (const content of qsa('[data-textpreview-content]')) {
          const tid = tabIdOfContent(content)
          if (!tid) continue
          const sid = sessionIdOfEl(content)
          applyZoomToContent(content, getZoom(sid, tid))
        }
      }
      function setZoom(sessionId, tabId, next) {
        if (!tabId) return
        const z = clampZoom(next)
        if (getZoom(sessionId, tabId) === z) return
        zoomMap.set(zoomKey(sessionId, tabId), z)
        saveZoom()
        for (const content of qsa('[data-textpreview-content]')) {
          if (tabIdOfContent(content) !== tabId) continue
          const sid = sessionIdOfEl(content)
          if (sessionId && sid && sid !== sessionId) continue
          applyZoomToContent(content, z)
        }
        lastPreviewTabId = tabId
        emit()
      }

      function domOrder() {
        const map = new Map()
        let i = 0
        for (const el of qsa('[data-dockkit-tab]')) {
          const id = el.getAttribute('data-dockkit-tab')
          if (id && !map.has(id)) map.set(id, i++)
        }
        for (const f of qsa('[data-dockkit-float]')) {
          const id = floatTabId(f)
          if (id && !map.has(id)) map.set(id, 1000 + i++)
        }
        return map
      }
      function domPreviewRecords(sessionId) {
        const out = []
        const seen = new Set()
        for (const content of qsa('[data-textpreview-content]')) {
          if (sessionId && sessionIdOfEl(content) !== sessionId) continue
          const holder = content.closest('[data-sidebar-right-tab]')
          const id = holder ? (holder.getAttribute('data-sidebar-right-tab') || '') : ''
          if (!id || seen.has(id)) continue
          const frame = content.closest('[data-textpreview-url]')
          const url = frame ? (frame.getAttribute('data-textpreview-url') || '') : ''
          seen.add(id)
          out.push({ id: id, kind: PREVIEW_KIND, contentId: url, title: basenameOf(url) })
        }
        return out
      }
      function collectPreviewTabs() {
        const sessionId = mountedSessionId()
        if (!sessionId) return []
        let records = []
        try {
          if (sb && typeof sb.tabsIn === 'function') records = sb.tabsIn(sessionId) || []
        } catch (_) { records = [] }
        if (!records || records.length === 0) {
          try {
            const inv = sb && sb.openTabs && typeof sb.openTabs.getSnapshot === 'function' ? sb.openTabs.getSnapshot() : []
            if (Array.isArray(inv) && inv.length > 0) {
              records = inv.filter(function (item) { return item && item.sessionId === sessionId }).map(function (item) {
                return { id: item.tabId, kind: item.kind, contentId: item.contentId, title: basenameOf(item.contentId) }
              })
            }
          } catch (_) { /* ignore */ }
        }
        if (!records || records.length === 0) records = domPreviewRecords(sessionId)
        const order = domOrder()
        const out = []
        const seen = new Set()
        for (const record of records) {
          if (!record || !record.id || seen.has(record.id) || !isPreviewRecord(record)) continue
          seen.add(record.id)
          out.push({ id: record.id, kind: record.kind, contentId: record.contentId, title: record.title || basenameOf(record.contentId) })
        }
        out.sort(function (a, b) {
          const oa = order.has(a.id) ? order.get(a.id) : 500
          const ob = order.has(b.id) ? order.get(b.id) : 500
          return oa - ob
        })
        return out
      }
      function focusedPreviewId() {
        try {
          const rec = sb && typeof sb.active === 'function' ? sb.active() : undefined
          if (rec && typeof rec.id === 'string' && isPreviewRecord(rec)) return rec.id
        } catch (_) { /* ignore */ }
        const scope = panelForSession(mountedSessionId())
        for (const f of qsa('[data-dockkit-float][data-dockkit-float-active]', scope)) {
          const id = floatTabId(f)
          if (id) return id
        }
        return ''
      }
      function targetTabId(tabs) {
        if (!tabs || tabs.length === 0) return ''
        const has = function (id) { return !!id && tabs.some(function (item) { return item.id === id }) }
        const ff = fullscreenFloatTabId()
        if (has(ff)) return ff
        const active = focusedPreviewId()
        if (has(active)) return active
        if (has(lastPreviewTabId)) return lastPreviewTabId
        return tabs[0].id
      }
      function barState() {
        const records = collectPreviewTabs()
        const tabs = records.map(function (r) {
          return { id: r.id, title: r.title, contentId: r.contentId, floating: !!floatOfTab(r.id) }
        })
        const target = targetTabId(tabs)
        const sessionId = mountedSessionId()
        const zoom = target ? getZoom(sessionId, target) : 1
        const fullscreen = target ? isTabFullscreen(target) : false
        const nativeZoom = target ? isNativeZoomTab(target) : false
        return { tabs: tabs, activeId: target, targetTab: target, zoom: zoom, fullscreen: fullscreen, nativeZoom: nativeZoom }
      }
      function isPreviewTabId(tabId) {
        if (!tabId) return false
        return collectPreviewTabs().some(function (item) { return item.id === tabId })
      }
      function activateTab(tabId) {
        if (!tabId) return
        lastPreviewTabId = tabId
        const scope = panelForSession(mountedSessionId())
        const fsFloats = qsa('[data-dockkit-float][' + FS_ATTR + ']', scope)
        const wasFloatFs = fsFloats.length > 0
        const wasDockFs = isSbFullscreen()
        const targetFloat = floatOfTab(tabId)
        if (wasFloatFs) {
          for (const f of qsa('[data-dockkit-float][' + FS_ATTR + ']')) { f.removeAttribute(FS_ATTR); updateFloatButton(f) }
          fullscreenTabs.clear()
        }
        if (wasDockFs && targetFloat) {
          try { if (typeof sb.exitFullscreen === 'function') sb.exitFullscreen() } catch (_) { /* ignore */ }
        }
        if (!targetFloat) {
          try {
            if (typeof sb.isExpanded === 'function' && !sb.isExpanded() && typeof sb.toggleExpanded === 'function') sb.toggleExpanded()
          } catch (_) { /* ignore */ }
        }
        try { if (typeof sb.focus === 'function') sb.focus(tabId) } catch (_) { /* ignore */ }
        if (wasFloatFs || wasDockFs) {
          if (targetFloat) {
            fullscreenTabs.add(tabId)
            targetFloat.setAttribute(FS_ATTR, '')
            updateFloatButton(targetFloat)
          } else if (!wasDockFs) {
            try { if (typeof sb.enterFullscreen === 'function') sb.enterFullscreen() } catch (_) { /* ignore */ }
          }
        }
        processDom()
        emit()
      }
      function closeTab(tabId) {
        if (!tabId) return
        const sid = mountedSessionId()
        let neighborId = ''
        const state = barState()
        const idx = state.tabs.findIndex(function (item) { return item.id === tabId })
        if (idx >= 0) {
          const neighbor = state.tabs[idx + 1] || state.tabs[idx - 1]
          if (neighbor) neighborId = neighbor.id
        }
        try { if (typeof sb.close === 'function') sb.close(tabId) } catch (_) { /* ignore */ }
        if (lastPreviewTabId === tabId) lastPreviewTabId = ''
        if (zoomMap.delete(zoomKey(sid, tabId))) saveZoom()
        if (neighborId) {
          window.setTimeout(function () {
            const chip = document.querySelector('[data-preview-tab=' + JSON.stringify(neighborId) + ']')
            if (chip && typeof chip.focus === 'function') chip.focus()
          }, 80)
        }
        processDom()
        emit()
      }
      function adjustZoom(delta) {
        const state = barState()
        if (!state.targetTab || state.nativeZoom) return
        setZoom(mountedSessionId(), state.targetTab, stepZoom(state.zoom, delta))
      }
      function resetZoom() {
        const state = barState()
        if (!state.targetTab || state.nativeZoom) return
        setZoom(mountedSessionId(), state.targetTab, 1)
      }
      function toggleFullscreenForTab(tabId) {
        if (!tabId) return
        const floatEl = floatOfTab(tabId)
        if (floatEl) { toggleFloatFullscreen(floatEl); return }
        try {
          if (typeof sb.isFullscreen === 'function' && sb.isFullscreen()) sb.exitFullscreen()
          else if (typeof sb.enterFullscreen === 'function') sb.enterFullscreen()
        } catch (_) { /* ignore */ }
        processDom()
        emit()
      }
      function toggleTargetFullscreen() {
        const state = barState()
        if (state.targetTab) toggleFullscreenForTab(state.targetTab)
      }
      function isButtonTargetFullscreen(el) {
        if (!el || !el.closest) return false
        const floatEl = el.closest('[data-dockkit-float]')
        if (floatEl) return floatEl.hasAttribute(FS_ATTR)
        return isSbFullscreen()
      }
      function toggleFromActionButton(el) {
        if (!el || !el.closest) return
        const floatEl = el.closest('[data-dockkit-float]')
        if (floatEl) { toggleFloatFullscreen(floatEl); return }
        const tabId = tabIdOfElement(el)
        toggleFullscreenForTab(tabId || barState().targetTab)
      }
      function exitAnyFullscreen() {
        let did = false
        for (const f of qsa('[data-dockkit-float][' + FS_ATTR + ']')) {
          const tid = floatTabId(f)
          if (tid) fullscreenTabs.delete(tid)
          f.removeAttribute(FS_ATTR)
          updateFloatButton(f)
          did = true
        }
        fullscreenTabs.clear()
        if (isSbFullscreen()) {
          try { if (typeof sb.exitFullscreen === 'function') sb.exitFullscreen() } catch (_) { /* ignore */ }
          did = true
        }
        if (did) { processDom(); emit() }
        return did
      }

      function processDom() {
        ensureFloatButtons()
        syncFloatFullscreen()
        applyAllZooms()
      }
      function scheduleProcess() {
        if (stopped || processRaf) return
        processRaf = requestAnimationFrame(function () {
          processRaf = 0
          if (stopped) return
          processDom()
          emit()
        })
      }
      function onMutations(records) {
        for (const m of records) {
          let relevant = true
          if (m.type === 'childList' && m.target && m.target.nodeType === 1 && m.target.closest) {
            if (m.target.closest('[data-dsh-preview-bar]')) relevant = false
          }
          if (relevant) { scheduleProcess(); return }
        }
      }
      function onWheel(e) {
        if (stopped || !e.ctrlKey || e.defaultPrevented) return
        const target = e.target
        if (!target || !target.closest) return
        const content = target.closest('[data-textpreview-content]')
        if (!content) return
        if (content.closest('[data-document-zoom-frame]')) return
        const tid = tabIdOfContent(content)
        if (!tid) return
        e.preventDefault()
        const sid = sessionIdOfEl(content)
        lastPreviewTabId = tid
        setZoom(sid, tid, stepZoom(getZoom(sid, tid), e.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP))
      }
      function onKeyDown(e) {
        if (stopped || e.defaultPrevented || e.isComposing) return
        if (e.key === 'Escape') {
          try {
            const popups = document.querySelectorAll('[role=menu], [role=dialog], [role=alertdialog]')
            for (const popup of popups) {
              const rect = popup.getBoundingClientRect()
              if (rect.width > 0 && rect.height > 0) return
            }
          } catch (_) { /* ignore */ }
          if (exitAnyFullscreen()) { e.preventDefault(); e.stopPropagation() }
          return
        }
        if (!(e.ctrlKey || e.metaKey) || e.altKey) return
        let mode = ''
        if (e.key === '+' || e.key === '=' || e.code === 'Equal' || e.code === 'NumpadAdd') mode = 'in'
        else if (e.key === '-' || e.key === '_' || e.code === 'Minus' || e.code === 'NumpadSubtract') mode = 'out'
        else if (e.key === '0' || e.code === 'Digit0' || e.code === 'Numpad0') mode = 'reset'
        if (!mode) return
        const ae = document.activeElement
        if (ae && ae.closest && ae.closest('input, textarea, [contenteditable=true]')) return
        const ctxEl = ae && ae.closest ? ae.closest('[data-textpreview-content], [data-sidebar-right-tab], [data-dockkit-float]') : null
        const full = anyFullscreen()
        let tid = ''
        if (ctxEl) tid = tabIdOfElement(ctxEl)
        if (!tid && full) tid = fullscreenFloatTabId() || barState().targetTab
        if (!tid && (!ae || ae === document.body || ae === document.documentElement || (ae.closest && ae.closest('[data-dsh-preview-bar]')))) tid = barState().targetTab
        if (!tid || !isPreviewTabId(tid)) return
        if (isNativeZoomTab(tid)) return
        e.preventDefault()
        e.stopPropagation()
        const sid = mountedSessionId()
        if (mode === 'reset') setZoom(sid, tid, 1)
        else setZoom(sid, tid, stepZoom(getZoom(sid, tid), mode === 'in' ? ZOOM_STEP : -ZOOM_STEP))
      }
      function onPointerDownCapture(e) {
        if (stopped) return
        const target = e.target
        if (!target || !target.closest) return
        const grip = target.closest('[data-dockkit-float-grip]')
        if (grip) {
          const f = grip.closest('[data-dockkit-float]')
          if (f && f.hasAttribute(FS_ATTR) && !target.closest('button')) {
            e.stopPropagation()
            e.preventDefault()
          }
          return
        }
        const content = target.closest('[data-textpreview-content]')
        if (content) {
          const tid = tabIdOfContent(content)
          if (tid && tid !== lastPreviewTabId) { lastPreviewTabId = tid; emit() }
        }
      }
      function onDblClick(e) {
        if (stopped) return
        const target = e.target
        if (!target || !target.closest) return
        if (target.closest('button')) return
        const grip = target.closest('[data-dockkit-float-grip]')
        if (!grip) return
        const f = grip.closest('[data-dockkit-float]')
        if (!f) return
        e.preventDefault()
        e.stopPropagation()
        toggleFloatFullscreen(f)
      }
      function onFocusIn(e) {
        if (stopped) return
        const el = e.target
        if (!el || !el.closest) return
        const content = el.closest('[data-textpreview-content]')
        if (!content) return
        const tid = tabIdOfContent(content)
        if (tid && tid !== lastPreviewTabId) { lastPreviewTabId = tid; emit() }
      }
      function installStyle() {
        const old = document.getElementById(STYLE_ID)
        if (old) old.remove()
        const style = document.createElement('style')
        style.id = STYLE_ID
        style.textContent = CSS
        ;(document.head || document.documentElement).appendChild(style)
        return style
      }
      function start() {
        stopped = false
        const style = installStyle()
        const offs = []
        try {
          if (sb && sb.mounted && typeof sb.mounted.subscribe === 'function') offs.push(sb.mounted.subscribe(function () { processDom(); emit() }))
        } catch (_) { /* ignore */ }
        try {
          if (sb && sb.openTabs && typeof sb.openTabs.subscribe === 'function') offs.push(sb.openTabs.subscribe(function () { processDom(); emit() }))
        } catch (_) { /* ignore */ }
        window.addEventListener('wheel', onWheel, { passive: false })
        window.addEventListener('keydown', onKeyDown, true)
        document.addEventListener('pointerdown', onPointerDownCapture, true)
        document.addEventListener('dblclick', onDblClick, true)
        document.addEventListener('focusin', onFocusIn, true)
        try {
          observer = new MutationObserver(onMutations)
          observer.observe(document.documentElement, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['aria-selected', 'data-dockkit-float-active', 'data-dockkit-content', 'data-dockkit-float', 'data-sidebar-right-panel', 'data-sidebar-right-open', 'data-dockkit-host', 'data-dockkit-pane-active']
          })
        } catch (_) { observer = null }
        processDom()
        emit()
        return function cleanup() {
          stopped = true
          for (const off of offs) { try { off() } catch (_) { /* ignore */ } }
          window.removeEventListener('wheel', onWheel)
          window.removeEventListener('keydown', onKeyDown, true)
          document.removeEventListener('pointerdown', onPointerDownCapture, true)
          document.removeEventListener('dblclick', onDblClick, true)
          document.removeEventListener('focusin', onFocusIn, true)
          if (observer) { try { observer.disconnect() } catch (_) { /* ignore */ } observer = null }
          if (processRaf) { try { cancelAnimationFrame(processRaf) } catch (_) { /* ignore */ } processRaf = 0 }
          for (const f of qsa('[data-dockkit-float][' + FS_ATTR + ']')) f.removeAttribute(FS_ATTR)
          for (const btn of qsa('[' + FS_BTN_ATTR + ']')) { try { btn.remove() } catch (_) { /* ignore */ } }
          for (const content of qsa('[data-textpreview-content]')) { try { content.style.removeProperty('zoom') } catch (_) { /* ignore */ } }
          try { document.documentElement.style.removeProperty('--dsh-preview-bar-height') } catch (_) { /* ignore */ }
          try { style.remove() } catch (_) { /* ignore */ }
        }
      }

      return {
        barHeight: BAR_HEIGHT,
        t: t,
        subscribe: subscribe,
        start: start,
        barState: barState,
        activateTab: activateTab,
        closeTab: closeTab,
        adjustZoom: adjustZoom,
        resetZoom: resetZoom,
        toggleTargetFullscreen: toggleTargetFullscreen,
        toggleFullscreenForTab: toggleFullscreenForTab,
        isButtonTargetFullscreen: isButtonTargetFullscreen,
        toggleFromActionButton: toggleFromActionButton,
      }
    }


    function createBottomBar(controller, fallbackT) {
      return function BottomBar(props) {
        const ctl = (props && props.previewBrowser) || controller
        const trans = (props && typeof props.t === 'function') ? props.t : fallbackT
        const [, setTick] = React.useState(0)
        React.useEffect(function () {
          return ctl.subscribe(function () { setTick(function (n) { return n + 1 }) })
        }, [ctl])
        const state = ctl.barState()
        const visible = state.tabs.length > 0
        React.useEffect(function () {
          const root = document.documentElement
          if (visible) root.style.setProperty('--dsh-preview-bar-height', ctl.barHeight + 'px')
          else root.style.removeProperty('--dsh-preview-bar-height')
          return function () { root.style.removeProperty('--dsh-preview-bar-height') }
        }, [visible, ctl])
        const tabsRef = React.useRef(null)
        React.useEffect(function () {
          const node = tabsRef.current
          if (!node) return undefined
          function onTabWheel(e) {
            if (e.ctrlKey) return
            const max = node.scrollWidth - node.clientWidth
            if (!(max > 1)) return
            const d = e.deltaY
            if (!d) return
            node.scrollLeft = Math.min(max, Math.max(0, node.scrollLeft + d))
            e.preventDefault()
          }
          node.addEventListener('wheel', onTabWheel, { passive: false })
          return function () { node.removeEventListener('wheel', onTabWheel) }
        }, [visible])
        if (!visible) return null
        const target = state.targetTab
        const zoom = state.zoom
        const fs = state.fullscreen
        const zoomMin = zoom <= ZOOM_MIN + 0.001
        const zoomMax = zoom >= ZOOM_MAX - 0.001
        const zoomControls = state.nativeZoom
          ? h('span', { key: 'native', className: 'dsh-preview-bar-note', title: trans('bar.nativeZoom') }, trans('bar.nativeZoom'))
          : [
              h('button', { key: 'zo', type: 'button', className: 'dsh-preview-bar-btn', 'data-dsh-preview-zoom-out': '', title: trans('bar.zoomOut'), 'aria-label': trans('bar.zoomOut'), disabled: !target || zoomMin, onClick: function () { ctl.adjustZoom(-ZOOM_STEP) } }, '−'),
              h('button', { key: 'zr', type: 'button', className: 'dsh-preview-bar-zoom', 'data-dsh-preview-zoom-reset': '', title: trans('bar.zoomReset'), 'aria-label': trans('bar.zoomReset'), disabled: !target, onClick: function () { ctl.resetZoom() } }, Math.round(zoom * 100) + '%'),
              h('button', { key: 'zi', type: 'button', className: 'dsh-preview-bar-btn', 'data-dsh-preview-zoom-in': '', title: trans('bar.zoomIn'), 'aria-label': trans('bar.zoomIn'), disabled: !target || zoomMax, onClick: function () { ctl.adjustZoom(ZOOM_STEP) } }, '+'),
            ]
        const chips = state.tabs.map(function (tab) {
          const active = tab.id === state.activeId
          return h('div', {
            key: tab.id,
            role: 'tab',
            'aria-selected': active,
            tabIndex: active ? 0 : -1,
            'data-preview-tab': tab.id,
            className: 'dsh-preview-chip' + (active ? ' is-active' : '') + (tab.floating ? ' is-float' : ''),
            title: tab.title + (tab.floating ? ' · ' + trans('bar.float') : ''),
            onClick: function (e) { e.stopPropagation(); ctl.activateTab(tab.id) },
            onKeyDown: function (e) {
              if (e.target !== e.currentTarget) return
              if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); ctl.activateTab(tab.id); return }
              if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
                e.preventDefault()
                const node = tabsRef.current
                if (!node) return
                const chips = qsa('.dsh-preview-chip', node)
                const at = chips.indexOf(e.currentTarget)
                if (at < 0 || chips.length === 0) return
                let next = at
                if (e.key === 'ArrowRight') next = (at + 1) % chips.length
                else if (e.key === 'ArrowLeft') next = (at - 1 + chips.length) % chips.length
                else if (e.key === 'Home') next = 0
                else next = chips.length - 1
                const el = chips[next]
                if (el && typeof el.focus === 'function') el.focus()
              }
            },
          },
            h(FileGlyph, { name: tab.title }),
            h('span', { className: 'dsh-preview-chip-title' }, tab.title),
            tab.floating ? h('span', { className: 'dsh-preview-chip-badge', 'aria-hidden': true }, '⧉') : null,
            h('button', {
              type: 'button',
              className: 'dsh-preview-chip-close',
              title: trans('bar.close'),
              'aria-label': trans('bar.close') + ': ' + tab.title,
              onClick: function (e) { e.stopPropagation(); ctl.closeTab(tab.id) },
              onPointerDown: function (e) { e.stopPropagation() },
            }, h(CloseIcon))
          )
        })
        return h('div', {
          className: 'dsh-preview-bar',
          'data-dsh-preview-bar': '',
          'data-preview-count': String(state.tabs.length),
        },
          h('span', { className: 'dsh-preview-bar-label' },
            h(BarGlyph),
            h('span', { className: 'dsh-preview-bar-label-text' }, trans('bar.label')),
            h('span', { className: 'dsh-preview-bar-count' }, String(state.tabs.length))),
          h('div', { className: 'dsh-preview-bar-tabs', role: 'tablist', 'aria-label': trans('bar.label'), ref: tabsRef }, chips),
          h('div', { className: 'dsh-preview-bar-controls' },
            zoomControls,
            h('span', { className: 'dsh-preview-bar-sep', 'aria-hidden': true }),
            h('button', {
              type: 'button',
              className: 'dsh-preview-bar-btn' + (fs ? ' is-active' : ''),
              title: fs ? trans('bar.exitFullscreen') : trans('bar.fullscreen'),
              'aria-label': fs ? trans('bar.exitFullscreen') : trans('bar.fullscreen'),
              'data-dsh-preview-bar-fs': fs ? 'exit' : 'enter',
              disabled: !target,
              onClick: function () { ctl.toggleTargetFullscreen() },
            }, h(FsIcon, { exit: fs }))
          )
        )
      }
    }

    function createHeaderAction(controller, fallbackT) {
      return function FullscreenAction(props) {
        const ctl = (props && props.previewBrowser) || controller
        const trans = (props && typeof props.t === 'function') ? props.t : fallbackT
        const ref = React.useRef(null)
        const [, setTick] = React.useState(0)
        React.useEffect(function () {
          setTick(function (n) { return n + 1 })
          return ctl.subscribe(function () { setTick(function (n) { return n + 1 }) })
        }, [ctl])
        const active = ctl.isButtonTargetFullscreen(ref.current)
        const label = active ? trans('action.exitFullscreen') : trans('action.fullscreen')
        return h('button', {
          ref: ref,
          type: 'button',
          className: 'dsh-preview-icon-btn',
          'data-dsh-preview-fs-action': active ? 'exit' : 'enter',
          title: label,
          'aria-label': label,
          onPointerDown: function (e) { e.stopPropagation() },
          onClick: function (e) { e.stopPropagation(); e.preventDefault(); ctl.toggleFromActionButton(ref.current) },
        }, h(FsIcon, { exit: active }))
      }
    }

    return {
      inject: ['slots', 'locale', 'sidebarRight'],
      __test: { clampZoom: clampZoom, stepZoom: stepZoom, isPreviewRecord: isPreviewRecord, basenameOf: basenameOf, fileLabel: fileLabel, css: CSS, createBottomBar: createBottomBar, createHeaderAction: createHeaderAction },
      apply(ctx) {
        const t0 = function (key) { return (zh && zh[key]) || key }
        ctx.effect(function () { return ctx.locale.register(NS, { zh: zh, en: en }) }, 'preview-browser: locale')
        let t = t0
        try { t = ctx.locale.bind(NS) } catch (_) { t = t0 }
        const controller = createController(ctx, t)
        ctx.effect(function () { return controller.start() }, 'preview-browser: runtime')
        const BottomBar = createBottomBar(controller, t)
        const FullscreenAction = createHeaderAction(controller, t)
        ctx.effect(function () {
          return ctx.slots.inject('shell.bottom', function () {
            return ctx.slots.register({ name: 'shell.bottom', id: ID, locale: NS, inject: function () { return { previewBrowser: controller } } }, BottomBar)
          })
        }, 'preview-browser: bottom bar')
        ctx.effect(function () {
          return ctx.slots.inject('sidebar.right.tab.document.actions', function () {
            return ctx.slots.register({ name: 'sidebar.right.tab.document.actions', id: ID, locale: NS, inject: function () { return { previewBrowser: controller } } }, FullscreenAction)
          })
        }, 'preview-browser: header action')
      },
    }
  },
})
