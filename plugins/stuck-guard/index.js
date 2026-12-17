// @local/dsh-stuck-guard — 卡死自愈：重复拦截 + 停滞取消 + 输出复读折叠 + 中文纠错注入
// DSH Host 插件入口（ESM，零第三方依赖，只用 Node 内置模块）
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'dsh-stuck-guard'
export const inject = ['systemPrompt']

const DEFAULTS = {
  enabled: true,
  repeatLimit: 3,          // 同一轮内同 name + 同规范化参数，第 4 次起 deny
  repeatWindowMinutes: 10,
  pingPongCycles: 3,       // A,B,A,B,A,B 三循环后 deny
  stallMinutes: 10,        // 无进展 -> inject 警告，每轮一次
  stallCancelMinutes: 30,  // 无进展且无在飞工具 -> cancel；0 关闭
  cancelAfterCorrections: 2,
  pollSeconds: 30,
  language: 'zh',
  includeInPrompt: true,
  foldRepeatedOutput: true,  // llm/stream：检测到输出复读时折叠后续内容
  outputRepeatRatio: 0.6,    // 8-gram 重复率阈值（0.3~0.95）
}

const MAX_FINGERPRINT = 2000 // 参数签名截断长度，防大参数打爆内存
const MAX_SIG_MAP = 256      // 单轮签名表上限，防内存膨胀
const MAX_SEQ = 64           // ping-pong 序列保留长度

// 只读观察类工具：轮询同一个「无参数/固定参数」调用是正常操作（窗口状态、文件状态会变），
// 不参与重复与乒乓计数。可用 config.exemptTools 覆盖这个列表。
const DEFAULT_EXEMPT_TOOLS = [
  'promptbridge_windows',
  'promptbridge_capture',
  'promptbridge_status',
  'ops_stat',
  'ops_glob',
  'ops_grep',
  'ops_inspect_local_file',
  'ops_read_files',
  'github_activity',
  'insight_status',
  'resume_guard_status',
  'get_goal',
  'list_agents',
  'job_list',
  'job_output',
  'session_status',
  'context_sources',
]

function clampInt(v, min, max, fallback) {
  const n = Math.floor(Number(v))
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function clampRatio(v, fallback) {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.min(0.95, Math.max(0.3, n))
}

function normalizeConfig(raw) {
  const c = (raw && typeof raw === 'object') ? raw : {}
  const exempt = Array.isArray(c.exemptTools)
    ? c.exemptTools.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim())
    : DEFAULT_EXEMPT_TOOLS.slice()
  return {
    enabled: c.enabled !== false,
    repeatLimit: clampInt(c.repeatLimit, 1, 100, DEFAULTS.repeatLimit),
    repeatWindowMinutes: clampInt(c.repeatWindowMinutes, 1, 1440, DEFAULTS.repeatWindowMinutes),
    pingPongCycles: clampInt(c.pingPongCycles, 2, 20, DEFAULTS.pingPongCycles),
    stallMinutes: clampInt(c.stallMinutes, 1, 1440, DEFAULTS.stallMinutes),
    stallCancelMinutes: clampInt(c.stallCancelMinutes, 0, 10080, DEFAULTS.stallCancelMinutes),
    cancelAfterCorrections: clampInt(c.cancelAfterCorrections, 1, 20, DEFAULTS.cancelAfterCorrections),
    pollSeconds: clampInt(c.pollSeconds, 5, 600, DEFAULTS.pollSeconds),
    language: c.language === 'en' ? 'en' : 'zh',
    includeInPrompt: c.includeInPrompt !== false,
    foldRepeatedOutput: c.foldRepeatedOutput !== false,
    outputRepeatRatio: clampRatio(c.outputRepeatRatio, DEFAULTS.outputRepeatRatio),
    exemptTools: exempt,
  }
}

// ---------- 纯函数（供 __internals 导出与测试） ----------

function sortDeep(v) {
  if (Array.isArray(v)) return v.map(sortDeep)
  if (v && typeof v === 'object') {
    const out = {}
    for (const k of Object.keys(v).sort()) out[k] = sortDeep(v[k])
    return out
  }
  return v === undefined ? null : v
}

function fingerprintOf(args) {
  let s
  try { s = JSON.stringify(sortDeep(args ?? null)) } catch { s = String(args) }
  if (s.length > MAX_FINGERPRINT) s = s.slice(0, MAX_FINGERPRINT)
  return s
}

// 滑动窗口计数：剔除窗口外时间戳，计入本次，第 limit+1 次起 deny
function decideRepeat({ timestamps, now, windowMs, limit }) {
  const fresh = timestamps.filter((t) => now - t <= windowMs)
  fresh.push(now)
  return { timestamps: fresh, count: fresh.length, deny: fresh.length > limit }
}

// 尾部 2*cycles 项严格 A,B 交替且 A!==B -> deny（含本次调用构成的尾部）
// A/B 用「工具名 + 规范化参数」的签名比较：ops_stat(A)→ops_remove(A)→ops_stat(B)… 是正常逐文件清理，不算空转。
function pingPongEntry(item) {
  if (typeof item === 'string') return { sig: item, name: item }
  return {
    sig: String((item && item.sig) ?? ''),
    name: String((item && item.name) ?? (item && item.sig) ?? ''),
  }
}

function decidePingPong({ sequence, cycles }) {
  const need = cycles * 2
  if (!Array.isArray(sequence) || sequence.length < need) return { deny: false }
  const tail = sequence.slice(-need).map(pingPongEntry)
  const a = tail[0]
  const b = tail[1]
  if (!a.sig || !b.sig || a.sig === b.sig) return { deny: false }
  for (let i = 0; i < tail.length; i++) {
    if (tail[i].sig !== (i % 2 === 0 ? a.sig : b.sig)) return { deny: false }
  }
  return { deny: true, a: a.name, b: b.name, aSig: a.sig, bSig: b.sig }
}

// ---------- 输出复读守卫（llm/stream） ----------
// 模型在超长上下文里偶发「复读」：同一句/同一段反复输出（实测一条消息 4.8 万字、
// 「执行。」出现 2627 次）。这里在流式输出上做 8-gram 重复率检测，命中后保留已经
// 产生的部分并追加提示，后续重复内容不再进入会话历史与界面。

const OUTPUT_WINDOW = 1800
const OUTPUT_MIN = 1200
const OUTPUT_STEP = 200
const OUTPUT_HITS = 2
const OUTPUT_MARK = '\n\n【dsh-stuck-guard】检测到输出陷入重复，已折叠后续内容。'

function repeatRatio(text) {
  const s = String(text || '').slice(-OUTPUT_WINDOW)
  if (s.length < 400) return 0
  const size = 8
  const counts = new Map()
  let total = 0
  for (let i = 0; i + size <= s.length; i += 1) {
    const gram = s.slice(i, i + size)
    counts.set(gram, (counts.get(gram) || 0) + 1)
    total += 1
  }
  if (!total) return 0
  let repeated = 0
  for (const count of counts.values()) if (count > 1) repeated += count - 1
  return repeated / total
}

function recordFold(entry) {
  try {
    const dir = join(homedir(), '.dsh', 'stuck-guard')
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'repeats.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`)
  } catch { /* 记录失败不影响主流程 */ }
}

function guardStream(next, cfg) {
  return (async function* guarded() {
    const produced = await next()
    const source = produced && typeof produced[Symbol.asyncIterator] === 'function' ? produced : produced()
    let cur = null
    for await (const chunk of source) {
      let out = chunk
      try {
        if (chunk && typeof chunk === 'object') {
          if (chunk.type === 'block-start') {
            cur = { index: chunk.index, text: '', folded: false, checked: 0, hits: 0, visible: '' }
          } else if (cur && (chunk.type === 'reasoning-delta' || chunk.type === 'text-delta')) {
            const piece = typeof chunk.text === 'string' ? chunk.text : ''
            cur.text += piece
            if (cur.folded) {
              out = null
            } else if (cur.text.length >= OUTPUT_MIN && cur.text.length - cur.checked >= OUTPUT_STEP) {
              cur.checked = cur.text.length
              if (repeatRatio(cur.text) >= cfg.outputRepeatRatio) {
                cur.hits += 1
                if (cur.hits >= OUTPUT_HITS) {
                  cur.folded = true
                  const before = cur.text.slice(0, cur.text.length - piece.length)
                  cur.visible = before + OUTPUT_MARK
                  out = { ...chunk, text: OUTPUT_MARK }
                  recordFold({ block: chunk.type, kept: cur.text.length })
                }
              } else {
                cur.hits = 0
              }
            }
          } else if (cur && cur.folded && chunk.type === 'block-end' && chunk.block) {
            out = { ...chunk, block: { ...chunk.block, text: cur.visible } }
          }
        }
      } catch {
        out = chunk
      }
      if (out !== null && out !== undefined) yield out
      if (chunk && chunk.type === 'block-end' && cur && (chunk.index === undefined || chunk.index === cur.index)) cur = null
    }
  })()
}

export const __internals = { fingerprintOf, decideRepeat, decidePingPong, normalizeConfig, repeatRatio, guardStream, DEFAULT_EXEMPT_TOOLS }

// ---------- 状态与文案 ----------

function freshState() {
  return {
    agent: null,
    turnActive: false,
    calls: new Map(), // 签名(name+fp) -> number[] 调用时间戳
    seq: [],          // 本轮工具签名序列 { sig, name }（ping-pong 判定用）
    denies: 0,        // 本轮 deny 次数
    inFlight: 0,      // 在飞工具数
    lastProgressAt: Date.now(),
    warned: false,    // 本轮是否已注入停滞警告
  }
}

function keyOf(o) {
  if (!o) return null
  const v = o.sessionId ?? o.id ?? (o.session && o.session.id)
  return v == null ? null : String(v)
}

const PROMPT_TEXT = [
  '## 防卡死守则（dsh-stuck-guard v0.2.2）',
  '- 同一工具 + 同一参数最多连续调用 3 次，第 4 次会被系统拦截。',
  '- 禁止复读：不要连续重复同一句/同一段（例如反复写「执行」「时间紧」）。发现自己在重复时立刻停下，只发一次工具调用；等待后台任务时不要空转轮询，直接结束本轮等完成通知。',
  '- 不要在两个工具之间来回空转（A,B,A,B 会被拦截），每步必须产出新信息。',
  '- 只读观察类工具（promptbridge_windows、ops_stat、ops_glob、ops_grep、ops_read_files 等）可以反复轮询同一参数，不会被重复拦截。',
  '- 卡住时按顺序执行：1) 先总结已确认的结果；2) 换一条实质不同的路径（换命令/换参数/换数据源）；3) 仍无路可走就向用户说明卡点并结束本轮。',
].join('\n')

const repeatReason = (tool, count, windowMin) =>
  `【dsh-stuck-guard】拦截：工具「${tool}」在 ${windowMin} 分钟内已用完全相同的参数调用 ${count} 次，判定为原地打转。` +
  `请立即执行：1）先用一两句话总结目前已经确认的结果；2）换一条实质不同的做法（换命令、换参数或换数据源），禁止再发同样的调用；3）如果没有别的路可走，直接向用户说明卡点并结束本轮。`

const pingPongReason = (a, b, cycles) =>
  `【dsh-stuck-guard】拦截：检测到「${a}」与「${b}」之间来回空转（已连续 ${cycles} 个循环、没有新进展）。` +
  `请立即执行：1）先总结已确认的结果；2）换成能产出新信息的做法；3）做不到就向用户提问并结束本轮。`

const stallWarnText = (stallMin) =>
  `【dsh-stuck-guard】提醒：本轮已 ${stallMin} 分钟没有任何进展。请马上改变策略：` +
  `1）先总结已确认的结果；2）换一条实质不同的路径；3）若确实无路可走，直接向用户说明卡点并结束本轮，不要继续等待。`

const stallCancelReason = (cancelMin) =>
  `本轮已 ${cancelMin} 分钟无进展且无在飞工具，dsh-stuck-guard 自动结束本轮。`

const denyCancelReason = (denies) =>
  `本轮已连续 ${denies} 次命中重复拦截仍不改正，dsh-stuck-guard 自动结束本轮。`

// ---------- 插件入口 ----------

export function apply(ctx, config) {
  const cfg = normalizeConfig(config)
  const states = new Map() // sessionId -> state
  const windowMs = cfg.repeatWindowMinutes * 60000
  const exemptTools = new Set(cfg.exemptTools)

  if (cfg.includeInPrompt) {
    try {
      ctx.effect(() => ctx.systemPrompt.section({ name: 'stuck-guard', order: 40, text: PROMPT_TEXT }))
    } catch { /* 绝不抛错 */ }
  }

  const stateFor = (id) => {
    let st = states.get(id)
    if (!st) { st = freshState(); states.set(id, st) }
    return st
  }

  ctx.on('agent/created', ({ agent }) => {
    try {
      const id = keyOf(agent)
      if (!id) return
      const st = freshState() // 同一 id 重建时干净覆盖
      st.agent = agent
      states.set(id, st)
    } catch { /* ignore */ }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    try {
      const id = keyOf(agent)
      if (id) states.delete(id)
    } catch { /* ignore */ }
  })

  ctx.on('session/event', (session, event) => {
    try {
      const id = keyOf(session)
      if (!id || !event) return
      const st = states.get(id) // 没有存活 Agent 的状态不跟踪，避免内存泄漏
      if (!st) return
      const now = Date.now()
      switch (event.type) {
        case 'turn/start': // 重置本轮窗口与计数
          st.turnActive = true
          st.calls.clear()
          st.seq = []
          st.denies = 0
          st.warned = false
          st.lastProgressAt = now
          break
        case 'turn/end': // 清在飞工具
          st.inFlight = 0
          st.turnActive = false
          st.lastProgressAt = now
          break
        case 'tool/call':
          st.inFlight += 1
          st.lastProgressAt = now
          break
        case 'tool/result':
          st.inFlight = Math.max(0, st.inFlight - 1)
          st.lastProgressAt = now
          break
        case 'assistant/message':
          st.lastProgressAt = now
          break
        default:
          break
      }
    } catch { /* ignore */ }
  })

  const allow = (next) => {
    try {
      return Promise.resolve(next()).catch(() => ({ kind: 'allow' }))
    } catch {
      return { kind: 'allow' }
    }
  }

  ctx.on('tools/pre-execute', (exec, next) => {
    try {
      if (!cfg.enabled) return allow(next)
      const id = keyOf(exec && exec.agent)
      if (!id) return allow(next)
      const st = stateFor(id)
      if (exec.agent) st.agent = exec.agent
      if (!st.turnActive) return allow(next)
      // 只读观察类工具：轮询同一参数是正常操作，不参与重复/乒乓计数
      if (exemptTools.has(String(exec.name))) return allow(next)

      const now = Date.now()
      const fingerprint = fingerprintOf(exec.arguments)
      const sig = `${exec.name}\n${fingerprint}`

      // 1) 重复拦截
      const rep = decideRepeat({ timestamps: st.calls.get(sig) || [], now, windowMs, limit: cfg.repeatLimit })
      if (st.calls.size > MAX_SIG_MAP) st.calls.clear()
      st.calls.set(sig, rep.timestamps)

      // 2) ping-pong 拦截：存「工具名 + 参数」签名，避免把逐文件清理误判成空转
      const seqSig = createHash('sha1').update(sig).digest('hex').slice(0, 24)
      st.seq.push({ sig: seqSig, name: exec.name })
      if (st.seq.length > MAX_SEQ) st.seq.splice(0, st.seq.length - MAX_SEQ)

      let deny = null
      if (rep.deny) {
        deny = { code: 'STUCK_REPEAT', reason: repeatReason(exec.name, rep.count, cfg.repeatWindowMinutes) }
      } else {
        const pp = decidePingPong({ sequence: st.seq, cycles: cfg.pingPongCycles })
        if (pp.deny) deny = { code: 'STUCK_PINGPONG', reason: pingPongReason(pp.a, pp.b, cfg.pingPongCycles) }
      }

      if (deny) {
        st.denies += 1
        if (st.denies >= cfg.cancelAfterCorrections) {
          try { st.agent && st.agent.cancel({ kind: 'hook', reason: denyCancelReason(st.denies) }) } catch { /* ignore */ }
        }
        return { kind: 'deny', reason: deny.reason, info: { name: exec.name, code: deny.code, reason: deny.reason } }
      }
      return allow(next)
    } catch {
      return allow(next)
    }
  })

  const tick = () => {
    try {
      if (!cfg.enabled) return
      const now = Date.now()
      for (const st of states.values()) {
        try {
          if (!st.turnActive) continue
          const idleMs = now - st.lastProgressAt
          if (cfg.stallCancelMinutes > 0 && st.inFlight === 0 && idleMs >= cfg.stallCancelMinutes * 60000) {
            st.lastProgressAt = now // 防止对同一轮反复 cancel
            st.warned = false
            try { st.agent && st.agent.cancel({ kind: 'hook', reason: stallCancelReason(cfg.stallCancelMinutes) }) } catch { /* ignore */ }
            continue
          }
          if (!st.warned && st.inFlight === 0 && idleMs >= cfg.stallMinutes * 60000) {
            st.warned = true // 每轮只警告一次
            const message = {
              id: randomUUID(),
              role: 'user',
              content: [{ type: 'text', text: stallWarnText(cfg.stallMinutes) }],
              source: { kind: 'dsh-stuck-guard' },
            }
            try { st.agent && st.agent.inject(message) } catch { /* ignore */ }
          }
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  ctx.effect(() => {
    const id = setInterval(tick, cfg.pollSeconds * 1000)
    return () => clearInterval(id)
  })

  // 输出复读守卫：折叠 llm 流里的重复段。整段 fail-open，任何异常都原样放行。
  if (cfg.foldRepeatedOutput && typeof ctx.on === 'function') {
    try {
      ctx.on('llm/stream', (options, next) => {
        try {
          if (!cfg.enabled) return next()
          if (typeof next !== 'function') return undefined
          return guardStream(next, cfg)
        } catch {
          return next()
        }
      })
    } catch { /* ignore */ }
  }
}
