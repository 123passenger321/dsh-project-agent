/**
 * 小贴插件配置：默认值 + 环境变量 / cordis config 覆盖。
 *
 * 约定：
 *   - v1 不导出 Config，只提供默认配置 + 环境变量覆盖（SPEC 3.1）；
 *   - 所有路径在这里一次性解析成绝对路径，其它模块不再做推断；
 *   - 本模块不访问文件系统、不抛异常：拿到的配置永远可用。
 */
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** 插件版本，与 package.json 保持一致。 */
export const VERSION = '0.1.0'

/** bridge.json 的结构版本。 */
export const SCHEMA = 1

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** 插件包根目录（xiaotie/plugin）。 */
export const PLUGIN_DIR = path.resolve(HERE, '..')

/** 交付根目录（xiaotie），其下是 plugin/ 与 overlay/。 */
export const XIAOTIE_DIR = path.resolve(PLUGIN_DIR, '..')

function text(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : ''
}

function bool(value, fallback) {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const token = value.trim().toLowerCase()
    if (token === '1' || token === 'true' || token === 'yes' || token === 'on') return true
    if (token === '0' || token === 'false' || token === 'no' || token === 'off') return false
  }
  return fallback
}

function int(value, fallback, min, max) {
  const raw = typeof value === 'number' ? value : Number.parseInt(String(value == null ? '' : value), 10)
  if (!Number.isFinite(raw)) return fallback
  const clamped = Math.min(max, Math.max(min, Math.trunc(raw)))
  return clamped
}

/** 状态目录默认值：Windows 用 %LOCALAPPDATA%\\DSH\\Xiaotie，其它平台用 XDG 数据目录。 */
export function defaultStateDir(env) {
  const source = env && typeof env === 'object' ? env : process.env
  const override = text(source.DSH_XIAOTIE_DIR)
  if (override) return path.resolve(override)
  if (process.platform === 'win32') {
    const localAppData = text(source.LOCALAPPDATA) || path.join(os.homedir(), 'AppData', 'Local')
    return path.join(localAppData, 'DSH', 'Xiaotie')
  }
  const dataHome = text(source.XDG_DATA_HOME) || path.join(os.homedir(), '.local', 'share')
  return path.join(dataHome, 'DSH', 'Xiaotie')
}

/** 当前 DSH profile 名（只用于写进 bridge.json，便于排查）。 */
export function detectProfile(env) {
  const source = env && typeof env === 'object' ? env : process.env
  const dir = text(source.DSH_PROFILE_DIR)
  if (dir) {
    const base = path.basename(path.resolve(dir))
    if (base) return base
  }
  return text(source.DSH_PROFILE) || null
}

/**
 * 解析插件配置。
 * @param {object} [input] cordis.patch.yml 里传进来的 config（可空）。
 * @param {object} [env] 环境变量表，默认 process.env（单测可注入）。
 * @param {{pluginDir?: string, stateDir?: string}} [options]
 */
export function resolveConfig(input, env, options) {
  const raw = input && typeof input === 'object' ? input : {}
  const source = env && typeof env === 'object' ? env : process.env
  const opts = options && typeof options === 'object' ? options : {}
  const pluginDir = text(opts.pluginDir) ? path.resolve(opts.pluginDir) : PLUGIN_DIR

  const enabled = raw.enabled === false ? false : raw.disabled === true ? false : !bool(source.DSH_XIAOTIE_DISABLED, false)

  const takeoverApprovals = raw.takeoverApprovals === false ? false
    : raw.takeoverApprovals === true ? true
      : bool(source.DSH_XIAOTIE_APPROVALS, true)

  const takeoverQuestions = raw.takeoverQuestions === false ? false
    : raw.takeoverQuestions === true ? true
      : bool(source.DSH_XIAOTIE_QUESTIONS, true)

  const spawnOverlay = raw.spawnOverlay === false ? false
    : raw.spawnOverlay === true ? true
      : !bool(source.DSH_XIAOTIE_NO_SPAWN, false)

  const stateDirOverride = text(opts.stateDir) || text(raw.stateDir)
  const stateDir = stateDirOverride ? path.resolve(stateDirOverride) : defaultStateDir(source)

  const overlayOverride = text(raw.overlayScript) || text(source.DSH_XIAOTIE_OVERLAY)
  const overlayScript = overlayOverride
    ? path.resolve(overlayOverride)
    : path.join(pluginDir, '..', 'overlay', 'Xiaotie.ps1')

  return {
    version: VERSION,
    schema: SCHEMA,
    enabled,
    takeoverApprovals,
    takeoverQuestions,
    spawnOverlay,
    approvalTimeoutMs: int(
      raw.approvalTimeoutMs != null ? raw.approvalTimeoutMs : source.DSH_XIAOTIE_APPROVAL_TIMEOUT_MS,
      0, 0, 600000,
    ),
    questionTimeoutMs: int(
      raw.questionTimeoutMs != null ? raw.questionTimeoutMs : source.DSH_XIAOTIE_QUESTIONS_TIMEOUT_MS,
      0, 0, 600000,
    ),
    heartbeatGraceMs: int(
      raw.heartbeatGraceMs != null ? raw.heartbeatGraceMs : source.DSH_XIAOTIE_HEARTBEAT_GRACE_MS,
      5000, 500, 120000,
    ),
    spawnDelayMs: int(
      raw.spawnDelayMs != null ? raw.spawnDelayMs : source.DSH_XIAOTIE_SPAWN_DELAY_MS,
      1200, 0, 60000,
    ),
    maxSessions: int(raw.maxSessions, 20, 1, 200),
    pluginDir,
    xiaotieDir: path.resolve(pluginDir, '..'),
    stateDir,
    bridgeFile: path.join(stateDir, 'bridge.json'),
    overlayScript,
    overlayDir: path.dirname(overlayScript),
    profile: text(raw.profile) || detectProfile(source),
  }
}
