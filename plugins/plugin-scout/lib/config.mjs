/**
 * plugin-scout 配置解析。
 *
 * 默认值集中在 DEFAULT_CONFIG；所有外部输入（bundle config / 环境变量）都在这里
 * 归一化并夹逼到安全范围，下游模块可以直接信任 Config。
 */
import { homedir } from 'node:os'
import path from 'node:path'

/** 默认插件市场索引（format 1 JSON）：unpkg 在国内通常最快，jsDelivr 作为回退。 */
export const DEFAULT_INDEXES = [
  'https://unpkg.com/dsh-plugin-catalog/index.json',
  'https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json',
]

/** 默认精选列表仓库（owner/repo），用于发现索引未收录的插件。 */
export const DEFAULT_HUBS = ['0xsline/awesome-deepseek-harness']

/** 插件默认配置。 */
export const DEFAULT_CONFIG = Object.freeze({
  indexes: DEFAULT_INDEXES,
  indexFallback: true,
  hubs: DEFAULT_HUBS,
  githubToken: null,
  maxCandidates: 12,
  maxSearchQueries: 4,
  githubSearchLimit: 8,
  indexMaxBytes: 8 * 1024 * 1024,
  hubMaxBytes: 2 * 1024 * 1024,
  timeoutMs: 30000,
  indexTimeoutMs: 120000,
  cacheTtlMs: 10 * 60 * 1000,
  maxFileBytes: 262144,
  minBoostScore: 80,
  minRelevance: 0.6,
  autoInstall: false,
  allowedOwners: [],
  blockedOwners: [],
  ledgerFile: null,
  invokeTimeoutMs: 120000,
  runtimeVersion: null,
  userAgent: 'dsh-plugin-scout/1.0.0',
})

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const clampInt = (value, fallback, lo, hi) => {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(hi, Math.max(lo, Math.trunc(n)))
}
const clampNumber = (value, fallback, lo, hi) => {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(hi, Math.max(lo, n))
}
const stringList = (value, fallback) => {
  if (!Array.isArray(value)) return [...fallback]
  const seen = new Set()
  const result = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const text = item.trim()
    if (text === '' || seen.has(text)) continue
    seen.add(text)
    result.push(text)
  }
  return result
}
const ownerList = (value) => stringList(value, []).map((owner) => owner.toLowerCase())

/**
 * 解析配置。
 * @param {object} [raw] bundle config（cordis.patch.yml 里的 config）
 * @param {NodeJS.ProcessEnv|Record<string,string|undefined>} [env]
 * @param {{homeDir?:string, pluginDir?:string, runtimeVersion?:string|null}} [info]
 * @returns {object} Config
 */
export function resolveConfig(raw, env = process.env, info = {}) {
  const source = isObject(raw) ? raw : {}
  const merged = { ...DEFAULT_CONFIG, ...source }
  const home = info.homeDir || env.USERPROFILE || env.HOME || homedir() || process.cwd()
  const ledgerFile =
    typeof merged.ledgerFile === 'string' && merged.ledgerFile.trim() !== ''
      ? path.resolve(merged.ledgerFile.trim())
      : path.join(home, '.dsh', 'plugin-scout', 'ledger.json')
  const token =
    (typeof merged.githubToken === 'string' && merged.githubToken.trim() !== '' ? merged.githubToken.trim() : null) ||
    (typeof env.GITHUB_TOKEN === 'string' && env.GITHUB_TOKEN.trim() !== '' ? env.GITHUB_TOKEN.trim() : null) ||
    (typeof env.DSH_GITHUB_TOKEN === 'string' && env.DSH_GITHUB_TOKEN.trim() !== '' ? env.DSH_GITHUB_TOKEN.trim() : null)

  return {
    indexes: stringList(merged.indexes, DEFAULT_INDEXES),
    indexFallback: merged.indexFallback !== false,
    hubs: stringList(merged.hubs, DEFAULT_HUBS),
    githubToken: token,
    maxCandidates: clampInt(merged.maxCandidates, 12, 1, 50),
    maxSearchQueries: clampInt(merged.maxSearchQueries, 4, 0, 8),
    githubSearchLimit: clampInt(merged.githubSearchLimit, 8, 1, 30),
    indexMaxBytes: clampInt(merged.indexMaxBytes, 8 * 1024 * 1024, 64 * 1024, 32 * 1024 * 1024),
    hubMaxBytes: clampInt(merged.hubMaxBytes, 2 * 1024 * 1024, 16 * 1024, 8 * 1024 * 1024),
    timeoutMs: clampInt(merged.timeoutMs, 30000, 1000, 180000),
    indexTimeoutMs: clampInt(merged.indexTimeoutMs, 120000, 5000, 300000),
    cacheTtlMs: clampInt(merged.cacheTtlMs, 10 * 60 * 1000, 0, 24 * 60 * 60 * 1000),
    maxFileBytes: clampInt(merged.maxFileBytes, 262144, 4096, 2 * 1024 * 1024),
    minBoostScore: clampInt(merged.minBoostScore, 80, 0, 100),
    minRelevance: clampNumber(merged.minRelevance, 0.6, 0, 1),
    autoInstall: merged.autoInstall === true,
    allowedOwners: ownerList(merged.allowedOwners),
    blockedOwners: ownerList(merged.blockedOwners),
    ledgerFile,
    invokeTimeoutMs: clampInt(merged.invokeTimeoutMs, 120000, 5000, 600000),
    runtimeVersion:
      (typeof merged.runtimeVersion === 'string' && merged.runtimeVersion.trim() !== '' ? merged.runtimeVersion.trim() : null) ||
      (typeof info.runtimeVersion === 'string' && info.runtimeVersion !== '' ? info.runtimeVersion : null) ||
      (typeof env.DSH_RUNTIME_VERSION === 'string' && env.DSH_RUNTIME_VERSION !== '' ? env.DSH_RUNTIME_VERSION : null),
    userAgent: typeof merged.userAgent === 'string' && merged.userAgent.trim() !== '' ? merged.userAgent.trim() : DEFAULT_CONFIG.userAgent,
  }
}
