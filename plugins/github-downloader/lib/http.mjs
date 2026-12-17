import { createHash } from 'node:crypto'
import { DownloadError, fail, redact } from './errors.mjs'

const USER_AGENT = 'dsh-github-downloader/1.0'
export const GITHUB_ACCEPT = 'application/vnd.github+json'

function abortError() {
  return new DownloadError('下载已取消。', 'github/cancelled')
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError())
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, Math.max(0, ms))
    const onAbort = () => {
      clearTimeout(timer)
      cleanup()
      reject(abortError())
    }
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

function messageFromBody(text) {
  const raw = String(text || '').trim()
  if (!raw) return ''
  try {
    const data = JSON.parse(raw)
    if (data && typeof data.message === 'string') return data.message.slice(0, 300)
  } catch {
    /* 不是 JSON 就用原文 */
  }
  return raw.replace(/\s+/g, ' ').slice(0, 300)
}

export function createHttpClient({
  fetchImpl = globalThis.fetch,
  token = '',
  timeoutMs = 60000,
  retries = 2,
  userAgent = USER_AGENT,
  logger = null,
  proxy = null,
  onProxyUse = null,
} = {}) {
  if (typeof fetchImpl !== 'function') fail('github/network', '当前运行环境没有可用的 fetch。')
  const secrets = [token].filter(Boolean)
  const maxRetries = Math.max(0, Math.min(6, Math.floor(Number(retries) || 0)))
  const timeout = Math.max(5000, Math.min(15 * 60 * 1000, Math.floor(Number(timeoutMs) || 60000)))
  const proxyEnabled = Boolean(proxy && proxy.enabled !== false && typeof proxy.preferFor === 'function')

  function isNetworkFailure(error) {
    if (!(error instanceof DownloadError)) return true
    return error.code === 'github/network' || error.code === 'github/timeout'
  }

  function decorate(error, original) {
    if (!original) return error
    const cause = redact(original?.message || String(original), secrets).slice(0, 200)
    if (error instanceof DownloadError) return new DownloadError(error.message + '（直连失败：' + cause + '）', error.code)
    return error
  }

  function noteProxyUse(kind, url) {
    try {
      onProxyUse?.({ kind, url: String(url) })
    } catch {
      /* 记录失败不影响下载 */
    }
  }

  function buildHeaders(extra = {}) {
    const headers = { 'user-agent': userAgent, accept: GITHUB_ACCEPT, ...extra }
    if (token && !headers.authorization && !headers.Authorization) headers.authorization = 'Bearer ' + token
    return headers
  }

  function withToken(nextToken) {
    return createHttpClient({
      fetchImpl,
      token: nextToken || '',
      timeoutMs: timeout,
      retries: maxRetries,
      userAgent,
      logger,
      proxy,
      onProxyUse,
    })
  }

  async function rawFetch(url, { method = 'GET', headers = {}, body, signal, redirect = 'follow' } = {}) {
    const controller = new AbortController()
    let timedOut = false
    const onAbort = () => controller.abort(abortError())
    if (signal) {
      if (signal.aborted) throw abortError()
      signal.addEventListener('abort', onAbort, { once: true })
    }
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error('timeout'))
    }, timeout)
    try {
      return await fetchImpl(url, { method, headers: buildHeaders(headers), body, signal: controller.signal, redirect })
    } catch (error) {
      if (signal && signal.aborted) throw abortError()
      if (timedOut) fail('github/timeout', '请求超时（' + Math.round(timeout / 1000) + ' 秒）：' + String(url))
      throw error
    } finally {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
    }
  }

  function statusError(status, headerGet, text) {
    const detail = messageFromBody(text)
    const remaining = headerGet('x-ratelimit-remaining')
    const reset = Number(headerGet('x-ratelimit-reset') || 0)
    const suffix = detail ? '：' + detail : ''
    if (status === 404) return new DownloadError('GitHub 返回 404：资源不存在，或私有库缺少 Token' + suffix, 'github/not-found')
    if (status === 401) return new DownloadError('GitHub 返回 401：Token 无效或已过期' + suffix, 'github/auth')
    if (status === 403 && remaining === '0') {
      const when = reset ? new Date(reset * 1000).toLocaleString('zh-CN') : '稍后'
      return new DownloadError('GitHub API 限额已用完，重置时间约 ' + when + '；可填写 Token 提高限额。', 'github/rate-limit')
    }
    if (status === 403) return new DownloadError('GitHub 返回 403：没有权限（私有库请填 Token）' + suffix, 'github/forbidden')
    if (status === 429) {
      const error = new DownloadError('GitHub 返回 429：请求太频繁，稍后重试。' + suffix, 'github/rate-limit')
      error.retryable = true
      return error
    }
    if (status >= 500) {
      const error = new DownloadError('GitHub 服务器错误（HTTP ' + status + '）' + suffix, 'github/server')
      error.retryable = true
      return error
    }
    return new DownloadError('GitHub 请求失败（HTTP ' + status + '）' + suffix, 'github/http-' + status)
  }

  async function responseError(response) {
    let text = ''
    try {
      text = await response.text()
    } catch {
      text = ''
    }
    return statusError(response.status, (name) => response.headers.get(name), text)
  }

  async function request(url, options = {}) {
    const { signal } = options
    let lastNetworkError = null
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        const response = await rawFetch(url, options)
        if (response.ok) return response
        const error = await responseError(response)
        if (error.retryable && attempt < maxRetries) {
          const wait = Math.min(8000, 500 * 2 ** attempt) + Math.floor(Math.random() * 250)
          if (logger?.warn) logger.warn('[github-downloader] HTTP ' + response.status + '，' + wait + 'ms 后重试')
          await sleep(wait, signal)
          continue
        }
        throw error
      } catch (error) {
        if (error instanceof DownloadError) throw error
        if (signal && signal.aborted) throw abortError()
        lastNetworkError = error
        if (attempt < maxRetries) {
          const wait = Math.min(8000, 500 * 2 ** attempt)
          if (logger?.warn) logger.warn('[github-downloader] 网络失败，' + wait + 'ms 后重试：' + (error?.message ?? error))
          await sleep(wait, signal)
          continue
        }
      }
    }
    fail('github/network', '网络请求失败：' + redact(lastNetworkError?.message ?? lastNetworkError ?? '未知错误', secrets))
  }

  async function getJson(url, options = {}) {
    const headers = { accept: GITHUB_ACCEPT, ...(options.headers || {}) }
    try {
      const response = await request(url, { ...options, headers })
      try {
        return await response.json()
      } catch {
        fail('github/invalid-json', 'GitHub 返回的内容不是合法 JSON。')
      }
    } catch (error) {
      if (!proxyEnabled || !isNetworkFailure(error) || (options.signal && options.signal.aborted)) throw error
      return await proxiedJson(url, headers, options, error)
    }
  }

  async function proxiedJson(url, headers, options, original) {
    if (typeof proxy.preferFor === 'function') {
      try {
        await proxy.preferFor(url)
      } catch {
        /* 探测失败就走代理，让 proxyFetchText 报具体原因 */
      }
    }
    let payload
    try {
      payload = await proxy.proxyFetchText(url, { headers: buildHeaders(headers), timeoutMs: timeout, signal: options.signal })
    } catch (proxyError) {
      throw decorate(proxyError, original)
    }
    noteProxyUse('json', url)
    if (!payload.ok) {
      if (Number(payload.status) >= 400) {
        const headerGet = (name) => payload.headers?.[String(name).toLowerCase()] ?? payload.headers?.[name] ?? ''
        throw decorate(statusError(Number(payload.status), headerGet, payload.body || ''), original)
      }
      fail('github/network', '代理请求失败：' + (payload.error || '未知错误'))
    }
    try {
      return JSON.parse(payload.body)
    } catch {
      fail('github/invalid-json', 'GitHub 返回的内容不是合法 JSON。')
    }
  }

  async function directDownloadFile(url, filePath, { signal, headers = {}, onProgress } = {}) {
    const response = await request(url, { signal, headers, redirect: 'follow' })
    const totalBytes = Number(response.headers.get('content-length') || 0)
    const handle = await import('node:fs/promises').then((mod) => mod.open(filePath, 'w'))
    const hash = createHash('sha256')
    let bytes = 0
    try {
      if (!response.body) fail('github/empty-body', 'GitHub 返回了空响应。')
      for await (const chunk of response.body) {
        if (signal && signal.aborted) throw abortError()
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        await handle.write(buffer)
        hash.update(buffer)
        bytes += buffer.length
        if (typeof onProgress === 'function') onProgress({ bytes, totalBytes })
      }
    } finally {
      await handle.close().catch(() => {})
    }
    return {
      bytes,
      sha256: hash.digest('hex'),
      totalBytes,
      contentType: response.headers.get('content-type') || '',
      etag: response.headers.get('etag') || '',
    }
  }

  async function proxiedDownloadFile(url, filePath, { signal, headers = {}, onProgress } = {}, original) {
    let payload
    try {
      payload = await proxy.proxyDownload(url, filePath, {
        headers: buildHeaders(headers),
        timeoutMs: timeout,
        signal,
        onProgress,
      })
    } catch (proxyError) {
      throw decorate(proxyError, original)
    }
    noteProxyUse('download', url)
    if (!payload.ok) {
      if (Number(payload.status) >= 400) {
        const headerGet = (name) => payload.headers?.[String(name).toLowerCase()] ?? payload.headers?.[name] ?? ''
        throw statusError(Number(payload.status), headerGet, payload.body || '')
      }
      fail('github/network', '代理下载失败：' + (payload.error || '未知错误'))
    }
    return {
      bytes: Number(payload.bytes) || 0,
      sha256: payload.sha256 || '',
      totalBytes: Number(payload.totalBytes) || Number(payload.bytes) || 0,
      contentType: payload.headers?.['content-type'] || '',
      etag: payload.headers?.etag || '',
    }
  }

  async function downloadFile(url, filePath, { signal, headers = {}, onProgress } = {}) {
    let preferProxy = false
    if (proxyEnabled && typeof proxy.preferFor === 'function') {
      try {
        preferProxy = await proxy.preferFor(url)
      } catch {
        preferProxy = false
      }
    }
    if (preferProxy) return await proxiedDownloadFile(url, filePath, { signal, headers, onProgress }, null)
    try {
      return await directDownloadFile(url, filePath, { signal, headers, onProgress })
    } catch (error) {
      if (!proxyEnabled || !isNetworkFailure(error) || (signal && signal.aborted)) throw error
      return await proxiedDownloadFile(url, filePath, { signal, headers, onProgress }, error)
    }
  }

  return { request, getJson, downloadFile, withToken, get token() { return token } }
}
