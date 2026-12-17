/**
 * Cowork 本地工作台 HTTP 服务（零第三方依赖）。
 *
 * 职责：
 *   - 静态托管 ui/ 下的界面文件（仅白名单路由，杜绝路径穿越）；
 *   - /api/status 运行时两侧可用性体检；
 *   - /api/run 后台执行引擎流水线，/api/run/:id/events 用 SSE 推送事件（带序号，支持 Last-Event-ID 补发）；
 *   - /api/run/:id/trace v0.2 溯源：返回该次运行的 trace.json；
 *   - /api/runs 历史索引（内存 + <outputDir>/index.json 磁盘索引）。
 *   - 运行产物「一次运行一个文件夹」：<outputDir>/<slug>-<runId>/，绝对路径记在 index.json 的
 *     outputDir 字段；读盘统一走 resolveRunDir()，并兼容旧布局 <outputDir>/runs/<runId>/。
 *
 * 端口默认 127.0.0.1:8788；被占用时自动 +1，并打印实际地址。
 */

import http from 'node:http'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { uid } from './lib/types.mjs'
import { TRACE_FILE } from './lib/trace.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const UI_DIR = path.join(HERE, 'ui')

export const DEFAULT_HOST = '127.0.0.1'
export const DEFAULT_PORT = 8788
export const MODES = ['auto', 'demo', 'mock']

const MAX_BODY_BYTES = 2 * 1024 * 1024
const STATUS_TTL_MS = 15000
const MAX_INDEX_RUNS = 200
const MAX_RUN_EVENTS = 5000
const MAX_PORT_ATTEMPTS = 20

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
}

// 只暴露这些静态路由，避免任何路径拼接攻击。
const STATIC_ROUTES = {
  '/': path.join(UI_DIR, 'index.html'),
  '/index.html': path.join(UI_DIR, 'index.html'),
  '/app.js': path.join(UI_DIR, 'app.js'),
  '/app.css': path.join(UI_DIR, 'app.css'),
  // 图标属于插件包根目录（locale/icon 的同一份文件），由这里显式放行。
  '/icon.svg': path.join(HERE, 'icon.svg'),
}

/* ------------------------------------------------------------------ */
/* 通用小工具                                                          */
/* ------------------------------------------------------------------ */

function clampInt(value, low, high, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(high, Math.max(low, Math.trunc(n)))
}

function errorMessage(error) {
  if (!error) return '未知错误'
  return error.message ? String(error.message) : String(error)
}

export function resolveMode(value, fallback = 'auto') {
  const token = String(value ?? '').trim().toLowerCase()
  if (token === 'auto' || token === 'demo' || token === 'mock') return token
  if (token === 'live') return 'auto'
  return fallback
}

function normalizeSides(value) {
  if (!Array.isArray(value)) return undefined
  const list = value.filter((side) => side === 'dsh' || side === 'kimi')
  return list.length > 0 ? Array.from(new Set(list)) : undefined
}

function normalizePlanner(value) {
  return value === 'heuristic' || value === 'llm' || value === 'auto' ? value : undefined
}

/* ------------------------------------------------------------------ */
/* 配置 / 输出目录                                                     */
/* ------------------------------------------------------------------ */

/** 加载配置（契约：loadConfig({ cwd, explicitPath }) 返回 config 本身）。 */
export async function loadSurfaceConfig(options = {}) {
  const cwd = options.cwd || process.cwd()
  const explicitPath = options.configPath ?? options.explicitPath ?? null
  const { loadConfig } = await import('./lib/config.mjs')
  const raw = await loadConfig({ cwd, ...(explicitPath ? { explicitPath } : {}) })
  if (!raw || typeof raw !== 'object') throw new Error('配置加载失败：loadConfig 未返回配置对象')
  return {
    ...raw,
    source: raw.source ?? explicitPath ?? null,
    warnings: Array.isArray(raw.warnings) ? raw.warnings : [],
  }
}

/** 输出目录：优先 config.output.dir，相对路径按 cwd 解析。 */
export function resolveOutputDir(config, cwd = process.cwd()) {
  const configured = (config && config.output && config.output.dir) || (config && config.outputDir) || '.cowork'
  return path.isAbsolute(configured) ? path.normalize(configured) : path.resolve(cwd, configured)
}

/* ------------------------------------------------------------------ */
/* 运行历史索引（<outputDir>/index.json，归 surface 所有）              */
/* ------------------------------------------------------------------ */

function indexPath(outputDir) {
  return path.join(outputDir, 'index.json')
}

export async function readRunIndex(outputDir) {
  try {
    const raw = await fsp.readFile(indexPath(outputDir), 'utf8')
    const parsed = JSON.parse(raw)
    const runs = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.runs) ? parsed.runs : [])
    return runs.filter((item) => item && typeof item === 'object' && item.runId)
  } catch {
    return []
  }
}

let indexWriteChain = Promise.resolve()

/** 写入/更新一条历史记录；串行化避免并发写坏索引。 */
export function upsertRunIndex(outputDir, record) {
  if (!outputDir || !record || !record.runId) return indexWriteChain
  indexWriteChain = indexWriteChain
    .then(() => writeRunIndex(outputDir, record))
    .catch(() => undefined)
  return indexWriteChain
}

async function writeRunIndex(outputDir, record) {
  const runs = await readRunIndex(outputDir)
  const rest = runs.filter((item) => item.runId !== record.runId)
  rest.push(record)
  rest.sort((a, b) => (Number(b.startedAt) || 0) - (Number(a.startedAt) || 0))
  const payload = { version: 1, updatedAt: Date.now(), runs: rest.slice(0, MAX_INDEX_RUNS) }
  await fsp.mkdir(outputDir, { recursive: true })
  const tmp = path.join(outputDir, '.index-' + process.pid + '-' + Date.now() + '.tmp')
  await fsp.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8')
  await fsp.rename(tmp, indexPath(outputDir))
}

export async function listRunsIndex(outputDir, options = {}) {
  const limit = clampInt(options.limit, 1, 500, 50)
  const runs = await readRunIndex(outputDir)
  return runs
    .slice()
    .sort((a, b) => (Number(b.startedAt) || 0) - (Number(a.startedAt) || 0))
    .slice(0, limit)
}

/* ------------------------------------------------------------------ */
/* 读取磁盘上的运行结果（每次运行一个独立文件夹）                      */
/* ------------------------------------------------------------------ */

const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/
// 运行文件夹里至少要有这些文件之一，才认定 index.json 记录里的 outputDir 是「存在且可读」的运行目录。
const RUN_ARTIFACT_FILES = ['run.json', 'plan.json', 'results.json', 'merges.json', 'final.md', 'report.md']

async function listFiles(dir) {
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true })
    return entries
      // index.json 是历史索引，不属于某一次运行的产物。
      .filter((entry) => entry.isFile() && entry.name !== 'index.json')
      .map((entry) => path.join(dir, entry.name))
  } catch {
    return []
  }
}

/** 目录可读，且确实像一次运行的产物目录（防止 index 里的历史字段把读取带偏）。 */
async function isUsableRunDir(dir) {
  if (!dir) return false
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true })
    return entries.some((entry) => entry.isFile() && RUN_ARTIFACT_FILES.includes(entry.name))
  } catch {
    return false
  }
}

/** index.json 里的 outputDir：绝对路径原样；相对路径按基础产物目录解析。 */
function recordedRunDir(outputDir, value) {
  const raw = String(value == null ? '' : value).trim()
  if (!raw) return null
  const base = path.resolve(String(outputDir || '.'))
  return path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(base, raw)
}

/**
 * 解析某次运行在磁盘上的文件夹 —— 所有读盘入口（readRunResult / readRunFromDisk / --show /
 * GET /api/run/:id）共用这一个函数。
 *   1. 先查 <outputDir>/index.json 中该 runId 记录的 outputDir，存在且可读就用；
 *   2. 否则回退旧布局 <outputDir>/runs/<runId>。
 */
export async function resolveRunDir(outputDir, runId, options = {}) {
  const id = String(runId == null ? '' : runId)
  if (!RUN_ID_PATTERN.test(id)) return null
  const base = path.resolve(String(outputDir || '.'))
  const records = Array.isArray(options.records) ? options.records : await readRunIndex(base)
  const record = records.find((item) => item && String(item.runId) === id)
  if (record) {
    const recorded = recordedRunDir(base, record.outputDir)
    if (recorded && (await isUsableRunDir(recorded))) return recorded
  }
  return path.join(base, 'runs', id)
}

/** 列出某次运行的产物文件（统一走 resolveRunDir，兼容按任务文件夹与旧 runs/ 两种布局）。 */
export async function listRunFiles(outputDir, runId, options = {}) {
  const dir = await resolveRunDir(outputDir, runId, options)
  if (!dir) return []
  return listFiles(dir)
}

export function collectArtifacts(result) {
  const artifacts = result && result.artifacts
  const out = []
  const seen = new Set()
  const push = (value) => {
    if (typeof value === 'string' && value && !seen.has(value)) {
      seen.add(value)
      out.push(value)
    }
  }
  if (Array.isArray(artifacts)) artifacts.forEach(push)
  else if (artifacts && typeof artifacts === 'object') Object.keys(artifacts).forEach((key) => push(artifacts[key]))
  return out
}

/**
 * 取某次运行的产物文件列表：优先结果里已有的绝对路径，其次按统一解析函数定位运行文件夹再列文件。
 * 内存结果、CLI、HTTP 三个入口都走这里，避免各自拼 <outputDir>/runs/<runId> 拼错。
 */
export async function resolveRunArtifacts(result, options = {}) {
  const existing = collectArtifacts(result)
  if (existing.length > 0) return existing
  const runId = result && result.runId ? String(result.runId) : ''
  const baseDir = options.outputDir || (result && result.baseOutputDir) || null
  if (runId && baseDir) {
    const files = await listRunFiles(baseDir, runId)
    if (files.length > 0) return files
  }
  const ownDir = result && typeof result.outputDir === 'string' ? result.outputDir : ''
  if (ownDir) return listFiles(ownDir)
  return []
}

/** 读取某次运行的 run.json（engine 写入），找不到返回 null。 */
export async function readRunResult(outputDir, runId, options = {}) {
  const id = String(runId == null ? '' : runId)
  if (!RUN_ID_PATTERN.test(id)) return null
  const dir = options.dir || (await resolveRunDir(outputDir, id, options))
  if (!dir) return null
  try {
    const raw = await fsp.readFile(path.join(dir, 'run.json'), 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    return parsed
  } catch {
    return null
  }
}

async function readJsonFile(file) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'))
  } catch {
    return null
  }
}

async function readTextFile(file) {
  try {
    return await fsp.readFile(file, 'utf8')
  } catch {
    return ''
  }
}

/** 读取历史运行结果：engine 把完整结果拆在 run.json / plan.json / final.md 等文件里，这里合并回 RunResult。 */
export async function readRunFromDisk(outputDir, runId) {
  const id = String(runId == null ? '' : runId)
  if (!RUN_ID_PATTERN.test(id)) return null
  // 新旧布局由 resolveRunDir 统一判定；后面所有文件都从同一个目录读。
  const dir = await resolveRunDir(outputDir, id)
  if (!dir) return null
  const summary = await readRunResult(outputDir, id, { dir })
  const plan = await readJsonFile(path.join(dir, 'plan.json'))
  const results = await readJsonFile(path.join(dir, 'results.json'))
  const merges = await readJsonFile(path.join(dir, 'merges.json'))
  const finalMarkdown = await readTextFile(path.join(dir, 'final.md'))
  const reportMarkdown = await readTextFile(path.join(dir, 'report.md'))
  if (!summary && !plan && !finalMarkdown) return null
  const base = summary || {}
  const files = await listFiles(dir)
  const artifacts = collectArtifacts(base)
  return {
    ...base,
    runId: base.runId || id,
    plan: base.plan || plan || null,
    results: base.results || results || {},
    merges: base.merges || merges || {},
    judgments: base.judgments || {},
    finalMarkdown: typeof base.finalMarkdown === 'string' ? base.finalMarkdown : finalMarkdown,
    reportMarkdown: typeof base.reportMarkdown === 'string' ? base.reportMarkdown : reportMarkdown,
    outputDir: base.outputDir || dir,
    artifacts: artifacts.length > 0 ? artifacts : files,
  }
}

/* ------------------------------------------------------------------ */
/* 面向浏览器的配置裁剪                                                */
/* ------------------------------------------------------------------ */

export function publicConfig(config) {
  if (!config || typeof config !== 'object') return null
  const sides = {}
  if (config.sides && typeof config.sides === 'object') {
    for (const key of Object.keys(config.sides)) {
      const side = config.sides[key] || {}
      const lane = side.lane || {}
      sides[key] = {
        label: side.label,
        role: side.role,
        lane: { type: lane.type, model: lane.model },
      }
    }
  }
  return {
    version: config.version,
    weights: config.weights,
    fusion: config.fusion,
    planner: config.planner,
    limits: config.limits,
    output: config.output,
    sides,
  }
}

/* ------------------------------------------------------------------ */
/* HTTP 工具                                                           */
/* ------------------------------------------------------------------ */

function sendJson(res, status, payload) {
  let body
  try {
    body = JSON.stringify(payload)
  } catch {
    body = JSON.stringify({ ok: false, error: '结果无法序列化' })
  }
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(body)
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function writeSse(res, entry) {
  try {
    res.write('id: ' + entry.id + '\n')
    res.write('event: ' + entry.type + '\n')
    res.write('data: ' + JSON.stringify(entry.data ?? {}) + '\n\n')
  } catch {
    /* 客户端已断开：忽略 */
  }
}

/* ------------------------------------------------------------------ */
/* 创建服务                                                            */
/* ------------------------------------------------------------------ */

export function createCoworkServer(options = {}) {
  const host = options.host || process.env.COWORK_HOST || DEFAULT_HOST
  const preferredPort = Number.isFinite(options.port) ? options.port : (Number(process.env.COWORK_PORT) || DEFAULT_PORT)
  const configPath = options.configPath ?? process.env.COWORK_CONFIG ?? null
  const defaultMode = resolveMode(options.defaultMode ?? process.env.COWORK_MODE, 'auto')
  const verbose = options.verbose !== false
  const startedAt = Date.now()
  // 固定产物目录（可选）：--out / COWORK_OUT_DIR / 测试里都通过它覆盖配置里的 output.dir。
  const fixedOutputDir = options.outputDir
    ? path.resolve(String(options.outputDir))
    : (process.env.COWORK_OUT_DIR ? path.resolve(process.env.COWORK_OUT_DIR) : null)

  function currentOutputDir(config) {
    return fixedOutputDir || resolveOutputDir(config)
  }

  const runs = new Map()
  const statusCache = new Map()
  let actualPort = preferredPort

  /* ---- 运行事件 ---- */

  function emit(run, type, data, at) {
    const entry = {
      id: run.seq + 1,
      type: typeof type === 'string' && type ? type : 'log',
      at: Number.isFinite(at) ? at : Date.now(),
      data: data && typeof data === 'object' ? data : (data === undefined ? {} : { value: data }),
    }
    run.seq = entry.id
    run.events.push(entry)
    if (run.events.length > MAX_RUN_EVENTS) run.events.splice(0, run.events.length - MAX_RUN_EVENTS)
    for (const client of run.clients) writeSse(client.res, entry)
    return entry
  }

  function closeRunClients(run) {
    for (const client of run.clients) {
      if (client.heartbeat) clearInterval(client.heartbeat)
      try { client.res.end() } catch { /* 忽略 */ }
    }
    run.clients.clear()
  }

  /* ---- 运行记录 ---- */

  function summaryOf(run) {
    const result = run.result || {}
    const stats = result.stats || {}
    const durationMs = Number(stats.durationMs) || (run.finishedAt ? run.finishedAt - run.startedAt : 0)
    return {
      runId: result.runId || run.runId,
      task: result.task || run.task,
      status: run.status,
      title: result.plan && result.plan.title ? result.plan.title : '',
      startedAt: result.startedAt || run.startedAt,
      finishedAt: run.finishedAt || 0,
      durationMs,
      subtasks: Number(stats.subtasks) || (result.plan && Array.isArray(result.plan.subtasks) ? result.plan.subtasks.length : 0),
      winners: stats.winners || null,
      tokens: stats.tokens || null,
      laneCalls: Number.isFinite(stats.laneCalls) ? stats.laneCalls : null,
      // 按任务文件夹布局：记录实际运行文件夹（engine 的 run.outputDir 是绝对路径）；
      // 运行未结束/出错时退回基础产物目录，保证 index.json 里始终有 outputDir 字段。
      outputDir: (result && typeof result.outputDir === 'string' && result.outputDir) || run.baseOutputDir || null,
    }
  }

  async function executeRun(run) {
    const task = run.task
    const mode = run.mode
    const opts = run.options || {}
    try {
      const config = await loadSurfaceConfig({ configPath })
      const outputDir = typeof opts.outputDir === 'string' && opts.outputDir
        ? path.resolve(opts.outputDir)
        : currentOutputDir(config)
      // baseOutputDir = 基础产物目录（index.json 所在）；run.outputDir = 本次运行的独立文件夹。
      run.baseOutputDir = outputDir
      run.outputDir = outputDir
      const engine = await import('./lib/engine.mjs')
      const controller = new AbortController()
      run.abort = controller
      const result = await engine.runCoWork(task, {
        config,
        mode,
        sides: normalizeSides(opts.sides),
        planner: normalizePlanner(opts.planner),
        maxSubtasks: Number.isFinite(Number(opts.maxSubtasks)) ? Number(opts.maxSubtasks) : undefined,
        concurrency: Number.isFinite(Number(opts.concurrency)) ? Number(opts.concurrency) : undefined,
        synth: typeof opts.synth === 'boolean' ? opts.synth : undefined,
        outputDir,
        writeArtifacts: true,
        signal: controller.signal,
        overrides: opts.overrides && typeof opts.overrides === 'object' ? opts.overrides : undefined,
        onEvent: (event) => {
          try {
            const type = event && event.type ? String(event.type) : 'log'
            emit(run, type, event && event.data, event && event.at)
          } catch {
            /* 单个事件处理失败不影响运行 */
          }
        },
      })
      const normalized = result && typeof result === 'object' ? result : {}
      if (!normalized.runId) normalized.runId = run.runId
      if (!normalized.task) normalized.task = task
      if (!normalized.startedAt) normalized.startedAt = run.startedAt
      if (!normalized.outputDir) normalized.outputDir = outputDir
      if (!normalized.finishedAt) normalized.finishedAt = Date.now()
      run.result = normalized
      run.outputDir = typeof normalized.outputDir === 'string' && normalized.outputDir ? normalized.outputDir : outputDir
      run.status = 'done'
      run.finishedAt = normalized.finishedAt
      // engine 内部会生成自己的 runId（产物目录以它命名）；这里把两个 id 都映射到同一记录，
      // 保证用 POST 返回的 id 或历史列表里的 engine runId 都能取到结果。
      if (normalized.runId && normalized.runId !== run.runId) runs.set(normalized.runId, run)
      emit(run, 'run:done', { status: 'done', runId: run.runId, engineRunId: normalized.runId || null, durationMs: run.finishedAt - run.startedAt })
      closeRunClients(run)
      await upsertRunIndex(outputDir, summaryOf(run))
    } catch (error) {
      const message = errorMessage(error)
      run.status = 'failed'
      run.error = message
      run.finishedAt = Date.now()
      emit(run, 'error', { message, kind: 'run-failed' })
      emit(run, 'run:done', { status: 'failed', runId: run.runId, error: message })
      closeRunClients(run)
      if (verbose) console.error('[cowork] 运行失败：' + message)
      try {
        const dir = run.outputDir || resolveOutputDir({})
        await upsertRunIndex(dir, summaryOf(run))
      } catch {
        /* 索引写失败不影响主流程 */
      }
    }
  }

  function startRun(task, mode, runOptions) {
    const runId = uid('run-')
    const run = {
      runId,
      task,
      mode,
      options: runOptions,
      status: 'running',
      startedAt: Date.now(),
      finishedAt: 0,
      events: [],
      seq: 0,
      clients: new Set(),
      result: null,
      error: null,
      outputDir: null,
      baseOutputDir: null,
      abort: null,
    }
    runs.set(runId, run)
    run.promise = executeRun(run)
    return run
  }

  /* ---- 运行时体检 ---- */

  async function getStatus(modeInput) {
    const mode = resolveMode(modeInput, defaultMode)
    const cached = statusCache.get(mode)
    if (cached && Date.now() - cached.at < STATUS_TTL_MS) return cached.value

    let config = null
    try {
      config = await loadSurfaceConfig({ configPath })
    } catch (error) {
      return {
        ok: false,
        engineReady: false,
        mode,
        error: '配置加载失败：' + errorMessage(error),
        configSource: configPath,
        warnings: [],
        availability: [],
        usable: 0,
        config: null,
        outputDir: null,
        lastRun: null,
        server: { host, port: actualPort },
      }
    }

    const outputDir = currentOutputDir(config)
    const lastRun = (await listRunsIndex(outputDir, { limit: 1 }))[0] || null
    const base = {
      mode,
      configSource: config.source ?? configPath ?? null,
      warnings: Array.isArray(config.warnings) ? config.warnings : [],
      outputDir,
      config: publicConfig(config),
      lastRun,
      server: { host, port: actualPort },
    }

    try {
      const engine = await import('./lib/engine.mjs')
      const runtime = await engine.resolveRuntime({ config, mode })
      const availability = runtime && Array.isArray(runtime.availability) ? runtime.availability : []
      const value = {
        ok: true,
        engineReady: true,
        ...base,
        mode: (runtime && runtime.mode) || mode,
        availability,
        usable: availability.filter((item) => item && item.ok).length,
        lanes: runtime && runtime.lanes instanceof Map ? Array.from(runtime.lanes.keys()) : [],
        config: publicConfig((runtime && runtime.config) || config),
      }
      statusCache.set(mode, { at: Date.now(), value })
      return value
    } catch (error) {
      return {
        ok: false,
        engineReady: false,
        ...base,
        error: '引擎未就绪：' + errorMessage(error),
        availability: [],
        usable: 0,
        lanes: [],
      }
    }
  }

  function invalidateStatus() {
    statusCache.clear()
  }

  /* ---- 路由处理 ---- */

  async function handleStatus(req, res, url) {
    const status = await getStatus(url.searchParams.get('mode') || defaultMode)
    sendJson(res, 200, status)
  }

  async function handleRuns(req, res, url) {
    const limit = clampInt(url.searchParams.get('limit'), 1, 100, 20)
    let outputDir = fixedOutputDir || path.resolve(process.cwd(), '.cowork')
    try {
      const config = await loadSurfaceConfig({ configPath })
      outputDir = currentOutputDir(config)
    } catch {
      /* 配置读不到时用默认目录 */
    }
    const fromDisk = await listRunsIndex(outputDir, { limit: 200 })
    const byId = new Map()
    for (const run of runs.values()) {
      byId.set(run.runId, run.status === 'running'
        ? {
            runId: run.runId,
            task: run.task,
            status: 'running',
            title: '',
            startedAt: run.startedAt,
            finishedAt: 0,
            durationMs: Date.now() - run.startedAt,
            subtasks: 0,
            winners: null,
            tokens: null,
            outputDir: run.outputDir,
          }
        : summaryOf(run))
    }
    for (const record of fromDisk) {
      if (!byId.has(record.runId)) byId.set(record.runId, record)
    }
    const all = Array.from(byId.values()).sort((a, b) => (Number(b.startedAt) || 0) - (Number(a.startedAt) || 0))
    sendJson(res, 200, { ok: true, runs: all.slice(0, limit), total: all.length })
  }

  async function handleRunResult(req, res, runId) {
    if (!RUN_ID_PATTERN.test(String(runId))) {
      sendJson(res, 400, { ok: false, error: '非法运行 id' })
      return
    }
    const run = runs.get(runId)
    if (run) {
      if (run.status === 'running') {
        sendJson(res, 202, {
          ok: true,
          status: 'running',
          runId: run.runId,
          mode: run.mode,
          startedAt: run.startedAt,
          events: run.events.length,
          seq: run.seq,
        })
        return
      }
      if (run.status === 'failed' || run.status === 'error') {
        sendJson(res, 500, { ok: false, runId: run.runId, status: 'failed', error: run.error || '运行失败' })
        return
      }
      const result = { ...(run.result || {}) }
      result.runId = result.runId || run.runId
      result.outputDir = result.outputDir || run.outputDir
      // 产物统一成绝对路径数组，并与读盘路径共用同一解析函数：
      // 新布局查 index.json 的 outputDir，旧布局回退 <outputDir>/runs/<runId>。
      result.artifacts = await resolveRunArtifacts(result, { outputDir: run.baseOutputDir })
      sendJson(res, 200, result)
      return
    }
    let outputDir = fixedOutputDir || path.resolve(process.cwd(), '.cowork')
    try {
      const config = await loadSurfaceConfig({ configPath })
      outputDir = currentOutputDir(config)
    } catch {
      /* 用默认目录 */
    }
    const disk = await readRunFromDisk(outputDir, runId)
    if (!disk) {
      sendJson(res, 404, { ok: false, error: '没有找到这次运行：' + runId })
      return
    }
    sendJson(res, 200, disk)
  }

  /** GET /api/run/:id/trace —— 返回该次运行的溯源（trace.json；没有则回退内存里的 trace）。 */
  async function handleRunTrace(req, res, runId) {
    if (!RUN_ID_PATTERN.test(String(runId))) {
      sendJson(res, 400, { ok: false, error: '非法运行 id' })
      return
    }
    const live = runs.get(runId)
    if (live && live.result && live.result.trace) {
      sendJson(res, 200, { ok: true, runId, source: 'memory', trace: live.result.trace })
      return
    }
    let outputDir = fixedOutputDir || path.resolve(process.cwd(), '.cowork')
    try {
      const config = await loadSurfaceConfig({ configPath })
      outputDir = currentOutputDir(config)
    } catch {
      /* 用默认目录 */
    }
    const dir = await resolveRunDir(outputDir, runId)
    if (!dir) {
      sendJson(res, 404, { ok: false, error: '没有找到这次运行的产物目录：' + runId })
      return
    }
    const traceFile = path.join(dir, TRACE_FILE)
    try {
      const raw = await readTextFile(traceFile)
      sendJson(res, 200, { ok: true, runId, source: traceFile, trace: JSON.parse(raw) })
    } catch (error) {
      sendJson(res, 404, { ok: false, error: '这次运行没有溯源记录：' + errorMessage(error) })
    }
  }

  async function handleEvents(req, res, runId, url) {    const run = runs.get(runId)
    if (!run) {
      sendJson(res, 404, { ok: false, error: '没有找到这次运行：' + runId })
      return
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    })
    res.write(': cowork sse\n\n')
    const headerId = Number(req.headers['last-event-id'])
    const queryId = Number(url.searchParams.get('lastEventId'))
    const lastId = Math.max(0, Number.isFinite(headerId) ? headerId : 0, Number.isFinite(queryId) ? queryId : 0)
    for (const entry of run.events) {
      if (entry.id > lastId) writeSse(res, entry)
    }
    if (run.status !== 'running') {
      res.end()
      return
    }
    const client = {
      res,
      heartbeat: setInterval(() => {
        try { res.write(': ping\n\n') } catch { /* 忽略 */ }
      }, 15000),
    }
    run.clients.add(client)
    req.on('close', () => {
      if (client.heartbeat) clearInterval(client.heartbeat)
      run.clients.delete(client)
    })
  }

  async function handleRunStart(req, res) {
    let body
    try {
      const raw = await readBody(req, MAX_BODY_BYTES)
      body = JSON.parse(raw || '{}')
    } catch (error) {
      sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON：' + errorMessage(error) })
      return
    }
    if (!body || typeof body !== 'object') {
      sendJson(res, 400, { ok: false, error: '请求体必须是 JSON 对象' })
      return
    }
    const task = typeof body.task === 'string' ? body.task.trim() : ''
    if (!task) {
      sendJson(res, 400, { ok: false, error: 'task 不能为空' })
      return
    }
    if (task.length > 20000) {
      sendJson(res, 400, { ok: false, error: 'task 太长（上限 20000 字符）' })
      return
    }
    const mode = resolveMode(body.mode, defaultMode)
    const runOptions = body.options && typeof body.options === 'object' ? body.options : {}
    const run = startRun(task, mode, runOptions)
    invalidateStatus()
    sendJson(res, 202, { ok: true, runId: run.runId, mode, status: 'running', startedAt: run.startedAt })
  }

  async function serveStatic(req, res, pathname) {
    const file = STATIC_ROUTES[pathname]
    if (!file) {
      sendJson(res, 404, { ok: false, error: '页面不存在' })
      return
    }
    const resolved = path.resolve(file)
    // 白名单之外不放行任何路径；这里再兜一层，确保只读插件包内的文件。
    if (!resolved.startsWith(path.resolve(HERE) + path.sep)) {
      sendJson(res, 403, { ok: false, error: '非法路径' })
      return
    }
    let data
    try {
      data = await fsp.readFile(resolved)
    } catch {
      sendJson(res, 404, { ok: false, error: '静态文件缺失：' + path.basename(resolved) })
      return
    }
    const ext = path.extname(resolved).toLowerCase()
    res.writeHead(200, {
      'Content-Type': CONTENT_TYPES[ext] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    })
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    res.end(data)
  }

  async function route(req, res) {
    let url
    try {
      url = new URL(req.url || '/', 'http://' + (req.headers.host || 'localhost'))
    } catch {
      sendJson(res, 400, { ok: false, error: '非法请求地址' })
      return
    }
    let pathname
    try {
      pathname = decodeURIComponent(url.pathname)
    } catch {
      sendJson(res, 400, { ok: false, error: '非法路径' })
      return
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      if (pathname === '/healthz') {
        sendJson(res, 200, { ok: true, uptimeMs: Date.now() - startedAt, runs: runs.size })
        return
      }
      if (pathname === '/api/status') {
        await handleStatus(req, res, url)
        return
      }
      if (pathname === '/api/runs') {
        await handleRuns(req, res, url)
        return
      }
      const eventsMatch = pathname.match(/^\/api\/run\/([^/]+)\/events$/)
      if (eventsMatch) {
        await handleEvents(req, res, eventsMatch[1], url)
        return
      }
      // v0.2 溯源：/api/run/:id/trace 直接返回该次运行的 trace.json（没有则 404）。
      const traceMatch = pathname.match(/^\/api\/run\/([^/]+)\/trace$/)
      if (traceMatch) {
        await handleRunTrace(req, res, traceMatch[1])
        return
      }
      const runMatch = pathname.match(/^\/api\/run\/([^/]+)$/)
      if (runMatch) {
        await handleRunResult(req, res, runMatch[1])
        return
      }
      await serveStatic(req, res, pathname)
      return
    }

    if (req.method === 'POST') {
      if (pathname === '/api/run') {
        await handleRunStart(req, res)
        return
      }
      sendJson(res, 404, { ok: false, error: '接口不存在' })
      return
    }

    sendJson(res, 405, { ok: false, error: '不支持的请求方法：' + req.method })
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((error) => {
      try {
        sendJson(res, 500, { ok: false, error: '服务内部错误：' + errorMessage(error) })
      } catch {
        /* 响应已发出 */
      }
    })
  })

  async function listen() {
    let lastError = null
    for (let attempt = 0; attempt < MAX_PORT_ATTEMPTS; attempt += 1) {
      const port = preferredPort + attempt
      try {
        await new Promise((resolve, reject) => {
          const onError = (error) => {
            server.removeListener('listening', onListening)
            reject(error)
          }
          const onListening = () => {
            server.removeListener('error', onError)
            resolve()
          }
          server.once('error', onError)
          server.once('listening', onListening)
          server.listen(port, host)
        })
        actualPort = server.address().port
        if (verbose && actualPort !== preferredPort) {
          console.log('[cowork] 端口 ' + preferredPort + ' 被占用，已改用 ' + actualPort + '。')
        }
        return { host, port: actualPort, url: 'http://' + host + ':' + actualPort }
      } catch (error) {
        lastError = error
        if (error && error.code === 'EADDRINUSE' && attempt < MAX_PORT_ATTEMPTS - 1) {
          if (verbose) console.log('[cowork] 端口 ' + port + ' 被占用，尝试 ' + (port + 1) + '…')
          continue
        }
        throw error
      }
    }
    throw lastError || new Error('没有可用端口')
  }

  async function close() {
    for (const run of runs.values()) closeRunClients(run)
    await new Promise((resolve) => {
      server.close(() => resolve())
      setTimeout(resolve, 1500).unref?.()
    })
  }

  return {
    server,
    runs,
    host,
    get port() { return actualPort },
    getStatus,
    invalidateStatus,
    listen,
    close,
    configPath,
    defaultMode,
  }
}

/* ------------------------------------------------------------------ */
/* 命令行入口                                                          */
/* ------------------------------------------------------------------ */

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
})()

async function main() {
  const hub = createCoworkServer({
    configPath: process.env.COWORK_CONFIG || null,
    port: Number(process.env.COWORK_PORT) || undefined,
    defaultMode: process.env.COWORK_MODE || 'auto',
    verbose: true,
  })
  const address = await hub.listen()
  console.log('')
  console.log('[cowork] 本地工作台：' + address.url)
  console.log('[cowork] 按 Ctrl+C 停止服务。')
  console.log('')

  hub.getStatus(process.env.COWORK_MODE || 'auto').then((status) => {
    if (!status || status.engineReady === false) {
      console.log('[cowork] 引擎暂不可用：' + (status && status.error ? status.error : '未知原因'))
      return
    }
    console.log('[cowork] 配置来源：' + (status.configSource || '默认配置'))
    for (const item of status.availability || []) {
      console.log('[cowork] 车道 ' + (item.label || item.side) + '（' + (item.model || '未知模型') + '）：' + (item.ok ? '可用' : '不可用') + (item.detail ? ' · ' + item.detail : ''))
    }
    if (!status.usable) console.log('[cowork] 提示：两侧都不可用时，可在页面切到「演示」模式离线跑通。')
  }).catch((error) => {
    console.log('[cowork] 体检失败：' + errorMessage(error))
  })

  let closing = false
  const shutdown = async () => {
    if (closing) return
    closing = true
    console.log('')
    console.log('[cowork] 正在停止服务…')
    await hub.close()
    process.exitCode = 0
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

if (isMain) {
  main().catch((error) => {
    console.error('[cowork] 启动失败：' + errorMessage(error))
    process.exitCode = 1
  })
}
