#!/usr/bin/env node
/**
 * ops-audit.mjs — 生产运维体检与安全清理（无第三方依赖的 Node 脚本）。
 *
 * 默认只读：报告 DSH 版本一致性、缓存/临时文件、~/.dsh 大目录、失效 @local 链接、git 状态。
 * --fix 只做两种明确允许的清理：
 *   1) ~/.dsh/cache/session-search 超过 100MB（或 --cache-limit-mb 指定值）时整目录删除（会自动重建）；
 *   2) ~/.dsh/insight-radar/state.json.*.tmp 中超过 10 分钟的原子写临时残留文件。
 * 绝不删除会话日志、笔记本数据、训练历史、用户产物。
 *
 * 用法：
 *   node tools/ops-audit.mjs             人类可读摘要（全绿一行）
 *   node tools/ops-audit.mjs --json      完整 JSON 报告
 *   node tools/ops-audit.mjs --fix       执行允许的清理后复查
 *   node tools/ops-audit.mjs --dsh-home <dir> --profile <dir> --repo <dir>
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const CACHE_LIMIT_BYTES = 100 * 1024 * 1024
export const LARGE_DIR_BYTES = 50 * 1024 * 1024
const INSIGHT_TMP_STALE_MS = 10 * 60 * 1000

export function formatBytes(bytes) {
  const n = Number(bytes) || 0
  if (n < 1024) return n + ' B'
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB'
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB'
}

function readIf(file) {
  try { return fs.readFileSync(file, 'utf8') } catch { return null }
}

function dirStats(dir) {
  let bytes = 0
  let files = 0
  let dirs = 0
  let errors = 0
  const stack = [dir]
  while (stack.length) {
    const current = stack.pop()
    let entries
    try { entries = fs.readdirSync(current, { withFileTypes: true }) } catch { errors++; continue }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      let st
      try { st = fs.lstatSync(full) } catch { errors++; continue }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) { dirs++; stack.push(full) }
      else if (st.isFile()) { bytes += st.size; files++ }
    }
  }
  return { bytes, files, dirs, errors }
}

function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function findInstalledDshDir(options = {}) {
  const candidates = []
  if (options.dshDir) candidates.push(options.dshDir)
  if (process.env.DSH_INSTALL_DIR) candidates.push(process.env.DSH_INSTALL_DIR)
  if (process.env.DSH_EXE) candidates.push(process.env.DSH_EXE)
  const names = ['DeepSeek Harness', 'deepseek-harness', 'DeepSeek-Harness']
  const roots = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'),
    process.env.ProgramFiles,
    '/Applications',
    path.join(os.homedir(), '.local', 'share'),
  ].filter(Boolean)
  for (const root of roots) for (const name of names) candidates.push(path.join(root, name))
  const expanded = []
  for (const c of candidates) {
    if (!c) continue
    expanded.push(c)
    if (/\.exe$/i.test(c)) expanded.push(path.join(path.dirname(c), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
    else if (/app\.asar$/i.test(c)) expanded.push(path.join(c, 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
    else if (!c.includes('@deepseek-ai')) expanded.push(path.join(c, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
  }
  for (const c of expanded) {
    if (!c) continue
    if (readIf(path.join(c, 'package.json')) !== null || /\.asar([\\/]|$)/i.test(c)) return c
  }
  return null
}

export function detectInstalledVersion(options = {}) {
  const dshDir = findInstalledDshDir(options)
  if (!dshDir) return { version: null, dshDir: null, error: '未找到 DSH 安装目录（可用 --dsh-dir 或 DSH_INSTALL_DIR 指定）' }
  const direct = readIf(path.join(dshDir, 'package.json'))
  if (direct !== null) {
    try { return { version: JSON.parse(direct).version ?? null, dshDir, error: null } } catch (e) { return { version: null, dshDir, error: '解析 DSH package.json 失败: ' + e.message } }
  }
  // app.asar 内文件需用 DSH 自带 Electron 读取。
  let installDir = null
  const m = dshDir.match(/^(.*\.[Aa][Ss][Aa][Rr])([\\/]|$)/)
  if (m) installDir = path.dirname(path.dirname(m[1]))
  const exes = []
  if (process.env.DSH_EXE) exes.push(process.env.DSH_EXE)
  if (options.dshExe) exes.push(options.dshExe)
  if (installDir) {
    try {
      for (const f of fs.readdirSync(installDir)) if (/\.exe$/i.test(f)) exes.push(path.join(installDir, f))
      exes.sort((a, b) => Number(/harness|deepseek|dsh/i.test(b)) - Number(/harness|deepseek|dsh/i.test(a)))
    } catch { /* ignore */ }
  }
  const exe = exes.find((e) => e && fs.existsSync(e))
  if (!exe) return { version: null, dshDir, error: '找不到 DSH Electron 可执行文件（可用 DSH_EXE 指定）' }
  const payload = JSON.stringify(path.join(dshDir, 'package.json'))
  const probe = 'const fs=require("fs");process.stdout.write(fs.readFileSync(' + payload + ',"utf8"))'
  const r = spawnSync(exe, ['-e', probe], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 20000 })
  if (r.status !== 0) return { version: null, dshDir, error: String(r.stderr || r.error || '读取 app.asar 失败').slice(0, 200) }
  try { return { version: JSON.parse(r.stdout).version ?? null, dshDir, error: null } } catch (e) { return { version: null, dshDir, error: '解析 app.asar 内 package.json 失败: ' + e.message } }
}

function checkSessionSearchCache(dshHome, limitBytes, fix) {
  const cacheDir = path.join(dshHome, 'cache', 'session-search')
  let exists = false
  try { exists = fs.statSync(cacheDir).isDirectory() } catch { exists = false }
  const before = exists ? dirStats(cacheDir) : { bytes: 0, files: 0 }
  const overLimit = exists && before.bytes > limitBytes
  const out = {
    path: cacheDir, exists, bytes: before.bytes, files: before.files,
    limitBytes, overLimit, removed: false, removedBytes: 0,
  }
  if (fix && overLimit) {
    try {
      if (!isInside(path.join(dshHome, 'cache'), cacheDir)) throw new Error('缓存目录路径不在 cache 下，拒绝删除')
      fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 2 })
      const still = fs.existsSync(cacheDir)
      out.removed = !still
      out.removedBytes = still ? 0 : before.bytes
      if (still) out.error = '删除后目录仍存在'
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      const locked = e && (e.code === 'EPERM' || e.code === 'EBUSY')
      out.error = locked ? msg + '（缓存被运行中的 DSH 占用；关闭 DSH 后再清理）' : msg
    }
    try { out.exists = fs.statSync(cacheDir).isDirectory() } catch { out.exists = false }
    const after = out.exists ? dirStats(cacheDir) : { bytes: 0, files: 0 }
    out.bytes = after.bytes
    out.files = after.files
  }
  return out
}

function checkInsightTmp(dshHome, fix, now = Date.now()) {
  const dir = path.join(dshHome, 'insight-radar')
  const result = { dir, exists: false, total: 0, stale: [], removed: [], removedBytes: 0, remaining: [] }
  let entries = []
  try {
    if (!fs.statSync(dir).isDirectory()) return result
    result.exists = true
    entries = fs.readdirSync(dir)
  } catch { return result }
  for (const name of entries) {
    if (!/^state\.json\..+\.tmp$/.test(name)) continue
    const full = path.join(dir, name)
    let st
    try { st = fs.lstatSync(full) } catch { continue }
    if (!st.isFile()) continue
    result.total++
    const item = { path: full, name, bytes: st.size, mtimeMs: st.mtimeMs, stale: now - st.mtimeMs >= INSIGHT_TMP_STALE_MS }
    if (item.stale) {
      result.stale.push(item)
      if (fix) {
        try {
          if (!isInside(dir, full)) throw new Error('临时文件路径不在 insight-radar 下，拒绝删除')
          fs.unlinkSync(full)
          result.removed.push(item.name)
          result.removedBytes += st.size
          continue
        } catch (e) {
          item.error = e instanceof Error ? e.message : String(e)
        }
      }
    }
    result.remaining.push(item.name)
  }
  return result
}

function listDshDirs(dshHome) {
  const out = []
  let entries = []
  try { entries = fs.readdirSync(dshHome, { withFileTypes: true }) } catch { return { entries: [], large: [], error: '读取 DSH_HOME 失败' } }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    const full = path.join(dshHome, entry.name)
    const stats = dirStats(full)
    out.push({ name: entry.name, path: full, bytes: stats.bytes, files: stats.files })
  }
  out.sort((a, b) => b.bytes - a.bytes)
  return { entries: out, large: out.filter((e) => e.bytes > LARGE_DIR_BYTES) }
}

function checkLocalLinks(profileDir) {
  const dir = path.join(profileDir, 'node_modules', '@local')
  const entries = []
  let exists = false
  try { exists = fs.statSync(dir).isDirectory() } catch { exists = false }
  if (!exists) return { dir, exists, entries, broken: [] }
  let names = []
  try { names = fs.readdirSync(dir) } catch { return { dir, exists, entries, broken: [] } }
  for (const name of names.sort()) {
    const full = path.join(dir, name)
    let st
    try { st = fs.lstatSync(full) } catch { continue }
    let target = null
    if (st.isSymbolicLink()) { try { target = fs.readlinkSync(full) } catch { target = '?' } }
    let ok = false
    try { ok = fs.existsSync(full) } catch { ok = false }
    if (st.isDirectory() && !st.isSymbolicLink()) ok = true
    entries.push({ name, path: full, symlink: st.isSymbolicLink(), target, ok })
  }
  return { dir, exists, entries, broken: entries.filter((e) => !e.ok) }
}

function checkGit(repoDir) {
  const run = (args) => spawnSync('git', args, { cwd: repoDir, encoding: 'utf8', timeout: 15000 })
  const status = run(['status', '--porcelain'])
  if (status.error || status.status !== 0) {
    return { available: false, error: String(status.error?.message || status.stderr || 'git status 失败').slice(0, 200), dirty: null }
  }
  const lines = status.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0)
  const branchRes = run(['rev-parse', '--abbrev-ref', 'HEAD'])
  const logRes = run(['log', '-1', '--format=%h %s'])
  return {
    available: true,
    branch: branchRes.status === 0 ? branchRes.stdout.trim() : null,
    lastCommit: logRes.status === 0 ? logRes.stdout.trim() : null,
    dirty: lines.length,
    untracked: lines.filter((l) => l.startsWith('??')).length,
    changedFiles: lines.map((l) => l.trim()).slice(0, 50),
  }
}

export function audit(options = {}) {
  const dshHome = path.resolve(options.dshHome ?? process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'))
  const profileDir = path.resolve(options.profileDir ?? process.env.DSH_PROFILE_DIR ?? path.join(dshHome, 'profiles', 'desktop'))
  const repoDir = path.resolve(options.repoDir ?? ROOT)
  const limitBytes = options.cacheLimitBytes ?? CACHE_LIMIT_BYTES
  const fix = Boolean(options.fix)
  const now = options.now ?? Date.now()

  const repoVersion = (readIf(path.join(repoDir, '.dsh-version')) || '').trim() || null
  const installed = options.skipInstalledVersion
    ? { version: null, dshDir: null, error: 'skipped' }
    : detectInstalledVersion({ dshDir: options.dshDir, dshExe: options.dshExe })

  const cache = checkSessionSearchCache(dshHome, limitBytes, fix)
  const insightTmp = checkInsightTmp(dshHome, fix, now)
  const dshDirs = listDshDirs(dshHome)
  const localLinks = checkLocalLinks(profileDir)
  const git = checkGit(repoDir)

  const issues = []
  const actions = []
  if (cache.overLimit && !cache.removed) {
    issues.push('缓存 ' + cache.path + ' 为 ' + formatBytes(cache.bytes) + '，超过上限 ' + formatBytes(limitBytes) + (fix && cache.error ? '（清理失败：' + cache.error + '）' : '（可用 --fix 清理）'))
  }
  if (cache.removed) actions.push('已清理 session-search 缓存 ' + formatBytes(cache.removedBytes))
  if (insightTmp.stale.length > 0) {
    if (insightTmp.removed.length > 0) actions.push('已清理 insight-radar 临时文件 ' + insightTmp.removed.length + ' 个（' + formatBytes(insightTmp.removedBytes) + '）')
    if (insightTmp.remaining.length > 0) issues.push('insight-radar 残留临时文件 ' + insightTmp.remaining.length + ' 个：' + insightTmp.remaining.slice(0, 5).join(', '))
  }
  if (localLinks.broken.length > 0) issues.push('profile @local 失效链接 ' + localLinks.broken.length + ' 个：' + localLinks.broken.map((e) => e.name).join(', '))
  if (installed.version && repoVersion && installed.version !== repoVersion) {
    issues.push('DSH 版本不一致：本机 ' + installed.version + '，仓库 .dsh-version ' + repoVersion + '（运行 node tools/dsh-sync.mjs --check）')
  }
  if (!repoVersion) issues.push('缺少仓库 .dsh-version 文件')
  if (!git.available) issues.push('git 状态不可用：' + (git.error || '未知错误'))

  return {
    generatedAt: new Date(now).toISOString(),
    dshHome,
    profileDir,
    repoDir,
    dshVersion: {
      repo: repoVersion,
      installed: installed.version,
      dshDir: installed.dshDir,
      match: installed.version === null || repoVersion === null ? null : installed.version === repoVersion,
      error: installed.error,
    },
    cache,
    insightTmp,
    dshDirs,
    localLinks,
    git,
    issues,
    actions,
    ok: issues.length === 0,
  }
}

export function formatHuman(report) {
  const head = '运维体检' + (report.ok ? '正常' : '发现 ' + report.issues.length + ' 项') + '（' + report.generatedAt.replace('T', ' ').slice(0, 19) + '）'
  const lines = [head]
  for (const issue of report.issues.slice(0, 5)) lines.push('- ' + issue)
  if (report.issues.length > 5) lines.push('- …其余 ' + (report.issues.length - 5) + ' 项见 --json')
  for (const action of report.actions) lines.push('已自动处理: ' + action)
  return lines.join('\n')
}

export function parseArgs(argv) {
  const opts = { json: false, fix: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--json') opts.json = true
    else if (arg === '--fix') opts.fix = true
    else if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--dsh-home' || arg === '--profile' || arg === '--repo' || arg === '--dsh-dir' || arg === '--cache-limit-mb') {
      const value = argv[++i]
      if (value === undefined) throw new Error(arg + ' 缺少参数值')
      if (arg === '--dsh-home') opts.dshHome = value
      else if (arg === '--profile') opts.profileDir = value
      else if (arg === '--repo') opts.repoDir = value
      else if (arg === '--dsh-dir') opts.dshDir = value
      else {
        const mb = Number(value)
        if (!Number.isFinite(mb) || mb <= 0) throw new Error('--cache-limit-mb 必须是正数')
        opts.cacheLimitBytes = Math.floor(mb * 1024 * 1024)
      }
    } else {
      throw new Error('未知参数：' + arg + '（--help 查看用法）')
    }
  }
  return opts
}

function main() {
  let opts
  try { opts = parseArgs(process.argv.slice(2)) } catch (e) { process.stderr.write(String(e.message || e) + '\n'); process.exit(2) }
  if (opts.help) {
    process.stdout.write('用法: node tools/ops-audit.mjs [--json] [--fix] [--dsh-home <dir>] [--profile <dir>] [--repo <dir>] [--dsh-dir <dir>] [--cache-limit-mb <n>]\n')
    return
  }
  const report = audit(opts)
  if (opts.json) process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  else process.stdout.write(formatHuman(report) + '\n')
  if (report.cache.error && opts.fix) process.exitCode = 1
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : ''
const self = fileURLToPath(import.meta.url)
if (entry && (entry === self || (process.platform === 'win32' && entry.toLowerCase() === self.toLowerCase()))) main()
