// @local/dsh-session-doctor — 会话日志体检与自愈。
// 目标：DSH 因异常压缩事件（start 未闭合、重复遮蔽同一段、序号断裂）而
// "stored session is corrupt" 时，自动把日志修回可加载状态，并保留备份。
// 只处理 compaction 结构，不触碰消息内容；修复后自检不通过会自动回滚。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

export const name = 'dsh-session-doctor'
export const inject = ['tools']
export const VERSION = '0.1.0'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const COMPACTION_TYPES = new Set(['compaction/start', 'compaction/summary', 'compaction/end', 'compaction/summary-error'])

function splitFrames(buf) {
  const frames = []
  let pos = 0
  while (pos < buf.length) {
    let next = buf.indexOf(MAGIC, pos + 4)
    let ok = false
    while (next !== -1) {
      try {
        const data = zlib.zstdDecompressSync(buf.subarray(pos, next))
        frames.push({ start: pos, end: next, data })
        pos = next
        ok = true
        break
      } catch { next = buf.indexOf(MAGIC, next + 4) }
    }
    if (!ok) {
      frames.push({ start: pos, end: buf.length, data: zlib.zstdDecompressSync(buf.subarray(pos)) })
      pos = buf.length
    }
  }
  return frames
}

export function loadFile(file) {
  const buf = fs.readFileSync(file)
  const frames = splitFrames(buf)
  const headerFrame = frames[0]
  const text = Buffer.concat(frames.slice(1).map((f) => f.data)).toString('utf8')
  const events = text.split('\n').filter((line) => line.trim().length > 0).map((line) => JSON.parse(line))
  return { buf, headerFrame, events }
}

function writeFile(file, headerFrame, events, srcBuf) {
  const body = events.map((event) => JSON.stringify(event)).join('\n') + '\n'
  const out = Buffer.concat([
    srcBuf.subarray(headerFrame.start, headerFrame.end),
    zlib.zstdCompressSync(Buffer.from(body, 'utf8')),
  ])
  const tmp = file + '.tmp-session-doctor'
  fs.writeFileSync(tmp, out)
  fs.renameSync(tmp, file)
}

/** Structural analysis: returns issues (each has a type) and compaction groups. */
export function analyze(events) {
  const issues = []
  const groups = new Map()
  const order = []
  let open = null
  const shadowed = new Map()

  const touch = (id) => {
    let group = groups.get(id)
    if (!group) {
      group = { id, start: -1, summary: -1, end: -1, indexes: [] }
      groups.set(id, group)
      order.push(group)
    }
    return group
  }

  events.forEach((event, i) => {
    if (!event || typeof event !== 'object') return
    if (typeof event.type === 'string' && event.type.startsWith('compaction/') && event.data && event.data.compactionId) {
      touch(event.data.compactionId).indexes.push(i)
    }
    if (event.type === 'compaction/start') {
      const id = event.data && event.data.compactionId
      if (open) issues.push({ type: 'overlap', seq: event.seq, openId: open, id })
      if (!id) issues.push({ type: 'start-no-id', seq: event.seq })
      open = id || null
      if (id) touch(id).start = i
    } else if (event.type === 'compaction/summary') {
      const id = event.data && event.data.compactionId
      if (!id) { issues.push({ type: 'summary-no-id', seq: event.seq }); return }
      const group = touch(id)
      group.summary = i
      const range = event.data && event.data.shadowedRange
      const seqs = event.data && Array.isArray(event.data.shadowedSeqs) ? event.data.shadowedSeqs : null
      if (!range || typeof range !== 'object') issues.push({ type: 'summary-no-range', seq: event.seq, id })
      if (!seqs) issues.push({ type: 'summary-no-seqs', seq: event.seq, id })
      else {
        if (seqs.length === 0) issues.push({ type: 'summary-empty', seq: event.seq, id })
        const fresh = seqs.filter((seq) => !shadowed.has(seq))
        if (shadowed.size > 0 && fresh.length === 0) issues.push({ type: 're-shadow', seq: event.seq, id })
        for (const seq of seqs) shadowed.set(seq, id)
      }
    } else if (event.type === 'compaction/end') {
      const id = event.data && event.data.compactionId
      if (open && open !== id) issues.push({ type: 'end-mismatch', seq: event.seq, openId: open, endId: id })
      if (open === id) open = null
      if (id) touch(id).end = i
    }
  })
  if (open) issues.push({ type: 'open-at-eof', id: open })
  for (let i = 1; i < events.length; i += 1) {
    if (typeof events[i].seq !== 'number' || events[i].seq !== events[i - 1].seq + 1) {
      issues.push({ type: 'seq-gap', at: i, prev: events[i - 1].seq, cur: events[i].seq })
      break
    }
  }
  return { issues, groups: order }
}

function groupIndexes(groups, ids) {
  const set = new Set()
  for (const group of groups) if (ids.has(group.id)) for (const i of group.indexes) set.add(i)
  return set
}

/** Repair plan: keep only non-conflicting compaction groups, then renumber and remap refs. */
export function repairEvents(events) {
  let kept = events.slice()
  // 1) Drop groups whose summary is structurally invalid or re-shadows accepted seqs.
  for (let round = 0; round < 8; round += 1) {
    const { issues, groups } = analyze(kept)
    const bad = new Set()
    const shadowed = new Set()
    for (const group of groups.sort((a, b) => a.start - b.start)) {
      if (group.start < 0) { bad.add(group.id); continue } // orphan summary/end
      const summary = group.summary >= 0 ? kept[group.summary] : null
      const range = summary && summary.data && summary.data.shadowedRange
      const seqs = summary && summary.data && Array.isArray(summary.data.shadowedSeqs) ? summary.data.shadowedSeqs : null
      const valid = summary && range && typeof range === 'object' && seqs && seqs.length > 0 && (shadowed.size === 0 || seqs.some((seq) => !shadowed.has(seq)))
      if (!valid) { bad.add(group.id); continue }
      for (const seq of seqs) shadowed.add(seq)
    }
    if (bad.size > 0) {
      const dropIndexes = groupIndexes(groups, bad)
      kept = kept.filter((event, i) => !dropIndexes.has(i))
      continue
    }
    // 2) Drop later group when a start overlaps an earlier still-open group.
    const overlap = issues.find((issue) => issue.type === 'overlap')
    if (!overlap) break
    const later = groups.find((group) => group.id === overlap.id)
    if (!later) break
    const dropIndexes = groupIndexes(groups, new Set([later.id]))
    kept = kept.filter((event, i) => !dropIndexes.has(i))
  }

  // 3) Renumber kept events, then close any group left open at EOF.
  const oldSeqs = kept.map((event) => event.seq)
  const newSeq = (n) => {
    let lo = 0
    let hi = oldSeqs.length - 1
    let ans = -1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (oldSeqs[mid] <= n) { ans = mid; lo = mid + 1 } else hi = mid - 1
    }
    return ans
  }
  let refs = 0
  const remap = (n) => { refs += 1; return newSeq(n) }
  const fix = (obj) => {
    if (!obj || typeof obj !== 'object') return
    if (Array.isArray(obj)) { obj.forEach(fix); return }
    if (typeof obj.startSeq === 'number') obj.startSeq = remap(obj.startSeq)
    if (typeof obj.endSeq === 'number') obj.endSeq = remap(obj.endSeq)
    if (typeof obj.throughSeq === 'number') obj.throughSeq = remap(obj.throughSeq)
    if (Array.isArray(obj.shadowedSeqs)) obj.shadowedSeqs = obj.shadowedSeqs.map(remap)
    if (Array.isArray(obj.messageSeqs)) obj.messageSeqs = obj.messageSeqs.map(remap)
    if (Array.isArray(obj.sourceEventSeqs)) obj.sourceEventSeqs = obj.sourceEventSeqs.map(remap)
    if (obj.shadowedRange && typeof obj.shadowedRange === 'object') {
      if (typeof obj.shadowedRange.start === 'number') obj.shadowedRange.start = remap(obj.shadowedRange.start)
      if (typeof obj.shadowedRange.end === 'number') obj.shadowedRange.end = remap(obj.shadowedRange.end)
    }
    for (const key of Object.keys(obj)) {
      if (['shadowedRange', 'shadowedSeqs', 'messageSeqs', 'sourceEventSeqs'].includes(key)) continue
      if (obj[key] && typeof obj[key] === 'object') fix(obj[key])
    }
  }
  kept.forEach((event, i) => { event.seq = i })
  kept.forEach(fix)

  const after = analyze(kept)
  const stillOpen = after.issues.find((issue) => issue.type === 'open-at-eof')
  if (stillOpen) {
    const start = kept.find((event) => event.type === 'compaction/start' && event.data && event.data.compactionId === stillOpen.id)
    kept.push({
      type: 'compaction/end',
      seq: kept.length,
      time: Date.now(),
      data: { compactionId: stillOpen.id, turn: start && start.data ? start.data.turn : undefined },
    })
  }
  return { events: kept, refs, dropped: events.length - kept.length }
}

function describe(issues) {
  const counts = {}
  for (const issue of issues) counts[issue.type] = (counts[issue.type] || 0) + 1
  return counts
}

export function repairFile(file) {
  const { buf, headerFrame, events } = loadFile(file)
  const before = analyze(events)
  if (before.issues.length === 0) return { file, ok: true, repaired: false, issues: 0 }
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const backup = file + '.bak-session-doctor-' + stamp
  fs.copyFileSync(file, backup)
  try {
    const result = repairEvents(events)
    writeFile(file, headerFrame, result.events, buf)
    const after = analyze(loadFile(file).events)
    if (after.issues.length > 0) throw new Error('self-check failed: ' + JSON.stringify(describe(after.issues)))
    return { file, ok: true, repaired: true, backup, before: describe(before.issues), refs: result.refs, events: result.events.length }
  } catch (error) {
    try { fs.copyFileSync(backup, file) } catch { /* keep broken file */ }
    return { file, ok: false, repaired: false, error: String(error && error.message || error), before: describe(before.issues) }
  }
}

export function listSessionFiles(root, maxAgeDays) {
  const cutoff = Date.now() - Math.max(1, maxAgeDays) * 86400000
  const files = []
  let workspaces = []
  try { workspaces = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()) } catch { return files }
  for (const workspace of workspaces) {
    let sessions = []
    try { sessions = fs.readdirSync(path.join(root, workspace.name), { withFileTypes: true }).filter((entry) => entry.isDirectory()) } catch { continue }
    for (const session of sessions) {
      const file = path.join(root, workspace.name, session.name, 'session.v4.jsonl.zstd')
      try {
        const stat = fs.statSync(file)
        if (stat.mtimeMs >= cutoff) files.push({ file, sessionId: session.name })
      } catch { /* not a session */ }
    }
  }
  return files.sort((a, b) => (a.file < b.file ? -1 : 1))
}

function scanOrRepair(args, config) {
  const sessionsRoot = path.join(os.homedir(), '.dsh', 'sessions')
  const action = args && args.action === 'repair' ? 'repair' : 'scan'
  const maxAgeDays = Number.isFinite(args && args.maxAgeDays) ? Number(args.maxAgeDays) : config.maxAgeDays
  let files = listSessionFiles(sessionsRoot, maxAgeDays)
  if (args && typeof args.sessionId === 'string' && args.sessionId) {
    files = files.filter((entry) => entry.sessionId === args.sessionId || entry.sessionId.includes(args.sessionId))
  }
  const rows = []
  for (const entry of files) {
    let issues
    try { issues = analyze(loadFile(entry.file).events).issues } catch (error) {
      rows.push({ file: entry.file, sessionId: entry.sessionId, ok: false, error: String(error && error.message || error) })
      continue
    }
    if (issues.length === 0) { rows.push({ file: entry.file, sessionId: entry.sessionId, ok: true, issues: 0 }); continue }
    if (action === 'scan') { rows.push({ file: entry.file, sessionId: entry.sessionId, ok: false, issues: describe(issues) }); continue }
    try { rows.push({ sessionId: entry.sessionId, ...repairFile(entry.file) }) }
    catch (error) { rows.push({ file: entry.file, sessionId: entry.sessionId, ok: false, error: String(error && error.message || error) }) }
  }
  return {
    action,
    scanned: files.length,
    broken: rows.filter((row) => row.issues && !row.ok).length,
    repaired: rows.filter((row) => row.repaired).length,
    failed: rows.filter((row) => row.ok === false && row.error).length,
    rows: rows.filter((row) => row.ok === false || row.repaired).slice(0, 30),
  }
}

let lastRun = null

export function apply(ctx, rawConfig) {
  const config = Object.assign({ enabled: true, autoRepair: true, maxAgeDays: 30, startupDelayMs: 8000 }, rawConfig && typeof rawConfig === 'object' ? rawConfig : {})
  if (config.enabled === false) return

  const tool = {
    name: 'session_doctor',
    description: 'Scan or repair DSH session logs (session.v4.jsonl.zstd). Detects corrupted compaction transactions (open/overlapping starts, invalid or repeated shadowed ranges, sequence gaps) and repairs them with a backup. Use action="scan" to only report.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['scan', 'repair'], description: 'scan (default) or repair.' },
        sessionId: { type: 'string', description: 'Only this session id (substring match).' },
        maxAgeDays: { type: 'number', description: 'Only sessions modified within these days (default 30).' },
      },
    },
    timeoutMs: 120000,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args) {
      const result = await Promise.resolve().then(() => scanOrRepair(args || {}, config))
      lastRun = { at: Date.now(), ...result }
      return result
    },
  }
  ctx.effect(() => ctx.tools.register(tool), 'dsh-session-doctor: session_doctor')

  if (config.autoRepair) {
    const timer = setTimeout(() => {
      try {
        const result = scanOrRepair({ action: 'repair' }, config)
        lastRun = { at: Date.now(), ...result }
        if (result.repaired > 0 || result.failed > 0) console.log('[session-doctor]', JSON.stringify({ scanned: result.scanned, repaired: result.repaired, failed: result.failed }))
      } catch (error) {
        console.error('[session-doctor] auto repair failed:', error && error.message || error)
      }
    }, Math.max(1000, Number(config.startupDelayMs) || 8000))
    ctx.effect(() => () => clearTimeout(timer), 'dsh-session-doctor: auto timer')
  }
}
