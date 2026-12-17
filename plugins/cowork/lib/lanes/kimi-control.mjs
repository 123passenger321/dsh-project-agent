/**
 * cowork/lib/lanes/kimi-control.mjs — Kimi Work 本机控制车道
 *
 * 复用正在运行的 Kimi Work 登录态，通过官方 control.v1 创建独立会话、发送文本、
 * 等待同一 turnId 的 complete/error/cancelled 事件。不操作窗口，不使用 OCR。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { connectKimiControl } from './kimi-control-transport.mjs'

const DEFAULT_TIMEOUT_MS = 240000
const DEFAULT_CONNECT_TIMEOUT_MS = 10000
const REQUIRED_FEATURES = [
  'conversations.create',
  'conversations.send',
  'conversations.cancel',
  'conversations.getMessages',
  'conversations.message.complete',
  'conversations.message.error',
  'conversations.message.cancelled',
]
const TEXT_ONLY_INSTRUCTIONS = [
  '你是 DSH Cowork 的 Kimi 推理车道。每次调用都是彼此独立的任务。',
  '只生成当前用户请求的最终正文；不要复述任务，不要描述内部流程。',
  '你自身没有 DSH 的工具权限。需要调用 DSH 的插件、技能、集群或目标（检索会话、跑命令、读写文件等）时，' +
    '在正文之后另起一段，按下列格式点名，由 DSH 侧替你执行并把结果回喂给你：',
  'COWORK-TOOLS',
  '- tool: <插件/技能/命令名>',
  '  args: {"键":"值"}',
  '  why: <为什么需要、期望拿到什么>',
  '不需要能力时不要写这一段；同一次调用最多点名 3 条。',
].join('\n')

function positiveInteger(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

function errorText(error) {
  return error && error.message ? String(error.message) : String(error || '未知错误')
}

function laneError(message, kind, retryable) {
  const error = new Error(message)
  error.kind = kind
  error.retryable = retryable === true
  return error
}

function defaultEndpointFile(definition, options) {
  const explicit = [definition.endpointFile, options.endpointFile, process.env.KIMI_CONTROL_ENDPOINT_FILE]
  for (const item of explicit) if (typeof item === 'string' && item.trim()) return path.resolve(item.trim())
  if (process.env.DAIMON_CONFIG_PATH) {
    return path.join(path.dirname(process.env.DAIMON_CONFIG_PATH), 'agents', 'main', 'state-root.lock')
  }
  if (process.env.KIMI_SHARE_DIR) {
    return path.join(process.env.KIMI_SHARE_DIR, 'daimon', 'agents', 'main', 'state-root.lock')
  }
  return path.join(os.homedir(), '.kimi', 'daimon', 'agents', 'main', 'state-root.lock')
}

function readEndpoint(definition, options) {
  if (definition.endpoint && typeof definition.endpoint === 'object') {
    return { url: definition.endpoint.url, token: definition.endpoint.token }
  }
  const file = defaultEndpointFile(definition, options)
  let lock
  try {
    lock = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    throw laneError('无法读取 Kimi Work 本机端点文件「' + file + '」：' + errorText(error), 'endpoint', false)
  }
  const endpoint = lock && lock.controlEndpoint
  const auth = endpoint && endpoint.auth
  if (!endpoint || !endpoint.url || !auth || !auth.token) {
    throw laneError('Kimi Work 尚未发布本机控制端点；请确认客户端正在运行且 control 已启用', 'endpoint', false)
  }
  if (auth.mode && auth.mode !== 'loopback-dev-token') {
    throw laneError('不支持的 Kimi 控制认证模式：' + String(auth.mode), 'endpoint', false)
  }
  return { url: endpoint.url, token: auth.token, file: file }
}

/** 从控制消息中提取可见正文；thinking / tool / 元数据均不混入答案。 */
export function extractKimiMessageText(message) {
  if (!message || typeof message !== 'object') return ''
  if (typeof message.text === 'string') return message.text.trim()
  if (typeof message.content === 'string') return message.content.trim()
  const parts = Array.isArray(message.parts) ? message.parts : (Array.isArray(message.content) ? message.content : [])
  const texts = []
  for (const part of parts) {
    if (!part || typeof part !== 'object' || typeof part.text !== 'string') continue
    const kind = String(part.kind || part.type || 'text').toLowerCase()
    if (kind.includes('thinking') || kind.includes('reason') || kind.includes('tool')) continue
    texts.push(part.text)
  }
  return texts.join('\n').trim()
}

function conversationKeyOf(createResult) {
  return String(createResult && createResult.conversation && createResult.conversation.conversationKey ||
    createResult && createResult.conversationKey || '')
}

function isMatchingTurn(params, conversationKey, turnId) {
  if (!params || params.conversationKey !== conversationKey) return false
  if (!turnId) return true
  return params.turnId === turnId
}

/**
 * def 支持：endpointFile / endpoint（测试注入）/ model / timeoutMs / connectTimeoutMs /
 *           permissionMode（默认 manual）/ thinkingLevel / archiveAfter（默认 false）。
 * opts 支持：endpointFile / cwd / connect（测试注入）。
 */
export function createKimiControlLane(def, opts) {
  const definition = def || {}
  const options = opts || {}
  const id = String(definition.id || 'kimi-control')
  const label = String(definition.label || 'Kimi Work 本机车道')
  const model = String(definition.model || 'Kimi Work（当前模型）')
  const timeoutMs = positiveInteger(definition.timeoutMs, DEFAULT_TIMEOUT_MS)
  const connectTimeoutMs = positiveInteger(definition.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS)
  const connectImpl = typeof options.connect === 'function' ? options.connect : connectKimiControl

  async function open(onNotification) {
    const endpoint = readEndpoint(definition, options)
    return connectImpl(endpoint, { timeoutMs: connectTimeoutMs, onNotification })
  }

  async function available() {
    let connection
    try {
      connection = await open(function () {})
      const capabilities = await connection.request('capabilities.get', {}, { timeoutMs: connectTimeoutMs })
      const features = new Set(capabilities && Array.isArray(capabilities.features) ? capabilities.features : [])
      const missing = REQUIRED_FEATURES.filter((name) => !features.has(name))
      if (missing.length) {
        return { ok: false, detail: 'Kimi 控制端缺少能力：' + missing.join(' / '), model }
      }
      return { ok: true, detail: 'Kimi Work 本机控制通道就绪（control.v1，无窗口 / 无 OCR）', model }
    } catch (error) {
      return { ok: false, detail: errorText(error), model }
    } finally {
      if (connection) connection.close()
    }
  }

  async function complete(request) {
    const req = request || {}
    if (req.signal && req.signal.aborted) throw laneError('Kimi 本机调用已取消', 'aborted', false)
    const startedAt = Date.now()
    const requestId = 'COWORK-' + randomUUID()
    const sessionKey = 'cowork-' + randomUUID()
    const instructions = TEXT_ONLY_INSTRUCTIONS + (req.system ? '\n\n【本侧角色】\n' + String(req.system) : '')
    let connection
    let conversationKey = ''
    let turnId = ''
    let timer = null
    let settleTurn
    let rejectTurn
    let queuedNotifications = []
    const turnPromise = new Promise((resolve, reject) => { settleTurn = resolve; rejectTurn = reject })

    async function cancelTurn() {
      if (!connection || !conversationKey) return
      try {
        await connection.request('conversations.cancel', { conversationKey }, { timeoutMs: 5000 })
      } catch { /* 超时时保留原错误 */ }
    }

    function onNotification(message) {
      const params = message && message.params
      if (!isMatchingTurn(params, conversationKey, turnId)) return
      if (!turnId) {
        queuedNotifications.push(message)
        return
      }
      if (message.method === 'conversations.message.complete') {
        const assistant = params.message
        if (assistant && assistant.role && assistant.role !== 'assistant') return
        const text = extractKimiMessageText(assistant)
        if (!text) {
          rejectTurn(laneError('Kimi 本轮 complete 事件没有可见正文', 'empty', true))
          return
        }
        settleTurn({ text, message: assistant })
      } else if (message.method === 'conversations.message.error') {
        const detail = params.error && (params.error.message || params.error.code) || '未知错误'
        rejectTurn(laneError('Kimi 本轮生成失败：' + detail, 'turn', true))
      } else if (message.method === 'conversations.message.cancelled') {
        rejectTurn(laneError('Kimi 本轮生成已取消', 'cancelled', false))
      } else if (message.method === 'interaction.pending') {
        rejectTurn(laneError('Kimi 本轮请求了工具权限；Cowork 文本车道已终止等待，请改用纯文本子任务', 'interaction', false))
      }
    }

    try {
      connection = await open(onNotification)
      const created = await connection.request('conversations.create', {
        sessionKey,
        activate: false,
        origin: 'client',
        clientInstructions: instructions,
      }, { timeoutMs: connectTimeoutMs })
      conversationKey = conversationKeyOf(created)
      if (!conversationKey) throw laneError('Kimi 新建会话响应缺少 conversationKey', 'protocol', false)
      const accepted = await connection.request('conversations.send', {
        conversationKey,
        text: '【' + requestId + '】\n' + String(req.prompt || ''),
        permissionMode: String(definition.permissionMode || 'manual'),
        ...(definition.thinkingLevel ? { thinkingLevel: String(definition.thinkingLevel) } : {}),
        agentSwarm: false,
      }, { timeoutMs: connectTimeoutMs })
      if (!accepted || accepted.accepted !== true || !accepted.turnId) {
        throw laneError('Kimi 未接受本轮消息或响应缺少 turnId', 'protocol', true)
      }
      turnId = String(accepted.turnId)
      const queued = queuedNotifications
      queuedNotifications = []
      for (const notification of queued) onNotification(notification)
      timer = setTimeout(() => {
        rejectTurn(laneError('Kimi 本轮生成超时（' + timeoutMs + 'ms）', 'timeout', true))
      }, timeoutMs)
      if (req.signal && typeof req.signal.addEventListener === 'function') {
        req.signal.addEventListener('abort', () => {
          rejectTurn(laneError('Kimi 本机调用已取消', 'aborted', false))
        }, { once: true })
      }
      const result = await turnPromise
      if (definition.archiveAfter === true) {
        try { await connection.request('conversations.archive', { conversationKey }, { timeoutMs: 5000 }) } catch { /* 不影响已完成的回答 */ }
      }
      return {
        text: result.text,
        usage: result.message && result.message.usage ? result.message.usage : { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        model: String(result.message && result.message.model || model),
        latencyMs: Date.now() - startedAt,
        requestId,
        conversationKey,
        turnId,
        transport: 'control.v1',
        markerRequired: false,
      }
    } catch (error) {
      if (error && (error.kind === 'timeout' || error.kind === 'aborted')) await cancelTurn()
      if (error && error.kind) throw error
      throw laneError('Kimi Work 本机调用失败：' + errorText(error), 'control', true)
    } finally {
      if (timer) clearTimeout(timer)
      if (connection) connection.close()
    }
  }

  return { id, label, kind: 'kimi-control', model, available, complete }
}
