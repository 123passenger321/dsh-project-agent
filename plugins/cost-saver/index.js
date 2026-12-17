// @local/dsh-cost-saver3 — 记住上一条 system seq，replace 掉旧的 system 消息。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-cost-saver3'
export const inject = []

const MARK = Symbol.for('dsh-cost-saver3.append')
const LOG = path.join(os.homedir(), '.dsh', 'cost-saver.log')
const lastSystem = new WeakMap()

function log(row) { try { fs.appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), ...row }) + '\n') } catch { /* ignore */ } }

function fromEvents(session) {
  try {
    const events = typeof session.ownEvents === 'function' ? session.ownEvents() : []
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]
      if (e && e.type === 'system/message' && typeof e.seq === 'number') return e.seq
    }
  } catch { /* ignore */ }
  return undefined
}

function optsFor(seq) {
  return { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] }
}

function isSystem(type, data) {
  return type === 'system/message' && data && typeof data === 'object' && data.message && data.message.role === 'system'
}

function remember(session, result) {
  try {
    if (result && typeof result === 'object' && result.type === 'system/message' && typeof result.seq === 'number') lastSystem.set(session, result.seq)
    else { const seq = fromEvents(session); if (typeof seq === 'number') lastSystem.set(session, seq) }
  } catch { /* ignore */ }
}

function patch(session) {
  if (!session) return { ok: false, reason: 'no-session' }
  let proto
  try { proto = Object.getPrototypeOf(session) } catch { return { ok: false, reason: 'no-proto' } }
  if (!proto || typeof proto.append !== 'function') return { ok: false, reason: 'no-append' }
  if (proto.append[MARK]) return { ok: true, already: true }
  const previous = proto.append
  function append(type, data, ...opts) {
    try {
      if (Array.isArray(type)) {
        const rows = type.map((row) => {
          if (!Array.isArray(row)) return row
          const [innerType, innerData] = row
          if (!isSystem(innerType, innerData)) return row
          const prev = lastSystem.get(this) || fromEvents(this)
          if (typeof prev !== 'number') return row
          log({ event: 'batch-row-replace', prev })
          return [innerType, innerData, optsFor(prev)]
        })
        const result = previous.call(this, rows, data, ...opts)
        remember(this, Array.isArray(result) ? result.find((r) => r && r.type === 'system/message') : result)
        return result
      }
      if (isSystem(type, data)) {
        const cached = lastSystem.get(this)
        const prev = typeof cached === 'number' ? cached : fromEvents(this)
        log({ event: 'system-append', hadOpts: opts.length, prev, source: typeof cached === 'number' ? 'cache' : 'events' })
        if (typeof prev === 'number') {
          try {
            const result = previous.call(this, type, data, optsFor(prev))
            remember(this, result)
            log({ event: 'system-replace-ok', prev })
            return result
          } catch (error) {
            log({ event: 'system-replace-fail', prev, error: String((error && error.message) || error).slice(0, 400) })
          }
        }
        const result = previous.call(this, type, data, ...opts)
        remember(this, result)
        return result
      }
    } catch (error) {
      log({ event: 'wrapper-error', error: String((error && error.message) || error).slice(0, 400) })
    }
    return previous.call(this, type, data, ...opts)
  }
  append[MARK] = true
  try { proto.append = append } catch { return { ok: false, reason: 'not-writable' } }
  return { ok: true, already: false }
}

export function apply(ctx, rawConfig) {
  const config = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  if (config.enabled === false) { log({ event: 'init', disabled: true }); return }
  const attach = (agent) => { try { return patch(agent && agent.session) } catch { return { ok: false, reason: 'attach-throw' } } }
  let result = { ok: false, reason: 'not-run' }
  try {
    const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
    log({ event: 'init', plugin: 'v3', agents: !!agents })
    if (agents && typeof agents.list === 'function') {
      for (const agent of agents.list() || []) { const r = attach(agent); if (r.ok) result = r }
      if (!result.ok && typeof agents.currentInitiator === 'function') { const r = attach(agents.currentInitiator()); if (r.ok) result = r }
    }
  } catch (error) { log({ event: 'init-error', error: String((error && error.message) || error).slice(0, 400) }) }
  log({ event: 'init-result', ...result })
  if (typeof ctx.on === 'function') {
    try { ctx.on('agent/created', (payload) => { const agent = payload && payload.agent ? payload.agent : payload; const r = attach(agent); log({ event: 'agent-created', ...r }) }) } catch { /* ignore */ }
  }
}
