/**
 * cowork/lib/trace.mjs — 运行溯源（v0.2）
 *
 * 作用：把「这次到底是谁干的、干到哪一步、用了哪个模型、prompt/回复指纹是多少、有没有被采纳」
 * 变成每次运行都落盘的结构化证据（trace.json / TRACE.md / trace-ledger.jsonl）。
 *
 * 设计约束：纯 Node、无第三方依赖；本模块不 import 引擎或车道（避免循环依赖）；
 * 所有函数容错——字段缺失时降级，不抛异常。
 */
import { createHash } from 'node:crypto'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** 溯源文件 schema 版本。 */
export const TRACE_SCHEMA = 'cowork-trace/v1'
/** 单次运行的结构化溯源文件名。 */
export const TRACE_FILE = 'trace.json'
/** 单次运行的中文溯源报告文件名。 */
export const TRACE_MARKDOWN_FILE = 'TRACE.md'
/** 跨运行追加的溯源账本文件名（自愈修复靠它找「上一次正常」）。 */
export const LEDGER_FILE = 'trace-ledger.jsonl'
/** 参与度判定枚举。kimi-not-needed 是路由策略主动跳过，不是故障。 */
export const VERDICTS = ['both-participated', 'kimi-degraded', 'kimi-absent', 'single-side', 'kimi-not-needed']

const VERDICT_LABELS = {
  'both-participated': '两侧都参与',
  'kimi-degraded': 'Kimi 参与受损',
  'kimi-absent': 'Kimi 缺席',
  'single-side': '单侧运行',
  'kimi-not-needed': '按策略单侧（Kimi 非必需）',
}

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ufffd]/g

/** 内部：数值收敛。 */
function num(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/** 内部：字符串收敛。 */
function str(value) {
  return typeof value === 'string' ? value : value == null ? '' : String(value)
}

/** 文本 sha256（空文本返回空串，便于区分「没调用」和「调用了但空」。 */
export function sha256(text) {
  const body = str(text)
  if (!body) return ''
  return createHash('sha256').update(body, 'utf8').digest('hex')
}

/** 指纹短码：前 8 位，给文档和日志用。 */
export function shortHash(hash) {
  const body = str(hash)
  return body ? body.slice(0, 8) : ''
}

/**
 * 配置指纹：只挑「会改变运行结果」的字段，保证同一份有效配置指纹稳定。
 * 用于自愈修复时把当前运行和上次正常运行的配置对齐。
 */
export function configFingerprint(config) {
  const cfg = config && typeof config === 'object' ? config : {}
  const pickLane = (side) => {
    const lane = (cfg.sides && cfg.sides[side] && cfg.sides[side].lane) || {}
    return {
      type: str(lane.type),
      model: str(lane.model),
      baseUrl: str(lane.baseUrl),
      targetId: str(lane.targetId),
      maxTextChars: num(lane.maxTextChars, 0),
    }
  }
  const material = {
    sides: { dsh: pickLane('dsh'), kimi: pickLane('kimi') },
    weights: {
      default: cfg.weights && cfg.weights.default,
      zhBoost: cfg.weights && cfg.weights.zhBoost,
      minWeight: num(cfg.weights && cfg.weights.minWeight, 0),
      kimiMinShare: num(cfg.weights && cfg.weights.kimiMinShare, 0),
      capability: cfg.weights && cfg.weights.capability,
    },
    limits: {
      kimiMaxCallsPerRun: num(cfg.limits && cfg.limits.kimiMaxCallsPerRun, 0),
      kimiTimeBudgetMs: num(cfg.limits && cfg.limits.kimiTimeBudgetMs, 0),
      concurrency: num(cfg.limits && cfg.limits.concurrency, 0),
    },
    fusion: {
      synthSide: str(cfg.fusion && cfg.fusion.synthSide),
      synthesize: Boolean(cfg.fusion && cfg.fusion.synthesize),
      allowSingleSide: Boolean(cfg.fusion && cfg.fusion.allowSingleSide),
      capabilityInfluence: num(cfg.fusion && cfg.fusion.capabilityInfluence, 0),
    },
    planner: { mode: str(cfg.planner && cfg.planner.mode), lane: str(cfg.planner && cfg.planner.lane) },
    judge: { mode: str(cfg.judge && cfg.judge.mode), lane: str(cfg.judge && cfg.judge.lane) },
  }
  return shortHash(sha256(JSON.stringify(material))) || 'cfg-unknown'
}

/**
 * 回复可用性检查：识别「窗口读错 / OCR 噪声 / 回显了提示词」这类假成功。
 * 返回 null 表示可用；否则返回 { code, detail }。
 * @param {string} text 车道返回的正文
 * @param {{prompt?:string, requireMarker?:boolean, marker?:string, markerFound?:boolean}} [opts]
 */
export function replyIssue(text, opts) {
  const options = opts && typeof opts === 'object' ? opts : {}
  const body = str(text).trim()
  if (!body) return { code: 'empty', detail: '返回空内容' }
  if (options.requireMarker === true && options.markerFound === false) {
    return {
      code: 'marker-missing',
      detail: '读回内容里没有约定标记「' + str(options.marker) + '」，多半是读错窗口或窗口被遮挡',
    }
  }
  const prompt = str(options.prompt)
  // 短答复契约：提示词明确要求「只输出/仅回复/原样/一行/不要解释」时，短正文是正确结果，
  // 不能按长文阈值判 too-short（实测：8 字正确回答曾被误判为缺席）。
  const wantsShort = /(?:只|仅)\s*(?:输出|回复|返回|给出|回答|回)|不要\s*(?:解释|复述|任何|多余)|原样|逐字|一行|一个字符/.test(prompt)
  const looksLikeCode = /```|^\s*(?:def |class |import |from |function |const |let |#)/m.test(body)
  const minChars = Number.isFinite(options.minChars) ? Math.max(0, options.minChars) : (wantsShort || looksLikeCode ? 1 : 24)
  if (body.length < minChars) return { code: 'too-short', detail: '正文仅 ' + body.length + ' 字，不足以作为子任务产出' }
  const controls = (body.match(CONTROL_RE) || []).length
  if (controls > 0 && controls / body.length > 0.005) {
    return { code: 'control-chars', detail: '含 ' + controls + ' 个控制/替换字符，疑似 OCR 噪声' }
  }
  const cjk = (body.match(CJK_RE) || []).length
  const visible = body.replace(/\s/g, '').length || 1
  const cjkRatio = cjk / visible
  if (!wantsShort && !looksLikeCode && cjkRatio < 0.12 && /[\u4e00-\u9fff]/.test(prompt)) {
    return { code: 'low-cjk', detail: '中文字符占比 ' + Math.round(cjkRatio * 100) + '%，与中文作答契约不符' }
  }
  if (prompt.length >= 200) {
    const echo = echoRatio(body, prompt)
    if (echo >= 0.3) {
      return { code: 'echoes-prompt', detail: '约 ' + Math.round(echo * 100) + '% 的内容与输入提示词重合，疑似读到了提示词窗口' }
    }
  }
  if (/^\{[\s\S]*\}$/.test(body) && body.length < 4000 && /"(ok|target_id|reply|tool|error)"\s*:/.test(body)) {
    return { code: 'tool-json', detail: '正文是工具 JSON 回执，不是内容产出' }
  }
  return null
}

/** 内部：12 字窗口在参考文本里的命中比例，用来识别「回显提示词」。 */
function echoRatio(text, reference) {
  const body = text.replace(/\s+/g, '')
  const ref = reference.replace(/\s+/g, '')
  if (body.length < 24 || ref.length < 24) return 0
  const size = 12
  const step = Math.max(size, Math.floor(body.length / 120))
  let total = 0
  let hit = 0
  for (let i = 0; i + size <= body.length; i += step) {
    total += 1
    if (ref.indexOf(body.slice(i, i + size)) >= 0) hit += 1
  }
  return total ? hit / total : 0
}

/** 内部：把某一侧的原始结果收敛成溯源记录。 */
function sideRecord(result) {
  if (!result) {
    return {
      ok: false,
      invoked: false,
      skippedReason: '',
      lane: '',
      model: '',
      startedAt: null,
      finishedAt: null,
      latencyMs: 0,
      chars: 0,
      tokens: 0,
      replySha256: '',
      promptSha256: '',
      requestId: '',
      conversationKey: '',
      turnId: '',
      transport: '',
      error: '',
    }
  }
  const text = str(result.text)
  const tokens = result.usage && typeof result.usage === 'object' ? num(result.usage.totalTokens, 0) : 0
  return {
    ok: Boolean(result.ok),
    invoked: result.invoked !== false,
    skippedReason: str(result.skippedReason),
    lane: str(result.lane),
    model: str(result.model),
    startedAt: Number.isFinite(result.startedAt) ? result.startedAt : null,
    finishedAt: Number.isFinite(result.finishedAt) ? result.finishedAt : null,
    latencyMs: num(result.latencyMs, 0),
    chars: text ? Array.from(text).length : 0,
    tokens,
    replySha256: str(result.replySha256) || sha256(text),
    promptSha256: str(result.promptSha256),
    requestId: str(result.requestId),
    conversationKey: str(result.conversationKey),
    turnId: str(result.turnId),
    transport: str(result.transport),
    toolRequests: Array.isArray(result.toolRequests)
      ? result.toolRequests.map(function (item) { return { tool: str(item && item.tool), why: str(item && item.why) } })
      : [],
    executed: Array.isArray(result.executed)
      ? result.executed.map(function (item) { return { tool: str(item && item.tool), ok: Boolean(item && item.ok) } })
      : [],
    error: str(result.error),
    quality: result.quality && typeof result.quality === 'object' ? { code: str(result.quality.code), detail: str(result.quality.detail) } : null,
  }
}

/**
 * 计算参与度与判定。
 * minShareTarget 为计划参与质量占比目标；coverage 为「Kimi 成功产出子任务的权重质量 / 全计划质量」。
 */
export function attendanceOf(ctx) {
  const trace = ctx || {}
  const subtasks = Array.isArray(trace.subtasks) ? trace.subtasks : []
  const expectedSides = Array.isArray(trace.expectedSides) ? trace.expectedSides : ['dsh', 'kimi']
  const routing = trace.routing && typeof trace.routing === 'object' ? trace.routing : null
  const kimiPlan = trace.kimiPlan && typeof trace.kimiPlan === 'object' ? trace.kimiPlan : {}
  const minShareTarget = num(kimiPlan.minShareTarget, 0)
  const budget = num(kimiPlan.budget, 0)
  const selected = Array.isArray(kimiPlan.selected) ? kimiPlan.selected : null
  const selectedSet = selected ? new Set(selected) : null

  let totalMass = 0
  let kimiMass = 0
  let dshOk = 0
  let kimiAttempted = 0
  let kimiOk = 0
  const kimiSkipped = []
  const adoptedByKimi = []
  for (const item of subtasks) {
    const weight = num(item.weight, 0)
    totalMass += weight
    const kimi = item.sides && item.sides.kimi ? item.sides.kimi : null
    const dsh = item.sides && item.sides.dsh ? item.sides.dsh : null
    if (dsh && dsh.ok) dshOk += 1
    const planned = selectedSet ? selectedSet.has(item.id) : Boolean(kimi && kimi.invoked)
    if (kimi && kimi.invoked) kimiAttempted += 1
    if (kimi && kimi.ok) {
      kimiOk += 1
      if (planned) kimiMass += weight
    } else if (planned) {
      kimiSkipped.push({ id: item.id, reason: (kimi && (kimi.skippedReason || kimi.error)) || '未产出' })
    }
    const merge = item.merge && typeof item.merge === 'object' ? item.merge : {}
    if (merge.winner === 'kimi' || (Array.isArray(merge.adoptedSides) && merge.adoptedSides.indexOf('kimi') >= 0)) {
      adoptedByKimi.push(item.id)
    }
  }

  const coverage = totalMass > 0 ? kimiMass / totalMass : 0
  let verdict = 'both-participated'
  let reason = ''
  if (routing && routing.decision === 'skip' && expectedSides.indexOf('kimi') < 0) {
    verdict = 'kimi-not-needed'
    reason = '按路由策略跳过 Kimi：' + (routing.reason || '任务不需要 Kimi 车道')
  } else if (expectedSides.length < 2) {
    verdict = 'single-side'
    reason = '只配置了 ' + expectedSides.join(' / ') + ' 一侧'
  } else if (kimiAttempted === 0 || kimiOk === 0) {
    verdict = 'kimi-absent'
    reason = kimiAttempted === 0
      ? 'Kimi 一次都没有被调用（检查 kimiMaxCallsPerRun / 计划选择）'
      : 'Kimi 调用了 ' + kimiAttempted + ' 次但全部不可用'
  } else if (kimiOk < kimiAttempted) {
    verdict = 'kimi-degraded'
    reason = 'Kimi 调用 ' + kimiAttempted + ' 次，只有 ' + kimiOk + ' 次产出可用内容'
  } else if (minShareTarget > 0 && coverage + 1e-9 < minShareTarget) {
    verdict = 'kimi-degraded'
    reason = 'Kimi 覆盖 ' + Math.round(coverage * 100) + '%，低于保底目标 ' + Math.round(minShareTarget * 100) + '%'
  }
  if (!reason && verdict === 'both-participated') {
    reason = 'Kimi 调用 ' + kimiAttempted + ' 次全部可用，覆盖 ' + Math.round(coverage * 100) + '%'
  }
  return {
    verdict,
    verdictLabel: VERDICT_LABELS[verdict] || verdict,
    verdictReason: reason,
    expectedSides: expectedSides.slice(),
    dshOk,
    kimiAttempted,
    kimiOk,
    kimiSkipped,
    adoptedByKimi,
    coverage: Math.round(coverage * 1000) / 1000,
    minShareTarget,
    budget,
  }
}

/**
 * 组装一次运行的结构化溯源。
 * ctx: { runId, task, mode, pluginVersion, configFingerprint, startedAt, finishedAt, expectedSides,
 *        sides, plan, results, merges, judgments, kimiPlan, kimiCalls, kimiCallLimit }
 */
export function buildTrace(ctx) {
  const source = ctx && typeof ctx === 'object' ? ctx : {}
  const plan = source.plan && typeof source.plan === 'object' ? source.plan : {}
  const subtasks = Array.isArray(plan.subtasks) ? plan.subtasks : []
  const results = source.results && typeof source.results === 'object' ? source.results : {}
  const merges = source.merges && typeof source.merges === 'object' ? source.merges : {}
  const judgments = source.judgments && typeof source.judgments === 'object' ? source.judgments : {}
  const sides = source.sides && typeof source.sides === 'object' ? source.sides : {}

  const items = subtasks.map((subtask) => {
    const list = Array.isArray(results[subtask.id]) ? results[subtask.id] : []
    const bySide = {}
    for (const side of ['dsh', 'kimi']) {
      bySide[side] = sideRecord(list.find((item) => item && item.side === side))
    }
    const merge = merges[subtask.id] && typeof merges[subtask.id] === 'object' ? merges[subtask.id] : {}
    const grafts = Array.isArray(merge.grafts) ? merge.grafts : []
    const adoptedSides = []
    if (merge.winner === 'dsh' || merge.winner === 'kimi') adoptedSides.push(merge.winner)
    for (const graft of grafts) {
      const from = graft && graft.from === 'kimi' ? 'kimi' : graft && graft.from === 'dsh' ? 'dsh' : ''
      if (from && adoptedSides.indexOf(from) < 0) adoptedSides.push(from)
    }
    return {
      id: str(subtask.id),
      title: str(subtask.title),
      kind: str(subtask.kind),
      weight: num(subtask.weight, 0),
      sides: bySide,
      judgments: Array.isArray(judgments[subtask.id])
        ? judgments[subtask.id].map((j) => ({
            side: str(j && j.side),
            score: Math.round(num(j && j.score, 0) * 1000) / 1000,
            weight: Math.round(num(j && j.weight, 0) * 1000) / 1000,
            finalScore: Math.round(num(j && j.finalScore, 0) * 1000) / 1000,
          }))
        : [],
      merge: {
        winner: str(merge.winner),
        confidence: Math.round(num(merge.confidence, 0) * 1000) / 1000,
        grafts: grafts.length,
        adoptedSides,
      },
    }
  })

  const trace = {
    schema: TRACE_SCHEMA,
    runId: str(source.runId),
    task: str(source.task),
    mode: str(source.mode || 'auto'),
    pluginVersion: str(source.pluginVersion),
    configFingerprint: str(source.configFingerprint),
    startedAt: Number.isFinite(source.startedAt) ? source.startedAt : null,
    finishedAt: Number.isFinite(source.finishedAt) ? source.finishedAt : null,
    expectedSides: Array.isArray(source.expectedSides) ? source.expectedSides.slice() : ['dsh', 'kimi'],
    routing: source.routing && typeof source.routing === 'object'
      ? {
          version: str(source.routing.version),
          decision: str(source.routing.decision),
          origin: str(source.routing.origin),
          policy: str(source.routing.policy),
          reason: str(source.routing.reason),
          confidence: num(source.routing.confidence, 0),
          forceKimi: Boolean(source.routing.forceKimi),
          importance: source.routing.importance && typeof source.routing.importance === 'object'
            ? {
                score: num(source.routing.importance.score, 0),
                level: str(source.routing.importance.level),
                label: str(source.routing.importance.label),
                reasons: Array.isArray(source.routing.importance.reasons) ? source.routing.importance.reasons.slice(0, 8) : [],
                highThreshold: num(source.routing.importance.highThreshold, 0),
                lowThreshold: num(source.routing.importance.lowThreshold, 0),
              }
            : null,
          dominance: source.routing.dominance && typeof source.routing.dominance === 'object'
            ? {
                kimiShare: num(source.routing.dominance.kimiShare, 0),
                dshShare: num(source.routing.dominance.dshShare, 0),
                evenShare: num(source.routing.dominance.evenShare, 0),
                minKimiShare: num(source.routing.dominance.minKimiShare, 0),
                dominant: str(source.routing.dominance.dominant),
              }
            : null,
          signals: source.routing.signals && typeof source.routing.signals === 'object' ? source.routing.signals : null,
          circuit: source.routing.circuit && typeof source.routing.circuit === 'object' ? source.routing.circuit : null,
        }
      : null,
    sides: {
      dsh: sideMetaOf(sides.dsh),
      kimi: sideMetaOf(sides.kimi),
    },
    kimiPlan: {
      selected: Array.isArray(source.kimiPlan && source.kimiPlan.selected) ? source.kimiPlan.selected.slice() : [],
      skipped: Array.isArray(source.kimiPlan && source.kimiPlan.skipped) ? source.kimiPlan.skipped.slice() : [],
      coverage: Math.round(num(source.kimiPlan && source.kimiPlan.coverage, 0) * 1000) / 1000,
      minShareTarget: Math.round(num(source.kimiPlan && source.kimiPlan.minShareTarget, 0) * 1000) / 1000,
      budget: num(source.kimiPlan && source.kimiPlan.budget, 0),
      belowTarget: Boolean(source.kimiPlan && source.kimiPlan.belowTarget),
      forced: Boolean(source.kimiPlan && source.kimiPlan.forced),
    },
    subtasks: items,
  }
  trace.attendance = attendanceOf(trace)
  trace.repairHint = repairHintOf(trace)
  return trace
}

/** 内部：单侧元信息（车道/模型/可用性）。 */
function sideMetaOf(meta) {
  const item = meta && typeof meta === 'object' ? meta : {}
  const lane = item.lane && typeof item.lane === 'object' ? item.lane : {}
  return {
    label: str(item.label),
    laneType: str(lane.type || item.laneType),
    model: str(item.model || lane.model),
    ok: item.ok !== false,
    detail: str(item.detail),
  }
}

/** 内部：按判定给修复建议（自愈工具的输入）。 */
function repairHintOf(trace) {
  const attendance = trace.attendance || {}
  const verdict = attendance.verdict
  if (verdict === 'both-participated' || verdict === 'kimi-not-needed') return null
  const steps = []
  if (verdict === 'kimi-absent') {
    steps.push('先跑 cowork_doctor 看 Kimi 车道是否可用（python / 桥目录 / 目标校准 / 前台空闲）')
    steps.push('再跑 cowork_repair{symptom:"kimi-absent"}：会按 trace-ledger 找回上次正常的配置并尝试安全修复后重跑')
  } else if (verdict === 'kimi-degraded') {
    steps.push('Kimi 有调用但产出不可用或被预算截断：cowork_repair{symptom:"kimi-degraded"} 会核对窗口读取与预算')
    steps.push('如果原因是 kimiMaxCallsPerRun 太小，修复会返回 configPatch，下次运行自动抬高覆盖')
  } else {
    steps.push('单侧运行：补齐另一侧车道后重跑，或在配置里显式 fusion.allowSingleSide=true 接受单侧')
  }
  return { verdict, steps }
}

/** 中文溯源报告（给人看）。 */
export function renderTraceMarkdown(trace) {
  const t = trace && typeof trace === 'object' ? trace : {}
  const attendance = t.attendance && typeof t.attendance === 'object' ? t.attendance : {}
  const subtasks = Array.isArray(t.subtasks) ? t.subtasks : []
  const lines = []
  lines.push('# Cowork 溯源报告', '')
  lines.push('- 运行 id：' + (t.runId || '—'))
  lines.push('- schema：' + (t.schema || TRACE_SCHEMA))
  lines.push('- 运行模式：' + (t.mode || '—'))
  lines.push('- 插件版本：' + (t.pluginVersion || '—'))
  lines.push('- 配置指纹：' + (t.configFingerprint || '—'))
  lines.push('- 参与判定：**' + (attendance.verdictLabel || '—') + '**（' + (attendance.verdictReason || '') + '）')
  if (t.routing) {
    const details = []
    if (t.routing.importance) {
      details.push('重要度 ' + Number(t.routing.importance.score || 0).toFixed(2) + '（' + (t.routing.importance.label || t.routing.importance.level || '—') + '）')
    }
    if (t.routing.dominance) {
      const label = t.routing.dominance.dominant === 'dsh' ? 'DSH 占优' : t.routing.dominance.dominant === 'kimi' ? 'Kimi 占优' : '接近'
      details.push('Kimi 权重占比 ' + Math.round(Number(t.routing.dominance.kimiShare || 0) * 100) + '%（' + label + '）')
    }
    if (t.routing.forceKimi) details.push('重要任务强制 Kimi')
    if (t.routing.decision === 'skip' || t.routing.forceKimi) {
      lines.push('- 路由：' + (t.routing.decision === 'skip' ? '跳过 Kimi' : 'Kimi 强制上场') +
        '（' + (t.routing.reason || '未给原因') + (details.length ? '；' + details.join('；') : '') + '）')
    }
  }
  lines.push('- Kimi：计划 ' + (t.kimiPlan && t.kimiPlan.selected ? t.kimiPlan.selected.length : 0) +
    ' 个子任务 · 实际调用 ' + num(attendance.kimiAttempted, 0) + ' 次 · 成功 ' + num(attendance.kimiOk, 0) +
    ' 次 · 覆盖 ' + Math.round(num(attendance.coverage, 0) * 100) + '%（保底目标 ' +
    Math.round(num(attendance.minShareTarget, 0) * 100) + '%）')
  if (attendance.kimiSkipped && attendance.kimiSkipped.length) {
    lines.push('- Kimi 未覆盖：' + attendance.kimiSkipped.map((item) => item.id + '（' + item.reason + '）').join('；'))
  }
  const adopted = attendance.adoptedByKimi || []
  lines.push('- Kimi 内容被采纳的子任务：' + (adopted.length ? adopted.join('、') : '无（本轮只作为对照）'))
  lines.push('')
  lines.push('| 子任务 | 权重 | DSH 参与 | Kimi 参与 | 采纳 | 指纹（回复） |')
  lines.push('|---|---|---|---|---|---|')
  for (const item of subtasks) {
    const dsh = item.sides && item.sides.dsh ? item.sides.dsh : {}
    const kimi = item.sides && item.sides.kimi ? item.sides.kimi : {}
    lines.push('| ' + (item.id || '—') + ' | ' + num(item.weight, 0) + '/5 | ' + sideCell(dsh) +
      ' | ' + sideCell(kimi) + ' | ' + ((item.merge && item.merge.adoptedSides || []).join('+') || '—') +
      ' | ' + (shortHash(kimi.replySha256) || shortHash(dsh.replySha256) || '—') + ' |')
  }
  lines.push('')
  lines.push('## 逐侧明细', '')
  lines.push('| 子任务 | 侧 | 车道/模型 | 字数 | 耗时 | 结果 | 说明 | prompt 指纹 | 回复指纹 |')
  lines.push('|---|---|---|---|---|---|---|---|---|')
  for (const item of subtasks) {
    for (const side of ['dsh', 'kimi']) {
      const rec = item.sides && item.sides[side] ? item.sides[side] : null
      if (!rec) continue
      lines.push('| ' + (item.id || '—') + ' | ' + side + ' | ' + (rec.lane || rec.model || '—') + ' | ' + rec.chars +
        ' | ' + Math.round(num(rec.latencyMs, 0) / 100) / 10 + 's | ' + (rec.ok ? 'ok' : (rec.invoked ? 'fail' : 'skipped')) +
        ' | ' + (rec.error || rec.skippedReason || (rec.quality && rec.quality.detail) || '—').replace(/\|/g, '/') +
        ' | ' + (shortHash(rec.promptSha256) || '—') + ' | ' + (shortHash(rec.replySha256) || '—') + ' |')
    }
  }
  const hint = t.repairHint && typeof t.repairHint === 'object' ? t.repairHint : null
  if (hint) {
    lines.push('')
    lines.push('## 修复建议', '')
    for (const step of Array.isArray(hint.steps) ? hint.steps : []) lines.push('- ' + step)
  }
  lines.push('', '---', '溯源由 Cowork 自动生成；同目录 trace.json 为机器可读版本。')
  return lines.join('\n')
}

/** 内部：一处参与状态的短文本。 */
function sideCell(record) {
  const rec = record && typeof record === 'object' ? record : {}
  if (rec.invoked === false) return '跳过' + (rec.skippedReason ? '（' + rec.skippedReason + '）' : '')
  if (rec.ok) return '✓ ' + rec.chars + ' 字/' + Math.round(num(rec.latencyMs, 0) / 100) / 10 + 's'
  return '✗ ' + (rec.error || rec.quality && rec.quality.detail || '失败').slice(0, 40)
}

/** 写 trace.json + TRACE.md 到运行目录；返回两个文件路径。 */
export async function writeTraceArtifacts(dir, trace) {
  const target = path.resolve(String(dir))
  await mkdir(target, { recursive: true })
  const jsonPath = path.join(target, TRACE_FILE)
  const mdPath = path.join(target, TRACE_MARKDOWN_FILE)
  await writeFile(jsonPath, JSON.stringify(trace, null, 2), 'utf8')
  await writeFile(mdPath, renderTraceMarkdown(trace), 'utf8')
  return { trace: jsonPath, traceMarkdown: mdPath }
}

/**
 * 追加一条账本记录（一行一个 JSON）。
 * 记录刻意只留检索必需字段：自愈要靠它找「同一插件版本 + 同一模式上一次正常」。
 */
export async function appendLedger(outputDir, trace) {
  const dir = path.resolve(String(outputDir || '.cowork'))
  await mkdir(dir, { recursive: true })
  const attendance = trace && trace.attendance ? trace.attendance : {}
  const entry = {
    schema: TRACE_SCHEMA,
    runId: str(trace && trace.runId),
    at: num(trace && trace.finishedAt, Date.now()),
    mode: str(trace && trace.mode),
    pluginVersion: str(trace && trace.pluginVersion),
    configFingerprint: str(trace && trace.configFingerprint),
    verdict: str(attendance.verdict),
    routing: trace && trace.routing && trace.routing.decision ? str(trace.routing.decision) : '',
    routingReason: trace && trace.routing && trace.routing.reason ? str(trace.routing.reason).slice(0, 120) : '',
    importanceScore: trace && trace.routing && trace.routing.importance ? num(trace.routing.importance.score, 0) : 0,
    routingForced: Boolean(trace && trace.routing && trace.routing.forceKimi),
    kimiAttempted: num(attendance.kimiAttempted, 0),
    kimiOk: num(attendance.kimiOk, 0),
    coverage: num(attendance.coverage, 0),
    minShareTarget: num(attendance.minShareTarget, 0),
    failures: (Array.isArray(trace && trace.subtasks) ? trace.subtasks : [])
      .map((item) => {
        const kimi = item && item.sides ? item.sides.kimi : null
        const dsh = item && item.sides ? item.sides.dsh : null
        const out = []
        if (kimi && kimi.invoked !== false && !kimi.ok) out.push('kimi:' + (kimi.quality && kimi.quality.code || kimi.error || 'fail').slice(0, 80))
        if (dsh && dsh.invoked !== false && !dsh.ok) out.push('dsh:' + (dsh.error || 'fail').slice(0, 80))
        return out
      })
      .flat()
      .slice(0, 20),
    sides: {
      dsh: str(trace && trace.sides && trace.sides.dsh && trace.sides.dsh.model),
      kimi: str(trace && trace.sides && trace.sides.kimi && trace.sides.kimi.model),
    },
    winners: (() => {
      const stat = { dsh: 0, kimi: 0 }
      for (const item of (Array.isArray(trace && trace.subtasks) ? trace.subtasks : [])) {
        const winner = item && item.merge ? item.merge.winner : ''
        if (stat[winner] !== undefined) stat[winner] += 1
      }
      return stat
    })(),
    adoptedKimi: Array.isArray(attendance.adoptedByKimi) ? attendance.adoptedByKimi.length : 0,
  }
  await appendFile(path.join(dir, LEDGER_FILE), JSON.stringify(entry) + '\n', 'utf8')
  return entry
}

/** 读账本（最近 limit 条，坏行忽略）。 */
export async function readLedger(outputDir, options) {
  const opts = options && typeof options === 'object' ? options : {}
  const limit = Math.max(1, Math.min(500, Math.trunc(num(opts.limit, 60))))
  const file = path.join(path.resolve(String(outputDir || '.cowork')), LEDGER_FILE)
  let text = ''
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return []
  }
  const out = []
  for (const line of text.split(/\r?\n/)) {
    const body = line.trim()
    if (!body) continue
    try {
      const parsed = JSON.parse(body)
      if (parsed && typeof parsed === 'object') out.push(parsed)
    } catch {
      /* 单行坏了不影响其它记录 */
    }
  }
  return out.slice(-limit)
}

/**
 * 账本统计：按插件版本统计两侧胜率与 Kimi 稳定性，供证据权重使用。
 * 返回 { samples, dsh: {winRate}, kimi: {winRate, availability}, lastHealthy }
 */
export function ledgerStats(entries) {
  const list = Array.isArray(entries) ? entries.filter((item) => item && typeof item === 'object') : []
  const out = {
    samples: list.length,
    dsh: { runs: 0, participated: 0, winRate: 0.5 },
    kimi: { runs: 0, attempted: 0, ok: 0, availability: 0.5 },
    lastHealthy: null,
  }
  if (!list.length) return out
  let kimiAttempted = 0
  let kimiOk = 0
  let dshWins = 0
  let kimiWins = 0
  for (const entry of list) {
    out.dsh.runs += 1
    const attempted = num(entry.kimiAttempted, 0)
    const ok = num(entry.kimiOk, 0)
    kimiAttempted += attempted
    kimiOk += ok
    if (attempted > 0 && ok >= attempted) out.lastHealthy = entry
    const winners = entry.winners && typeof entry.winners === 'object' ? entry.winners : {}
    dshWins += num(winners.dsh, 0)
    kimiWins += num(winners.kimi, 0)
  }
  const decided = dshWins + kimiWins
  out.kimi.attempted = kimiAttempted
  out.kimi.ok = kimiOk
  out.kimi.availability = kimiAttempted > 0 ? kimiOk / kimiAttempted : 0.5
  out.dsh.winRate = decided > 0 ? dshWins / decided : 0.5
  out.kimi.winRate = decided > 0 ? kimiWins / decided : 0.5
  return out
}

/** 给 cowork_run 返回文本用的溯源摘要（固定 3-6 行）。 */
export function traceSummaryLines(trace) {
  const t = trace && typeof trace === 'object' ? trace : {}
  const attendance = t.attendance && typeof t.attendance === 'object' ? t.attendance : {}
  const lines = []
  lines.push('## 溯源（' + TRACE_SCHEMA + '）')
  lines.push('- 判定：' + (attendance.verdictLabel || '—') + '（' + (attendance.verdictReason || '') + '）')
  if (t.routing && (t.routing.decision === 'skip' || t.routing.forceKimi)) {
    const bits = []
    if (t.routing.importance) bits.push('重要度 ' + Number(t.routing.importance.score || 0).toFixed(2) + '（' + (t.routing.importance.label || t.routing.importance.level || '—') + '）')
    if (t.routing.dominance) bits.push('Kimi 权重占比 ' + Math.round(Number(t.routing.dominance.kimiShare || 0) * 100) + '%')
    lines.push('- 路由：' + (t.routing.decision === 'skip' ? '跳过 Kimi' : 'Kimi 强制上场') +
      '（' + (t.routing.reason || '未给原因') + (bits.length ? '；' + bits.join('；') : '') + '）')
  }
  const selected = t.kimiPlan && Array.isArray(t.kimiPlan.selected) ? t.kimiPlan.selected : []
  lines.push('- Kimi：计划 ' + (selected.length ? selected.join('/') : '—') +
    ' · 调用 ' + num(attendance.kimiAttempted, 0) + ' 次 · 成功 ' + num(attendance.kimiOk, 0) + ' 次 · 覆盖 ' +
    Math.round(num(attendance.coverage, 0) * 100) + '%')
  const subtasks = Array.isArray(t.subtasks) ? t.subtasks : []
  const parts = []
  for (const item of subtasks) {
    const kimi = item.sides && item.sides.kimi ? item.sides.kimi : {}
    let state = '—'
    if (kimi.invoked === false) state = '跳过'
    else if (kimi.ok) state = '✓'
    else state = '✗'
    const adopted = item.merge && Array.isArray(item.merge.adoptedSides) ? item.merge.adoptedSides : []
    parts.push(item.id + ' Kimi' + state + '→' + (adopted.join('+') || '无采纳'))
  }
  if (parts.length) lines.push('- 子任务：' + parts.join('；'))
  lines.push('- 配置指纹：' + (t.configFingerprint || '—') + ' · 产物：trace.json / TRACE.md')
  return lines
}
