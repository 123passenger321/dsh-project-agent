/**
 * 小贴会话状态模型（SPEC 3.3）。
 *
 * 维护 Map<会话 id, 状态对象>，把 DSH 的四类事件翻译成贴需要的展示字段：
 *   session/event        turn/start、turn/end、user/message、assistant/message、tool/result、approval/asked、approval/decided
 *   api-session/status   会话是否在运行（agent 运行状态）
 *   api-session/activity 仅新用户消息触发，用于刷新「最近活动」
 *   api-session/added    会话摘要（title / cwd），标题的第一优先来源
 *
 * 纯内存、无 IO、不依赖宿主：每个方法都对非法输入做防御，绝不抛异常。
 */

/** 事件类型 → 中文活动文案。 */
export const ACTIVITY_TEXT = {
  'turn/start': '开始本轮',
  'turn/end': '本轮结束',
  'user/message': '收到指令',
  'assistant/message': '生成回复',
  'assistant/stream': '生成回复',
  'tool/call': '调用工具',
  'tool/result': '工具完成',
  'step/start': '模型处理中',
  'approval/asked': '等待审批',
  'approval/decided': '审批已处理',
}

/** 事件族 → 中文文案：未逐个列出的子类型也能给出可读文案。 */
const ACTIVITY_FAMILY = [
  ['assistant/', '生成回复'],
  ['tool/', '调用工具'],
  ['step/', '模型处理中'],
]

/**
 * 取事件对应的中文活动文案。
 * 未列出的类型按族归类；日志/标题等纯记录事件返回空串（不改写界面上一条活动）。
 */
export function activityTextOf(type) {
  const key = typeof type === 'string' ? type.trim() : ''
  if (key === '') return ''
  if (Object.prototype.hasOwnProperty.call(ACTIVITY_TEXT, key)) return ACTIVITY_TEXT[key]
  for (const [prefix, label] of ACTIVITY_FAMILY) {
    if (key.startsWith(prefix)) return label
  }
  // session-log-*/session/* 等底层记录事件不是用户关心的「活动」，保持上一条
  return ''
}

/** 取路径最后一段，兼容 / 与 \\ 两种分隔符；空值返回空串。 */
export function basenameOf(value) {
  if (typeof value !== 'string' || value.trim() === '') return ''
  const parts = value.trim().split(/[\\/]+/).filter((part) => part !== '')
  return parts.length > 0 ? parts[parts.length - 1] : ''
}

/** 会话 id 前 8 位，作为标题的最后兜底。 */
export function shortSessionId(sessionId) {
  const id = typeof sessionId === 'string' ? sessionId : String(sessionId == null ? '' : sessionId)
  // 会话 id 通常形如 session-3de16c68-…：去掉前缀再截，避免标题变成 "session-"
  const body = id.startsWith('session-') ? id.slice('session-'.length) : id
  return body.slice(0, 8) || id.slice(0, 8)
}

/** 把可能来自宿主的各种时间值统一成毫秒时间戳；不认识就返回兜底值。 */
export function toEpochMs(value, fallback) {
  if (value instanceof Date) {
    const time = value.getTime()
    return Number.isFinite(time) ? time : fallback
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    // DSH 事件 time 一般是毫秒时间戳；只有落在 Unix 秒区间（1e9 ~ 1e11）的才按秒换算，
    // 其余（单测里的小数值、相对时间）原样保留，避免把 900ms 误读成 900s。
    if (value > 1e11) return Math.trunc(value)
    if (value > 1e9) return Math.trunc(value * 1000)
    return Math.trunc(value)
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const asNumber = Number(value)
    if (Number.isFinite(asNumber)) return toEpochMs(asNumber, fallback)
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

function readSessionId(session) {
  if (typeof session === 'string') return session
  if (!session || typeof session !== 'object') return ''
  const candidate = session.id != null ? session.id : session.sessionId
  if (typeof candidate === 'string') return candidate
  if (candidate == null) return ''
  return String(candidate)
}

function readCwd(session) {
  if (!session || typeof session !== 'object') return ''
  const meta = session.meta
  if (meta && typeof meta === 'object' && typeof meta.cwd === 'string') return meta.cwd
  if (typeof session.cwd === 'string') return session.cwd
  const header = session.header
  if (header && typeof header === 'object' && typeof header.cwd === 'string') return header.cwd
  return ''
}

function readSessionTitle(session) {
  if (!session || typeof session !== 'object') return ''
  if (typeof session.title === 'string' && session.title.trim() !== '') return session.title.trim()
  const meta = session.meta
  if (meta && typeof meta === 'object' && typeof meta.title === 'string' && meta.title.trim() !== '') {
    return meta.title.trim()
  }
  return ''
}

/**
 * 创建状态存储。
 * @param {{now?: () => number, maxSessions?: number}} [options]
 */
export function createStatusStore(options) {
  const opts = options && typeof options === 'object' ? options : {}
  const clock = typeof opts.now === 'function' ? opts.now : () => Date.now()
  const maxSessions = Number.isInteger(opts.maxSessions) && opts.maxSessions > 0 ? opts.maxSessions : 20
  /** 外部标题解析（通常是 sessionTitle 服务）；每 10 秒最多查一次，避免频繁折叠事件日志。 */
  const resolveTitle = typeof opts.resolveTitle === 'function' ? opts.resolveTitle : null
  const titleCache = new Map()

  /** @type {Map<string, object>} */
  const states = new Map()
  /** 来自 api-session/added 的标题（第一优先）。 @type {Map<string, string>} */
  const titles = new Map()
  /** 每个会话待处理审批的 id 集合，用于精确计数。 @type {Map<string, Set<string>>} */
  const pendingIds = new Map()
  /** 最近一次「任务完成」的序号与快照（贴据此弹完成提示）。 */
  let completionSeq = 0
  let lastCompletion = null

  function nowMs() {
    const value = clock()
    return Number.isFinite(value) ? Math.trunc(value) : Date.now()
  }

  /** 淘汰多余的会话：保留正在运行的、最近活动的，以及刚创建的那个。 */
  function prune(protectedId) {
    if (states.size <= maxSessions) return
    const removable = []
    for (const state of states.values()) {
      if (!state.running && state.id !== protectedId) removable.push(state)
    }
    removable.sort((a, b) => (a.activityAt || 0) - (b.activityAt || 0))
    while (states.size > maxSessions && removable.length > 0) {
      const victim = removable.shift()
      states.delete(victim.id)
      titles.delete(victim.id)
      pendingIds.delete(victim.id)
      titleCache.delete(victim.id)
    }
  }

  function ensure(sessionId, cwd, origin) {
    const id = typeof sessionId === 'string' ? sessionId : String(sessionId == null ? '' : sessionId)
    if (id === '') return null
    const workingDirectory = typeof cwd === 'string' ? cwd : ''
    const originText = typeof origin === 'string' ? origin : ''
    const existing = states.get(id)
    if (existing) {
      if (workingDirectory !== '') existing.cwd = workingDirectory
      if (originText !== '') existing.origin = originText
      return existing
    }
    const at = nowMs()
    const state = {
      id,
      title: '',
      cwd: workingDirectory,
      origin: originText,
      running: false,
      phase: 'idle',
      activity: '',
      activityAt: 0,
      phaseSince: at,
      lastEventType: '',
      lastEventAt: 0,
      pendingApprovals: 0,
    }
    states.set(id, state)
    prune(id)
    return state
  }

  /** 阶段切换：只在阶段真的变了时才重置 phaseSince；运行→空闲记一次「任务完成」。 */
  function switchPhase(state, running, at) {
    if (!state) return
    const startedAt = state.phaseSince || at
    const wasRunning = state.running === true
    const nextPhase = running ? 'working' : 'idle'
    state.running = running === true
    if (state.phase !== nextPhase) {
      state.phase = nextPhase
      state.phaseSince = at
    }
    if (wasRunning && !state.running && state.origin !== 'subagent') {
      completionSeq += 1
      lastCompletion = {
        seq: completionSeq,
        sessionId: state.id,
        title: titleOf(state.id),
        at,
        durationSec: Math.max(0, Math.round((at - startedAt) / 1000)),
      }
    }
  }

  /** 外部实时标题（通常是 sessionTitle 服务），带 10 秒缓存；取不到返回空串。 */
  function externalTitle(id) {
    if (resolveTitle === null) return ''
    const now = nowMs()
    const hit = titleCache.get(id)
    if (hit !== undefined && now - hit.at < 10000) return hit.value
    let value = ''
    try {
      const raw = resolveTitle(id)
      if (typeof raw === 'string') value = raw.trim()
    } catch (error) {
      value = ''
    }
    titleCache.set(id, { value, at: now })
    return value
  }

  /** 展示标题：实时 sessionTitle > api-session/added > 会话自带 title > cwd 的最后一段 > 会话 id 前 8 位。 */
  function titleOf(sessionId) {
    const id = typeof sessionId === 'string' ? sessionId : String(sessionId == null ? '' : sessionId)
    if (id === '') return ''
    // 实时标题优先：摘要里的标题可能比后续改名旧
    const external = externalTitle(id)
    if (external !== '') return external
    const fromSummary = titles.get(id)
    if (typeof fromSummary === 'string' && fromSummary !== '') return fromSummary
    const state = states.get(id)
    if (state && typeof state.title === 'string' && state.title !== '') return state.title
    if (state) {
      const base = basenameOf(state.cwd)
      if (base !== '') return base
    }
    return shortSessionId(id)
  }

  /** api-session/added：标题与 cwd 的权威来源。 */
  function applySessionSummary(summary) {
    if (!summary || typeof summary !== 'object') return
    const nested = summary.session && typeof summary.session === 'object' ? summary.session : null
    const rawId = summary.sessionId != null ? summary.sessionId : nested ? nested.id : summary.id
    const id = typeof rawId === 'string' ? rawId : rawId == null ? '' : String(rawId)
    if (id === '') return
    const cwd = typeof summary.cwd === 'string' ? summary.cwd : nested ? readCwd(nested) : ''
    const origin = typeof summary.origin === 'string'
      ? summary.origin
      : nested && nested.header && typeof nested.header.origin === 'string' ? nested.header.origin : ''
    const state = ensure(id, cwd, origin)
    const title = typeof summary.title === 'string' ? summary.title.trim() : nested ? readSessionTitle(nested) : ''
    if (title !== '') {
      titles.set(id, title)
      if (state) state.title = title
    }
    if (state && typeof cwd === 'string' && cwd !== '') state.cwd = cwd
  }

  /** session/event：全局事件流，负责活动文案、阶段校正与最近事件记录。 */
  function applySessionEvent(session, event) {
    const id = readSessionId(session)
    if (id === '') return
    const origin = session && session.header && typeof session.header.origin === 'string' ? session.header.origin : ''
    const state = ensure(id, readCwd(session), origin)
    if (!state) return
    const at = nowMs()
    const type = event && typeof event.type === 'string' ? event.type : ''
    state.lastEventType = type
    state.lastEventAt = at
    const sessionTitle = readSessionTitle(session)
    if (sessionTitle !== '' && !titles.has(id)) state.title = sessionTitle
    if (type === 'session/title') {
      // 用户/模型改标题：data.title 是权威标题
      const nextTitle = event && event.data && typeof event.data.title === 'string' ? event.data.title.trim() : ''
      if (nextTitle !== '') {
        titles.set(id, nextTitle)
        state.title = nextTitle
      }
    }
    const activity = activityTextOf(type)
    if (activity !== '') {
      state.activity = activity
      state.activityAt = at
    }
    if (type === 'turn/start') switchPhase(state, true, at)
    else if (type === 'turn/end') switchPhase(state, false, at)
  }

  /** api-session/status：agent 运行状态。 */
  function setRunning(sessionId, running) {
    const id = typeof sessionId === 'string' ? sessionId : String(sessionId == null ? '' : sessionId)
    if (id === '') return
    const state = ensure(id)
    const flag = running === true || (running && typeof running === 'object' && running.running === true)
    switchPhase(state, flag, nowMs())
  }

  /** api-session/activity：仅新用户消息触发。 */
  function touchActivity(sessionId, time) {
    const id = typeof sessionId === 'string' ? sessionId : String(sessionId == null ? '' : sessionId)
    if (id === '') return
    const state = ensure(id)
    if (!state) return
    const at = toEpochMs(time, nowMs())
    state.activity = ACTIVITY_TEXT['user/message']
    state.activityAt = at
    state.lastEventType = 'api-session/activity'
    state.lastEventAt = at
  }

  /** 插件侧主动改写活动文案（例如审批超时已交还 DSH 页面）。 */
  function setActivity(sessionId, activity, time) {
    const id = typeof sessionId === 'string' ? sessionId : String(sessionId == null ? '' : sessionId)
    if (id === '') return
    const value = typeof activity === 'string' ? activity.trim() : ''
    if (value === '') return
    const state = ensure(id)
    if (!state) return
    const at = toEpochMs(time, nowMs())
    state.activity = value
    state.activityAt = at
    state.lastEventType = 'xiaotie/activity'
    state.lastEventAt = at
  }

  function addPending(sessionId, approvalId) {
    const id = typeof sessionId === 'string' ? sessionId : String(sessionId == null ? '' : sessionId)
    if (id === '') return
    const state = ensure(id)
    if (!state) return
    const key = approvalId == null ? '' : String(approvalId)
    if (key === '') {
      state.pendingApprovals = (state.pendingApprovals || 0) + 1
      return
    }
    let bucket = pendingIds.get(id)
    if (!bucket) {
      bucket = new Set()
      pendingIds.set(id, bucket)
    }
    bucket.add(key)
    state.pendingApprovals = bucket.size
  }

  function removePending(sessionId, approvalId) {
    const id = typeof sessionId === 'string' ? sessionId : String(sessionId == null ? '' : sessionId)
    const state = states.get(id)
    if (!state) return
    const key = approvalId == null ? '' : String(approvalId)
    const bucket = pendingIds.get(id)
    if (bucket && key !== '') {
      bucket.delete(key)
      state.pendingApprovals = bucket.size
      return
    }
    state.pendingApprovals = Math.max(0, (state.pendingApprovals || 0) - 1)
  }

  /** 展示会话选择：优先运行中的，其次最近活动的；同类里优先主会话（非子代理）。 */
  function selectCurrent() {
    let runningPrimary = null
    let running = null
    let latestPrimary = null
    let latest = null
    for (const state of states.values()) {
      const primary = state.origin !== 'subagent'
      if (state.running) {
        if (primary) {
          if (!runningPrimary || (state.activityAt || 0) > (runningPrimary.activityAt || 0)) runningPrimary = state
        } else if (!running || (state.activityAt || 0) > (running.activityAt || 0)) {
          running = state
        }
        continue
      }
      if (primary) {
        if (!latestPrimary || (state.activityAt || 0) > (latestPrimary.activityAt || 0)) latestPrimary = state
      }
      if (!latest || (state.activityAt || 0) > (latest.activityAt || 0)) latest = state
    }
    return runningPrimary || running || latestPrimary || latest || null
  }

  function currentView(state) {
    if (!state) return null
    return {
      sessionId: state.id,
      title: titleOf(state.id),
      phase: state.phase === 'working' ? 'working' : 'idle',
      running: state.running === true,
      activity: typeof state.activity === 'string' ? state.activity : '',
      activityAt: state.activityAt || 0,
      phaseSince: state.phaseSince || 0,
      pendingApprovals: state.pendingApprovals || 0,
    }
  }

  function sessionView(state) {
    return {
      sessionId: state.id,
      title: titleOf(state.id),
      origin: state.origin || '',
      phase: state.phase === 'working' ? 'working' : 'idle',
      running: state.running === true,
      activity: typeof state.activity === 'string' ? state.activity : '',
      activityAt: state.activityAt || 0,
      phaseSince: state.phaseSince || 0,
      pendingApprovals: state.pendingApprovals || 0,
    }
  }

  /** 给桥用的快照：current + sessions（按 运行中/最近活动 排序）+ 最近一次完成。 */
  function snapshot() {
    const ordered = Array.from(states.values()).sort((a, b) => {
      const runningDelta = (b.running ? 1 : 0) - (a.running ? 1 : 0)
      if (runningDelta !== 0) return runningDelta
      return (b.activityAt || 0) - (a.activityAt || 0)
    })
    let runningCount = 0
    for (const state of ordered) {
      if (state.running) runningCount += 1
    }
    return {
      current: currentView(selectCurrent()),
      sessions: ordered.slice(0, maxSessions).map(sessionView),
      runningCount,
      completed: lastCompletion === null ? null : { ...lastCompletion },
    }
  }

  function getState(sessionId) {
    const id = typeof sessionId === 'string' ? sessionId : String(sessionId == null ? '' : sessionId)
    return states.get(id) || null
  }

  function reset() {
    states.clear()
    titles.clear()
    pendingIds.clear()
    titleCache.clear()
    completionSeq = 0
    lastCompletion = null
  }

  return {
    ensure,
    titleOf,
    applySessionSummary,
    applySessionEvent,
    setRunning,
    touchActivity,
    setActivity,
    addPending,
    removePending,
    selectCurrent,
    currentView,
    sessionView,
    snapshot,
    getState,
    reset,
    size: () => states.size,
  }
}
