/**
 * Cowork —— DSH Host 插件外壳。
 *
 * 把「双模型协同」暴露成 4 个模型可调用工具：
 *   - cowork_run     跑完整协同流水线，返回最终 Markdown 摘要与产物目录；
 *   - cowork_plan    只做离线启发式拆解，不调用任何模型；
 *   - cowork_status  环境体检：配置来源、两侧车道/模型/可用性、最近一次运行；
 *   - cowork_runs    列出历史运行 / 查看某次结果。
 *
 * 约定：
 *   - 纯 ESM、零第三方依赖；引擎在调用时动态加载，插件注册阶段绝不因为引擎问题失败；
 *   - 相对路径解析：优先当前会话 cwd（DSH 预设/专属模式），拿不到再退回插件目录；绝不依赖宿主进程 cwd；
 *   - 单次运行超时 10 分钟；任何异常都转成中文错误文本返回，不让 DSH 崩溃。
 */

import { existsSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'cowork'
export const inject = ['tools']

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url))
const RUN_TIMEOUT_MS = 10 * 60 * 1000
const DEFAULT_PLUGIN_CONFIG = { outputDir: '.cowork', configPath: null, baseConfig: null, defaultMode: 'auto' }
const MODE_VALUES = ['auto', 'demo', 'mock']
const SIDE_LABELS = { dsh: 'DSH', kimi: 'Kimi' }

/* ------------------------------------------------------------------ */
/* 插件配置                                                            */
/* ------------------------------------------------------------------ */

function isText(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function normalizePluginConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const outputDir = isText(input.outputDir) ? input.outputDir.trim() : DEFAULT_PLUGIN_CONFIG.outputDir
  const configPath = isText(input.configPath) ? input.configPath.trim() : null
  const defaultMode = MODE_VALUES.includes(input.defaultMode) ? input.defaultMode : DEFAULT_PLUGIN_CONFIG.defaultMode

  // 模式默认配置（baseConfig）：随插件分发，相对路径按插件目录解析；必须存在，缺了就记 null + 诊断，不抛。
  const baseConfigInput = isText(input.baseConfig) ? input.baseConfig.trim() : null
  const diagnostics = []
  let baseConfig = null
  if (baseConfigInput) {
    const resolved = path.isAbsolute(baseConfigInput) ? path.normalize(baseConfigInput) : path.resolve(PLUGIN_DIR, baseConfigInput)
    if (isExistingFile(resolved)) baseConfig = resolved
    else diagnostics.push('模式默认配置不存在：' + resolved)
  }

  // 保留原始值（可能仍是相对路径）：专属模式下要按会话 cwd 解析，见 resolveRunOutputDir / resolveConfigPath。
  return { outputDir, configPath, baseConfig, defaultMode, diagnostics }
}

function resolvePluginMode(value, fallback) {
  const token = String(value ?? '').trim().toLowerCase()
  if (MODE_VALUES.includes(token)) return token
  return MODE_VALUES.includes(fallback) ? fallback : 'auto'
}

/* ------------------------------------------------------------------ */
/* 路径解析：会话 cwd 优先，插件目录兜底                                */
/* ------------------------------------------------------------------ */

// apply 时保存的 Cordis 上下文：工具执行发生在另一个时刻，需要它来取会话 cwd。
let activeContext = null
// 注册时捕获的工具服务：tool 车道（如 Kimi 桌面版）要靠它执行 DSH 工具。
let toolsService = null
// apply / 注册时捕获的宿主 llm 服务：host-llm 车道用它走宿主账号模型，无需 Key。
let llmService = null

/** 安全读取一个宿主服务；拿不到返回 undefined（服务可能尚未挂载）。 */
function readService(target, name) {
  try {
    if (!target || typeof target.get !== 'function') return undefined
    return target.get(name)
  } catch {
    return undefined
  }
}

function serviceOf(name) {
  return readService(activeContext, name)
}

/** 取宿主 llm 服务（惰性再查一次，兼容服务晚于插件挂载的情况）。 */
function currentLlmService() {
  if (!llmService) llmService = serviceOf('llm') || null
  return llmService
}

/** 列出宿主 llm 已注册的 provider（排错用）；任何异常都收敛为空列表。 */
function describeLlmProviders() {
  const llm = currentLlmService()
  if (!llm || typeof llm.listProviders !== 'function') return { ok: false, total: 0, names: [] }
  try {
    const list = llm.listProviders()
    const raw = Array.isArray(list)
      ? list
      : (list && Array.isArray(list.providers) ? list.providers : (list && Array.isArray(list.items) ? list.items : []))
    const names = raw
      .map((item) => {
        if (typeof item === 'string') return item.trim()
        if (item && typeof item === 'object') return String(item.id || item.name || item.provider || '').trim()
        return ''
      })
      .filter((name) => name !== '')
    return { ok: true, total: names.length, names }
  } catch {
    return { ok: false, total: 0, names: [] }
  }
}

function currentSession(exec) {
  const sessions = serviceOf('sessions')
  const agent = exec && exec.agent
  if (!sessions || !agent || typeof agent.id !== 'string') return undefined
  try {
    return sessions.get(agent.id)
  } catch {
    return undefined
  }
}

/** 当前工具调用所在会话的工作目录；拿不到返回 null（退回插件目录）。 */
function sessionCwd(exec) {
  try {
    const session = currentSession(exec)
    const workingDirectory = serviceOf('workingDirectory')
    if (session && workingDirectory) {
      try {
        const dir = workingDirectory.get(session)
        if (typeof dir === 'string' && dir) return dir
      } catch {
        /* 继续尝试 session.header.cwd */
      }
    }
    if (session && session.header && typeof session.header.cwd === 'string' && session.header.cwd) {
      return session.header.cwd
    }
  } catch {
    /* 会话服务不可用：走插件目录兜底 */
  }
  return null
}

function isInside(base, target) {
  const root = path.resolve(base)
  const resolved = path.resolve(target)
  return resolved === root || resolved.startsWith(root + path.sep)
}

/** 相对路径按 base 解析；越界（含 ../ 穿越）返回 null。 */
function resolveRelativeWithin(base, relative) {
  if (!base) return null
  const resolved = path.resolve(base, relative)
  return isInside(base, resolved) ? resolved : null
}

/** 产物目录：绝对路径原样；相对路径优先 <会话 cwd>，其次 <插件目录>，并拦住路径穿越。 */
function resolveRunOutputDir(pluginConfig, exec) {
  const raw = pluginConfig.outputDir || DEFAULT_PLUGIN_CONFIG.outputDir
  if (path.isAbsolute(raw)) return path.normalize(raw)
  const fromSession = resolveRelativeWithin(sessionCwd(exec), raw)
  if (fromSession) return fromSession
  const fromPlugin = resolveRelativeWithin(PLUGIN_DIR, raw)
  if (fromPlugin) return fromPlugin
  // 极端配置（如 ../../x）夹到插件目录内，避免写到插件包外面。
  return path.join(PLUGIN_DIR, path.basename(raw) || DEFAULT_PLUGIN_CONFIG.outputDir)
}

function isExistingFile(file) {
  if (!file) return false
  try {
    return existsSync(file)
  } catch {
    return false
  }
}

/**
 * 配置文件：绝对路径不拒绝；相对路径先看会话 cwd，会话目录没有这个文件就回落到插件目录
 * （preset 传的 cowork.mode.json 随插件分发，用户在项目里跑也要能找到它）。
 */
function resolveConfigPath(pluginConfig, exec) {
  const raw = pluginConfig.configPath
  if (!raw) return null
  if (path.isAbsolute(raw)) return path.normalize(raw)
  const fromSession = resolveRelativeWithin(sessionCwd(exec), raw)
  const fromPlugin = resolveRelativeWithin(PLUGIN_DIR, raw)
  if (isExistingFile(fromSession)) return fromSession
  if (isExistingFile(fromPlugin)) return fromPlugin
  return fromSession || fromPlugin
}

/* ------------------------------------------------------------------ */
/* 懒加载依赖                                                          */
/* ------------------------------------------------------------------ */

let enginePromise = null
function loadEngine() {
  if (!enginePromise) enginePromise = import('./lib/engine.mjs')
  return enginePromise
}

let serverHelpersPromise = null
function loadServerHelpers() {
  if (!serverHelpersPromise) serverHelpersPromise = import('./server.mjs')
  return serverHelpersPromise
}

// v0.2：自愈模块（体检 + 安全修复）。懒加载，插件注册阶段不碰。
let selfhealPromise = null
function loadSelfheal() {
  if (!selfhealPromise) selfhealPromise = import('./lib/selfheal.mjs')
  return selfhealPromise
}

/** 用户配置定位：显式 configPath（存在时）优先，否则项目内 cowork.config.json / .cowork/config.json / COWORK_CONFIG。 */
function resolveUserConfigPath(pluginConfig, exec, configModule, cwd) {
  const explicit = resolveConfigPath(pluginConfig, exec)
  if (explicit && isExistingFile(explicit)) return explicit
  let candidates = []
  try {
    candidates = configModule.configCandidates(cwd)
  } catch {
    candidates = []
  }
  for (const candidate of candidates) {
    if (isExistingFile(candidate)) return candidate
  }
  return null
}

/**
 * 读取配置并按「内置默认值 < 模式默认配置(baseConfig) < 用户配置」叠加。
 * 说明：config.mjs 的 overrides 语义是最高优先级，不适合当 baseConfig 用，所以这里先读两段 JSON
 * 再交给 normalizeConfig 归一化（深合并 + 夹取 + 补默认）。
 */
async function loadLayeredConfig(pluginConfig, exec) {
  const configModule = await import('./lib/config.mjs')
  const cwd = sessionCwd(exec) || PLUGIN_DIR
  const warnings = []

  let baseRaw = null
  if (pluginConfig.baseConfig) {
    try {
      baseRaw = JSON.parse(await readFile(pluginConfig.baseConfig, 'utf8'))
    } catch (error) {
      warnings.push('读取模式默认配置失败（' + pluginConfig.baseConfig + '）：' + errorMessage(error))
    }
  }

  const userPath = resolveUserConfigPath(pluginConfig, exec, configModule, cwd)
  let userRaw = null
  if (userPath) {
    try {
      userRaw = JSON.parse(await readFile(userPath, 'utf8'))
    } catch (error) {
      warnings.push('读取用户配置失败（' + userPath + '）：' + errorMessage(error))
    }
  }

  const merge = typeof configModule.deepMerge === 'function' ? configModule.deepMerge : function (a, b) { return Object.assign({}, a, b) }
  const basePatch = baseRaw && typeof baseRaw === 'object' && !Array.isArray(baseRaw) ? baseRaw : {}
  const userPatch = userRaw && typeof userRaw === 'object' && !Array.isArray(userRaw) ? userRaw : {}
  const config = configModule.normalizeConfig(merge(basePatch, userPatch))
  // source 保持「用户配置文件」语义，方便 status / 排障。
  config.source = userPath || null
  config.warnings = warnings
  return {
    config,
    baseConfigPath: pluginConfig.baseConfig || null,
    userConfigPath: userPath || null,
    warnings,
  }
}

/* ------------------------------------------------------------------ */
/* 通用小工具                                                          */
/* ------------------------------------------------------------------ */

function errorMessage(error) {
  if (!error) return '未知错误'
  return error.message ? String(error.message) : String(error)
}

/* ------------------------------------------------------------------ */
/* 工具调用：把宿主 tools.execute 适配成引擎的 invokeTool              */
/* ------------------------------------------------------------------ */

/** 工具结果 → 纯文本：兼容字符串 / {text} / DSH 内容数组 / {content}。 */
function toolResultText(raw) {
  if (typeof raw === 'string') return raw
  if (Array.isArray(raw)) return joinContentParts(raw)
  if (!raw || typeof raw !== 'object') return ''
  if (Array.isArray(raw.content)) return joinContentParts(raw.content)
  if (typeof raw.content === 'string') return raw.content
  if (typeof raw.text === 'string') return raw.text
  if (typeof raw.result === 'string') return raw.result
  return ''
}

function joinContentParts(parts) {
  return (Array.isArray(parts) ? parts : [])
    .map((part) => {
      if (typeof part === 'string') return part
      if (part && typeof part === 'object' && typeof part.text === 'string') return part.text
      return ''
    })
    .filter((text) => text !== '')
    .join('\n')
}

/** 工具结果里的失败标记 → 中文错误消息；没有失败返回 null。 */
function toolResultError(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  if (raw.error !== undefined && raw.error !== null && raw.error !== false) {
    if (typeof raw.error === 'string' && raw.error.trim()) return raw.error
    if (raw.error && typeof raw.error.message === 'string' && raw.error.message.trim()) return raw.error.message
    return '工具返回错误'
  }
  if (raw.isError === true) {
    const text = toolResultText(raw)
    return text.trim() ? text : '工具返回错误'
  }
  if (raw.ok === false) {
    const text = toolResultText(raw)
    return text.trim() ? text : '工具执行失败'
  }
  return null
}

/**
 * 把宿主 tools.execute 封装成引擎要的 invokeTool(toolName, args, options)。
 * 没有 execute（例如测试里的假工具服务）时返回 null，引擎会把工具车道视为不可用。
 */
function makeToolInvoker(exec) {
  if (!toolsService || typeof toolsService.execute !== 'function') return null
  return async function invokeTool(toolName, args /* options 由引擎保留 */) {
    const name = String(toolName == null ? '' : toolName).trim()
    if (!name) return { ok: false, error: '没有指定要调用的工具名' }
    let argsText
    try {
      argsText = JSON.stringify(args ?? {})
    } catch (error) {
      return { ok: false, error: '工具参数无法序列化为 JSON：' + errorMessage(error) }
    }
    let response
    try {
      response = await toolsService.execute({
        calls: [{ name, arguments: typeof argsText === 'string' ? argsText : '{}' }],
        signal: exec && exec.signal,
        agent: exec && exec.agent,
      })
    } catch (error) {
      return { ok: false, error: errorMessage(error) }
    }
    const results = response && Array.isArray(response.results) ? response.results : []
    const entry = results.length > 0 ? results[0] : undefined
    const raw = entry && typeof entry === 'object' && !Array.isArray(entry) && Object.prototype.hasOwnProperty.call(entry, 'result')
      ? entry.result
      : entry
    if (raw === undefined || raw === null) {
      const wrapperFailure = toolResultError(entry)
      return { ok: false, error: wrapperFailure || '工具执行未返回结果' }
    }
    // 失败标记可能在外层包装（results[0].error / isError），也可能在 result 里。
    const failure = toolResultError(entry) || toolResultError(raw)
    if (failure) {
      const readable = toolResultText(raw)
      return { ok: false, error: failure === '工具返回错误' && readable.trim() ? readable : failure }
    }
    return { ok: true, text: toolResultText(raw) }
  }
}

/* ------------------------------------------------------------------ */
/* 桌面版 Kimi（promptbridge）就绪探测：只看文件系统，不 spawn 进程     */
/* ------------------------------------------------------------------ */

/** 在 PATH 里找一个可执行文件（Windows 补 PATHEXT），只做存在性探测。 */
function findExecutable(command) {
  const raw = String(command == null ? '' : command).trim()
  if (!raw) return ''
  if (path.isAbsolute(raw)) return existsSync(raw) ? path.normalize(raw) : ''
  if (raw.includes('/') || raw.includes('\\')) {
    const resolved = path.resolve(raw)
    return existsSync(resolved) ? resolved : ''
  }
  const exts = process.platform === 'win32'
    ? [''].concat(String(process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean))
    : ['']
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean)
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, raw + ext)
      if (existsSync(candidate)) return candidate
    }
  }
  return ''
}

/** python 就绪状态：显式配置优先，其次环境变量，最后在 PATH 里找 python / python3 / py。 */
function probePython(explicit) {
  const candidates = []
  if (isText(explicit)) candidates.push(explicit.trim())
  for (const name of ['PROMPTBRIDGE_PYTHON', 'COWORK_PYTHON', 'PYTHON']) {
    if (isText(process.env[name])) candidates.push(process.env[name].trim())
  }
  for (const name of ['python', 'python3', 'py']) candidates.push(name)
  for (const candidate of candidates) {
    const found = findExecutable(candidate)
    if (found) return { ready: true, path: found, detail: '就绪：' + found }
  }
  return { ready: false, path: '', detail: '未找到 python（可用 sides.kimi.lane.python 指定解释器路径）' }
}

/** 桥目录就绪状态：目录存在且可访问即可。 */
function probeBridgeDir(bridgeDir) {
  const raw = String(bridgeDir == null ? '' : bridgeDir).trim()
  if (!raw) return { ready: false, path: '', detail: '未配置 sides.kimi.lane.bridgeDir' }
  const resolved = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(PLUGIN_DIR, raw)
  try {
    if (!existsSync(resolved)) return { ready: false, path: resolved, detail: '目录不存在：' + resolved }
    if (!statSync(resolved).isDirectory()) return { ready: false, path: resolved, detail: '不是目录：' + resolved }
    return { ready: true, path: resolved, detail: '就绪：' + resolved }
  } catch (error) {
    return { ready: false, path: resolved, detail: '无法访问：' + resolved + '（' + errorMessage(error) + '）' }
  }
}

/** 汇总每侧车道的类型 / 模型 / 工具名（配置 + 运行时可用性合并，尽量不抛错）。 */
function describeSides(config, runtime, availability) {
  const sidesConf = config && config.sides && typeof config.sides === 'object' ? config.sides : {}
  const bySide = new Map()
  for (const entry of Array.isArray(availability) ? availability : []) {
    if (entry && typeof entry.side === 'string' && entry.side) bySide.set(entry.side, entry)
  }
  const sideList = []
  for (const side of ['dsh', 'kimi']) sideList.push(side)
  for (const side of Object.keys(sidesConf)) if (!sideList.includes(side)) sideList.push(side)
  for (const side of bySide.keys()) if (!sideList.includes(side)) sideList.push(side)

  return sideList.map((side) => {
    const entry = bySide.get(side) || {}
    const sideConf = sidesConf[side] && typeof sidesConf[side] === 'object' ? sidesConf[side] : {}
    const laneConf = sideConf.lane && typeof sideConf.lane === 'object' ? sideConf.lane : {}
    let lane = null
    try {
      const registry = runtime && runtime.lanes
      if (registry && typeof registry.get === 'function') lane = registry.get(side)
    } catch {
      lane = null
    }
    const type = entry.kind || entry.type || laneConf.type || (lane && lane.kind) || '未知'
    const model = entry.model || (lane && lane.model) || laneConf.model || ''
    const toolName = entry.toolName || entry.tool || (lane && (lane.toolName || lane.tool)) || laneConf.toolName || ''
    const provider = entry.provider || (lane && lane.provider) || laneConf.provider || ''
    // promptbridge 车道：目标 id / 桥目录 / python 解释器（车道对象优先，其次配置）。
    const targetId = entry.targetId || (lane && lane.targetId) || laneConf.targetId || ''
    const bridgeDir = (lane && lane.bridgeDir) || laneConf.bridgeDir || ''
    const python = (lane && (lane.python || lane.pythonPath || lane.pythonExe)) || laneConf.python || ''
    return {
      side,
      label: entry.label || (lane && lane.label) || sideConf.label || SIDE_LABELS[side] || side,
      ok: entry.ok === true,
      detail: typeof entry.detail === 'string' ? entry.detail : '',
      type: String(type || '未知'),
      model: String(model || ''),
      provider: String(provider || ''),
      toolName: String(toolName || ''),
      targetId: String(targetId || ''),
      bridgeDir: String(bridgeDir || ''),
      python: String(python || ''),
    }
  })
}

function fmtDuration(ms) {
  const n = Number(ms) || 0
  if (n < 1000) return n + 'ms'
  const s = n / 1000
  if (s < 60) return s.toFixed(1) + 's'
  return Math.floor(s / 60) + '分' + Math.round(s % 60) + '秒'
}

function fmtTokens(value) {
  const n = Number(value) || 0
  if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M'
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k'
  return String(n)
}

function tokenTotal(stats) {
  if (!stats) return 0
  if (typeof stats.tokens === 'number') return stats.tokens
  if (stats.tokens && typeof stats.tokens === 'object') {
    if (Number.isFinite(stats.tokens.totalTokens)) return stats.tokens.totalTokens
    return Object.keys(stats.tokens).reduce((sum, key) => sum + (Number(stats.tokens[key]) || 0), 0)
  }
  return 0
}

function winnerText(winners) {
  if (!winners) return '—'
  if (Array.isArray(winners)) {
    const counts = { dsh: 0, kimi: 0 }
    for (const side of winners) if (counts[side] !== undefined) counts[side] += 1
    return 'DSH ' + counts.dsh + ' / Kimi ' + counts.kimi
  }
  if (typeof winners === 'object') {
    return ['dsh', 'kimi']
      .filter((side) => winners[side] !== undefined)
      .map((side) => SIDE_LABELS[side] + ' ' + winners[side])
      .join(' / ') || '—'
  }
  return String(winners)
}

function truncate(text, max) {
  const s = String(text ?? '')
  if (s.length <= max) return s
  return s.slice(0, max) + '\n\n…（已截断，共 ' + s.length + ' 字符；完整内容见产物文件）'
}

function compactTask(task, max) {
  const s = String(task ?? '').replace(/\s+/g, ' ').trim()
  return s.length > max ? s.slice(0, max) + '…' : s
}

function textBlock(text) {
  return [{ type: 'text', text: String(text ?? '') }]
}

function jsonSafe(payload) {
  try {
    return JSON.parse(JSON.stringify(payload))
  } catch {
    return { ok: false, error: { code: 'serialize-failed', message: '结果无法序列化为 JSON' } }
  }
}

/** 统一工具包装：execute 返回 { text, data }，错误一律转成中文文本。 */
function tool(definition) {
  return {
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters || { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => {
        if (value && typeof value.text === 'string') return textBlock(value.text)
        try {
          return textBlock(JSON.stringify(value))
        } catch {
          return textBlock(String(value))
        }
      },
    },
    timeoutMs: definition.timeoutMs ?? 120000,
    isConcurrencySafe: definition.isConcurrencySafe || (() => false),
    execute: async (args, exec) => {
      try {
        return await definition.execute(args && typeof args === 'object' ? args : {}, exec)
      } catch (error) {
        const message = errorMessage(error)
        return {
          text: 'cowork 执行失败：' + message,
          data: { ok: false, error: { code: (error && error.code) || 'cowork-error', message } },
        }
      }
    },
  }
}

/* ------------------------------------------------------------------ */
/* 超时 / 中断控制                                                     */
/* ------------------------------------------------------------------ */

function createRunController(exec) {
  const controller = new AbortController()
  let timedOut = false
  const forward = () => {
    try { controller.abort() } catch { /* 忽略 */ }
  }
  const signal = exec && exec.signal
  if (signal) {
    if (signal.aborted) forward()
    else if (typeof signal.addEventListener === 'function') signal.addEventListener('abort', forward, { once: true })
  }
  const timer = setTimeout(() => {
    timedOut = true
    forward()
  }, RUN_TIMEOUT_MS)
  return {
    controller,
    timedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer)
      if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', forward)
    },
  }
}

/* ------------------------------------------------------------------ */
/* 工具：cowork_run                                                    */
/* ------------------------------------------------------------------ */

async function executeRun(args, exec, pluginConfig) {
  const task = String(args.task ?? '').trim()
  if (!task) {
    return {
      text: 'cowork_run 需要 task 参数：请给出要交给 DSH 与 Kimi 双方协同完成的任务描述。',
      data: { ok: false, error: { code: 'empty-task', message: 'task 不能为空' } },
    }
  }
  const mode = resolvePluginMode(args.mode, pluginConfig.defaultMode)
  const loaded = await loadLayeredConfig(pluginConfig, exec)
  const config = loaded.config
  const outputDir = resolveRunOutputDir(pluginConfig, exec)
  const engine = await loadEngine()

  const maxSubtasks = Number.isFinite(Number(args.maxSubtasks)) ? Math.trunc(Number(args.maxSubtasks)) : undefined
  const synth = typeof args.synth === 'boolean' ? args.synth : undefined
  const kimiPolicy = typeof args.kimi === 'string' && args.kimi ? args.kimi : undefined
  const control = createRunController(exec)

  let result
  try {
    result = await engine.runCoWork(task, {
      config,
      configPath: loaded.userConfigPath || undefined,
      mode,
      maxSubtasks,
      synth,
      kimiPolicy,
      outputDir,
      pluginDir: PLUGIN_DIR,
      writeArtifacts: true,
      signal: control.controller.signal,
      onEvent: () => undefined,
      invokeTool: makeToolInvoker(exec),
      llmService: currentLlmService(),
    })
  } catch (error) {
    if (control.timedOut()) {
      return {
        text: 'cowork_run 运行超时（10 分钟）已中止。可以把任务拆小一点，或先用 cowork_plan 看拆解结果。',
        data: { ok: false, error: { code: 'timeout', message: '运行超时（10 分钟）' } },
      }
    }
    if (error && error.name === 'AbortError') {
      return {
        text: 'cowork_run 已中止（宿主取消或超时）。',
        data: { ok: false, error: { code: 'aborted', message: '运行已中止' } },
      }
    }
    return {
      text: 'cowork_run 运行失败：' + errorMessage(error) + (mode === 'auto' ? '\n\n如果本机没有模型 Key，可以传 mode:"demo" 用离线演示车道。' : ''),
      data: { ok: false, error: { code: (error && error.code) || 'run-failed', message: errorMessage(error) } },
    }
  } finally {
    control.cleanup()
  }

  const run = result && typeof result === 'object' ? result : {}
  const plan = run.plan || { subtasks: [] }
  const stats = run.stats || {}
  const artifacts = run.artifacts && typeof run.artifacts === 'object' ? run.artifacts : {}
  const finalMarkdown = typeof run.finalMarkdown === 'string' ? run.finalMarkdown : ''
  const warnings = Array.isArray(run.warnings) ? run.warnings : []
  const durationMs = Number(stats.durationMs) || ((run.finishedAt || 0) - (run.startedAt || 0))

  // 写一条历史索引（cowork_runs / cowork_status 靠它列出「最近一次运行」）。
  try {
    const helpers = await loadServerHelpers()
    await helpers.upsertRunIndex(outputDir, {
      runId: run.runId || null,
      task: run.task || task,
      status: 'done',
      title: plan.title || '',
      startedAt: run.startedAt || null,
      finishedAt: run.finishedAt || null,
      durationMs,
      subtasks: stats.subtasks ?? plan.subtasks.length,
      winners: stats.winners ?? null,
      tokens: stats.tokens ?? null,
      laneCalls: stats.laneCalls ?? null,
      outputDir: run.outputDir || outputDir,
      // v0.2 溯源：列表页也能看出这一轮 Kimi 有没有真的参与。
      attendance: stats.attendance || null,
      kimiPlan: stats.kimiPlan || null,
      // v0.3.2 路由：列表页能看出是「按策略跳过」还是 Kimi 出问题。
      routing: run.routing ? { decision: run.routing.decision, origin: run.routing.origin, reason: run.routing.reason } : null,
      configFingerprint: stats.configFingerprint || null,
      tracePath: artifacts.trace || null,
    })
  } catch {
    /* 索引写失败不影响本次返回 */
  }

  const lines = []
  lines.push('# ' + (plan.title || '双模型协同结果'))
  const availability = Array.isArray(run.availability) ? run.availability : []
  const singleSide = warnings.some((warning) => String(warning).includes('单侧'))
  if (singleSide) {
    lines.push('')
    lines.push('> ⚠ 本次为单侧产出，非双模型融合')
    for (const entry of availability) {
      const label = entry.label || SIDE_LABELS[entry.side] || entry.side || '未知侧'
      if (entry.ok) {
        lines.push('- 可用：' + label + '（' + (entry.model || '模型未知') + '）')
      } else {
        lines.push('- 不可用：' + label + '（' + (entry.detail || '原因未知') + '）')
      }
    }
  }
  lines.push('')
  lines.push('- 运行 id：' + (run.runId || '—') + '（模式：' + (run.mode || mode) + '）')
  lines.push('- 子任务：' + plan.subtasks.length + ' 个 · 耗时 ' + fmtDuration(durationMs) + ' · 调用 ' + (stats.laneCalls ?? '—') + ' 次 · token ' + fmtTokens(tokenTotal(stats)))
  lines.push('- 胜出分布：' + winnerText(stats.winners))
  lines.push('- 产物目录：' + (run.outputDir || outputDir))
  if (stats.attendance && typeof stats.attendance === 'object') {
    lines.push('- 参与度：' + (stats.attendance.verdictLabel || stats.attendance.verdict) +
      '（Kimi 调用 ' + (stats.attendance.kimiAttempted ?? 0) + ' 次 / 成功 ' + (stats.attendance.kimiOk ?? 0) +
      ' 次 / 覆盖 ' + Math.round(Number(stats.attendance.coverage || 0) * 100) + '%）')
  }
  if (run.routing && typeof run.routing === 'object') {
    const r = run.routing
    const bits = []
    if (r.importance) bits.push('重要度 ' + Number(r.importance.score || 0).toFixed(2) + '（' + (r.importance.label || r.importance.level || '—') + '）')
    if (r.dominance) bits.push('Kimi 权重占比 ' + Math.round(Number(r.dominance.kimiShare || 0) * 100) + '%')
    if (r.forceKimi) bits.push('重要任务强制 Kimi')
    lines.push('- 路由：' + (r.decision === 'skip' ? '跳过 Kimi' : 'Kimi 上场') + '（' + (r.reason || '未给原因') +
      (bits.length ? '；' + bits.join('；') : '') + '）')
  }
  if (Object.keys(artifacts).length > 0) {
    lines.push('- 产物文件：' + Object.keys(artifacts).map((key) => artifacts[key]).join('、'))
  }
  if (Array.isArray(run.traceSummary) && run.traceSummary.length > 0) {
    lines.push('')
    for (const line of run.traceSummary) lines.push(line)
  }
  lines.push('')
  lines.push('## 最终稿')
  lines.push('')
  lines.push(finalMarkdown.trim() ? truncate(finalMarkdown, 60000) : '（引擎没有返回最终稿，请查看 warnings 与产物目录）')
  if (warnings.length > 0) {
    lines.push('')
    lines.push('## 警告')
    for (const warning of warnings) lines.push('- ' + warning)
  }

  return {
    text: lines.join('\n'),
    data: jsonSafe({
      ok: true,
      runId: run.runId || null,
      mode: run.mode || mode,
      outputDir: run.outputDir || outputDir,
      artifacts,
      attendance: stats.attendance || null,
      kimiPlan: stats.kimiPlan || null,
      routing: run.routing || null,
      configFingerprint: stats.configFingerprint || null,
      stats: {
        durationMs,
        laneCalls: stats.laneCalls ?? null,
        tokens: stats.tokens ?? null,
        winners: stats.winners ?? null,
        subtasks: stats.subtasks ?? plan.subtasks.length,
      },
      planTitle: plan.title || '',
      warnings,
    }),
  }
}

/* ------------------------------------------------------------------ */
/* 工具：cowork_plan                                                   */
/* ------------------------------------------------------------------ */

async function executePlan(args, pluginConfig, exec) {
  const task = String(args.task ?? '').trim()
  if (!task) {
    return {
      text: 'cowork_plan 需要 task 参数：请给出要拆解的任务描述。',
      data: { ok: false, error: { code: 'empty-task', message: 'task 不能为空' } },
    }
  }
  const loaded = await loadLayeredConfig(pluginConfig, exec)
  const config = loaded.config
  const planner = await import('./lib/plan.mjs')
  const configuredMax = Number(config.planner && config.planner.maxSubtasks)
  const maxSubtasks = Number.isFinite(configuredMax) ? Math.min(12, Math.max(1, configuredMax)) : 8
  let plan
  try {
    plan = planner.planHeuristic(task, { maxSubtasks })
    plan = planner.validatePlan(plan, { maxSubtasks })
  } catch (error) {
    return {
      text: 'cowork_plan 拆解失败：' + errorMessage(error),
      data: { ok: false, error: { code: 'plan-failed', message: errorMessage(error) } },
    }
  }
  let routing = null
  let routingLine = ''
  try {
    const routingLib = await import('./lib/routing.mjs')
    let history = []
    try {
      const traceLib = await import('./lib/trace.mjs')
      history = await traceLib.readLedger(resolveRunOutputDir(pluginConfig, exec), { limit: 200 })
    } catch {
      history = []
    }
    routing = routingLib.assessKimiNeed(task, { config, history, plan })
    routingLine = routingLib.describeRouting(routing)
  } catch {
    routing = null
    routingLine = ''
  }
  let markdown = ''
  try {
    markdown = planner.renderPlanMarkdown(plan, config)
  } catch {
    markdown = ''
  }
  if (!markdown.trim()) {
    markdown = plan.subtasks.map((item) => '- ' + item.id + '【' + item.kind + ' · 重要度 ' + item.weight + '】' + item.title).join('\n')
  }
  const text = [
    '# 计划（仅启发式拆解，未调用模型）',
    '',
    markdown,
    '',
    routingLine
      ? '> 路由预判：' + routingLine + '；正式跑时可用 kimi:"on" / kimi:"off" 覆盖。'
      : '> 路由预判：未判定（配置读取失败）；正式跑仍会按 routing.kimiPolicy 判定。',
    '',
    '> cowork_plan 只做离线拆解，不会调用 DSH / Kimi；要真正开工请用 cowork_run。',
  ].join('\n')
  return {
    text,
    data: jsonSafe({ ok: true, task, plan, routing }),
  }
}

/* ------------------------------------------------------------------ */
/* 工具：cowork_status                                                 */
/* ------------------------------------------------------------------ */

async function executeStatus(pluginConfig, exec) {
  const warnings = []
  const outputDir = resolveRunOutputDir(pluginConfig, exec)
  let loaded = null
  let config = null
  let configError = null
  try {
    loaded = await loadLayeredConfig(pluginConfig, exec)
    config = loaded.config
  } catch (error) {
    configError = errorMessage(error)
  }

  let availability = []
  let engineError = null
  let mode = pluginConfig.defaultMode
  let runtime = null
  if (config) {
    try {
      const engine = await loadEngine()
      runtime = await engine.resolveRuntime({ config, configPath: loaded ? loaded.userConfigPath || undefined : undefined, mode, invokeTool: makeToolInvoker(exec), llmService: currentLlmService() })
      availability = Array.isArray(runtime && runtime.availability) ? runtime.availability : []
      mode = (runtime && runtime.mode) || mode
    } catch (error) {
      engineError = errorMessage(error)
    }
  }
  const laneDetails = describeSides(config, runtime, availability)
  const kimiControlLanes = laneDetails.filter((lane) => lane.type === 'kimi-control')
  const promptbridgeLanes = laneDetails.filter((lane) => lane.type === 'promptbridge')
  const deprecatedToolLanes = laneDetails.filter((lane) => lane.type === 'tool')
  for (const lane of promptbridgeLanes) {
    // promptbridge 车道的就绪状态：python 解释器 + 桥目录（不 spawn，只看文件系统）。
    lane.promptbridge = {
      targetId: lane.targetId || '',
      python: probePython(lane.python),
      bridgeDir: probeBridgeDir(lane.bridgeDir),
    }
  }
  const llmProviders = describeLlmProviders()

  let lastRun = null
  try {
    const helpers = await loadServerHelpers()
    const runs = await helpers.listRunsIndex(outputDir, { limit: 1 })
    lastRun = runs[0] || null
  } catch {
    lastRun = null
  }

  if (Array.isArray(config && config.warnings)) warnings.push(...config.warnings)
  if (Array.isArray(pluginConfig.diagnostics)) warnings.push(...pluginConfig.diagnostics)

  const lines = []
  lines.push('# Cowork 环境体检')
  lines.push('')
  lines.push('- 插件目录：' + PLUGIN_DIR)
  const sessionDir = sessionCwd(exec)
  if (sessionDir) lines.push('- 会话目录：' + sessionDir)
  lines.push('- 产物目录：' + outputDir)
  lines.push('- 模式：' + mode + (pluginConfig.defaultMode !== mode ? '（插件默认 ' + pluginConfig.defaultMode + '）' : ''))
  lines.push('- 模式默认配置：' + (loaded && loaded.baseConfigPath ? loaded.baseConfigPath : '无'))
  lines.push('- 用户配置：' + (loaded && loaded.userConfigPath ? loaded.userConfigPath : '无'))
  if (config && config.routing) {
    const importance = config.routing.importance || {}
    const dominance = config.routing.dominance || {}
    lines.push('- 路由：kimiPolicy=' + config.routing.kimiPolicy + ' · 长上下文阈值 ' + config.routing.longContextChars +
      ' 字 · 重要度 高≥' + importance.highThreshold + ' / 低≤' + importance.lowThreshold +
      ' · Kimi 权重占比阈值 ' + Math.round(Number(dominance.minKimiShare || 0) * 100) + '%' +
      ' · 熔断 ' + (config.routing.circuitBreaker.enabled ? '开' : '关'))
  }
  if (configError) lines.push('- 配置加载失败：' + configError)
  if (warnings.length > 0) lines.push('- 配置警告：' + warnings.join('；'))
  lines.push('')
  if (config) {
    lines.push('## 两侧车道')
    lines.push('')
    for (const lane of laneDetails) {
      let line = '- ' + lane.label + '：' + (lane.ok ? '可用' : '不可用') +
        ' · 车道类型 ' + (lane.type || '未知') +
        ' · 模型 ' + (lane.model || '未知') +
        (lane.provider ? ' · provider ' + lane.provider : '')
      if (lane.type === 'host-llm') {
        const hostModel = [lane.provider, lane.model].filter(Boolean).join('/') || '默认模型'
        line = line + ' · 宿主账号模型 ' + hostModel + '（无需 Key）'
      }
      if (lane.type === 'kimi-control') {
        line = line + ' · Kimi Work 本机控制通道（独立会话 + turnId，无窗口 / 无 OCR）'
      }
      if (lane.type === 'promptbridge') {
        const info = lane.promptbridge || { targetId: lane.targetId || '', python: probePython(lane.python), bridgeDir: probeBridgeDir(lane.bridgeDir) }
        line = line + ' · 桌面版 Kimi（promptbridge 回退）：' + (info.targetId || '（未配置 targetId）') + '，会打开/聚焦窗口'
        line = line + ' · python ' + (info.python.ready ? '就绪（' + info.python.path + '）' : '未就绪（' + info.python.detail + '）')
        line = line + ' · 桥目录 ' + (info.bridgeDir.ready ? '就绪（' + info.bridgeDir.path + '）' : '未就绪（' + info.bridgeDir.detail + '）')
      }
      if (lane.type === 'tool') {
        line = line + ' · 旧工具车道（受 PTC 限制，已弃用）'
      }
      if (lane.toolName) line = line + ' · 工具 ' + lane.toolName
      if (lane.detail) line = line + ' · ' + lane.detail
      lines.push(line)
    }
    if (kimiControlLanes.length > 0) {
      lines.push('')
      lines.push('> Kimi Work 本机车道：复用正在运行的客户端与登录态；每次调用新建后台会话，不抢占当前窗口，也不读取历史消息。')
    }
    if (promptbridgeLanes.length > 0) {
      lines.push('')
      lines.push('> 桌面版 Kimi（promptbridge 回退）：每次调用会打开/聚焦 Kimi 窗口；只在本机控制通道不可用时显式启用。')
    }
    if (deprecatedToolLanes.length > 0) {
      lines.push('')
      lines.push('> 旧工具车道（受 PTC 限制，已弃用）：请把 sides.kimi.lane.type 换成 kimi-control；无本机控制通道时再用 promptbridge。')
    }
    lines.push('')
    if (llmProviders.total > 0) {
      lines.push('- 宿主 llm 可用 provider：' + llmProviders.names.slice(0, 8).join('、') + '（共 ' + llmProviders.total + ' 个）')
    } else {
      lines.push('- 宿主 llm 未注册 provider')
    }
    if (!currentLlmService()) {
      lines.push('')
      lines.push('> 宿主 llm 不可用')
    }
    if (!engineError && laneDetails.filter((lane) => lane.ok).length === 0) {
      lines.push('', '> 两侧都不可用：可以用 cowork_run 传 mode:"demo" 走离线演示。')
    }
  }
  if (engineError) {
    lines.push('')
    lines.push('## 引擎状态')
    lines.push('')
    lines.push('引擎不可用：' + engineError)
  }
  lines.push('')
  lines.push('## 最近一次运行')
  lines.push('')
  if (!lastRun) {
    lines.push('还没有运行记录。')
  } else {
    lines.push('- ' + (lastRun.runId || '—') + ' · ' + (lastRun.status || 'done') + ' · ' + fmtDuration(lastRun.durationMs) + ' · 胜出 ' + winnerText(lastRun.winners))
    lines.push('- 任务：' + compactTask(lastRun.task, 100))
    if (lastRun.attendance && typeof lastRun.attendance === 'object') {
      lines.push('- 参与度：' + (lastRun.attendance.verdictLabel || lastRun.attendance.verdict) +
        '（Kimi 调用 ' + (lastRun.attendance.kimiAttempted ?? 0) + ' 次 / 成功 ' + (lastRun.attendance.kimiOk ?? 0) + ' 次）')
    }
    if (lastRun.routing && lastRun.routing.decision === 'skip') {
      lines.push('- 路由：跳过 Kimi（' + (lastRun.routing.reason || '未给原因') + '）')
    }
    if (lastRun.outputDir) lines.push('- 产物目录：' + lastRun.outputDir)
    if (lastRun.tracePath) lines.push('- 溯源：' + lastRun.tracePath)
  }
  lines.push('')
  lines.push('> 提示：用 cowork_run 跑完整流水线；cowork_plan 只拆解；cowork_runs 看历史。')

  return {
    text: lines.join('\n'),
    data: jsonSafe({
      ok: Boolean(config) && !engineError,
      pluginDir: PLUGIN_DIR,
      outputDir,
      configSource: config ? (config.source || null) : null,
      baseConfig: loaded ? loaded.baseConfigPath : null,
      userConfig: loaded ? loaded.userConfigPath : null,
      diagnostics: pluginConfig.diagnostics || [],
      configError,
      engineError,
      mode,
      availability,
      lanes: laneDetails,
      promptbridge: promptbridgeLanes.length > 0
        ? {
            targetId: promptbridgeLanes[0].promptbridge.targetId,
            python: promptbridgeLanes[0].promptbridge.python,
            bridgeDir: promptbridgeLanes[0].promptbridge.bridgeDir,
          }
        : null,
      deprecatedToolLanes: deprecatedToolLanes.map((lane) => lane.side),
      llmAvailable: Boolean(currentLlmService()),
      llmProviders,
      usable: laneDetails.filter((lane) => lane.ok).length,
      warnings,
      lastRun,
    }),
  }
}

/* ------------------------------------------------------------------ */
/* 工具：cowork_runs                                                   */
/* ------------------------------------------------------------------ */

async function executeRuns(args, pluginConfig, exec) {
  const helpers = await loadServerHelpers()
  const outputDir = resolveRunOutputDir(pluginConfig, exec)
  const runId = isText(args.runId) ? args.runId.trim() : null
  if (runId) {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(runId)) {
      return {
        text: 'cowork_runs 的 runId 不合法：只允许字母、数字、下划线与短横线。',
        data: { ok: false, error: { code: 'bad-run-id', message: 'runId 不合法' } },
      }
    }
    const result = await helpers.readRunFromDisk(outputDir, runId)
    if (!result) {
      return {
        text: '没有找到运行 ' + runId + '。目录：' + outputDir + '\n\n可以不带 runId 调用 cowork_runs 查看全部历史。',
        data: { ok: false, error: { code: 'run-not-found', message: '没有找到运行 ' + runId } },
      }
    }
    const stats = result.stats || {}
    const artifacts = helpers.collectArtifacts(result)
    const lines = []
    lines.push('# 运行 ' + (result.runId || runId))
    lines.push('')
    lines.push('- 任务：' + (result.task || '—'))
    lines.push('- 耗时 ' + fmtDuration(stats.durationMs ?? ((result.finishedAt || 0) - (result.startedAt || 0))) +
      ' · 调用 ' + (stats.laneCalls ?? '—') + ' 次 · token ' + fmtTokens(tokenTotal(stats)) + ' · 胜出 ' + winnerText(stats.winners))
    if (stats.attendance && typeof stats.attendance === 'object') {
      lines.push('- 参与度：' + (stats.attendance.verdictLabel || stats.attendance.verdict) +
        '（Kimi 调用 ' + (stats.attendance.kimiAttempted ?? 0) + ' 次 / 成功 ' + (stats.attendance.kimiOk ?? 0) +
        ' 次 / 覆盖 ' + Math.round(Number(stats.attendance.coverage || 0) * 100) + '%）')
    }
    if (stats.configFingerprint) lines.push('- 配置指纹：' + stats.configFingerprint)
    lines.push('- 产物目录：' + (result.outputDir || outputDir))
    lines.push('')
    lines.push('## 最终稿')
    lines.push('')
    lines.push(truncate(typeof result.finalMarkdown === 'string' ? result.finalMarkdown : '', 60000) || '（这次运行没有保存最终稿）')
    if (artifacts.length > 0) {
      lines.push('')
      lines.push('## 产物')
      for (const file of artifacts) lines.push('- ' + file)
    }
    if (Array.isArray(result.warnings) && result.warnings.length > 0) {
      lines.push('')
      lines.push('## 警告')
      for (const warning of result.warnings) lines.push('- ' + warning)
    }
    return {
      text: lines.join('\n'),
      data: jsonSafe({ ok: true, runId: result.runId || runId, task: result.task || '', stats, artifacts, warnings: result.warnings || [] }),
    }
  }

  const limit = Number.isFinite(Number(args.limit)) ? Math.min(50, Math.max(1, Math.trunc(Number(args.limit)))) : 20
  const runs = await helpers.listRunsIndex(outputDir, { limit })
  const lines = []
  lines.push('# Cowork 历史运行')
  lines.push('')
  lines.push('- 产物目录：' + outputDir)
  lines.push('- 记录数：' + runs.length)
  lines.push('')
  if (runs.length === 0) {
    lines.push('还没有运行记录；先用 cowork_run 跑一次。')
  } else {
    lines.push('| 运行 id | 状态 | 开始时间 | 耗时 | 胜出 | 任务 |')
    lines.push('| --- | --- | --- | --- | --- | --- |')
    for (const run of runs) {
      lines.push('| ' + (run.runId || '—') + ' | ' + (run.status || 'done') + ' | ' + new Date(Number(run.startedAt) || 0).toISOString() + ' | ' +
        fmtDuration(run.durationMs) + ' | ' + winnerText(run.winners) + ' | ' + compactTask(run.task, 40).replace(/\|/g, '/') + ' |')
    }
    lines.push('')
    lines.push('> 查看某次结果：cowork_runs {runId:"<上面的运行 id>"}。')
  }
  return {
    text: lines.join('\n'),
    data: jsonSafe({ ok: true, runs, outputDir }),
  }
}

/* ------------------------------------------------------------------ */
/* 工具：cowork_doctor / cowork_repair（v0.2 自愈）                    */
/* ------------------------------------------------------------------ */

/** 体检：只读检查，不做任何修改。 */
async function executeDoctor(args, pluginConfig, exec) {
  const loaded = await loadLayeredConfig(pluginConfig, exec)
  const selfheal = await loadSelfheal()
  const cwd = sessionCwd(exec) || PLUGIN_DIR
  const outputDir = resolveRunOutputDir(pluginConfig, exec)
  let report
  try {
    report = await selfheal.doctor({
      config: loaded.config,
      configPath: loaded.userConfigPath || undefined,
      cwd,
      outputDir,
      pluginDir: PLUGIN_DIR,
      mode: pluginConfig.defaultMode,
      probeLanes: args.probe !== false,
      runTimeoutMs: RUN_TIMEOUT_MS,
      // host-llm 车道要靠宿主 llm 服务；不传的话体检会误报「DSH 缺宿主 llm 服务」。
      llmService: currentLlmService(),
    })
  } catch (error) {
    return {
      text: 'cowork_doctor 体检失败：' + errorMessage(error),
      data: jsonSafe({ ok: false, error: { code: 'doctor-failed', message: errorMessage(error) } }),
    }
  }
  const lines = []
  lines.push('# Cowork 体检')
  lines.push('')
  lines.push('- 结论：' + (report.ok ? '✅ 可以跑' : '❌ 有 ' + report.failCount + ' 项会阻断运行') +
    (report.warnCount ? '（' + report.warnCount + ' 项提醒）' : ''))
  lines.push('- 模式：' + report.mode + ' · 配置指纹：' + report.configFingerprint)
  lines.push('- 产物目录：' + report.outputDir)
  lines.push('')
  lines.push('| 检查项 | 状态 | 说明 | 可自动修复 |')
  lines.push('| --- | --- | --- | --- |')
  for (const item of report.checks) {
    const icon = item.status === 'ok' ? '✅' : item.status === 'warn' ? '⚠️' : '❌'
    lines.push('| ' + item.title + ' | ' + icon + ' | ' + String(item.detail || '').replace(/\|/g, '/') + ' | ' +
      (item.autoFix ? item.fixId : '—') + ' |')
  }
  if (report.repairPlan.length) {
    lines.push('')
    lines.push('> 可自动修复：' + report.repairPlan.join('、') + '。直接调 cowork_repair（无需授权），修完会自动复检。')
  }
  return {
    text: lines.join('\n'),
    data: jsonSafe({ ok: report.ok, report }),
  }
}

/** 自愈：暂停 → 白名单修复 → 复检 → 返回重跑建议与新配置。 */
async function executeRepair(args, pluginConfig, exec) {
  const loaded = await loadLayeredConfig(pluginConfig, exec)
  const selfheal = await loadSelfheal()
  const cwd = sessionCwd(exec) || PLUGIN_DIR
  const outputDir = resolveRunOutputDir(pluginConfig, exec)
  const symptom = isText(args.symptom) ? args.symptom.trim() : 'manual'
  let report
  try {
    report = await selfheal.repair({
      config: loaded.config,
      configPath: loaded.userConfigPath || undefined,
      cwd,
      outputDir,
      pluginDir: PLUGIN_DIR,
      mode: pluginConfig.defaultMode,
      symptom,
      runId: isText(args.runId) ? args.runId.trim() : '',
      task: isText(args.task) ? args.task.trim() : '',
      apply: args.apply !== false,
      runTimeoutMs: RUN_TIMEOUT_MS,
      llmService: currentLlmService(),
    })
  } catch (error) {
    return {
      text: 'cowork_repair 修复失败：' + errorMessage(error),
      data: jsonSafe({ ok: false, error: { code: 'repair-failed', message: errorMessage(error) } }),
    }
  }
  const lines = []
  lines.push('# Cowork 自愈修复')
  lines.push('')
  lines.push('- 症状：' + report.symptom + (report.paused && report.paused.runId ? '（暂停运行 ' + report.paused.runId + '）' : ''))
  lines.push('- 暂停标记：' + report.pausedFile)
  if (report.reference && report.reference.runId) {
    lines.push('- 参照运行：' + report.reference.runId + '（配置指纹 ' + report.reference.configFingerprint + '）' +
      (report.changedSinceReference.length ? ' · 差异：' + report.changedSinceReference.join('；') : ' · 配置指纹一致'))
  }
  lines.push('')
  if (report.fixes.length) {
    lines.push('| 修复动作 | 结果 | 说明 |')
    lines.push('| --- | --- | --- |')
    for (const fix of report.fixes) lines.push('| ' + fix.id + ' | ' + (fix.applied ? '✅ 已执行' : '⏭ 跳过') + ' | ' + fix.detail + ' |')
  } else {
    lines.push('没有需要自动修复的项。')
  }
  lines.push('')
  lines.push('- 复检：' + (report.after.ok ? '✅ 通过' : '❌ 仍有 ' + report.after.failCount + ' 项未通过'))
  for (const item of report.after.checks.filter((check) => check.status !== 'ok')) {
    lines.push('  - ' + item.title + '：' + item.detail + (item.autoFix ? '（可再次修复）' : '（需要人工）'))
  }
  if (report.configPatch) {
    lines.push('- 本次运行建议用配置补丁：`' + JSON.stringify(report.configPatch) + '`')
  }
  lines.push('')
  lines.push('> ' + (report.rerun && report.rerun.hint ? report.rerun.hint : '修复完成，重跑当前任务。'))
  lines.push('> 修复记录：' + report.ledgerFile)
  return {
    text: lines.join('\n'),
    data: jsonSafe({
      ok: report.ok,
      symptom: report.symptom,
      paused: report.paused,
      reference: report.reference,
      changedSinceReference: report.changedSinceReference,
      fixes: report.fixes,
      configPatch: report.configPatch,
      needsHuman: report.needsHuman,
      rerun: report.rerun,
      after: { ok: report.after.ok, failCount: report.after.failCount },
    }),
  }
}

/* ------------------------------------------------------------------ */
/* 工具定义与注册                                                      */
/* ------------------------------------------------------------------ */

function createToolDefinitions(pluginConfig) {
  return [
    tool({
      name: 'cowork_run',
      description: '跑完整的 Cowork 双模型协同流水线：把任务拆成加权子任务，让 DSH 与 Kimi 同时开工，按权重仲裁并融合成最终稿。返回最终 Markdown 摘要与产物目录。默认使用真实车道，没有模型 Key 时传 mode:"demo" 走离线演示。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['task'],
        properties: {
          task: { type: 'string', description: '要交给 DSH 与 Kimi 双方协同完成的任务，尽量具体（目标、读者、交付形态）。' },
          mode: { type: 'string', enum: MODE_VALUES, description: '运行模式：auto 走真实车道；demo/mock 走离线演示车道。默认取插件配置 defaultMode。' },
          maxSubtasks: { type: 'integer', description: '最多拆成几个子任务，1-12；留空用配置默认值。' },
          synth: { type: 'boolean', description: '是否用模型做总稿融合；false 时只拼接各子任务结果。默认 true。' },
          kimi: { type: 'string', enum: ['auto', 'on', 'off'], description: 'Kimi 是否上场：auto 按任务路由判断（长中文上下文 / 本地材料 / 字数硬约束默认不上场，判定 kimi-not-needed，不触发自愈）；on 强制双模型；off 本轮只跑 DSH。' },
        },
      },
      timeoutMs: RUN_TIMEOUT_MS + 30000,
      isConcurrencySafe: () => false,
      execute: (args, exec) => executeRun(args, exec, pluginConfig),
    }),
    tool({
      name: 'cowork_plan',
      description: '只把任务拆解成带权重的子任务计划表（离线启发式，不调用 DSH/Kimi 模型，不产生运行产物），用于在正式协同前预览拆解是否合理。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['task'],
        properties: {
          task: { type: 'string', description: '要拆解的任务描述。' },
        },
      },
      timeoutMs: 30000,
      isConcurrencySafe: () => true,
      execute: (args, exec) => executePlan(args, pluginConfig, exec),
    }),
    tool({
      name: 'cowork_status',
      description: 'Cowork 环境体检：配置来源、两侧车道/模型/是否可用、插件与产物目录、最近一次运行。排查「为什么跑不起来」时先调它。',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      timeoutMs: 120000,
      isConcurrencySafe: () => true,
      execute: (args, exec) => executeStatus(pluginConfig, exec),
    }),
    tool({
      name: 'cowork_runs',
      description: '列出 Cowork 历史运行；传 runId 可查看某次运行的最终稿、统计、溯源（谁参与了哪个子任务）与产物文件路径。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          runId: { type: 'string', description: '历史运行 id；省略时列出最近的运行。' },
          limit: { type: 'integer', description: '列表条数上限，1-50，默认 20。' },
        },
      },
      timeoutMs: 30000,
      isConcurrencySafe: () => true,
      execute: (args, exec) => executeRuns(args, pluginConfig, exec),
    }),
    tool({
      name: 'cowork_doctor',
      description: 'Cowork 体检（只读）：检查配置、两侧车道、Kimi 本机控制或旧桌面桥前提、产物目录、index.json、插件文件、locale、Kimi 时间预算。模式或插件疑似出问题时先调它。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          probe: { type: 'boolean', description: '是否真的探测两侧车道（默认 true；传 false 只看静态检查）。' },
        },
      },
      timeoutMs: 120000,
      isConcurrencySafe: () => true,
      execute: (args, exec) => executeDoctor(args && typeof args === 'object' ? args : {}, pluginConfig, exec),
    }),
    tool({
      name: 'cowork_repair',
      description: 'Cowork 自愈：暂停当前运行 → 按 trace 账本找上次正常运行作参照 → 只执行安全修复（重建索引、收敛 Kimi 预算、重建目录、清残留锁、重探车道）→ 复检并返回重跑建议。默认直接执行，无需用户确认。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          symptom: { type: 'string', description: '症状标识，例如 kimi-absent / kimi-degraded / single-side / lane-unavailable；省略记为 manual。' },
          runId: { type: 'string', description: '出问题的运行 id（会写进暂停标记，便于对照）。' },
          task: { type: 'string', description: '当前任务原文；给了就会在返回里给出重跑建议。' },
          apply: { type: 'boolean', description: '是否真的执行修复（默认 true；传 false 只做 dry-run 诊断）。' },
        },
      },
      timeoutMs: 180000,
      isConcurrencySafe: () => false,
      execute: (args, exec) => executeRepair(args && typeof args === 'object' ? args : {}, pluginConfig, exec),
    }),
  ]
}

/** DSH 插件入口：注册工具。 */
export function apply(ctx, config = {}) {
  // 专属模式：工具执行时要靠它取当前会话 cwd（服务可能在注册后才就绪，全部 try/catch）。
  activeContext = ctx
  // 宿主 llm 服务：host-llm 车道（零 Key）要用；服务可能晚挂载，registerTools 里会再查一次。
  llmService = readService(ctx, 'llm') || null
  const pluginConfig = normalizePluginConfig(config)
  const definitions = createToolDefinitions(pluginConfig)
  const registerTools = (scope) => {
    let service
    try {
      service = scope.get('tools')
    } catch {
      service = undefined
    }
    if (!service || typeof service.register !== 'function') return
    toolsService = service
    if (!llmService) llmService = readService(scope, 'llm') || null
    for (const definition of definitions) {
      scope.effect(() => service.register(definition))
    }
  }
  if (ctx && typeof ctx.inject === 'function') {
    ctx.inject(['tools'], registerTools)
  } else {
    registerTools(ctx)
  }
}
