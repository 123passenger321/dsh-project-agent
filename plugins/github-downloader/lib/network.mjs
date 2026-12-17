/**
 * 网络路由：直连优先，GitHub 域名直连不通时自动拉起/复用 Clash，再走代理。
 *
 * 设计取舍：
 *   - 只对 GitHub 相关域名做“先探测再决定”，其它域名仍直连；
 *   - 探测结果按主机缓存 10 分钟，避免每个文件都多等 4 秒；
 *   - 代理调用全部落在一个 Node 24 子进程里（见 proxyfetch.mjs），
 *     所以宿主 Node 版本不影响能力。
 */
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { DownloadError } from './errors.mjs'
import {
  DEFAULT_CLASH_PORT,
  detectClash,
  ensureClash,
  findNode24,
  isGithubHost,
  probeUrlDirect,
  runProxyHelper,
} from './proxy.mjs'

const HEALTH_TTL_MS = 10 * 60 * 1000

export function createNetworkRouter({
  settings = {},
  homeDir = '',
  logger = null,
  onEvent = null,
  ttlMs = HEALTH_TTL_MS,
  probeImpl = probeUrlDirect,
  ensureImpl = ensureClash,
  nodeFinder = findNode24,
  helper = runProxyHelper,
} = {}) {
  const config = settings || {}
  const health = new Map()
  let lastState = { installed: false, exe: '', port: Number(config.port) || DEFAULT_CLASH_PORT, running: false }

  function mode() {
    if (config.mode === 'direct') return 'direct'
    if (config.mode === 'proxy') return 'proxy'
    return 'auto'
  }

  function emit(event) {
    if (typeof onEvent !== 'function') return
    try {
      onEvent({ at: new Date().toISOString(), ...event })
    } catch {
      /* 事件写不进去不影响请求 */
    }
  }

  async function status() {
    const state = await detectClash({ exe: config.exe || '', port: Number(config.port) || 0, homeDir })
    lastState = state
    return {
      mode: mode(),
      autoStart: config.autoStart !== false,
      installed: state.installed,
      exe: state.exe,
      port: state.port,
      running: state.running,
      proxyUrl: state.running ? 'http://127.0.0.1:' + state.port : '',
    }
  }

  async function ensure() {
    if (mode() === 'direct') return null
    const state = await ensureImpl({
      exe: config.exe || '',
      port: Number(config.port) || 0,
      homeDir,
      autoStart: config.autoStart !== false,
      logger,
    })
    lastState = state
    if (!state || !state.running) return null
    if (state.started) {
      emit({ kind: 'net', action: 'clash-started', port: state.port, exe: state.exe, startedMs: state.startedMs || 0 })
    }
    return { port: state.port, proxyUrl: 'http://127.0.0.1:' + state.port }
  }

  async function hostReachable(host) {
    const cached = health.get(host)
    if (cached && Date.now() - cached.at < ttlMs) return cached.ok
    const result = await probeImpl('https://' + host + '/', { timeoutMs: 4500 })
    health.set(host, { at: Date.now(), ok: Boolean(result.ok) })
    emit({ kind: 'net', action: 'probe', host, ok: Boolean(result.ok), ms: result.ms || 0, status: result.status || 0, error: result.error || '' })
    return Boolean(result.ok)
  }

  async function preferFor(url) {
    if (mode() === 'direct') return false
    let parsed
    try {
      parsed = new URL(String(url))
    } catch {
      return false
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
    if (!isGithubHost(parsed.hostname)) return false
    if (mode() === 'proxy') {
      const route = await ensure()
      return Boolean(route)
    }
    if (await hostReachable(parsed.hostname)) return false
    const route = await ensure()
    return Boolean(route)
  }

  async function requireProxy() {
    const route = await ensure()
    if (!route) {
      throw new DownloadError(
        mode() === 'direct'
          ? '网络模式是「直连」，已跳过 Clash 代理。'
          : mode() === 'proxy'
            ? '网络模式是「全部走 Clash」，但 Clash 代理不可用（未安装、未启动或端口未监听）。'
            : '直连失败，且 Clash 代理不可用（未安装、未启动或端口未监听）。',
        'github/proxy-unavailable',
      )
    }
    return route
  }

  async function proxyDownload(url, out, { headers = {}, timeoutMs = 60000, signal, onProgress } = {}) {
    const route = await requireProxy()
    const node = await nodeFinder()
    if (!node) {
      throw new DownloadError(
        '直连失败，且本机找不到 Node 24（代理下载依赖 NODE_USE_ENV_PROXY）。可在设置里填 DSH_NODE_BIN。',
        'github/proxy-node-missing',
      )
    }
    emit({ kind: 'net', action: 'download-via-clash', url: String(url), port: route.port })
    const payload = await helper({ url, out, headers, timeoutMs, signal, onProgress, bin: node.bin, proxyUrl: route.proxyUrl })
    return { ...payload, proxyPort: route.port, nodeVersion: node.version }
  }

  async function proxyFetchText(url, { headers = {}, timeoutMs = 60000, signal } = {}) {
    const route = await requireProxy()
    const node = await nodeFinder()
    if (!node) {
      throw new DownloadError('直连失败，且本机找不到 Node 24（代理请求依赖 NODE_USE_ENV_PROXY）。', 'github/proxy-node-missing')
    }
    const temp = path.join(os.tmpdir(), 'ghd-proxy-' + randomUUID().slice(0, 8) + '.tmp')
    try {
      const payload = await helper({ url, out: temp, headers, timeoutMs, signal, bin: node.bin, proxyUrl: route.proxyUrl })
      let body = ''
      if (payload.ok) body = await fsp.readFile(temp, 'utf8')
      return { ...payload, body, proxyPort: route.port, nodeVersion: node.version }
    } finally {
      await fsp.rm(temp, { force: true }).catch(() => {})
    }
  }

  async function gitEnv() {
    const route = await ensure()
    if (!route) return {}
    return {
      HTTPS_PROXY: route.proxyUrl,
      HTTP_PROXY: route.proxyUrl,
      ALL_PROXY: route.proxyUrl,
      NO_PROXY: '',
    }
  }

  return {
    get mode() {
      return mode()
    },
    get autoStart() {
      return config.autoStart !== false
    },
    get enabled() {
      return mode() !== 'direct'
    },
    status,
    ensure,
    preferFor,
    proxyDownload,
    proxyFetchText,
    gitEnv,
    emit,
    get lastState() {
      return lastState
    },
  }
}
