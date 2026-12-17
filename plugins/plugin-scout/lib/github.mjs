/**
 * github.mjs —— GitHub REST / raw 访问层（W1）。
 *
 * 设计目标：
 * - 只用 node:* 内置模块，可注入 deps.fetch 完整离线测试；
 * - 所有预期失败返回 { ok:false, error:{ code, message } }，不 throw；
 * - 统一超时 + 内存缓存 + 限流（x-ratelimit-*）观测。
 *
 * 对外契约（docs/CONTRACT.md §3.2）：
 *   export function createGithub(deps, config)
 *   → { searchRepositories, getRepo, getHead, getRawFile, getJsonFile, rate, clearCache }
 */
import { Buffer } from 'node:buffer'

const DEFAULT_BASE_URL = 'https://api.github.com'
const DEFAULT_RAW_BASE = 'https://raw.githubusercontent.com'
const DEFAULT_TIMEOUT_MS = 20000
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000
const DEFAULT_MAX_BYTES = 524288
const DEFAULT_USER_AGENT = 'dsh-plugin-scout/1.0.0'
const RATE_FAILURE_STATUS = new Set([403, 429])

const trimSlash = (value) => String(value).replace(/\/+$/, '')
const intOrNull = (value) => {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? Math.trunc(n) : null
}
const positiveInt = (...candidates) => {
  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined || candidate === '') continue
    const n = Number(candidate)
    if (Number.isFinite(n) && n > 0) return Math.trunc(n)
  }
  return undefined
}
const nonNegativeInt = (...candidates) => {
  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined || candidate === '') continue
    const n = Number(candidate)
    if (Number.isFinite(n) && n >= 0) return Math.trunc(n)
  }
  return undefined
}

/** 统一失败对象；error 必须是可 JSON 序列化的纯对象。 */
function failure(code, message, extra = {}) {
  return { ok: false, error: { code, message, ...extra } }
}

function networkMessage(error) {
  const name = error?.name ?? ''
  const message = error?.message ?? String(error)
  if (name === 'TimeoutError' || name === 'AbortError' || /abort|timeout/i.test(message)) {
    return 'GitHub 请求超时或已取消'
  }
  return `GitHub 网络请求失败：${message}`
}

/** 把 GitHub 仓库对象归一化成契约里的 Repo 形状。 */
function mapRepo(item) {
  if (!item || typeof item !== 'object') return null
  const fullName = typeof item.full_name === 'string' ? item.full_name : ''
  const [ownerFromName, nameFromName] = fullName.split('/')
  const license = item.license && typeof item.license === 'object' ? item.license.spdx_id ?? item.license.key ?? null : null
  return {
    fullName,
    owner: typeof item.owner?.login === 'string' ? item.owner.login : ownerFromName ?? '',
    name: typeof item.name === 'string' ? item.name : nameFromName ?? '',
    description: typeof item.description === 'string' ? item.description : null,
    stars: intOrNull(item.stargazers_count) ?? 0,
    forks: intOrNull(item.forks_count) ?? 0,
    topics: Array.isArray(item.topics) ? item.topics.filter((topic) => typeof topic === 'string') : [],
    updatedAt: typeof item.updated_at === 'string' ? item.updated_at : null,
    pushedAt: typeof item.pushed_at === 'string' ? item.pushed_at : null,
    defaultBranch: typeof item.default_branch === 'string' && item.default_branch !== '' ? item.default_branch : 'main',
    archived: item.archived === true,
    license: typeof license === 'string' ? license : null,
    htmlUrl: typeof item.html_url === 'string' ? item.html_url : null,
    size: intOrNull(item.size) ?? 0,
  }
}

/** fullName 形如 owner/repo。 */
function isFullName(value) {
  return typeof value === 'string' && /^[^\s/]+\/[^\s/]+$/.test(value)
}

/** 逐段编码但保留路径分隔符（兼容分支名里的 /）。 */
function encodePathLike(value) {
  return String(value)
    .split('/')
    .filter((segment) => segment !== '')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

/**
 * 创建 GitHub 客户端。
 *
 * @param {{fetch?:Function, now?:()=>number, log?:object, env?:object, timeoutMs?:number, buildGitSpec?:Function}} deps
 * @param {{token?:string, baseUrl?:string, rawBase?:string, timeoutMs?:number, cacheTtlMs?:number, maxBytes?:number, userAgent?:string}} config
 */
export function createGithub(deps = {}, config = {}) {
  const dep = deps && typeof deps === 'object' ? deps : {}
  const cfg = config && typeof config === 'object' ? config : {}
  const fetchImpl = typeof dep.fetch === 'function' ? dep.fetch : globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('createGithub(deps): deps.fetch 或全局 fetch 必须是函数')
  }
  const now = typeof dep.now === 'function' ? dep.now : Date.now
  const log = dep.log && typeof dep.log === 'object' ? dep.log : console
  const env = dep.env && typeof dep.env === 'object' ? dep.env : {}

  const baseUrl = trimSlash(typeof cfg.baseUrl === 'string' && cfg.baseUrl !== '' ? cfg.baseUrl : DEFAULT_BASE_URL)
  const rawBase = trimSlash(typeof cfg.rawBase === 'string' && cfg.rawBase !== '' ? cfg.rawBase : DEFAULT_RAW_BASE)
  const timeoutMs = positiveInt(cfg.timeoutMs, dep.timeoutMs, DEFAULT_TIMEOUT_MS) ?? DEFAULT_TIMEOUT_MS
  const cacheTtlMs = nonNegativeInt(cfg.cacheTtlMs, DEFAULT_CACHE_TTL_MS) ?? DEFAULT_CACHE_TTL_MS
  const maxBytes = positiveInt(cfg.maxBytes, DEFAULT_MAX_BYTES) ?? DEFAULT_MAX_BYTES
  const userAgent = typeof cfg.userAgent === 'string' && cfg.userAgent !== '' ? cfg.userAgent : DEFAULT_USER_AGENT
  const token = (() => {
    if (typeof cfg.token === 'string' && cfg.token.trim() !== '') return cfg.token.trim()
    for (const key of ['GITHUB_TOKEN', 'DSH_GITHUB_TOKEN']) {
      if (typeof env[key] === 'string' && env[key].trim() !== '') return env[key].trim()
    }
    return null
  })()

  /** 内存缓存：key → { at, value }。 */
  const cache = new Map()
  /** 最近一次响应头里的限流信息；reset 用 epoch 毫秒。 */
  let rateState = { known: false, remaining: null, reset: null, limit: null }

  const cacheGet = (key) => {
    const hit = cache.get(key)
    if (!hit) return undefined
    if (cacheTtlMs <= 0 || now() - hit.at >= cacheTtlMs) {
      cache.delete(key)
      return undefined
    }
    return hit.value
  }
  const cacheSet = (key, value) => {
    if (cacheTtlMs <= 0) return
    cache.set(key, { at: now(), value })
  }

  /** 合并外部 signal 与超时 signal。 */
  const buildSignal = (external) => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    if (!external) return timeoutSignal
    if (typeof AbortSignal.any === 'function') return AbortSignal.any([timeoutSignal, external])
    const controller = new AbortController()
    const abort = (signal) => {
      if (!controller.signal.aborted) controller.abort(signal.reason)
    }
    for (const signal of [timeoutSignal, external]) {
      if (signal.aborted) {
        abort(signal)
        break
      }
      signal.addEventListener('abort', () => abort(signal), { once: true })
    }
    return controller.signal
  }

  const buildHeaders = (extra = {}) => {
    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': userAgent,
      ...extra,
    }
    if (token) headers.Authorization = `Bearer ${token}`
    return headers
  }

  /** 从响应头更新一次限流状态。 */
  const captureRate = (response) => {
    const headers = response?.headers
    if (!headers || typeof headers.get !== 'function') return
    const remaining = intOrNull(headers.get('x-ratelimit-remaining'))
    const resetSeconds = intOrNull(headers.get('x-ratelimit-reset'))
    const limit = intOrNull(headers.get('x-ratelimit-limit'))
    if (remaining === null && resetSeconds === null && limit === null) return
    rateState = {
      known: true,
      remaining,
      reset: resetSeconds === null ? null : resetSeconds * 1000,
      limit,
    }
  }

  const rate = () => ({ ...rateState })

  /** 非 2xx 响应 → 契约错误。 */
  const responseFailure = (response, url) => {
    const status = Number(response?.status) || 0
    if (RATE_FAILURE_STATUS.has(status) && rateState.known && rateState.remaining === 0) {
      const retryAt = rateState.reset === null ? null : new Date(rateState.reset).toISOString()
      return failure('rate-limit', `GitHub 限流额度已用尽，请稍后重试${retryAt ? `（重置时间 ${retryAt}）` : ''}`, { retryAt })
    }
    if (status === 404) return failure('not-found', `GitHub 资源不存在：${url}`)
    if (status === 401) return failure('auth', 'GitHub Token 无效或已过期（401）')
    if (status === 403) return failure('forbidden', 'GitHub 拒绝访问（403）')
    if (status === 422) return failure('invalid-query', 'GitHub 查询参数不合法（422）')
    if (status >= 500) return failure('server', `GitHub 服务端错误（HTTP ${status}）`)
    return failure('http', `GitHub 请求失败（HTTP ${status}）`)
  }

  /** 发请求并解析 JSON；成功结果缓存。 */
  const requestJson = async (url, { signal, accept } = {}) => {
    const cached = cacheGet(`json:${url}`)
    if (cached !== undefined) return { ok: true, value: cached, rate: rate(), cached: true }
    let response
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        headers: buildHeaders(accept ? { Accept: accept } : {}),
        signal: buildSignal(signal),
      })
    } catch (error) {
      if (log?.warn) log.warn('[plugin-scout] GitHub 请求失败', url, error?.message)
      return failure('network', networkMessage(error))
    }
    captureRate(response)
    if (!response || response.ok !== true) return responseFailure(response, url)
    let value
    try {
      value = await response.json()
    } catch (error) {
      return failure('protocol', `GitHub 返回的 JSON 无法解析：${error?.message ?? error}`)
    }
    cacheSet(`json:${url}`, value)
    return { ok: true, value, rate: rate() }
  }

  /** 读取文本响应，超过 maxBytes 截断。 */
  const requestRaw = async (url, { signal } = {}) => {
    const cached = cacheGet(`raw:${url}`)
    if (cached !== undefined) return { ok: true, ...cached, cached: true }
    let response
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        headers: buildHeaders({ Accept: 'text/plain' }),
        signal: buildSignal(signal),
      })
    } catch (error) {
      if (log?.warn) log.warn('[plugin-scout] GitHub raw 请求失败', url, error?.message)
      return failure('network', networkMessage(error))
    }
    captureRate(response)
    if (!response || response.ok !== true) return responseFailure(response, url)
    let buffer
    try {
      buffer = Buffer.from(await response.arrayBuffer())
    } catch (error) {
      return failure('network', networkMessage(error))
    }
    const truncated = buffer.byteLength > maxBytes
    const bytes = truncated ? maxBytes : buffer.byteLength
    // 截断可能切在多字节字符中间；decode 会产生替换符，这里直接去掉尾部替换符。
    const text = new TextDecoder('utf-8').decode(buffer.subarray(0, bytes)).replace(/\uFFFD+$/, '')
    const value = { text, bytes, truncated }
    cacheSet(`raw:${url}`, value)
    return { ok: true, ...value }
  }

  const mapItems = (items) => (Array.isArray(items) ? items.map(mapRepo).filter(Boolean) : [])

  /**
   * GitHub 仓库搜索。
   * @param {string} query GitHub 搜索词；非字符串抛 TypeError。
   * @param {{limit?:number, sort?:string, order?:'asc'|'desc', signal?:AbortSignal}} [opts]
   */
  async function searchRepositories(query, opts = {}) {
    if (typeof query !== 'string') throw new TypeError('searchRepositories(query): query 必须是字符串')
    const q = query.trim()
    if (q === '') return failure('invalid-query', 'GitHub 搜索词不能为空')
    const options = opts && typeof opts === 'object' ? opts : {}
    const limit = Math.min(100, Math.max(1, positiveInt(options.limit, 30) ?? 30))
    const params = new URLSearchParams({ q, per_page: String(limit) })
    if (typeof options.sort === 'string' && options.sort !== '') params.set('sort', options.sort)
    if (options.order === 'asc' || options.order === 'desc') params.set('order', options.order)
    const result = await requestJson(`${baseUrl}/search/repositories?${params.toString()}`, { signal: options.signal })
    if (!result.ok) return result
    const value = result.value && typeof result.value === 'object' ? result.value : {}
    if (!Array.isArray(value.items)) {
      return failure('protocol', 'GitHub 搜索响应缺少 items 数组')
    }
    const items = mapItems(value.items)
    const total = intOrNull(value.total_count) ?? items.length
    return { ok: true, items, total, rate: result.rate ?? rate(), cached: result.cached === true }
  }

  /**
   * 取仓库元数据。
   * @param {string} fullName owner/repo
   */
  async function getRepo(fullName) {
    if (typeof fullName !== 'string') throw new TypeError('getRepo(fullName): fullName 必须是字符串')
    if (!isFullName(fullName)) return failure('invalid-repo', `仓库名不合法：${fullName}`)
    const url = `${baseUrl}/repos/${fullName}`
    const cached = cacheGet(`repo:${fullName.toLowerCase()}`)
    if (cached !== undefined) return { ok: true, repo: cached, rate: rate(), cached: true }
    const result = await requestJson(url)
    if (!result.ok) return result
    const repo = mapRepo(result.value)
    if (!repo) return failure('protocol', `GitHub 仓库响应格式不正确：${fullName}`)
    cacheSet(`repo:${fullName.toLowerCase()}`, repo)
    return { ok: true, repo, rate: result.rate ?? rate() }
  }

  /** 取某个 ref 的 HEAD 提交；不传 ref 时用默认分支。 */
  async function getHead(fullName, ref) {
    if (typeof fullName !== 'string') throw new TypeError('getHead(fullName): fullName 必须是字符串')
    if (!isFullName(fullName)) return failure('invalid-repo', `仓库名不合法：${fullName}`)
    let branch = typeof ref === 'string' && ref.trim() !== '' ? ref.trim() : null
    if (branch === null) {
      const repoResult = await getRepo(fullName)
      if (!repoResult.ok) return repoResult
      branch = repoResult.repo.defaultBranch || 'main'
    }
    const url = `${baseUrl}/repos/${fullName}/commits/${encodePathLike(branch)}`
    const result = await requestJson(url)
    if (!result.ok) return result
    const data = result.value && typeof result.value === 'object' ? result.value : {}
    if (typeof data.sha !== 'string' || data.sha === '') {
      return failure('protocol', `GitHub 提交响应缺少 sha：${fullName}@${branch}`)
    }
    const date = data.commit?.author?.date ?? data.commit?.committer?.date ?? data.author?.date ?? null
    return {
      ok: true,
      commit: { sha: data.sha, date: typeof date === 'string' ? date : null },
      branch,
      rate: result.rate ?? rate(),
    }
  }

  /** 取 raw 文件文本（默认上限 512KB，超出截断并标记）。 */
  async function getRawFile(fullName, path, ref) {
    if (typeof fullName !== 'string') throw new TypeError('getRawFile(fullName): fullName 必须是字符串')
    if (typeof path !== 'string') throw new TypeError('getRawFile(path): path 必须是字符串')
    if (!isFullName(fullName)) return failure('invalid-repo', `仓库名不合法：${fullName}`)
    const cleanPath = path.replace(/^\/+/, '')
    if (cleanPath === '' || cleanPath.split('/').some((segment) => segment === '..')) {
      return failure('invalid-path', `文件路径不合法：${path}`)
    }
    const branch = typeof ref === 'string' && ref.trim() !== '' ? ref.trim() : 'HEAD'
    const url = `${rawBase}/${fullName}/${encodePathLike(branch)}/${encodePathLike(cleanPath)}`
    const result = await requestRaw(url)
    if (!result.ok) return result
    return { ok: true, text: result.text, bytes: result.bytes, truncated: result.truncated, cached: result.cached }
  }

  /** 取仓库内 JSON 文件并解析。 */
  async function getJsonFile(fullName, path, ref) {
    const raw = await getRawFile(fullName, path, ref)
    if (!raw.ok) return raw
    let value
    try {
      value = JSON.parse(raw.text)
    } catch (error) {
      return failure('protocol', `JSON 文件无法解析：${fullName}/${path}`, {
        detail: String(error?.message ?? error),
      })
    }
    return { ok: true, value }
  }

  return {
    searchRepositories,
    getRepo,
    getHead,
    getRawFile,
    getJsonFile,
    rate,
    clearCache() {
      cache.clear()
    },
  }
}
