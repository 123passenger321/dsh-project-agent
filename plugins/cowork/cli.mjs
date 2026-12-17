#!/usr/bin/env node
/**
 * Cowork 命令行入口（零第三方依赖）。
 *
 * 用法：
 *   node cli.mjs "任务文本" [--demo|--mock] [--config 路径] [--out 目录]
 *                 [--json] [--quiet] [--doctor] [--sides dsh,kimi]
 *                 [--planner heuristic|llm] [--concurrency N] [--no-synth]
 *                 [--list-runs] [--show RUNID]
 *
 * 退出码：成功 0；参数错误 2；运行失败 1。
 */

import path from 'node:path'

import {
  loadSurfaceConfig,
  resolveMode,
  resolveOutputDir,
  listRunsIndex,
  resolveRunDir,
  resolveRunArtifacts,
  readRunFromDisk,
  collectArtifacts,
  upsertRunIndex,
} from './server.mjs'

const SIDE_LABELS = { dsh: 'DSH', kimi: 'Kimi' }

const USAGE = [
  'Cowork 双模型协同工作台 · 命令行',
  '',
  '用法：',
  '  node cli.mjs "任务文本" [选项]',
  '',
  '选项：',
  '  --demo               离线演示模式（两侧都用 mock 车道，不需要 API Key）',
  '  --mock               同 --demo',
  '  --config <路径>      指定配置文件（默认自动查找）',
  '  --out <目录>         基础产物目录（默认取配置 output.dir，即 .cowork）；每次运行写 <标题-slug>-<runId>/ 子目录',
  '  --json               只输出 JSON 摘要',
  '  --quiet              不打印实时进度（仍打印最终结果）',
  '  --doctor             只做环境体检，打印两侧可用性与配置来源',
  '  --sides dsh,kimi     只让指定的一侧（或多侧）参与',
  '  --kimi auto|on|off    Kimi 是否上场：auto 按任务路由（长中文上下文 / 本地材料 / 字数硬约束默认不上场）',
  '  --planner <模式>     heuristic | llm | auto，默认 auto',
  '  --concurrency <N>    两侧并发的子任务数量',
  '  --no-synth           关闭总稿模型融合（只做拼接）',
  '  --list-runs          列出历史运行',
  '  --show <RUNID>       查看某次历史运行的最终稿（自动兼容按任务文件夹与旧 runs/ 布局）',
  '  -h, --help           显示本帮助',
  '',
  '示例：',
  '  node cli.mjs "把这份会议记录整理成执行摘要" --demo',
  '  node cli.mjs --doctor',
  '  node cli.mjs --list-runs',
  '  node cli.mjs --show run-abc123',
].join('\n')

class ArgError extends Error {}

function errorMessage(error) {
  if (!error) return '未知错误'
  return error.message ? String(error.message) : String(error)
}

function shortText(text, max) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  return s.length > max ? s.slice(0, max) + '…' : s
}

function fmtDuration(ms) {
  const n = Number(ms) || 0
  if (n < 1000) return n + 'ms'
  const s = n / 1000
  if (s < 60) return s.toFixed(1) + 's'
  return Math.floor(s / 60) + '分' + Math.round(s % 60) + '秒'
}

function fmtTime(ts) {
  const n = Number(ts)
  if (!Number.isFinite(n) || n <= 0) return '—'
  try { return new Date(n).toLocaleString('zh-CN', { hour12: false }) } catch { return new Date(n).toISOString() }
}

function fmtTokens(value) {
  const n = Number(value) || 0
  if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M'
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k'
  return String(n)
}

function tokenTotal(stats) {
  if (!stats) return 0
  if (typeof stats.tokens === 'number') return stats.tokens
  if (stats.tokens && typeof stats.tokens === 'object') {
    if (Number.isFinite(stats.tokens.totalTokens)) return stats.tokens.totalTokens
    return Object.keys(stats.tokens).reduce((acc, key) => acc + (Number(stats.tokens[key]) || 0), 0)
  }
  return 0
}

function winnerText(winners) {
  if (!winners) return '—'
  if (Array.isArray(winners)) {
    const counts = { dsh: 0, kimi: 0 }
    for (const side of winners) if (counts[side] !== undefined) counts[side] += 1
    return 'DSH ' + counts.dsh + ' / Kimi ' + counts.kimi
  }
  if (typeof winners === 'object') {
    return ['dsh', 'kimi']
      .filter((side) => winners[side] !== undefined)
      .map((side) => SIDE_LABELS[side] + ' ' + winners[side])
      .join(' / ') || '—'
  }
  return String(winners)
}

/* ------------------------------------------------------------------ */
/* 参数解析                                                            */
/* ------------------------------------------------------------------ */

function parseArgs(argv) {
  const opts = {
    taskParts: [],
    demo: false,
    mock: false,
    config: null,
    out: null,
    json: false,
    quiet: false,
    doctor: false,
    listRuns: false,
    show: null,
    sides: null,
    kimi: null,
    planner: null,
    concurrency: null,
    synth: true,
    help: false,
  }

  const valueFlags = new Set(['--config', '--out', '--sides', '--kimi', '--planner', '--concurrency', '--show'])
  let i = 0
  while (i < argv.length) {
    const arg = argv[i]
    if (arg === '--') {
      opts.taskParts.push(...argv.slice(i + 1))
      break
    }
    if (arg === '-h' || arg === '--help') {
      opts.help = true
      i += 1
      continue
    }
    if (arg === '--demo') { opts.demo = true; i += 1; continue }
    if (arg === '--mock') { opts.mock = true; i += 1; continue }
    if (arg === '--json') { opts.json = true; i += 1; continue }
    if (arg === '--quiet') { opts.quiet = true; i += 1; continue }
    if (arg === '--doctor') { opts.doctor = true; i += 1; continue }
    if (arg === '--list-runs') { opts.listRuns = true; i += 1; continue }
    if (arg === '--no-synth') { opts.synth = false; i += 1; continue }

    if (arg.startsWith('--')) {
      let name = arg
      let inline
      const eq = arg.indexOf('=')
      if (eq > 0) {
        name = arg.slice(0, eq)
        inline = arg.slice(eq + 1)
      }
      if (!valueFlags.has(name)) throw new ArgError('未知选项：' + arg)
      let value = inline
      if (value === undefined) {
        const next = argv[i + 1]
        if (next === undefined) throw new ArgError(name + ' 缺少参数值')
        value = next
        i += 1
      }
      i += 1
      if (name === '--config') { opts.config = value; continue }
      if (name === '--out') { opts.out = value; continue }
      if (name === '--sides') { opts.sides = value.split(',').map((s) => s.trim()).filter(Boolean); continue }
      if (name === '--kimi') { opts.kimi = value; continue }
      if (name === '--planner') { opts.planner = value; continue }
      if (name === '--concurrency') { opts.concurrency = Number(value); continue }
      if (name === '--show') { opts.show = value; continue }
      continue
    }

    if (arg.startsWith('-') && arg !== '-') throw new ArgError('未知选项：' + arg)
    opts.taskParts.push(arg)
    i += 1
  }

  opts.task = opts.taskParts.join(' ').trim()

  if (opts.planner !== null && !['heuristic', 'llm', 'auto'].includes(opts.planner)) {
    throw new ArgError('--planner 只能是 heuristic / llm / auto')
  }
  if (opts.kimi !== null && !['auto', 'on', 'off'].includes(opts.kimi)) {
    throw new ArgError('--kimi 只能是 auto / on / off')
  }
  if (opts.concurrency !== null) {
    if (!Number.isFinite(opts.concurrency) || opts.concurrency < 1 || opts.concurrency > 32) {
      throw new ArgError('--concurrency 必须是 1-32 的整数')
    }
    opts.concurrency = Math.trunc(opts.concurrency)
  }
  if (opts.sides !== null) {
    const allowed = ['dsh', 'kimi']
    const invalid = opts.sides.filter((side) => !allowed.includes(side))
    if (invalid.length > 0) throw new ArgError('--sides 只能取 dsh / kimi，收到：' + invalid.join(','))
    opts.sides = Array.from(new Set(opts.sides))
    if (opts.sides.length === 0) throw new ArgError('--sides 不能为空')
  }
  if (opts.show !== null && !/^[A-Za-z0-9_-]{1,80}$/.test(opts.show)) {
    throw new ArgError('--show 的运行 id 不合法')
  }
  return opts
}

/* ------------------------------------------------------------------ */
/* 进度打印                                                            */
/* ------------------------------------------------------------------ */

function pct(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return Math.round(Math.min(1, Math.max(0, n)) * 100)
}

function formatEvent(type, data) {
  const payload = data && typeof data === 'object' ? data : {}
  switch (type) {
    case 'lane:availability': {
      const list = Array.isArray(payload.availability) ? payload.availability : (Array.isArray(payload) ? payload : [])
      if (list.length === 0) return null
      return '[车道] ' + list.map((item) => (item.label || SIDE_LABELS[item.side] || item.side) + ' ' + (item.ok ? '可用' : '不可用') + (item.detail && item.ok ? '（' + item.detail + '）' : '')).join(' · ')
    }
    case 'plan': {
      const plan = payload.plan || payload
      if (!plan || !Array.isArray(plan.subtasks)) return null
      const planner = plan.meta && plan.meta.planner === 'llm' ? '模型拆解' : '启发式拆解'
      return '[计划] ' + plan.subtasks.length + ' 个子任务（' + planner + '）：' + plan.subtasks.map((item) => item.id + ' ' + shortText(item.title, 24)).join('；')
    }
    case 'subtask:start': {
      const subtask = payload.subtask || {}
      const id = payload.id || subtask.id || payload.subtaskId || '?'
      const title = payload.title || subtask.title || ''
      return '[' + id + '] 两侧开工' + (title ? '：' + shortText(title, 30) : '')
    }
    case 'side:done': {
      const id = payload.id || payload.subtaskId || (payload.subtask && payload.subtask.id) || '?'
      const side = SIDE_LABELS[payload.side] || payload.side || '?'
      const ok = payload.ok !== false && !payload.error
      const latency = Number(payload.latencyMs ?? payload.latency ?? 0)
      return '[' + id + '] ' + side + (ok ? ' 完成 ' + fmtDuration(latency) : ' 失败：' + shortText(payload.error || '', 60))
    }
    case 'judge': {
      const id = payload.id || payload.subtaskId || (payload.subtask && payload.subtask.id) || '?'
      const list = Array.isArray(payload.judgments) ? payload.judgments : (payload.judgment ? [payload.judgment] : [])
      if (list.length === 0) return null
      return '[评分] ' + id + ' ' + list.map((item) => (SIDE_LABELS[item.side] || item.side) + ' ' + Number(item.score ?? 0).toFixed(2)).join(' · ')
    }
    case 'merge': {
      const merge = payload.merge || payload
      const id = merge.subtaskId || merge.id || payload.id || payload.subtaskId || '?'
      const winner = SIDE_LABELS[merge.winner] || merge.winner || '—'
      const confidence = Number(merge.confidence)
      return '[仲裁] ' + id + ' 胜出 ' + winner + (Number.isFinite(confidence) ? '（置信度 ' + pct(confidence) + '%）' : '')
    }
    case 'final':
      return '[完成] 融合完成，正在整理最终稿…'
    case 'error': {
      const raw = payload.error && (payload.error.message || payload.error)
      return '[错误] ' + shortText(raw || payload.message || '未知错误', 200)
    }
    case 'log': {
      const message = payload.message || payload.text
      return typeof message === 'string' && message ? '· ' + shortText(message, 200) : null
    }
    default:
      return null
  }
}

function createEventPrinter(opts) {
  if (opts.quiet || opts.json) return () => undefined
  return (event) => {
    if (!event || !event.type) return
    let line = null
    try { line = formatEvent(event.type, event.data) } catch { line = null }
    if (line) process.stdout.write(line + '\n')
  }
}

/* ------------------------------------------------------------------ */
/* 子命令                                                              */
/* ------------------------------------------------------------------ */

async function printDoctor(config, mode) {
  const engine = await import('./lib/engine.mjs')
  const runtime = await engine.resolveRuntime({ config, mode })
  const availability = Array.isArray(runtime && runtime.availability) ? runtime.availability : []
  process.stdout.write('配置来源：' + (config.source || '默认配置（未见用户配置，使用默认值）') + '\n')
  if (Array.isArray(config.warnings) && config.warnings.length > 0) {
    process.stdout.write('配置警告：' + config.warnings.join('；') + '\n')
  }
  process.stdout.write('运行模式：' + ((runtime && runtime.mode) || mode) + '\n')
  process.stdout.write('车道状态：\n')
  for (const item of availability) {
    const label = (item.label || SIDE_LABELS[item.side] || item.side || '?').padEnd(5, ' ')
    process.stdout.write('  ' + label + ' 模型 ' + (item.model || '未知') + '  ' + (item.ok ? '可用' : '不可用') + (item.detail ? '（' + item.detail + '）' : '') + '\n')
  }
  if (availability.length === 0) process.stdout.write('  （引擎没有返回任何车道状态）\n')
  const usable = availability.filter((item) => item && item.ok).length
  process.stdout.write('\n结论：' + (usable > 0 ? usable + ' 侧可用' : '两侧均不可用；加 --demo 可离线跑通完整流程') + '\n')
  return usable > 0 ? 0 : 1
}

async function printListRuns(outputDir) {
  const runs = await listRunsIndex(outputDir, { limit: 50 })
  process.stdout.write('运行记录（' + outputDir + '，共 ' + runs.length + ' 条）：\n')
  if (runs.length === 0) {
    process.stdout.write('  （还没有运行记录，先跑一次：node cli.mjs "任务" --demo）\n')
    return 0
  }
  for (const run of runs) {
    process.stdout.write('  ' + String(run.runId || '?').padEnd(24, ' ') +
      ' ' + String(run.status || 'done').padEnd(8, ' ') +
      ' ' + fmtTime(run.startedAt).padEnd(20, ' ') +
      ' ' + fmtDuration(run.durationMs).padEnd(8, ' ') +
      ' ' + shortText(run.task || '', 46) + '\n')
  }
  return 0
}

async function printShowRun(outputDir, runId) {
  const result = await readRunFromDisk(outputDir, runId)
  if (!result) {
    process.stderr.write('没有找到运行：' + runId + '（目录：' + outputDir + '）\n')
    return 1
  }
  const stats = result.stats || {}
  // 与 readRunFromDisk / GET /api/run/:id 共用同一个解析函数，兼容新（按任务文件夹）旧（runs/）两种布局。
  const runDir = result.outputDir || (await resolveRunDir(outputDir, runId)) || path.join(outputDir, 'runs', runId)
  process.stdout.write('# 运行 ' + result.runId + '\n\n')
  process.stdout.write('- 任务：' + (result.task || '—') + '\n')
  process.stdout.write('- 耗时：' + fmtDuration(stats.durationMs ?? ((result.finishedAt || 0) - (result.startedAt || 0))) + ' · 调用 ' + (stats.laneCalls ?? '—') + ' 次 · token ' + fmtTokens(tokenTotal(stats)) + ' · 胜出 ' + winnerText(stats.winners) + '\n')
  if (stats.routing && stats.routing.decision === 'skip') {
    process.stdout.write('- 路由：跳过 Kimi（' + (stats.routing.reason || '未给原因') + '）\n')
  }
  process.stdout.write('- 产物目录：' + runDir + '\n\n')
  const markdown = typeof result.finalMarkdown === 'string' ? result.finalMarkdown : ''
  process.stdout.write('──────── 最终结果 ────────\n\n')
  process.stdout.write(markdown.trim() ? markdown + '\n' : '（这次运行没有保存最终稿）\n')
  const artifacts = collectArtifacts(result)
  if (artifacts.length > 0) {
    process.stdout.write('\n──────── 产物 ────────\n')
    for (const file of artifacts) process.stdout.write('  ' + file + '\n')
  }
  return 0
}

async function runPipeline(opts, config, mode) {
  const cwd = process.cwd()
  const outputDir = opts.out ? path.resolve(cwd, opts.out) : resolveOutputDir(config, cwd)
  const engine = await import('./lib/engine.mjs')
  const controller = new AbortController()
  const onAbort = () => {
    process.stderr.write('\n[cowork] 收到中断信号，正在停止…\n')
    controller.abort()
  }
  process.once('SIGINT', onAbort)

  const task = opts.task
  if (!task) throw new ArgError('缺少任务文本：请写成 node cli.mjs "要完成的任务" [选项]')

  const onEvent = createEventPrinter(opts)
  if (!opts.quiet && !opts.json) {
    process.stdout.write('[cowork] 任务：' + shortText(task, 120) + '\n')
    process.stdout.write('[cowork] 模式：' + mode + ' · 输出目录：' + outputDir + '\n\n')
  }

  const result = await engine.runCoWork(task, {
    config,
    mode,
    sides: opts.sides || undefined,
    kimiPolicy: opts.kimi || undefined,
    planner: opts.planner || undefined,
    concurrency: opts.concurrency || undefined,
    synth: opts.synth ? undefined : false,
    outputDir,
    writeArtifacts: true,
    onEvent,
    signal: controller.signal,
  })

  process.removeListener('SIGINT', onAbort)

  const normalized = result && typeof result === 'object' ? result : {}
  const stats = normalized.stats || {}
  const artifacts = collectArtifacts(normalized)
  const finalOutputDir = normalized.outputDir || outputDir

  // 命令行跑完也要写历史索引，保证 --list-runs / server 历史一致。
  // 每次运行一个独立文件夹（<outputDir>/<slug>-<runId>/），index.json 始终写在基础产物目录 outputDir 下。
  try {
    await upsertRunIndex(outputDir, {
      runId: normalized.runId || null,
      task: normalized.task || task,
      status: 'done',
      title: normalized.plan && normalized.plan.title ? normalized.plan.title : '',
      startedAt: normalized.startedAt || null,
      finishedAt: normalized.finishedAt || null,
      durationMs: stats.durationMs ?? ((normalized.finishedAt || 0) - (normalized.startedAt || 0)),
      subtasks: stats.subtasks ?? (normalized.plan && Array.isArray(normalized.plan.subtasks) ? normalized.plan.subtasks.length : 0),
      winners: stats.winners ?? null,
      tokens: stats.tokens ?? null,
      laneCalls: stats.laneCalls ?? null,
      outputDir: finalOutputDir,
    })
  } catch {
    /* 索引写失败不影响主流程 */
  }

  if (opts.json) {
    const summary = {
      ok: true,
      runId: normalized.runId || null,
      task: normalized.task || task,
      mode,
      startedAt: normalized.startedAt || null,
      finishedAt: normalized.finishedAt || null,
      durationMs: stats.durationMs ?? ((normalized.finishedAt || 0) - (normalized.startedAt || 0)),
      planTitle: normalized.plan && normalized.plan.title ? normalized.plan.title : '',
      subtasks: stats.subtasks ?? (normalized.plan && Array.isArray(normalized.plan.subtasks) ? normalized.plan.subtasks.length : 0),
      laneCalls: stats.laneCalls ?? null,
      tokens: stats.tokens ?? null,
      winners: stats.winners ?? null,
      warnings: Array.isArray(normalized.warnings) ? normalized.warnings : [],
      finalMarkdown: normalized.finalMarkdown || '',
      outputDir: finalOutputDir,
      artifacts,
    }
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n')
    return 0
  }

  if (!opts.quiet) process.stdout.write('\n')
  process.stdout.write('──────── 最终结果 ────────\n\n')
  const markdown = typeof normalized.finalMarkdown === 'string' ? normalized.finalMarkdown : ''
  process.stdout.write(markdown.trim() ? markdown + '\n' : '（引擎没有返回最终稿，请检查上方错误信息）\n')
  process.stdout.write('\n──────── 产物 ────────\n')
  process.stdout.write('产物目录：' + finalOutputDir + '\n')
  let files = artifacts
  if (files.length === 0) {
    try {
      // 统一走 server.mjs 的解析函数：先查 index.json 的 outputDir，旧布局回退 runs/<runId>。
      files = await resolveRunArtifacts(normalized, { outputDir })
    } catch {
      files = []
    }
  }
  for (const file of files) process.stdout.write('  ' + file + '\n')
  if (!opts.quiet) {
    process.stdout.write('\n耗时 ' + fmtDuration(stats.durationMs ?? ((normalized.finishedAt || 0) - (normalized.startedAt || 0))) +
      ' · 调用 ' + (stats.laneCalls ?? '—') + ' 次 · token ' + fmtTokens(tokenTotal(stats)) +
      ' · 胜出 ' + winnerText(stats.winners) + '\n')
    if (stats.routing && stats.routing.decision === 'skip') {
      process.stdout.write('路由：跳过 Kimi（' + (stats.routing.reason || '未给原因') + '）\n')
    }
    if (Array.isArray(normalized.warnings) && normalized.warnings.length > 0) {
      process.stdout.write('警告：' + normalized.warnings.join('；') + '\n')
    }
  }
  return 0
}

/* ------------------------------------------------------------------ */
/* 主流程                                                              */
/* ------------------------------------------------------------------ */

async function main(argv) {
  let opts
  try {
    opts = parseArgs(argv)
  } catch (error) {
    if (error instanceof ArgError) {
      process.stderr.write('[cowork] ' + error.message + '\n\n' + USAGE + '\n')
      return 2
    }
    throw error
  }

  if (opts.help) {
    process.stdout.write(USAGE + '\n')
    return 0
  }

  const mode = opts.demo || opts.mock ? 'demo' : 'auto'
  const cwd = process.cwd()

  let config
  try {
    config = await loadSurfaceConfig({ configPath: opts.config, cwd })
  } catch (error) {
    process.stderr.write('[cowork] 配置加载失败：' + errorMessage(error) + '\n')
    return 1
  }
  const outputDir = opts.out ? path.resolve(cwd, opts.out) : resolveOutputDir(config, cwd)

  if (opts.doctor) {
    try {
      return await printDoctor(config, mode)
    } catch (error) {
      process.stderr.write('[cowork] 体检失败：' + errorMessage(error) + '\n')
      return 1
    }
  }

  if (opts.listRuns) return printListRuns(outputDir)

  if (opts.show !== null) return printShowRun(outputDir, opts.show)

  if (!opts.task) {
    process.stderr.write('[cowork] 缺少任务文本：请写成 node cli.mjs "要完成的任务" [选项]。\n\n' + USAGE + '\n')
    return 2
  }

  try {
    return await runPipeline(opts, config, mode)
  } catch (error) {
    if (error instanceof ArgError) {
      process.stderr.write('[cowork] ' + error.message + '\n\n' + USAGE + '\n')
      return 2
    }
    if (error && error.name === 'AbortError') {
      process.stderr.write('[cowork] 已中断。\n')
      return 1
    }
    process.stderr.write('[cowork] 运行失败：' + errorMessage(error) + '\n')
    if (mode === 'auto') process.stderr.write('[cowork] 提示：没有可用模型 Key 时，可以加 --demo 离线跑通。\n')
    return 1
  }
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code
}).catch((error) => {
  process.stderr.write('[cowork] 发生未预期错误：' + errorMessage(error) + '\n')
  process.exitCode = 1
})
