/**
 * 模型提问桥接（SPEC 3.5 的姊妹模块）。
 *
 * `user-questions/request` 是 Agent 作用域的 waterfall：模型调用 ask_user_question 时，
 * 内置的「DSH 页面卡片」应答者负责弹卡。小贴在它之前（prepend）接管，让提问也出现在
 * 悬浮贴里，用户点选项即可回答；贴不在线 / 多问题 / 用户点「在页面回答」时交还页面。
 *
 * 语义：
 *   - 只接管「单条问题」且用户能点选项的场景；多问题整批交还页面（页面能一次问完）。
 *   - 贴在线时默认不超时，一直等用户；等待中贴掉线/隐藏/退出才交还页面。
 *   - 返回值必须是 { answers: [{ id, selected: string[] }] }，服务端会校验每题恰好一次。
 */
import crypto from 'node:crypto'

const DELEGATE = Symbol('xiaotie.question-delegate')
const ABORTED = Symbol('xiaotie.question-aborted')
const TIMED_OUT = Symbol('xiaotie.question-timeout')
const LOST = Symbol('xiaotie.question-overlay-lost')

const DEFAULT_TIMEOUT_MS = 0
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

/** 从提问请求里取会话 id。 */
export function sessionIdOfQuestion(request) {
  const agent = request && typeof request === 'object' ? request.agent : null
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

/** 只保留贴需要的字段；非法问题返回 null。 */
export function normalizeQuestion(question) {
  if (!question || typeof question !== 'object') return null
  const id = text(question.id)
  const body = text(question.question)
  if (id === '' || body === '') return null
  const out = { id, question: body }
  if (typeof question.detail === 'string' && question.detail !== '') out.detail = question.detail
  if (typeof question.header === 'string' && question.header !== '') out.header = question.header
  if (Array.isArray(question.options)) {
    const options = []
    for (const option of question.options) {
      if (!option || typeof option !== 'object') continue
      const label = text(option.label)
      if (label === '') continue
      const item = { label }
      if (typeof option.description === 'string' && option.description !== '') item.description = option.description
      options.push(item)
    }
    if (options.length > 0) out.options = options
  }
  if (question.multiSelect === true) out.multiSelect = true
  return out
}

/**
 * 创建提问桥。
 * @param {{
 *   config?: {takeoverQuestions?: boolean, questionTimeoutMs?: number},
 *   logger?: object,
 *   isOverlayOnline?: () => boolean,
 *   sessionTitle?: (sessionId: string) => string,
 *   onAdded?: (entry: object) => void,
 *   onRemoved?: (entry: object) => void,
 *   onFallback?: (entry: object) => void,
 *   now?: () => number,
 * }} [options]
 */
export function createQuestions(options) {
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

  const takeover = config.takeoverQuestions !== false
  const timeoutMs = Number.isFinite(config.questionTimeoutMs) && config.questionTimeoutMs > 0
    ? Math.trunc(config.questionTimeoutMs)
    : DEFAULT_TIMEOUT_MS

  /** @type {Map<string, object>} */
  const pending = new Map()

  function nowMs() {
    const value = clock()
    return Number.isFinite(value) ? Math.trunc(value) : Date.now()
  }

  function newId() {
    return 'q_' + crypto.randomBytes(8).toString('hex')
  }

  function safeNext(delegate) {
    if (typeof delegate !== 'function') return Promise.reject(questionError('no user-questions answerer accepted the request'))
    try {
      return delegate()
    } catch (error) {
      logger.warn('[小贴] 交还提问到 DSH 页面失败：' + errorText(error))
      return Promise.reject(error)
    }
  }

  function questionError(message) {
    const error = new Error(message)
    error.name = 'UserQuestionError'
    error.code = 'NO_PROVIDER'
    return error
  }

  function publicEntry(entry) {
    return {
      id: entry.id,
      callId: entry.callId,
      sessionId: entry.sessionId,
      sessionTitle: entry.sessionTitle,
      questions: entry.questions,
      requestedAt: entry.requestedAt,
      ageMs: Math.max(0, nowMs() - entry.requestedAt),
    }
  }

  /** 当前展示的提问（按发起时间取最早的一个）。 */
  function current() {
    let first = null
    for (const entry of pending.values()) {
      if (!first || (entry.requestedAt || 0) < (first.requestedAt || 0)) first = entry
    }
    return first ? publicEntry(first) : null
  }

  function count() {
    return pending.size
  }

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
            // 监听移除失败不影响结果
          }
          removeAbort = null
        }
        pending.delete(entry.id)
        try {
          onRemoved(entry)
        } catch (error) {
          logger.warn('[小贴] 提问移除回调失败：' + errorText(error))
        }
        resolve(value)
        return true
      }

      entry.finish = finish

      if (timeoutMs > 0) {
        timer = setTimeout(() => finish(TIMED_OUT), timeoutMs)
        if (timer && typeof timer.unref === 'function') timer.unref()
      }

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
        logger.warn('[小贴] 提问登记回调失败：' + errorText(error))
      }

      if (signal && signal.aborted) finish(ABORTED)
    })
  }

  /**
   * waterfall 应答者本体。
   * @param {object} request { questions, agent, signal, wait? }
   * @param {() => any} next 下游（DSH 页面卡片）
   */
  async function handle(request, next) {
    const delegate = typeof next === 'function' ? next : null
    try {
      if (!takeover) return await safeNext(delegate)
      if (!isOverlayOnline()) return await safeNext(delegate)
      if (!request || typeof request !== 'object') return await safeNext(delegate)
      const list = Array.isArray(request.questions) ? request.questions : []
      // 多问题必须整批回答，贴里做不好；直接交给页面，保证一次问完
      if (list.length !== 1) return await safeNext(delegate)
      const question = normalizeQuestion(list[0])
      if (!question) return await safeNext(delegate)

      const signal = request.signal && typeof request.signal === 'object' ? request.signal : null
      if (signal && signal.aborted) throw abortedError()

      const sessionId = sessionIdOfQuestion(request)
      const entry = {
        id: newId(),
        callId: request.wait && request.wait.callId != null ? String(request.wait.callId) : null,
        sessionId,
        sessionTitle: text(sessionTitle(sessionId)),
        questions: [question],
        requestedAt: nowMs(),
        finish: null,
      }

      logger.info('[小贴] 收到模型提问，已在贴内等待回答：' + question.question.slice(0, 40))

      const outcome = await waitForOutcome(entry, signal)

      if (outcome === DELEGATE || outcome === TIMED_OUT || outcome === LOST) {
        if (outcome === TIMED_OUT || outcome === LOST) {
          try {
            onFallback(entry)
          } catch (error) {
            logger.warn('[小贴] 提问交还回调失败：' + errorText(error))
          }
        }
        return await safeNext(delegate)
      }
      if (outcome === ABORTED) throw abortedError()
      if (outcome && Array.isArray(outcome.selected) && outcome.selected.length > 0) {
        return { answers: [{ id: question.id, selected: outcome.selected }] }
      }
      return await safeNext(delegate)
    } catch (error) {
      if (error && error.code === 'ASK_ABORTED') throw error
      logger.warn('[小贴] 提问桥接异常，已交还 DSH 页面：' + errorText(error))
      return await safeNext(delegate)
    }
  }

  function abortedError() {
    const error = new Error('ask_user_question was aborted before the user answered')
    error.name = 'UserQuestionError'
    error.code = 'ASK_ABORTED'
    return error
  }

  /**
   * 贴在选项上作答。
   * @param {string} id 待办 id
   * @param {string[]} selected 选中的选项 label
   */
  function answer(id, selected) {
    if (typeof id !== 'string' || id === '') return false
    if (!Array.isArray(selected)) return false
    const labels = selected.filter((label) => typeof label === 'string' && label !== '')
    if (labels.length === 0) return false
    const entry = pending.get(id)
    if (!entry || typeof entry.finish !== 'function') return false
    return entry.finish({ selected: labels }) === true
  }

  /** 「在页面回答」：把问题交还 DSH 页面。 */
  function release(id) {
    if (typeof id !== 'string' || id === '') return false
    const entry = pending.get(id)
    if (!entry || typeof entry.finish !== 'function') return false
    return entry.finish(DELEGATE) === true
  }

  function dispose() {
    const entries = Array.from(pending.values())
    for (const entry of entries) {
      try {
        if (typeof entry.finish === 'function') entry.finish(DELEGATE)
      } catch (error) {
        logger.warn('[小贴] 释放待办提问失败：' + errorText(error))
      }
    }
    pending.clear()
    return entries.length
  }

  return {
    handle,
    answer,
    release,
    current,
    count,
    dispose,
    timeoutMs,
    takeover,
  }
}
