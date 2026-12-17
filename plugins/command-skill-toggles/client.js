/**
 * dsh-command-skill-toggles —— composer 上方两个按钮「指令」「技能」。
 *
 * 点开按钮是同一份目录的两块开关面板：逐项 on/off、搜索、全部启用/全部停用。
 * 关闭的指令从斜杠菜单的「指令」区消失；关闭的技能从斜杠菜单的「技能」区消失。
 * 状态存 localStorage，刷新页面后仍有效。
 *
 * 约束：无构建步骤，只用平台共享的 react；不改宿主源码。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-command-skill-toggles',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** slot inject 给的是 sessionId；用 sessions.scope 换出 Session scope，再取 composer input。 */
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

    const STORAGE_KEY = 'dsh-command-skill-toggles:v1'
    /** commandUi.candidates 里属于「添加」区的伪指令，不当作可开关指令。 */
    const ADD_ROW_NAMES = new Set(['file', 'goal', 'plan', 'feedback'])
    /** 状态结构版本：旧版没有 defaultsVersion 的“全关”状态升级时重置为全部启用。 */
    const DEFAULTS_VERSION = 2
    /** 宿主落盘路由（index.js）：开关状态同步过去，宿主侧才拦得住被停用的指令。 */
    const API = '/api/command-skill-toggles'
    /** 宿主同步状态：'pending' | 'ok' | 'fail'，只影响面板底部提示。 */
    let hostState = 'pending'
    /** 用户在首次同步完成前动过开关：以本地为准，不再被宿主状态覆盖。 */
    let touched = false

    const listeners = new Set()
    const store = {
      version: 0,
      open: null, // 'commands' | 'skills' | null
      sessionId: undefined,
      anchor: undefined,
      loading: false,
      error: '',
      toast: '',
      commands: [],
      skills: [],
      disabled: { commands: new Set(), skills: new Set() },
    }
    let toastTimer

    function emit() {
      store.version += 1
      for (const fn of Array.from(listeners)) {
        try { fn() } catch (_) { /* 单个订阅者失败不影响其它 */ }
      }
    }

    /** 顶部/底部短提示：让“点名称真的执行了”有可见反馈。 */
    function showToast(text) {
      store.toast = String(text || '')
      if (toastTimer) { clearTimeout(toastTimer); toastTimer = undefined }
      if (store.toast) {
        toastTimer = setTimeout(() => {
          toastTimer = undefined
          store.toast = ''
          emit()
        }, 2600)
      }
      emit()
    }

    function subscribe(fn) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    }

    function loadPersisted() {
      try {
        const raw = window.localStorage.getItem(STORAGE_KEY)
        if (!raw) return
        const data = JSON.parse(raw)
        // 旧版状态没有 defaultsVersion：把历史“全关”当作未设置，恢复全部启用一次。
        if (!data || data.defaultsVersion !== DEFAULTS_VERSION) {
          try {
            window.localStorage.setItem(STORAGE_KEY, JSON.stringify({
              version: 1, defaultsVersion: DEFAULTS_VERSION, commands: [], skills: [],
            }))
          } catch (_) { /* 存储不可用时保持全开 */ }
          return
        }
        const dc = data && Array.isArray(data.commands) ? data.commands : []
        const ds = data && Array.isArray(data.skills) ? data.skills : []
        store.disabled.commands = new Set(dc.filter(x => typeof x === 'string'))
        store.disabled.skills = new Set(ds.filter(x => typeof x === 'string'))
      } catch (_) { /* 隐私模式 / 存储不可用时从空开始 */ }
    }

    /** 本地快照：与 localStorage 同结构，也是写给宿主的那份。 */
    function snapshotState() {
      return {
        version: 1,
        defaultsVersion: DEFAULTS_VERSION,
        commands: Array.from(store.disabled.commands),
        skills: Array.from(store.disabled.skills),
      }
    }

    function writeLocalStorage(state) {
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
      } catch (_) { /* 存储不可用时保持内存状态 */ }
    }

    function persist() {
      touched = true
      writeLocalStorage(snapshotState())
      void pushState()
    }

    /**
     * 把当前开关状态写给宿主。
     *
     * 真正"停用"是靠宿主读这份落盘文件（host 读不到 localStorage）：写失败时面板仍然
     * 只做菜单过滤，底部提示会说明"宿主拦截可能未生效"。
     */
    async function pushState() {
      let next = 'fail'
      try {
        const response = await fetch(API, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(snapshotState()),
        })
        const payload = await response.json().catch(() => null)
        if (response.ok && payload && payload.ok === true) next = 'ok'
      } catch (_) { /* 宿主不可用：只保留菜单过滤 */ }
      if (next !== hostState) {
        hostState = next
        emit()
      }
    }

    loadPersisted()
    void hydrateFromHost()

    /**
     * 首次加载时与宿主对表。
     *
     * 落盘文件是宿主拦截的依据，所以：
     *   - 宿主有可用状态 → 以宿主为准（上次会话/另一个窗口的最终结果）；
     *   - 宿主还没有（刚升级到落盘版）→ 把本地已有关闭项推上去，避免“面板显示已关、
     *     宿主却仍放行”；
     *   - 宿主不可达（旧版本/还没重启 DSH，路由 404）→ 保持只过滤菜单，面板底部说明。
     */
    async function hydrateFromHost() {
      try {
        const response = await fetch(API, { cache: 'no-store' })
        const payload = await response.json().catch(() => null)
        if (!response.ok || !payload || payload.ok !== true) throw new Error('host sync unavailable')
        if (touched) {
          await pushState()
          return
        }
        const state = payload.state
        const usable = payload.exists === true && state && state.defaultsVersion === DEFAULTS_VERSION
        if (!usable) {
          await pushState()
          return
        }
        const names = value => (Array.isArray(value) ? value : []).filter(x => typeof x === 'string')
        store.disabled.commands = new Set(names(state.commands))
        store.disabled.skills = new Set(names(state.skills))
        writeLocalStorage(snapshotState())
        hostState = 'ok'
        emit()
      } catch (_) {
        hostState = 'fail'
        emit()
      }
    }

    function isCommandRow(name) {
      return typeof name === 'string' && name.length > 0 && !ADD_ROW_NAMES.has(name)
    }

    function filterCommandRows(rows) {
      if (!Array.isArray(rows)) return rows
      if (store.disabled.commands.size === 0) return rows
      return rows.filter(row => {
        if (!row || !isCommandRow(row.name)) return true
        return !store.disabled.commands.has(row.name)
      })
    }

    /**
     * 包住 commandUi：目录读取仍走原生实现，菜单结果按开关过滤；
     * 被停用的指令即使被别处直接 dispatch 也拒绝执行。
     */
    function patchCommandUi(commandUi) {
      if (!commandUi || typeof commandUi.candidates !== 'function') return () => {}
      if (commandUi.__cmdTogglesPatched === true) return () => {}

      const nativeCandidates = commandUi.candidates
      const nativeDispatch = typeof commandUi.dispatch === 'function' ? commandUi.dispatch : undefined
      commandUi.__cmdTogglesNativeCandidates = nativeCandidates

      const wrappedCandidates = function (session, req) {
        const result = nativeCandidates.call(commandUi, session, req)
        if (result && typeof result.then === 'function') return result.then(filterCommandRows)
        return filterCommandRows(result)
      }
      commandUi.candidates = wrappedCandidates

      let wrappedDispatch
      if (nativeDispatch) {
        commandUi.__cmdTogglesNativeDispatch = nativeDispatch
        wrappedDispatch = function (pick) {
          try {
            const name = pick && pick.candidate && pick.candidate.name
            if (isCommandRow(name) && store.disabled.commands.has(name)) return 'handled'
          } catch (_) { /* 走原生 */ }
          return nativeDispatch.call(commandUi, pick)
        }
        commandUi.dispatch = wrappedDispatch
      }

      commandUi.__cmdTogglesPatched = true
      return () => {
        if (commandUi.candidates === wrappedCandidates) commandUi.candidates = nativeCandidates
        if (wrappedDispatch && commandUi.dispatch === wrappedDispatch) commandUi.dispatch = nativeDispatch
        commandUi.__cmdTogglesPatched = false
      }
    }

    function isSkillSource(src) {
      return Boolean(src) && src.trigger === '/' && src.name !== 'command'
    }

    /** 包住单个技能 source 的 candidates，按开关过滤。 */
    function patchSkillSource(src) {
      if (!isSkillSource(src) || typeof src.candidates !== 'function') return false
      if (src.__cmdTogglesPatched === true) return false
      const native = src.candidates
      src.__cmdTogglesNativeCandidates = native
      src.candidates = async function (session, req) {
        const rows = await native.call(src, session, req)
        if (!Array.isArray(rows) || store.disabled.skills.size === 0) return rows
        return rows.filter(row => !(row && typeof row.name === 'string' && store.disabled.skills.has(row.name)))
      }
      src.__cmdTogglesPatched = true
      return true
    }

    function patchKnownSkillSources(inputTriggers) {
      const live = inputTriggers && inputTriggers.live
      const sources = live && Array.isArray(live.sources) ? live.sources : []
      for (const src of sources) patchSkillSource(src)
    }

    /** 包住 registerSource，后注册的技能 source 同样受开关控制。 */
    function patchInputTriggers(inputTriggers) {
      if (!inputTriggers) return () => {}
      if (inputTriggers.__cmdTogglesPatched !== true && typeof inputTriggers.registerSource === 'function') {
        const nativeRegister = inputTriggers.registerSource
        const wrappedRegister = function (src) {
          patchSkillSource(src)
          return nativeRegister.call(inputTriggers, src)
        }
        inputTriggers.registerSource = wrappedRegister
        inputTriggers.__cmdTogglesRegister = nativeRegister
        inputTriggers.__cmdTogglesRegisterWrapped = wrappedRegister
        inputTriggers.__cmdTogglesPatched = true
      }
      patchKnownSkillSources(inputTriggers)
      return () => {}
    }

    function catalogRequest() {
      let signal
      try { signal = new AbortController().signal } catch (_) { signal = undefined }
      return { query: '', position: 'leading', drilled: false, signal }
    }

    function unwrapRow(row, source) {
      return {
        name: String(row.name || ''),
        label: typeof row.label === 'string' ? row.label : '',
        description: typeof row.description === 'string' ? row.description : '',
        section: typeof row.section === 'string' ? row.section : '',
        source: typeof source === 'string' ? source : '',
        ref: typeof row.ref === 'string' ? row.ref : '',
      }
    }

    async function fetchCommands(ctx, sessionId) {
      const commandUi = ctx.get('commandUi')
      if (!commandUi) throw new Error('指令服务未就绪')
      const native = commandUi.__cmdTogglesNativeCandidates || commandUi.candidates
      if (typeof native !== 'function') throw new Error('指令目录不可用')
      const rows = await native.call(commandUi, { sessionId }, catalogRequest())
      return (Array.isArray(rows) ? rows : [])
        .filter(row => row && isCommandRow(row.name))
        .map(unwrapRow)
        .filter(row => row.name.length > 0)
    }

    async function fetchSkills(ctx, sessionId) {
      const inputTriggers = ctx.get('inputTriggers')
      if (!inputTriggers) throw new Error('技能服务未就绪')
      const live = inputTriggers.live
      const sources = live && Array.isArray(live.sources) ? live.sources : []
      const seen = new Set()
      const out = []
      for (const src of sources) {
        if (!isSkillSource(src)) continue
        const native = src.__cmdTogglesNativeCandidates || src.candidates
        if (typeof native !== 'function') continue
        try {
          const rows = await native.call(src, { sessionId }, catalogRequest())
          for (const row of Array.isArray(rows) ? rows : []) {
            const item = unwrapRow(row || {}, src.name)
            if (!item.name || seen.has(item.name)) continue
            if (!item.ref) item.ref = item.name
            seen.add(item.name)
            out.push(item)
          }
        } catch (_) { /* 单个 source 失败不影响其它 */ }
      }
      return out
    }

    let refreshToken = 0
    async function refresh(ctx, category, sessionId) {
      const token = (refreshToken += 1)
      store.loading = true
      store.error = ''
      emit()
      try {
        const rows = category === 'commands'
          ? await fetchCommands(ctx, sessionId)
          : await fetchSkills(ctx, sessionId)
        if (token !== refreshToken) return
        store[category] = rows
        store.loading = false
        emit()
      } catch (error) {
        if (token !== refreshToken) return
        store.loading = false
        store.error = String((error && error.message) || error || '读取失败')
        emit()
      }
    }

    function openPanel(ctx, category, sessionId, anchor) {
      if (!sessionId) return
      store.open = category
      store.sessionId = sessionId
      store.anchor = anchor
      store.error = ''
      store.loading = true
      emit()
      void refresh(ctx, category, sessionId)
    }

    function closePanel() {
      store.open = null
      store.anchor = undefined
      store.loading = false
      refreshToken += 1
      emit()
    }

    function togglePanel(ctx, category, sessionId, anchor) {
      if (store.open === category) closePanel()
      else openPanel(ctx, category, sessionId, anchor)
    }

    function toggleItem(category, name) {
      const set = store.disabled[category]
      if (!set) return
      if (set.has(name)) set.delete(name)
      else set.add(name)
      persist()
      emit()
    }

    function setAll(category, enabled) {
      const set = store.disabled[category]
      if (!set) return
      if (enabled) {
        set.clear()
      } else {
        for (const item of store[category] || []) {
          if (item && item.name) set.add(item.name)
        }
      }
      persist()
      emit()
    }

    /**
     * 点条目名称的真实动作：
     * - 指令：把 /name 放进 composer 并提交，等价于从斜杠菜单里选它；
     * - 技能：把技能引用 chip 插到 composer，发送时宿主展开成 <skill>name</skill>。
     * 右侧开关仍然只负责“是否出现在 / 菜单”。
     */
    function invokeItem(ctx, category, sessionId, item) {
      if (!item || !item.name) return
      const actx = resolveScope(ctx, sessionId)
      const input = resolveInput(ctx, actx)
      if (!input) {
        showToast('输入框还没准备好，稍后再点一次')
        return
      }

      if (category === 'commands') {
        const token = '/' + item.name + ' '
        closePanel()
        try {
          input.setDraft(token)
        } catch (error) {
          showToast('调用失败：' + String((error && error.message) || error || '输入框不可用'))
          return
        }
        try { if (typeof input.focus === 'function') input.focus() } catch (_) {}
        showToast('已调用 /' + item.name)
        setTimeout(() => {
          try {
            if (typeof input.submit === 'function') input.submit('queue', 'click')
          } catch (error) {
            showToast('调用失败：' + String((error && error.message) || error || '提交失败'))
          }
        }, 60)
        return
      }

      // 技能：先取当前输入框的 revision-guarded span，再插引用 chip。
      let span
      try {
        span = input.actions && typeof input.actions.captureInsertion === 'function'
          ? input.actions.captureInsertion()
          : undefined
      } catch (_) { span = undefined }
      if (!span) {
        showToast('输入框还没准备好，稍后再点一次')
        return
      }
      const reference = {
        source: item.source || 'skill',
        ref: item.ref || item.name,
        label: item.label || item.name,
        clipboardText: '/' + item.name,
      }
      let inserted = false
      try {
        inserted = typeof input.insertReference === 'function'
          ? input.insertReference(reference, span) === true
          : false
      } catch (_) { inserted = false }
      closePanel()
      if (inserted) {
        try { if (typeof input.focus === 'function') input.focus() } catch (_) {}
        showToast('已插入技能 ' + (item.label || item.name))
        return
      }
      // 兜底：至少把技能名放进输入框，用户能看到并手动发送。
      try {
        const state = input.state && typeof input.state.getSnapshot === 'function' ? input.state.getSnapshot() : undefined
        const draft = String((state && state.draft) || '')
        input.setDraft((draft ? draft + ' ' : '') + '/' + item.name + ' ')
        if (typeof input.focus === 'function') input.focus()
      } catch (_) {}
      showToast('已把 /' + item.name + ' 放进输入框（引用插入未生效）')
    }

    function useStore() {
      if (typeof React.useSyncExternalStore === 'function') {
        return React.useSyncExternalStore(subscribe, () => store.version)
      }
      const [, setTick] = React.useState(0)
      React.useEffect(() => subscribe(() => setTick(t => t + 1)), [])
      return store.version
    }

    function CommandGlyph() {
      return h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': true, focusable: 'false' },
        h('path', { d: 'M4 4.5l3.5 3.5L4 11.5', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M8.5 12h4', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
      )
    }

    function SkillGlyph() {
      return h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': true, focusable: 'false' },
        h('path', { d: 'M8 1.8l1.25 3.1 3.1 1.25-3.1 1.25L8 10.5 6.75 7.4 3.65 6.15l3.1-1.25L8 1.8z', fill: 'currentColor' }),
        h('path', { d: 'M12.3 10.4l.55 1.35 1.35.55-1.35.55-.55 1.35-.55-1.35-1.35-.55 1.35-.55.55-1.35z', fill: 'currentColor', opacity: 0.75 }),
      )
    }

    function Chip(props) {
      const [hover, setHover] = React.useState(false)
      const active = props.active === true
      const background = active
        ? 'var(--dsw-alias-interactive-bg-hover-solid, rgba(127,127,127,0.20))'
        : hover ? 'var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.10))' : 'transparent'
      return h('button', {
        type: 'button',
        'data-cmd-skill-toggle': props.id,
        onClick: props.onClick,
        title: props.title,
        onMouseEnter: () => setHover(true),
        onMouseLeave: () => setHover(false),
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          height: 28,
          padding: '0 10px',
          borderRadius: 999,
          border: '1px solid var(--dsw-alias-border-l, rgba(127,127,127,0.22))',
          background,
          color: active
            ? 'var(--dsw-alias-label-primary, inherit)'
            : 'var(--dsw-alias-label-secondary, rgba(255,255,255,0.74))',
          fontSize: 13,
          lineHeight: '20px',
          fontWeight: 500,
          whiteSpace: 'nowrap',
          cursor: 'pointer',
          transition: 'background-color 120ms ease, color 120ms ease',
        },
      },
        props.icon ? h(props.icon, null) : null,
        h('span', null, props.label),
      )
    }

    /** composer 上方的一行两个按钮（conversation.input.dock）。 */
    function DockButtons(props) {
      useStore()
      const bridge = props && props.cmdSkillToggles
      const sessionId = props && props.session && props.session.sessionId
      const anchorRef = React.useRef(null)
      if (!bridge || !sessionId) return null
      // 新会话那一行已经有同款按钮（conversation.hero.options），这里不重复。
      if (props.session && props.session.blank === true) return null
      const rect = () => (anchorRef.current ? anchorRef.current.getBoundingClientRect() : undefined)
      return h('div', {
        ref: anchorRef,
        'data-cmd-skill-toggle-row': '',
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          flex: 'none',
          boxSizing: 'border-box',
          /* 和 QueueDock 一样：按 composer 卡片的宽度与内缩对齐，避免贴到窗口最左边。 */
          width: 'calc(100% - var(--dsh-composer-side-clearance) - var(--dsh-composer-side-clearance) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset))',
          maxWidth: 'calc(var(--dsh-composer-card-max-width) - var(--dsh-composer-dock-inset) - var(--dsh-composer-dock-inset))',
          margin: '0 auto',
          padding: '0 var(--dsh-composer-dock-inset)',
          minHeight: 28,
        },
      },
        h(Chip, {
          id: 'commands-button',
          label: '指令',
          title: '打开指令开关面板：逐项启用/停用，也可全部启用或全部停用',
          icon: CommandGlyph,
          active: store.open === 'commands',
          onClick: () => bridge.toggle('commands', sessionId, rect()),
        }),
        h(Chip, {
          id: 'skills-button',
          label: '技能',
          title: '打开技能开关面板：逐项启用/停用，也可全部启用或全部停用',
          icon: SkillGlyph,
          active: store.open === 'skills',
          onClick: () => bridge.toggle('skills', sessionId, rect()),
        }),
      )
    }

    /** 新会话行（和 OPS/协作规程同一行）的两个按钮；普通会话由 DockButtons 显示。 */
    function HeroButtons(props) {
      useStore()
      const bridge = props && props.cmdSkillToggles
      const hookSessionId = typeof props.useSession === 'function' ? props.useSession(s => (s && s.sessionId) || undefined) : undefined
      const sessionId = (props && props.sessionId) || hookSessionId
      const anchorRef = React.useRef(null)
      if (!bridge || !sessionId) return null
      const rect = () => (anchorRef.current ? anchorRef.current.getBoundingClientRect() : undefined)
      return h('div', {
        ref: anchorRef,
        'data-cmd-skill-toggle-hero': '',
        style: { display: 'inline-flex', alignItems: 'center', gap: 6, flex: 'none' },
      },
        h(Chip, {
          id: 'commands-button-hero',
          label: '指令',
          title: '打开指令开关面板：逐项启用/停用，也可全部启用或全部停用',
          icon: CommandGlyph,
          active: store.open === 'commands',
          onClick: () => bridge.toggle('commands', sessionId, rect()),
        }),
        h(Chip, {
          id: 'skills-button-hero',
          label: '技能',
          title: '打开技能开关面板：逐项启用/停用，也可全部启用或全部停用',
          icon: SkillGlyph,
          active: store.open === 'skills',
          onClick: () => bridge.toggle('skills', sessionId, rect()),
        }),
      )
    }

    const MUTED = 'var(--dsw-alias-label-tertiary, rgba(255,255,255,0.55))'
    const PRIMARY = 'var(--dsw-alias-label-primary, inherit)'
    const BORDER = '1px solid var(--dsw-alias-border-l, rgba(127,127,127,0.20))'

    /** 面板贴着触发按钮向上展开；没有锚点时退回窗口居中。 */
    function panelGeometry(anchor) {
      const vw = typeof window !== 'undefined' && Number.isFinite(window.innerWidth) ? window.innerWidth : 1200
      const vh = typeof window !== 'undefined' && Number.isFinite(window.innerHeight) ? window.innerHeight : 800
      const width = Math.min(560, Math.max(320, vw - 40))
      const left = anchor
        ? Math.max(12, Math.min(anchor.left, vw - width - 12))
        : Math.round((vw - width) / 2)
      const bottom = anchor ? Math.max(12, vh - anchor.top + 6) : 168
      return { width, left, bottom }
    }

    function PanelRow(props) {
      const [hover, setHover] = React.useState(false)
      const item = props.item
      const enabled = props.enabled
      const showName = item.label && item.label !== item.name
      const invokeLabel = props.category === 'commands' ? '运行' : '插入'
      return h('div', {
        'data-cmd-skill-item': item.name,
        onMouseEnter: () => setHover(true),
        onMouseLeave: () => setHover(false),
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: 4,
          width: '100%',
          boxSizing: 'border-box',
          padding: '2px 4px',
          borderRadius: 8,
          background: hover ? 'var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.10))' : 'transparent',
        },
      },
        h('button', {
          type: 'button',
          'data-cmd-skill-run': item.name,
          title: props.category === 'commands'
            ? '立即执行 /' + item.name
            : '把技能「' + (item.label || item.name) + '」插入输入框',
          onClick: props.onInvoke,
          style: {
            flex: '1 1 auto',
            minWidth: 0,
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            padding: '6px 6px',
            border: 'none',
            borderRadius: 6,
            background: 'transparent',
            color: 'inherit',
            textAlign: 'left',
            cursor: 'pointer',
            font: 'inherit',
          },
        },
          h('span', { style: { flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 } },
            h('span', { style: { display: 'flex', alignItems: 'baseline', gap: 8, minWidth: 0 } },
              h('span', { style: { fontSize: 13, fontWeight: 500, color: PRIMARY, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, item.label || item.name),
              showName ? h('span', { style: { fontSize: 11, color: MUTED, fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', whiteSpace: 'nowrap' } }, item.name) : null,
            ),
            item.description ? h('span', { style: { fontSize: 12, lineHeight: '16px', color: MUTED, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, item.description) : null,
          ),
          h('span', {
            'aria-hidden': true,
            style: {
              flex: '0 0 auto',
              fontSize: 11,
              color: MUTED,
              opacity: hover ? 1 : 0.55,
              transition: 'opacity 120ms ease',
              whiteSpace: 'nowrap',
            },
          }, invokeLabel),
        ),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': enabled,
          'aria-label': (enabled ? '停用 ' : '启用 ') + (item.label || item.name),
          'data-cmd-skill-switch': item.name,
          title: enabled ? '从 / 菜单里移除（不会执行）' : '加入 / 菜单（不会执行）',
          onClick: props.onToggle,
          style: {
            flex: '0 0 auto',
            width: 44,
            height: 28,
            padding: 0,
            border: 'none',
            background: 'transparent',
            cursor: 'pointer',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
          },
        },
          h('span', {
            style: {
              width: 36,
              height: 20,
              borderRadius: 999,
              background: enabled ? 'var(--dsw-alias-brand-primary, #4d6bfe)' : 'rgba(127,127,127,0.36)',
              transition: 'background-color 120ms ease',
              position: 'relative',
              display: 'inline-block',
            },
          },
            h('span', {
              style: {
                position: 'absolute',
                top: 2,
                left: 2,
                width: 16,
                height: 16,
                borderRadius: '50%',
                background: '#fff',
                boxShadow: '0 1px 2px rgba(0,0,0,0.35)',
                transform: enabled ? 'translateX(16px)' : 'translateX(0)',
                transition: 'transform 140ms ease',
              },
            }),
          ),
        ),
      )
    }

    /** 面板底部提示：区分“只过滤菜单”与“宿主也会拒绝执行”。 */
    function hostHint(title) {
      if (hostState === 'ok') {
        return '停用的' + title + '不会出现在斜杠菜单里，宿主也会直接拒绝执行（状态已落盘到本机）。'
      }
      if (hostState === 'fail') {
        return '停用的' + title + '不会出现在斜杠菜单里；本机同步失败，宿主拦截可能未生效（重启 DSH 后重新打开面板即可同步）。'
      }
      return '停用的' + title + '不会出现在斜杠菜单里；正在同步到本机…'
    }

    /** 页面级浮层里的开关面板（shell.overlay，避免被 composer 裁切）。 */
    function Panel(props) {
      const bridge = props && props.cmdSkillToggles
      useStore()
      const category = store.open
      const [query, setQuery] = React.useState('')
      const toastNode = store.toast
        ? h('div', {
            key: 'toast',
            'data-cmd-skill-toast': '',
            style: {
              position: 'fixed',
              left: '50%',
              bottom: 96,
              transform: 'translateX(-50%)',
              zIndex: 902,
              maxWidth: 'min(520px, calc(100vw - 32px))',
              padding: '8px 14px',
              borderRadius: 999,
              border: BORDER,
              background: 'var(--dsw-alias-bg-elevated, var(--dsw-alias-bg-base, #1f2026))',
              color: PRIMARY,
              fontSize: 12,
              lineHeight: '18px',
              boxShadow: '0 10px 30px rgba(0,0,0,0.38)',
              pointerEvents: 'none',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            },
          }, store.toast)
        : null

      React.useEffect(() => { setQuery('') }, [category, store.sessionId])
      React.useEffect(() => {
        if (!category) return undefined
        const onKey = event => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            bridge.close()
          }
        }
        window.addEventListener('keydown', onKey, true)
        return () => window.removeEventListener('keydown', onKey, true)
      }, [category, bridge])

      if (!bridge) return toastNode
      if (!category) return toastNode

      const items = Array.isArray(store[category]) ? store[category] : []
      const disabledSet = store.disabled[category]
      const enabledCount = items.reduce((n, item) => n + (disabledSet && disabledSet.has(item.name) ? 0 : 1), 0)
      const normalizedQuery = query.trim().toLowerCase()
      const shown = normalizedQuery
        ? items.filter(item => (item.name + ' ' + (item.label || '') + ' ' + (item.description || '')).toLowerCase().indexOf(normalizedQuery) >= 0)
        : items
      const title = category === 'commands' ? '指令' : '技能'
      const geometry = panelGeometry(store.anchor)

      const backdrop = h('div', {
        key: 'backdrop',
        'data-cmd-skill-backdrop': '',
        onClick: () => bridge.close(),
        style: { position: 'fixed', inset: 0, zIndex: 900, background: 'transparent' },
      })

      const bulkButton = (label, enabled) => h('button', {
        type: 'button',
        disabled: items.length === 0,
        title: '只切换开关，不会逐个执行',
        onClick: () => bridge.setAll(category, enabled),
        style: {
          height: 24,
          padding: '0 8px',
          border: BORDER,
          borderRadius: 6,
          background: 'transparent',
          color: items.length === 0 ? MUTED : 'var(--dsw-alias-label-secondary, rgba(255,255,255,0.74))',
          fontSize: 12,
          cursor: items.length === 0 ? 'default' : 'pointer',
          whiteSpace: 'nowrap',
        },
      }, label)

      return h(React.Fragment, null,
        backdrop,
        toastNode,
        h('div', {
          key: 'panel',
          role: 'dialog',
          'aria-label': title + '开关',
          'data-cmd-skill-panel': category,
          style: {
            position: 'fixed',
            left: geometry.left,
            bottom: geometry.bottom,
            zIndex: 901,
            width: geometry.width,
            maxHeight: 'min(60vh, 560px)',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
            borderRadius: 14,
            border: BORDER,
            background: 'var(--dsw-alias-bg-elevated, var(--dsw-alias-bg-base, #1f2026))',
            color: PRIMARY,
            boxShadow: '0 18px 56px rgba(0,0,0,0.42)',
            fontFamily: 'inherit',
          },
        },
          h('div', {
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              padding: '12px 14px',
              borderBottom: BORDER,
              flex: '0 0 auto',
            },
          },
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2, flex: '1 1 auto', minWidth: 0 } },
              h('div', { style: { fontSize: 14, fontWeight: 600, color: PRIMARY } }, title + '开关'),
              h('div', { style: { fontSize: 12, color: MUTED } }, '已启用 ' + enabledCount + ' / ' + items.length + ' 项 · 点名称' + (category === 'commands' ? '执行' : '插入') + '，开关只控制 / 菜单'),
            ),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flex: '0 0 auto' } },
              bulkButton('全部启用', true),
              bulkButton('全部停用', false),
              h('button', {
                type: 'button',
                title: '关闭',
                'aria-label': '关闭',
                onClick: () => bridge.close(),
                style: {
                  width: 24,
                  height: 24,
                  border: 'none',
                  borderRadius: 6,
                  background: 'transparent',
                  color: MUTED,
                  fontSize: 18,
                  lineHeight: '20px',
                  cursor: 'pointer',
                },
              }, '×'),
            ),
          ),

          h('div', { style: { padding: '10px 14px 0', flex: '0 0 auto' } },
            h('input', {
              type: 'search',
              value: query,
              placeholder: '筛选' + title + '…',
              onChange: event => setQuery(event.target.value),
              style: {
                width: '100%',
                boxSizing: 'border-box',
                height: 30,
                padding: '0 10px',
                borderRadius: 8,
                border: BORDER,
                background: 'transparent',
                color: PRIMARY,
                fontSize: 13,
                outline: 'none',
              },
            }),
          ),

          h('div', { style: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', padding: '6px 8px 10px' } },
            store.loading
              ? h('div', { style: { padding: '22px 12px', textAlign: 'center', color: MUTED, fontSize: 13 } }, '正在读取…')
              : store.error
                ? h('div', { style: { padding: '20px 12px', textAlign: 'center', color: 'var(--dsw-alias-label-danger, #ff7b72)', fontSize: 13 } },
                    store.error,
                    h('div', { style: { marginTop: 8 } },
                      h('button', {
                        type: 'button',
                        onClick: () => { void bridge.refresh(category, store.sessionId) },
                        style: { height: 26, padding: '0 10px', borderRadius: 6, border: BORDER, background: 'transparent', color: PRIMARY, fontSize: 12, cursor: 'pointer' },
                      }, '重试'),
                    ),
                  )
                : shown.length === 0
                  ? h('div', { style: { padding: '22px 12px', textAlign: 'center', color: MUTED, fontSize: 13 } },
                      items.length === 0 ? '没有可开关的' + title : '没有匹配的' + title)
                  : shown.map(item => h(PanelRow, {
                      key: item.name,
                      item,
                      category,
                      enabled: !(disabledSet && disabledSet.has(item.name)),
                      onToggle: () => bridge.toggleItem(category, item.name),
                      onInvoke: () => bridge.invoke(category, store.sessionId, item),
                    })),
          ),

          h('div', { style: { flex: '0 0 auto', padding: '8px 14px 10px', borderTop: BORDER, color: MUTED, fontSize: 11, lineHeight: '16px' } },
            h('div', null, '点条目名称 = ' + (category === 'commands' ? '立即执行该指令' : '把该技能插入输入框') + '；右侧开关只控制是否出现在 / 菜单。'),
            h('div', { style: { marginTop: 4 } }, hostHint(title)),
          ),
        ),
      )
    }

    return {
      name: 'dsh-command-skill-toggles',
      inject: ['slots'],
      apply(ctx) {
        const bridge = {
          ctx,
          open: (category, sessionId) => openPanel(ctx, category, sessionId),
          close: closePanel,
          toggle: (category, sessionId, anchor) => togglePanel(ctx, category, sessionId, anchor),
          toggleItem,
          invoke: (category, sessionId, item) => invokeItem(ctx, category, sessionId, item),
          setAll,
          refresh: (category, sessionId) => refresh(ctx, category, sessionId),
        }

        try {
          ctx.inject(['commandUi'], scope => {
            try {
              scope.effect(() => patchCommandUi(scope.commandUi), 'command-skill-toggles: command catalog')
            } catch (_) { /* 保持原生 */ }
          })
        } catch (_) { /* 保持原生 */ }

        try {
          ctx.inject(['inputTriggers'], scope => {
            try {
              scope.effect(() => {
                const cleanup = patchInputTriggers(scope.inputTriggers)
                let tries = 0
                const timer = setInterval(() => {
                  tries += 1
                  patchKnownSkillSources(scope.inputTriggers)
                  if (tries >= 20) clearInterval(timer)
                }, 250)
                return () => { clearInterval(timer); cleanup() }
              }, 'command-skill-toggles: skill sources')
            } catch (_) { /* 保持原生 */ }
          })
        } catch (_) { /* 保持原生 */ }

        try {
          ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
            name: 'conversation.input.dock',
            id: 'command-skill-toggles-buttons',
            order: 30,
            inject: () => ({ cmdSkillToggles: bridge }),
          }, DockButtons))
        } catch (_) { /* 槽位不可用时保持原生 */ }

        try {
          ctx.slots.inject('conversation.hero.options', () => ctx.slots.register({
            name: 'conversation.hero.options',
            id: 'command-skill-toggles-hero',
            order: 10,
            inject: sessionId => ({ sessionId, cmdSkillToggles: bridge }),
          }, HeroButtons))
        } catch (_) { /* 槽位不可用时保持原生 */ }

        try {
          ctx.slots.inject('shell.overlay', () => ctx.slots.register({
            name: 'shell.overlay',
            id: 'command-skill-toggles-panel',
            order: 600,
            inject: () => ({ cmdSkillToggles: bridge }),
          }, Panel))
        } catch (_) { /* 槽位不可用时保持原生 */ }
      },
    }
  },
})
