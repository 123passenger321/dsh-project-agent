/**
 * resolve.mjs —— 安装规格 / 仓库地址 / 版本兼容 / HEAD 解析（W2）。
 *
 * 对外契约（docs/CONTRACT.md §3.6）：
 *   buildGitSpec({ url, commit, path })     → 'git+https://github.com/o/r.git#<40hex>[&path:/sub/dir]'
 *   normalizeRepoUrl(url)                   → { owner, name, fullName, htmlUrl } | null
 *   checkCompatibility(pkg, runtimeVersion) → { ok, reason? }
 *   resolveHead(github, candidate)          → { ok:true, commit, branch } | Error
 *   pickInvocationTargets(inspection, preferred) → { primary, candidates }
 *
 * 设计要点：
 * - buildGitSpec 对程序员错误 throw TypeError（调用方负责先校验）；
 *   inspect 流程请用 safeBuildGitSpec，失败返回 null。
 * - 其余函数遵循「预期失败返回 { ok:false, error }」的约定，不 throw。
 * - 零第三方依赖，纯 node:*（本文件实际无需任何 import）。
 */

/** 40 位十六进制提交 SHA。 */
const HEX40 = /^[0-9a-f]{40}$/i

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/** 统一失败对象；error 必须是可 JSON 序列化的纯对象。 */
function failure(code, message, extra = {}) {
  return { ok: false, error: { code, message, ...extra } }
}

// ---------------------------------------------------------------- git spec

/**
 * 归一化仓库内的相对子目录。
 * 非法路径（绝对路径 / `..` / 空段）throw TypeError。
 * @param {string} value
 * @returns {string} 归一化后的相对路径；'' 表示无子目录
 */
function normalizeSubPath(value) {
  if (typeof value !== 'string') {
    throw new TypeError('buildGitSpec(path): path 必须是字符串')
  }
  let path = value.trim().replace(/\\/g, '/')
  if (path === '' || path === '.') return ''
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) {
    throw new TypeError('buildGitSpec(path): path 不能是绝对路径')
  }
  path = path.replace(/^\.\/+/, '').replace(/\/+$/, '')
  const segments = path.split('/')
  if (segments.length === 0 || segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new TypeError(`buildGitSpec(path): 非法子目录 ${JSON.stringify(value)}`)
  }
  return segments.join('/')
}

/**
 * 生成 pluginManager.installBundle 可用的 git 安装规格。
 *
 * 输出形如：
 *   git+https://github.com/o/r.git#<40hex>
 *   git+https://github.com/o/r.git#<40hex>&path:/packages/plugin
 *
 * @param {{url:string, commit:string, path?:string}} input
 * @returns {string}
 */
export function buildGitSpec({ url, commit, path } = {}) {
  if (typeof url !== 'string' || url.trim() === '') {
    throw new TypeError('buildGitSpec(url): url 必须是非空字符串')
  }
  if (typeof commit !== 'string' || !HEX40.test(commit.trim())) {
    throw new TypeError('buildGitSpec(commit): commit 必须是 40 位十六进制 SHA')
  }

  let raw = url.trim()
  if (/^git\+/i.test(raw)) raw = raw.slice(4)
  if (!/^https:\/\//i.test(raw)) {
    throw new TypeError('buildGitSpec(url): 只支持 https:// 仓库地址')
  }
  // 去掉 query / hash / 结尾斜杠，统一成 …/<repo>.git。
  raw = raw.replace(/[?#].*$/, '').replace(/\/+$/, '')
  if (raw === '') throw new TypeError('buildGitSpec(url): url 缺少仓库路径')
  let base = raw
  if (/\.git$/i.test(base)) base = base.slice(0, -4)
  let spec = `git+${base}.git#${commit.trim().toLowerCase()}`

  if (path !== undefined && path !== null) {
    const subPath = normalizeSubPath(path)
    if (subPath !== '') spec += `&path:/${subPath}`
  }
  return spec
}

/** buildGitSpec 的安全版本：任何校验失败都返回 null（inspect 流程使用）。 */
export function safeBuildGitSpec(input) {
  try {
    return buildGitSpec(input)
  } catch {
    return null
  }
}

/**
 * 归一化 GitHub 仓库地址。
 * 支持：https://github.com/o/r、.git 后缀、git+https://、git@github.com:o/r.git、结尾斜杠。
 *
 * @param {string} url
 * @returns {{owner:string,name:string,fullName:string,htmlUrl:string}|null}
 */
export function normalizeRepoUrl(url) {
  if (typeof url !== 'string') return null
  let value = url.trim()
  if (value === '') return null
  value = value.replace(/^git\+/i, '').replace(/[?#].*$/, '').replace(/\/+$/, '')
  if (value === '') return null

  const patterns = [
    /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/i,
    /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/i,
    /^ssh:\/\/git@github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/i,
  ]
  for (const pattern of patterns) {
    const match = value.match(pattern)
    if (!match) continue
    const owner = match[1]
    const name = match[2]
    if (!owner || !name) continue
    return { owner, name, fullName: `${owner}/${name}`, htmlUrl: `https://github.com/${owner}/${name}` }
  }
  return null
}

// ---------------------------------------------------------------- 版本兼容

/**
 * 解析简单 semver（允许 v 前缀、缺省段、预发布后缀）。
 * @param {string} value
 * @returns {{major:number,minor:number,patch:number}|null}
 */
function parseSemver(value) {
  if (typeof value !== 'string') return null
  const match = value.trim().match(/^[v=]?\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+][0-9A-Za-z.-]+)?$/)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2] ?? 0),
    patch: Number(match[3] ?? 0),
  }
}

function compareVersions(a, b) {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch
}

/**
 * 解析单个比较符（>=、>、<=、<、=、^、~、*；支持 1.x / 1.2.x 通配）。
 * @param {string} token
 * @returns {{op:string, version:object|null}|null}
 */
function parseComparator(token) {
  if (typeof token !== 'string') return null
  const text = token.trim()
  if (text === '') return null
  if (/^(?:\*|[xX])$/.test(text)) return { op: '*', version: null }

  const match = text.match(
    /^(>=|<=|>|<|=|\^|~)?\s*[v]?(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:[-+][0-9A-Za-z.-]+)?$/,
  )
  if (!match) return null
  const op = match[1] ?? '='
  const majorRaw = match[2]
  const minorRaw = match[3]
  const patchRaw = match[4]
  const wildcardMinor = minorRaw === undefined || /^[xX*]$/.test(minorRaw)
  const wildcardPatch = patchRaw === undefined || /^[xX*]$/.test(patchRaw)
  return {
    op,
    version: {
      major: Number(majorRaw),
      minor: wildcardMinor ? 0 : Number(minorRaw),
      patch: wildcardPatch ? 0 : Number(patchRaw),
      wildcardMinor,
      wildcardPatch,
    },
  }
}

function comparatorSatisfied(current, comparator) {
  const { op, version } = comparator
  if (op === '*' || version === null) return true
  const cmp = compareVersions(current, version)
  switch (op) {
    case '>=':
      return cmp >= 0
    case '>':
      return cmp > 0
    case '<=':
      return cmp <= 0
    case '<':
      return cmp < 0
    case '=':
      if (version.wildcardMinor) return true
      if (version.wildcardPatch) return current.major === version.major
      return cmp === 0
    case '^': {
      if (cmp < 0) return false
      let upper
      if (version.major > 0) upper = { major: version.major + 1, minor: 0, patch: 0 }
      else if (version.minor > 0) upper = { major: 0, minor: version.minor + 1, patch: 0 }
      else upper = { major: 0, minor: 0, patch: version.patch + 1 }
      return compareVersions(current, upper) < 0
    }
    case '~': {
      if (cmp < 0) return false
      const upper = version.wildcardMinor
        ? { major: version.major + 1, minor: 0, patch: 0 }
        : { major: version.major, minor: version.minor + 1, patch: 0 }
      return compareVersions(current, upper) < 0
    }
    default:
      return false
  }
}

/**
 * 判断 current 是否满足 range。
 * @returns {boolean|null} null 表示无法解析（视为未知）
 */
function evaluateRange(range, current) {
  // 支持 && 语义（空格分隔）与 || 或语义。
  const groups = String(range)
    .split('||')
    .map((group) => group.replace(/,/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
  if (groups.length === 0) return null

  for (const group of groups) {
    const tokens = group.match(/(?:>=|<=|>|<|=|\^|~)?\s*[v]?\d+(?:\.(?:\d+|[xX*]))?(?:\.(?:\d+|[xX*]))?(?:[-+][0-9A-Za-z.-]+)?|(?:\*|[xX])/g)
    if (!tokens) return null
    if (tokens.map((token) => token.trim()).join(' ') !== group) return null
    const comparators = tokens.map(parseComparator)
    if (comparators.some((comparator) => comparator === null)) return null
    if (comparators.every((comparator) => comparatorSatisfied(current, comparator))) return true
  }
  return false
}

/**
 * 检查 pkg.engines.dsh 与运行时版本是否兼容。
 *
 * 无 engines.dsh 或无 runtimeVersion → { ok:true, reason:'unknown' }（报表层用 null 表示未知）。
 * 不满足 → { ok:false, reason:'需要 dsh …' }。
 *
 * @param {object|null} pkg package.json 对象
 * @param {string|null} runtimeVersion
 * @returns {{ok:boolean, reason?:string}}
 */
export function checkCompatibility(pkg, runtimeVersion) {
  const range = isObject(pkg) && typeof pkg.engines?.dsh === 'string' ? pkg.engines.dsh.trim() : ''
  const runtime = typeof runtimeVersion === 'string' ? runtimeVersion.trim() : ''
  if (range === '' || runtime === '') return { ok: true, reason: 'unknown' }

  const current = parseSemver(runtime)
  if (!current) return { ok: true, reason: 'unknown' }
  const satisfied = evaluateRange(range, current)
  if (satisfied === null) return { ok: true, reason: 'unknown' }
  if (satisfied) return { ok: true }
  return { ok: false, reason: `需要 dsh ${range}，当前运行时 ${runtime}` }
}

// ---------------------------------------------------------------- HEAD

/**
 * 解析候选仓库默认分支的 HEAD 提交（固定到 40 位 SHA）。
 *
 * @param {{getHead?:Function}|null} github createGithub 返回的客户端（或同形替身）
 * @param {object|string} candidate Candidate 或 owner/repo 字符串
 * @returns {Promise<{ok:true,commit:string,branch:string|null,date?:string|null}|{ok:false,error:object}>}
 */
export async function resolveHead(github, candidate) {
  const fullName = typeof candidate === 'string' ? candidate : candidate?.fullName
  if (typeof fullName !== 'string' || !/^[^\s/]+\/[^\s/]+$/.test(fullName.trim())) {
    return failure('invalid-candidate', `无法从候选解析仓库名：${JSON.stringify(fullName ?? null)}`)
  }
  if (!github || typeof github.getHead !== 'function') {
    return failure('github-unavailable', 'GitHub 客户端不可用，无法解析默认分支 HEAD')
  }

  let result
  try {
    result = await github.getHead(fullName.trim())
  } catch (error) {
    return failure('network', `解析默认分支 HEAD 失败：${error?.message ?? error}`)
  }
  if (!result || result.ok !== true) {
    const error = result?.error
    if (error && typeof error === 'object') return { ok: false, error }
    return failure('network', `解析默认分支 HEAD 失败：${fullName}`)
  }

  const sha = result.commit?.sha ?? result.sha
  if (typeof sha !== 'string' || !HEX40.test(sha.trim())) {
    return failure('protocol', `HEAD 提交不是 40 位十六进制 SHA：${fullName}`)
  }
  return {
    ok: true,
    commit: sha.trim().toLowerCase(),
    branch: typeof result.branch === 'string' && result.branch !== '' ? result.branch : null,
  }
}

// ---------------------------------------------------------------- 调用目标

/**
 * 决定安装后优先调用哪个工具模块。
 *
 * preferred 中在 inspection.declaredTools 里的排前面；其余 declaredTools 按声明顺序补齐。
 *
 * @param {object} inspection Inspection
 * @param {string[]} [preferred]
 * @returns {{primary:string|null, candidates:string[]}}
 */
export function pickInvocationTargets(inspection, preferred = []) {
  const declared = Array.isArray(inspection?.declaredTools)
    ? inspection.declaredTools.filter((name) => typeof name === 'string' && name.trim() !== '')
    : []
  const preferredList = Array.isArray(preferred)
    ? preferred.filter((name) => typeof name === 'string' && name.trim() !== '')
    : []

  const declaredSet = new Set(declared)
  const candidates = []
  const seen = new Set()
  for (const name of preferredList) {
    if (!declaredSet.has(name) || seen.has(name)) continue
    seen.add(name)
    candidates.push(name)
  }
  for (const name of declared) {
    if (seen.has(name)) continue
    seen.add(name)
    candidates.push(name)
  }
  return { primary: candidates[0] ?? null, candidates }
}
