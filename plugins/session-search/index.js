// @local/dsh-session-search — 对话搜索（右侧栏面板）。
// 解决的问题：用户在 DSH 里想找「之前某次对话说过什么」，只能翻侧栏一个个点开。
// 做法：后台给当前工作区的全部会话建一份「纯文本索引」（只留对话正文，跳过理由/大块工具输出），
// 面板里输入关键词即可秒出命中片段；点击可展开原文片段、复制会话 id。
// 只读：不写会话日志，索引单独落在 %DSH_HOME%/session-search/。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

export const name = 'dsh-session-search'
export const VERSION = '0.1.0'

const API_PATH = '/api/session-search'
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const HOME = path.join(os.homedir(), '.dsh')
const SESSIONS_ROOT = path.join(HOME, 'sessions')
const INDEX_DIR = path.join(HOME, 'session-search')
const MAX_TEXT = 120000
const SNIPPET_RADIUS = 70
const MAX_RESULTS = 60
const INDEX_VERSION = 4
// 每轮都会注入的样板文本：不参与索引，否则几乎每个会话都能命中任何词。
const BOILERPLATE = [
  '<system-reminder>',
  '# Context pack',
  'This is an automatically generated checkpoint',
  '【笔记本】用户的长期指令',
  'The handoff file is longer',
]

// 每个工作区一份索引：`index-<工作区目录名>.json`（工作区可能有多个）。
function indexPathFor(dir) {
  const name = dir ? path.basename(dir).replace(/[^A-Za-z0-9._-]/g, '_') : 'default'
  return path.join(INDEX_DIR, 'index-' + name + '.json')
}

const state = {
  sessions: new Map(), // sessionId -> { mtime, size, title, turns, firstAt, lastAt, text, userText }
  dir: null, // 当前索引对应的「工作区」会话目录
  loadedFor: null, // 已加载索引的工作区目录
  progress: { done: 0, total: 0, startedAt: 0, finishedAt: 0, error: '' },
  building: false,
  stale: false,
  lastSaveAt: 0,
}

function json(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

function messageOf(error) {
  return error && typeof error.message === 'string' ? error.message : String(error)
}

// —— 会话文件读取 ——
function zstdFrames(buf) {
  const frames = []
  let pos = 0
  while (pos < buf.length) {
    let next = buf.indexOf(MAGIC, pos + 4)
    let ok = false
    while (next !== -1) {
      try {
        frames.push(zlib.zstdDecompressSync(buf.subarray(pos, next)))
        pos = next
        ok = true
        break
      } catch { next = buf.indexOf(MAGIC, next + 4) }
    }
    if (!ok) {
      frames.push(zlib.zstdDecompressSync(buf.subarray(pos)))
      pos = buf.length
    }
  }
  return frames
}

export function readSession(file) {
  const frames = zstdFrames(fs.readFileSync(file))
  let header = null
  try { header = JSON.parse(frames[0].toString('utf8')) } catch { header = null }
  const body = Buffer.concat(frames.slice(1)).toString('utf8')
  const events = []
  for (const line of body.split('\n')) {
    const text = line.trim()
    if (!text) continue
    try { events.push(JSON.parse(text)) } catch { /* skip torn line */ }
  }
  return { header, events }
}

function readEvents(file) {
  return readSession(file).events
}

function partsText(parts) {
  if (!Array.isArray(parts)) return ''
  const out = []
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue
    if (part.type === 'text' && typeof part.text === 'string') out.push(part.text)
  }
  return out.join('\n')
}

function normalize(text) {
  return String(text).replace(/\s+/g, ' ').trim()
}

// 去掉每轮注入的样板段（上下文包 / system-reminder / 压缩摘要），只留人真正说的话。
function deboilerplate(text) {
  if (!text) return ''
  let out = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ')
  for (const marker of BOILERPLATE) {
    const at = out.indexOf(marker)
    if (at >= 0) out = out.slice(0, at)
  }
  return normalize(out)
}

function clip(text, max) {
  return text.length > max ? text.slice(0, max) : text
}

export function extractSession(events, header) {
  let title = ''
  let turns = 0
  let firstAt = 0
  let lastAt = 0
  const chunks = []
  const userChunks = []
  let turn = 0
  const origin = header && typeof header.origin === 'string' ? header.origin : ''
  // 目录名可能带 `session-` 前缀，`header.id` 才是 DSH 认的规范会话 id（跳转要用它）。
  const id = header && typeof header.id === 'string' && header.id ? header.id : ''

  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    const type = event.type
    const data = event.data
    if (typeof event.time === 'number') {
      if (!firstAt) firstAt = event.time
      lastAt = event.time
    }
    if (data && typeof data.turn === 'number') turn = data.turn
    if (type === 'turn/start') { turns = Math.max(turns, Number(data && data.turn) || 0); continue }
    if (type === 'session/title' && data && typeof data.title === 'string' && data.title.trim()) { title = data.title.trim(); continue }
    if (!data || typeof data !== 'object') continue

    if (type === 'user/message') {
      const text = deboilerplate(partsText(data.content))
      if (text) {
        const clipped = clip(text, 8000)
        chunks.push({ turn, role: '你', seq: event.seq, text: clipped })
        userChunks.push(clipped)
      }
    } else if (type === 'assistant/message') {
      const message = data.message || data
      const text = normalize(partsText(message && message.content))
      if (text) chunks.push({ turn, role: 'DSH', seq: event.seq, text: clip(text, 8000) })
    } else if (type === 'tool/call') {
      const args = typeof data.arguments === 'string' ? data.arguments : ''
      const text = normalize(String(data.name || '') + ' ' + clip(args, 400))
      if (text) chunks.push({ turn, role: '工具', seq: event.seq, text })
    } else if (type === 'tool/result') {
      const message = data.message || data
      const text = normalize(clip(partsText(message && message.content), 300))
      if (text) chunks.push({ turn, role: '结果', seq: event.seq, text })
    }
  }

  let text = chunks.map((chunk) => `[${chunk.seq}|${chunk.turn}] ${chunk.role}: ${chunk.text}`).join('\n')
  if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT * 0.8) + '\n…\n' + text.slice(-MAX_TEXT * 0.2)
  return { id, origin, title, turns, firstAt, lastAt, text, userText: userChunks.join('\n').slice(0, 40000), chars: text.length }
}

// —— 工作区定位 ——
function newestWorkspaceDir() {
  let best = null
  try {
    for (const entry of fs.readdirSync(SESSIONS_ROOT, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = path.join(SESSIONS_ROOT, entry.name)
      const stat = fs.statSync(dir)
      if (!best || stat.mtimeMs > best.mtime) best = { dir, mtime: stat.mtimeMs }
    }
  } catch { /* no sessions yet */ }
  return best ? best.dir : null
}

// 会话目录名有两种历史写法：`<uuid>` 与 `session-<uuid>`，两种都要认。
function sessionIdCandidates(sessionId) {
  const id = String(sessionId || '')
  if (!id) return []
  const bare = id.replace(/^session-/, '')
  return [...new Set([id, bare, 'session-' + bare])].filter(Boolean)
}

function workspaceDirForSession(sessionId) {
  const candidates = sessionIdCandidates(sessionId)
  if (candidates.length === 0) return newestWorkspaceDir()
  try {
    for (const entry of fs.readdirSync(SESSIONS_ROOT, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = path.join(SESSIONS_ROOT, entry.name)
      for (const candidate of candidates) {
        if (fs.existsSync(path.join(dir, candidate))) return dir
      }
    }
  } catch { /* fall through */ }
  return newestWorkspaceDir()
}

function listSessionFiles(dir) {
  const files = []
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return files }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const file = path.join(dir, entry.name, 'session.v4.jsonl.zstd')
    try {
      const stat = fs.statSync(file)
      files.push({ id: entry.name, file, mtime: stat.mtimeMs, size: stat.size })
    } catch { /* not a session */ }
  }
  files.sort((a, b) => b.mtime - a.mtime)
  return files
}

// —— 索引 ——
function loadIndex(dir) {
  const target = dir || state.dir
  if (state.loadedFor === target) return
  state.loadedFor = target
  state.sessions.clear()
  state.stale = false
  if (!target) return
  try {
    const raw = JSON.parse(fs.readFileSync(indexPathFor(target), 'utf8'))
    if (!raw || raw.formatVersion !== INDEX_VERSION || !raw.sessions || typeof raw.sessions !== 'object') {
      state.stale = true
      return
    }
    for (const [id, value] of Object.entries(raw.sessions)) {
      if (!value || typeof value.text !== 'string') continue
      state.sessions.set(id, {
        mtime: Number(value.mtime) || 0,
        size: Number(value.size) || 0,
        origin: typeof value.origin === 'string' ? value.origin : '',
        title: typeof value.title === 'string' ? value.title : '',
        turns: Number(value.turns) || 0,
        firstAt: Number(value.firstAt) || 0,
        lastAt: Number(value.lastAt) || 0,
        text: value.text,
        userText: typeof value.userText === 'string' ? value.userText : '',
      })
    }
  } catch { /* first run */ }
}

function saveIndex() {
  try {
    if (!state.dir) return
    fs.mkdirSync(INDEX_DIR, { recursive: true })
    const target = indexPathFor(state.dir)
    const payload = { formatVersion: INDEX_VERSION, savedAt: Date.now(), workspace: path.basename(state.dir), sessions: Object.fromEntries(state.sessions) }
    const tmp = target + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(payload))
    fs.renameSync(tmp, target)
    state.lastSaveAt = Date.now()
  } catch { /* index is a cache; never fail the search */ }
}

/** 把索引切到某个工作区目录（会话属于哪个工作区就索引哪个）。 */
function useWorkspaceDir(dir) {
  const next = dir || state.dir || newestWorkspaceDir()
  if (!next) return null
  if (next !== state.dir) {
    state.dir = next
    state.loadedFor = null
    state.sessions.clear()
    state.stale = false
    state.progress = { done: 0, total: 0, startedAt: 0, finishedAt: 0, error: '' }
  }
  loadIndex(next)
  return next
}

async function buildIndex(force) {
  if (state.building) return
  const dir = useWorkspaceDir(state.dir)
  const rebuild = force === true || state.stale === true
  state.building = true
  try {
    if (!dir) { state.progress = { done: 0, total: 0, startedAt: Date.now(), finishedAt: Date.now(), error: 'no workspace sessions' }; return }
    const files = listSessionFiles(dir)
    state.progress = { done: 0, total: files.length, startedAt: Date.now(), finishedAt: 0, error: '' }
    const seen = new Set()
    let sinceSave = 0
    for (const item of files) {
      seen.add(item.id)
      const cached = state.sessions.get(item.id)
      if (!rebuild && cached && cached.mtime === item.mtime && cached.size === item.size) {
        state.progress.done += 1
        continue
      }
      try {
        const session = readSession(item.file)
        const extracted = extractSession(session.events, session.header)
        // 子代理会话是执行脚手架，不是用户自己的对话，不进索引。
        if (extracted.origin === 'subagent') state.sessions.delete(item.id)
        else state.sessions.set(item.id, { mtime: item.mtime, size: item.size, ...extracted })
        sinceSave += 1
        if (sinceSave >= 20) { saveIndex(); sinceSave = 0 }
      } catch { /* skip unreadable session */ }
      state.progress.done += 1
      await new Promise((resolve) => setImmediate(resolve))
    }
    for (const id of [...state.sessions.keys()]) if (!seen.has(id)) state.sessions.delete(id)
    state.progress.finishedAt = Date.now()
    state.stale = false
    saveIndex()
  } catch (error) {
    state.progress.error = messageOf(error)
  } finally {
    state.building = false
  }
}

// —— 检索 ——
function countIn(haystack, term) {
  if (!term) return 0
  let count = 0
  let at = haystack.indexOf(term)
  while (at !== -1) { count += 1; at = haystack.indexOf(term, at + term.length) }
  return count
}

export function searchIndex(sessions, query, options) {
  const limit = Math.max(1, Math.min(MAX_RESULTS, Number(options && options.limit) || 20))
  const perSession = Math.max(1, Math.min(200, Number(options && options.per) || 2))
  const ascending = !!(options && options.order === 'asc')
  const roles = Array.isArray(options && options.roles) && options.roles.length > 0 ? new Set(options.roles) : null
  const terms = String(query || '').toLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return { matched: 0, occurrences: 0, messages: 0, results: [] }
  const results = []
  let matchedSessions = 0
  let occurrences = 0
  let messagesTotal = 0
  for (const [sessionId, entry] of sessions) {
    if (!entry || !entry.text) continue
    const titleLower = (entry.title || '').toLowerCase()
    const textLower = entry.text.toLowerCase()
    const userLower = (entry.userText || '').toLowerCase()
    // 命中权重：标题 > 用户自己说的话 > 全文；每轮注入的样板已在建索引时剔除。
    let score = 0
    let hitAll = true
    for (const term of terms) {
      const inTitle = countIn(titleLower, term)
      const inUser = countIn(userLower, term)
      const inText = countIn(textLower, term)
      if (inTitle === 0 && inUser === 0 && inText === 0) { hitAll = false; break }
      score += inTitle * 60 + inUser * 8 + Math.min(inText, 40)
    }
    if (!hitAll) continue
    matchedSessions += 1
    const found = []
    const hitBySeq = new Map() // 一条消息只出一条命中（seq 唯一），重复命中记到 count 上
    const text = entry.text
    const lower = textLower
    let from = 0
    let total = 0
    while (from < lower.length) {
      let at = -1
      for (const term of terms) {
        const next = lower.indexOf(term, from)
        if (next !== -1 && (at === -1 || next < at)) at = next
      }
      if (at === -1) break
      const term = terms.find((t) => lower.indexOf(t, at) === at) || terms[0]
      const lineStart = text.lastIndexOf('\n', at) + 1
      const lineEnd = text.indexOf('\n', lineStart)
      const line = text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd)
      const meta = /^\[(\d+)\|(\d+)\]\s*(你|DSH|工具|结果):/.exec(line) || /^\[(\d+)\]\s*(你|DSH|工具|结果):/.exec(line)
      const role = meta ? (meta[3] || meta[2]) : ''
      const seq = meta ? Number(meta[1]) : undefined
      const turn = meta && meta[3] ? Number(meta[2]) : undefined
      from = at + Math.max(1, term.length)
      if (roles && !roles.has(role)) continue
      total += 1
      const key = seq === undefined ? ('at:' + at) : ('seq:' + seq)
      const existing = hitBySeq.get(key)
      if (existing) { existing.count += 1; continue }
      if (found.length >= perSession) continue
      const start = Math.max(0, at - SNIPPET_RADIUS)
      const end = Math.min(text.length, at + SNIPPET_RADIUS * 2)
      const head = start > 0 ? '…' : ''
      const tail = end < text.length ? '…' : ''
      const snippet = head + text.slice(start, end).replace(/\s+/g, ' ') + tail
      const at2 = snippet.toLowerCase().indexOf(term)
      const hit = {
        at,
        text: snippet,
        hl: at2 === -1 ? undefined : [at2, term.length],
        seq,
        turn,
        role,
        count: 1,
      }
      hitBySeq.set(key, hit)
      found.push(hit)
    }
    occurrences += total
    messagesTotal += hitBySeq.size
    if (ascending) found.sort((a, b) => a.at - b.at)
    results.push({
      // 跳转按钮用这个 id：优先 header.id（规范 id），没有才退回目录名。
      sessionId: (entry && entry.id) || sessionId,
      title: entry.title || '(无标题)',
      lastAt: entry.lastAt,
      turns: entry.turns,
      score,
      total,
      messages: hitBySeq.size,
      hits: found,
    })
  }
  results.sort((a, b) => (b.score - a.score) || ((b.lastAt || 0) - (a.lastAt || 0)))
  return { matched: matchedSessions, occurrences, messages: messagesTotal, results: results.slice(0, limit) }
}

function statusPayload(dir) {
  return {
    ok: true,
    workspace: dir ? path.basename(dir) : '',
    indexed: state.sessions.size,
    building: state.building,
    progress: state.progress,
  }
}

// —— 单会话检索（「我在哪个会话就搜哪个会话」）——
const sessionCache = new Map() // sessionId -> { mtime, size, entry }

function sessionEntryFor(dir, sessionId) {
  let file = ''
  for (const candidate of sessionIdCandidates(sessionId)) {
    const next = path.join(dir, candidate, 'session.v4.jsonl.zstd')
    if (fs.existsSync(next)) { file = next; break }
  }
  if (!file) throw new Error('session log not found for ' + sessionId)
  const stat = fs.statSync(file)
  const cached = sessionCache.get(sessionId)
  if (cached && cached.mtime === stat.mtimeMs && cached.size === stat.size) return cached.entry
  const session = readSession(file)
  const extracted = extractSession(session.events, session.header)
  const entry = { mtime: stat.mtimeMs, size: stat.size, ...extracted }
  sessionCache.set(sessionId, { mtime: stat.mtimeMs, size: stat.size, entry })
  if (sessionCache.size > 8) {
    const oldest = sessionCache.keys().next().value
    if (oldest && oldest !== sessionId) sessionCache.delete(oldest)
  }
  return entry
}

export function searchOneSession(dir, sessionId, query, options) {
  const entry = sessionEntryFor(dir, sessionId)
  const found = searchIndex(new Map([[sessionId, entry]]), query, {
    limit: 1,
    per: (options && options.per) || 8,
    order: options && options.order,
    roles: options && options.roles,
  })
  return { entry, found }
}

// 角色过滤：对话=用户+助手，工具=调用+结果。
function rolesFor(role) {
  switch (String(role || 'any')) {
    case 'talk': return ['你', 'DSH']
    case 'user': return ['你']
    case 'assistant': return ['DSH']
    case 'tool': return ['工具', '结果']
    default: return undefined
  }
}

async function handleFetch(request, ctx) {
  try {
    const url = new URL(request.url, 'http://127.0.0.1')
    const sessionId = String(url.searchParams.get('sessionId') || '')
    const scope = String(url.searchParams.get('scope') || (sessionId ? 'current' : 'all'))
    // 索引跟着「当前会话所在的工作区」走，而不是猜最新的工作区目录（可能有多个工作区）。
    const dir = useWorkspaceDir(workspaceDirForSession(sessionId))
    if (dir && state.sessions.size === 0 && !state.building) buildIndex(false)
    if (request.method === 'POST') {
      const raw = await request.text()
      let payload = {}
      try { payload = raw ? JSON.parse(raw) : {} } catch { return json(400, { ok: false, error: '请求体不是合法 JSON' }) }
      if (payload.action === 'rebuild') {
        buildIndex(true).catch(() => {})
        return json(200, { ok: true, rebuilding: true })
      }
      return json(400, { ok: false, error: 'unknown action' })
    }

    if (url.searchParams.get('status') === '1') return json(200, statusPayload(state.dir))

    const query = String(url.searchParams.get('q') || '').trim()
    if (!query) return json(400, { ok: false, error: '请输入关键词' })

    // 只在打开面板的那个会话里搜：直接读它的会话日志，不打开会话、不占上下文。
    if (scope === 'current' && sessionId) {
      const dir = workspaceDirForSession(sessionId) || state.dir
      const startedAt = Date.now()
      let one
      try {
        // 本会话模式：按时间顺序列出命中，默认只看对话（用户+助手），可切到全部含工具输出。
        one = searchOneSession(dir, sessionId, query, {
          per: 200,
          order: 'asc',
          roles: rolesFor(url.searchParams.get('role')),
        })
      } catch (error) {
        return json(200, { ok: true, ready: true, scope: 'current', query, matched: 0, results: [], error: '这个会话的日志暂时读不到：' + messageOf(error), ...statusPayload(dir) })
      }
      const { entry, found } = one
      return json(200, {
        ok: true,
        ready: true,
        scope: 'current',
        query,
        sessionTitle: entry.title || '(无标题)',
        turns: entry.turns,
        took: Date.now() - startedAt,
        matched: found.matched,
        occurrences: found.occurrences,
        messages: found.messages,
        results: found.results,
        ...statusPayload(dir),
      })
    }

    if (state.sessions.size === 0 || state.stale) {
      if (!state.building) buildIndex(state.stale).catch(() => {})
      return json(200, { ok: true, ready: false, query, matched: 0, results: [], ...statusPayload(state.dir) })
    }
    const startedAt = Date.now()
    const found = searchIndex(state.sessions, query, {
      limit: Number(url.searchParams.get('limit')) || 20,
      per: Number(url.searchParams.get('per')) || 2,
    })
    return json(200, {
      ok: true,
      ready: true,
      query,
      took: Date.now() - startedAt,
      matched: found.matched,
      occurrences: found.occurrences,
      messages: found.messages,
      results: found.results,
      ...statusPayload(state.dir),
    })
  } catch (error) {
    return json(500, { ok: false, error: messageOf(error) })
  }
}

export const __test = { handleFetch: (request) => handleFetch(request, null) }

export function apply(ctx) {
  ctx.inject(['connection'], function (scope) {
    scope.effect(function () {
      return scope.connection.fetch.register({
        path: API_PATH,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: function (request) { return handleFetch(request, ctx) },
      })
    }, 'dsh-session-search: api')
  })

  // 不在这里盲建索引：工作区可能不止一个，等面板第一次带 sessionId 请求时按会话所在工作区建。
}
