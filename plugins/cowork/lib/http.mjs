/**
 * cowork/lib/http.mjs — 零依赖 HTTP 工具
 * 职责：JSON POST（超时 + 指数退避重试）、通用重试包装、SSE 流解析。
 * 只用全局 fetch 与 AbortController；本模块不打印日志、不读文件。
 *
 * 约定：
 * - 收到 HTTP 响应（无论状态码）时返回 { status, headers, json, text }，由上层判断；
 * - 传输层失败（超时 / 断网 / 主动取消）才抛出中文错误；
 * - 超时错误信息包含 URL 与已等待耗时，便于排查；主动取消的错误不重试。
 */

const DEFAULT_TIMEOUT_MS = 180000
const DEFAULT_RETRIES = 1
const DEFAULT_BASE_DELAY_MS = 500
const MAX_BACKOFF_MS = 15000

/** 内部：等待指定毫秒。 */
function sleep(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms)
  })
}

/** 内部：把 HeadersInit（普通对象 / 数组 / Headers）归一化为普通对象。 */
function normalizeHeaders(input) {
  const out = {}
  if (!input) return out
  if (Array.isArray(input)) {
    for (const pair of input) {
      if (Array.isArray(pair) && pair.length >= 2) out[String(pair[0])] = String(pair[1])
    }
    return out
  }
  if (typeof input.forEach === 'function') {
    input.forEach(function (value, key) { out[key] = String(value) })
    return out
  }
  for (const key of Object.keys(input)) out[key] = String(input[key])
  return out
}

/** 内部：合并请求头，同名（大小写不敏感）以后者为准。 */
function mergeHeaders(base, extra) {
  const out = {}
  const seen = {}
  function put(key, value) {
    const lower = key.toLowerCase()
    if (Object.prototype.hasOwnProperty.call(seen, lower)) delete out[seen[lower]]
    seen[lower] = key
    out[key] = value
  }
  for (const key of Object.keys(base)) put(key, base[key])
  for (const key of Object.keys(extra)) put(key, extra[key])
  return out
}

/** 内部：正整数归一化（超时 / 退避延迟兜底）。 */
function positiveInteger(value, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.floor(n)
}

/** 内部：重试次数归一化（允许 0）。 */
function nonNegativeInteger(value, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return fallback
  return Math.floor(n)
}

/** 内部：确定性指数退避（无随机抖动，便于测试复现）。 */
function backoffDelay(attempt, baseDelayMs) {
  const base = positiveInteger(baseDelayMs, DEFAULT_BASE_DELAY_MS)
  const factor = Math.pow(2, Math.max(0, attempt))
  return Math.min(MAX_BACKOFF_MS, Math.floor(base * factor))
}

/** 内部：429 / 5xx 视为可重试状态。 */
function isRetryableStatus(status) {
  return status === 429 || status >= 500
}

/** 内部：错误是否可重试（主动取消一律不重试）。 */
function isRetryableError(error) {
  if (!error || typeof error !== 'object') return false
  if (error.code === 'EABORTED') return false
  return error.retryable !== false
}

/** 内部：单次 POST 尝试，内置超时与外部 signal 联动。 */
async function fetchOnce(url, payload, headers, timeoutMs, externalSignal) {
  const controller = new AbortController()
  let timedOut = false
  const onExternalAbort = function () {
    try { controller.abort() } catch (error) { /* 忽略重复取消 */ }
  }
  if (externalSignal) {
    if (externalSignal.aborted) onExternalAbort()
    else if (typeof externalSignal.addEventListener === 'function') {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }
  }
  let timer = null
  if (timeoutMs > 0) {
    timer = setTimeout(function () {
      timedOut = true
      try { controller.abort() } catch (error) { /* 忽略重复取消 */ }
    }, timeoutMs)
  }
  const startedAt = Date.now()
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: headers,
      body: payload,
      signal: controller.signal,
    })
    const text = await response.text()
    let json = null
    if (text) {
      try { json = JSON.parse(text) } catch (error) { json = null }
    }
    const responseHeaders = {}
    if (response.headers && typeof response.headers.forEach === 'function') {
      response.headers.forEach(function (value, key) { responseHeaders[key] = value })
    }
    return { status: response.status, headers: responseHeaders, json: json, text: text }
  } catch (error) {
    const elapsedMs = Date.now() - startedAt
    if (timedOut) {
      const timeoutError = new Error('请求超时：' + url + '（已等待 ' + elapsedMs + 'ms，超时上限 ' + timeoutMs + 'ms）')
      timeoutError.name = 'TimeoutError'
      timeoutError.code = 'ETIMEDOUT'
      timeoutError.url = url
      timeoutError.elapsedMs = elapsedMs
      timeoutError.retryable = true
      throw timeoutError
    }
    if (externalSignal && externalSignal.aborted) {
      const abortError = new Error('请求已取消：' + url + '（已等待 ' + elapsedMs + 'ms）')
      abortError.name = 'AbortError'
      abortError.code = 'EABORTED'
      abortError.url = url
      abortError.elapsedMs = elapsedMs
      abortError.retryable = false
      throw abortError
    }
    const networkError = new Error('网络请求失败：' + url + '（' + (error && error.message ? error.message : String(error)) + '，已等待 ' + elapsedMs + 'ms）')
    networkError.name = 'NetworkError'
    networkError.code = (error && error.code) || 'ENETWORK'
    networkError.cause = error
    networkError.url = url
    networkError.elapsedMs = elapsedMs
    networkError.retryable = true
    throw networkError
  } finally {
    if (timer) clearTimeout(timer)
    if (externalSignal && typeof externalSignal.removeEventListener === 'function') {
      externalSignal.removeEventListener('abort', onExternalAbort)
    }
  }
}

/**
 * 发送 JSON POST 请求。
 * @param {string} url 目标地址
 * @param {any} body 请求体（自动 JSON.stringify）
 * @param {{headers?:any, timeoutMs?:number, signal?:AbortSignal, retries?:number, baseDelayMs?:number}} [opts]
 * @returns {Promise<{status:number, headers:Object, json:any|null, text:string}>}
 *   注意：只要收到 HTTP 响应就返回结构（含 429 / 5xx）；传输层失败才抛错。
 */
export async function postJSON(url, body, opts) {
  const options = opts || {}
  const target = String(url == null ? '' : url).trim()
  if (!target) throw new Error('postJSON 缺少请求地址 url')
  let payload
  try {
    payload = JSON.stringify(body === undefined ? {} : body)
  } catch (error) {
    throw new Error('postJSON 请求体无法序列化为 JSON：' + (error && error.message ? error.message : String(error)))
  }
  const headers = mergeHeaders(
    { 'content-type': 'application/json', accept: 'application/json' },
    normalizeHeaders(options.headers)
  )
  const timeoutMs = positiveInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS)
  const retries = nonNegativeInteger(options.retries, DEFAULT_RETRIES)
  const baseDelayMs = positiveInteger(options.baseDelayMs, DEFAULT_BASE_DELAY_MS)
  const externalSignal = options.signal
  let lastError = null
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (externalSignal && externalSignal.aborted) {
      const abortedError = new Error('请求已取消：' + target)
      abortedError.code = 'EABORTED'
      abortedError.retryable = false
      throw abortedError
    }
    try {
      const result = await fetchOnce(target, payload, headers, timeoutMs, externalSignal)
      if (!isRetryableStatus(result.status) || attempt >= retries) return result
      await sleep(backoffDelay(attempt, baseDelayMs))
    } catch (error) {
      lastError = error
      if (!isRetryableError(error) || attempt >= retries) throw error
      await sleep(backoffDelay(attempt, baseDelayMs))
    }
  }
  if (lastError) throw lastError
  throw new Error('postJSON 未获得响应：' + target)
}

/**
 * 通用重试包装。
 * @param {(attempt:number) => any} fn 实际执行函数（attempt 从 0 开始）
 * @param {{retries?:number, baseDelayMs?:number, shouldRetry?:(error:any, attempt:number)=>boolean, onRetry?:(error:any, attempt:number)=>void}} [opts]
 * @returns {Promise<any>} fn 的成功返回值；重试耗尽后抛出最后一次错误。
 */
export async function withRetry(fn, opts) {
  if (typeof fn !== 'function') throw new Error('withRetry 需要一个可执行函数')
  const options = opts || {}
  const retries = nonNegativeInteger(options.retries, 0)
  const baseDelayMs = positiveInteger(options.baseDelayMs, DEFAULT_BASE_DELAY_MS)
  const shouldRetry = typeof options.shouldRetry === 'function' ? options.shouldRetry : function () { return true }
  const onRetry = typeof options.onRetry === 'function' ? options.onRetry : null
  let lastError = null
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await fn(attempt)
    } catch (error) {
      lastError = error
      if (attempt >= retries) break
      let retryable = true
      try { retryable = shouldRetry(error, attempt) !== false } catch (inner) { retryable = false }
      if (!retryable) break
      if (onRetry) {
        try { onRetry(error, attempt) } catch (inner) { /* 回调异常不影响重试 */ }
      }
      await sleep(backoffDelay(attempt, baseDelayMs))
    }
  }
  throw lastError || new Error('withRetry 执行失败')
}

/** 内部：从入参中取出可读取的流（兼容 Response 与 ReadableStream）。 */
function readStreamOf(stream) {
  if (!stream) return null
  if (typeof stream.getReader === 'function') return stream
  if (stream.body && typeof stream.body.getReader === 'function') return stream.body
  return null
}

/** 内部：查找下一个 SSE 事件块边界（空行分隔）。 */
function findBlockBoundary(buffer) {
  const lf = buffer.indexOf('\n\n')
  const crlf = buffer.indexOf('\r\n\r\n')
  if (crlf >= 0 && (lf < 0 || crlf < lf)) return { index: crlf, length: 4 }
  if (lf >= 0) return { index: lf, length: 2 }
  return null
}

/** 内部：解析单个 SSE 事件块为 { event, data }；空块返回 null。 */
function parseEventBlock(block) {
  const lines = String(block == null ? '' : block).split('\n')
  let event = ''
  const dataLines = []
  for (let rawLine of lines) {
    if (rawLine.endsWith('\r')) rawLine = rawLine.slice(0, -1)
    if (!rawLine) continue
    if (rawLine.charAt(0) === ':') continue
    let field = rawLine
    let value = ''
    const colon = rawLine.indexOf(':')
    if (colon >= 0) {
      field = rawLine.slice(0, colon)
      value = rawLine.slice(colon + 1)
      if (value.charAt(0) === ' ') value = value.slice(1)
    }
    if (field === 'event') event = value
    else if (field === 'data') dataLines.push(value)
  }
  if (!event && dataLines.length === 0) return null
  return { event: event || 'message', data: dataLines.join('\n') }
}

/**
 * 把 fetch 返回的 ReadableStream 解析成 SSE 事件。
 * @param {ReadableStream|Response} stream fetch 的响应体或整个 Response
 * @returns {AsyncGenerator<{event:string, data:string}>}
 */
export async function* parseSSE(stream) {
  const readable = readStreamOf(stream)
  if (!readable) throw new Error('parseSSE 需要 fetch 响应体（ReadableStream）')
  const reader = readable.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  try {
    while (true) {
      const step = await reader.read()
      if (step.done) break
      buffer += decoder.decode(step.value, { stream: true })
      let boundary = findBlockBoundary(buffer)
      while (boundary) {
        const block = buffer.slice(0, boundary.index)
        buffer = buffer.slice(boundary.index + boundary.length)
        const parsed = parseEventBlock(block)
        if (parsed) yield parsed
        boundary = findBlockBoundary(buffer)
      }
    }
    buffer += decoder.decode()
    const tailEvent = parseEventBlock(buffer)
    if (tailEvent) yield tailEvent
  } finally {
    try { reader.releaseLock() } catch (error) { /* 已释放则忽略 */ }
  }
}
