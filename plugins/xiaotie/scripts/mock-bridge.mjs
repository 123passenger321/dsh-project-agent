#!/usr/bin/env node
/**
 * 小贴（Xiaotie）mock 桥 —— 与 SPEC 3.4 完全一致的本地 HTTP mock
 * ------------------------------------------------------------------
 * 零依赖（只用 Node 内置模块），不联网，仅监听 127.0.0.1 随机端口。
 * 用途：在没有真实 DSH 的情况下联调悬浮贴（GET /state、POST /heartbeat、POST /decision），
 *       并驱动内置演示状态机（空闲 → 工作中 → 审批请求，共 2 个演示审批）。
 *
 * 用法：
 *   node xiaotie/scripts/mock-bridge.mjs [--dir <目录>] [--stage idle|working|approval]
 *                                        [--cycle-ms 6000] [--port 0] [--verbose]
 * 退出（Ctrl+C / SIGTERM）时删除 bridge.json。
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

const VERSION = '0.1.0'
const APPROVAL_TIMEOUT_MS = 30000

function parseArgs(argv) {
  const out = { dir: '', stage: 'idle', cycleMs: 6000, port: 0, verbose: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dir') out.dir = argv[++i] || ''
    else if (a === '--stage') out.stage = argv[++i] || 'idle'
    else if (a === '--cycle-ms') out.cycleMs = Math.max(500, parseInt(argv[++i] || '6000', 10) || 6000)
    else if (a === '--port') out.port = parseInt(argv[++i] || '0', 10) || 0
    else if (a === '--verbose') out.verbose = true
    else if (a === '--help' || a === '-h') {
      console.log('用法：node mock-bridge.mjs [--dir <状态目录>] [--stage idle|working|approval] [--cycle-ms 6000] [--port 0] [--verbose]')
      process.exit(0)
    }
  }
  if (!['idle', 'working', 'approval'].includes(out.stage)) out.stage = 'idle'
  return out
}

const args = parseArgs(process.argv.slice(2))
const stateDir = path.resolve(
  args.dir ||
  process.env.DSH_XIAOTIE_DIR ||
  path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'DSH', 'Xiaotie')
)
const bridgeFile = path.join(stateDir, 'bridge.json')
const token = crypto.randomBytes(16).toString('hex')
const startedAt = Date.now()

// ---------------- 日志 ----------------
function log(...parts) {
  const ts = new Date().toISOString().replace('T', ' ').slice(0, 23)
  console.log('[' + ts + ']', ...parts)
}

// ---------------- 演示状态机 ----------------
const session = {
  sessionId: 'mock-session-0001',
  title: '小贴联调演示',
  cwd: process.cwd(),
  running: false,
  phase: 'idle',
  activity: '空闲',
  activityAt: startedAt,
  phaseSince: startedAt,
  pendingApprovals: 0,
}

const APPROVAL_TEMPLATES = [
  {
    toolName: 'Bash',
    callId: 'call-mock-1',
    reason: '执行命令前的确认：git commit -m "小贴悬浮窗" 会写入仓库历史。',
    displayReason: '执行命令前的确认：git commit -m "小贴悬浮窗" 会写入仓库历史。',
  },
  {
    toolName: 'Write',
    callId: 'call-mock-2',
    reason: '即将覆盖文件 xiaotie/overlay/overlay.json，是否允许本次写入？',
    displayReason: '即将覆盖文件 xiaotie/overlay/overlay.json，是否允许本次写入？',
  },
]

let stage = args.stage
let stageStarted = Date.now()
let approvalsShown = 0
let pending = null
let lastHeartbeat = 0
let lastSeenAt = 0
const decidedLog = []

function setStage(next) {
  stage = next
  stageStarted = Date.now()
  session.phase = next === 'idle' ? 'idle' : 'working'
  session.phaseSince = stageStarted
  session.running = next !== 'idle'
  session.activityAt = stageStarted
  log('演示状态切换 ->', next)
}

function openApproval() {
  const tpl = APPROVAL_TEMPLATES[approvalsShown % APPROVAL_TEMPLATES.length]
  approvalsShown++
  pending = {
    id: 'mock-approval-' + approvalsShown,
    toolName: tpl.toolName,
    callId: tpl.callId,
    reason: tpl.reason,
    displayReason: tpl.displayReason,
    requestedAt: Date.now(),
    sessionId: session.sessionId,
    sessionTitle: session.title,
  }
  session.pendingApprovals = 1
  setStage('approval')
  log('新的演示审批 ->', tpl.toolName, 'id=' + pending.id)
}

function activityText() {
  const now = Date.now()
  if (pending) return '等待审批'
  if (stage === 'idle') return '空闲'
  const acts = ['生成回复', '工具完成', '收到指令', '开始本轮']
  return acts[Math.floor((now - stageStarted) / 2000) % acts.length]
}

function tick() {
  const now = Date.now()
  if (stage === 'idle' && now - stageStarted >= args.cycleMs) {
    setStage('working')
  } else if (stage === 'working' && now - stageStarted >= args.cycleMs) {
    if (approvalsShown >= 2) {
      approvalsShown = 0
      setStage('idle')
    } else {
      openApproval()
    }
  } else if (stage === 'approval' && pending && now - pending.requestedAt >= APPROVAL_TIMEOUT_MS) {
    log('演示审批超时，交还 DSH 页面：id=' + pending.id)
    pending = null
    session.pendingApprovals = 0
    setStage('working')
  }
}

// ---------------- 状态响应 ----------------
function dshExePath() {
  const candidates = [process.env.DSH_EXE_PATH, process.env.DSH_NODE_EXECUTABLE].filter(Boolean)
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c } catch { /* ignore */ }
  }
  return process.execPath
}

function buildState() {
  const now = Date.now()
  const connected = lastHeartbeat > 0 && (now - lastHeartbeat < 5000)
  const act = activityText()
  if (stage !== 'idle' || pending) {
    session.running = true
    session.phase = 'working'
  } else {
    session.running = false
    session.phase = 'idle'
  }
  session.activity = act
  session.activityAt = now
  session.pendingApprovals = pending ? 1 : 0

  const approvals = pending
    ? [{
        id: pending.id,
        toolName: pending.toolName,
        reason: pending.reason,
        displayReason: pending.displayReason,
        callId: pending.callId,
        sessionId: pending.sessionId,
        sessionTitle: pending.sessionTitle,
        requestedAt: pending.requestedAt,
        ageMs: now - pending.requestedAt,
      }]
    : []

  return {
    ok: true,
    now,
    version: VERSION,
    dsh: { pid: process.pid, exePath: dshExePath(), startedAt: new Date(startedAt).toISOString() },
    overlay: {
      connected,
      lastSeenAt: lastSeenAt ? new Date(lastSeenAt).toISOString() : null,
    },
    current: {
      sessionId: session.sessionId,
      title: session.title,
      phase: session.phase,
      running: session.running,
      activity: act,
      activityAt: session.activityAt,
      phaseSince: session.phaseSince,
      pendingApprovals: session.pendingApprovals,
    },
    sessions: [{
      sessionId: session.sessionId,
      title: session.title,
      phase: session.phase,
      running: session.running,
      activityAt: session.activityAt,
      pendingApprovals: session.pendingApprovals,
    }],
    approvals,
  }
}

// ---------------- HTTP ----------------
function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size <= 1024 * 1024) chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve({})
      try { resolve(JSON.parse(raw)) } catch { resolve({}) }
    })
    req.on('error', () => resolve({}))
  })
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const pathname = url.pathname
  if (args.verbose) log('请求', req.method, pathname)

  // /health 不需要 token（供 verify 使用）
  if (pathname === '/health') {
    return sendJson(res, 200, { ok: true, pid: process.pid, version: VERSION })
  }

  const given = String(req.headers['x-xiaotie-token'] || '')
  if (given !== token) {
    if (args.verbose) log('拒绝：token 不匹配', pathname)
    return sendJson(res, 401, { ok: false, error: 'unauthorized' })
  }

  if (req.method === 'GET' && pathname === '/state') {
    return sendJson(res, 200, buildState())
  }

  if (req.method === 'POST' && pathname === '/heartbeat') {
    const body = await readBody(req)
    lastHeartbeat = Date.now()
    lastSeenAt = lastHeartbeat
    if (args.verbose) log('心跳', JSON.stringify(body))
    return sendJson(res, 200, { ok: true, now: Date.now() })
  }

  if (req.method === 'POST' && pathname === '/decision') {
    const body = await readBody(req)
    const id = String(body.id || '')
    const decision = String(body.decision || '')
    if (!pending || pending.id !== id) {
      log('决策被拒绝（stale）：id=' + id, 'decision=' + decision)
      return sendJson(res, 409, { ok: false, error: 'stale' })
    }
    if (!['allowed-once', 'rejected'].includes(decision)) {
      return sendJson(res, 400, { ok: false, error: 'bad-decision' })
    }
    decidedLog.push({ id, decision, at: Date.now() })
    log('收到审批决定：id=' + id, 'decision=' + decision)
    pending = null
    session.pendingApprovals = 0
    setStage('working')
    return sendJson(res, 200, { ok: true })
  }

  return sendJson(res, 404, { ok: false, error: 'not-found' })
})

// ---------------- bridge.json 写入 / 清理 ----------------
function writeBridgeFile(port) {
  const payload = {
    schema: 1,
    port,
    token,
    pid: process.pid,
    startedAt: new Date(startedAt).toISOString(),
    version: VERSION,
    exePath: dshExePath(),
    pluginDir: path.resolve(process.cwd(), 'xiaotie', 'plugin'),
    overlayDir: path.resolve(process.cwd(), 'xiaotie', 'overlay'),
    profile: process.env.DSH_PROFILE_DIR || path.join(os.homedir(), '.dsh', 'profiles', 'desktop'),
  }
  fs.mkdirSync(stateDir, { recursive: true })
  const tmp = bridgeFile + '.tmp'
  const fd = fs.openSync(tmp, 'w')
  try {
    fs.writeFileSync(fd, JSON.stringify(payload, null, 2), 'utf8')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmp, bridgeFile)
  return payload
}

function cleanup() {
  try { fs.rmSync(bridgeFile, { force: true }) } catch { /* ignore */ }
}

process.on('SIGINT', () => { log('收到 SIGINT，删除 bridge.json 并退出'); cleanup(); process.exit(0) })
process.on('SIGTERM', () => { log('收到 SIGTERM，删除 bridge.json 并退出'); cleanup(); process.exit(0) })
process.on('uncaughtException', (err) => { log('未捕获异常：', err && err.stack ? err.stack : String(err)) })

server.listen(args.port, '127.0.0.1', () => {
  const port = server.address().port
  try {
    const payload = writeBridgeFile(port)
    log('========================================')
    log('小贴 mock 桥已启动')
    log('  地址：http://127.0.0.1:' + port)
    log('  token：' + token)
    log('  bridge.json：' + bridgeFile)
    log('  初始阶段：' + args.stage + '（轮转间隔 ' + args.cycleMs + 'ms，内置 2 个演示审批）')
    log('  启动提示：overlay 用 -BridgeFile "' + bridgeFile + '" 连接')
    log('  按 Ctrl+C 退出（退出时删除 bridge.json）')
    log('========================================')
    void payload
  } catch (err) {
    log('写入 bridge.json 失败：', err && err.stack ? err.stack : String(err))
    process.exit(1)
  }
  if (args.stage === 'approval') openApproval()
  setInterval(tick, 500)
})

// 进程退出兜底
process.on('exit', () => { cleanup() })
