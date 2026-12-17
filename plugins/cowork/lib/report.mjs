/**
 * 运行报告：把 RunResult 渲染成简体中文 Markdown。
 * 纯函数：不读文件、不发网络请求、不打印日志。
 */
import { KIND_LABELS, SIDES } from './types.mjs'
import { sideWeights } from './weights.mjs'
import { plainCharCount } from './output-constraints.mjs'

const DEFAULT_LABEL = { dsh: 'DSH', kimi: 'Kimi' }

function pad2(value) {
  return String(value).padStart(2, '0')
}

function formatTime(timestamp) {
  if (!Number.isFinite(timestamp)) return '—'
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return '—'
  return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate()) +
    ' ' + pad2(date.getHours()) + ':' + pad2(date.getMinutes()) + ':' + pad2(date.getSeconds())
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1000) return Math.round(ms) + ' 毫秒'
  if (ms < 60000) return (ms / 1000).toFixed(1) + ' 秒'
  const minutes = Math.floor(ms / 60000)
  const seconds = Math.round((ms % 60000) / 1000)
  return minutes + ' 分 ' + seconds + ' 秒'
}

function sideLabel(config, side) {
  const label = config?.sides?.[side]?.label
  if (typeof label === 'string' && label.trim()) return label.trim()
  return DEFAULT_LABEL[side] ?? String(side ?? '未知')
}

/** Markdown 表格单元格转义。 */
function cell(value) {
  return String(value ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim()
}

function num(value) {
  return Number.isFinite(value) ? value : 0
}

/** 汇总 token：优先 stats.tokens，缺失时从两侧结果累加。 */
function tokenStats(run) {
  const stats = run?.stats ?? {}
  const tokens = stats.tokens
  let promptTokens = 0
  let completionTokens = 0
  let totalTokens = 0
  if (typeof tokens === 'number') {
    totalTokens = num(tokens)
  } else if (tokens && typeof tokens === 'object') {
    promptTokens = num(tokens.promptTokens)
    completionTokens = num(tokens.completionTokens)
    totalTokens = num(tokens.totalTokens) || promptTokens + completionTokens
  }
  if (!totalTokens && !promptTokens && !completionTokens) {
    const grouped = run?.results && typeof run.results === 'object' ? run.results : {}
    for (const key of Object.keys(grouped)) {
      const list = Array.isArray(grouped[key]) ? grouped[key] : []
      for (const result of list) {
        promptTokens += num(result?.usage?.promptTokens)
        completionTokens += num(result?.usage?.completionTokens)
        totalTokens += num(result?.usage?.totalTokens)
      }
    }
  }
  if (!totalTokens) totalTokens = promptTokens + completionTokens
  return { promptTokens, completionTokens, totalTokens }
}

/** 从运行结果中汇总某子任务的耗时。 */
function subtaskDuration(results, subtaskId) {
  const list = Array.isArray(results?.[subtaskId]) ? results[subtaskId] : []
  const values = list.map(result => num(result?.latencyMs)).filter(value => value > 0)
  return values.length ? Math.max(...values) : 0
}

/** 两侧权重展示。 */
function weightsCell(run, subtask) {
  const judgments = run?.judgments?.[subtask.id]
  const config = run?.config && typeof run.config === 'object' ? run.config : null
  const fallback = sideWeights(config ?? {}, subtask)
  const hasJudgments = Array.isArray(judgments) && judgments.length > 0
  const parts = SIDES.map(side => {
    const judgment = hasJudgments ? judgments.find(item => item?.side === side) : null
    if (Number.isFinite(judgment?.weight)) return judgment.weight.toFixed(2)
    // 没有评分记录时用能力权重估算；有评分但缺某侧时显示 —，避免误导
    return hasJudgments ? '—' : fallback[side].toFixed(2)
  })
  return parts[0] + ' / ' + parts[1]
}

/** 某子任务两侧分数展示。 */
function scoresCell(run, subtask) {
  const judgments = run?.judgments?.[subtask.id]
  if (!Array.isArray(judgments) || !judgments.length) return ['—', '—']
  const values = SIDES.map(side => {
    const judgment = judgments.find(item => item?.side === side)
    return Number.isFinite(judgment?.score) ? judgment.score.toFixed(2) : '—'
  })
  return values
}

/** 仲裁分：取胜出侧的 finalScore；缺失时回落到两侧最高 finalScore。 */
function arbitrateScore(run, merge) {
  const judgments = run?.judgments?.[merge?.subtaskId]
  if (!Array.isArray(judgments) || !judgments.length) return '—'
  const winner = judgments.find(item => item?.side === merge?.winner)
  if (winner && Number.isFinite(winner.finalScore)) return winner.finalScore.toFixed(2)
  const finals = judgments.map(item => item?.finalScore).filter(value => Number.isFinite(value))
  return finals.length ? Math.max(...finals).toFixed(2) : '—'
}

/** 模型信息：优先显式字段，其次配置，最后结果统计。 */
function modelLine(run) {
  const explicit = run?.models ?? run?.stats?.models ?? run?.meta?.models ?? run?.laneModels
  if (Array.isArray(explicit) && explicit.length) {
    return explicit.map(item => (typeof item === 'string' ? item : sideLabel(run?.config, item?.side) + '：' + String(item?.model ?? '未知'))).join('；')
  }
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim()
  const availability = Array.isArray(run?.availability) ? run.availability : []
  if (availability.length) {
    return availability.map(item => {
      const label = String(item?.label ?? DEFAULT_LABEL[item?.side] ?? item?.side ?? '未知')
      const model = String(item?.model ?? '').trim() || '未知模型'
      return label + '：' + model + (item?.ok === false ? '（不可用）' : '')
    }).join('；')
  }
  // 引擎会在每条结果上带 model 字段，这里作为兜底
  const grouped = run?.results && typeof run.results === 'object' ? run.results : {}
  const models = []
  for (const key of Object.keys(grouped)) {
    const list = Array.isArray(grouped[key]) ? grouped[key] : []
    for (const result of list) {
      const model = String(result?.model ?? '').trim()
      if (model && !models.includes(model)) models.push(model)
    }
  }
  if (models.length) return models.join('；')
  const config = run?.config && typeof run.config === 'object' ? run.config : null
  if (config?.sides) {
    return SIDES.map(side => {
      const info = config.sides[side]
      return (info?.label ?? DEFAULT_LABEL[side]) + '：' + String(info?.lane?.model ?? '未配置模型')
    }).join('；')
  }
  return '—'
}

/** 配置来源。 */
function configSourceLine(run) {
  const candidate = run?.configSource ?? run?.configPath ?? run?.configFile ??
    run?.meta?.configSource ?? run?.stats?.configSource
  if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
  if (candidate && typeof candidate === 'object') {
    return String(candidate.path ?? candidate.source ?? candidate.name ?? '外部配置')
  }
  if (run?.config && typeof run.config === 'object') return '运行配置对象（由调用方加载）'
  return '由调用方加载（运行结果未记录配置文件路径）'
}

function winnersOf(run) {
  const grouped = run?.merges && typeof run.merges === 'object' ? run.merges : {}
  const counts = { dsh: 0, kimi: 0 }
  for (const key of Object.keys(grouped)) {
    const winner = grouped[key]?.winner
    if (winner === 'dsh' || winner === 'kimi') counts[winner] += 1
  }
  return counts
}

/** 取第一个有限数字。 */
function firstFinite(...values) {
  for (const value of values) if (Number.isFinite(value)) return value
  return null
}

/** 渲染百分比（输入 0..1）。 */
function formatPercent(ratio) {
  if (!Number.isFinite(ratio)) return '—'
  return Math.round(Math.max(0, Math.min(1, ratio)) * 100) + '%'
}

/** 归一化 stats.compression：兼容平铺、totals 包裹与 perSide 三种写法。 */
function compressionView(run) {
  const raw = run?.stats?.compression
  if (!raw || typeof raw !== 'object') return null
  const totals = raw.totals && typeof raw.totals === 'object'
    ? raw.totals
    : (raw.total && typeof raw.total === 'object' ? raw.total : raw)
  const inChars = firstFinite(totals.inChars, raw.inChars, raw.inTotalChars)
  const outChars = firstFinite(totals.outChars, raw.outChars, raw.outTotalChars)
  const savedChars = firstFinite(
    totals.savedChars,
    raw.savedChars,
    Number.isFinite(inChars) && Number.isFinite(outChars) ? Math.max(0, inChars - outChars) : null,
  )
  const savedRatio = firstFinite(
    totals.savedRatio,
    raw.savedRatio,
    Number.isFinite(inChars) && inChars > 0 && Number.isFinite(savedChars) ? savedChars / inChars : null,
  )
  const inTokens = firstFinite(totals.inTokens, raw.inTokens)
  const outTokens = firstFinite(totals.outTokens, raw.outTokens)
  const savedTokens = firstFinite(
    totals.savedTokens,
    raw.savedTokens,
    Number.isFinite(inTokens) && Number.isFinite(outTokens) ? Math.max(0, inTokens - outTokens) : null,
    Number.isFinite(savedChars) ? Math.round(savedChars / 1.6) : null,
  )
  const coverage = firstFinite(totals.coverageAvg, totals.coverage, raw.coverageAvg, raw.coverage, raw.hitRate)
  const calls = firstFinite(totals.calls, raw.calls)
  const sideSource = raw.sides ?? raw.perSide ?? raw.bySide ?? raw.sideStats
  const sides = []
  if (sideSource && typeof sideSource === 'object' && !Array.isArray(sideSource)) {
    for (const side of SIDES) {
      const entry = sideSource[side]
      if (!entry || typeof entry !== 'object') continue
      const count = firstFinite(entry.count, entry.calls)
      const entryIn = firstFinite(entry.inChars)
      const entryOut = firstFinite(entry.outChars)
      const avgOutChars = firstFinite(
        entry.avgOutChars,
        Number.isFinite(entry.outChars) && Number.isFinite(count) && count > 0 ? entry.outChars / count : null,
        entry.outChars,
      )
      const entrySavedChars = firstFinite(
        entry.savedChars,
        Number.isFinite(entryIn) && Number.isFinite(entryOut) ? Math.max(0, entryIn - entryOut) : null,
      )
      const entrySavedRatio = firstFinite(
        entry.savedRatio,
        Number.isFinite(entryIn) && entryIn > 0 && Number.isFinite(entrySavedChars) ? entrySavedChars / entryIn : null,
      )
      sides.push({
        side,
        count,
        avgOutChars,
        savedRatio: entrySavedRatio,
        coverage: firstFinite(entry.coverageAvg, entry.coverage, entry.hitRate),
      })
    }
  }
  const hasSideData = sides.length > 0
  if (!sides.length) {
    // 没有 bySide 数据：只保留整体汇总，减少噪音
    const avgOutChars = Number.isFinite(outChars) && Number.isFinite(calls) && calls > 0
      ? outChars / calls
      : outChars
    sides.push({ side: 'all', count: calls, avgOutChars, coverage })
  }
  return { inChars, outChars, savedChars, savedRatio, inTokens, outTokens, savedTokens, coverage, calls, sides, mode: hasSideData ? 'sides' : 'fallback' }
}

/**
 * 「Kimi 请求的能力」小节：Kimi 车道没有 DSH 工具权限，只能点名；
 * 这里列出每个子任务里 Kimi 点名的能力、执行状态与结果摘要。
 * @returns {string[]} 没有请求时返回空数组
 */
function toolRequestSection(run, subtasks, config) {
  const results = run && typeof run.results === 'object' ? run.results : {}
  const rows = []
  for (const subtask of subtasks) {
    const list = Array.isArray(results[subtask.id]) ? results[subtask.id] : []
    for (const result of list) {
      if (result && result.side === 'kimi' && Array.isArray(result.toolRequests)) {
        const executed = Array.isArray(result.executed) ? result.executed : []
        for (const request of result.toolRequests) {
          if (!request || !request.tool) continue
          const hit = executed.find(function (item) { return item && item.tool === request.tool })
          rows.push({ id: subtask.id || '—', request, executed: hit || null })
        }
      }
    }
  }
  if (!rows.length) return []
  const lines = ['## Kimi 请求的能力（由 ' + sideLabel(config, 'dsh') + ' 执行）', '']
  for (const row of rows) {
    const args = row.request.args && typeof row.request.args === 'object'
      ? JSON.stringify(row.request.args)
      : String(row.request.args || '')
    const status = row.executed
      ? (row.executed.ok ? '✅ 已执行' : '⚠️ 执行失败')
      : '⚠️ 未执行（本次没有可用的工具通道）'
    lines.push('- ' + row.id + ' · `' + row.request.tool + '`' + (args ? ' ' + args : '') + ' —— ' + status +
      (row.request.why ? '｜' + row.request.why : ''))
    if (row.executed && row.executed.text) {
      const snippet = String(row.executed.text).replace(/\s+/g, ' ').slice(0, 120)
      lines.push('  - 结果：' + snippet + (String(row.executed.text).length > 120 ? '…' : ''))
    }
  }
  lines.push('')
  lines.push('> Kimi 只负责点名，执行由 ' + sideLabel(config, 'dsh') + ' 的工具通道完成；结果会回喂给 Kimi 再出最终答案。')
  lines.push('')
  return lines
}

/** 上下文压缩小节（stats.compression 存在时才输出）。 */
function compressionSection(run, config) {
  const view = compressionView(run)
  if (!view) return []
  const lines = ['## 四、上下文压缩', '']
  let summary = '总输入 ' + (Number.isFinite(view.inChars) ? Math.round(view.inChars) : '—') +
    ' 字 / 发送 ' + (Number.isFinite(view.outChars) ? Math.round(view.outChars) : '—') + ' 字'
  if (Number.isFinite(view.savedRatio)) {
    summary += ' / 节省 ' + formatPercent(view.savedRatio)
    if (Number.isFinite(view.savedTokens)) summary += '（约 ' + Math.round(view.savedTokens) + ' tokens）'
  }
  if (Number.isFinite(view.coverage)) summary += '，平均命中率 ' + formatPercent(view.coverage)
  lines.push('- ' + summary)
  for (const item of view.sides) {
    const label = item.side === 'all' ? '全部发送侧' : sideLabel(config, item.side)
    const avg = Number.isFinite(item.avgOutChars) ? Math.round(item.avgOutChars) + ' 字' : '—'
    if (view.mode === 'sides') {
      let line = '- ' + label + '：调用 ' + (Number.isFinite(item.count) ? item.count : '—') + ' 次'
      line += '，发送均 ' + avg
      if (Number.isFinite(item.savedRatio)) line += '，省 ' + formatPercent(item.savedRatio)
      if (Number.isFinite(item.coverage)) line += '，命中率 ' + formatPercent(item.coverage)
      lines.push(line)
    } else {
      const coverage = Number.isFinite(item.coverage) ? '，命中率 ' + formatPercent(item.coverage) : ''
      lines.push('- ' + label + '：发送均 ' + avg + coverage)
    }
  }
  lines.push('')
  return lines
}



/**
 * 渲染中文运行报告：头部、计划表、逐子任务表、成本、配置来源、警告。
 * run 为 RunResult（字段缺失时优雅降级，不抛异常）。
 */
export function renderReport(run) {
  try {
    const source = run && typeof run === 'object' ? run : {}
    const plan = source.plan && typeof source.plan === 'object' ? source.plan : {}
    const subtasks = Array.isArray(plan.subtasks) ? plan.subtasks : []
    const stats = source.stats && typeof source.stats === 'object' ? source.stats : {}
    const results = source.results && typeof source.results === 'object' ? source.results : {}
    const merges = source.merges && typeof source.merges === 'object' ? source.merges : {}
    const config = source.config && typeof source.config === 'object' ? source.config : null
    const durationMs = Number.isFinite(stats.durationMs)
      ? stats.durationMs
      : (Number.isFinite(source.finishedAt) && Number.isFinite(source.startedAt) ? source.finishedAt - source.startedAt : 0)
    const tokens = tokenStats(source)
    const lines = []

    lines.push('# Cowork 运行报告', '')
    lines.push('- 任务：' + (String(source.task ?? plan.task ?? '').trim() || '—'))
    lines.push('- runId：' + (String(source.runId ?? '').trim() || '—'))
    lines.push('- 耗时：' + formatDuration(durationMs))
    lines.push('- 时间：' + formatTime(num(source.startedAt)) + ' → ' + formatTime(num(source.finishedAt)))
    lines.push('- 模型：' + modelLine(source))
    if (source.mode) lines.push('- 运行模式：' + String(source.mode))
    lines.push('')

    lines.push('## 一、计划', '')
    lines.push('- 规划模式：' + (plan.meta?.planner === 'llm' ? 'LLM 规划' : '启发式规划'))
    if (plan.goal) lines.push('- 目标：' + plan.goal)
    lines.push('- 子任务数量：' + subtasks.length)
    lines.push('')
    lines.push('| # | 子任务 | 类型 | 重要度 | 两侧权重（' + sideLabel(config, 'dsh') + ' / ' + sideLabel(config, 'kimi') + '） | 依赖 |')
    lines.push('|---|---|---|---|---|---|')
    subtasks.forEach((subtask, index) => {
      const deps = Array.isArray(subtask.dependsOn) && subtask.dependsOn.length
        ? subtask.dependsOn.join('、')
        : '—'
      lines.push(
        '| ' + cell(subtask.id || 'T' + (index + 1)) +
        ' | ' + cell(subtask.title) +
        ' | ' + (KIND_LABELS[subtask.kind] || '通用') +
        ' | ' + (subtask.weight ?? 3) + '/5' +
        ' | ' + weightsCell(source, subtask) +
        ' | ' + cell(deps) + ' |',
      )
    })
    lines.push('')

    lines.push('## 二、逐子任务结果', '')
    lines.push(
      '| # | 子任务 | ' + sideLabel(config, 'dsh') + ' 分 | ' + sideLabel(config, 'kimi') +
      ' 分 | 仲裁分 | 胜出方 | 嫁接块数 | 耗时 |',
    )
    lines.push('|---|---|---|---|---|---|---|---|')
    subtasks.forEach((subtask, index) => {
      const merge = merges[subtask.id] ?? null
      const scores = scoresCell(source, subtask)
      const grafts = Array.isArray(merge?.grafts) ? merge.grafts.length : 0
      lines.push(
        '| ' + cell(subtask.id || 'T' + (index + 1)) +
        ' | ' + cell(subtask.title) +
        ' | ' + scores[0] +
        ' | ' + scores[1] +
        ' | ' + arbitrateScore(source, merge) +
        ' | ' + (merge ? sideLabel(config, merge.winner) : '—') +
        ' | ' + grafts +
        ' | ' + formatDuration(subtaskDuration(results, subtask.id)) + ' |',
      )
    })
    if (!subtasks.length) lines.push('| — | （没有子任务） | — | — | — | — | — | — |')
    lines.push('')

    const winners = winnersOf(source)
    lines.push('## 三、成本与调用', '')
    lines.push('- 子任务车道调用：' + num(stats.laneCalls))
    const synthesis = stats.synthesis && typeof stats.synthesis === 'object' ? stats.synthesis : null
    if (synthesis) {
      lines.push('- 终稿合成：' + num(synthesis.calls) + ' 次（' + (synthesis.accepted ? '已验收' : '未采纳') + '；净正文 ' + num(synthesis.chars) + ' 字）')
    }
    lines.push('- Token：输入 ' + tokens.promptTokens + ' / 输出 ' + tokens.completionTokens + ' / 合计 ' + tokens.totalTokens)
    lines.push('- 胜出分布：' + sideLabel(config, 'dsh') + ' ' + winners.dsh + ' 次 / ' + sideLabel(config, 'kimi') + ' ' + winners.kimi + ' 次')
    const attendance = stats.attendance && typeof stats.attendance === 'object' ? stats.attendance : null
    const routing = source.routing && typeof source.routing === 'object' ? source.routing : null
    if (routing && (routing.decision === 'skip' || routing.forceKimi)) {
      const bits = []
      if (routing.importance) bits.push('重要度 ' + Number(routing.importance.score || 0).toFixed(2) + '（' + (routing.importance.label || routing.importance.level || '—') + '）')
      if (routing.dominance) bits.push('Kimi 权重占比 ' + Math.round(Number(routing.dominance.kimiShare || 0) * 100) + '%')
      lines.push('- 路由：' + (routing.decision === 'skip' ? '跳过 Kimi' : 'Kimi 强制上场') +
        '（' + (routing.reason || '未给原因') + (bits.length ? '；' + bits.join('；') : '') + '）')
    }
    if (attendance) {
      lines.push('- 参与度判定：**' + (attendance.verdictLabel || attendance.verdict) + '**（' + (attendance.verdictReason || '') + '）')
      lines.push('- Kimi 覆盖：调用 ' + num(attendance.kimiAttempted) + ' 次 / 成功 ' + num(attendance.kimiOk) +
        ' 次 / 质量占比 ' + Math.round(num(attendance.coverage) * 100) + '%（保底目标 ' + Math.round(num(attendance.minShareTarget) * 100) + '%）')
      if (Array.isArray(attendance.kimiSkipped) && attendance.kimiSkipped.length) {
        lines.push('- Kimi 未覆盖：' + attendance.kimiSkipped.map(item => item.id + '（' + item.reason + '）').join('；'))
      }
      if (Array.isArray(attendance.adoptedByKimi)) {
        lines.push('- Kimi 内容被采纳：' + (attendance.adoptedByKimi.length ? attendance.adoptedByKimi.join('、') : '无'))
      }
    }
    const finalText = String(source.finalMarkdown ?? '')
    lines.push('- 终稿字数：净正文 ' + plainCharCount(finalText) + ' 字 / 含 Markdown 与空白 ' + Array.from(finalText).length + ' 字符')
    lines.push('')

    const compressionLines = compressionSection(source, config)
    if (compressionLines.length) lines.push(...compressionLines)

    const toolLines = toolRequestSection(source, subtasks, config)
    if (toolLines.length) lines.push(...toolLines)

    lines.push('## 五、配置来源', '')
    lines.push('- ' + configSourceLine(source))
    lines.push('')

    lines.push('## 六、警告', '')
    const warnings = Array.isArray(source.warnings) ? source.warnings.map(item => String(item ?? '')).filter(Boolean) : []
    if (warnings.length) {
      for (const warning of warnings) lines.push('- ' + warning)
    } else {
      lines.push('- 无')
    }
    const notes = Array.isArray(plan.meta?.notes) ? plan.meta.notes.filter(Boolean) : []
    if (notes.length) {
      lines.push('')
      lines.push('## 七、计划备注', '')
      for (const note of notes) lines.push('- ' + note)
    }
    lines.push('', '---', '报告由 Cowork 自动生成。')
    return lines.join('\n')
  } catch (error) {
    return '# Cowork 运行报告\n\n（报告渲染失败：' + String(error?.message ?? '未知错误') + '）'
  }
}
