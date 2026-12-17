import path from 'node:path'
import { fail } from './errors.mjs'

/** 默认允许的 GitHub 主机；重定向后的 objects.githubusercontent.com 也在此列。 */
export const GITHUB_HOSTS = Object.freeze([
  'github.com',
  'www.github.com',
  'api.github.com',
  'raw.githubusercontent.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
  'gist.github.com',
  'gist.githubusercontent.com',
  'github-releases.githubusercontent.com',
])

/** 归一化相对路径；出现 ..、绝对路径、控制字符时抛错。 */
export function normalizeRelPath(value) {
  if (value === undefined || value === null || value === '') return ''
  if (typeof value !== 'string') fail('github/invalid-path', '路径必须是字符串。')
  let text = value.replace(/\\/g, '/').trim()
  if (!text) return ''
  if (text.startsWith('/') || /^[A-Za-z]:/.test(text)) {
    fail('github/invalid-path', '目标是相对路径，不能是绝对路径或盘符路径：' + value)
  }
  if (/[\u0000-\u001f]/.test(text)) fail('github/invalid-path', '路径包含控制字符。')
  const segments = []
  for (const segment of text.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') fail('github/invalid-path', '路径不能包含 ..：' + value)
    segments.push(segment)
  }
  return segments.join('/')
}

/** 与 normalizeRelPath 相同，但失败返回 null（用于压缩包条目过滤）。 */
export function safeArchiveRel(name) {
  if (typeof name !== 'string') return null
  let text = name.replace(/\\/g, '/').trim()
  if (!text || text.endsWith('/')) return null
  if (text.startsWith('/') || /^[A-Za-z]:/.test(text)) return null
  if (/[\u0000-\u001f]/.test(text)) return null
  const segments = []
  for (const segment of text.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') return null
    segments.push(segment)
  }
  return segments.length ? segments.join('/') : null
}

export function isInside(baseDir, target) {
  const base = path.resolve(baseDir)
  const resolved = path.resolve(target)
  return resolved === base || resolved.startsWith(base + path.sep)
}

/** 把相对路径安全地拼到基准目录内。 */
export function resolveInside(baseDir, relative) {
  const base = path.resolve(baseDir)
  const target = path.resolve(base, normalizeRelPath(relative))
  if (!isInside(base, target)) fail('github/invalid-path', '目标路径逃出了下载目录：' + relative)
  return target
}

/** 校验下载目标目录：必须是绝对路径，且不能是磁盘根目录。 */
export function assertDestDir(value, label = '目标目录') {
  if (typeof value !== 'string' || !value.trim()) fail('github/invalid-dest', label + '不能为空。')
  if (!path.isAbsolute(value)) fail('github/invalid-dest', label + '必须是绝对路径：' + value)
  const resolved = path.resolve(value)
  if (resolved === path.parse(resolved).root) fail('github/invalid-dest', '不允许直接写入磁盘根目录。')
  return resolved
}

export function isLocalHost(host) {
  const name = String(host || '').toLowerCase()
  return name === 'localhost' || name === '127.0.0.1' || name === '::1' || name === '[::1]'
}

/** 只允许 GitHub 官方主机（可追加白名单）；测试可显式 allowInsecure。 */
export function assertAllowedUrl(raw, { extraHosts = [], allowInsecure = false } = {}) {
  let url
  try {
    url = new URL(String(raw))
  } catch {
    fail('github/invalid-url', '不是合法的链接：' + raw)
  }
  if (url.username || url.password) fail('github/invalid-url', '链接里不能带用户名或密码。')
  const host = url.hostname.toLowerCase()
  const extra = Array.isArray(extraHosts) ? extraHosts.map((item) => String(item).toLowerCase()) : []
  const allowed = GITHUB_HOSTS.includes(host) || extra.includes(host) || (allowInsecure && isLocalHost(host))
  if (!allowed) fail('github/host-not-allowed', '出于安全考虑，只允许 GitHub 官方域名：' + host)
  if (url.protocol === 'https:') return url
  if (url.protocol === 'http:' && (allowInsecure || isLocalHost(host))) {
    if (!allowInsecure) fail('github/insecure-url', '只允许 https 链接：' + raw)
    return url
  }
  fail('github/insecure-url', '只允许 https 链接：' + raw)
}

const RESERVED_WINDOWS_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i

/** 生成安全的文件名（不含路径），用于 release 资产与 gist 文件名。 */
export function sanitizeName(value, fallback = 'download') {
  let name = String(value ?? '').trim()
  name = name.split(/[\\/]/).pop() || ''
  name = name.replace(/[<>:"|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '')
  if (!name || name === '.' || name === '..') name = fallback
  if (RESERVED_WINDOWS_NAME.test(name)) name = '_' + name
  if (name.length > 160) {
    const dot = name.lastIndexOf('.')
    const ext = dot > 0 ? name.slice(dot) : ''
    name = name.slice(0, Math.max(1, 160 - ext.length)) + ext
  }
  return name
}
