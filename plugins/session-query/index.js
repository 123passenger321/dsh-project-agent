// @local/dsh-session-query — 会话内查询工具。
// 解决的问题：长会话里想找"之前说过/改过什么"，只能靠翻上下文；跨会话有 dsh-ladder，
// 但"当前会话内"没有工具，而且历史段一旦被压缩就看不见了。
// 做法：直接读当前 Session 的完整事件快照（含被压缩掉的历史段），只回命中片段。
// 只读、零第三方依赖。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

export const name = 'dsh-session-query'
export const inject = ['tools']
export const VERSION = '0.1.0'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

function toNum(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

function sessionOf(ctx, exec) {
  let agent = exec && exec.agent ? exec.agent : undefined
  if (!agent && typeof ctx.get === 'function') {
    try {
      const agents = ctx.get('agents')
      if (agents && typeof agents.currentInitiator === 'function') agent = agents.currentInitiator()
    } catch { agent = undefined }
  }
  return agent && agent.session ? agent.session : undefined
}

// —— 事件读取：优先当前会话的内存快照，退回到会话日志文件 ——
function snapshotEvents(session) {
  if (!session) return []
  const seq = toNum(session.seq)
  if (seq > 0 && typeof session.snapshotEvents === 'function') {
    try {
      const list = session.snapshotEvents(0, seq)
      if (Array.isArray(list) && list.length > 0) return list
    } catch { /* fall through */ }
  }
  if (typeof session.ownEvents === 'function') {
    try {
      const list = session.ownEvents()
      if (Array.isArray(list)) return list
    } catch { /* fall through */ }
  }
  return []
}

function zstdFrames(buf) {
  const frames = []
  let pos = 0
  while (pos < buf.length) {
    let next = buf.indexOf(MAGIC, pos + 4)
    let ok = false
    while (next !== -1) {
      try {
        frames.push({ start: pos, end: next, data: zlib.zstdDecompressSync(buf.subarray(pos, next)) })
        pos = next; ok = true; break
      } catch { next = buf.indexOf(MAGIC, next + 4) }
    }
    if (!ok) {
      frames.push({ start: pos, end: buf.length, data: zlib.zstdDecompressSync(buf.subarray(pos)) })
      pos = buf.length
    }
  }
  return frames
}

function diskEvents(sessionId) {
  if (!sessionId) return []
  const root = path.join(os.homedir(), '.dsh', 'sessions')
  let workspaces = []
  try { workspaces = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()) } catch { return [] }
  for (const workspace of workspaces) {
    const file = path.join(root, workspace.name, sessionId, 'session.v4.jsonl.zstd')
    try {
      const frames = zstdFrames(fs.readFileSync(file))
      const body = Buffer.concat(frames.slice(1).map((f) => f.data)).toString('utf8')
      return body.split('\n').filter((line) => line.trim()).map((line) => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
    } catch { /* next workspace */ }
  }
  return []
}

// —— 文本抽取 ——
function partsText(parts, includeReasoning) {
  if (!Array.isArray(parts)) return ''
  const out = []
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue
    if (part.type === 'text' && typeof part.text === 'string') out.push(part.text)
    else if (includeReasoning && part.type === 'reasoning' && typeof part.text === 'string') out.push(part.text)
  }
  return out.join('\n')
}

function classify(event, includeReasoning) {
  if (!event || typeof event !== 'object') return null
  const type = event.type
  const data = event.data
  if (!data || typeof data !== 'object') return null
  if (type === 'user/message') {
    const text = partsText(data.content, includeReasoning)
    return text ? { role: 'user', kind: 'message', text } : null
  }
  if (type === 'assistant/message') {
    const message = data.message || data
    const text = partsText(message && message.content, includeReasoning)
    return text ? { role: 'assistant', kind: 'message', text } : null
  }
  if (type === 'system/message') {
    const message = data.message || data
    const text = partsText(message && message.content, includeReasoning)
    return text ? { role: 'system', kind: 'message', text } : null
  }
  if (type === 'tool/call') {
    const args = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments || '')
    return { role: 'tool', kind: 'call', name: data.name || '', text: String(data.name || '') + ' ' + args }
  }
  if (type === 'tool/result') {
    const message = data.message || data
    const text = partsText(message && message.content, false)
    return text ? { role: 'tool', kind: 'result', name: '', text } : null
  }
  return null
}

// —— 上下文/压缩标记 ——
function surfaceSet(session) {
  const nodes = session && session.surface && Array.isArray(session.surface.nodes) ? session.surface.nodes : []
  const set = new Set()
  for (const node of nodes) if (typeof node === 'number') set.add(node)
  return set
}

function compactedSet(events) {
  const set = new Set()
  for (const event of events) {
    if (!event || event.type !== 'compaction/summary') continue
    const seqs = event.data && Array.isArray(event.data.shadowedSeqs) ? event.data.shadowedSeqs : []
    for (const seq of seqs) if (typeof seq === 'number') set.add(seq)
  }
  return set
}

// —— 检索 ——
function normalize(text) {
  return String(text).replace(/\s+/g, ' ').trim()
}

function countOf(haystack, needle) {
  if (!needle) return 0
  let count = 0
  let index = haystack.indexOf(needle)
  while (index !== -1) { count += 1; index = haystack.indexOf(needle, index + needle.length) }
  return count
}

function buildMatcher(input) {
  if (input.regex) {
    let re
    let reGlobal
    try {
      re = new RegExp(String(input.query), 'i')
      reGlobal = new RegExp(String(input.query), 'gi')
    } catch (error) {
      return { error: 'invalid regex: ' + String(error && error.message || error) }
    }
    return {
      test(text) {
        const first = re.exec(text)
        if (!first) return null
        re.lastIndex = 0
        const all = text.match(reGlobal)
        return { index: first.index, length: first[0].length, count: all ? all.length : 1 }
      },
    }
  }
  const terms = String(input.query || '').toLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return { error: 'query is empty' }
  return {
    terms,
    test(text) {
      const lower = text.toLowerCase()
      let pos = -1
      let count = 0
      for (const term of terms) {
        const at = lower.indexOf(term)
        if (at < 0) return null
        if (pos < 0 || at < pos) pos = at
        count += countOf(lower, term)
      }
      return { index: pos, length: terms[0].length, count }
    },
  }
}

function snippet(text, match, radius) {
  const start = Math.max(0, match.index - radius)
  const end = Math.min(text.length, match.index + match.length + radius)
  const head = start > 0 ? '…' : ''
  const tail = end < text.length ? '…' : ''
  const body = text.slice(start, end)
  return head + body + tail
}

function turnOfEvent(event, fallback) {
  const turn = event && event.data && event.data.turn
  return typeof turn === 'number' ? turn : fallback
}

function search(session, events, input) {
  const matcher = buildMatcher(input)
  if (matcher.error) return { ok: false, error: matcher.error }
  const role = ['user', 'assistant', 'tool', 'system', 'any'].includes(input.role) ? input.role : 'any'
  const limit = Math.max(1, Math.min(20, Number.isFinite(input.limit) ? Math.floor(input.limit) : 6))
  const budget = Math.max(200, Math.min(8000, Number.isFinite(input.budget) ? Math.floor(input.budget) : 1600))
  const radius = Math.max(20, Math.min(400, Number.isFinite(input.context) ? Math.floor(input.context) : 80))
  const includeReasoning = input.includeReasoning === true
  const wantOldest = input.order === 'oldest'
  const onlyTurn = Number.isFinite(input.turn) ? Number(input.turn) : null

  const inContext = surfaceSet(session)
  const compacted = compactedSet(events)
  let turn = null
  const rows = []
  let matched = 0

  for (const event of events) {
    turn = turnOfEvent(event, turn)
    if (onlyTurn !== null && turn !== onlyTurn) continue
    const info = classify(event, includeReasoning)
    if (!info) continue
    if (role !== 'any' && info.role !== role) continue
    const text = normalize(info.text)
    if (!text) continue
    const hit = matcher.test(text)
    if (!hit) continue
    matched += 1
    const seq = toNum(event.seq)
    rows.push({
      seq,
      turn: typeof turn === 'number' ? turn : undefined,
      role: info.role,
      kind: info.kind,
      name: info.name || undefined,
      inContext: inContext.size === 0 ? undefined : inContext.has(seq),
      compacted: compacted.has(seq) || undefined,
      matches: hit.count,
      text: snippet(text, hit, radius),
      order: hit.index,
    })
  }

  rows.sort((a, b) => (wantOldest ? a.seq - b.seq : b.seq - a.seq))
  const picked = []
  let used = 0
  for (const row of rows) {
    if (picked.length >= limit) break
    if (picked.length > 0 && used + row.text.length > budget) break
    picked.push(row)
    used += row.text.length
  }
  return {
    ok: true,
    scanned: events.length,
    matched,
    returned: picked.length,
    truncated: picked.length < rows.length,
    hits: picked,
  }
}

function stats(session, events) {
  let turn = 0
  let userMessages = 0
  let assistantMessages = 0
  let toolCalls = 0
  let toolResults = 0
  let toolErrors = 0
  let title = ''
  const tools = new Map()
  let firstSeq = null
  let lastTime = 0
  let firstTime = 0

  for (const event of events) {
    if (!event) continue
    if (typeof event.seq === 'number' && firstSeq === null) firstSeq = event.seq
    if (typeof event.time === 'number') {
      if (!firstTime) firstTime = event.time
      lastTime = event.time
    }
    if (event.type === 'turn/start' && event.data && typeof event.data.turn === 'number') turn = Math.max(turn, event.data.turn)
    else if (event.type === 'user/message') userMessages += 1
    else if (event.type === 'assistant/message') assistantMessages += 1
    else if (event.type === 'tool/call') {
      toolCalls += 1
      const key = event.data && event.data.name ? String(event.data.name) : 'unknown'
      tools.set(key, (tools.get(key) || 0) + 1)
    } else if (event.type === 'tool/result') {
      toolResults += 1
      if (event.data && event.data.message && event.data.message.isError) toolErrors += 1
    } else if (event.type === 'session/title' && event.data && typeof event.data.title === 'string') title = event.data.title
  }

  const compacted = compactedSet(events)
  const topTools = [...tools.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([toolName, count]) => toolName + '×' + count)
  return {
    ok: true,
    sessionId: session && session.id ? String(session.id) : undefined,
    title,
    events: events.length,
    turns: turn,
    userMessages,
    assistantMessages,
    toolCalls,
    toolResults,
    toolErrors,
    compactedEvents: compacted.size,
    surfaceNodes: session && session.surface && Array.isArray(session.surface.nodes) ? session.surface.nodes.length : undefined,
    firstSeq,
    startedAt: firstTime ? new Date(firstTime).toISOString() : undefined,
    lastAt: lastTime ? new Date(lastTime).toISOString() : undefined,
    topTools,
  }
}

function renderSearch(value) {
  if (!value || value.ok !== true) return '查询失败：' + String(value && value.error || 'unknown')
  const head = `扫描 ${value.scanned} 事件 · 命中 ${value.matched} 条 · 返回 ${value.returned} 条${value.truncated ? '（已截断，可加 limit 或缩小 query）' : ''}`
  const lines = [head]
  for (const hit of value.hits) {
    const marks = []
    if (hit.turn !== undefined) marks.push('t' + hit.turn)
    marks.push(hit.role + (hit.kind === 'call' ? ':call' : hit.kind === 'result' ? ':result' : ''))
    if (hit.name && hit.kind !== 'call') marks.push(hit.name)
    if (hit.compacted === true) marks.push('已压缩')
    else if (hit.inContext === false) marks.push('不在上下文')
    else if (hit.inContext === true) marks.push('在上下文')
    if (hit.matches > 1) marks.push('×' + hit.matches)
    lines.push(`[#${hit.seq} ${marks.join(' · ')}] ${hit.text}`)
  }
  if (value.matched === 0) lines.push('（无命中；可用 regex:true 或换关键词，或 stats:true 先看会话概况）')
  return lines.join('\n')
}

function renderStats(value) {
  if (!value || value.ok !== true) return '查询失败'
  const lines = [
    `会话 ${value.sessionId || '(unknown)'}${value.title ? ' · ' + value.title : ''}`,
    `事件 ${value.events} · 轮次 ${value.turns} · 用户消息 ${value.userMessages} · 助手消息 ${value.assistantMessages}`,
    `工具调用 ${value.toolCalls} · 工具结果 ${value.toolResults} · 工具报错 ${value.toolErrors}`,
    `已压缩事件 ${value.compactedEvents} · 当前上下文节点 ${value.surfaceNodes === undefined ? '?' : value.surfaceNodes}`,
  ]
  if (value.startedAt) lines.push(`起止 ${value.startedAt} → ${value.lastAt}`)
  if (value.topTools && value.topTools.length) lines.push('常用工具 ' + value.topTools.join(' · '))
  return lines.join('\n')
}

// —— 结果净化：DSH 要求工具返回值是可 JSON 无损往返的值，undefined 键必须剔除 ——
function prune(value) {
  if (Array.isArray(value)) return value.map(prune)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined || typeof item === 'function') continue
      if (typeof item === 'number' && !Number.isFinite(item)) continue
      out[key] = prune(item)
    }
    return out
  }
  return value
}

export function apply(ctx, rawConfig) {
  const config = Object.assign({ enabled: true }, rawConfig && typeof rawConfig === 'object' ? rawConfig : {})
  if (config.enabled === false) return

  const tool = {
    name: 'session_query',
    description:
      'Search this session\'s own conversation history (user, assistant, tool calls and tool results), ' +
      'including spans already compacted out of the context window. Returns only short snippets, so it costs little context. ' +
      'Use stats:true for an overview (turns, message counts, top tools) without matching anything. ' +
      'Keyword mode (default) is case-insensitive and requires every space-separated term to appear in the same message; ' +
      'set regex:true for a regular expression.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Keyword(s) separated by spaces (all must match), or a regex when regex:true.' },
        regex: { type: 'boolean', description: 'Treat query as a regular expression (case-insensitive).' },
        role: { type: 'string', enum: ['user', 'assistant', 'tool', 'system', 'any'], description: 'Only match this speaker (default any).' },
        turn: { type: 'number', description: 'Only match events from this turn number.' },
        limit: { type: 'number', description: 'Max hits to return, 1-20 (default 6).' },
        order: { type: 'string', enum: ['recent', 'oldest'], description: 'Newest hits first (default) or oldest first.' },
        context: { type: 'number', description: 'Characters of context kept on each side of a match (default 80, max 400).' },
        budget: { type: 'number', description: 'Total characters budget for all snippets (default 1600).' },
        includeReasoning: { type: 'boolean', description: 'Also search assistant reasoning text (default false).' },
        stats: { type: 'boolean', description: 'Return a session overview instead of searching.' },
      },
    },
    timeoutMs: 30000,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: value && value.mode === 'stats' ? renderStats(value) : renderSearch(value) }],
    },
    async execute(args, exec) {
      const input = args && typeof args === 'object' ? args : {}
      const session = sessionOf(ctx, exec)
      const sessionId = session && session.id ? String(session.id) : ''
      let events = snapshotEvents(session)
      let source = 'memory'
      if (events.length === 0) {
        events = diskEvents(sessionId)
        source = 'disk'
      }
      if (events.length === 0) return { ok: false, error: 'session events unavailable (no in-memory snapshot and no session log found)' }

      if (input.stats === true) {
        return prune({ mode: 'stats', version: VERSION, source, ...stats(session, events) })
      }
      const query = typeof input.query === 'string' ? input.query.trim() : ''
      if (!query) return { ok: false, error: 'query is required (or set stats:true)' }
      return prune({ mode: 'search', version: VERSION, source, sessionId: sessionId || undefined, ...search(session, events, input) })
    },
  }
  ctx.effect(() => ctx.tools.register(tool), 'dsh-session-query: session_query')
}
