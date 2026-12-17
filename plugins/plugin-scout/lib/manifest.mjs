/**
 * manifest.mjs —— 候选插件体检（W2）。
 *
 * 对外契约（docs/CONTRACT.md §3.4）：
 *   parseBundlePatch(text)              → { ok:true, rows, tools } | { ok:false, error }
 *   inspectCandidate(candidate, deps, config) → Inspection（§2）
 *   scanRisk(files, scripts)            → { level, flags }
 *   normalizePatchPath(p)               → string | null
 *
 * 抓取策略（不联网，全部走 deps.fetch，可注入 fakeFetch 测试）：
 * - npm 来源：https://cdn.jsdelivr.net/npm/<pkg>[@<ver>]/<path>
 *   没有版本时先抓不带版本号的 package.json（jsDelivr 解析 latest），用其中的 version 回填。
 * - git 来源：https://raw.githubusercontent.com/<owner>/<repo>/<commit>/<path>
 * - github 来源（无 commit）：先 resolveHead 取默认分支 HEAD sha，固定提交后再抓 raw。
 * - 根 package.json 无 dsh.bundle 时，依次尝试 source.path、packages/<name>、plugins/<name>、
 *   packages/*、plugins/*（最多 6 个 package.json）；仍未找到 → ok:false + error.code='not-bundle'。
 */
import { Buffer } from 'node:buffer'

import { createGithub } from './github.mjs'
import {
  checkCompatibility,
  normalizeRepoUrl,
  resolveHead,
  safeBuildGitSpec,
} from './resolve.mjs'

const MAX_PACKAGE_JSON_ATTEMPTS = 6
const MAX_PATCH_FILES = 6
const MAX_ENTRY_FILES = 3
const MAX_CODE_FILES = 3
const DEFAULT_MAX_BYTES = 262144
const DEFAULT_TIMEOUT_MS = 20000
const DEFAULT_USER_AGENT = 'dsh-plugin-scout/1.0.0'
const CODE_FILE_RE = /\.(?:js|mjs|cjs)$/i
const ENTRY_FILE_RE = /\.(?:js|mjs|cjs|json)$/i
const HEX40 = /^[0-9a-f]{40}$/i
const SEVERITY_RANK = { risk: 3, warn: 2, info: 1 }

/** pkg 只保留这些字段（值原样）。 */
const PACKAGE_FIELDS = [
  'name',
  'version',
  'description',
  'license',
  'scripts',
  'engines',
  'main',
  'module',
  'exports',
  'repository',
  'dsh',
  'peerDependencies',
]

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

const positiveInt = (...candidates) => {
  for (const candidate of candidates) {
    const value = Number(candidate)
    if (Number.isFinite(value) && value > 0) return Math.trunc(value)
  }
  return undefined
}

/** 统一失败对象；error 必须是可 JSON 序列化的纯对象。 */
function failure(code, message, extra = {}) {
  return { ok: false, error: { code, message, ...extra } }
}

/** 截断长文本，便于写进 evidence / notes。 */
function clip(text, max = 120) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length > max ? `${value.slice(0, max)}…` : value
}

// ---------------------------------------------------------------- patch yaml

/** 去掉 YAML 行尾注释（引号内的 # 不算注释）。 */
function stripComment(line) {
  let quote = null
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (quote !== null) {
      if (char === quote) {
        if (quote === "'" && line[index + 1] === "'") {
          index += 1
          continue
        }
        quote = null
      } else if (char === '\\' && quote === '"') {
        index += 1
      }
    } else if (char === '"' || char === "'") {
      quote = char
    } else if (char === '#') {
      return line.slice(0, index)
    }
  }
  return line
}

/** 解析 `key: value`；不是映射行时返回 null。 */
function splitKeyValue(line) {
  const colon = line.indexOf(':')
  if (colon < 0) return null
  const key = line.slice(0, colon).trim()
  if (!/^[A-Za-z_][\w-]*$/.test(key)) return null
  return { key, value: line.slice(colon + 1).trim() }
}

/** 解析简单 YAML 标量（字符串 / 布尔 / null）。 */
function parseScalar(value) {
  const text = value.trim()
  if (text === '') return ''
  if (
    text.length >= 2 &&
    ((text.startsWith("'") && text.endsWith("'")) || (text.startsWith('"') && text.endsWith('"')))
  ) {
    const inner = text.slice(1, -1)
    if (text[0] === "'") return inner.replace(/''/g, "'")
    return inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\').replace(/\\n/g, '\n')
  }
  if (text === 'true') return true
  if (text === 'false') return false
  if (text === 'null' || text === '~') return null
  return text
}

/** 只接受 id / name / group / disabled 四个行字段。 */
function assignRowField(row, key, value) {
  if (key === 'id' || key === 'name') {
    if (typeof value === 'string') row[key] = value.trim()
    return
  }
  if (key === 'group' || key === 'disabled') {
    row[key] = value === true || value === 'true'
  }
}

/**
 * 解析 DSH bundle patch（YAML 子集）。
 *
 * 仅关心 `- insert:` 下的插件行；group 行保留但由使用方过滤。
 * 不追求完整 YAML：只支持块状 sequence/mapping + 简单标量 + 注释。
 *
 * @param {string} text
 * @returns {{ok:true, rows:{id:string,name:string,group:boolean,disabled:boolean}[], tools:string[]}|{ok:false,error:object}}
 */
export function parseBundlePatch(text) {
  if (typeof text !== 'string') {
    return failure('invalid-patch', 'patch 内容必须是字符串')
  }

  const rows = []
  let inInsert = false
  let insertColumn = -1
  let rowColumn = -1
  let fieldColumn = -1
  let current = null
  let foundInsert = false

  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  for (const rawLine of lines) {
    const line = stripComment(rawLine).replace(/\t/g, '  ')
    if (line.trim() === '') continue
    const indent = line.length - line.trimStart().length
    const trimmed = line.trim()

    // 顶层（或任意缩进）的 `- insert:` / `insert:` 标记。
    const insertMatch = trimmed.match(/^-?\s*insert\s*:\s*$/)
    if (insertMatch) {
      foundInsert = true
      inInsert = true
      insertColumn = indent
      rowColumn = -1
      fieldColumn = -1
      current = null
      continue
    }

    if (inInsert) {
      // 缩进回到 insert 同级或更浅 → insert 段结束。
      if (indent <= insertColumn) {
        inInsert = false
        current = null
        continue
      }

      const rowMatch = trimmed.match(/^-\s+(.*)$/)
      if (rowMatch && (rowColumn === -1 || indent === rowColumn)) {
        rowColumn = indent
        fieldColumn = -1
        current = { id: '', name: '', group: false, disabled: false }
        rows.push(current)
        const pair = splitKeyValue(rowMatch[1])
        if (pair) assignRowField(current, pair.key, parseScalar(pair.value))
        continue
      }

      // 只把行首 `- ` 之后第一层的 key 当成行字段，忽略嵌套 config/isolate。
      if (current && rowColumn !== -1 && indent > rowColumn) {
        const pair = splitKeyValue(trimmed)
        if (!pair) continue
        if (fieldColumn === -1) fieldColumn = indent
        if (indent === fieldColumn) assignRowField(current, pair.key, parseScalar(pair.value))
      }
    }
  }

  if (!foundInsert) {
    if (text.trim() === '') return { ok: true, rows: [], tools: [] }
    return failure('invalid-patch', 'patch 中未找到 insert 段')
  }

  const tools = []
  const seen = new Set()
  for (const row of rows) {
    if (row.group === true) continue
    if (typeof row.name !== 'string' || row.name.trim() === '') continue
    if (seen.has(row.name)) continue
    seen.add(row.name)
    tools.push(row.name)
  }
  return { ok: true, rows, tools }
}

/**
 * 归一化 patch / 入口的相对路径。
 * 拒绝绝对路径、`..`、空段、URL；合法时返回去前缀后的 posix 相对路径。
 *
 * @param {string} p
 * @returns {string|null}
 */
export function normalizePatchPath(p) {
  if (typeof p !== 'string') return null
  let value = p.trim()
  if (value === '') return null
  value = value.replace(/\\/g, '/')
  if (/^[A-Za-z]:\//.test(value) || value.startsWith('/')) return null
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return null
  value = value.replace(/^\.\/+/, '').replace(/\/+$/, '')
  if (value === '') return null
  const segments = value.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return null
  return segments.join('/')
}

// ---------------------------------------------------------------- 安全扫描

/**
 * 扫描文件内容 + 安装脚本中的危险模式。
 *
 * @param {{path:string,text:string}[]} files
 * @param {Record<string,string>|null|undefined} scripts
 * @returns {{level:'ok'|'warn'|'risk', flags:{code:string,severity:'info'|'warn'|'risk',text:string,evidence?:string}[]}}
 */
export function scanRisk(files, scripts) {
  const flags = []
  const seen = new Set()
  const codeCount = new Map()
  const MAX_EVIDENCE_PER_CODE = 3
  const push = (code, severity, text, evidence) => {
    const count = codeCount.get(code) ?? 0
    if (count >= MAX_EVIDENCE_PER_CODE) return
    const key = `${code}\u0000${evidence ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    codeCount.set(code, count + 1)
    const flag = { code, severity, text }
    if (evidence) flag.evidence = evidence
    flags.push(flag)
  }

  // 1) 安装脚本：安装时执行任意命令，最高风险。
  if (isObject(scripts)) {
    for (const key of ['preinstall', 'install', 'postinstall']) {
      const value = scripts[key]
      if (typeof value === 'string' && value.trim() !== '') {
        push(
          'install-scripts',
          'risk',
          `package.json 声明了 ${key} 安装脚本，安装时会执行任意命令`,
          `${key}: ${clip(value)}`,
        )
      }
    }
  }

  // 2) 代码内容逐行扫描；正则刻意收窄，避免把 re.exec() 之类误判成子进程调用。
  const CHILD_PROCESS_MODULE = /(?:from|require\s*\()\s*['"](?:node:)?child_process['"]/
  const CHILD_PROCESS_CALL = /(?<![.\w$])(?:spawn|spawnSync|execFile|execFileSync|execSync|fork)\s*\(/
  const CHILD_PROCESS_LITERAL = /['"](?:node:)?child_process['"]/
  const fileList = Array.isArray(files) ? files.filter(isObject) : []
  for (const file of fileList) {
    if (typeof file.text !== 'string' || file.text === '') continue
    const filePath = typeof file.path === 'string' && file.path !== '' ? file.path : '(unknown)'
    const lines = file.text.split(/\r?\n/)
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]
      const evidence = `${filePath}:${index + 1} ${clip(line)}`

      if (
        CHILD_PROCESS_MODULE.test(line) ||
        CHILD_PROCESS_CALL.test(line) ||
        CHILD_PROCESS_LITERAL.test(line)
      ) {
        push('child-process', 'warn', '代码调用子进程（child_process / spawn / execFile 等），可执行系统命令', evidence)
      }
      if (/\beval\s*\(|new\s+Function\s*\(/.test(line)) {
        push('dynamic-eval', 'warn', '代码使用 eval / new Function 动态执行字符串，存在注入风险', evidence)
      }
      if (/\batob\s*\(/.test(line)) {
        push('base64-decode', 'warn', '代码使用 atob 解码 Base64，常见于隐藏载荷', evidence)
      }
      if (/process\.env/.test(line)) {
        push('env-access', 'info', '代码读取 process.env 环境变量，可能接触凭据', evidence)
      }
      if (/(?<![.\w$])(?:writeFile|appendFile|unlink|rm|rmSync)\s*\(/.test(line)) {
        push('file-write', 'info', '代码可能写入或删除文件', evidence)
      }

      const urls = line.match(/https?:\/\/[^\s'"`<>)]+/gi)
      if (urls && urls.length > 0) {
        if (/(?:\btoken\b|\bsecret\b|\bkey\b|password|credential)/i.test(line)) {
          push('secret-exfil', 'warn', '代码把外部 URL 与 token/secret/key 放在一起，疑似外发凭据', evidence)
        } else {
          push('network-call', 'info', `代码包含外部网络请求地址 ${clip(urls[0], 80)}`, evidence)
        }
      }
    }
  }

  flags.sort((a, b) => (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0))
  let level = 'ok'
  if (flags.some((flag) => flag.severity === 'risk')) level = 'risk'
  else if (flags.some((flag) => flag.severity === 'warn')) level = 'warn'
  return { level, flags }
}

// ---------------------------------------------------------------- 内部工具

function joinPath(baseDir, relPath) {
  const base = String(baseDir ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
  const rel = String(relPath ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '')
  if (rel === '') return base
  return base === '' ? rel : `${base}/${rel}`
}

function encodePathSegments(value) {
  return String(value)
    .split('/')
    .filter((segment) => segment !== '')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

/** 取出 dsh.bundle.patch 声明的 path（归一化、去重）。 */
function patchPathsOf(pkg) {
  const bundle = pkg?.dsh?.bundle
  if (!isObject(bundle)) return []
  const raw = bundle.patch
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []
  const result = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const normalized = normalizePatchPath(item)
    if (normalized && !result.includes(normalized)) result.push(normalized)
  }
  return result
}

/** 从 main / module / exports 收集入口文件候选。 */
function entryCandidates(pkg) {
  const result = []
  const push = (value) => {
    if (typeof value !== 'string') return
    const normalized = normalizePatchPath(value)
    if (normalized === null) return
    if (!ENTRY_FILE_RE.test(normalized)) return
    if (!result.includes(normalized)) result.push(normalized)
  }
  const collect = (value) => {
    if (typeof value === 'string') {
      push(value)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) collect(item)
      return
    }
    if (isObject(value)) {
      for (const [key, item] of Object.entries(value)) {
        if (key.startsWith('.') || key === 'import' || key === 'require' || key === 'default') collect(item)
      }
    }
  }
  push(pkg?.main)
  push(pkg?.module)
  collect(pkg?.exports)
  return result
}

/** pkg 只保留契约约定的字段。 */
function pickPackageFields(pkg) {
  if (!isObject(pkg)) return null
  const result = {}
  for (const key of PACKAGE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(pkg, key) && pkg[key] !== undefined) result[key] = pkg[key]
  }
  return result
}

/** Candidate → 数据来源（npm / git）。 */
function resolveSource(candidate) {
  const source = isObject(candidate.source) ? candidate.source : null
  if (source && (source.type === 'npm' || source.type === 'git')) return source
  if (typeof candidate.installSpec === 'string' && candidate.installSpec.startsWith('git+')) {
    const match = /^git\+(https:\/\/[^#]+)#([0-9a-f]{40})(?:&path:\/([^&\s]+))?$/i.exec(candidate.installSpec.trim())
    if (match) return { type: 'git', url: match[1], commit: match[2], path: match[3] ?? undefined }
  }
  if (candidate.kind === 'github' || candidate.kind === 'hub') return { type: 'git', url: gitUrlOf(candidate, null) }
  if (typeof candidate.name === 'string' && candidate.name !== '') return { type: 'npm' }
  return null
}

function gitUrlOf(candidate, source) {
  if (source && typeof source.url === 'string' && source.url.trim() !== '') return source.url.trim()
  if (typeof candidate.repositoryUrl === 'string' && candidate.repositoryUrl.trim() !== '') {
    return candidate.repositoryUrl.trim()
  }
  const fullName = typeof candidate.fullName === 'string' ? candidate.fullName.trim() : ''
  if (/^[^\s/]+\/[^\s/]+$/.test(fullName)) return `https://github.com/${fullName}.git`
  return ''
}

function npmNameOf(candidate, source) {
  if (source && typeof source.name === 'string' && source.name.trim() !== '') return source.name.trim()
  if (typeof candidate.name === 'string' && candidate.name.trim() !== '') return candidate.name.trim()
  const spec = typeof candidate.installSpec === 'string' ? candidate.installSpec.trim() : ''
  if (spec === '' || spec.startsWith('git+')) return ''
  const at = spec.lastIndexOf('@')
  return at > 0 ? spec.slice(0, at) : spec
}

function npmVersionOf(candidate, source) {
  if (source && typeof source.version === 'string' && source.version.trim() !== '') return source.version.trim()
  const spec = typeof candidate.installSpec === 'string' ? candidate.installSpec.trim() : ''
  if (spec === '' || spec.startsWith('git+')) return null
  const at = spec.lastIndexOf('@')
  if (at <= 0) return null
  const version = spec.slice(at + 1).trim()
  return version === '' ? null : version
}

/** 缺省 ok:false 的 Inspection 骨架，所有失败路径都返回它的变体。 */
function createBaseInspection(candidate) {
  return {
    ok: false,
    id: typeof candidate.id === 'string' ? candidate.id : '',
    fullName: typeof candidate.fullName === 'string' ? candidate.fullName : '',
    sourceKind: 'npm',
    version: null,
    commit: null,
    packageDir: '',
    pkg: null,
    isBundle: false,
    patchFiles: [],
    tools: [],
    declaredTools: [],
    security: { level: 'ok', flags: [] },
    filesInspected: [],
    fetchErrors: [],
    installSpec: null,
    notes: [],
    compatibility: null,
  }
}

function failInspection(base, code, message, detail) {
  const error = { code, message }
  if (detail !== undefined) error.detail = detail
  base.ok = false
  base.error = error
  return base
}

/** 构造 GitHub 客户端：优先 deps.github，其次 deps.createGithub / github.mjs。 */
function getGithubClient(deps, config) {
  if (deps.github && typeof deps.github.getHead === 'function') return deps.github
  try {
    const factory = typeof deps.createGithub === 'function' ? deps.createGithub : createGithub
    return factory(deps, { ...config, token: config.githubToken ?? config.token })
  } catch (error) {
    deps.log?.warn?.('[plugin-scout] 无法创建 GitHub 客户端', error?.message ?? error)
    return null
  }
}

// ---------------------------------------------------------------- 抓取 provider

/**
 * 统一封装 npm(jsDelivr) / git(raw.githubusercontent) 的抓取。
 * 所有请求带超时 + 外部 signal，内存缓存同一 URL。
 */
function createProvider({ sourceKind, npmName, fullName, commit, version, deps, config }) {
  const dep = isObject(deps) ? deps : {}
  const cfg = isObject(config) ? config : {}
  const fetchImpl = typeof dep.fetch === 'function' ? dep.fetch : globalThis.fetch
  const maxBytes = positiveInt(cfg.maxFileBytes, dep.maxFileBytes, DEFAULT_MAX_BYTES) ?? DEFAULT_MAX_BYTES
  const timeoutMs = positiveInt(cfg.timeoutMs, dep.timeoutMs, DEFAULT_TIMEOUT_MS) ?? DEFAULT_TIMEOUT_MS
  const userAgent =
    typeof cfg.userAgent === 'string' && cfg.userAgent !== '' ? cfg.userAgent : DEFAULT_USER_AGENT
  let currentVersion = typeof version === 'string' && version !== '' ? version : null

  const textCache = new Map()
  const jsonCache = new Map()
  const contentsCache = new Map()
  let npmTreeCache

  const buildSignal = () => {
    if (typeof AbortSignal === 'undefined' || typeof AbortSignal.timeout !== 'function') return undefined
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const external = cfg.signal ?? dep.signal
    if (!external) return timeoutSignal
    if (typeof AbortSignal.any === 'function') return AbortSignal.any([timeoutSignal, external])
    return timeoutSignal
  }

  const httpCode = (status) => {
    if (status === 404) return 'not-found'
    if (status === 403 || status === 429) return 'rate-limit'
    if (status >= 500) return 'server-error'
    return 'http-error'
  }

  async function requestText(url, label, extraHeaders = {}) {
    if (textCache.has(url)) return textCache.get(url)
    const promise = (async () => {
      if (typeof fetchImpl !== 'function') {
        return failure('network', `当前环境没有可用的 fetch，无法抓取 ${label}`)
      }
      let response
      try {
        response = await fetchImpl(url, {
          method: 'GET',
          headers: { 'User-Agent': userAgent, ...extraHeaders },
          signal: buildSignal(),
        })
      } catch (error) {
        const name = error?.name ?? ''
        const timeout = name === 'TimeoutError' || name === 'AbortError' || /timeout|abort/i.test(String(error?.message ?? ''))
        return failure(
          timeout ? 'timeout' : 'network',
          `${timeout ? '请求超时' : '网络请求失败'}：${label}（${error?.message ?? error}）`,
        )
      }
      if (!response || response.ok !== true) {
        const status = Number(response?.status) || 0
        return failure(httpCode(status), `抓取 ${label} 失败（HTTP ${status || 'unknown'}）`, { status })
      }
      let buffer
      try {
        buffer = Buffer.from(await response.arrayBuffer())
      } catch (error) {
        return failure('network', `读取响应失败：${label}（${error?.message ?? error}）`)
      }
      const truncated = buffer.byteLength > maxBytes
      const bytes = truncated ? maxBytes : buffer.byteLength
      // 截断可能切在多字节字符中间，去掉尾部替换符。
      const text = new TextDecoder('utf-8').decode(buffer.subarray(0, bytes)).replace(/\uFFFD+$/, '')
      return { ok: true, text, bytes, truncated }
    })()
    textCache.set(url, promise)
    return promise
  }

  async function requestJson(url, label, extraHeaders = {}) {
    if (jsonCache.has(url)) return jsonCache.get(url)
    const promise = (async () => {
      const result = await requestText(url, label, extraHeaders)
      if (!result.ok) return result
      try {
        return { ok: true, value: JSON.parse(result.text), bytes: result.bytes }
      } catch (error) {
        return failure('invalid-json', `${label} 不是合法 JSON：${error?.message ?? error}`)
      }
    })()
    jsonCache.set(url, promise)
    return promise
  }

  function fileUrl(relPath) {
    const clean = String(relPath ?? '').replace(/^\/+/, '')
    if (sourceKind === 'npm') {
      const versionPart = currentVersion ? `@${currentVersion}` : ''
      return `https://cdn.jsdelivr.net/npm/${npmName}${versionPart}/${clean}`
    }
    return `https://raw.githubusercontent.com/${fullName}/${commit}/${clean}`
  }

  async function fetchFile(relPath, role = 'file') {
    const result = await requestText(fileUrl(relPath), relPath)
    if (result.ok && result.truncated && role === 'package-json') {
      return failure('too-large', `${relPath} 超过单文件 ${maxBytes} 字节上限`)
    }
    return result
  }

  async function fetchPackageJson(dir) {
    const rel = dir === '' ? 'package.json' : `${dir}/package.json`
    const result = await fetchFile(rel, 'package-json')
    return { rel, ...result }
  }

  /** npm：用 jsDelivr data API 拿完整文件树（失败则 null，不影响主流程）。 */
  async function npmTree() {
    if (npmTreeCache !== undefined) return npmTreeCache
    if (sourceKind !== 'npm') {
      npmTreeCache = null
      return null
    }
    const versionPart = currentVersion ? `@${currentVersion}` : ''
    const url = `https://data.jsdelivr.com/v1/packages/npm/${npmName}${versionPart}`
    const result = await requestJson(url, `npm 文件清单 ${npmName}`)
    if (!result.ok) {
      npmTreeCache = null
      return null
    }
    const files = []
    const walk = (nodes, prefix) => {
      if (!Array.isArray(nodes)) return
      for (const node of nodes) {
        if (!isObject(node) || typeof node.name !== 'string' || node.name === '') continue
        const path = prefix === '' ? node.name : `${prefix}/${node.name}`
        if (node.type === 'directory' || Array.isArray(node.files)) walk(node.files, path)
        else files.push(path)
      }
    }
    walk(result.value?.files, '')
    npmTreeCache = files
    return files
  }

  /** git：用 GitHub contents API 列出目录（失败返回 null）。 */
  async function githubContents(dir) {
    if (sourceKind === 'npm') return null
    const key = dir === '' ? ':(root)' : dir
    if (contentsCache.has(key)) return contentsCache.get(key)
    const base =
      typeof cfg.baseUrl === 'string' && cfg.baseUrl !== ''
        ? cfg.baseUrl.replace(/\/+$/, '')
        : 'https://api.github.com'
    const pathPart = dir === '' ? '' : `/${encodePathSegments(dir)}`
    const url = `${base}/repos/${fullName}/contents${pathPart}?ref=${encodeURIComponent(commit)}`
    const headers = { Accept: 'application/vnd.github+json' }
    if (typeof cfg.githubToken === 'string' && cfg.githubToken !== '') {
      headers.Authorization = `Bearer ${cfg.githubToken}`
    }
    const result = await requestJson(url, `GitHub 目录 ${fullName}/${dir || ''}`, headers)
    let entries = null
    if (result.ok) {
      const list = Array.isArray(result.value) ? result.value : isObject(result.value) ? [result.value] : null
      if (list) {
        entries = []
        for (const item of list) {
          if (!isObject(item)) continue
          const name = typeof item.name === 'string' ? item.name : ''
          if (name === '') continue
          const path =
            typeof item.path === 'string' && item.path !== ''
              ? item.path
              : dir === ''
                ? name
                : `${dir}/${name}`
          const type = item.type === 'dir' || item.type === 'directory' ? 'dir' : 'file'
          entries.push({ name, path, type })
        }
      }
    }
    contentsCache.set(key, entries)
    return entries
  }

  /** 找最多 limit 个仓库内 .js/.mjs/.cjs 文件用于安全扫描（拿不到就跳过）。 */
  async function discoverCodeFiles(packageDir, limit) {
    const result = []
    const seen = new Set()
    const push = (path) => {
      if (typeof path !== 'string' || path === '' || seen.has(path)) return
      seen.add(path)
      result.push(path)
    }
    if (sourceKind === 'npm') {
      const tree = await npmTree()
      if (tree) {
        const inBase = []
        const rootFiles = []
        for (const path of tree) {
          if (!CODE_FILE_RE.test(path)) continue
          if (packageDir !== '' && path.startsWith(`${packageDir}/`)) inBase.push(path)
          else if (!path.includes('/')) rootFiles.push(path)
        }
        const baseDepth = (path) => path.slice(packageDir.length + 1).split('/').length
        inBase.sort((a, b) => baseDepth(a) - baseDepth(b) || a.localeCompare(b))
        rootFiles.sort()
        for (const path of inBase) {
          if (result.length >= limit) break
          push(path)
        }
        for (const path of rootFiles) {
          if (result.length >= limit) break
          push(path)
        }
      }
      return result.slice(0, limit)
    }

    const dirs = packageDir === '' ? [''] : [packageDir, '']
    for (const dir of dirs) {
      if (result.length >= limit) break
      const entries = await githubContents(dir)
      if (!entries) continue
      const files = entries
        .filter((entry) => entry.type === 'file' && CODE_FILE_RE.test(entry.name))
        .map((entry) => entry.path)
        .sort()
      for (const path of files) {
        if (result.length >= limit) break
        push(path)
      }
    }
    return result.slice(0, limit)
  }

  return {
    sourceKind,
    npmName,
    get version() {
      return currentVersion
    },
    setVersion(next) {
      if (typeof next === 'string' && next !== '') currentVersion = next
    },
    maxBytes,
    fileUrl,
    fetchFile,
    fetchPackageJson,
    npmTree,
    githubContents,
    discoverCodeFiles,
  }
}

// ---------------------------------------------------------------- 定位 bundle

/** 固定尝试顺序：根 → source.path → packages/<name> → plugins/<name>。 */
function fixedPackageDirs(source, provider, candidate) {
  const dirs = ['']
  if (source && typeof source.path === 'string' && source.path.trim() !== '') {
    dirs.push(source.path.trim())
  }
  const name = provider.npmName || (typeof candidate.name === 'string' ? candidate.name : '')
  if (typeof name === 'string' && name.trim() !== '') {
    const short = name.includes('/') ? name.split('/').pop() : name
    dirs.push(`packages/${short}`, `plugins/${short}`)
  }
  return dirs
}

/** 列出一个 monorepo 父目录下的子目录（packages/* 或 plugins/*）。 */
async function discoverSubpackageDirs(provider, parent) {
  if (provider.sourceKind === 'npm') {
    const tree = await provider.npmTree()
    if (!tree) return []
    const dirs = new Set()
    const pattern = new RegExp(`^${parent}/([^/]+)/package\\.json$`)
    for (const path of tree) {
      const match = path.match(pattern)
      if (match) dirs.add(`${parent}/${match[1]}`)
    }
    return [...dirs].sort()
  }
  const entries = await provider.githubContents(parent)
  if (!entries) return []
  return entries
    .filter((entry) => entry.type === 'dir')
    .map((entry) => `${parent}/${entry.name}`)
    .sort()
}

/**
 * 依次尝试最多 6 个 package.json，找到声明 dsh.bundle.patch 的目录。
 * @returns {Promise<{ok:true,pkg:object,packageDir:string,packageJsonPath:string,fetchErrors:object[],notes:string[],attempts:string[]}|{ok:false,code:string,message:string,pkg?:object|null,detail?:any,fetchErrors:object[],notes:string[],attempts:string[]}>}
 */
async function locateBundle({ candidate, source, provider }) {
  const fetchErrors = []
  const notes = []
  const attempts = []
  const attempted = new Set()
  let bestPkg = null
  let hardError = null
  let found = null

  const tryDir = async (dir) => {
    if (found !== null) return { done: true }
    if (attempts.length >= MAX_PACKAGE_JSON_ATTEMPTS) return { done: true }
    const normalized = dir === '' ? '' : normalizePatchPath(dir)
    if (normalized === null || attempted.has(normalized)) return { done: false }
    attempted.add(normalized)
    attempts.push(normalized)

    const fetched = await provider.fetchPackageJson(normalized)
    if (!fetched.ok) {
      fetchErrors.push({ path: fetched.rel, message: fetched.error.message })
      if (
        hardError === null &&
        ['network', 'timeout', 'rate-limit', 'server-error'].includes(fetched.error.code)
      ) {
        hardError = fetched.error
      }
      return { done: false }
    }

    let pkg
    try {
      pkg = JSON.parse(fetched.text)
    } catch (error) {
      fetchErrors.push({ path: fetched.rel, message: `package.json 不是合法 JSON：${error?.message ?? error}` })
      return { done: false }
    }
    if (!isObject(pkg)) {
      fetchErrors.push({ path: fetched.rel, message: 'package.json 顶层不是对象' })
      return { done: false }
    }

    if (bestPkg === null) bestPkg = { pkg, dir: normalized, rel: fetched.rel }
    // npm 无版本时：用刚抓到的 package.json.version 回填，后续文件走带版本的 URL。
    if (provider.sourceKind === 'npm' && provider.version === null) {
      if (typeof pkg.version === 'string' && pkg.version !== '') provider.setVersion(pkg.version)
    }

    if (patchPathsOf(pkg).length > 0) {
      found = { pkg, packageDir: normalized, packageJsonPath: fetched.rel }
      return { done: true }
    }
    notes.push(
      normalized === ''
        ? '根 package.json 未声明 dsh.bundle.patch'
        : `${normalized}/package.json 未声明 dsh.bundle.patch`,
    )
    return { done: false }
  }

  for (const dir of fixedPackageDirs(source, provider, candidate)) {
    const result = await tryDir(dir)
    if (result.done) break
  }

  if (found === null && attempts.length < MAX_PACKAGE_JSON_ATTEMPTS) {
    for (const parent of ['packages', 'plugins']) {
      if (found !== null || attempts.length >= MAX_PACKAGE_JSON_ATTEMPTS) break
      const subdirs = await discoverSubpackageDirs(provider, parent)
      for (const dir of subdirs) {
        if (found !== null || attempts.length >= MAX_PACKAGE_JSON_ATTEMPTS) break
        await tryDir(dir)
      }
    }
  }

  if (found !== null) {
    return {
      ok: true,
      pkg: found.pkg,
      packageDir: found.packageDir,
      packageJsonPath: found.packageJsonPath,
      fetchErrors,
      notes,
      attempts,
    }
  }

  if (bestPkg !== null) {
    return {
      ok: false,
      code: 'not-bundle',
      message: `候选不是 DSH bundle：${attempts.length} 个 package.json 均未声明 dsh.bundle.patch`,
      detail: { attempts, packageJson: bestPkg.rel },
      pkg: pickPackageFields(bestPkg.pkg),
      fetchErrors,
      notes,
      attempts,
    }
  }
  if (hardError !== null) {
    return {
      ok: false,
      code: hardError.code,
      message: hardError.message,
      detail: { attempts },
      pkg: null,
      fetchErrors,
      notes,
      attempts,
    }
  }
  return {
    ok: false,
    code: 'package-json-unavailable',
    message: '未找到任何 package.json（npm / raw 抓取均失败），无法判断是否为 DSH bundle',
    detail: { attempts },
    pkg: null,
    fetchErrors,
    notes,
    attempts,
  }
}

// ---------------------------------------------------------------- 体检入口

/**
 * 体检一个候选插件：抓 package.json / patch / 入口文件，解析工具行并做安全扫描。
 *
 * @param {object} candidate Candidate（§2）
 * @param {object} [deps] Deps（§1.1）；可注入 github / fetch / now / log
 * @param {object} [config] Config（§4）
 * @returns {Promise<object>} Inspection（§2）
 */
export async function inspectCandidate(candidate, deps = {}, config = {}) {
  if (!isObject(candidate)) {
    throw new TypeError('inspectCandidate(candidate): candidate 必须是对象')
  }
  const dep = isObject(deps) ? deps : {}
  const cfg = isObject(config) ? config : {}
  const base = createBaseInspection(candidate)
  const source = resolveSource(candidate)
  if (!source) return failInspection(base, 'invalid-candidate', '候选缺少可用来源（npm 包名 / GitHub 仓库）')

  const sourceKind = source.type === 'git' ? 'git' : 'npm'
  base.sourceKind = sourceKind

  // 1) 来源参数：npm 包名/版本 或 git 仓库/提交。
  const npmName = sourceKind === 'npm' ? npmNameOf(candidate, source) : ''
  const npmVersion = sourceKind === 'npm' ? npmVersionOf(candidate, source) : null
  if (sourceKind === 'npm' && npmName === '') {
    return failInspection(base, 'invalid-candidate', 'npm 来源缺少包名')
  }

  let fullName = base.fullName
  let repoUrl = ''
  let commit = null
  let declaredVersion = null
  if (sourceKind === 'git') {
    declaredVersion = typeof source.version === 'string' && source.version !== '' ? source.version : null
    repoUrl = gitUrlOf(candidate, source)
    const repo = normalizeRepoUrl(repoUrl)
    if (!repo) {
      if (repoUrl === '') return failInspection(base, 'invalid-candidate', 'git 来源缺少仓库地址')
      return failInspection(base, 'unsupported-source', `暂不支持非 GitHub 的 git 来源：${repoUrl}`)
    }
    fullName = repo.fullName
    repoUrl = `${repo.htmlUrl}.git`

    const declaredCommit = typeof source.commit === 'string' ? source.commit.trim() : ''
    if (declaredCommit !== '') {
      if (!HEX40.test(declaredCommit)) {
        return failInspection(base, 'invalid-commit', 'git 来源的 commit 必须是 40 位十六进制 SHA')
      }
      commit = declaredCommit.toLowerCase()
    } else {
      // github 来源（无版本）先取默认分支 HEAD，固定提交后再抓 raw。
      const github = getGithubClient(dep, cfg)
      const head = await resolveHead(github, { ...candidate, fullName })
      if (!head.ok) {
        return failInspection(
          base,
          head.error?.code ?? 'github-unavailable',
          head.error?.message ?? '无法解析默认分支 HEAD',
        )
      }
      commit = head.commit
    }
    base.fullName = fullName
    base.commit = commit
  }

  // 2) 定位 package.json（支持 monorepo 子目录回退）。
  const provider = createProvider({
    sourceKind,
    npmName,
    fullName,
    commit,
    version: npmVersion,
    deps: dep,
    config: cfg,
  })
  const located = await locateBundle({ candidate, source, provider })
  base.fetchErrors = located.fetchErrors
  base.notes = [...located.notes]
  base.filesInspected = []
  if (!located.ok) {
    base.pkg = located.pkg ?? null
    base.isBundle = false
    if (located.code === 'not-bundle') {
      base.notes.push('已尝试的 package.json：' + located.attempts.map((dir) => dir || '(root)').join(', '))
    }
    return failInspection(base, located.code, located.message, located.detail)
  }

  const { pkg, packageDir, packageJsonPath } = located
  base.pkg = pickPackageFields(pkg)
  base.packageDir = packageDir
  base.isBundle = true
  base.version =
    typeof pkg.version === 'string' && pkg.version !== ''
      ? pkg.version
      : (declaredVersion ?? provider.version ?? null)
  base.filesInspected.push({ path: packageJsonPath, bytes: JSON.stringify(pkg).length })

  // 3) 抓取并解析全部 patch 文件（单个失败不整体失败）。
  const patchPaths = patchPathsOf(pkg)
  const patchFiles = []
  const patchTexts = []
  for (const patchPath of patchPaths.slice(0, MAX_PATCH_FILES)) {
    const rel = joinPath(packageDir, patchPath)
    const fetched = await provider.fetchFile(rel, 'patch')
    if (!fetched.ok) {
      base.fetchErrors.push({ path: rel, message: fetched.error.message })
      continue
    }
    base.filesInspected.push({ path: rel, bytes: fetched.bytes })
    const parsed = parseBundlePatch(fetched.text)
    if (!parsed.ok) {
      patchFiles.push({ path: patchPath, rows: [], tools: [], error: parsed.error.message })
    } else {
      patchFiles.push({ path: patchPath, rows: parsed.rows, tools: parsed.tools })
      patchTexts.push({ path: rel, text: fetched.text })
    }
  }
  base.patchFiles = patchFiles

  // 4) 合并工具行：去掉 group 行、去重。
  const toolRows = patchFiles.flatMap((file) => file.rows ?? [])
  const tools = []
  const seenToolKeys = new Set()
  for (const row of toolRows) {
    if (!isObject(row) || row.group === true) continue
    if (typeof row.name !== 'string' || row.name.trim() === '') continue
    const key = `${row.id ?? ''}\u0000${row.name}`
    if (seenToolKeys.has(key)) continue
    seenToolKeys.add(key)
    tools.push({ id: typeof row.id === 'string' ? row.id : '', name: row.name, module: row.name })
  }
  base.tools = tools
  base.declaredTools = [...new Set(tools.map((tool) => tool.name))]

  // 5) 安全扫描：patch + main/exports 入口 + 最多 3 个仓库内代码文件。
  const scanFiles = [...patchTexts]
  const inspectedPaths = new Set(base.filesInspected.map((file) => file.path))
  const addScanFile = async (rel, role) => {
    if (rel === '' || inspectedPaths.has(rel)) return
    inspectedPaths.add(rel)
    const fetched = await provider.fetchFile(rel, role)
    if (!fetched.ok) {
      base.fetchErrors.push({ path: rel, message: fetched.error.message })
      return
    }
    base.filesInspected.push({ path: rel, bytes: fetched.bytes })
    scanFiles.push({ path: rel, text: fetched.text })
  }
  for (const entry of entryCandidates(pkg).slice(0, MAX_ENTRY_FILES)) {
    await addScanFile(joinPath(packageDir, entry), 'entry')
  }
  const codeFiles = await provider.discoverCodeFiles(packageDir, MAX_CODE_FILES)
  for (const rel of codeFiles) await addScanFile(rel, 'code')
  base.security = scanRisk(scanFiles, pkg.scripts)

  // 6) 安装规格：npm name@version；git 固定提交 + 子目录。
  if (sourceKind === 'npm') {
    const installName = typeof pkg.name === 'string' && pkg.name !== '' ? pkg.name : npmName
    const installVersion =
      typeof pkg.version === 'string' && pkg.version !== ''
        ? pkg.version
        : (npmVersion ?? provider.version)
    base.installSpec = installName && installVersion ? `${installName}@${installVersion}` : null
  } else {
    base.installSpec = safeBuildGitSpec({ url: repoUrl, commit, path: packageDir })
  }

  // 7) 运行时兼容性（未知用 null 表示）。
  const runtimeVersion =
    typeof cfg.runtimeVersion === 'string' && cfg.runtimeVersion !== ''
      ? cfg.runtimeVersion
      : typeof dep.runtimeVersion === 'string' && dep.runtimeVersion !== ''
        ? dep.runtimeVersion
        : null
  if (runtimeVersion && typeof pkg.engines?.dsh === 'string' && pkg.engines.dsh.trim() !== '') {
    const result = checkCompatibility(pkg, runtimeVersion)
    if (result.reason !== 'unknown') {
      base.compatibility = { ok: result.ok }
      if (typeof result.reason === 'string') base.compatibility.reason = result.reason
    }
  }

  // 8) 人读备注。
  if (sourceKind === 'npm') {
    base.notes.push(`来源：npm ${npmName}${base.version ? `@${base.version}` : '（未解析出版本）'}`)
  } else {
    base.notes.push(`来源：git ${fullName}@${commit.slice(0, 12)}`)
  }
  base.notes.push(
    packageDir === ''
      ? 'bundle 位于仓库根目录的 package.json'
      : `bundle 位于子目录 ${packageDir} 的 package.json`,
  )
  base.notes.push(
    `patch 文件 ${patchFiles.length} 个，插件行 ${tools.length} 个，工具模块 ${base.declaredTools.length} 个`,
  )
  if (base.security.level !== 'ok') {
    const summary = base.security.flags
      .filter((flag) => flag.severity === 'risk' || flag.severity === 'warn')
      .map((flag) => flag.code)
      .slice(0, 5)
      .join(', ')
    base.notes.push(`安全扫描：${base.security.level}（${summary || '详情见 flags'}）`)
  }
  if (base.compatibility !== null) {
    base.notes.push(base.compatibility.ok ? '运行时版本兼容' : `运行时版本不兼容：${base.compatibility.reason}`)
  }
  if (base.installSpec === null) base.notes.push('未能生成安装规格（installSpec=null）')

  base.ok = true
  return base
}
