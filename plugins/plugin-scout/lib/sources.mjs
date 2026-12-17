/**
 * sources.mjs —— 候选插件发现层（W1）。
 *
 * 三个来源：
 *   index  —— 插件市场 format 1 JSON（jsDelivr CDN）；
 *   github —— GitHub 仓库搜索（need.queries）；
 *   hub    —— 精选列表 README（awesome-* 仓库里的 github.com 链接）。
 *
 * 所有网络访问都走 deps.fetch，测试可用 fakeFetch 完整离线覆盖。
 * 对外契约（docs/CONTRACT.md §3.3）。
 */
import { Buffer } from 'node:buffer'
import { DEFAULT_INDEXES, DEFAULT_HUBS } from './config.mjs'
import { createGithub } from './github.mjs'
import { scoreTextMatch } from './needs.mjs'

// 契约要求：常量定义在 config.mjs，这里只做重导出，不重复定义。
export { DEFAULT_INDEXES, DEFAULT_HUBS } from './config.mjs'

const DEFAULT_TIMEOUT_MS = 20000
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000
const DEFAULT_INDEX_MAX_BYTES = 8 * 1024 * 1024
const DEFAULT_HUB_MAX_BYTES = 2 * 1024 * 1024
const DEFAULT_MAX_CANDIDATES = 12
const DEFAULT_MAX_SEARCH_QUERIES = 4
const DEFAULT_SEARCH_LIMIT = 8
const USER_AGENT = 'dsh-plugin-scout/1.0.0'
const CJK_RE = /[\u3400-\u9fff]/
const HEX40_RE = /^[0-9a-f]{40}$/i

// ------------------------------------------------------------------ 小工具

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const clampInt = (value, fallback, lo, hi) => {
  if (value === null || value === undefined || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(hi, Math.max(lo, Math.trunc(n)))
}
const dedupeStrings = (values) => {
  const seen = new Set()
  const result = []
  for (const value of values) {
    if (typeof value !== 'string') continue
    const text = value.trim()
    if (text === '' || seen.has(text)) continue
    seen.add(text)
    result.push(text)
  }
  return result
}
const failure = (code, message, extra = {}) => ({ ok: false, error: { code, message, ...extra } })
const toIso = (value) => {
  const ms = Number(value)
  if (!Number.isFinite(ms)) return null
  const date = new Date(ms > 1e12 ? ms : ms * 1000)
  return Number.isFinite(date.getTime()) ? date.toISOString() : null
}
const lowerRepo = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '')

/** 把 {zh,en} 或字符串统一成文本（用于匹配/展示）。 */
function localizedText(value) {
  if (typeof value === 'string') return value
  if (isObject(value)) {
    for (const key of ['zh', 'en']) {
      if (typeof value[key] === 'string' && value[key].trim() !== '') return value[key].trim()
    }
  }
  return ''
}

/** 把任意描述归一化成 { zh?, en? }，至少一个键。 */
function normalizeDescription(value, fallback = '') {
  const out = {}
  if (typeof value === 'string') {
    const text = value.trim()
    if (text !== '') {
      if (CJK_RE.test(text)) out.zh = text
      else out.en = text
    }
  } else if (isObject(value)) {
    for (const key of ['zh', 'en']) {
      if (typeof value[key] === 'string' && value[key].trim() !== '') out[key] = value[key].trim()
    }
  }
  if (out.zh === undefined && out.en === undefined) {
    const text = String(fallback).trim()
    if (text !== '') {
      if (CJK_RE.test(text)) out.zh = text
      else out.en = text
    } else {
      out.en = 'dsh plugin'
    }
  }
  return out
}

/** 合并两个本地化描述（补全缺失键）。 */
function mergeDescription(base, extra) {
  const result = { ...(isObject(base) ? base : {}) }
  if (!isObject(extra)) return result
  for (const key of ['zh', 'en']) {
    if (result[key] === undefined && typeof extra[key] === 'string' && extra[key] !== '') result[key] = extra[key]
  }
  return result
}

/** 从 GitHub URL / 标题里提取 owner/repo。 */
function repoFromUrl(url) {
  if (typeof url !== 'string') return ''
  const match = url.match(/github\.com[/:]([^/\s]+)\/([^/\s#?]+?)(?:\.git)?(?:[/#?]|$)/i)
  if (!match) return ''
  const owner = match[1]
  const name = match[2].replace(/[.,;:!?]+$/, '')
  if (owner === '' || name === '') return ''
  return `${owner}/${name}`
}

/** 把 'owner/repo' 或 URL 归一化成小写 owner/repo（无则 ''）。 */
function normalizeRepoRef(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (text === '') return ''
  const fromUrl = repoFromUrl(text)
  if (fromUrl !== '') return fromUrl.toLowerCase()
  const match = text.match(/^([^\s/]+)\/([^\s/]+)$/)
  if (!match) return ''
  return `${match[1]}/${match[2]}`.toLowerCase()
}

// ------------------------------------------------------------------ 版本与 installSpec

/** 简单 semver 解析（够用即可：major.minor.patch[-pre]）。 */
function parseSemver(value) {
  const clean = String(value ?? '').trim().replace(/^v/i, '')
  const dash = clean.indexOf('-')
  const core = dash >= 0 ? clean.slice(0, dash) : clean
  const pre = dash >= 0 ? clean.slice(dash + 1) : null
  const parts = core.split('.')
  const num = (part) => {
    const n = Number.parseInt(part, 10)
    return Number.isFinite(n) ? n : 0
  }
  return { nums: [num(parts[0]), num(parts[1]), num(parts[2])], pre }
}

/** 比较两个版本号：a > b 返回 1，a < b 返回 -1。 */
function compareVersions(a, b) {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  for (let i = 0; i < 3; i += 1) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] > pb.nums[i] ? 1 : -1
  }
  if (pa.pre === null && pb.pre !== null) return 1
  if (pa.pre !== null && pb.pre === null) return -1
  if (pa.pre !== null && pb.pre !== null) return pa.pre === pb.pre ? 0 : pa.pre > pb.pre ? 1 : -1
  return 0
}

/** 选择版本：优先 defaultVersion，否则 semver 最高。 */
function pickVersion(entry) {
  const versions = Array.isArray(entry?.versions)
    ? entry.versions.filter((item) => isObject(item) && typeof item.version === 'string' && item.version.trim() !== '')
    : []
  if (versions.length === 0) return null
  const preferredRaw = entry.defaultVersion ?? entry.default_version
  const preferred = typeof preferredRaw === 'string' ? preferredRaw : isObject(preferredRaw) ? preferredRaw.version : null
  if (typeof preferred === 'string' && preferred !== '') {
    const hit = versions.find((item) => item.version === preferred)
    if (hit) return hit
  }
  return versions.slice().sort((a, b) => compareVersions(b.version, a.version))[0]
}

/** https URL 校验（buildGitSpec 只接受 https）。 */
function isHttpsUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') return false
  try {
    return new URL(value.trim()).protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * 本地 buildGitSpec 兜底实现（与 W2 resolve.buildGitSpec 规则一致）。
 * 非法输入返回 null，不抛错（inspect 流程使用 safe 版本）。
 */
function localBuildGitSpec({ url, commit, path } = {}) {
  if (!isHttpsUrl(url)) return null
  if (typeof commit !== 'string' || !HEX40_RE.test(commit)) return null
  let base = url.trim().replace(/^git\+/, '')
  if (!base.toLowerCase().endsWith('.git')) base = `${base.replace(/\/+$/, '')}.git`
  const sha = commit.toLowerCase()
  if (path === undefined || path === null || String(path).trim() === '') {
    return `git+${base}#${sha}`
  }
  const cleanPath = String(path).trim().replace(/^\.\//, '').replace(/^\/+/, '')
  if (cleanPath === '' || cleanPath.split('/').some((segment) => segment === '..' || segment === '.')) return null
  return `git+${base}#${sha}&path:/${cleanPath}`
}

/** 取实际可用的 buildGitSpec（deps 可注入，缺省用本地同名规则）。 */
function resolveBuildGitSpec(deps) {
  return typeof deps?.buildGitSpec === 'function' ? deps.buildGitSpec : localBuildGitSpec
}

// ------------------------------------------------------------------ 索引候选

/**
 * format 1 索引条目 → Candidate。
 *
 * @param {object} entry 索引里的单条插件
 * @param {string} indexUrl 索引地址
 * @param {string|object} indexTitle 索引标题（用于兜底展示）
 * @returns {object|null} Candidate；必填缺失时返回 null
 */
export function candidateFromIndexEntry(entry, indexUrl, indexTitle) {
  if (!isObject(entry)) return null
  const name = typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name.trim() : ''
  if (name === '') return null
  const version = pickVersion(entry)
  if (!version) return null

  const source = isObject(version.source) ? version.source : {}
  const sourceType = source.type === 'npm' || source.type === 'git' ? source.type : null
  if (sourceType === null) return null

  let installSpec = null
  if (sourceType === 'npm') {
    installSpec = `${name}@${version.version}`
  } else {
    installSpec = localBuildGitSpec({ url: source.url, commit: source.commit, path: source.path })
  }

  const repositoryUrl =
    (typeof entry.homepage === 'string' && entry.homepage) ||
    (typeof entry.repository === 'string' ? entry.repository : entry.repository?.url) ||
    null
  const fullName = (() => {
    if (typeof entry.title === 'string' && /^[^\s/]+\/[^\s/]+$/.test(entry.title.trim())) return entry.title.trim()
    const fromRepository = repoFromUrl(repositoryUrl)
    if (fromRepository !== '') return fromRepository
    return ''
  })()
  const [owner] = fullName.split('/')
  const title =
    (typeof entry.title === 'string' && entry.title.trim() !== '' ? entry.title.trim() : '') ||
    fullName ||
    localizedText(indexTitle) ||
    name

  let candidateSource
  if (sourceType === 'npm') {
    candidateSource = { type: 'npm', version: version.version }
    if (typeof source.registry === 'string' && source.registry !== '') candidateSource.registry = source.registry
  } else {
    candidateSource = {
      type: 'git',
      version: version.version,
      ...(typeof source.url === 'string' && source.url !== '' ? { url: source.url } : {}),
      ...(typeof source.commit === 'string' && source.commit !== '' ? { commit: source.commit } : {}),
      ...(typeof source.path === 'string' && source.path !== '' ? { path: source.path } : {}),
    }
  }

  const metadata = isObject(entry.metadata) ? entry.metadata : {}
  const category = typeof metadata.category === 'string' && metadata.category !== '' ? metadata.category : typeof entry.category === 'string' && entry.category !== '' ? entry.category : undefined
  const candidate = {
    id: `index:${name}`,
    kind: 'index',
    fullName,
    owner: owner ?? '',
    name,
    title,
    description: normalizeDescription(entry.description, title),
    keywords: dedupeStrings(Array.isArray(metadata.keywords) ? metadata.keywords : []),
    labels: dedupeStrings(Array.isArray(metadata.labels) ? metadata.labels : []),
    stars: Number.isFinite(Number(entry.stars)) ? Math.trunc(Number(entry.stars)) : null,
    updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : toIso(version.publishTimestamp),
    homepage: typeof entry.homepage === 'string' && entry.homepage !== '' ? entry.homepage : repositoryUrl,
    repositoryUrl,
    installSpec,
    source: candidateSource,
    indexUrl: typeof indexUrl === 'string' ? indexUrl : null,
    hubRepos: [],
    discoveredBy: 'index',
  }
  if (category !== undefined) candidate.category = category
  return candidate
}

/**
 * 校验 format 1 索引。顶层不合法 → { ok:false }；单条不合法 → 跳过并计入 errors，整体仍 ok。
 *
 * @param {any} json
 * @returns {{ok:true, value:object}|{ok:false, error:{code:string, message:string}}}
 */
export function validateIndex(json) {
  const invalid = (message, detail) => failure('invalid-index', message, detail === undefined ? {} : { detail })
  if (!isObject(json)) return invalid('插件索引必须是 JSON 对象')
  if (json.format !== 1) return invalid(`插件索引 format 必须为 1（实际 ${JSON.stringify(json.format)}）`)
  if (!Array.isArray(json.plugins)) return invalid('插件索引 plugins 必须是数组')

  const plugins = []
  const errors = []
  json.plugins.forEach((entry, index) => {
    if (!isObject(entry)) {
      errors.push({ index, code: 'invalid-entry', message: `第 ${index} 条不是对象，已跳过` })
      return
    }
    if (typeof entry.name !== 'string' || entry.name.trim() === '') {
      errors.push({ index, code: 'missing-name', message: `第 ${index} 条缺少 name，已跳过` })
      return
    }
    if (!Array.isArray(entry.versions) || entry.versions.length === 0) {
      errors.push({ index, code: 'missing-versions', message: `插件 ${entry.name} 缺少 versions，已跳过` })
      return
    }
    if (!pickVersion(entry)) {
      errors.push({ index, code: 'invalid-versions', message: `插件 ${entry.name} 的 versions 无有效版本，已跳过` })
      return
    }
    plugins.push(entry)
  })

  const metadata = isObject(json.metadata) ? json.metadata : {}
  return {
    ok: true,
    value: {
      ...json,
      metadata,
      categories: isObject(metadata.categories) ? metadata.categories : {},
      plugins,
      errors,
    },
  }
}

// ------------------------------------------------------------------ HTTP / 缓存

/** 按 fetch 实例隔离的缓存（WeakMap），避免不同测试/客户端互相污染。 */
const SOURCE_CACHE = new WeakMap()

function cacheStoreFor(deps) {
  const fetchImpl = typeof deps?.fetch === 'function' ? deps.fetch : globalThis.fetch
  const key = typeof fetchImpl === 'function' || (typeof fetchImpl === 'object' && fetchImpl !== null) ? fetchImpl : null
  if (key === null) return new Map()
  let store = SOURCE_CACHE.get(key)
  if (!store) {
    store = new Map()
    SOURCE_CACHE.set(key, store)
  }
  return store
}

const nowOf = (deps) => (typeof deps?.now === 'function' ? deps.now : Date.now)

function cacheTtlOf(config) {
  if (config && config.cacheTtlMs !== undefined) {
    return clampInt(config.cacheTtlMs, DEFAULT_CACHE_TTL_MS, 0, 24 * 60 * 60 * 1000)
  }
  return DEFAULT_CACHE_TTL_MS
}

function timeoutOf(deps, config) {
  return clampInt(config?.timeoutMs ?? deps?.timeoutMs, DEFAULT_TIMEOUT_MS, 1000, 120000)
}

function userAgentOf(config) {
  return typeof config?.userAgent === 'string' && config.userAgent.trim() !== '' ? config.userAgent.trim() : USER_AGENT
}

/** 读缓存；过期或 TTL=0 返回 undefined。 */
function cacheRead(deps, config, key) {
  const ttl = cacheTtlOf(config)
  if (ttl <= 0) return undefined
  const hit = cacheStoreFor(deps).get(key)
  if (!hit) return undefined
  if (nowOf(deps)() - hit.at >= ttl) {
    cacheStoreFor(deps).delete(key)
    return undefined
  }
  return hit.value
}

function cacheWrite(deps, config, key, value) {
  if (cacheTtlOf(config) <= 0) return
  cacheStoreFor(deps).set(key, { at: nowOf(deps)(), value })
}

/** 抓文本（可选 maxBytes 截断），返回 { ok, text, bytes, truncated } 或 Error。 */
async function fetchText(url, deps, config, maxBytes) {
  const fetchImpl = typeof deps?.fetch === 'function' ? deps.fetch : globalThis.fetch
  if (typeof fetchImpl !== 'function') return failure('network', '当前环境没有可用的 fetch')
  const timeoutMs = timeoutOf(deps, config)
  const signal = AbortSignal.timeout(timeoutMs)
  let response
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { 'User-Agent': userAgentOf(config), Accept: 'application/json, text/plain, */*' },
      signal,
    })
  } catch (error) {
    const aborted = error?.name === 'TimeoutError' || error?.name === 'AbortError' || /abort|timeout/i.test(String(error?.message ?? ''))
    return failure('network', aborted ? `请求超时或已取消：${url}` : `网络请求失败：${error?.message ?? error}`)
  }
  if (!response || response.ok !== true) {
    const status = Number(response?.status) || 0
    if (status === 403 || status === 429) return failure('rate-limit', `请求被限流（HTTP ${status}）：${url}`)
    if (status === 404) return failure('not-found', `资源不存在（404）：${url}`)
    if (status >= 500) return failure('server', `服务端错误（HTTP ${status}）：${url}`)
    return failure('http', `请求失败（HTTP ${status}）：${url}`)
  }
  let buffer
  try {
    buffer = Buffer.from(await response.arrayBuffer())
  } catch (error) {
    return failure('network', `读取响应失败：${error?.message ?? error}`)
  }
  const limit = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Number(maxBytes) : Number.POSITIVE_INFINITY
  const truncated = buffer.byteLength > limit
  const bytes = truncated ? limit : buffer.byteLength
  const text = new TextDecoder('utf-8').decode(buffer.subarray(0, bytes)).replace(/\uFFFD+$/, '')
  return { ok: true, text, bytes, truncated, status: response.status }
}

// ------------------------------------------------------------------ 市场索引

/**
 * 加载并校验一个 format 1 插件索引。
 *
 * @param {string} url 索引 URL
 * @param {object} deps Deps
 * @param {object} config Config
 * @returns {Promise<{ok:true,index:object,entries:object[],fetchedAt:string,errors:object[],cached:boolean}|object>}
 */
export async function loadIndex(url, deps = {}, config = {}) {
  if (typeof url !== 'string') throw new TypeError('loadIndex(url): url 必须是字符串')
  const indexUrl = url.trim()
  if (indexUrl === '') return failure('invalid-index', '索引 URL 不能为空')

  const cached = cacheRead(deps, config, `index:${indexUrl}`)
  if (cached !== undefined) return { ...cached, cached: true }

  const maxBytes = clampInt(config?.indexMaxBytes, DEFAULT_INDEX_MAX_BYTES, 64 * 1024, 32 * 1024 * 1024)
  // 索引文件常有 3-4MB，用独立的长超时（默认 120s），不拖累其它网络调用。
  const indexTimeoutMs = clampInt(config?.indexTimeoutMs, 120000, 5000, 300000)
  const fetched = await fetchText(indexUrl, deps, { ...config, timeoutMs: indexTimeoutMs }, maxBytes)
  if (!fetched.ok) return fetched
  if (fetched.truncated) {
    return failure('invalid-index', `索引文件超过大小上限（${maxBytes} 字节），已拒绝解析：${indexUrl}`)
  }

  let json
  try {
    json = JSON.parse(fetched.text)
  } catch (error) {
    return failure('invalid-index', `索引 JSON 无法解析：${error?.message ?? error}`, { detail: String(error?.message ?? error) })
  }

  const validated = validateIndex(json)
  if (!validated.ok) return validated
  const value = validated.value

  const entries = []
  const errors = [...value.errors]
  // deps.buildGitSpec 可注入（W2 的 resolve.mjs 提供）；缺省已在候选生成时用本地同规则实现。
  const injectedBuildGitSpec = resolveBuildGitSpec(deps)
  const hasInjectedSpec = typeof deps?.buildGitSpec === 'function'
  value.plugins.forEach((entry, index) => {
    const candidate = candidateFromIndexEntry(entry, indexUrl, value.title)
    if (!candidate) {
      errors.push({ index, code: 'invalid-entry', message: `插件 ${entry?.name ?? index} 无法生成候选，已跳过` })
      return
    }
    if (hasInjectedSpec && candidate.source?.type === 'git') {
      try {
        const spec = injectedBuildGitSpec({ url: candidate.source.url, commit: candidate.source.commit, path: candidate.source.path })
        if (typeof spec === 'string') candidate.installSpec = spec
      } catch {
        // 注入实现抛错时保留本地兜底结果，不影响整体。
      }
    }
    entries.push(candidate)
  })

  const result = {
    ok: true,
    index: value,
    entries,
    fetchedAt: new Date(nowOf(deps)()).toISOString(),
    errors,
  }
  cacheWrite(deps, config, `index:${indexUrl}`, result)
  return { ...result, cached: false }
}

// ------------------------------------------------------------------ 精选列表（hub README）

const HUB_LINK_RE = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)([^\s<>()[\]'"]*)/g

/** 从链接所在行生成描述：去掉列表符号、markdown 链接壳和 URL。 */
function describeLine(line, rawUrl) {
  let text = String(line ?? '').trim()
  text = text.replace(/^[-*+]\s+/, '').replace(/^\d+[.)]\s+/, '')
  // 行首的 [label](url) 直接剥掉标签，保留后面的说明文字。
  text = text.replace(/^\[[^\]]*\]\([^)]*\)\s*(?:[-–—:：]\s*)?/, '')
  if (rawUrl) text = text.split(rawUrl).join(' ')
  text = text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[-–—:：,，.。]+\s*/, '')
    .trim()
  return text
}

/**
 * 解析精选列表 README，提取候选插件。
 *
 * @param {string} text README 文本
 * @param {string} selfRepo 列表自身 owner/repo（排除）
 * @param {object} [deps] Deps（当前只用于日志，可省略）
 * @returns {{entries:object[], stats:{links:number, kept:number, truncated:boolean}}}
 */
export function parseHubReadme(text, selfRepo, deps = {}) {
  if (typeof text !== 'string') throw new TypeError('parseHubReadme(text): text 必须是字符串')
  const self = normalizeRepoRef(selfRepo)
  const entries = []
  const seen = new Set()
  let links = 0

  HUB_LINK_RE.lastIndex = 0
  let match
  while ((match = HUB_LINK_RE.exec(text)) !== null) {
    const owner = match[1]
    const rawName = match[2]
    let rest = match[3] ?? ''
    const name = rawName.replace(/[.,;:!?]+$/, '')
    rest = rest.replace(/[.,;:!?]+$/, '')
    if (owner === '' || name === '') continue
    links += 1

    const fullName = `${owner}/${name}`
    const lower = fullName.toLowerCase()
    const ownerLower = owner.toLowerCase()
    const nameLower = name.toLowerCase()

    // 排除：自身、topics 页面、非仓库路径、awesome 聚合仓库、dsh 主仓库、明显非仓库 owner。
    if (self !== '' && lower === self) continue
    if (ownerLower === 'topics') continue
    if (ownerLower === 'apps' || ownerLower === 'marketplace' || ownerLower === 'features' || ownerLower === 'settings') continue
    if (nameLower.startsWith('awesome') || ownerLower.startsWith('awesome-')) continue
    if (nameLower === 'deepseek-harness') continue
    if (rest !== '' && !rest.startsWith('#') && !rest.startsWith('?')) continue
    if (seen.has(lower)) continue
    seen.add(lower)

    // 定位链接所在行作为描述。
    const lineStart = text.lastIndexOf('\n', match.index) + 1
    const lineEndIndex = text.indexOf('\n', match.index)
    const line = text.slice(lineStart, lineEndIndex === -1 ? text.length : lineEndIndex)
    const descriptionText = describeLine(line, match[0])
    const description = normalizeDescription(descriptionText, fullName)
    const homepage = `https://github.com/${fullName}`

    entries.push({
      id: `hub:${fullName}`,
      kind: 'hub',
      fullName,
      owner,
      name,
      title: fullName,
      description,
      keywords: dedupeStrings(name.split(/[-_.]/)),
      labels: [],
      stars: null,
      updatedAt: null,
      homepage,
      repositoryUrl: homepage,
      installSpec: null,
      source: { type: 'git', url: `${homepage}.git` },
      indexUrl: null,
      hubRepos: self !== '' ? [selfRepo] : [],
      discoveredBy: 'hub',
    })
  }

  if (deps?.log?.debug) deps.log.debug(`[plugin-scout] hub README 解析：links=${links}, kept=${entries.length}`)
  return { entries, stats: { links, kept: entries.length, truncated: false } }
}

/**
 * 加载一个精选列表仓库的 README 并提取候选。
 *
 * @param {string} fullName 列表仓库 owner/repo
 * @param {object} deps Deps
 * @param {object} config Config
 */
export async function loadHub(fullName, deps = {}, config = {}) {
  if (typeof fullName !== 'string') throw new TypeError('loadHub(fullName): fullName 必须是字符串')
  if (!/^[^\s/]+\/[^\s/]+$/.test(fullName.trim())) return failure('invalid-hub', `精选列表仓库名不合法：${fullName}`)
  const repoRef = fullName.trim()

  const cached = cacheRead(deps, config, `hub:${repoRef.toLowerCase()}`)
  if (cached !== undefined) return { ...cached, cached: true }

  const github = createGithub(deps, {
    token: config?.githubToken,
    timeoutMs: config?.timeoutMs,
    cacheTtlMs: config?.cacheTtlMs,
    maxBytes: clampInt(config?.hubMaxBytes, DEFAULT_HUB_MAX_BYTES, 16 * 1024, 8 * 1024 * 1024),
    userAgent: config?.userAgent,
  })

  // 1) 仓库元数据：失败也继续尝试 raw，保证「某一接口挂掉仍有候选」。
  const repoResult = await github.getRepo(repoRef)
  const [owner, name] = repoRef.split('/')
  const repo = repoResult.ok
    ? repoResult.repo
    : { fullName: repoRef, owner, name, description: null, defaultBranch: 'main', htmlUrl: `https://github.com/${repoRef}`, topics: [] }

  // 2) README：契约要求先 main 再 master；最后再兜底仓库默认分支与 readme 小写。
  const branches = dedupeStrings(['main', 'master', repo.defaultBranch ?? ''])
  const paths = ['README.md', 'readme.md']
  let readme = null
  let lastError = null
  for (const readmePath of paths) {
    for (const branch of branches) {
      const raw = await github.getRawFile(repoRef, readmePath, branch)
      if (raw.ok) {
        readme = raw
        break
      }
      lastError = raw
      // not-found 才继续换分支/文件名；网络/限流直接中断。
      if (raw.error?.code !== 'not-found') break
    }
    if (readme) break
    if (lastError && lastError.error?.code !== 'not-found') break
  }
  if (!readme) {
    const error = lastError?.error ?? { code: 'not-found', message: `未找到 README：${repoRef}` }
    return { ok: false, error }
  }

  const parsed = parseHubReadme(readme.text, repoRef, deps)
  const entries = parsed.entries.map((entry) => ({
    ...entry,
    hubRepos: dedupeStrings([...(entry.hubRepos ?? []), repoRef]),
  }))
  const result = {
    ok: true,
    repo,
    entries,
    stats: {
      ...parsed.stats,
      truncated: parsed.stats.truncated || readme.truncated === true,
    },
  }
  cacheWrite(deps, config, `hub:${repoRef.toLowerCase()}`, result)
  return { ...result, cached: false }
}

// ------------------------------------------------------------------ 合并 / 发现

/** 合并多个候选列表：按 fullName（无则 name）去重，hubRepos/labels/keywords 取并集。 */
export function mergeCandidates(lists) {
  if (!Array.isArray(lists)) return []
  const merged = []
  const indexByKey = new Map()
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const candidate of list) {
      if (!isObject(candidate)) continue
      const fullKey = lowerRepo(candidate.fullName)
      const key = fullKey !== '' ? `f:${fullKey}` : `n:${String(candidate.name ?? '').toLowerCase()}`
      if (key === 'n:') continue
      const existingIndex = indexByKey.get(key)
      if (existingIndex === undefined) {
        indexByKey.set(key, merged.length)
        merged.push({ ...candidate, hubRepos: [...(candidate.hubRepos ?? [])], labels: [...(candidate.labels ?? [])], keywords: [...(candidate.keywords ?? [])] })
        continue
      }
      const existing = merged[existingIndex]
      existing.hubRepos = dedupeStrings([...(existing.hubRepos ?? []), ...(candidate.hubRepos ?? [])])
      existing.labels = dedupeStrings([...(existing.labels ?? []), ...(candidate.labels ?? [])])
      existing.keywords = dedupeStrings([...(existing.keywords ?? []), ...(candidate.keywords ?? [])])
      if (existing.category === undefined && candidate.category !== undefined) existing.category = candidate.category
      if (existing.installSpec === null && candidate.installSpec != null) existing.installSpec = candidate.installSpec
      if ((existing.stars === null || existing.stars === undefined) && candidate.stars != null) existing.stars = candidate.stars
      if (existing.updatedAt === null && candidate.updatedAt != null) existing.updatedAt = candidate.updatedAt
      if (existing.indexUrl === null && candidate.indexUrl != null) existing.indexUrl = candidate.indexUrl
      existing.description = mergeDescription(existing.description, candidate.description)
      if (!isObject(existing.source) && isObject(candidate.source)) existing.source = candidate.source
    }
  }
  return merged
}

/** GitHub 搜索结果 → Candidate。 */
function candidateFromRepo(repo) {
  if (!isObject(repo) || typeof repo.fullName !== 'string' || repo.fullName === '') return null
  const [owner, name] = repo.fullName.split('/')
  const description = normalizeDescription(repo.description, repo.fullName)
  return {
    id: `github:${repo.fullName}`,
    kind: 'github',
    fullName: repo.fullName,
    owner: repo.owner || owner || '',
    name: repo.name || name || '',
    title: repo.name || repo.fullName,
    description,
    keywords: dedupeStrings(Array.isArray(repo.topics) ? repo.topics : []),
    labels: [],
    stars: Number.isFinite(Number(repo.stars)) ? Math.trunc(Number(repo.stars)) : null,
    updatedAt: typeof repo.updatedAt === 'string' ? repo.updatedAt : null,
    homepage: typeof repo.htmlUrl === 'string' ? repo.htmlUrl : `https://github.com/${repo.fullName}`,
    repositoryUrl: typeof repo.htmlUrl === 'string' ? repo.htmlUrl : `https://github.com/${repo.fullName}`,
    installSpec: null,
    source: { type: 'git', url: `https://github.com/${repo.fullName}.git` },
    indexUrl: null,
    hubRepos: [],
    discoveredBy: 'github-search',
  }
}

/** 候选文本：标题 + 描述 + 分类 + 关键词。 */
function candidateText(candidate) {
  return [
    candidate.title,
    localizedText(candidate.description),
    candidate.category,
    ...(candidate.keywords ?? []),
    ...(candidate.labels ?? []),
  ]
    .filter((part) => typeof part === 'string' && part !== '')
    .join(' ')
}

/** 给候选附加粗排结果 prematch。 */
function attachPrematch(candidates, need) {
  for (const candidate of candidates) {
    const result = scoreTextMatch(candidateText(candidate), need)
    candidate.prematch = {
      relevance: result.relevance,
      matched: dedupeStrings(result.matched.map((item) => item.token)),
    }
  }
  return candidates
}

/** owner 过滤：allowedOwners 非空时只保留白名单，blockedOwners 永远剔除。 */
function filterOwners(candidates, config) {
  const allowed = Array.isArray(config?.allowedOwners) ? config.allowedOwners.map((owner) => String(owner).toLowerCase()) : []
  const blocked = Array.isArray(config?.blockedOwners) ? config.blockedOwners.map((owner) => String(owner).toLowerCase()) : []
  if (allowed.length === 0 && blocked.length === 0) return candidates
  return candidates.filter((candidate) => {
    const owner = String(candidate.owner ?? '').toLowerCase()
    if (owner === '') return allowed.length === 0
    if (blocked.includes(owner)) return false
    if (allowed.length > 0 && !allowed.includes(owner)) return false
    return true
  })
}

/**
 * 三路发现候选：index + github + hub。任何单一来源失败都不影响整体。
 *
 * @param {object} need Need
 * @param {object} deps Deps
 * @param {object} config Config
 * @returns {Promise<{ok:true, candidates:object[], sources:object[], errors:object[], rate:object}>}
 */
export async function discoverCandidates(need, deps = {}, config = {}) {
  if (!isObject(need)) throw new TypeError('discoverCandidates(need): need 必须是对象')
  const cfg = isObject(config) ? config : {}
  const now = nowOf(deps)
  const sources = []
  const errors = []
  const lists = []
  let rateState = { known: false, remaining: null, reset: null, limit: null }

  const pushSource = (report) => {
    sources.push(report)
    if (report.error) errors.push({ source: report.ref, code: report.code ?? 'source-error', message: report.error })
  }
  const recordError = (source, error) => {
    errors.push({ source, code: error?.code ?? 'source-error', message: error?.message ?? String(error) })
  }

  // 1) 市场索引（显式传 [] 表示本次不查索引，便于 index.js 按 sources 参数裁剪）
  //    indexFallback=true（默认）时，第一个成功加载的索引即停止尝试，避免逐个下载几 MB 的镜像。
  const indexes = Array.isArray(cfg.indexes) ? cfg.indexes.filter((url) => typeof url === 'string' && url.trim() !== '') : DEFAULT_INDEXES
  for (const indexUrl of indexes) {
    const startedAt = now()
    const result = await loadIndex(indexUrl, deps, cfg)
    const durationMs = Math.max(0, now() - startedAt)
    if (!result.ok) {
      sources.push({ kind: 'index', ref: indexUrl, count: 0, durationMs, error: result.error.message, code: result.error.code })
      recordError(indexUrl, result.error)
      continue
    }
    if (Array.isArray(result.errors) && result.errors.length > 0) {
      for (const entryError of result.errors) {
        recordError(indexUrl, { code: entryError.code, message: entryError.message })
      }
    }
    lists.push(result.entries)
    sources.push({ kind: 'index', ref: indexUrl, count: result.entries.length, durationMs, cached: result.cached === true })
    if (cfg.indexFallback !== false) break
  }

  // 2) GitHub 搜索
  const queries = Array.isArray(need.queries) ? need.queries.filter((item) => isObject(item) && typeof item.query === 'string' && item.query.trim() !== '') : []
  if (queries.length > 0) {
    const maxQueries = clampInt(cfg.maxSearchQueries, DEFAULT_MAX_SEARCH_QUERIES, 0, 8)
    const limit = clampInt(cfg.githubSearchLimit, DEFAULT_SEARCH_LIMIT, 1, 30)
    let github = null
    try {
      github = createGithub(deps, {
        token: cfg.githubToken,
        baseUrl: cfg.githubBaseUrl,
        timeoutMs: cfg.timeoutMs,
        cacheTtlMs: cfg.cacheTtlMs,
        userAgent: cfg.userAgent,
        maxBytes: cfg.maxFileBytes,
      })
    } catch (error) {
      recordError('github', { code: 'network', message: error?.message ?? String(error) })
    }
    if (github) {
      const selected = queries.slice(0, Math.max(0, maxQueries))
      for (const item of selected) {
        const query = item.query.trim()
        const startedAt = now()
        const result = await github.searchRepositories(query, { limit })
        const durationMs = Math.max(0, now() - startedAt)
        if (!result.ok) {
          sources.push({ kind: 'github', ref: query, count: 0, durationMs, error: result.error.message, code: result.error.code })
          recordError(`github:${query}`, result.error)
          continue
        }
        const candidates = result.items.map(candidateFromRepo).filter(Boolean)
        lists.push(candidates)
        sources.push({ kind: 'github', ref: query, count: candidates.length, durationMs })
      }
      rateState = github.rate()
    }
  }

  // 3) 精选列表（hub；同样允许显式 [] 关闭）
  const hubs = Array.isArray(cfg.hubs) ? cfg.hubs.filter((repo) => typeof repo === 'string' && repo.trim() !== '') : DEFAULT_HUBS
  for (const hubRepo of hubs) {
    const startedAt = now()
    const result = await loadHub(hubRepo, deps, cfg)
    const durationMs = Math.max(0, now() - startedAt)
    if (!result.ok) {
      sources.push({ kind: 'hub', ref: hubRepo, count: 0, durationMs, error: result.error.message, code: result.error.code })
      recordError(hubRepo, result.error)
      continue
    }
    lists.push(result.entries)
    sources.push({ kind: 'hub', ref: hubRepo, count: result.entries.length, durationMs, cached: result.cached === true })
  }

  // 4) 合并 → 粗排 → owner 过滤 → 排序 → 截断
  let candidates = mergeCandidates(lists)
  attachPrematch(candidates, need)
  candidates = filterOwners(candidates, cfg)
  candidates.sort((a, b) => {
    const relevanceDiff = (b.prematch?.relevance ?? 0) - (a.prematch?.relevance ?? 0)
    if (relevanceDiff !== 0) return relevanceDiff
    const starsDiff = (b.stars ?? 0) - (a.stars ?? 0)
    if (starsDiff !== 0) return starsDiff
    return String(a.fullName || a.name).localeCompare(String(b.fullName || b.name))
  })
  const maxCandidates = clampInt(cfg.maxCandidates, DEFAULT_MAX_CANDIDATES, 1, 50)
  candidates = candidates.slice(0, maxCandidates)

  return { ok: true, candidates, sources, errors, rate: rateState }
}
