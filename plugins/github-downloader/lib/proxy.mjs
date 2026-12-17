/**
 * Clash 代理底座：探测安装位置与端口、按需启动、找 Node 24、跑代理子进程。
 *
 * 关键事实（2026-11-30 实测）：
 *   - Clash Verge 安装位置因机器而异（可用设置 network.exe 或环境变量 CLASH_VERGE_EXE 指定；
 *     也自动查找 LOCALAPPDATA / Program Files / Downloads 下的常见位置），配置在
 *     %APPDATA%\io.github.clash-verge-rev.clash-verge-rev\config.yaml，mixed-port 7897；
 *   - GitHub 直连时 raw.githubusercontent.com 会超时，api.github.com / github.com 可直连；
 *   - DSH 宿主可能是 Node 22（fetch 不认代理），而本机 DSH 运行时自带 Node 24，
 *     设 NODE_USE_ENV_PROXY=1 + HTTPS_PROXY 后 fetch 走代理，已在真实环境验证。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, promises as fsp } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DownloadError } from './errors.mjs'

export const DEFAULT_CLASH_PORT = 7897
export const GITHUB_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'raw.githubusercontent.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'gist.githubusercontent.com',
  'gist.github.com',
  'github-releases.githubusercontent.com',
])

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
}

export function isGithubHost(hostname) {
  return GITHUB_HOSTS.has(String(hostname || '').toLowerCase())
}

/** TCP 端口探测：只关心“有没有在监听”。 */
export function probePort(port, { host = '127.0.0.1', timeoutMs = 500 } = {}) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port: Number(port) })
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(Math.max(100, timeoutMs))
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

export function clashConfigDir(homeDir = '') {
  const appData = process.env.APPDATA || path.join(homeDir || os.homedir(), 'AppData', 'Roaming')
  return path.join(appData, 'io.github.clash-verge-rev.clash-verge-rev')
}

export function clashExeCandidates(homeDir = '') {
  const home = homeDir || os.homedir()
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
  const envExe = process.env.CLASH_VERGE_EXE || process.env.CLASH_EXE || ''
  return [
    ...(envExe ? [envExe] : []),
    path.join(localAppData, 'Programs', 'Clash Verge', 'clash-verge.exe'),
    path.join(localAppData, 'Clash Verge', 'clash-verge.exe'),
    path.join(process.env.ProgramFiles || 'C:/Program Files', 'Clash Verge', 'clash-verge.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'Clash Verge', 'clash-verge.exe'),
    path.join(home, 'Downloads', 'Clash Verge', 'clash-verge.exe'),
  ]
}

export function findClashExe(explicit = '', homeDir = '') {
  const tries = []
  if (explicit) tries.push(String(explicit))
  for (const candidate of clashExeCandidates(homeDir)) tries.push(candidate)
  for (const candidate of tries) {
    try {
      if (candidate && existsSync(candidate) && path.basename(candidate).toLowerCase().endsWith('.exe')) return candidate
    } catch {
      /* 忽略非法路径 */
    }
  }
  return ''
}

async function readText(file) {
  try {
    return await fsp.readFile(file, 'utf8')
  } catch {
    return ''
  }
}

/** 从 Clash Verge 的 config.yaml 读 mixed-port；读不到退回 7897。 */
export async function readClashPort(homeDir = '') {
  const dir = clashConfigDir(homeDir)
  const config = await readText(path.join(dir, 'config.yaml'))
  const mixed = /^mixed-port:\s*(\d+)/m.exec(config)
  if (mixed) return Number(mixed[1])
  const verge = await readText(path.join(dir, 'verge.yaml'))
  const vergePort = /^verge_mixed_port:\s*(\d+)/m.exec(verge)
  if (vergePort) return Number(vergePort[1])
  const port = /^port:\s*(\d+)/m.exec(config)
  if (port) return Number(port[1])
  return DEFAULT_CLASH_PORT
}

export async function detectClash({ exe = '', port = 0, homeDir = '' } = {}) {
  const installedExe = findClashExe(exe, homeDir)
  const resolvedPort = Number(port) > 0 ? Number(port) : await readClashPort(homeDir)
  const running = await probePort(resolvedPort)
  return {
    installed: Boolean(installedExe),
    exe: installedExe,
    port: resolvedPort,
    running,
    configDir: clashConfigDir(homeDir),
  }
}

const starting = new Map()

async function startClash(state, { timeoutMs = 30000, logger = null } = {}) {
  const startedAt = Date.now()
  const env = { ...process.env }
  // Electron/Tauri 都会被这个变量改变行为（Kimi 曾经因此起不来）；拔掉。
  delete env.ELECTRON_RUN_AS_NODE
  try {
    const child = spawn(state.exe, [], { detached: true, stdio: 'ignore', windowsHide: false, env })
    child.unref()
  } catch (error) {
    return { ...state, ok: false, started: false, error: 'spawn-failed', detail: String(error?.message || error) }
  }
  const limit = Math.max(3000, Number(timeoutMs) || 30000)
  while (Date.now() - startedAt < limit) {
    if (await probePort(state.port)) {
      const startedMs = Date.now() - startedAt
      if (logger?.info) logger.info('[github-downloader] Clash 已启动（' + state.port + '，' + startedMs + 'ms）')
      return { ...state, running: true, ok: true, started: true, startedMs }
    }
    await sleep(400)
  }
  return { ...state, ok: false, started: false, error: 'start-timeout', detail: '等待 ' + limit + 'ms 后端口仍未监听' }
}

export async function ensureClash({ exe = '', port = 0, homeDir = '', autoStart = true, timeoutMs = 30000, logger = null } = {}) {
  const state = await detectClash({ exe, port, homeDir })
  if (state.running) return { ...state, ok: true, started: false }
  if (!autoStart) return { ...state, ok: false, error: 'not-running' }
  if (!state.installed) return { ...state, ok: false, error: 'not-installed' }
  if (starting.has(state.exe)) return starting.get(state.exe)
  const promise = startClash(state, { timeoutMs, logger }).finally(() => starting.delete(state.exe))
  starting.set(state.exe, promise)
  return promise
}

let nodeCache = null

function nodeVersion(bin) {
  let result
  try {
    result = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 8000, windowsHide: true })
  } catch {
    return null
  }
  if (result.error || result.status !== 0) return null
  const match = /^v(\d+)\.(\d+)\.(\d+)/.exec(String(result.stdout || '').trim())
  if (!match) return null
  return { major: Number(match[1]), text: String(result.stdout || '').trim() }
}

function nodeCandidatePaths(homeDir = '') {
  const home = homeDir || os.homedir()
  const list = []
  const push = (value) => value && list.push(value)
  push(process.env.DSH_NODE_BIN)
  push(process.env.DSH_NODE)
  const runtimeRoots = [process.env.DSH_HOME, path.join(home, '.dsh')].filter(Boolean)
  for (const root of [...new Set(runtimeRoots)]) {
    const runtimeRoot = path.join(root, 'dsh-runtimes')
    try {
      for (const name of readdirSync(runtimeRoot)) {
        push(path.join(runtimeRoot, name, 'dependencies', 'node', 'bin', 'node.exe'))
        push(path.join(runtimeRoot, name, 'dependencies', 'node', 'node.exe'))
        push(path.join(runtimeRoot, name, 'node', 'bin', 'node.exe'))
        push(path.join(runtimeRoot, name, 'node', 'node.exe'))
      }
    } catch {
      /* 没装运行时就没有候选 */
    }
  }
  push(path.join(process.env.ProgramFiles || 'C:/Program Files', 'nodejs', 'node.exe'))
  push(path.join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'nodejs', 'node.exe'))
  push(path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Programs', 'nodejs', 'node.exe'))
  push('node')
  return [...new Set(list)]
}

/** 找能跑 NODE_USE_ENV_PROXY 的 Node（>=24）。只缓存成功结果。 */
export async function findNode24({ fresh = false, homeDir = '' } = {}) {
  if (nodeCache && !fresh) return nodeCache
  for (const candidate of nodeCandidatePaths(homeDir)) {
    const version = nodeVersion(candidate)
    if (version && version.major >= 24) {
      nodeCache = { bin: candidate, version: version.text, major: version.major }
      return nodeCache
    }
  }
  return null
}

export function helperScriptPath() {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), 'proxyfetch.mjs')
}

function parseHelperStdout(stdout) {
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].startsWith('{')) continue
    try {
      return JSON.parse(lines[index])
    } catch {
      /* 继续找上一行 */
    }
  }
  return null
}

/**
 * 通过代理下载/请求。父进程负责设置 HTTP(S)_PROXY 与 NODE_USE_ENV_PROXY=1。
 * 返回 helper 的 JSON：{ ok, status, headers, bytes, sha256, error, body? }
 */
export function runProxyHelper({ url, out, headers = {}, timeoutMs = 60000, signal, onProgress, bin, proxyUrl }) {
  return new Promise((resolve, reject) => {
    const args = [helperScriptPath(), '--url', String(url), '--out', String(out), '--timeout', String(Math.max(1000, timeoutMs))]
    for (const [key, value] of Object.entries(headers || {})) {
      if (value === undefined || value === null || value === '') continue
      args.push('--header', key + ': ' + value)
    }
    const env = {
      ...process.env,
      NODE_USE_ENV_PROXY: '1',
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      ALL_PROXY: proxyUrl,
      NO_PROXY: '',
    }
    delete env.ELECTRON_RUN_AS_NODE
    let child
    try {
      child = spawn(bin, args, { env, windowsHide: true })
    } catch (error) {
      reject(new DownloadError('无法启动代理下载子进程：' + String(error?.message || error), 'github/proxy-node'))
      return
    }
    let stdout = ''
    let stderrTail = ''
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      if (signal) signal.removeEventListener('abort', onAbort)
      fn(value)
    }
    const onAbort = () => {
      try {
        child.kill()
      } catch {
        /* 已退出 */
      }
      finish(reject, new DownloadError('下载已取消。', 'github/cancelled'))
    }
    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
      if (stdout.length > 4 * 1024 * 1024) stdout = stdout.slice(-4 * 1024 * 1024)
    })
    child.stderr.on('data', (chunk) => {
      stderrTail += String(chunk)
      if (stderrTail.length > 64 * 1024) stderrTail = stderrTail.slice(-64 * 1024)
      if (typeof onProgress !== 'function') return
      const lines = stderrTail.split(/\r?\n/)
      stderrTail = lines.pop() || ''
      for (const line of lines) {
        const match = /^progress\s+(\d+)\s+(\d+)/.exec(line.trim())
        if (match) onProgress({ bytes: Number(match[1]), totalBytes: Number(match[2]) })
      }
    })
    child.on('error', (error) => {
      const message = String(error?.code || error?.message || error)
      finish(reject, new DownloadError('代理下载子进程启动失败：' + message, 'github/proxy-node'))
    })
    child.on('close', (code) => {
      const payload = parseHelperStdout(stdout)
      if (!payload) {
        const detail = stderrTail.trim().slice(-400)
        finish(reject, new DownloadError('代理下载子进程没有返回结果（退出码 ' + code + '）' + (detail ? '：' + detail : ''), 'github/proxy-failed'))
        return
      }
      finish(resolve, payload)
    })
  })
}

/** 直连探测：任何 HTTP 状态码都算“网络可达”，只有网络错误/超时算不可达。 */
export async function probeUrlDirect(url, { timeoutMs = 5000 } = {}) {
  const startedAt = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(500, timeoutMs))
  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: { 'user-agent': 'dsh-github-downloader-net-probe' },
    })
    return { ok: true, status: response.status, ms: Date.now() - startedAt }
  } catch (error) {
    return { ok: false, status: 0, ms: Date.now() - startedAt, error: String(error?.cause?.code || error?.message || error).slice(0, 200) }
  } finally {
    clearTimeout(timer)
  }
}
