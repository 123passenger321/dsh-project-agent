import { promises as fsp } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { parseGitHubUrl, planFor, describePlan, MODES } from './parse.mjs'
import { createHttpClient } from './http.mjs'
import { downloadPlan, repoInfo, listRepoTree, DEFAULT_BASES } from './download.mjs'
import { assertDestDir } from './safe.mjs'
import { DownloadError, errorText } from './errors.mjs'
import { createNetworkRouter } from './network.mjs'
import { createLedger } from './ledger.mjs'
import { searchSkills } from './skills.mjs'

const MAX_JOBS = 60
const ACTIVE_STATUSES = new Set(['queued', 'resolving', 'downloading', 'extracting', 'git'])
const FINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'interrupted'])

function nowIso() {
  return new Date().toISOString()
}

function clampInt(value, min, max, fallback) {
  const number = Math.floor(Number(value))
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

export function defaultDestDir() {
  return path.join(os.homedir(), 'Downloads', 'github-downloader')
}

function defaultRootDir(homeDir) {
  const home = (homeDir || process.env.DSH_HOME || '').trim() || path.join(os.homedir(), '.dsh')
  return path.join(home, 'github-downloader')
}

async function readJson(file) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'))
  } catch {
    return null
  }
}

async function atomicWrite(file, content) {
  const temp = file + '.tmp-' + process.pid + '-' + randomUUID().slice(0, 6)
  await fsp.writeFile(temp, content, { encoding: 'utf8', mode: 0o600 })
  await fsp.rename(temp, file)
}

function normalizeConfig(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const config = {
    dest: typeof source.dest === 'string' ? source.dest.trim() : '',
    token: typeof source.token === 'string' ? source.token.trim() : '',
    saveToken: source.saveToken === true,
    timeoutMs: clampInt(source.timeoutMs ?? source.requestTimeoutMs, 5000, 900000, 60000),
    concurrency: clampInt(source.concurrency, 1, 4, 2),
    limits: {},
    network: normalizeNetwork(source.network),
  }
  const maxArchiveMB = Number(source.maxArchiveMB)
  if (Number.isFinite(maxArchiveMB) && maxArchiveMB > 0) config.limits.maxArchiveBytes = maxArchiveMB * 1024 * 1024
  if (source.limits && typeof source.limits === 'object') Object.assign(config.limits, source.limits)
  if (source.baseUrls && typeof source.baseUrls === 'object') config.baseUrls = source.baseUrls
  if (Array.isArray(source.extraHosts)) config.extraHosts = source.extraHosts.map(String)
  return config
}

export function normalizeNetwork(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const mode = ['auto', 'direct', 'proxy'].includes(source.mode) ? source.mode : 'auto'
  return {
    mode,
    autoStart: source.autoStart !== false,
    port: clampInt(source.port, 0, 65535, 0),
    exe: typeof source.exe === 'string' ? source.exe.trim() : '',
  }
}

function publicJob(job) {
  return {
    id: job.id,
    url: job.url,
    mode: job.mode,
    title: job.title,
    dest: job.dest,
    status: job.status,
    createdAt: job.createdAt,
    startedAt: job.startedAt || null,
    finishedAt: job.finishedAt || null,
    progress: job.progress || { phase: job.status, percent: 0 },
    net: job.net || 'direct',
    options: job.options || {},
    result: job.result || null,
    error: job.error || null,
  }
}

function persistJob(job) {
  return {
    ...publicJob(job),
    result: job.result ? { ...job.result, files: (job.result.files || []).slice(0, 30) } : null,
  }
}

export function createManager({ homeDir = '', config = {}, logger = null, maxConcurrent = 0 } = {}) {
  const rootDir = defaultRootDir(homeDir)
  const configFile = path.join(rootDir, 'config.json')
  const jobsFile = path.join(rootDir, 'jobs.json')
  const initial = normalizeConfig(config)
  const networkSettings = normalizeNetwork(initial.network)
  let settings = {
    dest: initial.dest,
    token: initial.token,
    saveToken: initial.saveToken,
    timeoutMs: initial.timeoutMs,
    concurrency: maxConcurrent ? clampInt(maxConcurrent, 1, 4, 2) : initial.concurrency,
    limits: initial.limits,
    baseUrls: initial.baseUrls || null,
    extraHosts: initial.extraHosts || [],
    network: networkSettings,
  }
  let jobs = []
  let loaded = null
  let running = 0
  const queue = []
  const controllers = new Map()
  const jobTokens = new Map()
  const waiters = new Map()
  let persistTimer = null
  let writeChain = Promise.resolve()

  const ledger = createLedger({ dir: rootDir, logger })
  const network = createNetworkRouter({
    settings: networkSettings,
    homeDir,
    logger,
    onEvent: (event) => {
      void ledger.append(event)
    },
  })

  function log(level, ...args) {
    try {
      if (logger && typeof logger[level] === 'function') logger[level](...args)
    } catch {
      /* 日志失败不影响下载 */
    }
  }

  function envToken() {
    return String(process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim()
  }

  function tokenForJob(jobId) {
    return jobTokens.get(jobId) || settings.token || envToken()
  }

  function basesForRun() {
    return { ...DEFAULT_BASES, ...(settings.baseUrls || {}) }
  }

  async function ensureLoaded() {
    if (loaded) return loaded
    loaded = (async () => {
      await fsp.mkdir(rootDir, { recursive: true })
      const [storedConfig, storedJobs] = await Promise.all([readJson(configFile), readJson(jobsFile)])
      if (storedConfig && typeof storedConfig === 'object') {
        const normalized = normalizeConfig({ ...settings, ...storedConfig })
        settings = { ...settings, ...normalized, limits: { ...settings.limits, ...normalized.limits }, network: networkSettings }
        Object.assign(networkSettings, normalized.network)
        if (typeof storedConfig.dest === 'string' && storedConfig.dest.trim()) settings.dest = storedConfig.dest.trim()
      }
      const history = storedJobs && Array.isArray(storedJobs.jobs) ? storedJobs.jobs : []
      jobs = history.slice(0, MAX_JOBS).map((job) => ({
        ...job,
        status: ACTIVE_STATUSES.has(job.status) ? 'interrupted' : job.status,
        progress: job.status === 'interrupted' ? { ...(job.progress || {}), phase: 'interrupted' } : job.progress,
      }))
    })()
    await loaded
    return loaded
  }

  function persistNow() {
    const payload = JSON.stringify({ version: 1, savedAt: nowIso(), jobs: jobs.map(persistJob) }, null, 2)
    writeChain = writeChain
      .then(() => atomicWrite(jobsFile, payload))
      .catch((error) => log('warn', '[github-downloader] 写入历史失败：' + errorText(error)))
    return writeChain
  }

  function schedulePersist() {
    if (persistTimer) return
    persistTimer = setTimeout(() => {
      persistTimer = null
      void persistNow()
    }, 800)
    if (persistTimer.unref) persistTimer.unref()
  }

  function notify(job) {
    const list = waiters.get(job.id)
    if (!list || list.length === 0) return
    waiters.delete(job.id)
    for (const resolve of list) resolve(publicJob(job))
  }

  function applyProgress(job, patch) {
    if (!patch || typeof patch !== 'object') return
    const previous = job.progress || {}
    const totalBytes = Number(patch.totalBytes || previous.totalBytes || 0)
    const bytes = Number(patch.bytes || 0)
    const filesTotal = Number(patch.filesTotal || previous.filesTotal || 0)
    const filesDone = Number(patch.filesDone || 0)
    let percent = Number(previous.percent || 0)
    if (totalBytes > 0 && bytes > 0) percent = Math.max(percent, Math.min(99, Math.round((bytes / totalBytes) * 100)))
    else if (filesTotal > 0) percent = Math.max(percent, Math.min(99, Math.round((filesDone / filesTotal) * 100)))
    job.progress = {
      ...previous,
      ...patch,
      bytes: bytes || previous.bytes || 0,
      totalBytes,
      filesDone: filesDone || previous.filesDone || 0,
      filesTotal,
      percent,
    }
    job.status = patch.phase === 'extracting' ? 'extracting' : patch.phase === 'git' ? 'git' : 'downloading'
    schedulePersist()
  }

  async function runJob(job) {
    const controller = new AbortController()
    controllers.set(job.id, controller)
    job.status = 'resolving'
    job.startedAt = nowIso()
    job.net = 'direct'
    job.progress = { phase: 'resolving', percent: 0, bytes: 0, totalBytes: 0, filesDone: 0, filesTotal: 0 }
    void ledger.append({ kind: 'download', phase: 'start', jobId: job.id, url: job.url, mode: job.mode, dest: job.dest })
    void persistNow()
    const startedAtMs = Date.now()
    try {
      const parsed = parseGitHubUrl(job.url, { allowInsecure: Boolean(settings.baseUrls) })
      const plan = planFor(parsed, { ...job.options })
      job.mode = plan.mode
      job.title = describePlan(plan)
      job.status = 'downloading'
      job.progress = { phase: 'downloading', percent: 0, bytes: 0, totalBytes: 0, filesDone: 0, filesTotal: 0 }
      void persistNow()
      const http = createHttpClient({
        token: tokenForJob(job.id),
        timeoutMs: settings.timeoutMs,
        retries: 2,
        logger: { warn: (...args) => log('warn', ...args) },
        proxy: network,
        onProxyUse: (event) => {
          job.net = 'clash'
          void ledger.append({ ...event, kind: 'net', action: 'proxy-use', jobId: job.id, transport: 'clash' })
        },
      })
      const result = await downloadPlan(plan, {
        destDir: job.dest,
        http,
        token: tokenForJob(job.id),
        overwrite: Boolean(job.options.overwrite),
        keepGit: Boolean(job.options.keepGit),
        signal: controller.signal,
        bases: basesForRun(),
        extraHosts: settings.extraHosts,
        allowInsecure: Boolean(settings.baseUrls),
        limits: settings.limits,
        proxy: network,
        onProgress: (patch) => applyProgress(job, patch),
        logger: { warn: (...args) => log('warn', ...args) },
      })
      job.status = 'completed'
      job.finishedAt = nowIso()
      job.progress = {
        phase: 'completed',
        percent: 100,
        bytes: result.totalBytes,
        totalBytes: result.totalBytes,
        filesDone: result.fileCount,
        filesTotal: result.fileCount,
        current: '',
      }
      job.result = {
        strategy: result.strategy,
        fileCount: result.fileCount,
        totalBytes: result.totalBytes,
        destDir: result.destDir,
        manifestPath: result.manifestPath,
        files: result.files.slice(0, 30),
        truncatedFiles: result.files.length > 30,
      }
      job.error = null
      void ledger.append({
        kind: 'download',
        phase: 'end',
        jobId: job.id,
        status: 'completed',
        url: job.url,
        mode: job.mode,
        net: job.net,
        files: result.fileCount,
        bytes: result.totalBytes,
        durationMs: Date.now() - startedAtMs,
        dest: job.dest,
      })
      log('info', '[github-downloader] 完成 ' + job.id + '：' + result.fileCount + ' 个文件')
    } catch (error) {
      job.finishedAt = nowIso()
      const failedStatus = controller.signal.aborted ? 'cancelled' : 'failed'
      void ledger.append({
        kind: 'download',
        phase: 'end',
        jobId: job.id,
        status: failedStatus,
        url: job.url,
        mode: job.mode,
        net: job.net,
        durationMs: Date.now() - startedAtMs,
        error: controller.signal.aborted ? '' : errorText(error),
      })
      if (controller.signal.aborted) {
        job.status = 'cancelled'
        job.progress = { ...(job.progress || {}), phase: 'cancelled' }
        job.error = null
      } else {
        job.status = 'failed'
        job.progress = { ...(job.progress || {}), phase: 'failed' }
        job.error = { code: error?.code || 'github/error', message: errorText(error) }
        log('warn', '[github-downloader] 失败 ' + job.id + '：' + errorText(error))
      }
    } finally {
      controllers.delete(job.id)
      jobTokens.delete(job.id)
      await persistNow().catch(() => {})
      notify(job)
    }
  }

  function pump() {
    while (running < settings.concurrency) {
      const job = queue.shift()
      if (!job) return
      if (job.status !== 'queued') continue
      running += 1
      void runJob(job)
        .catch((error) => log('error', '[github-downloader] 任务异常：' + errorText(error)))
        .finally(() => {
          running -= 1
          pump()
        })
    }
  }

  async function start(spec = {}) {
    await ensureLoaded()
    const url = String(spec.url || '').trim()
    if (!url) throw new DownloadError('链接不能为空。', 'github/invalid-url')
    const parsed = parseGitHubUrl(url, { allowInsecure: Boolean(spec.allowInsecure) })
    const plan = planFor(parsed, {
      mode: spec.mode || 'auto',
      ref: spec.ref,
      path: spec.path,
      asset: spec.asset,
      extract: spec.extract,
    })
    const dest = assertDestDir(String(spec.dest || settings.dest || defaultDestDir()).trim(), '下载目录')
    await fsp.mkdir(dest, { recursive: true })
    const job = {
      id: 'ghd-' + Date.now().toString(36) + '-' + randomUUID().slice(0, 6),
      url,
      mode: plan.mode,
      title: describePlan(plan),
      dest,
      status: 'queued',
      createdAt: nowIso(),
      startedAt: null,
      finishedAt: null,
      progress: { phase: 'queued', percent: 0, bytes: 0, totalBytes: 0, filesDone: 0, filesTotal: 0 },
      options: {
        mode: spec.mode || 'auto',
        ref: spec.ref || '',
        path: spec.path || '',
        asset: spec.asset || '',
        overwrite: Boolean(spec.overwrite),
        extract: spec.extract !== false,
        keepGit: Boolean(spec.keepGit),
      },
      result: null,
      error: null,
      spec: {
        url,
        mode: spec.mode || 'auto',
        ref: spec.ref || '',
        path: spec.path || '',
        asset: spec.asset || '',
        dest,
        overwrite: Boolean(spec.overwrite),
        extract: spec.extract !== false,
        keepGit: Boolean(spec.keepGit),
      },
    }
    if (typeof spec.token === 'string' && spec.token.trim()) jobTokens.set(job.id, spec.token.trim())
    jobs.unshift(job)
    if (jobs.length > MAX_JOBS) jobs.length = MAX_JOBS
    queue.push(job)
    void persistNow()
    pump()
    return publicJob(job)
  }

  async function waitForJob(id, { timeoutMs = 30 * 60 * 1000 } = {}) {
    await ensureLoaded()
    const job = jobs.find((item) => item.id === id)
    if (!job) throw new DownloadError('找不到任务：' + id, 'github/job-not-found')
    if (FINAL_STATUSES.has(job.status)) return publicJob(job)
    return new Promise((resolve) => {
      const list = waiters.get(id) || []
      const timer = setTimeout(() => {
        const remaining = (waiters.get(id) || []).filter((item) => item !== onDone)
        if (remaining.length) waiters.set(id, remaining)
        else waiters.delete(id)
        resolve(publicJob(job))
      }, Math.max(1000, timeoutMs))
      if (timer.unref) timer.unref()
      const onDone = (view) => {
        clearTimeout(timer)
        resolve(view)
      }
      list.push(onDone)
      waiters.set(id, list)
    })
  }

  async function cancel(id) {
    await ensureLoaded()
    const job = jobs.find((item) => item.id === id)
    if (!job) throw new DownloadError('找不到任务：' + id, 'github/job-not-found')
    if (FINAL_STATUSES.has(job.status)) return publicJob(job)
    const controller = controllers.get(id)
    if (controller) {
      controller.abort()
      job.progress = { ...(job.progress || {}), phase: 'cancelling' }
      return publicJob(job)
    }
    job.status = 'cancelled'
    job.finishedAt = nowIso()
    job.progress = { ...(job.progress || {}), phase: 'cancelled', percent: 0 }
    void persistNow()
    notify(job)
    return publicJob(job)
  }

  async function retry(id) {
    await ensureLoaded()
    const job = jobs.find((item) => item.id === id)
    if (!job) throw new DownloadError('找不到任务：' + id, 'github/job-not-found')
    const spec = job.spec || { url: job.url, mode: job.mode, dest: job.dest, ...(job.options || {}) }
    return start({ ...spec, token: spec.token })
  }

  async function resolve(spec = {}) {
    await ensureLoaded()
    const url = String(spec.url || '').trim()
    if (!url) throw new DownloadError('链接不能为空。', 'github/invalid-url')
    const parsed = parseGitHubUrl(url, { allowInsecure: Boolean(spec.allowInsecure) })
    const plan = planFor(parsed, { mode: spec.mode, ref: spec.ref, path: spec.path, asset: spec.asset, extract: spec.extract })
    const result = {
      plan: { ...plan },
      description: describePlan(plan),
      repo: null,
      files: null,
      warning: null,
    }
    if (plan.mode !== 'gist' && plan.owner && plan.repo) {
      try {
        const http = createHttpClient({ token: spec.token || settings.token || envToken(), timeoutMs: 20000, retries: 1 })
        const info = await repoInfo(http, basesForRun(), plan.owner, plan.repo)
        result.repo = {
          fullName: info.full_name,
          description: info.description || '',
          private: Boolean(info.private),
          defaultBranch: info.default_branch || '',
          sizeKb: Number(info.size || 0),
          stars: Number(info.stargazers_count || 0),
          updatedAt: info.updated_at || '',
        }
        if (!plan.ref && info.default_branch) {
          plan.ref = info.default_branch
          result.plan.ref = plan.ref
          result.description = describePlan(plan)
        }
        if (plan.mode === 'release') {
          const release = await http.getJson(
            basesForRun().api + '/repos/' + encodeURIComponent(plan.owner) + '/' + encodeURIComponent(plan.repo) + (plan.ref ? '/releases/tags/' + encodeURIComponent(plan.ref) : '/releases/latest'),
          )
          result.release = {
            tag: release.tag_name || '',
            name: release.name || '',
            publishedAt: release.published_at || '',
            assets: (Array.isArray(release.assets) ? release.assets : []).map((asset) => ({ name: asset.name, size: asset.size, downloads: asset.download_count })),
          }
        }
        if (spec.listFiles) {
          const tree = await listRepoTree(http, basesForRun(), {
            owner: plan.owner,
            repo: plan.repo,
            ref: plan.ref,
            path: plan.path,
            limit: spec.limit || 200,
          })
          result.files = tree
        }
      } catch (error) {
        result.warning = errorText(error)
      }
    }
    return result
  }

  async function listFiles(spec = {}) {
    await ensureLoaded()
    const url = String(spec.url || '').trim()
    if (!url) throw new DownloadError('链接不能为空。', 'github/invalid-url')
    const parsed = parseGitHubUrl(url, { allowInsecure: Boolean(spec.allowInsecure) })
    const plan = planFor(parsed, { mode: spec.mode || 'api', ref: spec.ref, path: spec.path, asset: spec.asset })
    const http = createHttpClient({ token: spec.token || settings.token || envToken(), timeoutMs: 30000, retries: 1 })
    const tree = await listRepoTree(http, basesForRun(), {
      owner: plan.owner,
      repo: plan.repo,
      ref: spec.ref || plan.ref,
      path: spec.path !== undefined ? spec.path : plan.path,
      limit: spec.limit || 200,
    })
    return { ...tree, owner: plan.owner, repo: plan.repo }
  }

  async function activity({ limit = 50, kind = '' } = {}) {
    const size = clampInt(limit, 1, 500, 50)
    const entries = await ledger.tail(size, { kind: String(kind || '') })
    return { file: ledger.file, entries }
  }

  async function networkStatus() {
    return { ...(await network.status()), lastState: network.lastState }
  }

  async function networkEnsure() {
    const route = await network.ensure()
    const status = await network.status()
    return { ...status, ok: Boolean(route) }
  }

  async function search(spec = {}) {
    const task = String(spec.task || '').trim()
    if (!task) throw new DownloadError('task 不能为空。', 'github/invalid-task')
    const http = createHttpClient({
      token: spec.token || settings.token || envToken(),
      timeoutMs: 25000,
      retries: 1,
      proxy: network,
      onProxyUse: (event) => {
        void ledger.append({ kind: 'net', action: 'proxy-use', scope: 'search', ...event })
      },
    })
    const apiBase = (settings.baseUrls && settings.baseUrls.api) || 'https://api.github.com'
    const result = await searchSkills({
      getJson: (requestPath) => http.getJson(requestPath),
      task,
      kind: spec.kind,
      limit: spec.limit,
      apiBase,
      isRateLimit: (error) => error && error.code === 'github/rate-limit',
    })
    void ledger.append({
      kind: 'search',
      task,
      scope: result.kind,
      keywords: result.keywords,
      candidates: result.candidates.length,
    })
    return result
  }

  async function state() {
    await ensureLoaded()
    const active = jobs.filter((job) => ACTIVE_STATUSES.has(job.status)).length
    const completed = jobs.filter((job) => job.status === 'completed').length
    const recent = await ledger.tail(8)
    return {
      version: 1,
      jobs: jobs.map(publicJob),
      stats: { total: jobs.length, active, completed },
      network: {
        mode: networkSettings.mode,
        autoStart: networkSettings.autoStart,
        port: networkSettings.port || 7897,
        installed: Boolean(network.lastState.installed),
        running: Boolean(network.lastState.running),
        exe: network.lastState.exe || networkSettings.exe || '',
      },
      activity: recent,
      config: {
        dest: settings.dest || defaultDestDir(),
        hasToken: Boolean(settings.token || envToken()),
        tokenSource: settings.token ? 'config' : envToken() ? 'env' : 'none',
        saveToken: settings.saveToken,
        timeoutMs: settings.timeoutMs,
        concurrency: settings.concurrency,
        network: { ...networkSettings },
      },
      defaults: { dest: defaultDestDir(), modes: MODES.slice(), manifestName: '.github-downloader.json' },
    }
  }

  async function setConfig(patch = {}) {
    await ensureLoaded()
    if (patch.dest !== undefined) {
      const dest = assertDestDir(String(patch.dest || '').trim() || defaultDestDir(), '下载目录')
      await fsp.mkdir(dest, { recursive: true })
      settings.dest = dest
    }
    if (patch.token !== undefined) {
      settings.token = String(patch.token || '').trim()
      if (patch.saveToken !== undefined) settings.saveToken = Boolean(patch.saveToken)
      else if (settings.token) settings.saveToken = true
      if (!settings.token) settings.saveToken = false
    }
    if (patch.saveToken !== undefined && patch.token === undefined) {
      settings.saveToken = Boolean(patch.saveToken)
      if (!settings.saveToken) settings.token = ''
    }
    if (patch.concurrency !== undefined) {
      settings.concurrency = clampInt(patch.concurrency, 1, 4, settings.concurrency)
    }
    if (patch.timeoutMs !== undefined) {
      settings.timeoutMs = clampInt(patch.timeoutMs, 5000, 900000, settings.timeoutMs)
    }
    if (patch.network && typeof patch.network === 'object') {
      Object.assign(networkSettings, normalizeNetwork({ ...networkSettings, ...patch.network }))
    }
    const payload = JSON.stringify(
      {
        version: 1,
        dest: settings.dest,
        token: settings.saveToken ? settings.token : '',
        saveToken: settings.saveToken,
        concurrency: settings.concurrency,
        timeoutMs: settings.timeoutMs,
        network: { ...networkSettings },
      },
      null,
      2,
    )
    await fsp.mkdir(rootDir, { recursive: true })
    await atomicWrite(configFile, payload)
    return (await state()).config
  }

  async function clearFinished() {
    await ensureLoaded()
    const before = jobs.length
    jobs = jobs.filter((job) => ACTIVE_STATUSES.has(job.status))
    await persistNow()
    return { removed: before - jobs.length, jobs: jobs.length }
  }

  async function reveal(dest) {
    await ensureLoaded()
    const target = assertDestDir(String(dest || settings.dest || defaultDestDir()).trim(), '下载目录')
    await fsp.mkdir(target, { recursive: true })
    const command = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open'
    const child = spawn(command, [target], { detached: true, stdio: 'ignore', windowsHide: true })
    child.unref()
    return { dest: target }
  }

  async function shutdown() {
    for (const controller of controllers.values()) controller.abort()
    if (persistTimer) clearTimeout(persistTimer)
    await persistNow().catch(() => {})
    await ledger.flush().catch(() => {})
  }

  return {
    rootDir,
    start,
    waitForJob,
    cancel,
    retry,
    resolve,
    listFiles,
    state,
    activity,
    networkStatus,
    networkEnsure,
    search,
    setConfig,
    clearFinished,
    reveal,
    shutdown,
    ensureLoaded,
    ledgerFile: ledger.file,
    get defaultDest() {
      return defaultDestDir()
    },
  }
}
