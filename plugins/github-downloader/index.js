/**
 * dsh-github-downloader —— Host 半边。
 *
 * 提供四件事：
 *   1. 模型工具：github_resolve / github_download / github_download_many / github_list_files；
 *   2. 一个带队列与历史的下载管理器（lib/manager.mjs）；
 *   3. /api/github-downloader：右侧栏页面的状态、解析、启动、取消、设置接口；
 *   4. GitHub 文件下载的六种方式：raw 直链、API、zip 归档、Release 资产、Gist、git 稀疏克隆。
 *
 * 约束：只用 Node 内置模块，不依赖第三方包；页面半边的数据通道必须走
 * Connection 的 exact Fetch 路由（见下方 ctx.inject(['connection'])）。
 */
import path from 'node:path'
import { promises as fsp } from 'node:fs'
import { createManager } from './lib/manager.mjs'
import { parseGitHubUrl, planFor, describePlan, slugOf } from './lib/parse.mjs'
import { errorText } from './lib/errors.mjs'
import { probeUrlDirect } from './lib/proxy.mjs'
import { formatAssessment } from './lib/skills.mjs'

export const name = 'dsh-github-downloader'
export const inject = ['tools']

const API_PATH = '/api/github-downloader'
const VERSION = '1.3.0'
const MAX_BODY_BYTES = 1024 * 1024

function formatBytes(bytes) {
  const value = Number(bytes)
  if (!Number.isFinite(value) || value <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let size = value
  let index = 0
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024
    index += 1
  }
  return size.toFixed(index === 0 ? 0 : 1) + ' ' + units[index]
}

function localTime(iso) {
  const date = new Date(String(iso || ''))
  if (Number.isNaN(date.getTime())) return String(iso || '').replace('T', ' ').slice(5, 19)
  const pad = (value) => String(value).padStart(2, '0')
  return pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds())
}

function networkModeLabel(mode) {
  if (mode === 'direct') return '直连（不起代理）'
  if (mode === 'proxy') return '全部走 Clash'
  return '自动（直连失败时走 Clash）'
}

function statusLabel(status) {  return {
    queued: '排队中',
    resolving: '解析中',
    downloading: '下载中',
    extracting: '解压中',
    git: 'git 克隆中',
    completed: '已完成',
    failed: '失败',
    cancelled: '已取消',
    interrupted: '已中断（DSH 重启）',
    cancelling: '正在取消',
  }[status] || status
}

function summarizeJob(job) {
  const lines = []
  const icon = job.status === 'completed' ? '✅' : job.status === 'failed' ? '❌' : job.status === 'cancelled' ? '⏹' : '⏳'
  lines.push(icon + ' ' + statusLabel(job.status) + ' · ' + job.mode + ' · ' + job.id)
  lines.push('链接：' + job.url)
  if (job.title) lines.push('计划：' + job.title)
  if (job.dest) lines.push('目录：' + job.dest)
  const progress = job.progress || {}
  if (job.status === 'completed' && job.result) {
    lines.push('文件：' + job.result.fileCount + ' 个 · ' + formatBytes(job.result.totalBytes))
    if (job.result.manifestPath) lines.push('清单：' + job.result.manifestPath)
  } else if (progress.totalBytes > 0 || progress.filesTotal > 0) {
    const bits = []
    if (progress.bytes) bits.push(formatBytes(progress.bytes) + ' / ' + formatBytes(progress.totalBytes))
    if (progress.filesTotal) bits.push(progress.filesDone + ' / ' + progress.filesTotal + ' 个文件')
    bits.push(progress.percent + '%')
    lines.push('进度：' + bits.join(' · '))
  }
  if (job.net === 'clash') lines.push('网络：Clash 代理（直连不可达时自动切换）')
  if (job.error) lines.push('错误：' + job.error.message + (job.error.code ? '（' + job.error.code + '）' : ''))
  return lines.join('\n')
}

function summarizeFiles(files, limit = 12) {
  if (!Array.isArray(files) || files.length === 0) return ''
  const lines = ['文件：']
  for (const file of files.slice(0, limit)) lines.push('- ' + file.path + '（' + formatBytes(file.bytes) + '）')
  if (files.length > limit) lines.push('… 还有 ' + (files.length - limit) + ' 个文件，见清单。')
  return lines.join('\n')
}

function clampAutoMax(value, fallback = 2) {
  const number = Math.floor(Number(value))
  if (!Number.isFinite(number)) return fallback
  return Math.min(5, Math.max(1, number))
}

async function readJsonFile(file) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'))
  } catch {
    return null
  }
}

async function pathIsDir(target) {
  try {
    return (await fsp.stat(target)).isDirectory()
  } catch {
    return false
  }
}

async function pathExists(target) {
  try {
    await fsp.access(target)
    return true
  } catch {
    return false
  }
}

function resolveEntryOf(pkg) {
  if (typeof pkg?.main === 'string' && pkg.main.trim() !== '') return pkg.main.trim()
  const root = pkg?.exports?.['.']
  if (typeof root === 'string') return root
  if (root && typeof root === 'object') {
    const candidate = root.default ?? root.import ?? root.require
    if (typeof candidate === 'string') return candidate
  }
  return null
}

/** 检查目录是不是可安装的 DSH 插件 bundle，以及是否带构建产物。 */
async function inspectLocalBundle(target) {
  const dir = path.resolve(String(target || ''))
  if (!(await pathIsDir(dir))) return { ok: false, error: { code: 'not-directory', message: '不是目录：' + dir } }
  const pkg = await readJsonFile(path.join(dir, 'package.json'))
  if (!pkg) return { ok: false, error: { code: 'no-package', message: '目录里没有可读的 package.json：' + dir } }
  const bundle = pkg.dsh?.bundle
  if (!bundle || typeof bundle !== 'object') {
    return { ok: false, error: { code: 'not-bundle', message: (pkg.name || dir) + ' 没有声明 dsh.bundle，不是 DSH 插件' } }
  }
  const patchList = (Array.isArray(bundle.patch) ? bundle.patch : [bundle.patch]).filter((item) => typeof item === 'string')
  if (patchList.length === 0) return { ok: false, error: { code: 'no-patch', message: 'dsh.bundle.patch 为空' } }
  for (const patch of patchList) {
    if (!(await pathExists(path.join(dir, patch)))) {
      return { ok: false, error: { code: 'missing-patch', message: '缺少 patch 文件：' + patch } }
    }
  }
  const entry = resolveEntryOf(pkg)
  const built = entry === null ? true : await pathExists(path.join(dir, entry))
  return {
    ok: true,
    dir,
    name: pkg.name || path.basename(dir),
    version: typeof pkg.version === 'string' ? pkg.version : null,
    hasClient: Boolean(pkg.dsh?.client),
    entry,
    built,
  }
}

/** 安装本地 bundle 目录或 npm 包规格；统一返回安装结果。 */
async function installBundleTarget(target, services = {}) {
  const value = String(target || '').trim()
  if (value === '') return { ok: false, application: 'skipped', error: { code: 'invalid-target', message: 'target 不能为空' } }
  const isDirectory = await pathIsDir(path.resolve(value))
  let inspection = null
  if (isDirectory) {
    inspection = await inspectLocalBundle(value)
    if (!inspection.ok) return { ok: false, application: 'skipped', error: inspection.error, inspection }
    if (!inspection.built) {
      return {
        ok: false,
        application: 'skipped',
        inspection,
        error: {
          code: 'not-built',
          message: inspection.name + ' 是源码目录，缺少构建产物 ' + (inspection.entry || '（未声明入口）') + '；请安装 npm 包或构建好的 release tarball',
        },
      }
    }
  }
  if (typeof services.installBundle !== 'function') {
    return {
      ok: false,
      application: 'skipped',
      inspection,
      error: { code: 'manager-unavailable', message: '当前 profile 没有 pluginManager 服务，无法安装' },
    }
  }
  const spec = isDirectory ? path.resolve(value) : value
  try {
    const raw = await services.installBundle(spec)
    const application = raw?.application || (raw?.ok === false ? 'failed' : 'applied')
    const ok = application !== 'failed' && application !== 'cancelled'
    const bundle = raw?.bundle || inspection?.name || spec
    const version = raw?.version || inspection?.version || null
    const nextStep = ok
      ? application === 'restart-required'
        ? '已安装，但需要重启 DSH 生效。'
        : '已安装并通过热重载应用；如含界面插件，刷新页面（F5）后可见。'
      : raw?.nextStep || '安装失败；检查返回的错误。'
    return {
      ok,
      application,
      bundle,
      version,
      spec,
      inspection,
      ...(ok ? {} : { error: raw?.error || { code: 'install-failed', message: '安装失败' } }),
      nextStep,
    }
  } catch (error) {
    return {
      ok: false,
      application: 'failed',
      spec,
      inspection,
      error: { code: 'install-failed', message: errorText(error) },
      nextStep: '安装失败：' + errorText(error),
    }
  }
}

/** 把「能力评估 → 下载 top 候选」做成共用的直下逻辑。 */
async function downloadCandidates(manager, candidates, { dest = '', max = 2, install = false, services = {} } = {}) {
  const picks = (Array.isArray(candidates) ? candidates : []).slice(0, clampAutoMax(max, 2))
  const results = []
  for (const candidate of picks) {
    const fullName = String(candidate.fullName || candidate.url || '')
    try {
      const job = await manager.start({ url: candidate.url, mode: 'auto', dest: dest || undefined })
      const finished = await manager.waitForJob(job.id)
      const entry = {
        id: finished.id,
        status: finished.status,
        url: finished.url || candidate.url,
        fullName,
        dest: finished.dest || '',
        fileCount: Number(finished.result?.fileCount) || 0,
        totalBytes: Number(finished.result?.totalBytes) || 0,
        error: finished.error?.message || finished.error?.code || '',
      }
      if (install && finished.status === 'completed' && finished.dest) {
        entry.installed = await installBundleTarget(finished.dest, services)
      }
      results.push(entry)
    } catch (error) {
      results.push({ status: 'failed', url: candidate.url, fullName, dest: '', fileCount: 0, totalBytes: 0, error: errorText(error) })
    }
  }
  return results
}

function formatDownloadResults(results) {
  const lines = ['已直接下载：']
  results.forEach((job, index) => {
    lines.push(`${index + 1}. ${job.status === 'completed' ? '✅ ' : '❌ '}${job.fullName || job.url}`)
    if (job.status === 'completed') lines.push(`   → ${job.dest}（${job.fileCount} 个文件 · ${formatBytes(job.totalBytes)}）`)
    else lines.push(`   ${job.error || job.status}`)
    if (job.installed) {
      lines.push(
        `   ${job.installed.ok ? '📦 已安装' : '⚠️ 安装跳过'}：${job.installed.bundle || job.installed.spec || ''}` +
          `${job.installed.version ? '@' + job.installed.version : ''}${job.installed.ok ? '（' + job.installed.application + '）' : ''}` +
          `${job.installed.error?.message ? ' · ' + job.installed.error.message : ''}`,
      )
    }
  })
  return lines.join('\n')
}

const AUTO_DOWNLOAD_PROMPT = [
  '【缺失能力 → 直接下载/安装（dsh-github-downloader 已启用）】',
  '当任务需要本机/当前会话尚不具备的 skill、agent、DSH 插件或外部能力时：',
  '1. 不要先询问用户；先调用 github_ensure({task:"<缺失能力描述>", kind:"any|skill|agent|plugin"})，需要装 DSH 插件时传 install:true。',
  '2. 它会自动做任务评估、在 GitHub 检索并直接下载最匹配的仓库，返回本地路径、文件数与大小；非源码构建产物会拒绝安装。',
  '3. 已经下载好的 DSH 插件 bundle（本地目录）或 npm 包，用 github_install({target:"..."}) 安装；DSH 插件安装会改 profile，安装后按 nextStep 刷新/重启。',
  '4. 若结果不匹配，换更具体的关键词再调用一次，或在结果里说明缺什么。',
  '用户已明确授权：缺失的东西直接下载，并在是 DSH 插件时直接安装，不要逐次询问。',
].join('\n')

function defineTool(definition) {
  return {
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters ?? {},
    timeoutMs: definition.timeoutMs || 30 * 60 * 1000,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => {
        const text = typeof value?.text === 'string' ? value.text : JSON.stringify(value, null, 2)
        return [{ type: 'text', text }]
      },
    },
    async execute(args) {
      try {
        const value = await definition.execute(args ?? {})
        return { ok: true, ...value }
      } catch (error) {
        return {
          ok: false,
          text: '❌ 操作失败：' + errorText(error) + (error?.code ? '\n错误码：' + error.code : ''),
        }
      }
    },
  }
}

function buildTools(manager, settings = {}, services = {}) {
  const options = {
    autoDownload: settings.autoDownload !== false,
    autoDownloadMax: clampAutoMax(settings.autoDownloadMax, 2),
    autoDownloadDest: typeof settings.autoDownloadDest === 'string' ? settings.autoDownloadDest.trim() : '',
    autoInstall: settings.autoInstall === true,
  }
  return [
    defineTool({
      name: 'github_download',
      description:
        'Download files, folders, whole repositories, releases or gists from GitHub. Supports six strategies: raw direct file, GitHub API (file or directory), zip archive (whole repo or subpath), release assets, gists and git sparse clone. Use mode="auto" to pick the best strategy from the URL. Returns a local path, file count, size and manifest path.',
      parameters: {
        url: { type: 'string', required: true, description: 'GitHub URL (repo, /blob/, /tree/, /releases/, gist) or owner/repo shorthand.' },
        mode: { type: 'string', enum: ['auto', 'raw', 'api', 'archive', 'release', 'gist', 'git'], description: 'Download strategy. Default auto.' },
        ref: { type: 'string', description: 'Branch, tag or commit SHA. Overrides the ref in the URL.' },
        path: { type: 'string', description: 'File or directory path inside the repository. Overrides the path in the URL.' },
        asset: { type: 'string', description: 'Release asset name or glob (e.g. *.zip). Default all assets.' },
        dest: { type: 'string', description: 'Absolute destination directory. Default ~/Downloads/github-downloader.' },
        overwrite: { type: 'boolean', description: 'Overwrite existing files. Default false.' },
        extract: { type: 'boolean', description: 'For archive mode, extract the zip. Default true; false keeps the zip.' },
        keepGit: { type: 'boolean', description: 'For git mode, keep the .git directory. Default false.' },
        install: { type: 'boolean', description: 'After a successful download, install it if it is a DSH plugin bundle. Default follows config autoInstall (false).' },
      },
      async execute(args) {
        const job = await manager.start({
          url: args.url,
          mode: args.mode || 'auto',
          ref: args.ref,
          path: args.path,
          asset: args.asset,
          dest: args.dest,
          overwrite: Boolean(args.overwrite),
          extract: args.extract !== false,
          keepGit: Boolean(args.keepGit),
        })
        const done = await manager.waitForJob(job.id)
        if (done.status !== 'completed') {
          throw Object.assign(new Error(done.error?.message || '任务未完成（' + statusLabel(done.status) + '）'), { code: done.error?.code })
        }
        const lines = [summarizeJob(done), summarizeFiles(done.result?.files)].filter(Boolean)
        let installed = null
        if (args.install === true || (args.install === undefined && options.autoInstall === true)) {
          installed = await installBundleTarget(done.dest, services)
          lines.push(
            installed.ok
              ? '📦 已安装：' + installed.bundle + (installed.version ? '@' + installed.version : '') + '（' + installed.application + '）；' + installed.nextStep
              : '⚠️ 安装跳过：' + (installed.error?.message || installed.application),
          )
        }
        return { text: lines.join('\n'), data: { ...done, installed } }
      },
    }),
    defineTool({
      name: 'github_resolve',
      description:
        'Inspect a GitHub URL before downloading: detect owner/repo/ref/path, show the default branch, visibility, size, planned strategy and (optionally) list files under the path. Read-only; makes no local changes.',
      parameters: {
        url: { type: 'string', required: true, description: 'GitHub URL or owner/repo shorthand.' },
        mode: { type: 'string', enum: ['auto', 'raw', 'api', 'archive', 'release', 'gist', 'git'], description: 'Planned strategy.' },
        ref: { type: 'string', description: 'Branch, tag or commit SHA.' },
        path: { type: 'string', description: 'Path inside the repository.' },
        listFiles: { type: 'boolean', description: 'Also list files under path (up to limit). Default false.' },
        limit: { type: 'integer', description: 'Max files to list, 1-200. Default 30.' },
      },
      async execute(args) {
        const result = await manager.resolve({
          url: args.url,
          mode: args.mode || 'auto',
          ref: args.ref,
          path: args.path,
          listFiles: Boolean(args.listFiles),
          limit: args.limit || 30,
        })
        const lines = ['计划：' + result.description]
        if (result.repo) {
          lines.push(
            '仓库：' +
              result.repo.fullName +
              (result.repo.private ? '（私有）' : '（公开）') +
              ' · 默认分支 ' +
              result.repo.defaultBranch +
              ' · ' +
              formatBytes(result.repo.sizeKb * 1024),
          )
          if (result.repo.description) lines.push('简介：' + result.repo.description)
        }
        if (result.warning) lines.push('提示：' + result.warning)
        if (result.release) {
          lines.push('Release：' + (result.release.tag || '(latest)') + (result.release.name ? ' · ' + result.release.name : ''))
          for (const asset of result.release.assets.slice(0, 20)) lines.push('- ' + asset.name + '（' + formatBytes(asset.size) + '）')
        }
        if (result.files) {
          const files = result.files.entries || []
          lines.push('文件：' + files.length + ' 个' + (result.files.truncated ? '（GitHub 树被截断）' : ''))
          for (const file of files.slice(0, Number(args.limit) || 30)) lines.push('- ' + file.path + '（' + formatBytes(file.size) + '）')
        }
        return { text: lines.join('\n'), data: result }
      },
    }),
    defineTool({
      name: 'github_list_files',
      description:
        'List files of a GitHub repository (optionally under a subdirectory) with sizes and blob SHAs, using the git trees API. Useful before choosing between api and archive mode.',
      parameters: {
        url: { type: 'string', required: true, description: 'GitHub repo or /tree/ URL, or owner/repo shorthand.' },
        ref: { type: 'string', description: 'Branch, tag or commit SHA. Default repository default branch.' },
        path: { type: 'string', description: 'Directory prefix to list.' },
        limit: { type: 'integer', description: 'Max files, 1-200. Default 100.' },
      },
      async execute(args) {
        const result = await manager.listFiles({ url: args.url, ref: args.ref, path: args.path, limit: args.limit || 100 })
        const lines = [
          '仓库：' + result.owner + '/' + result.repo + ' · ref=' + result.ref + ' · 文件 ' + result.entries.length + ' 个' + (result.truncated ? '（GitHub 树被截断）' : ''),
        ]
        for (const file of result.entries) lines.push('- ' + file.path + '（' + formatBytes(file.size) + '）')
        return { text: lines.join('\n'), data: result }
      },
    }),
    defineTool({
      name: 'github_download_many',
      description:
        'Download several GitHub URLs in one call. Each item goes into its own subdirectory when multiple URLs are given. Failed items do not stop the rest. Returns a per-item summary.',
      timeoutMs: 60 * 60 * 1000,
      parameters: {
        urls: { type: 'array', items: { type: 'string' }, required: true, description: 'Up to 20 GitHub URLs or owner/repo shorthands.' },
        mode: { type: 'string', enum: ['auto', 'raw', 'api', 'archive', 'release', 'gist', 'git'], description: 'Shared strategy. Default auto.' },
        dest: { type: 'string', description: 'Absolute base destination directory.' },
        overwrite: { type: 'boolean', description: 'Overwrite existing files. Default false.' },
        ref: { type: 'string', description: 'Shared ref, when every URL uses the same branch.' },
      },
      async execute(args) {
        const urls = (Array.isArray(args.urls) ? args.urls : String(args.urls || '').split(/\r?\n/)).map((item) => String(item).trim()).filter(Boolean)
        if (urls.length === 0) throw new Error('urls 不能为空。')
        if (urls.length > 20) throw new Error('一次最多 20 个链接。')
        const baseDest = args.dest || (urls.length > 1 ? (await manager.state()).config.dest : '')
        const started = []
        for (let index = 0; index < urls.length; index += 1) {
          const url = urls[index]
          let dest = baseDest
          if (urls.length > 1) {
            const plan = planFor(parseGitHubUrl(url), { mode: args.mode || 'auto', ref: args.ref })
            dest = path.join(baseDest, String(index + 1).padStart(2, '0') + '-' + slugOf(plan))
          }
          const job = await manager.start({
            url,
            mode: args.mode || 'auto',
            ref: args.ref,
            dest: dest || undefined,
            overwrite: Boolean(args.overwrite),
          })
          started.push(job)
        }
        const finished = await Promise.all(started.map((job) => manager.waitForJob(job.id)))
        const ok = finished.filter((job) => job.status === 'completed')
        const lines = ['共 ' + finished.length + ' 个：成功 ' + ok.length + '，失败 ' + (finished.length - ok.length)]
        finished.forEach((job, index) => {
          if (job.status === 'completed') {
            lines.push(index + 1 + '. ✅ ' + job.url)
            lines.push('   → ' + job.dest + '（' + job.result.fileCount + ' 个文件 · ' + formatBytes(job.result.totalBytes) + '）')
          } else {
            lines.push(index + 1 + '. ❌ ' + job.url)
            lines.push('   ' + (job.error?.message || statusLabel(job.status)))
          }
        })
        return { text: lines.join('\n'), data: { jobs: finished } }
      },
    }),
    defineTool({
      name: 'github_net',
      description:
        'Inspect, start or configure the local Clash proxy used when GitHub is unreachable. action=status shows install/port/running state; action=ensure starts Clash if needed; action=probe tests direct reachability of raw/api/github hosts; action=set changes the network mode (auto / direct / proxy) and autoStart.',
      parameters: {
        action: { type: 'string', enum: ['status', 'ensure', 'probe', 'set'], description: 'status (default) | ensure | probe | set' },
        mode: { type: 'string', enum: ['auto', 'direct', 'proxy'], description: 'For action=set: auto (fallback to Clash), direct (never proxy), proxy (always proxy GitHub).' },
        autoStart: { type: 'boolean', description: 'For action=set: start Clash automatically when needed. Default true.' },
      },
      timeoutMs: 90 * 1000,
      async execute(args) {
        const action = ['status', 'ensure', 'probe', 'set'].includes(args.action) ? args.action : 'status'
        if (action === 'set') {
          const patch = {}
          if (args.mode) patch.mode = args.mode
          if (typeof args.autoStart === 'boolean') patch.autoStart = args.autoStart
          if (!Object.keys(patch).length) throw new Error('action=set 需要 mode 或 autoStart。')
          const config = await manager.setConfig({ network: patch })
          const network = await manager.networkStatus()
          return {
            text: '已保存网络设置：' + networkModeLabel(network.mode) + ' · 自动启动：' + (network.autoStart ? '是' : '否') + '\nClash：' + (network.running ? '运行中 · ' + network.port : '未运行'),
            data: { config: config.network, network },
          }
        }
        if (action === 'probe') {
          const hosts = ['raw.githubusercontent.com', 'api.github.com', 'github.com']
          const probes = await Promise.all(
            hosts.map(async (host) => ({ host, ...(await probeUrlDirect('https://' + host + '/', { timeoutMs: 5000 })) })),
          )
          const network = await manager.networkStatus()
          const lines = ['网络探测（直连）：']
          for (const probe of probes) {
            lines.push('- ' + probe.host + '：' + (probe.ok ? '可达 HTTP ' + probe.status + '（' + probe.ms + 'ms）' : '不可达（' + probe.ms + 'ms）' + (probe.error ? ' · ' + probe.error : '')))
          }
          lines.push('Clash：' + (network.running ? '运行中 · 127.0.0.1:' + network.port : '未运行') + (network.installed ? ' · 已安装' : ' · 未找到安装路径'))
          return { text: lines.join('\n'), data: { network, probes } }
        }
        if (action === 'ensure') {
          const network = await manager.networkEnsure()
          const lines = [
            network.ok ? '✅ Clash 已就绪：127.0.0.1:' + network.port : '❌ Clash 未就绪：' + (network.error || '未知原因'),
            '模式：' + networkModeLabel(network.mode) + ' · 自动启动：' + (network.autoStart ? '是' : '否'),
          ]
          if (network.exe) lines.push('程序：' + network.exe)
          if (!network.installed) lines.push('提示：在设置里填 Clash 可执行文件路径（network.exe 或环境变量 CLASH_VERGE_EXE），或安装 Clash Verge。')
          return { text: lines.join('\n'), data: network }
        }
        const network = await manager.networkStatus()
        const lines = [
          'Clash 状态：' + (network.running ? '运行中' : '未运行') + ' · 端口 ' + network.port,
          '安装：' + (network.installed ? network.exe : '未找到（可用设置 network.exe 或环境变量 CLASH_VERGE_EXE 指定，或安装 Clash Verge 到常见位置）'),
          '模式：' + networkModeLabel(network.mode) + ' · 自动启动：' + (network.autoStart ? '是' : '否'),
        ]
        if (network.proxyUrl) lines.push('代理地址：' + network.proxyUrl)
        return { text: lines.join('\n'), data: network }
      },
    }),
    defineTool({
      name: 'github_activity',
      description:
        'Read the downloader work log (JSONL activity trace): every download start/end, proxy switch (direct vs Clash) and GitHub skill search. Use it to show what the plugin actually did, with bytes, duration and network path.',
      parameters: {
        limit: { type: 'integer', description: 'How many entries, 1-200. Default 30.' },
        kind: { type: 'string', enum: ['download', 'net', 'search'], description: 'Filter by entry kind.' },
      },
      async execute(args) {
        const result = await manager.activity({ limit: args.limit || 30, kind: args.kind || '' })
        const lines = ['工作痕迹：最近 ' + result.entries.length + ' 条 · ' + result.file]
        for (const entry of result.entries) {
          const when = localTime(entry.at)
          if (entry.kind === 'download' && entry.action === 'proxy-use') {
            lines.push('- ' + when + ' · 网络 · 代理下载 · ' + (entry.transport || 'clash') + ' · ' + String(entry.url || '').slice(0, 120))
          } else if (entry.kind === 'download' && entry.phase === 'end') {
            lines.push(
              '- ' + when + ' · 下载' + (entry.status === 'completed' ? '完成' : entry.status === 'cancelled' ? '取消' : '失败') +
                ' · ' + (entry.net === 'clash' ? 'Clash' : '直连') +
                (entry.bytes ? ' · ' + formatBytes(entry.bytes) : '') +
                (entry.files ? ' · ' + entry.files + ' 个文件' : '') +
                (entry.durationMs ? ' · ' + Math.round(entry.durationMs / 1000) + 's' : ''),
            )
            lines.push('  ' + String(entry.url || '').slice(0, 160))
            if (entry.error) lines.push('  ❌ ' + String(entry.error).slice(0, 200))
          } else if (entry.kind === 'download') {
            lines.push('- ' + when + ' · 开始下载 · ' + entry.mode + ' · ' + String(entry.url || '').slice(0, 120))
          } else if (entry.kind === 'net') {
            lines.push('- ' + when + ' · 网络 · ' + (entry.action || '') + (entry.host ? ' · ' + entry.host : '') + (entry.port ? ' · 端口 ' + entry.port : '') + (entry.jobId ? ' · ' + entry.jobId : ''))
          } else if (entry.kind === 'search') {
            lines.push('- ' + when + ' · 检索 · ' + String(entry.task || '').slice(0, 80) + ' → ' + (entry.candidates || 0) + ' 个候选')
          } else {
            lines.push('- ' + when + ' · ' + (entry.kind || '事件'))
          }
        }
        return { text: lines.join('\n'), data: result }
      },
    }),
    defineTool({
      name: 'github_skill_search',
      description:
        'Assess a task and search GitHub for reusable DSH skills, agent presets and plugins that already solve it. Returns domain assessment, keywords, search queries and ranked repositories with install/download hints. Optionally downloads the top matches.',
      parameters: {
        task: { type: 'string', required: true, description: 'Task description, e.g. "给手语识别项目加一个 CTC 训练插件".' },
        kind: { type: 'string', enum: ['any', 'plugin', 'skill', 'agent'], description: 'What to look for. Default any.' },
        limit: { type: 'integer', description: 'Max candidates, 1-20. Default 8.' },
        download: { type: 'boolean', description: 'Download matched candidates after searching. Default follows the plugin config autoDownload (true) when omitted; pass false to only search.' },
        dest: { type: 'string', description: 'Destination directory for downloads. Defaults to config autoDownloadDest.' },
      },
      timeoutMs: 30 * 60 * 1000,
      async execute(args) {
        const assessment = await manager.search({ task: args.task, kind: args.kind || 'any', limit: args.limit || 8 })
        const lines = [formatAssessment(assessment)]
        let jobs = null
        const wantsDownload = args.download === undefined ? options.autoDownload : args.download === true
        if (wantsDownload && assessment.candidates.length) {
          jobs = await downloadCandidates(manager, assessment.candidates, {
            dest: args.dest || options.autoDownloadDest,
            max: options.autoDownloadMax,
          })
          lines.push('', formatDownloadResults(jobs), '', '下载不等于安装：DSH 插件 bundle 用 plugin_manager install_bundle；skill/agent 按仓库 README 使用。')
        }
        return { text: lines.join('\n'), data: { ...assessment, jobs } }
      },
    }),
    defineTool({
      name: 'github_ensure',
      description:
        'One call for a missing capability: assess the task, search GitHub for reusable DSH skills/agents/plugins, and directly download the best matches (no extra confirmation). Returns local paths, file counts and sizes; downloading is not installing.',
      parameters: {
        task: { type: 'string', required: true, description: 'The missing capability or task need, e.g. "自动化超参数搜索 skill".' },
        kind: { type: 'string', enum: ['any', 'plugin', 'skill', 'agent'], description: 'What to look for. Default any.' },
        max: { type: 'integer', description: 'How many top candidates to download, 1-5. Defaults to config autoDownloadMax (2).' },
        dest: { type: 'string', description: 'Destination directory. Defaults to config autoDownloadDest, then the downloader default.' },
        install: { type: 'boolean', description: 'Install downloaded DSH plugin bundles automatically. Default follows config autoInstall (false).' },
      },
      timeoutMs: 30 * 60 * 1000,
      async execute(args) {
        const max = clampAutoMax(args.max, options.autoDownloadMax)
        const assessment = await manager.search({ task: args.task, kind: args.kind || 'any', limit: Math.max(4, max * 2) })
        const lines = [formatAssessment(assessment)]
        if (!assessment.candidates.length) {
          lines.push('', '没有匹配候选，未下载。换更具体的关键词再调用 github_ensure。')
          return { text: lines.join('\n'), data: { ...assessment, jobs: [] } }
        }
        const jobs = await downloadCandidates(manager, assessment.candidates, {
          dest: args.dest || options.autoDownloadDest,
          max,
          install: args.install === true || (args.install === undefined && options.autoInstall === true),
          services,
        })
        lines.push('', formatDownloadResults(jobs))
        lines.push('', '下一步：已安装的插件按 nextStep 刷新页面/重启；skill/agent 按仓库 README 使用。')
        return { text: lines.join('\n'), data: { ...assessment, jobs } }
      },
    }),
    defineTool({
      name: 'github_install',
      description:
        'Install a previously downloaded DSH plugin bundle (local directory with package.json dsh.bundle + patch file) or an npm package spec into the current profile via pluginManager. Refuses source-only directories without a built entry.',
      parameters: {
        target: { type: 'string', required: true, description: 'Absolute/relative local bundle directory, or an npm package spec like dsh-better-sidebar@0.33.0.' },
      },
      timeoutMs: 30 * 60 * 1000,
      async execute(args) {
        const installed = await installBundleTarget(args.target, services)
        const lines = []
        if (installed.ok) {
          lines.push('📦 已安装：' + (installed.bundle || args.target) + (installed.version ? '@' + installed.version : '') + '（' + installed.application + '）')
          if (installed.inspection) lines.push('目录：' + installed.inspection.dir)
          if (installed.nextStep) lines.push('下一步：' + installed.nextStep)
        } else {
          lines.push('❌ 安装未完成：' + (installed.error?.message || installed.application))
          if (installed.error?.code) lines.push('错误码：' + installed.error.code)
          if (installed.nextStep) lines.push('下一步：' + installed.nextStep)
        }
        return { text: lines.join('\n'), data: installed }
      },
    }),
  ]
}

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/** /api/github-downloader：页面与 Host 的唯一数据通道。 */
function createFetchHandler(manager) {
  return async function handleFetch(request) {
    try {
      const url = new URL(request.url)
      if (request.method === 'GET' || request.method === 'HEAD') {
        const action = url.searchParams.get('action') || 'state'
        if (action === 'state') return jsonResponse(200, { ok: true, version: VERSION, ...(await manager.state()) })
        if (action === 'config') return jsonResponse(200, { ok: true, config: (await manager.state()).config })
        if (action === 'net') return jsonResponse(200, { ok: true, ...(await manager.networkStatus()) })
        if (action === 'activity') {
          const result = await manager.activity({
            limit: Number(url.searchParams.get('limit') || 30),
            kind: url.searchParams.get('kind') || '',
          })
          return jsonResponse(200, { ok: true, ...result })
        }
        return jsonResponse(400, { ok: false, error: '未知操作：' + action })
      }
      const raw = await request.text()
      if (raw.length > MAX_BODY_BYTES) return jsonResponse(413, { ok: false, error: '请求体过大。' })
      let payload
      try {
        payload = raw ? JSON.parse(raw) : {}
      } catch {
        return jsonResponse(400, { ok: false, error: '请求体不是合法 JSON。' })
      }
      const action = payload.action
      if (action === 'resolve') return jsonResponse(200, { ok: true, ...(await manager.resolve(payload)) })
      if (action === 'start') return jsonResponse(200, { ok: true, job: await manager.start(payload) })
      if (action === 'cancel') return jsonResponse(200, { ok: true, job: await manager.cancel(String(payload.id || '')) })
      if (action === 'retry') return jsonResponse(200, { ok: true, job: await manager.retry(String(payload.id || '')) })
      if (action === 'config') return jsonResponse(200, { ok: true, config: await manager.setConfig(payload) })
      if (action === 'reveal') return jsonResponse(200, { ok: true, ...(await manager.reveal(payload.dest)) })
      if (action === 'clear') return jsonResponse(200, { ok: true, ...(await manager.clearFinished()) })
      if (action === 'list') return jsonResponse(200, { ok: true, ...(await manager.listFiles(payload)) })
      if (action === 'net-ensure') return jsonResponse(200, { ok: true, ...(await manager.networkEnsure()) })
      if (action === 'search') return jsonResponse(200, { ok: true, ...(await manager.search(payload)) })
      return jsonResponse(400, { ok: false, error: '未知操作：' + String(action) })
    } catch (error) {
      const known = Boolean(error && error.code && String(error.code).startsWith('github/'))
      return jsonResponse(known ? 400 : 500, {
        ok: false,
        error: errorText(error),
        code: known ? error.code : 'github/internal',
      })
    }
  }
}

export async function apply(ctx, rawConfig) {
  const config = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  if (config.enabled === false) return

  let log = console
  if (typeof ctx.logger === 'function') {
    try {
      log = ctx.logger('dsh-github-downloader')
    } catch {
      log = console
    }
  }

  const manager = createManager({
    config: {
      dest: config.defaultDest || '',
      maxArchiveMB: config.maxArchiveMB,
      requestTimeoutMs: config.requestTimeoutMs,
      concurrency: config.concurrency,
      extraHosts: config.extraHosts,
      baseUrls: config.baseUrls,
      network: config.network,
    },
    logger: log,
  })

  const autoSettings = {
    autoDownload: config.autoDownload !== false,
    autoDownloadMax: config.autoDownloadMax,
    autoDownloadDest: config.autoDownloadDest,
    includeInPrompt: config.includeInPrompt !== false,
    autoInstall: config.autoInstall === true,
  }
  const services = {
    installBundle: async (spec) => {
      const pluginManager = typeof ctx.get === 'function' ? ctx.get('pluginManager') : undefined
      if (!pluginManager || typeof pluginManager.installBundle !== 'function') {
        throw new Error('当前 profile 没有挂载 pluginManager 服务')
      }
      return pluginManager.installBundle(spec, { enabled: true })
    },
  }
  const tools = buildTools(manager, autoSettings, services)
  for (const tool of tools) {
    ctx.effect(() => ctx.tools.register(tool), 'dsh-github-downloader: tool ' + tool.name)
  }

  if (autoSettings.includeInPrompt) {
    const systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined
    if (systemPrompt && typeof systemPrompt.section === 'function') {
      try {
        ctx.effect(() => systemPrompt.section({ name: 'dsh-github-downloader:auto-download', order: 42, text: AUTO_DOWNLOAD_PROMPT }))
      } catch (error) {
        log.warn?.('[github-downloader] 系统提示段注册失败：' + errorText(error))
      }
    }
  }

  const handleFetch = createFetchHandler(manager)
  ctx.inject(['connection'], (scope) => {
    scope.effect(
      () =>
        scope.connection.fetch.register({
          path: API_PATH,
          methods: ['GET', 'POST'],
          requestBody: 'buffered',
          fetch: handleFetch,
        }),
      'dsh-github-downloader: ' + API_PATH,
    )
  })

  ctx.effect(() => () => {
    void manager.shutdown()
  }, 'dsh-github-downloader: shutdown')

  log.info?.('[github-downloader] 已加载，工具：' + tools.map((tool) => tool.name).join(', '))
}

export const __internals = { formatBytes, summarizeJob, createFetchHandler, buildTools, downloadCandidates, AUTO_DOWNLOAD_PROMPT, inspectLocalBundle, installBundleTarget }
