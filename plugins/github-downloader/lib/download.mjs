import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { DownloadError, fail, redact } from './errors.mjs'
import { assertAllowedUrl, assertDestDir, sanitizeName, resolveInside } from './safe.mjs'
import { extractZipFile } from './zip.mjs'
import { globMatch } from './parse.mjs'

export const DEFAULT_BASES = Object.freeze({
  api: 'https://api.github.com',
  raw: 'https://raw.githubusercontent.com',
  codeload: 'https://codeload.github.com',
  web: 'https://github.com',
})

export const DEFAULT_LIMITS = Object.freeze({
  maxArchiveBytes: 512 * 1024 ** 2,
  maxFiles: 5000,
  maxTotalBytes: 2 * 1024 ** 3,
  maxFileBytes: 512 * 1024 ** 2,
  maxApiFiles: 300,
})

export const MANIFEST_NAME = '.github-downloader.json'

const defaultBranchCache = new Map()

function encodePath(value) {
  return String(value || '')
    .split('/')
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/')
}

function encodeRef(value) {
  return String(value || '')
    .split('/')
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/')
}

async function exists(target) {
  try {
    await fsp.access(target)
    return true
  } catch {
    return false
  }
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length)
  let cursor = 0
  const size = Math.max(1, Math.min(limit, items.length))
  const runners = Array.from({ length: size }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

function progressOf(ctx) {
  return (patch) => {
    if (typeof ctx.onProgress === 'function') ctx.onProgress(patch)
  }
}

async function writeBuffer(ctx, rel, buffer, label = rel) {
  const target = resolveInside(ctx.dir, rel)
  await fsp.mkdir(path.dirname(target), { recursive: true })
  if (!ctx.overwrite && (await exists(target))) {
    fail('github/file-exists', '目标文件已存在：' + target + '（可设置 overwrite=true 覆盖）')
  }
  const temp = target + '.part-' + randomUUID().slice(0, 8)
  try {
    await fsp.writeFile(temp, buffer)
    await fsp.rename(temp, target)
  } catch (error) {
    await fsp.rm(temp, { force: true }).catch(() => {})
    throw error
  }
  return { path: rel, bytes: buffer.length, sha256: sha256(buffer), label }
}

async function downloadTo(ctx, url, rel, fileIndex, filesTotal, phase = 'downloading', headers = {}) {
  assertAllowedUrl(url, { extraHosts: ctx.extraHosts, allowInsecure: ctx.allowInsecure })
  const target = resolveInside(ctx.dir, rel)
  await fsp.mkdir(path.dirname(target), { recursive: true })
  if (!ctx.overwrite && (await exists(target))) {
    fail('github/file-exists', '目标文件已存在：' + target + '（可设置 overwrite=true 覆盖）')
  }
  const temp = target + '.part-' + randomUUID().slice(0, 8)
  const report = progressOf(ctx)
  report({ phase, current: rel, filesDone: fileIndex, filesTotal })
  try {
    const info = await ctx.http.downloadFile(url, temp, {
      signal: ctx.signal,
      headers,
      onProgress: (event) => report({ phase, current: rel, filesDone: fileIndex, filesTotal, bytes: event.bytes, totalBytes: event.totalBytes }),
    })
    await fsp.rename(temp, target)
    report({ phase, current: rel, filesDone: fileIndex + 1, filesTotal, bytes: info.bytes, totalBytes: info.totalBytes })
    return { path: rel, bytes: info.bytes, sha256: info.sha256, url }
  } catch (error) {
    await fsp.rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

async function downloadToPath(ctx, url, targetPath, phase = 'archive') {
  assertAllowedUrl(url, { extraHosts: ctx.extraHosts, allowInsecure: ctx.allowInsecure })
  const report = progressOf(ctx)
  const info = await ctx.http.downloadFile(url, targetPath, {
    signal: ctx.signal,
    onProgress: (event) => report({ phase, bytes: event.bytes, totalBytes: event.totalBytes }),
  })
  return info
}

export async function resolveDefaultBranch(http, bases, owner, repo) {
  const key = bases.api + '|' + owner + '/' + repo
  if (defaultBranchCache.has(key)) return defaultBranchCache.get(key)
  const info = await http.getJson(bases.api + '/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repo))
  const branch = info && typeof info.default_branch === 'string' ? info.default_branch : ''
  if (branch) defaultBranchCache.set(key, branch)
  return branch || 'HEAD'
}

export async function repoInfo(http, bases, owner, repo) {
  return http.getJson(bases.api + '/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repo))
}

export async function listRepoTree(http, bases, { owner, repo, ref = '', path: prefix = '', limit = 200 }) {
  let resolvedRef = ref
  if (!resolvedRef) resolvedRef = await resolveDefaultBranch(http, bases, owner, repo)
  const tree = await http.getJson(
    bases.api + '/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repo) + '/git/trees/' + encodeURIComponent(resolvedRef) + '?recursive=1',
  )
  const normalizedPrefix = String(prefix || '').replace(/^\/+|\/+$/g, '')
  const entries = (Array.isArray(tree.tree) ? tree.tree : [])
    .filter((entry) => entry && entry.type === 'blob')
    .filter((entry) => !normalizedPrefix || entry.path === normalizedPrefix || String(entry.path).startsWith(normalizedPrefix + '/'))
    .map((entry) => ({ path: entry.path, size: Number(entry.size || 0), sha: entry.sha || '' }))
    .slice(0, Math.max(1, Math.min(5000, Number(limit) || 200)))
  return { ref: resolvedRef, truncated: Boolean(tree.truncated), entries }
}

async function fetchBlobRaw(ctx, sha, rel, index, total) {
  const plan = ctx.plan
  const target = resolveInside(ctx.dir, rel)
  await fsp.mkdir(path.dirname(target), { recursive: true })
  if (!ctx.overwrite && (await exists(target))) fail('github/file-exists', '目标文件已存在：' + target + '（可设置 overwrite=true 覆盖）')
  const temp = target + '.part-' + randomUUID().slice(0, 8)
  const report = progressOf(ctx)
  try {
    const info = await ctx.http.downloadFile(
      ctx.bases.api + '/repos/' + encodeURIComponent(plan.owner) + '/' + encodeURIComponent(plan.repo) + '/git/blobs/' + encodeURIComponent(sha),
      temp,
      {
        signal: ctx.signal,
        headers: { accept: 'application/vnd.github.raw' },
        onProgress: (event) => report({ phase: 'downloading', current: rel, filesDone: index, filesTotal: total, bytes: event.bytes, totalBytes: event.totalBytes }),
      },
    )
    await fsp.rename(temp, target)
    report({ phase: 'downloading', current: rel, filesDone: index + 1, filesTotal: total, bytes: info.bytes, totalBytes: info.totalBytes })
    return { path: rel, bytes: info.bytes, sha256: info.sha256 }
  } catch (error) {
    await fsp.rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

async function rawViaApi(ctx) {
  const plan = ctx.plan
  const suffix = plan.ref ? '?ref=' + encodeURIComponent(plan.ref) : ''
  const data = await ctx.http.getJson(
    ctx.bases.api + '/repos/' + encodeURIComponent(plan.owner) + '/' + encodeURIComponent(plan.repo) + '/contents/' + encodePath(plan.path) + suffix,
  )
  if (Array.isArray(data) || !data || data.type !== 'file') fail('github/not-found', 'API 没有返回文件：' + (plan.path || '/'))
  const rel = sanitizeName(data.name || String(plan.path).split('/').pop())
  if (data.encoding === 'base64' && typeof data.content === 'string') {
    return writeBuffer(ctx, rel, Buffer.from(data.content.replace(/\s+/g, ''), 'base64'))
  }
  if (data.sha) return fetchBlobRaw(ctx, data.sha, rel, 0, 1)
  fail('github/api-unsupported', '这个文件没有可用的内容下载地址（可能是超大文件），请改用 archive 方式。')
}

async function strategyRaw(ctx) {
  const plan = ctx.plan
  if (!plan.ref) fail('github/missing-ref', 'raw 方式需要明确的 ref（分支/标签/提交），请在链接里带上或填 ref。')
  const url = ctx.bases.raw + '/' + encodeURIComponent(plan.owner) + '/' + encodeURIComponent(plan.repo) + '/' + encodeRef(plan.ref) + '/' + encodePath(plan.path)
  const rel = sanitizeName(String(plan.path).split('/').pop())
  try {
    const file = await downloadTo(ctx, url, rel, 0, 1, 'downloading')
    return { strategy: 'raw', files: [file], totalBytes: file.bytes }
  } catch (error) {
    const fallbackCodes = new Set(['github/network', 'github/timeout', 'github/server', 'github/not-found', 'github/rate-limit'])
    if (!error || !fallbackCodes.has(error.code)) throw error
    progressOf(ctx)({ phase: 'downloading', current: 'raw 域名不可达，改用 GitHub API' })
    const file = await rawViaApi(ctx)
    return { strategy: 'raw-api', files: [file], totalBytes: file.bytes, meta: { fallback: 'api', rawError: error.message } }
  }
}

async function strategyApiFile(ctx, item) {
  const plan = ctx.plan
  const rel = sanitizeName(item.name || String(plan.path).split('/').pop())
  if (item.encoding === 'base64' && typeof item.content === 'string') {
    return writeBuffer(ctx, rel, Buffer.from(item.content.replace(/\s+/g, ''), 'base64'))
  }
  if (item.sha) return fetchBlobRaw(ctx, item.sha, rel, 0, 1)
  if (item.download_url) return downloadTo(ctx, item.download_url, rel, 0, 1, 'downloading')
  fail('github/api-unsupported', '这个文件没有可用的内容下载地址（可能是超大文件），请改用 archive 方式。')
}

async function strategyApiDirectory(ctx, treeRef) {
  const plan = ctx.plan
  const tree = await ctx.http.getJson(
    ctx.bases.api + '/repos/' + encodeURIComponent(plan.owner) + '/' + encodeURIComponent(plan.repo) + '/git/trees/' + encodeURIComponent(treeRef) + '?recursive=1',
  )
  if (tree && tree.truncated) fail('github/tree-truncated', '目录太大，GitHub 返回的树被截断了；请用 archive 方式并按 path 缩小范围。')
  const prefix = String(plan.path || '').replace(/^\/+|\/+$/g, '')
  const blobs = (Array.isArray(tree && tree.tree) ? tree.tree : []).filter(
    (entry) => entry && entry.type === 'blob' && (!prefix || entry.path === prefix || String(entry.path).startsWith(prefix + '/')),
  )
  if (blobs.length === 0) fail('github/not-found', '目录里没有文件：' + (prefix || '/'))
  const maxApiFiles = ctx.limits.maxApiFiles
  if (blobs.length > maxApiFiles) {
    fail('github/too-many-files', '该目录有 ' + blobs.length + ' 个文件，超过 API 模式上限 ' + maxApiFiles + '；请改用 archive 方式（可解压整个目录）。')
  }
  const report = progressOf(ctx)
  let done = 0
  let totalBytes = 0
  const relBase = prefix ? prefix + '/' : ''
  const files = await mapLimit(blobs, 4, async (entry) => {
    const blob = await ctx.http.getJson(
      ctx.bases.api + '/repos/' + encodeURIComponent(plan.owner) + '/' + encodeURIComponent(plan.repo) + '/git/blobs/' + encodeURIComponent(entry.sha),
    )
    if (!blob || typeof blob.content !== 'string') fail('github/api-unsupported', '读取 blob 失败：' + entry.path)
    const buffer = Buffer.from(blob.content.replace(/\s+/g, ''), 'base64')
    const rel = String(entry.path).slice(relBase.length)
    const file = await writeBuffer(ctx, rel, buffer)
    done += 1
    totalBytes += file.bytes
    report({ phase: 'downloading', current: rel, filesDone: done, filesTotal: blobs.length })
    return file
  })
  return { strategy: 'api-directory', files, totalBytes }
}

async function strategyApi(ctx) {
  const plan = ctx.plan
  const suffix = plan.ref ? '?ref=' + encodeURIComponent(plan.ref) : ''
  const url = ctx.bases.api + '/repos/' + encodeURIComponent(plan.owner) + '/' + encodeURIComponent(plan.repo) + '/contents/' + encodePath(plan.path) + suffix
  const data = await ctx.http.getJson(url)
  if (Array.isArray(data) || (data && data.type === 'dir')) {
    const treeRef = plan.ref || (await resolveDefaultBranch(ctx.http, ctx.bases, plan.owner, plan.repo))
    return strategyApiDirectory(ctx, treeRef)
  }
  if (!data || data.type !== 'file') fail('github/not-found', 'API 没有返回文件：' + (plan.path || '/'))
  const file = await strategyApiFile(ctx, data)
  return { strategy: 'api-file', files: [file], totalBytes: file.bytes }
}

async function strategyArchive(ctx) {
  const plan = ctx.plan
  const ref = plan.ref || (await resolveDefaultBranch(ctx.http, ctx.bases, plan.owner, plan.repo))
  const url = ctx.bases.codeload + '/' + encodeURIComponent(plan.owner) + '/' + encodeURIComponent(plan.repo) + '/zip/' + encodeRef(ref)
  const tempDir = path.join(ctx.dir, '.dsh-github-downloader-tmp')
  await fsp.mkdir(tempDir, { recursive: true })
  const tempZip = path.join(tempDir, randomUUID() + '.zip')
  try {
    const info = await downloadToPath(ctx, url, tempZip, 'archive')
    if (!plan.extract) {
      const name = sanitizeName(plan.owner + '-' + plan.repo + '-' + (plan.ref || ref) + '.zip')
      const target = path.join(ctx.dir, name)
      if (!ctx.overwrite && (await exists(target))) fail('github/file-exists', '目标文件已存在：' + target)
      await fsp.rename(tempZip, target)
      return { strategy: 'archive-file', files: [{ path: name, bytes: info.bytes }], totalBytes: info.bytes }
    }
    const report = progressOf(ctx)
    report({ phase: 'extracting', filesDone: 0, filesTotal: 0 })
    const files = await extractZipFile(tempZip, ctx.dir, {
      subpath: plan.path,
      overwrite: ctx.overwrite,
      maxFiles: ctx.limits.maxFiles,
      maxTotalBytes: ctx.limits.maxTotalBytes,
      maxFileBytes: ctx.limits.maxFileBytes,
      maxArchiveBytes: ctx.limits.maxArchiveBytes,
      signal: ctx.signal,
      onFile: (event) => report({ phase: 'extracting', current: event.path, filesDone: event.files, filesTotal: 0 }),
    })
    const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0)
    report({ phase: 'extracting', filesDone: files.length, filesTotal: files.length })
    return { strategy: 'archive', files, totalBytes }
  } finally {
    await fsp.rm(tempZip, { force: true }).catch(() => {})
    await fsp.rmdir(tempDir).catch(() => {})
  }
}

async function strategyRelease(ctx) {
  const plan = ctx.plan
  const endpoint = plan.ref ? '/releases/tags/' + encodeURIComponent(plan.ref) : '/releases/latest'
  const release = await ctx.http.getJson(ctx.bases.api + '/repos/' + encodeURIComponent(plan.owner) + '/' + encodeURIComponent(plan.repo) + endpoint)
  const assets = Array.isArray(release && release.assets) ? release.assets : []
  if (assets.length === 0) fail('github/no-assets', '这个 Release 没有可下载的资产。')
  const matched = plan.asset ? assets.filter((asset) => globMatch(plan.asset, asset.name)) : assets
  if (matched.length === 0) fail('github/no-assets', '没有资产匹配 ' + plan.asset + '；可用：' + assets.map((asset) => asset.name).join(', '))
  let done = 0
  let totalBytes = 0
  const files = []
  for (const asset of matched) {
    const rel = sanitizeName(asset.name)
    // 私有库资产必须走 API 资产地址 + octet-stream；公开库也兼容。
    const url = asset.url || asset.browser_download_url
    if (!url) fail('github/no-assets', '资产没有下载地址：' + asset.name)
    const headers = asset.url ? { accept: 'application/octet-stream' } : {}
    const file = await downloadTo(ctx, url, rel, done, matched.length, 'downloading', headers)
    done += 1
    totalBytes += file.bytes
    files.push(file)
  }
  return { strategy: 'release', files, totalBytes, meta: { tag: release.tag_name || plan.ref || 'latest' } }
}

async function strategyGist(ctx) {
  const plan = ctx.plan
  const gist = await ctx.http.getJson(ctx.bases.api + '/gists/' + encodeURIComponent(plan.gistId))
  const map = gist && gist.files && typeof gist.files === 'object' ? gist.files : {}
  const entries = Object.entries(map)
  if (entries.length === 0) fail('github/not-found', '这个 gist 没有文件。')
  const gistDir = path.join(ctx.dir, 'gist-' + String(plan.gistId).slice(0, 12))
  await fsp.mkdir(gistDir, { recursive: true })
  const innerCtx = { ...ctx, dir: gistDir }
  let done = 0
  let totalBytes = 0
  const files = []
  for (const [name, item] of entries) {
    const rel = sanitizeName(name)
    let file
    if (item && item.raw_url) {
      file = await downloadTo(innerCtx, item.raw_url, rel, done, entries.length, 'downloading')
    } else if (item && typeof item.content === 'string') {
      file = await writeBuffer(innerCtx, rel, Buffer.from(item.content, 'utf8'))
    } else {
      fail('github/not-found', 'gist 文件没有内容：' + name)
    }
    done += 1
    totalBytes += file.bytes
    files.push(file)
  }
  return { strategy: 'gist', files, totalBytes, meta: { gistId: plan.gistId, dir: gistDir } }
}

function runGit(args, { cwd, signal, token, env = {}, logger = null }) {
  return new Promise((resolve, reject) => {
    const authArgs = token
      ? ['-c', 'http.https://github.com/.extraheader=AUTHORIZATION: basic ' + Buffer.from('x-access-token:' + token).toString('base64')]
      : []
    let child
    try {
      child = spawn('git', [...authArgs, ...args], {
        cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: process.env.GIT_LFS_SKIP_SMUDGE || '1', ...env },
        windowsHide: true,
      })
    } catch (error) {
      reject(new DownloadError('无法启动 git（' + (error.code || error.message) + '）：当前环境可能禁止插件创建子进程。请改用 archive / api 方式。', 'github/git-unavailable'))
      return
    }
    let stdout = ''
    let stderr = ''
    const onAbort = () => child.kill()
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
      if (stdout.length > 1024 * 1024) stdout = stdout.slice(-1024 * 1024)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
      if (stderr.length > 1024 * 1024) stderr = stderr.slice(-1024 * 1024)
    })
    child.on('error', (error) => {
      if (signal) signal.removeEventListener('abort', onAbort)
      reject(new DownloadError('无法启动 git（' + (error.code || error.message) + '）：当前环境可能禁止插件创建子进程。请改用 archive / api 方式。', 'github/git-unavailable'))
    })
    child.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', onAbort)
      if (code === 0) return resolve({ stdout, stderr })
      if (signal && signal.aborted) return reject(new DownloadError('下载已取消。', 'github/cancelled'))
      const detail = redact((stderr || stdout || '').trim().slice(-1200), [token])
      reject(new DownloadError('git 失败（退出码 ' + code + '）：' + detail, 'github/git-failed'))
    })
  })
}

async function walkFiles(baseDir, current, out, limit) {
  const entries = await fsp.readdir(current, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name === '.git') continue
    if (out.length >= limit) return
    const full = path.join(current, entry.name)
    if (entry.isDirectory()) await walkFiles(baseDir, full, out, limit)
    else if (entry.isFile()) {
      const stat = await fsp.stat(full)
      out.push({ path: path.relative(baseDir, full).split(path.sep).join('/'), bytes: stat.size })
    }
  }
}

async function strategyGit(ctx) {
  const plan = ctx.plan
  const repoName = sanitizeName(plan.repo + (plan.ref ? '-' + String(plan.ref).replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 24) : ''))
  const repoDir = path.join(ctx.dir, repoName)
  if (await exists(repoDir)) {
    if (!ctx.overwrite) fail('github/file-exists', '目标目录已存在：' + repoDir + '（可设置 overwrite=true 删除后重下）')
    await fsp.rm(repoDir, { recursive: true, force: true })
  }
  const report = progressOf(ctx)
  report({ phase: 'git', filesDone: 0, filesTotal: 0, current: 'git clone' })
  const url = ctx.bases.web + '/' + encodeURIComponent(plan.owner) + '/' + encodeURIComponent(plan.repo) + '.git'
  const common = ['--depth', '1']
  if (plan.ref && !/^[0-9a-f]{40}$/i.test(plan.ref)) common.push('--branch', plan.ref)
  if (plan.path) common.push('--filter=blob:none', '--sparse')

  async function cloneWith(env = {}) {
    if (await exists(repoDir)) await fsp.rm(repoDir, { recursive: true, force: true })
    await runGit(['clone', ...common, '--', url, repoDir], { signal: ctx.signal, token: ctx.token, logger: ctx.logger, env })
    if (plan.ref && /^[0-9a-f]{40}$/i.test(plan.ref)) {
      await runGit(['-C', repoDir, 'fetch', '--depth', '1', 'origin', plan.ref], { signal: ctx.signal, token: ctx.token, logger: ctx.logger, env })
      await runGit(['-C', repoDir, 'checkout', '--detach', 'FETCH_HEAD'], { signal: ctx.signal, token: ctx.token, logger: ctx.logger, env })
    }
    if (plan.path) {
      await runGit(['-C', repoDir, 'sparse-checkout', 'set', '--no-cone', plan.path], { signal: ctx.signal, token: ctx.token, logger: ctx.logger, env })
    }
  }

  try {
    try {
      await cloneWith()
    } catch (error) {
      if (!ctx.proxy || ctx.proxy.enabled === false || !error || error.code !== 'github/git-failed') throw error
      const route = await ctx.proxy.ensure()
      if (!route) throw error
      ctx.proxy.emit?.({ kind: 'net', action: 'git-via-clash', url, port: route.port })
      report({ phase: 'git', filesDone: 0, filesTotal: 0, current: 'git clone（直连失败，改走 Clash）' })
      await cloneWith(await ctx.proxy.gitEnv())
    }
  } catch (error) {
    await fsp.rm(repoDir, { recursive: true, force: true }).catch(() => {})
    throw error
  }
  if (!ctx.keepGit) await fsp.rm(path.join(repoDir, '.git'), { recursive: true, force: true })
  const files = []
  await walkFiles(repoDir, repoDir, files, ctx.limits.maxFiles)
  const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0)
  report({ phase: 'git', filesDone: files.length, filesTotal: files.length })
  const relFiles = files.map((file) => ({ ...file, path: repoName + '/' + file.path }))
  return { strategy: 'git', files: relFiles, totalBytes, meta: { repoDir } }
}

async function finalize(ctx, result) {
  const plan = ctx.plan
  const manifestPath = path.join(ctx.dir, MANIFEST_NAME)
  const manifest = {
    schema: 'dsh-github-downloader/v1',
    source: plan.source,
    mode: plan.mode,
    strategy: result.strategy,
    owner: plan.owner,
    repo: plan.repo,
    ref: plan.ref,
    path: plan.path,
    asset: plan.asset,
    gistId: plan.gistId,
    createdAt: new Date().toISOString(),
    totalBytes: result.totalBytes,
    files: result.files.map((file) => ({ path: file.path, bytes: file.bytes, sha256: file.sha256 || '' })),
  }
  await fsp.writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8')
  return {
    ...result,
    destDir: ctx.dir,
    manifestPath,
    fileCount: result.files.length,
  }
}

/** 执行一个 plan；这是 Host 工具与页面的共同入口。 */
export async function downloadPlan(plan, options = {}) {
  const destDir = assertDestDir(options.destDir, '下载目录')
  const http = options.http
  if (!http) fail('github/internal', '缺少 HTTP 客户端。')
  const ctx = {
    plan,
    dir: destDir,
    http,
    token: options.token || '',
    bases: { ...DEFAULT_BASES, ...(options.bases || {}) },
    allowInsecure: Boolean(options.allowInsecure),
    extraHosts: Array.isArray(options.extraHosts) ? options.extraHosts : [],
    overwrite: Boolean(options.overwrite),
    keepGit: Boolean(options.keepGit),
    signal: options.signal || null,
    onProgress: options.onProgress || null,
    logger: options.logger || null,
    proxy: options.proxy || null,
    limits: { ...DEFAULT_LIMITS, ...(options.limits || {}) },
  }
  await fsp.mkdir(destDir, { recursive: true })
  let result
  if (plan.mode === 'raw') result = await strategyRaw(ctx)
  else if (plan.mode === 'api') result = await strategyApi(ctx)
  else if (plan.mode === 'archive') result = await strategyArchive(ctx)
  else if (plan.mode === 'release') result = await strategyRelease(ctx)
  else if (plan.mode === 'gist') result = await strategyGist(ctx)
  else if (plan.mode === 'git') {
    try {
      result = await strategyGit(ctx)
    } catch (error) {
      if (!error || error.code !== 'github/git-unavailable') throw error
      progressOf(ctx)({ phase: 'downloading', current: 'git 不可用，改用 zip 归档' })
      result = await strategyArchive(ctx)
      result.meta = { ...(result.meta || {}), fallbackFromGit: true, gitError: error.message }
      result.strategy = 'archive-fallback'
    }
  }
  else fail('github/invalid-mode', '不支持的下载方式：' + plan.mode)
  return finalize(ctx, result)
}
