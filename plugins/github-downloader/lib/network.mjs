/**
 * 网络路由：纯直连，不再使用 Clash Verge。
 *
 * 2026-12-19 移除 Clash 兜底：
 *   - 旧行为在 GitHub 直连失败时自动启动 Clash Verge；它的 TUN 虚拟网卡 + 系统代理接管整机流量，
 *     订阅节点失效时把 DSH 自己的模型请求（api.deepseek.com）一并打断，报
 *     "DeepSeek Messages transport failed"；
 *   - 现在探测、下载、克隆都只走直连；raw.githubusercontent.com 不可达时由 download.mjs
 *     自动改用 GitHub 官方 Contents / Blobs API；
 *   - ensure() 永远返回 null，本模块不会启动任何进程，也不再读取或探测 Clash。
 */
import { DownloadError } from './errors.mjs'

const DIRECT_STATE = Object.freeze({ installed: false, exe: '', port: 0, running: false })

export function createNetworkRouter({ onEvent = null } = {}) {
  function emit(event) {
    if (typeof onEvent !== 'function') return
    try {
      onEvent({ at: new Date().toISOString(), ...event })
    } catch {
      /* 事件写不进去不影响请求 */
    }
  }

  async function status() {
    return {
      mode: 'direct',
      autoStart: false,
      installed: false,
      exe: '',
      port: 0,
      running: false,
      proxyUrl: '',
      fallback: 'direct',
    }
  }

  return {
    get mode() {
      return 'direct'
    },
    get autoStart() {
      return false
    },
    get enabled() {
      return false
    },
    status,
    async ensure() {
      return null
    },
    async preferFor() {
      return false
    },
    async proxyDownload() {
      throw new DownloadError('Clash 代理兜底已移除，只走直连；raw 不可达时会自动改用 GitHub 官方 API。', 'github/proxy-removed')
    },
    async proxyFetchText() {
      throw new DownloadError('Clash 代理兜底已移除，只走直连；raw 不可达时会自动改用 GitHub 官方 API。', 'github/proxy-removed')
    },
    async gitEnv() {
      return {}
    },
    emit,
    get lastState() {
      return { ...DIRECT_STATE }
    },
  }
}
