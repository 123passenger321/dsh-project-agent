// @local/dsh-anti-hallucination — 抗幻觉闸门：证据账本 + 工作区知识注入 + 交付前审计
// 解决的问题：模型容易把没有证据的内容说成事实，长任务里早期小偏差会被后续推理放大。
// 做法（零第三方依赖）：
//   1. 常驻系统提示段：证据纪律 / 不确定闸门 / 长任务防漂移 / 不假装有 logprobs；
//   2. 动态注入工作区 .dsh/knowledge/INDEX.md（有就注入，没有就静默跳过）；
//   3. 监听会话事件，记录本会话的工具调用与结果作为证据账本（只存内存，上限裁剪）；
//   4. 工具 evidence_audit：抽取文本里的路径/数字/命令/URL，对照证据与工作区检查，列出未验证项。
import fs from 'node:fs'
import path from 'node:path'

export const name = 'dsh-anti-hallucination'
export const inject = ['systemPrompt']

export const VERSION = '0.1.0'
const PROMPT_ORDER = 44
const WORKSPACE_CONTEXT_ORDER = 860
const MAX_EVIDENCE_ENTRIES = 120
const MAX_EVIDENCE_TEXT = 4000
const MAX_TOTAL_EVIDENCE = 240000
const MAX_CLAIMS = 80

const DEFAULTS = {
  enabled: true,
  includeInPrompt: true,
  workspaceKnowledge: true,
  maxKnowledgeChars: 2400,
  promptOrder: PROMPT_ORDER,
}

export function normalizeConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  const order = Number(c.promptOrder)
  const maxChars = Number(c.maxKnowledgeChars)
  return {
    enabled: c.enabled !== false,
    includeInPrompt: c.includeInPrompt !== false,
    workspaceKnowledge: c.workspaceKnowledge !== false,
    maxKnowledgeChars: Number.isFinite(maxChars) && maxChars > 200 ? Math.min(maxChars, 12000) : DEFAULTS.maxKnowledgeChars,
    promptOrder: Number.isFinite(order) && order > 0 ? order : DEFAULTS.promptOrder,
  }
}

export const PROMPT_TEXT = [
  '【抗幻觉闸门（dsh-anti-hallucination）】',
  '- 事实断言先取证：以本工作区文件或命令输出为准，标 path:line 或命令+退出码；未取证的标「未验证」，不写成结论。',
  '- 不确定信号（缺证据、来源冲突、关键数字/路径/命令未验证、多步推断）→ 先自查补证；仍无法确认且影响方向/不可逆，用 ask_user_question 带选项提问。合理提问/承认不知道算合格，无依据肯定断言算错误。',
  '- 长任务防漂移：关键结论前重读来源，不把上一轮未验证推断当事实；交付前用 evidence_audit 检查文本里的路径、数字、命令、URL。',
  '- 不假装有 token 概率：DSH 不暴露 logprobs，置信度以证据状态为准。',
].join('\n')

function clip(s, n) {
  const text = String(s == null ? '' : s)
  return text.length > n ? text.slice(0, n) + '…' : text
}

function textOfContent(content) {
  if (typeof content === 'string') return content.trim()
  if (Array.isArray(content)) {
    return content.map((p) => {
      if (typeof p === 'string') return p
      if (p && typeof p.text === 'string') return p.text
      return ''
    }).filter(Boolean).join('\n').trim()
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text.trim()
  return ''
}

function textOfToolResult(data) {
  if (!data) return ''
  if (typeof data === 'string') return data
  const msg = data.message || {}
  const fromMsg = textOfContent(msg.content) || (typeof msg.text === 'string' ? msg.text : '')
  if (fromMsg) return fromMsg
  if (typeof data.text === 'string') return data.text
  if (typeof data.result === 'string') return data.result
  if (data.result !== undefined) {
    try { return JSON.stringify(data.result) } catch { return '' }
  }
  return textOfContent(data.content)
}

function argsText(args) {
  if (!args || typeof args !== 'object') return typeof args === 'string' ? clip(args, 600) : ''
  const parts = []
  for (const k of ['command', 'description', 'file_path', 'path', 'pattern', 'query', 'url', 'target', 'name']) {
    if (typeof args[k] === 'string' && args[k].trim()) parts.push(args[k].trim())
  }
  if (!parts.length) {
    try { return clip(JSON.stringify(args), 600) } catch { return '' }
  }
  return clip(parts.join(' | '), 600)
}

function keyOf(agent) {
  if (!agent) return ''
  return String(agent.id || (agent.session && agent.session.id) || '')
}

function serviceOf(ctx, name) {
  return ctx && typeof ctx.get === 'function' ? ctx.get(name) : undefined
}

function isText(v) {
  return typeof v === 'string' && v.trim().length > 0
}

function cwdOfSession(session) {
  try {
    if (session && session.header && isText(session.header.cwd)) return session.header.cwd
  } catch { /* ignore */ }
  return undefined
}

function cwdFromScope(ctx, scope) {
  try {
    const sessions = serviceOf(ctx, 'sessions')
    const workingDirectory = serviceOf(ctx, 'workingDirectory')
    if (scope && typeof scope === 'object' && typeof scope.id === 'string') {
      const session = sessions && typeof sessions.get === 'function' ? sessions.get(scope.id) : undefined
      if (session) {
        if (workingDirectory && typeof workingDirectory.get === 'function') {
          const dir = workingDirectory.get(session)
          if (isText(dir)) return dir
        }
        const fromHeader = cwdOfSession(session)
        if (fromHeader) return fromHeader
      }
    }
    if (workingDirectory && isText(workingDirectory.defaultDirectory)) return workingDirectory.defaultDirectory
  } catch { /* ignore */ }
  return undefined
}

function cwdFromAgent(ctx, agent) {
  try {
    const sessions = serviceOf(ctx, 'sessions')
    const workingDirectory = serviceOf(ctx, 'workingDirectory')
    const session = agent && sessions && typeof sessions.get === 'function'
      ? sessions.get(agent.id || (agent.session && agent.session.id))
      : undefined
    if (session) {
      if (workingDirectory && typeof workingDirectory.get === 'function') {
        const dir = workingDirectory.get(session)
        if (isText(dir)) return dir
      }
      const fromHeader = cwdOfSession(session)
      if (fromHeader) return fromHeader
    }
    const agentCwd = agent && agent.session ? cwdOfSession(agent.session) : undefined
    if (agentCwd) return agentCwd
    if (workingDirectory && isText(workingDirectory.defaultDirectory)) return workingDirectory.defaultDirectory
  } catch { /* ignore */ }
  return undefined
}

// ---------- 工作区知识包读取与注入 ----------
const knowledgeCache = new Map()

export function readKnowledgeRaw(cwd) {
  const file = path.join(cwd, '.dsh', 'knowledge', 'INDEX.md')
  try {
    const st = fs.statSync(file)
    const cached = knowledgeCache.get(file)
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.text
    const text = fs.readFileSync(file, 'utf8')
    if (knowledgeCache.size > 40) knowledgeCache.clear()
    knowledgeCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, text })
    return text
  } catch {
    return ''
  }
}

export function buildKnowledgeContext(rawText, maxChars) {
  const text = String(rawText || '').trim()
  if (!text) return ''
  const limit = Math.max(200, Number(maxChars) || DEFAULTS.maxKnowledgeChars)
  const cut = text.length > limit ? text.slice(0, limit) + '\n…（已截断，完整内容读 `.dsh/knowledge/INDEX.md`）' : text
  return [
    '## 工作区知识包（硬事实，来自本工作区）',
    '以下是本工作区 `.dsh/knowledge/INDEX.md`（生成时快照，带来源与哈希）。回答工作区事实前先核对；冲突或过期时以当前文件/命令为准，不要用通用记忆替代。',
    cut,
  ].join('\n')
}

// ---------- 声明抽取与审计（纯函数） ----------
const VERSION_RE = /\bv?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/g
const URL_RE = /https?:\/\/[^\s<>"'`）)】\]]+/g
const WIN_PATH_RE = /(?:[A-Za-z]:[\\/]|\\\\[A-Za-z0-9_.-]+[\\/])[^\s<>"'`|?*)\]）】，。；：、！？（）【】「」]+/g
const REL_PATH_RE = /(?<![\w./-])(?:[\w.\-@\u4e00-\u9fff]+[\\/])+[\w.\-@\u4e00-\u9fff]+\.[A-Za-z0-9]{1,10}/g
const CMD_RE = /(?:^|[\s`"'（(])((?:node|npm|pnpm|yarn|npx|git|python3?|py|pwsh|powershell|pip3?|uv|cargo|go|make|pytest|bash|sh)\s+[^\n`"'）)]{2,160})/g
const NUM_RES = [
  /(?<![\w.])\d+(?:\.\d+)?\s?%/g,
  /(?<![\w.])\d+\.\d+(?![\w.])/g,
  /(?<![\w.])\d{1,3}(?:,\d{3})+(?:\.\d+)?/g,
  /(?<![\w.])\d+(?:\.\d+)?\s?(?:(?:ms|MB|GB|KB|TB|px|files?|lines?|tokens?)(?![A-Za-z])|秒|分钟|小时|天|周|行|条|个|次|项|处|倍|万|亿|元|年)/g,
  /(?<![\w.])\d{4,}(?![\w.])/g,
]

function trimPunct(s) {
  return String(s || '').trim().replace(/[.,;:，。；：、)\]}】）]+$/g, '').trim()
}

function trimPath(s) {
  let p = trimPunct(s)
  p = p.replace(/:\d+(?::\d+)?$/, '')
  return trimPunct(p)
}

function maskRanges(text, ranges) {
  const chars = text.split('')
  for (const [start, end] of ranges) {
    for (let i = start; i < end && i < chars.length; i++) chars[i] = ' '
  }
  return chars.join('')
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function extractClaims(rawText) {
  const text = String(rawText || '')
  const claims = []
  const seen = new Set()
  const add = (kind, value, extra = {}) => {
    const v = String(value || '').trim()
    if (!v) return
    const key = kind + '\0' + v.toLowerCase()
    if (seen.has(key) || claims.length >= MAX_CLAIMS) return
    seen.add(key)
    claims.push(Object.assign({ kind, value: clip(v, 220) }, extra))
  }
  const ranges = []
  for (const m of text.matchAll(URL_RE)) {
    add('url', trimPunct(m[0]))
    ranges.push([m.index, m.index + m[0].length])
  }
  for (const m of text.matchAll(WIN_PATH_RE)) {
    const val = trimPath(m[0])
    if (!val) continue
    add('path', val)
    ranges.push([m.index, m.index + m[0].length])
  }
  const maskedForPaths = maskRanges(text, ranges)
  for (const m of maskedForPaths.matchAll(REL_PATH_RE)) {
    const val = trimPath(m[0])
    if (!val) continue
    add('path', val)
    ranges.push([m.index, m.index + m[0].length])
  }
  for (const m of text.matchAll(CMD_RE)) {
    const raw = m[1] || m[0]
    const start = m.index + (m[0].length - raw.length)
    const cmd = trimPunct(raw).replace(/\s+/g, ' ')
    if (!cmd || /[\u4e00-\u9fff]/.test(cmd)) continue
    add('command', cmd)
    ranges.push([start, start + raw.length])
  }
  const versionRanges = []
  for (const m of text.matchAll(VERSION_RE)) versionRanges.push([m.index, m.index + m[0].length])
  const maskedForNums = maskRanges(text, ranges.concat(versionRanges))
  for (const re of NUM_RES) {
    for (const m of maskedForNums.matchAll(re)) {
      const value = trimPunct(m[0])
      if (!value) continue
      const digits = value.replace(/,/g, '').replace(/\s+/g, '').match(/\d+(?:\.\d+)?/)
      if (!digits) continue
      const core = digits[0]
      const isBig = re === NUM_RES[NUM_RES.length - 1]
      if (isBig && /^(19|20)\d{2}$/.test(core) && maskedForNums[m.index + m[0].length] !== '年') continue
      add('number', value, { core, percent: value.includes('%') || value.includes('％') })
    }
  }
  return claims
}

function normalizeText(s) {
  return String(s || '').replace(/\\/g, '/').toLowerCase()
}

function containsToken(corpus, token) {
  if (!corpus || !token) return false
  const t = String(token).toLowerCase()
  if (corpus.toLowerCase().includes(t)) return true
  return normalizeText(corpus).includes(normalizeText(token))
}

function numberInCorpus(corpus, claim) {
  if (!corpus) return false
  const core = escapeRegExp(claim.core)
  if (claim.percent) {
    const rePct = new RegExp('(?<![\\d.])' + core + '\\s*[%％]')
    if (rePct.test(corpus)) return true
  }
  const re = new RegExp('(?<![\\d.])' + core + '(?![\\d.])')
  return re.test(corpus)
}

function verifyClaim(claim, ctx) {
  const corpus = ctx.corpus
  let status = 'unverified'
  let reason = '未在工具证据/知识包中找到'
  if (claim.kind === 'url') {
    if (containsToken(corpus, claim.value)) { status = 'verified'; reason = '出现在工具证据/知识包中' }
  } else if (claim.kind === 'path') {
    if (ctx.cwd) {
      const p = claim.value
      const candidates = [p]
      if (/^[A-Za-z]:[\\/]/.test(p) || p.startsWith('/')) candidates.unshift(p)
      for (const cand of candidates) {
        try {
          const abs = path.isAbsolute(cand) ? cand : path.join(ctx.cwd, cand.replace(/\\/g, '/'))
          if (fs.existsSync(abs)) { status = 'verified'; reason = '文件系统存在'; break }
        } catch { /* ignore */ }
      }
    }
    if (status !== 'verified') {
      const base = claim.value.replace(/\\/g, '/').split('/').pop()
      if (containsToken(corpus, claim.value) || (base && base.includes('.') && containsToken(corpus, base))) {
        status = 'verified'
        reason = '出现在工具证据/知识包中'
      }
    }
  } else if (claim.kind === 'command') {
    const cmd = claim.value.replace(/\s+/g, ' ').toLowerCase()
    if (corpus.toLowerCase().includes(cmd) || normalizeText(corpus).includes(cmd)) {
      status = 'verified'
      reason = '命令出现在工具调用/证据中'
    }
  } else if (claim.kind === 'number') {
    if (numberInCorpus(corpus, claim)) { status = 'verified'; reason = '数字出现在工具证据/知识包中' }
  }
  return Object.assign({}, claim, { status, reason })
}

export function auditText(text, options = {}) {
  const evidence = Array.isArray(options.evidence) ? options.evidence : []
  const cwd = options.cwd ? path.resolve(options.cwd) : undefined
  const knowledge = typeof options.knowledge === 'string' ? options.knowledge : ''
  const parts = []
  if (knowledge) parts.push(knowledge)
  evidence.forEach((e, i) => {
    parts.push('[evidence #' + (i + 1) + ' ' + (e.tool || 'tool') + '] ' + (e.args || '') + '\n' + (e.text || ''))
  })
  const corpus = parts.join('\n')
  const claims = extractClaims(text).map((claim) => verifyClaim(claim, { corpus, cwd }))
  const verified = claims.filter((c) => c.status === 'verified').length
  const unverified = claims.filter((c) => c.status !== 'verified').map((c) => ({ kind: c.kind, value: c.value }))
  return {
    total: claims.length,
    verified,
    unverifiedCount: unverified.length,
    evidenceCount: evidence.length,
    claims,
    unverified,
  }
}

export function renderAudit(result, extra = {}) {
  const lines = []
  lines.push('证据审计：共 ' + result.total + ' 条，已核实 ' + result.verified + '，未验证 ' + result.unverifiedCount + '（工具证据 ' + result.evidenceCount + ' 条）')
  if (!result.total) {
    lines.push('未发现需要核对的路径、数字、命令或 URL。')
    return lines.join('\n')
  }
  if (result.unverifiedCount) {
    lines.push('未验证：')
    for (const item of result.unverified.slice(0, 20)) lines.push('- [' + item.kind + '] ' + item.value)
    if (result.unverified.length > 20) lines.push('- … 另有 ' + (result.unverified.length - 20) + ' 条')
    lines.push('处理：补查/重跑命令 → 改为「未验证」或向用户提问；不要把它们当作已验证事实。')
  } else {
    lines.push('全部在证据/工作区/知识包中找到；仍以来源文件与当前命令输出为准。')
  }
  if (extra.cwd) lines.push('工作区：' + extra.cwd)
  return lines.join('\n')
}

// ---------- 会话状态与证据账本 ----------
const states = new Map()

function stateFor(sid) {
  let st = states.get(sid)
  if (!st) {
    st = { id: sid, entries: [], totalChars: 0, calls: new Map(), lastAssistantText: '', toolCalls: 0, session: undefined }
    states.set(sid, st)
  }
  return st
}

function pushEvidence(st, entry) {
  st.entries.push(entry)
  st.totalChars += (entry.args || '').length + (entry.text || '').length
  while (st.entries.length > MAX_EVIDENCE_ENTRIES || (st.totalChars > MAX_TOTAL_EVIDENCE && st.entries.length > 1)) {
    const removed = st.entries.shift()
    st.totalChars -= (removed.args || '').length + (removed.text || '').length
  }
}

function currentAgent(ctx, exec) {
  const agents = serviceOf(ctx, 'agents')
  const initiator = agents && typeof agents.currentInitiator === 'function' ? agents.currentInitiator() : undefined
  return initiator || (exec && exec.agent) || undefined
}

export function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig)
  if (!cfg.enabled) return

  if (cfg.includeInPrompt) {
    try {
      ctx.effect(() => ctx.systemPrompt.section({ name: 'anti-hallucination', order: cfg.promptOrder, text: PROMPT_TEXT }))
    } catch { /* 系统提示不可用不能让插件挂掉 */ }
  }

  if (cfg.workspaceKnowledge) {
    try {
      ctx.effect(() => ctx.systemPrompt.context({
        name: 'anti-hallucination:workspace',
        order: WORKSPACE_CONTEXT_ORDER,
        text: (assembly) => {
          try {
            const cwd = cwdFromScope(ctx, assembly && assembly.scope)
            if (!cwd) return ''
            return buildKnowledgeContext(readKnowledgeRaw(cwd), cfg.maxKnowledgeChars)
          } catch { return '' }
        },
      }))
    } catch { /* 上下文注入失败不影响提示段 */ }
  }

  ctx.on('agent/created', (payload) => {
    try {
      const agent = payload && payload.agent
      const sid = keyOf(agent)
      if (sid) {
        const st = stateFor(sid)
        if (agent && agent.session) st.session = agent.session
      }
    } catch { /* ignore */ }
  })

  ctx.on('agent/disposed', (payload) => {
    try {
      const sid = keyOf(payload && payload.agent)
      if (sid) states.delete(sid)
    } catch { /* ignore */ }
  })

  ctx.on('session/event', (session, event) => {
    try {
      if (!event) return
      const sid = String(session && session.id)
      if (!sid) return
      const st = stateFor(sid)
      if (!st.session) st.session = session
      if (event.type === 'tool/call') {
        const data = event.data || {}
        const callId = String(data.callId || data.id || '')
        st.toolCalls += 1
        if (callId) {
          if (st.calls.size > 200) st.calls.clear()
          st.calls.set(callId, { name: String(data.name || 'tool'), args: argsText(data.arguments) })
        }
        return
      }
      if (event.type === 'tool/result') {
        const data = event.data || {}
        const message = data.message || {}
        const callId = String(message.toolCallId || message.callId || (message.source && message.source.callId) || data.callId || '')
        const call = st.calls.get(callId) || { name: String(data.name || data.tool || 'tool'), args: '' }
        if (callId) st.calls.delete(callId)
        const isError = Boolean(message.isError || data.isError)
        pushEvidence(st, { at: Date.now(), tool: call.name, args: call.args, ok: !isError, text: clip(textOfToolResult(data), MAX_EVIDENCE_TEXT) })
        return
      }
      if (event.type === 'assistant/message') {
        const data = event.data || {}
        const message = data.message || data
        const text = textOfContent(message && message.content !== undefined ? message.content : data.content)
        if (text) st.lastAssistantText = clip(text, 12000)
      }
    } catch { /* 事件处理绝不抛错 */ }
  })

  ctx.inject(['tools'], (scope) => {
    try {
      scope.effect(() => scope.tools.register({
        name: 'evidence_audit',
        description: 'Audit a draft answer against recorded tool evidence and the workspace knowledge pack: extracts file paths, numbers, commands and URLs, and reports which are verified and which are unverified. Call before delivering a factual answer.',
        parameters: {
          text: { type: 'string', description: 'Text to audit; defaults to the last assistant message in this session.' },
        },
        timeoutMs: 15000,
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, value) => [{ type: 'text', text: (value && typeof value.text === 'string') ? value.text : JSON.stringify(value, null, 2) }],
        },
        async execute(args, exec) {
          try {
            const agent = currentAgent(ctx, exec)
            const sid = keyOf(agent)
            const st = sid ? states.get(sid) : undefined
            const cwd = cwdFromAgent(ctx, agent) || (st && st.session ? cwdOfSession(st.session) : undefined)
            const text = args && typeof args.text === 'string' && args.text.trim() ? args.text : (st ? st.lastAssistantText : '')
            if (!String(text || '').trim()) {
              return { ok: false, text: '没有可审计的文本：请传 text，或先生成一条回答。' }
            }
            const knowledge = cwd ? readKnowledgeRaw(cwd) : ''
            const result = auditText(text, { evidence: st ? st.entries : [], cwd, knowledge })
            return {
              ok: true,
              evidenceCount: result.evidenceCount,
              summary: { total: result.total, verified: result.verified, unverified: result.unverifiedCount },
              unverified: result.unverified,
              claims: result.claims,
              cwd: cwd || null,
              text: renderAudit(result, { cwd }),
            }
          } catch (error) {
            return { ok: false, text: 'evidence_audit failed: ' + (error && error.message ? error.message : String(error)) }
          }
        },
      }))
    } catch { /* 工具服务不可用时静默降级 */ }
  })
}

export const __internals = { extractClaims, auditText, renderAudit, normalizeConfig, buildKnowledgeContext, argsText, textOfContent }
