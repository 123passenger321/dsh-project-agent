import { fail } from './errors.mjs'

const REPO_SHORTHAND = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:@(\S+))?$/

export const MODES = Object.freeze(['auto', 'raw', 'api', 'archive', 'release', 'gist', 'git'])

function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

function splitPath(pathname) {
  return String(pathname || '')
    .split('/')
    .filter(Boolean)
    .map(decodeSegment)
}

function stripRefPrefix(ref) {
  return String(ref || '').replace(/^refs\/(?:heads|tags)\//, '')
}

function stripArchiveExt(ref) {
  return String(ref || '').replace(/\.(?:zip|tar\.gz|tgz)$/i, '')
}

function cleanRepoName(repo) {
  return String(repo || '').replace(/\.git$/i, '')
}

/**
 * 解析 GitHub 链接或 owner/repo 简写。
 * 支持：仓库页、blob/tree/raw、releases、archive、raw.githubusercontent.com、
 * codeload、gist、api.github.com 的 contents/releases/gists 链接。
 */
export function parseGitHubUrl(input, { allowInsecure = false } = {}) {
  let text = String(input ?? '').trim()
  if (!text) fail('github/invalid-url', '链接不能为空。')

  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    const shorthand = text.match(REPO_SHORTHAND)
    if (shorthand) {
      return {
        kind: 'repo',
        owner: shorthand[1],
        repo: cleanRepoName(shorthand[2]),
        ref: shorthand[3] || '',
        path: '',
        asset: '',
        gistId: '',
        gistUser: '',
        format: 'zip',
        url: 'https://github.com/' + shorthand[1] + '/' + cleanRepoName(shorthand[2]),
        original: text,
      }
    }
    if (text.startsWith('github.com/') || text.startsWith('www.github.com/')) text = 'https://' + text
    else fail('github/invalid-url', '无法识别这个链接；请粘贴 https://github.com/... 形式的地址。')
  }

  let url
  try {
    url = new URL(text)
  } catch {
    fail('github/invalid-url', '不是合法的链接：' + input)
  }
  if (url.username || url.password) fail('github/invalid-url', '链接里不能带用户名或密码。')
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && allowInsecure)) {
    fail('github/insecure-url', '只允许 https 链接。')
  }
  const host = url.hostname.toLowerCase()
  const segments = splitPath(url.pathname)
  const refQuery = url.searchParams.get('ref') || url.searchParams.get('branch') || ''
  const result = {
    kind: 'repo',
    owner: '',
    repo: '',
    ref: '',
    path: '',
    asset: '',
    gistId: '',
    gistUser: '',
    format: 'zip',
    url: url.href,
    original: String(input).trim(),
  }

  if (host === 'github.com' || host === 'www.github.com') {
    if (segments.length < 2) fail('github/invalid-url', '链接里缺少仓库名（应为 github.com/owner/repo）。')
    result.owner = segments[0]
    result.repo = cleanRepoName(segments[1])
    const rest = segments.slice(2)
    if (rest.length === 0) return result
    const marker = rest[0]
    if (marker === 'tree' || marker === 'blob' || marker === 'raw') {
      result.kind = marker === 'tree' ? 'tree' : 'file'
      result.ref = rest[1] || ''
      result.path = rest.slice(2).join('/')
      return result
    }
    if (marker === 'commit') {
      result.kind = 'tree'
      result.ref = rest[1] || ''
      return result
    }
    if (marker === 'releases') {
      if (rest[1] === 'tag') {
        result.kind = 'release'
        result.ref = rest[2] || ''
        return result
      }
      if (rest[1] === 'download') {
        result.kind = 'release-asset'
        result.ref = rest[2] || ''
        result.asset = rest.slice(3).join('/')
        return result
      }
      result.kind = 'release'
      result.ref = ''
      return result
    }
    if (marker === 'archive') {
      result.kind = 'archive'
      result.ref = stripArchiveExt(stripRefPrefix(rest.slice(1).join('/')))
      result.format = /\.tar\.gz$|\/tgz$/i.test(url.pathname) ? 'tar.gz' : 'zip'
      return result
    }
    fail('github/invalid-url', '暂不认识这种 GitHub 链接：' + url.href)
  }

  if (host === 'raw.githubusercontent.com') {
    if (segments.length < 4) fail('github/invalid-url', 'raw 链接缺少 owner/repo/ref/路径。')
    result.kind = 'file'
    result.owner = segments[0]
    result.repo = cleanRepoName(segments[1])
    result.ref = segments[2]
    result.path = segments.slice(3).join('/')
    return result
  }

  if (host === 'codeload.github.com') {
    if (segments.length < 4) fail('github/invalid-url', 'codeload 链接格式不完整。')
    result.kind = 'archive'
    result.owner = segments[0]
    result.repo = cleanRepoName(segments[1])
    result.format = segments[2] === 'tar.gz' ? 'tar.gz' : 'zip'
    result.ref = stripRefPrefix(segments.slice(3).join('/'))
    return result
  }

  if (host === 'gist.github.com') {
    if (segments.length === 0) fail('github/invalid-url', 'gist 链接缺少 id。')
    result.kind = 'gist'
    result.gistId = segments[segments.length - 1] === 'raw' ? segments[segments.length - 2] : segments[segments.length - 1]
    result.gistUser = segments.length > 1 ? segments[0] : ''
    if (!/^[0-9a-f]{20,64}$/i.test(result.gistId)) {
      // 有些 gist 链接形如 gist.github.com/user/<id>，仍有 32 位 id；不符时按最后一段处理，后续 API 会报错。
      result.gistId = segments[segments.length - 1]
    }
    return result
  }

  if (host === 'api.github.com') {
    if (segments[0] === 'repos' && segments.length >= 3) {
      result.owner = segments[1]
      result.repo = cleanRepoName(segments[2])
      if (segments[3] === 'contents') {
        result.kind = 'api'
        result.path = segments.slice(4).join('/')
        result.ref = refQuery
        return result
      }
      if (segments[3] === 'releases') {
        result.kind = 'release'
        if (segments[4] === 'tags') result.ref = segments[5] || ''
        return result
      }
      if (segments[3] === 'git' && segments[4] === 'trees') {
        result.kind = 'tree'
        result.ref = segments[5] || refQuery
        return result
      }
      return result
    }
    if (segments[0] === 'gists' && segments.length >= 2) {
      result.kind = 'gist'
      result.gistId = segments[1]
      return result
    }
    fail('github/invalid-url', '暂不认识这种 GitHub API 链接：' + url.href)
  }

  fail('github/host-not-allowed', '只支持 GitHub 官方域名：' + host)
}

/** auto 模式按链接类型选最省事的方式。 */
export function planFor(parsed, options = {}) {
  const requested = String(options.mode || 'auto').toLowerCase()
  if (!MODES.includes(requested)) fail('github/invalid-mode', '不支持的下载方式：' + requested + '（可选 ' + MODES.join('/') + '）')

  const plan = {
    mode: requested,
    kind: parsed.kind,
    owner: parsed.owner || '',
    repo: parsed.repo || '',
    ref: String(options.ref || parsed.ref || ''),
    path: options.path !== undefined && options.path !== null && String(options.path) !== ''
      ? String(options.path)
      : String(parsed.path || ''),
    asset: String(options.asset || parsed.asset || ''),
    gistId: parsed.gistId || '',
    gistUser: parsed.gistUser || '',
    format: parsed.format || 'zip',
    source: parsed.url || parsed.original || '',
    original: parsed.original || '',
    extract: options.extract !== false,
  }
  plan.path = plan.path.replace(/^\/+|\/+$/g, '')

  if (requested === 'auto') {
    if (parsed.kind === 'file') plan.mode = 'raw'
    else if (parsed.kind === 'release' || parsed.kind === 'release-asset') plan.mode = 'release'
    else if (parsed.kind === 'gist') plan.mode = 'gist'
    else if (parsed.kind === 'api') plan.mode = 'api'
    else plan.mode = 'archive'
  }

  if ((plan.mode === 'raw' || plan.mode === 'api' || plan.mode === 'archive' || plan.mode === 'git') && (!plan.owner || !plan.repo)) {
    fail('github/invalid-url', '这个下载方式需要 owner/repo（仓库名）。')
  }
  if (plan.mode === 'raw' && !plan.path) fail('github/invalid-path', 'raw 方式需要一个具体文件路径（例如 /blob/main/README.md）。')
  if (plan.mode === 'gist' && !plan.gistId) fail('github/invalid-url', 'gist 方式需要 gist id。')
  if (plan.mode === 'release' && (!plan.owner || !plan.repo)) fail('github/invalid-url', 'release 方式需要 owner/repo。')
  return plan
}

/** 给页面和工具看的一句计划描述。 */
export function describePlan(plan) {
  const label = {
    raw: 'raw 直链（单文件）',
    api: 'GitHub API（文件 / 目录）',
    archive: plan.extract ? '仓库压缩包（zip 解包）' : '仓库压缩包（只存 zip）',
    release: 'Release 资产',
    gist: 'Gist 文件',
    git: 'git 稀疏克隆',
    auto: '自动',
  }[plan.mode] || plan.mode
  const parts = [label]
  if (plan.owner && plan.repo) parts.push(plan.owner + '/' + plan.repo)
  if (plan.ref) parts.push('ref=' + plan.ref)
  if (plan.path) parts.push('path=' + plan.path)
  if (plan.asset) parts.push('asset=' + plan.asset)
  if (plan.gistId) parts.push('gist=' + plan.gistId)
  return parts.join(' · ')
}

/** 简单 glob：* 匹配任意字符，? 匹配单字符；用于 release 资产筛选。 */
export function globMatch(pattern, value) {
  if (!pattern) return true
  let source = '^'
  for (const char of String(pattern)) {
    if (char === '*') source += '.*'
    else if (char === '?') source += '.'
    else source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  source += '$'
  try {
    return new RegExp(source, 'i').test(String(value))
  } catch {
    return String(value).toLowerCase() === String(pattern).toLowerCase()
  }
}

/** 每个仓库在批量下载时用的子目录名。 */
export function slugOf(plan) {
  const base = [plan.owner, plan.repo].filter(Boolean).join('-') || 'gist-' + plan.gistId.slice(0, 8) || 'github-download'
  const ref = plan.ref ? '-' + plan.ref.replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 24) : ''
  return (base + ref).replace(/[<>:"|?*\\/]/g, '_').slice(0, 80) || 'github-download'
}
