/**
 * 审批桥接（SPEC 3.5）。
 *
 * 作为 waterfall 应答者挂在 'approval/request' 上（必须 prepend，否则排在内置应答者之后收不到请求）：
 *   ctx.on('approval/request', async (req, next) => outcome, { prepend: true })
 *
 * 语义（严格遵守）：
 *   - 贴不在线 / 未开启接管 / 请求非法 → 立刻 return next()，交给 DSH 页面弹窗；
 *   - 贴在线 → 生成 id 挂到待办，等待三者中最先发生的一个：
 *       bridge /decision 命中 → 采用该 decision；
 *       req.signal abort    → 返回 'cancelled'；
 *       兜底超时（默认 0=不限）/ 等待中贴掉线 → 移出待办并 return next()。
 *   - 返回值只能是 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'。
 *
 * 关键设计：贴在线时**不主动超时**，审批一直留在贴里等用户处理；
 * 只有贴被隐藏/退出/桥断开（心跳丢失）时才交还 DSH 页面，避免页面和贴同时弹、状态互相打架。
 *
 * 多请求并存按 id 区分；同一个 id 只结算一次，迟到的 /decision 一律视为过期（409 stale）。
 */
import crypto from 'node:crypto'

export const ALLOWED_DECISION = 'allowed-once'
export const REJECTED_DECISION = 'rejected'
export const DECISIONS = [ALLOWED_DECISION, REJECTED_DECISION]
export const OUTCOMES = ['allowed-once', 'rejected', 'cancelled', 'unavailable']

/** 内部哨兵：需要交还 DSH 页面（调用 next()）。 */
const DELEGATE = Symbol('xiaotie.delegate')
/** 内部哨兵：请求被撤销。 */
const ABORTED = Symbol('xiaotie.aborted')
/** 内部哨兵：等待超时。 */
const TIMED_OUT = Symbol('xiaotie.timeout')
/** 内部哨兵：等待期间贴掉线（隐藏/退出/桥断开）。 */
const LOST = Symbol('xiaotie.overlay-lost')

/** 兜底超时默认 0：贴在线时不主动交还页面，一直等用户处理。 */
const DEFAULT_TIMEOUT_MS = 0
/** 等待期间检查贴是否还在线的间隔。 */
const ONLINE_CHECK_MS = 2000

function text(value) {
  return typeof value === 'string' ? value : ''
}

function wrapLogger(logger) {
  const noop = () => {}
  if (!logger || typeof logger !== 'object') return { info: noop, warn: noop, error: noop }
  return {
    info: typeof logger.info === 'function' ? logger.info.bind(logger) : noop,
    warn: typeof logger.warn === 'function' ? logger.warn.bind(logger) : noop,
    error: typeof logger.error === 'function' ? logger.error.bind(logger) : noop,
  }
}

function errorText(error) {
  if (error && typeof error.message === 'string' && error.message !== '') return error.message
  return String(error)
}

/** 从审批请求里取会话 id：req.agent.session.id 优先，其次 req.agent.id。 */
export function sessionIdOfRequest(req) {
  const agent = req && typeof req === 'object' ? req.agent : null
  if (!agent || typeof agent !== 'object') return ''
  const session = agent.session && typeof agent.session === 'object' ? agent.session : null
  const fromSession = session ? (session.id != null ? session.id : session.sessionId) : null
  if (typeof fromSession === 'string' && fromSession !== '') return fromSession
  if (fromSession != null && fromSession !== '') return String(fromSession)
  const fromAgent = agent.id != null ? agent.id : agent.sessionId
  if (typeof fromAgent === 'string' && fromAgent !== '') return fromAgent
  if (fromAgent != null && fromAgent !== '') return String(fromAgent)
  return ''
}

/**
 * 创建审批桥。
 * @param {{
 *   config?: {takeoverApprovals?: boolean, approvalTimeoutMs?: number},
 *   logger?: object,
 *   isOverlayOnline?: () => boolean,
 *   sessionTitle?: (sessionId: string) => string,
 *   onAdded?: (entry: object) => void,
 *   onRemoved?: (entry: object) => void,
 *   now?: () => number,
 * }} [options]
 */
export function createApprovals(options) {
  const opts = options && typeof options === 'object' ? options : {}
  const config = opts.config && typeof opts.config === 'object' ? opts.config : {}
  const logger = wrapLogger(opts.logger)
  const clock = typeof opts.now === 'function' ? opts.now : () => Date.now()
  const isOverlayOnline = typeof opts.isOverlayOnline === 'function' ? opts.isOverlayOnline : () => false
  const hasOnlineProbe = typeof opts.isOverlayOnline === 'function'
  const sessionTitle = typeof opts.sessionTitle === 'function' ? opts.sessionTitle : () => ''
  const onAdded = typeof opts.onAdded === 'function' ? opts.onAdded : () => {}
  const onRemoved = typeof opts.onRemoved === 'function' ? opts.onRemoved : () => {}
  const onFallback = typeof opts.onFallback === 'function' ? opts.onFallback : () => {}

  const takeover = config.takeoverApprovals !== false
  const timeoutMs = Number.isFinite(config.approvalTimeoutMs) && config.approvalTimeoutMs > 0
    ? Math.trunc(config.approvalTimeoutMs)
    : DEFAULT_TIMEOUT_MS

  /** @type {Map<string, object>} */
  const pending = new Map()

  function nowMs() {
    const value = clock()
    return Number.isFinite(value) ? Math.trunc(value) : Date.now()
  }

  function newId() {
    return 'ap_' + crypto.randomBytes(8).toString('hex')
  }

  /** 安全地调用下游应答者；next 只允许调用一次。 */
  function safeNext(delegate) {
    if (typeof delegate !== 'function') return 'unavailable'
    try {
      return delegate()
    } catch (error) {
      logger.warn('[小贴] 交还 DSH 页面失败：' + errorText(error))
      return 'unavailable'
    }
  }

  /** 对外（/state）展示的待办条目。 */
  function publicEntry(entry) {
    return {
      id: entry.id,
      toolName: entry.toolName,
      reason: entry.reason,
      displayReason: entry.displayReason,
      callId: entry.callId,
      sessionId: entry.sessionId,
      sessionTitle: entry.sessionTitle,
      requestedAt: entry.requestedAt,
      ageMs: Math.max(0, nowMs() - entry.requestedAt),
    }
  }

  /** 待处理审批列表，按发起时间升序。 */
  function list() {
    return Array.from(pending.values())
      .sort((a, b) => (a.requestedAt || 0) - (b.requestedAt || 0))
      .map(publicEntry)
  }

  function pendingCount() {
    return pending.size
  }

  function countFor(sessionId) {
    const id = text(sessionId)
    if (id === '') return 0
    let total = 0
    for (const entry of pending.values()) {
      if (entry.sessionId === id) total += 1
    }
    return total
  }

  /**
   * 等待审批结果。注册后 pending 立即可见，因此 handle() 返回的 Promise 一建立，
   * /state 就能看到这条待办、/decision 也就能命中它。
   */
  function waitForOutcome(entry, signal) {
    return new Promise((resolve) => {
      let finished = false
      let timer = null
      let watchdog = null
      let removeAbort = null

      const finish = (value) => {
        if (finished) return false
        finished = true
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
        if (watchdog !== null) {
          clearInterval(watchdog)
          watchdog = null
        }
        if (typeof removeAbort === 'function') {
          try {
            removeAbort()
          } catch (error) {
            // 移除监听失败不影响结果
          }
          removeAbort = null
        }
        pending.delete(entry.id)
        try {
          onRemoved(entry)
        } catch (error) {
          logger.warn('[小贴] 审批移除回调失败：' + errorText(error))
        }
        resolve(value)
        return true
      }

      entry.finish = finish

      if (timeoutMs > 0) {
        timer = setTimeout(() => finish(TIMED_OUT), timeoutMs)
        if (timer && typeof timer.unref === 'function') timer.unref()
      }

      // 贴在线时一直等；等待中贴掉线（隐藏/退出/桥断开）才交还页面
      if (hasOnlineProbe) {
        watchdog = setInterval(() => {
          let online = false
          try {
            online = isOverlayOnline() === true
          } catch (error) {
            online = false
          }
          if (!online) finish(LOST)
        }, ONLINE_CHECK_MS)
        if (watchdog && typeof watchdog.unref === 'function') watchdog.unref()
      }

      if (signal && typeof signal.addEventListener === 'function') {
        const onAbort = () => finish(ABORTED)
        try {
          signal.addEventListener('abort', onAbort, { once: true })
          removeAbort = () => signal.removeEventListener('abort', onAbort)
        } catch (error) {
          removeAbort = null
        }
      }

      pending.set(entry.id, entry)
      try {
        onAdded(entry)
      } catch (error) {
        logger.warn('[小贴] 审批登记回调失败：' + errorText(error))
      }

      // 竞态兜底：监听注册之前 signal 就已经 abort
      if (signal && signal.aborted) finish(ABORTED)
    })
  }

  /**
   * waterfall 应答者本体。
   * @param {object} req 审批请求
   * @param {() => any} next 下游应答者（DSH 内置页面弹窗）
   */
  async function handle(req, next) {
    const delegate = typeof next === 'function' ? next : null
    try {
      // 1) 未开启接管 / 贴不在线 / 请求对象非法 → 一律交还 DSH 页面
      if (!takeover) return safeNext(delegate)
      if (!isOverlayOnline()) return safeNext(delegate)
      if (!req || typeof req !== 'object') return safeNext(delegate)

      const signal = req.signal && typeof req.signal === 'object' ? req.signal : null
      if (signal && signal.aborted) return 'cancelled'

      const sessionId = sessionIdOfRequest(req)
      const entry = {
        id: newId(),
        toolName: text(req.toolName),
        reason: text(req.reason),
        displayReason: text(req.displayReason),
        callId: req.callId == null ? null : req.callId,
        sessionId,
        sessionTitle: text(sessionTitle(sessionId)),
        requestedAt: nowMs(),
        finish: null,
      }

      logger.info('[小贴] 收到审批请求，已在贴内等待应答：' + (entry.toolName || '(未知工具)'))

      const outcome = await waitForOutcome(entry, signal)

      if (outcome === DELEGATE || outcome === TIMED_OUT || outcome === LOST) {
        if (outcome === TIMED_OUT || outcome === LOST) {
          try {
            onFallback(entry)
          } catch (error) {
            logger.warn('[小贴] 审批交还回调失败：' + errorText(error))
          }
        }
        return safeNext(delegate)
      }
      if (outcome === ABORTED) return 'cancelled'
      if (DECISIONS.indexOf(outcome) >= 0) return outcome
      return safeNext(delegate)
    } catch (error) {
      logger.warn('[小贴] 审批桥接异常，已交还 DSH 页面：' + errorText(error))
      return safeNext(delegate)
    }
  }

  /**
   * 贴点「允许 / 拒绝」后由桥调用。
   * @returns {boolean} true 命中；false 表示 id 不存在或已结算（桥回 409 stale）
   */
  function resolveDecision(id, decision) {
    if (typeof id !== 'string' || id === '') return false
    if (DECISIONS.indexOf(decision) < 0) return false
    const entry = pending.get(id)
    if (!entry || typeof entry.finish !== 'function') return false
    return entry.finish(decision) === true
  }

  /** 插件卸载：所有待办交还 DSH 页面，不返回超时/取消。 */
  function dispose() {
    const entries = Array.from(pending.values())
    for (const entry of entries) {
      try {
        if (typeof entry.finish === 'function') entry.finish(DELEGATE)
      } catch (error) {
        logger.warn('[小贴] 释放待办审批失败：' + errorText(error))
      }
    }
    pending.clear()
    return entries.length
  }

  return {
    handle,
    resolveDecision,
    list,
    pendingCount,
    countFor,
    dispose,
    timeoutMs,
    takeover,
  }
}
