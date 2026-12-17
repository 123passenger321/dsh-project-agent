/**
 * 编排引擎：任务 -> 计划（加权子任务）-> 两侧并行 -> 评分仲裁 -> 融合终稿 -> 产物落盘。
 * 对外入口：runCoWork / resolveRuntime；所有进度通过 onEvent 推送。
 *
 * v0.2：
 *  - Kimi 参与由 pickKimiSubtasks 按「重要度 × 亲和度 + 保底份额」挑选，不再按波次先到先得；
 *  - 每次运行产出 trace.json / TRACE.md 并追加 trace-ledger.jsonl（溯源）；
 *  - 车道不可用时先走 selfheal（暂停 → 安全修复 → 复检），修不好才中止并附修复报告。
 * v0.3.2：
 *  - 任务级路由（lib/routing.mjs）：长中文上下文 / 本地材料 / 字数硬约束默认跳过 Kimi；
 *  - 跳过是有意为之，判定记 kimi-not-needed，不触发自愈，也不要求重跑。
 * v0.3.3：
 *  - 任务重要度 + 权重占优：低重要度且 DSH 占优才省 Kimi；重要任务（训练/上线/评测/迁移等）
 *    即使 DSH 占优也强制 Kimi 至少参与一个子任务（forceKimi）。
 */
import { writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { uid, SIDES, clamp, bodyChars } from './types.mjs'
import { loadConfig, normalizeConfig } from './config.mjs'
import { createLaneRegistry, runPool } from './lanes/index.mjs'
import { planHeuristic, planWithLLM, validatePlan } from './plan.mjs'
import { judgePair } from './judge.mjs'
import { mergeSubtask, assembleFinal } from './fuse.mjs'
import { renderReport } from './report.mjs'
import { distillContext } from './prep.mjs'
import { sideWeights, pickKimiSubtasks, kimiMinShareOf } from './weights.mjs'
import { assessKimiNeed } from './routing.mjs'
import {
  TRACE_SCHEMA,
  appendLedger,
  buildTrace,
  configFingerprint,
  readLedger,
  ledgerStats,
  replyIssue,
  sha256,
  traceSummaryLines,
  writeTraceArtifacts,
} from './trace.mjs'
import { repair } from './selfheal.mjs'

const ZERO_USAGE = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
/** 插件版本：写进溯源，供自愈「同一版本对照」使用。 */
const PLUGIN_VERSION = '0.3.3'

function usageOf(reply) {
  const u = reply && reply.usage ? reply.usage : {}
  const promptTokens = Number(u.promptTokens) || 0
  const completionTokens = Number(u.completionTokens) || 0
  const totalTokens = Number(u.totalTokens) || promptTokens + completionTokens
  return { promptTokens, completionTokens, totalTokens }
}

function addUsage(into, usage) {
  into.promptTokens += usage.promptTokens
  into.completionTokens += usage.completionTokens
  into.totalTokens += usage.totalTokens
  return into
}

function errorText(error) {
  if (!error) return '未知错误'
  return String(error && error.message ? error.message : error)
}

/** 工具结果截断：喂回 Kimi 时不能太长。 */
function clipToolText(text) {
  const s = String(text == null ? '' : text)
  return s.length <= 1200 ? s : s.slice(0, 1200) + '…（已截断）'
}

/**
 * 从 Kimi 答复里拆出「能力请求」块（COWORK-TOOLS）。
 * 容忍代码围栏、OCR 残写（COWORK TOOLS）、无列表符号、args 写成 key=value。
 * @param {string} text 答复正文
 * @returns {{text: string, requests: Array<{tool: string, args: unknown, why: string}>}}
 */
export function parseToolRequests(text) {
  const raw = String(text == null ? '' : text)
  const match = raw.match(/(?:^|\n)[ \t]*(?:[【\[(])?\s*(?:`{3,}[A-Za-z0-9_-]*[ \t]*)?\s*COWORK[-\s_]*TOOLS[ \t]*[】\])]?[ \t]*[:：]?[ \t]*\n?/i)
  if (!match || match.index === undefined) return { text: raw.trim(), requests: [] }
  const body = raw.slice(0, match.index).trim()
  const block = raw
    .slice(match.index + match[0].length)
    .replace(/(?:^|\n)[ \t]*`{3,}[ \t]*(?=\n|$)/g, '\n')
  const requests = []
  let current = null
  let inArgs = false
  const argPairs = (value) => {
    const trimmed = value.trim()
    try {
      return JSON.parse(trimmed)
    } catch { /* 继续按 key=value 解析 */ }
    const out = {}
    for (const pair of trimmed.split(/[,，;]\s*/).filter(Boolean)) {
      const at = pair.indexOf('=')
      if (at <= 0) return trimmed
      out[pair.slice(0, at).trim()] = scalar(pair.slice(at + 1).trim())
    }
    return Object.keys(out).length ? out : trimmed
  }
  const scalar = (value) => {
    const text = String(value).trim().replace(/^["']|["']$/g, '')
    if (text === 'true') return true
    if (text === 'false') return false
    if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text)
    return text
  }
  const ARG_KEYS = ['args', 'arguments', 'command', 'path', 'query', 'pattern', 'url', 'content', 'text', 'name', 'file_path', 'old_string', 'new_string', 'queries']
  for (const line of block.split(/\r?\n/)) {
    const tool = line.match(/^\s*[-*]?\s*tool\s*[:：]\s*(.+)$/i)
    if (tool) {
      if (current) requests.push(current)
      current = { tool: tool[1].trim().replace(/^`|`$/g, ''), args: {}, why: '' }
      inArgs = false
      continue
    }
    if (!current) continue
    const why = line.match(/^\s*why\s*[:：]\s*(.+)$/i)
    if (why) {
      current.why = why[1].trim()
      inArgs = false
      continue
    }
    const argLine = line.match(new RegExp('^\\s*[-*]?\\s*(' + ARG_KEYS.join('|') + ')\\s*[:：]\\s*(.*)$', 'i'))
    if (argLine) {
      const key = argLine[1].toLowerCase().replace(/^arguments$/, 'args')
      const inline = argLine[2].trim()
      if (key === 'args') {
        if (inline) {
          current.args = argPairs(inline)
          inArgs = false
        } else {
          current.args = {}
          inArgs = true
        }
      } else {
        current.args[key] = scalar(inline)
        inArgs = false
      }
      continue
    }
    if (inArgs) {
      const pair = line.match(/^\s{2,}([A-Za-z0-9_$.-]+)\s*[:：]\s*(.+)$/)
      if (pair) {
        current.args[pair[1]] = scalar(pair[2])
        continue
      }
      if (line.trim()) inArgs = false
    }
  }
  if (current) requests.push(current)
  return { text: body, requests: requests.filter(function (item) { return item.tool }) }
}

/**
 * 执行 Kimi 点名的 DSH 能力：逐个调用工具通道，收集结果文本。
 * @param {Array<{tool?: string, args?: unknown}>} requests 能力请求
 * @param {(name: string, args: unknown) => Promise<{ok?: boolean, text?: string, error?: string}>} invokeTool 工具通道
 * @param {number} [limit] 最多执行几条（默认 3）
 * @returns {Promise<{executed: Array<{tool: string, ok: boolean, text: string}>, chunks: string[]}>}
 */
export async function executeToolRequests(requests, invokeTool, limit) {
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 3
  const executed = []
  const chunks = []
  if (typeof invokeTool !== 'function' || !Array.isArray(requests)) return { executed, chunks }
  const usable = requests.filter(function (item) { return item && String(item.tool || '').trim() })
  const ALIAS = { bash: 'pwsh', shell: 'pwsh', powershell: 'pwsh' }
  for (const request of usable.slice(0, max)) {
    let name = String(request.tool).trim().toLowerCase()
    name = ALIAS[name] || name
    const baseArgs = Object.assign({}, request.args && typeof request.args === 'object' ? request.args : {})
    if (name === 'pwsh' && !baseArgs.description) {
      baseArgs.description = String(request.why || '执行 Kimi 请求的命令').slice(0, 60)
    }
    let outcome
    try {
      let result = await invokeTool(name, baseArgs)
      // 工具要求某些必填参数时，用 why 兜底再试一次（典型：pwsh 需要 description）
      const text = String((result && (result.text || result.error)) || '')
      if (result && result.ok === false && /missing required property/i.test(text) && !Object.prototype.hasOwnProperty.call(baseArgs, 'description')) {
        result = await invokeTool(name, Object.assign({ description: String(request.why || '执行 Kimi 请求的工具').slice(0, 60) }, baseArgs))
      }
      const ok = Boolean(result && result.ok !== false)
      outcome = { tool: name, ok, text: clipToolText(String((result && (ok ? result.text : result.error)) || '')) }
    } catch (error) {
      outcome = { tool: name, ok: false, text: clipToolText(errorText(error)) }
    }
    executed.push(outcome)
    chunks.push('### ' + outcome.tool + '\n' + (outcome.ok ? '结果：' : '失败：') + outcome.text)
  }
  return { executed, chunks }
}

/** 解析运行环境：配置 + 车道注册表 + 两侧可用性。 */
export async function resolveRuntime(options) {
  const opts = options || {}
  const config = opts.config || (await loadConfig({ cwd: opts.cwd, explicitPath: opts.configPath }))
  const mode = opts.mode || 'auto'
  const registry = createLaneRegistry(config, {
    mode,
    configPath: opts.configPath || config.source || undefined,
    invokeTool: opts.invokeTool,
    llm: opts.llmService,
  })
  let availability = []
  try {
    availability = await registry.availability()
  } catch (error) {
    availability = SIDES.map(function (side) {
      const lane = registry.get(side)
      return {
        side,
        label: lane ? lane.label : side,
        model: lane ? lane.model : '',
        ok: false,
        detail: '可用性探测失败：' + errorText(error),
      }
    })
  }
  return { config, lanes: registry, availability, mode }
}

/** 依据 dependsOn 计算执行波次（同波次内并行）。 */
function buildWaves(subtasks) {
  const byId = new Map()
  for (const st of subtasks) byId.set(st.id, st)
  const level = new Map()
  function visit(id, stack) {
    if (level.has(id)) return level.get(id)
    const st = byId.get(id)
    if (!st) return 0
    let deep = 0
    const deps = Array.isArray(st.dependsOn) ? st.dependsOn : []
    for (const dep of deps) {
      if (!byId.has(dep) || stack.indexOf(dep) >= 0) continue
      deep = Math.max(deep, visit(dep, stack.concat([id])) + 1)
    }
    level.set(id, deep)
    return deep
  }
  for (const st of subtasks) visit(st.id, [])
  const waves = []
  for (const st of subtasks) {
    const lv = level.get(st.id) || 0
    while (waves.length <= lv) waves.push([])
    waves[lv].push(st)
  }
  return waves
}

function buildSystemPrompt(config, side) {
  const s = (config.sides && config.sides[side]) || {}
  const label = s.label || side
  const lines = ['你正在参加一次双模型协同工作，你的身份是「' + label + '」一方。']
  if (s.role) lines.push('你的长项：' + s.role + '。')
  lines.push('另一个模型会与你并行完成同一个子任务。两侧产出按「子任务重要度 × 模型能力权重」仲裁，胜出内容被采纳，落选方的独到内容也可能被嫁接进终稿。')
  lines.push('请直接给出可直接使用的最终内容：不要复述任务、不要解释流程、不要写"作为AI"之类的话；用简体中文；用 Markdown 结构；结论要具体、可核查。')
  if (side === 'kimi') {
    lines.push('你自身没有 DSH 工具权限。需要读文件、跑命令、查会话或联网时，在正文末尾用 COWORK-TOOLS 块点名（tool / args / why），由 DSH 代你执行。')
    lines.push('只能点名下面这些真实工具名，args 用 JSON：')
    lines.push('- pwsh：{"description":"一句话说明要做什么","command":"PowerShell 命令"}（列目录、跑测试、看 git 都用它）')
    lines.push('- read：{"path":"绝对路径","offset":1,"limit":200}')
    lines.push('- glob：{"pattern":"**/*.md","path":"可选目录"}；grep：{"pattern":"正则","path":"可选路径"}')
    lines.push('- write：{"path":"绝对路径","content":"全文"}；edit：{"file_path":"路径","old_string":"原文","new_string":"新文"}')
    lines.push('- web_fetch：{"url":"https://…"}；web_search：{"queries":["…"]}')
    lines.push('- skill：{"name":"技能名"}；notebook_list / notebook_add / notebook_ask（无参数或见工具说明）')
    lines.push('必填参数不能省：pwsh 必须同时给 description 和 command。')
    lines.push('一次最多点名 3 条；拿到结果后请直接给出最终答案。')
  }
  return lines.join('\n')
}

function buildSubtaskPrompt(subtask, previousText) {
  const base = String(subtask.prompt || subtask.title || '')
  const prev = previousText && previousText.trim() ? previousText : '（无前置产出）'
  if (base.indexOf('{{PREVIOUS}}') >= 0) return base.split('{{PREVIOUS}}').join(prev)
  return base + '\n\n【前置产出（上游子任务结果，可直接引用）】\n' + prev
}

/** 单侧一次调用；失败落成 SideResult，不抛异常。
 *  返回值带溯源字段：invoked / lane / startedAt / finishedAt / promptSha256 / replySha256 / quality。 */
async function callSide(ctx) {
  const lane = ctx.lane
  const side = ctx.side
  const subtask = ctx.subtask
  const startedAt = Date.now()
  const laneKind = String((lane && (lane.kind || lane.type)) || '')
  const base = {
    side,
    invoked: true,
    skippedReason: '',
    lane: laneKind,
    startedAt,
    model: lane && lane.model ? lane.model : '',
  }
  let promptText = ''
  try {
    let prompt = buildSubtaskPrompt(subtask, ctx.previousText)
    let prepStats = null
    const prepCfg = (ctx.config && ctx.config.context) || {}
    const prepForSides = Array.isArray(prepCfg.forSides) ? prepCfg.forSides : ['kimi']
    if (prepCfg.enabled !== false && prepForSides.indexOf(side) >= 0) {
      try {
        const budget = prepCfg.budgetChars && Number(prepCfg.budgetChars[side])
        const distilled = await distillContext({
          raw: prompt,
          subtask,
          side,
          config: ctx.config,
          prepLane: ctx.prepLane && ctx.prepLane.kind !== 'mock' ? ctx.prepLane : null,
        })
        const text = distilled && typeof distilled.prompt === 'string' ? distilled.prompt : ''
        const limit = Number.isFinite(budget) && budget > 0 ? budget : 0
        if (text) {
          prompt = limit > 0 && text.length > limit ? text.slice(0, limit) : text
          prepStats = Object.assign({}, (distilled && distilled.stats) || {}, { mode: (distilled && distilled.mode) || 'heuristic' })
        }
      } catch (error) {
        prepStats = null
      }
    }
    promptText = prompt
    let reply = await lane.complete({
      system: buildSystemPrompt(ctx.config, side),
      prompt,
      meta: { side, subtaskId: subtask.id, kind: subtask.kind },
      signal: ctx.signal,
    })
    // Kimi 点名要用的 DSH 能力：由 DSH 工具通道代执行，再把结果喂回去要最终答案。
    let executed = []
    let toolRequests = Array.isArray(reply && reply.toolRequests) ? reply.toolRequests : []
    if (!toolRequests.length && side === 'kimi') {
      const parsed = parseToolRequests(String((reply && reply.text) || ''))
      if (parsed.requests.length) {
        toolRequests = parsed.requests
        reply = Object.assign({}, reply, { text: parsed.text || String((reply && reply.text) || '') })
      }
    }
    if (side === 'kimi' && toolRequests.length && typeof ctx.invokeTool === 'function') {
      const outcome = await executeToolRequests(toolRequests, ctx.invokeTool, 3)
      executed = outcome.executed
      if (executed.some(function (item) { return item.ok })) {
        try {
          const follow = prompt + '\n\n【DSH 已代你执行下列工具，结果如下】\n' + outcome.chunks.join('\n\n') +
            '\n\n请基于以上结果直接给出最终答案；不要再次请求相同工具。'
          const second = await lane.complete({
            system: buildSystemPrompt(ctx.config, side),
            prompt: follow,
            meta: { side, subtaskId: subtask.id, kind: subtask.kind, followUp: true },
            signal: ctx.signal,
          })
          if (second && String(second.text || '').trim()) reply = second
        } catch (error) {
          /* 工具结果已经拿到：第二轮失败就保留第一轮答案 */
        }
      }
    }
    const text = String((reply && reply.text) || '')
    const finishedAt = Date.now()
    // 回复可用性闸门：识别 OCR 读错窗口 / 回显提示词 / 工具 JSON 这类「假成功」。
    let quality = null
    if (ctx.qualityGate !== false && ctx.mode !== 'demo' && laneKind !== 'mock') {
      quality = replyIssue(text, {
        prompt: buildSubtaskPrompt(subtask, ctx.previousText) + '\n\n' + buildSystemPrompt(ctx.config, side),
        requireMarker: Boolean(reply && reply.markerRequired),
        marker: (reply && reply.marker) || '',
        markerFound: reply && reply.markerFound !== undefined ? reply.markerFound : undefined,
      })
    }
    return Object.assign({}, base, {
      ok: !quality,
      text,
      error: quality ? '回复不可用：' + quality.detail : '',
      quality,
      latencyMs: Number(reply && reply.latencyMs) || finishedAt - startedAt,
      finishedAt,
      usage: usageOf(reply),
      model: (reply && reply.model) || base.model,
      requestId: String((reply && reply.requestId) || ''),
      conversationKey: String((reply && reply.conversationKey) || ''),
      turnId: String((reply && reply.turnId) || ''),
      transport: String((reply && reply.transport) || ''),
      toolRequests,
      executed,
      promptSha256: sha256(promptText),
      replySha256: sha256(text),
      rawText: reply && reply.rawText && ctx.config?.output?.keepRaw !== false ? String(reply.rawText) : '',
      prep: prepStats,
    })
  } catch (error) {
    return Object.assign({}, base, {
      ok: false,
      text: '',
      error: errorText(error),
      quality: null,
      latencyMs: Date.now() - startedAt,
      finishedAt: Date.now(),
      usage: { ...ZERO_USAGE },
      promptSha256: sha256(promptText),
      replySha256: '',
    })
  }
}

/** 补齐 judgments 的 weight / finalScore，保证融合层拿到完整字段。 */
function normalizeJudgments(config, subtask, results, judgments, opts) {
  let weights = { dsh: 0.5, kimi: 0.5 }
  try {
    weights = sideWeights(config, subtask, opts) || weights
  } catch (error) {
    weights = { dsh: 0.5, kimi: 0.5 }
  }
  const influence = clamp(config.fusion ? config.fusion.capabilityInfluence : 0.35, 0, 1, 0.35)
  const bySide = new Map()
  if (Array.isArray(judgments)) for (const j of judgments) bySide.set(j.side, j)
  const out = []
  for (const side of SIDES) {
    const result = (results || []).find(function (r) { return r.side === side })
    if (!result) continue
    let j = bySide.get(side) || { side, score: 0, reasons: [] }
    if (result.ok === false) j = { side, score: 0, reasons: ['该侧调用失败：' + (result.error || '未知')] }
    const weight = Number(weights[side]) || 0
    const score = clamp(Number(j.score), 0, 1, 0)
    out.push({
      side,
      score,
      weight,
      finalScore: score * (1 - influence + 2 * influence * weight),
      reasons: Array.isArray(j.reasons) ? j.reasons : [],
    })
  }
  return out
}

function summarizeWinners(merges) {
  const stat = { dsh: 0, kimi: 0 }
  for (const key of Object.keys(merges || {})) {
    const m = merges[key]
    if (m && stat[m.winner] !== undefined) stat[m.winner] += 1
  }
  return stat
}

function remainingText(plan, mergeMap, subtask) {
  const deps = Array.isArray(subtask.dependsOn) ? subtask.dependsOn : []
  const parts = []
  for (const dep of deps) {
    const m = mergeMap[dep]
    if (!m) continue
    const found = plan.subtasks.find(function (s) { return s.id === dep })
    const title = (found && found.title) || dep
    parts.push('### ' + title + '\n' + String(m.merged || '').slice(0, 6000))
  }
  return parts.join('\n\n')
}

async function writeArtifacts(dir, run) {
  await mkdir(dir, { recursive: true })
  const put = async function (name, content) {
    const file = path.join(dir, name)
    await writeFile(file, content, 'utf8')
    return file
  }
  const files = {}
  files.plan = await put('plan.json', JSON.stringify(run.plan, null, 2))
  files.results = await put('results.json', JSON.stringify(run.results, null, 2))
  files.merges = await put('merges.json', JSON.stringify(run.merges, null, 2))
  files.final = await put('final.md', run.finalMarkdown)
  files.report = await put('report.md', run.reportMarkdown)
  if (run.trace) {
    const traceFiles = await writeTraceArtifacts(dir, run.trace)
    files.trace = traceFiles.trace
    files.traceMarkdown = traceFiles.traceMarkdown
  }
  files.run = await put('run.json', JSON.stringify({
    runId: run.runId,
    task: run.task,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    stats: run.stats,
    warnings: run.warnings,
  }, null, 2))
  return files
}

/** 自愈入口：任何异常都收敛成报告，不影响主流程的报错信息。 */
async function autoHeal(ctx) {
  try {
    return await repair({
      config: ctx.config,
      configPath: ctx.configPath,
      cwd: ctx.cwd,
      outputDir: ctx.outputDir,
      pluginDir: ctx.pluginDir,
      mode: ctx.mode,
      symptom: ctx.symptom,
      runId: ctx.runId,
      task: ctx.task,
      availability: ctx.availability,
      pluginVersion: ctx.pluginVersion,
    })
  } catch (error) {
    return { ok: false, fixes: [], needsHuman: [{ id: 'selfheal', detail: errorText(error) }], availability: null }
  }
}

/** 把自愈结果压成一行中文，给错误信息/警告用。 */
function healSummary(report) {
  if (!report) return ''
  const fixes = (Array.isArray(report.fixes) ? report.fixes : [])
    .map(function (f) { return f.id + (f.applied ? '✓' : '×') + '（' + f.detail + '）' })
  const human = (Array.isArray(report.needsHuman) ? report.needsHuman : [])
    .map(function (item) { return item.title + '：' + item.detail })
  const parts = []
  if (fixes.length) parts.push('自愈动作：' + fixes.join('；'))
  if (human.length) parts.push('需要人工：' + human.join('；'))
  if (report.reference && report.reference.runId) parts.push('参照运行：' + report.reference.runId)
  return parts.length ? '\n' + parts.join('\n') : ''
}

/**
 * 跑一次双模型协同任务。
 * opts: { config, cwd, configPath, mode, onEvent, signal, outputDir, writeArtifacts, synth, planner, maxSubtasks, kimiPolicy }
 */
export async function runCoWork(task, options) {
  const opts = options || {}
  const text = String(task == null ? '' : task).trim()
  if (!text) throw new Error('任务不能为空：请在命令行参数或 cowork_run 的 task 里给出任务描述')

  const startedAt = Date.now()
  const runId = uid('run-')
  const invokeTool = typeof opts.invokeTool === 'function' ? opts.invokeTool : null
  const events = []
  const onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : function () {}
  function emit(type, data) {
    const ev = { type, at: Date.now(), data: data || {} }
    events.push(ev)
    try { onEvent(ev) } catch (error) { /* 订阅方异常不影响主流程 */ }
  }

  const warnings = []
  let cfg = opts.config || (await loadConfig({ cwd: opts.cwd, explicitPath: opts.configPath }))
  if (opts.overrides) cfg = normalizeConfig(cfg, opts.overrides)
  let mode = opts.mode || 'auto'
  if (mode === 'auto' && cfg.demo && cfg.demo.enabled) mode = 'demo'

  const baseDir = path.resolve(opts.cwd || process.cwd(), String((opts.outputDir || (cfg.output && cfg.output.dir) || '.cowork')))
  const ledgerEntries = await readLedger(baseDir, { limit: 200 }).catch(function () { return [] })
  const history = ledgerStats(ledgerEntries)
  // 0. 任务级路由：长中文上下文 / 本地材料 / 字数硬约束默认不拉 Kimi；
  //    v0.3.3 再按任务重要度 + 权重占优决定：简单任务 DSH 占优就不拉，重要任务强制 Kimi 双管齐下。
  //    先用启发式计划做一次规模/占优估算（纯本地，不占用任何车道）。
  const routingMaxSubtasks = clamp(opts.maxSubtasks || cfg.planner.maxSubtasks, 1, 24, 8)
  let routingPlan = null
  try {
    routingPlan = validatePlan(planHeuristic(text, { maxSubtasks: routingMaxSubtasks }), { maxSubtasks: routingMaxSubtasks })
  } catch (error) {
    routingPlan = null
  }
  let routing = assessKimiNeed(text, {
    config: cfg,
    history: ledgerEntries,
    historyStats: history,
    plan: routingPlan,
    override: opts.kimiPolicy,
    enabled: mode !== 'demo' && mode !== 'mock',
  })
  emit('routing', routing)
  if (routing.notice) warnings.push('路由提示：' + routing.notice)

  const runtime = await resolveRuntime({
    config: cfg,
    mode,
    invokeTool: opts.invokeTool,
    llmService: opts.llmService,
    configPath: opts.configPath || (cfg && cfg.source) || undefined,
  })
  let availability = runtime.availability
  emit('lane:availability', { availability, mode })
  // 路由判跳过、但 DSH 侧恰好不可用时，回退到 Kimi 单侧，避免「策略跳过」掩盖真实故障。
  if (routing.decision === 'skip' && !availability.some(function (a) { return a.side === 'dsh' && a.ok }) && availability.some(function (a) { return a.side === 'kimi' && a.ok })) {
    routing = Object.assign({}, routing, {
      decision: 'use',
      origin: 'fallback',
      reason: 'DSH 侧不可用，路由回退到 Kimi 单侧',
    })
  }
  const skipKimi = routing.decision === 'skip'
  const requestedSides = skipKimi
    ? SIDES.filter(function (side) { return side !== 'kimi' })
    : (Array.isArray(opts.sides) && opts.sides.length ? opts.sides : null)
  /** 按当前探测结果算可用侧（requestedSides 过滤后）。 */
  function usableOf(list) {
    return list
      .filter(function (a) { return a.ok && (!requestedSides || requestedSides.indexOf(a.side) >= 0) })
      .map(function (a) { return a.side })
  }
  let usableSides = usableOf(availability)
  const allowSingleSide = opts.allowSingleSide === true || (cfg.fusion && cfg.fusion.allowSingleSide === true)
  const expectedSides = requestedSides || SIDES.slice()
  function missingOf(list) {
    const usable = usableOf(list)
    return expectedSides.filter(function (side) { return usable.indexOf(side) < 0 })
  }
  let missingSides = missingOf(availability)
  let healReport = null
  if (missingSides.length && !allowSingleSide && opts.autoRepair !== false) {
    // 自愈先行：暂停留痕 → 白名单安全修复 → 重新探测。修不好才中止，并把修复报告带出去。
    healReport = await autoHeal({
      config: cfg,
      configPath: opts.configPath,
      cwd: opts.cwd,
      outputDir: baseDir,
      pluginDir: opts.pluginDir,
      mode: mode,
      symptom: 'lane-unavailable:' + missingSides.join(','),
      runId: runId,
      task: text,
      availability: undefined,
      pluginVersion: PLUGIN_VERSION,
    })
    if (healReport && Array.isArray(healReport.availability) && healReport.availability.length) {
      availability = healReport.availability
      usableSides = usableOf(availability)
      missingSides = missingOf(availability)
    }
    emit('selfheal', {
      ok: Boolean(healReport && healReport.ok),
      fixed: (healReport && healReport.fixes || []).filter(function (f) { return f.applied }).map(function (f) { return f.id }),
      missing: missingSides,
    })
    warnings.push('自愈已介入：' + ((healReport && healReport.fixes || []).map(function (f) { return f.id + (f.applied ? '✓' : '×') + '（' + f.detail + '）' }).join('；') || '未执行自动修复'))
  }
  if (!usableSides.length) {
    throw new Error('两侧模型都不可用：请设置 API Key，或启动 Kimi Work 后使用 kimi-control 本机车道 / 用 --demo 先跑离线演示' +
      (skipKimi ? '\n提示：本轮按路由跳过了 Kimi；确实需要它时传 kimi:"on" 或 routing.kimiPolicy:"always"。' : '') +
      healSummary(healReport))
  }
  function sideReason(side) {
    const found = availability.find(function (a) { return a.side === side })
    const label = (cfg.sides[side] && cfg.sides[side].label) || side
    return label + '：' + ((found && found.detail) || '不可用')
  }
  if (missingSides.length && !allowSingleSide) {
    throw new Error([
      '双模型协同已中止：以下侧车不可用，不会退化成单侧产出。已先跑过自愈。',
      missingSides.map(function (side) { return '- ' + sideReason(side) }).join('\n'),
      healSummary(healReport),
      '处理：① 启动并登录 Kimi Work，使用 kimi-control 本机车道（推荐，无窗口 / 无 OCR）；② 或配 API Key；③ 无控制通道时才回退 promptbridge；④ 先跑 --demo 验证机制；⑤ 确实只要单侧时显式传 allowSingleSide:true。',
    ].filter(Boolean).join('\n'))
  }
  for (const side of missingSides) warnings.push('单侧模式：' + sideReason(side))

  // 1. 计划
  const maxSubtasks = clamp(opts.maxSubtasks || cfg.planner.maxSubtasks, 1, 24, 8)
  const plannerMode = opts.planner || cfg.planner.mode || 'auto'
  let plan = null
  const plannerSide = cfg.planner.lane && usableSides.indexOf(cfg.planner.lane) >= 0 ? cfg.planner.lane : usableSides[0]
  const plannerLane = runtime.lanes.get(plannerSide)
  if (plannerMode === 'llm' || (plannerMode === 'auto' && opts.llmPlan)) {
    const plannerAvailability = availability.find(function (a) { return a.side === plannerSide })
    if (!plannerAvailability || !plannerAvailability.ok) {
      warnings.push('拆分用模型不可用，已退回启发式拆分')
    } else {
      try {
        plan = await planWithLLM(text, plannerLane, { maxSubtasks })
      } catch (error) {
        warnings.push('LLM 拆分失败，已退回启发式：' + errorText(error))
      }
    }
  }
  if (!plan) plan = routingPlan || planHeuristic(text, { maxSubtasks })
  plan = validatePlan(plan, { maxSubtasks })
  emit('plan', { plan })

  // 2. 并行执行（按波次）
  if (opts.concurrency) cfg.limits.concurrency = clamp(opts.concurrency, 1, 8, cfg.limits.concurrency)
  const lanes = runtime.lanes
  const prepSideCfg = (cfg.context && cfg.context.prepLane) || (cfg.planner && cfg.planner.lane) || 'dsh'
  const prepSide = usableSides.indexOf(prepSideCfg) >= 0 ? prepSideCfg : usableSides[0]
  const prepLane = lanes.get(prepSide) || null
  const compression = { calls: 0, inChars: 0, outChars: 0, inTokens: 0, outTokens: 0, savedChars: 0, coverageSum: 0 }
  const waves = buildWaves(plan.subtasks)
  const results = {}
  const merges = {}
  const judgments = {}
  const totals = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
  let laneCalls = 0
  let kimiCalls = 0
  const kimiCallLimit = clamp(cfg.limits.kimiMaxCallsPerRun, 0, 100, 6)
  const kimiTimeBudget = clamp(cfg.limits.kimiTimeBudgetMs, 0, 3600000, 0)
  const kimiDeadline = kimiTimeBudget > 0 ? startedAt + kimiTimeBudget : 0
  // 重要任务路由会带 forceKimi：即使 DSH 权重占优也至少给 Kimi 一个子任务，保证「双管齐下」。
  const forceKimi = routing.forceKimi === true && !skipKimi && usableSides.indexOf('kimi') >= 0
  // Kimi 负责哪些子任务：按「重要度 × 亲和度」挑，并保证 kimiMinShare 质量占比。
  const kimiPlan = pickKimiSubtasks(plan, {
    budget: forceKimi ? Math.max(kimiCallLimit, 1) : (!skipKimi && usableSides.indexOf('kimi') >= 0 ? kimiCallLimit : 0),
    minShare: kimiMinShareOf(cfg),
    config: cfg,
    history: history,
  })
  kimiPlan.forced = forceKimi
  kimiPlan.routing = skipKimi ? { decision: 'skip', reason: routing.reason } : null
  if (skipKimi) {
    // 预算为 0 是路由的结果，不是预算不足：把 skipped 的原因改成真实原因，避免报告误导。
    kimiPlan.skipped = (Array.isArray(plan.subtasks) ? plan.subtasks : []).map(function (st) {
      return { id: st.id, reason: '路由判定本轮不需要 Kimi' }
    })
    kimiPlan.belowTarget = false
  }
  if (forceKimi) {
    warnings.push('路由：任务重要度高（' + Number(routing.importance && routing.importance.score || 0).toFixed(2) +
      '），Kimi 强制参与 ' + kimiPlan.selected.length + ' 个子任务（不受权重占优影响）')
  }
  const kimiSelected = new Set(kimiPlan.selected)
  emit('kimi:plan', {
    selected: kimiPlan.selected,
    skipped: kimiPlan.skipped,
    coverage: kimiPlan.coverage,
    minShareTarget: kimiPlan.minShareTarget,
    budget: kimiPlan.budget,
    routing: kimiPlan.routing,
  })
  if (kimiPlan.belowTarget && !skipKimi && usableSides.indexOf('kimi') >= 0) {
    warnings.push('Kimi 保底份额未达标：覆盖 ' + Math.round(kimiPlan.coverage * 100) + '%，目标 ' +
      Math.round(kimiPlan.minShareTarget * 100) + '%（kimiMaxCallsPerRun 预算不足：' + kimiPlan.budget + ' 次）；可提高 limits.kimiMaxCallsPerRun 或调低 weights.kimiMinShare')
  }
  /** Kimi 侧跳过原因（空串表示要真的调用）。 */
  function kimiSkipReason(subtaskId) {
    if (skipKimi) return '路由判定本轮不需要 Kimi（' + routing.reason + '）'
    if (usableSides.indexOf('kimi') < 0) return 'Kimi 车道不可用'
    if (kimiSelected.size && !kimiSelected.has(subtaskId)) return '未入选 Kimi 保底份额（按重要度挑选，见 trace.kimiPlan）'
    if (kimiCallLimit > 0 && kimiCalls >= kimiCallLimit) return 'Kimi 调用预算用尽（kimiMaxCallsPerRun=' + kimiCallLimit + '）'
    if (kimiDeadline > 0 && Date.now() > kimiDeadline) return 'Kimi 时间预算用尽（kimiTimeBudgetMs=' + kimiTimeBudget + '）'
    return ''
  }

  for (const wave of waves) {
    await runPool(wave, cfg.limits.concurrency, async function (subtask) {
      emit('subtask:start', {
        id: subtask.id,
        title: subtask.title,
        kind: subtask.kind,
        weight: subtask.weight,
        dependsOn: subtask.dependsOn || [],
      })
      const previousText = remainingText(plan, merges, subtask)
      const sides = usableSides.slice()
      const calls = await runPool(sides, sides.length, async function (side) {
        const lane = lanes.get(side)
        if (!lane) {
          return { side, ok: false, invoked: false, text: '', error: '没有配置 ' + side + ' 侧车道', skippedReason: '缺少车道', latencyMs: 0, usage: { ...ZERO_USAGE } }
        }
        if (side === 'kimi') {
          const reason = kimiSkipReason(subtask.id)
          if (reason) {
            const skipped = {
              side,
              ok: false,
              invoked: false,
              skippedReason: reason,
              text: '',
              error: reason,
              lane: String(lane.kind || ''),
              model: lane.model || '',
              latencyMs: 0,
              usage: { ...ZERO_USAGE },
              promptSha256: '',
              replySha256: '',
            }
            emit('side:skip', { id: subtask.id, side, reason })
            return skipped
          }
          kimiCalls += 1
        }
        const res = await callSide({ lane, side, config: cfg, subtask, previousText, signal: opts.signal, prepLane, mode, qualityGate: cfg.limits && cfg.limits.replyQualityGate !== false, invokeTool: invokeTool })
        if (res && res.prep) emit('prep', { id: subtask.id, side, ...res.prep })
        emit('side:done', {
          id: subtask.id,
          side,
          label: (cfg.sides[side] && cfg.sides[side].label) || side,
          ok: res.ok,
          latencyMs: res.latencyMs,
          chars: bodyChars(res.text),
          error: res.error || null,
        })
        return res
      })
      const sideResults = calls.map(function (r) {
        if (r && r.__error) {
          return { side: 'unknown', ok: false, invoked: false, text: '', error: errorText(r.__error), skippedReason: '执行异常', latencyMs: 0, usage: { ...ZERO_USAGE } }
        }
        return r
      })
      results[subtask.id] = sideResults
      for (const r of sideResults) {
        if (r && r.invoked === false) continue
        laneCalls += 1
        addUsage(totals, r.usage || ZERO_USAGE)
        if (r && r.prep) {
          compression.calls += 1
          compression.inChars += Number(r.prep.inChars) || 0
          compression.outChars += Number(r.prep.outChars) || 0
          compression.inTokens += Number(r.prep.inTokens) || 0
          compression.outTokens += Number(r.prep.outTokens) || 0
          compression.savedChars += Math.max(0, (Number(r.prep.inChars) || 0) - (Number(r.prep.outChars) || 0))
          compression.coverageSum += Number(r.prep.coverage) || 0
        }
      }
      // 只对「真的调用了却失败」报警告；按计划跳过的记在 trace 里，不刷屏。
      const failed = sideResults.filter(function (r) { return r && r.invoked !== false && !r.ok })
      if (failed.length) {
        warnings.push('子任务 ' + subtask.id + ' 有 ' + failed.length + ' 侧失败：' + failed.map(function (r) { return r.side + '(' + (r.error || '') + ')' }).join('；'))
      }

      // 3. 评分与仲裁
      const judgeSide = cfg.judge.lane && usableSides.indexOf(cfg.judge.lane) >= 0 ? cfg.judge.lane : usableSides[0]
      const directFastPath = plan.subtasks.length === 1 && plan.meta?.planner === 'heuristic'
      const judgeLane = cfg.judge.mode === 'heuristic' || directFastPath ? null : lanes.get(judgeSide)
      let judged = []
      try {
        judged = await judgePair({ subtask, results: sideResults, config: cfg, judgeLane })
      } catch (error) {
        judged = []
      }
      const normalized = normalizeJudgments(cfg, subtask, sideResults, judged, { history, availability })
      judgments[subtask.id] = normalized
      emit('judge', { id: subtask.id, judgments: normalized })

      // 4. 合并
      let merge = null
      try {
        merge = mergeSubtask({ subtask, results: sideResults, judgments: normalized, config: cfg })
      } catch (error) {
        merge = null
      }
      if (!merge) {
        const firstOk = sideResults.find(function (r) { return r.ok && r.text })
        merge = {
          subtaskId: subtask.id,
          winner: firstOk ? firstOk.side : 'dsh',
          confidence: 0.3,
          merged: firstOk ? firstOk.text : '（该子任务两侧都未产出内容）',
          grafts: [],
          notes: ['合并模块异常，已退回首侧结果'],
        }
      }
      merges[subtask.id] = merge
      emit('merge', { id: subtask.id, winner: merge.winner, confidence: merge.confidence, grafts: (merge.grafts || []).length, notes: merge.notes })
    })
  }

  // 5. 终稿（合成侧按参与度判定来选：Kimi 本轮失效时改用 DSH，避免终稿被噪声吃掉）
  const partialTrace = buildTrace({
    runId,
    task: text,
    mode,
    pluginVersion: PLUGIN_VERSION,
    configFingerprint: configFingerprint(cfg),
    startedAt,
    finishedAt: Date.now(),
    expectedSides,
    sides: {
      dsh: sideMetaOfAvailability(availability, 'dsh', cfg),
      kimi: sideMetaOfAvailability(availability, 'kimi', cfg),
    },
    plan,
    results,
    merges,
    judgments,
    kimiPlan,
    kimiCalls,
    kimiCallLimit,
    routing,
  })
  const attendance = partialTrace.attendance
  const kimiUsable = attendance.verdict === 'both-participated'
  const configuredSynth = cfg.fusion.synthSide && usableSides.indexOf(cfg.fusion.synthSide) >= 0 ? cfg.fusion.synthSide : ''
  const synthSide = configuredSynth || (kimiUsable && usableSides.indexOf('kimi') >= 0 ? 'kimi' : usableSides[0])
  const synthLane = cfg.fusion.synthesize && opts.synth !== false ? lanes.get(synthSide) : null
  let finalMarkdown = ''
  let provenance = []
  let synthesisInfo = null
  try {
    const assembled = await assembleFinal({ task: text, plan, results, merges, config: cfg, synthLane })
    finalMarkdown = String((assembled && assembled.finalMarkdown) || '')
    provenance = Array.isArray(assembled && assembled.provenance) ? assembled.provenance : []
    synthesisInfo = assembled?.synthesis ? { ...assembled.synthesis, side: synthSide } : null
    if (synthesisInfo?.attempted && !synthesisInfo.accepted) {
      warnings.push('终稿合成未通过验收，已回退仲裁稿：' + synthesisInfo.reason)
    }
  } catch (error) {
    warnings.push('终稿融合失败：' + errorText(error))
  }
  if (!finalMarkdown.trim()) {
    const parts = ['# ' + (plan.title || '协同结果')]
    for (const st of plan.subtasks.slice().sort(function (a, b) { return b.weight - a.weight })) {
      const m = merges[st.id]
      if (!m) continue
      parts.push('## ' + st.title + '\n\n' + m.merged)
    }
    finalMarkdown = parts.join('\n\n')
  }
  // singleSide 的语义是「本次不是完整的双模型融合结果」：kimi-degraded 也算在内（会带横幅 + 修复提示）。
  // kimi-not-needed 是路由策略主动跳过：也要标 singleSide，但不带修复提示、不要求重跑。
  const policySingle = attendance.verdict === 'kimi-not-needed'
  const singleSide = allowSingleSide || missingSides.length > 0 || attendance.verdict !== 'both-participated'
  if (attendance.verdict !== 'both-participated') {
    if (policySingle) {
      finalMarkdown = [
        '> ℹ **本轮按路由策略由 DSH 单侧完成（Kimi 未参与，不是故障）**',
        '>',
        '> ' + (attendance.verdictReason || routing.reason || '任务不需要 Kimi 车道'),
        '>',
        '> 不需要 cowork_doctor / cowork_repair，也不需要重跑；要强制双模型可传 kimi:"on"。',
        '',
      ].join('\n') + '\n' + finalMarkdown
      warnings.push('路由：本轮跳过 Kimi（' + routing.reason + '）')
    } else {
      const reasons = [attendance.verdictReason]
      for (const side of missingSides) reasons.push(sideReason(side))
      const label = attendance.verdictLabel
      const banner = [
        '> ⚠ **本次不是完整的双模型融合结果：' + label + '**',
        '>',
        '> ' + (reasons.filter(Boolean).join('；') || '部分侧车未参与'),
        '>',
        '> 溯源见同目录 trace.json / TRACE.md；修复：cowork_doctor → cowork_repair{symptom:"' + attendance.verdict + '"} → 重跑本任务。',
        '',
      ].join('\n')
      finalMarkdown = banner + '\n' + finalMarkdown
      warnings.push('参与度判定：' + label + '（' + attendance.verdictReason + '）')
    }
  }
  emit('final', { runId, chars: finalMarkdown.length, synthSide, singleSide, verdict: attendance.verdict, synthesis: synthesisInfo })

  const finishedAt = Date.now()
  const trace = Object.assign({}, partialTrace, { finishedAt })
  trace.attendance = attendance
  trace.repairHint = Array.isArray(warnings) && attendance.verdict !== 'both-participated' && !policySingle
    ? partialTrace.repairHint || null
    : null
  const run = {
    runId,
    startedAt,
    finishedAt,
    task: text,
    plan,
    results,
    judgments,
    merges,
    finalMarkdown,
    trace,
    reportMarkdown: '',
    pluginVersion: PLUGIN_VERSION,
    configFingerprint: trace.configFingerprint,
    stats: {
      durationMs: finishedAt - startedAt,
      laneCalls,
      synthesis: synthesisInfo,
      tokens: totals,
      winners: summarizeWinners(merges),
      subtasks: plan.subtasks.length,
      compression: compression.calls
        ? {
            calls: compression.calls,
            inChars: compression.inChars,
            outChars: compression.outChars,
            savedChars: compression.savedChars,
            inTokens: compression.inTokens,
            outTokens: compression.outTokens,
            savedTokens: Math.max(0, compression.inTokens - compression.outTokens),
            savedRatio: compression.inChars > 0 ? Math.round((1 - compression.outChars / compression.inChars) * 1000) / 1000 : 0,
            coverageAvg: Math.round((compression.coverageSum / compression.calls) * 1000) / 1000,
            bySide: (function () {
              const acc = {}
              for (const key of Object.keys(results)) {
                for (const r of (results[key] || [])) {
                  if (!r || !r.prep) continue
                  const b = acc[r.side] || (acc[r.side] = { calls: 0, inChars: 0, outChars: 0, inTokens: 0, outTokens: 0, coverageSum: 0 })
                  b.calls += 1
                  b.inChars += Number(r.prep.inChars) || 0
                  b.outChars += Number(r.prep.outChars) || 0
                  b.inTokens += Number(r.prep.inTokens) || 0
                  b.outTokens += Number(r.prep.outTokens) || 0
                  b.coverageSum += Number(r.prep.coverage) || 0
                }
              }
              const out = {}
              for (const side of Object.keys(acc)) {
                const b = acc[side]
                out[side] = {
                  calls: b.calls,
                  inChars: b.inChars,
                  outChars: b.outChars,
                  savedChars: Math.max(0, b.inChars - b.outChars),
                  savedTokens: Math.max(0, b.inTokens - b.outTokens),
                  savedRatio: b.inChars > 0 ? Math.round((1 - b.outChars / b.inChars) * 1000) / 1000 : 0,
                  coverageAvg: b.calls ? Math.round((b.coverageSum / b.calls) * 1000) / 1000 : 0,
                }
              }
              return out
            })(),
          }
        : null,
      sidesUsed: usableSides.slice(),
      singleSide,
      kimiCalls,
      kimiCallLimit,
      kimiPlan,
      attendance,
      routing,
      traceSchema: TRACE_SCHEMA,
      configFingerprint: trace.configFingerprint,
      pluginVersion: PLUGIN_VERSION,
      provenance,
    },
    warnings,
    availability,
    routing,
    mode,
    configSource: cfg.source || '内置默认配置',
  }
  try {
    run.reportMarkdown = renderReport(run)
  } catch (error) {
    run.reportMarkdown = '# 运行报告\n\n报告渲染失败：' + errorText(error)
  }

  // 6. 落盘
  if (opts.writeArtifacts !== false) {
    const absDir = baseDir
    const perTaskFolder = !cfg.output || cfg.output.perTaskFolder !== false
    let slug = String((plan && plan.title) || text || 'task').replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24)
    if (!slug) slug = 'task'
    const runDir = perTaskFolder ? path.join(absDir, slug + '-' + runId) : path.join(absDir, 'runs', runId)
    try {
      run.artifacts = await writeArtifacts(runDir, run)
      run.outputDir = runDir
    } catch (error) {
      warnings.push('产物落盘失败：' + errorText(error))
    }
    // 溯源账本：跨运行追加，自愈靠它找「上一次正常」。
    try {
      await appendLedger(absDir, trace)
    } catch (error) {
      warnings.push('溯源账本写入失败：' + errorText(error))
    }
  }
  run.traceSummary = traceSummaryLines(trace)
  run.events = opts.keepEvents ? events : undefined
  return run
}

/** 内部：把可用性探测结果收敛成溯源用的单侧元信息。 */
function sideMetaOfAvailability(availability, side, config) {
  const hit = Array.isArray(availability) ? availability.find(function (item) { return item && item.side === side }) : null
  const conf = config && config.sides && config.sides[side] ? config.sides[side] : {}
  const lane = conf.lane && typeof conf.lane === 'object' ? conf.lane : {}
  return {
    label: hit && hit.label ? hit.label : (conf.label || side),
    laneType: lane.type || '',
    model: hit && hit.model ? hit.model : (lane.model || ''),
    ok: Boolean(hit && hit.ok),
    detail: hit && hit.detail ? hit.detail : '',
  }
}
