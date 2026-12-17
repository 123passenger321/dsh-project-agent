/**
 * 小贴本地桥（SPEC 3.4）。
 *
 * 唯一职责：把 DSH Host 进程里的状态/审批暴露给同机上的 PowerShell 悬浮贴。
 *   - 只绑定 127.0.0.1:0（随机端口），仅本机可连；
 *   - 每个桥进程一个 32 hex token，请求头 x-xiaotie-token 必须匹配（GET /health 除外）；
 *   - 启动后把 {schema, port, token, pid, startedAt, version, exePath, pluginDir, overlayDir, profile}
 *     原子写入 bridge.json（写完 fsync），dispose 时删除；
 *   - 贴每 3s POST /heartbeat；最近 5s 内有 heartbeat 视为在线。
 */
import http from 'node:http'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { SCHEMA, VERSION } from './config.mjs'

/** 请求体上限，防止本机误用大包打爆内存。 */
const MAX_BODY_BYTES = 64 * 1024

function text(value) {
  return typeof value === 'string' ? value : ''
}

function wrapLogger(logger) {
  const noop = () => {}
  if (!logger || typeof logger !== 'object') return { info: noop, warn: noop, error: noop }
  return {
    info: typeof logger.info === 'function' ? logger.info.bind(logger) : noop,
    warn: typeof logger.warn === 'function' ? logger.warn.bind(logger) : noop,
    error: typeof logger.error === 'function' ? logger.error.bind(logger) : noop,
  }
}

function errorText(error) {
  if (error && typeof error.message === 'string' && error.message !== '') return error.message
  return String(error)
}

/** 生成 32 位十六进制鉴权 token（16 字节随机）。 */
export function createToken() {
  return crypto.randomBytes(16).toString('hex')
}

/** 定长比较，避免时序侧信道；长度不同直接判否。 */
function tokenMatches(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || expected === '') return false
  const left = Buffer.from(provided, 'utf8')
  const right = Buffer.from(expected, 'utf8')
  if (left.length !== right.length) return false
  try {
    return crypto.timingSafeEqual(left, right)
  } catch (error) {
    return false
  }
}

function sendJson(response, statusCode, payload) {
  const body = JSON.stringify(payload)
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  }
  if (!response.headersSent) response.writeHead(statusCode, headers)
  response.end(body)
}

/** 读取 JSON 请求体；空体当 {}。 */
function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let done = false
    request.on('data', (chunk) => {
      if (done) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        done = true
        const error = new Error('请求体过大')
        error.code = 'too-large'
        reject(error)
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (done) return
      done = true
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (raw === '') {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(raw)
        resolve(parsed && typeof parsed === 'object' ? parsed : {})
      } catch (error) {
        const failure = new Error('请求体不是合法 JSON')
        failure.code = 'bad-json'
        reject(failure)
      }
    })
    request.on('error', (error) => {
      if (done) return
      done = true
      reject(error)
    })
  })
}

/**
 * 创建本地桥（尚未监听）。
 * @param {{
 *   config?: object,
 *   status?: object,
 *   approvals?: object,
 *   questions?: object,
 *   logger?: object,
 *   now?: () => number,
 *   token?: string,
 * }} [options]
 */
export function createBridge(options) {
  const opts = options && typeof options === 'object' ? options : {}
  const config = opts.config && typeof opts.config === 'object' ? opts.config : {}
  const status = opts.status && typeof opts.status === 'object' ? opts.status : null
  const approvals = opts.approvals && typeof opts.approvals === 'object' ? opts.approvals : null
  const questions = opts.questions && typeof opts.questions === 'object' ? opts.questions : null
  const logger = wrapLogger(opts.logger)
  const clock = typeof opts.now === 'function' ? opts.now : () => Date.now()
  const token = text(opts.token) || createToken()
  const stateFile = typeof config.bridgeFile === 'string' && config.bridgeFile !== '' ? config.bridgeFile : ''
  const startedAtMs = clock()

  let server = null
  let port = 0
  let closing = null
  let overlayLastSeenAt = 0
  let overlayConnected = false
  let overlayVersion = ''

  function nowMs() {
    const value = clock()
    return Number.isFinite(value) ? Math.trunc(value) : Date.now()
  }

  function heartbeatGraceMs() {
    return Number.isFinite(config.heartbeatGraceMs) && config.heartbeatGraceMs > 0 ? Math.trunc(config.heartbeatGraceMs) : 5000
  }

  /** 在线判定：最近 heartbeatGraceMs（默认 5s）内有 heartbeat。 */
  function isOverlayOnline() {
    if (!overlayConnected || overlayLastSeenAt === 0) return false
    return nowMs() - overlayLastSeenAt <= heartbeatGraceMs()
  }

  /** POST /heartbeat：刷新在线状态。 */
  function markHeartbeat(body) {
    overlayLastSeenAt = nowMs()
    overlayConnected = true
    const version = text(body && body.version)
    if (version !== '') overlayVersion = version
    return { ok: true, now: overlayLastSeenAt }
  }

  /** 构造 GET /state 响应（纯函数式，便于单测直接调用）。 */
  function buildState() {
    const snapshot = status && typeof status.snapshot === 'function' ? status.snapshot() : { current: null, sessions: [] }
    const approvalList = approvals && typeof approvals.list === 'function' ? approvals.list() : []
    return {
      ok: true,
      now: nowMs(),
      version: VERSION,
      dsh: {
        pid: process.pid,
        exePath: process.execPath,
        startedAt: new Date(startedAtMs).toISOString(),
      },
      overlay: {
        connected: isOverlayOnline(),
        lastSeenAt: overlayLastSeenAt === 0 ? null : new Date(overlayLastSeenAt).toISOString(),
        version: overlayVersion === '' ? null : overlayVersion,
      },
      current: snapshot && snapshot.current ? snapshot.current : null,
      sessions: snapshot && Array.isArray(snapshot.sessions) ? snapshot.sessions : [],
      runningCount: snapshot && Number.isFinite(snapshot.runningCount) ? snapshot.runningCount : 0,
      completed: snapshot && snapshot.completed ? snapshot.completed : null,
      approvals: Array.isArray(approvalList) ? approvalList : [],
      question: questions && typeof questions.current === 'function' ? questions.current() : null,
    }
  }

  /** bridge.json 内容。 */
  function bridgePayload() {
    return {
      schema: SCHEMA,
      port,
      token,
      pid: process.pid,
      startedAt: new Date(startedAtMs).toISOString(),
      version: VERSION,
      exePath: process.execPath,
      pluginDir: text(config.pluginDir),
      overlayDir: text(config.overlayDir),
      profile: text(config.profile) || null,
    }
  }

  /** 原子写 bridge.json 并 fsync，保证贴不会读到半截 JSON。 */
  function writeStateFile() {
    if (stateFile === '') return false
    fs.mkdirSync(path.dirname(stateFile), { recursive: true })
    const temporary = stateFile + '.tmp'
    const body = JSON.stringify(bridgePayload(), null, 2) + '\n'
    const fd = fs.openSync(temporary, 'w')
    try {
      fs.writeFileSync(fd, body, 'utf8')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(temporary, stateFile)
    return true
  }

  /** 只删除属于自己的 bridge.json，避免误删另一个 DSH 实例的文件。 */
  function removeStateFile() {
    if (stateFile === '') return false
    let removed = false
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
      if (parsed && parsed.pid === process.pid && Number(parsed.port) === port) {
        fs.unlinkSync(stateFile)
        removed = true
      }
    } catch (error) {
      // 文件不存在 / 不是合法 JSON：都不是本进程写的，保留原样
    }
    try {
      fs.unlinkSync(stateFile + '.tmp')
    } catch (error) {
      // 没有临时文件就忽略
    }
    return removed
  }

  async function handleRequest(request, response) {
    let url
    try {
      url = new URL(request.url || '/', 'http://127.0.0.1')
    } catch (error) {
      sendJson(response, 400, { ok: false, error: 'bad-request' })
      return
    }
    const pathname = url.pathname.replace(/\/+$/, '') || '/'
    const method = String(request.method || 'GET').toUpperCase()

    // GET /health 不校验 token：verify 脚本与贴的重连探测都用它
    if (pathname === '/health') {
      if (method !== 'GET') {
        sendJson(response, 405, { ok: false, error: 'method-not-allowed' })
        return
      }
      sendJson(response, 200, { ok: true, pid: process.pid, version: VERSION })
      return
    }

    if (!tokenMatches(request.headers['x-xiaotie-token'], token)) {
      sendJson(response, 401, { ok: false, error: 'unauthorized' })
      return
    }

    if (pathname === '/state') {
      if (method !== 'GET') {
        sendJson(response, 405, { ok: false, error: 'method-not-allowed' })
        return
      }
      sendJson(response, 200, buildState())
      return
    }

    if (pathname === '/heartbeat') {
      if (method !== 'POST') {
        sendJson(response, 405, { ok: false, error: 'method-not-allowed' })
        return
      }
      let body
      try {
        body = await readJsonBody(request)
      } catch (error) {
        sendJson(response, 400, { ok: false, error: error && error.code === 'too-large' ? 'payload-too-large' : 'bad-request' })
        return
      }
      sendJson(response, 200, markHeartbeat(body))
      return
    }

    if (pathname === '/decision') {
      if (method !== 'POST') {
        sendJson(response, 405, { ok: false, error: 'method-not-allowed' })
        return
      }
      let body
      try {
        body = await readJsonBody(request)
      } catch (error) {
        sendJson(response, 400, { ok: false, error: error && error.code === 'too-large' ? 'payload-too-large' : 'bad-request' })
        return
      }
      const id = text(body && body.id)
      const decision = text(body && body.decision)
      if (id === '' || (decision !== 'allowed-once' && decision !== 'rejected')) {
        sendJson(response, 400, { ok: false, error: 'bad-request' })
        return
      }
      const accepted = approvals && typeof approvals.resolveDecision === 'function'
        ? approvals.resolveDecision(id, decision)
        : false
      if (!accepted) {
        sendJson(response, 409, { ok: false, error: 'stale' })
        return
      }
      sendJson(response, 200, { ok: true })
      return
    }

    if (pathname === '/answer') {
      if (method !== 'POST') {
        sendJson(response, 405, { ok: false, error: 'method-not-allowed' })
        return
      }
      let body
      try {
        body = await readJsonBody(request)
      } catch (error) {
        sendJson(response, 400, { ok: false, error: error && error.code === 'too-large' ? 'payload-too-large' : 'bad-request' })
        return
      }
      const id = text(body && body.id)
      const selected = Array.isArray(body && body.selected)
        ? body.selected.filter((item) => typeof item === 'string' && item !== '')
        : []
      if (id === '' || selected.length === 0) {
        sendJson(response, 400, { ok: false, error: 'bad-request' })
        return
      }
      const accepted = questions && typeof questions.answer === 'function'
        ? questions.answer(id, selected)
        : false
      if (!accepted) {
        sendJson(response, 409, { ok: false, error: 'stale' })
        return
      }
      sendJson(response, 200, { ok: true })
      return
    }

    if (pathname === '/question-release') {
      if (method !== 'POST') {
        sendJson(response, 405, { ok: false, error: 'method-not-allowed' })
        return
      }
      let body
      try {
        body = await readJsonBody(request)
      } catch (error) {
        sendJson(response, 400, { ok: false, error: error && error.code === 'too-large' ? 'payload-too-large' : 'bad-request' })
        return
      }
      const id = text(body && body.id)
      if (id === '') {
        sendJson(response, 400, { ok: false, error: 'bad-request' })
        return
      }
      const released = questions && typeof questions.release === 'function'
        ? questions.release(id)
        : false
      if (!released) {
        sendJson(response, 409, { ok: false, error: 'stale' })
        return
      }
      sendJson(response, 200, { ok: true })
      return
    }

    sendJson(response, 404, { ok: false, error: 'not-found' })
  }

  /** 启动监听并写 bridge.json。 */
  async function start() {
    if (server) return { port, token }
    const instance = http.createServer((request, response) => {
      handleRequest(request, response).catch((error) => {
        logger.warn('[小贴] 桥请求处理失败：' + errorText(error))
        try {
          if (!response.headersSent) sendJson(response, 500, { ok: false, error: 'internal-error' })
          else response.end()
        } catch (nested) {
          // 连接可能已断开，忽略
        }
      })
    })
    instance.keepAliveTimeout = 5000
    instance.headersTimeout = 15000
    instance.on('clientError', (error, socket) => {
      try {
        socket.destroy()
      } catch (nested) {
        // 忽略
      }
    })

    await new Promise((resolve, reject) => {
      const onError = (error) => {
        instance.removeListener('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        instance.removeListener('error', onError)
        resolve()
      }
      instance.once('error', onError)
      instance.once('listening', onListening)
      instance.listen(0, '127.0.0.1')
    })

    server = instance
    const address = instance.address()
    port = address && typeof address === 'object' ? address.port : 0
    writeStateFile()
    logger.info('[小贴] 本地桥已启动：127.0.0.1:' + port)
    return { port, token }
  }

  /** 关闭监听并删除 bridge.json；可重复调用。 */
  async function dispose() {
    if (closing) return closing
    closing = (async () => {
      const instance = server
      server = null
      if (instance) {
        await new Promise((resolve) => {
          let settled = false
          const finish = () => {
            if (settled) return
            settled = true
            resolve()
          }
          try {
            if (typeof instance.closeAllConnections === 'function') instance.closeAllConnections()
            instance.close(() => finish())
            const timer = setTimeout(finish, 1000)
            if (timer && typeof timer.unref === 'function') timer.unref()
          } catch (error) {
            finish()
          }
        })
      }
      removeStateFile()
      overlayConnected = false
      overlayLastSeenAt = 0
      port = 0
      logger.info('[小贴] 本地桥已关闭')
    })()
    return closing
  }

  return {
    start,
    dispose,
    buildState,
    bridgePayload,
    markHeartbeat,
    isOverlayOnline,
    writeStateFile,
    removeStateFile,
    get port() {
      return port
    },
    get token() {
      return token
    },
    get stateFile() {
      return stateFile
    },
  }
}
