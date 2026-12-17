import { randomUUID } from 'node:crypto'

export const name = 'dsh-clm-lite4'
export const inject = ['tools']
export const VERSION = '0.4.0'

const PREAMBLE = 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.\n\n<compacted-summary>'

function sessionOf(ctx, exec) {
  const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
  let agent = exec && exec.agent
  if (!agent && agents && typeof agents.currentInitiator === 'function') {
    try { agent = agents.currentInitiator() } catch { agent = undefined }
  }
  return agent && agent.session ? agent.session : undefined
}

function eventsOf(session) {
  if (typeof session.ownEvents === 'function') {
    try { return session.ownEvents() } catch { /* fall through */ }
  }
  return []
}

function summarize(events, keepTurns) {
  const seqOf = (e) => (e && typeof e.seq === 'number' ? e.seq : undefined)
  const firstUser = events.find((e) => e && e.type === 'user/message' && e.data && e.data.source && e.data.source.kind === 'user')
  const turns = events.filter((e) => e && e.type === 'turn/start').map(seqOf).filter((s) => typeof s === 'number')
  if (!firstUser || turns.length === 0) return { error: 'no user message or turn/start' }
  const keep = Math.max(0, Math.min(20, Number.isFinite(keepTurns) ? Math.floor(keepTurns) : 0))
  const turnStartSeq = turns[Math.max(0, turns.length - 1 - keep)]
  const startSeq = seqOf(firstUser)
  let endSeq
  for (const e of events) {
    const s = seqOf(e)
    if (typeof s === 'number' && s < turnStartSeq && (endSeq === undefined || s > endSeq)) endSeq = s
  }
  if (typeof endSeq !== 'number' || endSeq <= startSeq) return { error: 'nothing to compact', startSeq, turnStartSeq }
  const turnEvent = events.find((e) => seqOf(e) === turnStartSeq)
  const turn = turnEvent && turnEvent.data && typeof turnEvent.data.turn === 'number' ? turnEvent.data.turn : undefined
  return { startSeq, endSeq, turnStartSeq, turn }
}

function shadowed(session, startSeq, endSeq) {
  const nodes = session && session.surface && Array.isArray(session.surface.nodes) ? session.surface.nodes : []
  return nodes.filter((s) => typeof s === 'number' && s >= startSeq && s <= endSeq)
}

function estimateTokens(events, seqs) {
  const wanted = new Set(seqs)
  let chars = 0
  for (const e of events) {
    if (!e || !wanted.has(e.seq)) continue
    try { chars += JSON.stringify(e.data ?? '').length } catch { /* skip */ }
  }
  return Math.max(1, Math.round(chars / 3.7))
}

function tool(ctx, config) {
  return {
    name: 'clm4_compact',
    description: 'CLM experiment: one-shot compaction with surfaceOp surface-node endpoints and sourceEventSeqs. Dry-run unless apply:true.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        summary: { type: 'string' },
        keepTurns: { type: 'number' },
        apply: { type: 'boolean' },
      },
      required: ['summary'],
    },
    timeoutMs: 30000,
    output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }] },
    async execute(args, exec) {
      const input = args && typeof args === 'object' ? args : {}
      const session = sessionOf(ctx, exec)
      if (!session) return { ok: false, error: 'session unavailable' }
      const events = eventsOf(session)
      const range = summarize(events, input.keepTurns)
      if (range.error) return { ok: false, ...range }
      const seqs = shadowed(session, range.startSeq, range.endSeq)
      if (seqs.length === 0) return { ok: false, error: 'no surface nodes in range', ...range }
      const shadowedRange = { start: seqs[0], end: seqs[seqs.length - 1] }
      const shadowedTokenCount = estimateTokens(events, seqs)
      const before = session.surface && Array.isArray(session.surface.nodes) ? session.surface.nodes.length : null
      const report = { sessionId: session.id, ...range, shadowedRange, shadowedSeqCount: seqs.length, shadowedTokenCount, surfaceNodesBefore: before }
      const summary = typeof input.summary === 'string' ? input.summary.trim() : ''
      if (!summary) return { ok: false, error: 'summary is required' }
      if (input.apply !== true || config.allowWrite !== true) return { ok: true, dryRun: true, version: VERSION, ...report }
      const compactionId = randomUUID()
      const results = []
      try {
        await session.append('compaction/start', { compactionId, turn: range.turn })
        results.push('compaction/start')
        await session.append('compaction/summary', { compactionId, summary: [{ type: 'text', text: summary }], shadowedRange, shadowedSeqs: seqs, shadowedTokenCount })
        results.push('compaction/summary')
        await session.append('user/message', {
          content: [
            { type: 'text', text: PREAMBLE },
            { type: 'text', text: summary },
            { type: 'text', text: '</compacted-summary>' },
          ],
          source: { kind: 'compact-checkpoint', compactionId },
          role: 'user',
          id: randomUUID(),
        }, { surfaceOp: { op: 'replace', startSeq: shadowedRange.start, endSeq: shadowedRange.end }, sourceEventSeqs: seqs })
        results.push('user/message')
        await session.append('compaction/end', { compactionId, turn: range.turn })
        results.push('compaction/end')
      } catch (error) {
        return { ok: false, error: String(error && error.message || error), compactionId, ...report, results }
      }
      const after = session.surface && Array.isArray(session.surface.nodes) ? session.surface.nodes.length : null
      return { ok: true, applied: true, compactionId, ...report, surfaceNodesAfter: after, results }
    },
  }
}

export function apply(ctx, rawConfig) {
  const config = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  if (config.enabled === false) return
  ctx.effect(() => ctx.tools.register(tool(ctx, config)), 'dsh-clm-lite4: clm4_compact')
}
