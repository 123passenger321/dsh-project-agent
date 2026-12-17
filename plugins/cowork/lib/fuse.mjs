/**
 * 子任务仲裁、补充嫁接与总稿融合。
 * 纯函数为主：只在 assembleFinal 收到 synthLane 时调用一次模型（由调用方注入），不读文件、不打印日志。
 */
import { clamp, charCount, bodyChars, KIND_LABELS } from './types.mjs'
import { sideWeights } from './weights.mjs'
import { replyIssue } from './trace.mjs'
import { cleanModelText } from './text-clean.mjs'
import { approxCharRequirement, plainCharCount, fitsCharRequirement } from './output-constraints.mjs'

const DEFAULT_INFLUENCE = 0.35
const DEFAULT_GRAFT_THRESHOLD = 0.55
const DEFAULT_BLEND_GAP = 0.08
const DEFAULT_SYNTH_MAX_CHARS = 60000
const MIN_CHUNK_CHARS = 12

/** 列表项 / 标题各自成块。 */
const LIST_MARK = /^\s*(?:[-*+]|\d{1,2}[.、)）])\s+/
const HEADING_MARK = /^#{1,6}\s+/

function round3(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return 0
  return Math.round(number * 1000) / 1000
}

function charCountOf(text) {
  return Array.from(String(text ?? '')).length
}

/** 兼容数组与 {dsh, kimi} 两种结果容器。 */
function toResultList(value) {
  if (Array.isArray(value)) return value.filter(item => item && typeof item === 'object')
  if (!value || typeof value !== 'object') return []
  const bySide = []
  for (const side of ['dsh', 'kimi']) {
    const item = value[side]
    if (item && typeof item === 'object') bySide.push({ side, ...item })
  }
  if (bySide.length) return bySide
  return Object.values(value).filter(item => item && typeof item === 'object' && ('side' in item || 'text' in item || 'ok' in item))
}

/** 把正文里的标题整体降级，避免嵌入终稿后打乱层级。 */
function demoteHeadings(text, offset = 3) {
  return String(text ?? '').replace(/^(#{1,6})\s+/gm, (match, hashes) => {
    const level = Math.min(6, hashes.length + offset)
    return '#'.repeat(level) + ' '
  })
}

function sideLabel(config, side) {
  const label = config?.sides?.[side]?.label
  if (typeof label === 'string' && label.trim()) return label.trim()
  if (side === 'dsh') return 'DSH'
  if (side === 'kimi') return 'Kimi'
  return String(side ?? '未知')
}

/** 按空行分块，列表项 / 标题各自成块，过滤少于 12 字的碎块。 */
export function splitChunks(text) {
  const source = String(text ?? '').replace(/\r\n?/g, '\n').trim()
  if (!source) return []
  const chunks = []
  for (const paragraph of source.split(/\n\s*\n/)) {
    let buffer = []
    const flush = () => {
      const merged = buffer.join('\n').trim()
      if (merged) chunks.push(merged)
      buffer = []
    }
    for (const rawLine of paragraph.split('\n')) {
      const line = rawLine.trim()
      if (!line) continue
      if (LIST_MARK.test(line) || HEADING_MARK.test(line)) {
        flush()
        buffer.push(line)
      } else {
        buffer.push(line)
      }
    }
    flush()
  }
  return chunks.filter(chunk => bodyChars(chunk) >= MIN_CHUNK_CHARS)
}

/** 字符二元组集合（去掉空白与常见 Markdown 符号，中文友好）。 */
function bigramSet(text) {
  const normalized = String(text ?? '')
    .toLowerCase()
    .replace(/[\s#>*_`|~\[\]()【】《》「」"'"'']/g, '')
  const set = new Set()
  if (normalized.length < 2) {
    if (normalized) set.add(normalized)
    return set
  }
  for (let index = 0; index + 1 < normalized.length; index++) {
    set.add(normalized.slice(index, index + 2))
  }
  return set
}

/** 字符二元组 Jaccard 相似度，0..1。 */
export function similarity(a, b) {
  const setA = bigramSet(a)
  const setB = bigramSet(b)
  if (!setA.size && !setB.size) return 1
  if (!setA.size || !setB.size) return 0
  let intersection = 0
  for (const gram of setA) {
    if (setB.has(gram)) intersection += 1
  }
  const union = setA.size + setB.size - intersection
  return union > 0 ? clamp(intersection / union, 0, 1, 0) : 0
}

/** 在 judgments 中找到某侧的评分。 */
function findJudgment(judgments, side) {
  if (!Array.isArray(judgments)) return null
  return judgments.find(item => item && item.side === side) ?? null
}

/** 某侧原始内容分：优先用评分结果，失败侧记 0，缺失时取中性值。 */
function rawScoreOf(side, result, judgments) {
  const judgment = findJudgment(judgments, side)
  if (judgment && Number.isFinite(judgment.score)) return clamp(judgment.score, 0, 1, 0)
  if (result && !result.ok) return 0
  return 0.5
}

/** 某侧权重：优先用评分里的权重，缺失时回落到能力权重。 */
function weightOf(config, subtask, side, judgments) {
  const judgment = findJudgment(judgments, side)
  if (judgment && Number.isFinite(judgment.weight)) return clamp(judgment.weight, 0, 1, 0)
  return sideWeights(config ?? {}, subtask ?? {})[side]
}

/** 渲染一段嫁接引用块。 */
function renderGraft(label, text) {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map(line => line.trim().replace(/^>\s?/, ''))
  return '\n\n> **【' + label + ' 补充】**\n' + lines.map(line => '> ' + line).join('\n')
}

/**
 * 合并单个子任务的两侧产出。
 * 单侧成功直接采用；两侧都成功按「分数 × 能力权重」仲裁，胜出方为主句，
 * 落选方独有内容以引用块嫁接（最多 4 块）。
 */
/** 嫁接预算：2 + 子任务重要度，夹取到 [2, 8]；重要度越高，允许嫁接的补充内容越多。 */
function graftBudgetOf(subtask) {
  const weight = Number.isFinite(Number(subtask?.weight)) ? Number(subtask.weight) : 3
  return Math.round(clamp(2 + Math.round(weight), 2, 8, 5))
}

/** 展示用的重要度（1..5）。 */
function weightLabelOf(subtask) {
  const weight = Number.isFinite(Number(subtask?.weight)) ? Number(subtask.weight) : 3
  return Math.round(clamp(weight, 1, 5, 3))
}

export function mergeSubtask(ctx = {}) {
  const subtask = ctx.subtask && typeof ctx.subtask === 'object' ? ctx.subtask : {}
  const results = toResultList(ctx.results)
  const judgments = Array.isArray(ctx.judgments) ? ctx.judgments : []
  const config = ctx.config && typeof ctx.config === 'object' ? ctx.config : {}
  const fusion = config.fusion && typeof config.fusion === 'object' ? config.fusion : {}
  const influence = clamp(fusion.capabilityInfluence, 0, 1, DEFAULT_INFLUENCE)
  const subtaskId = String(subtask.id ?? '')

  const normalizedResults = results.map(result => ({
    ...result,
    text: cleanModelText(result.text),
  }))
  const okResults = normalizedResults.filter(result => result.ok && String(result.text ?? '').trim())
  const failedNote = results
    .filter(result => !result.ok)
    .map(result => sideLabel(config, result.side) + '：' + String(result.error ?? '调用失败'))
    .join('；')

  if (!okResults.length) {
    const fallbackSide = results[0]?.side === 'kimi' ? 'kimi' : 'dsh'
    return {
      subtaskId,
      winner: fallbackSide,
      confidence: 0,
      merged: '（本子任务两侧均未产出可用内容，请检查模型配置后重试。）',
      grafts: [],
      notes: ['两侧均未产出' + (failedNote ? '（' + failedNote + '）' : '') + '，标记为缺失'],
    }
  }

  if (okResults.length === 1) {
    const only = okResults[0]
    return {
      subtaskId,
      winner: only.side === 'kimi' ? 'kimi' : 'dsh',
      confidence: 0.5,
      merged: String(only.text).trim(),
      grafts: [],
      notes: [
        '单侧产出：仅 ' + sideLabel(config, only.side) + ' 完成，直接采用其内容' +
        (failedNote ? '（另一侧失败：' + failedNote + '）' : '')
      ],
    }
  }

  // 至少两侧成功：取前两侧（引擎正常只会有 dsh / kimi 两侧）
  const pair = okResults.slice(0, 2).map(result => {
    const side = result.side === 'kimi' ? 'kimi' : 'dsh'
    const weight = weightOf(config, subtask, side, judgments)
    const score = rawScoreOf(side, result, judgments)
    const final = clamp(score * (1 - influence + 2 * influence * weight), 0, 1, 0)
    return { side, text: String(result.text).trim(), weight, score, final }
  })

  let winner = pair[0]
  let loser = pair[1]
  if (loser.final > winner.final ||
    (loser.final === winner.final && loser.weight > winner.weight) ||
    (loser.final === winner.final && loser.weight === winner.weight && loser.side === 'dsh' && winner.side === 'kimi')) {
    winner = pair[1]
    loser = pair[0]
  }

  const gap = Math.max(0, winner.final - loser.final)
  const blendGap = clamp(fusion.blendScoreGap, 0, 1, DEFAULT_BLEND_GAP)
  const near = gap < blendGap
  let threshold = clamp(fusion.graftThreshold, 0, 1, DEFAULT_GRAFT_THRESHOLD)
  if (near) threshold = clamp(threshold + 0.12, 0, 1, DEFAULT_GRAFT_THRESHOLD)
  const lengthReq = approxCharRequirement(subtask?.prompt)
  const manualBudget = config?.fusion?.maxGrafts
  const manual = Number.isFinite(manualBudget)
  const maxGrafts = lengthReq ? 0 : (manual ? Math.trunc(clamp(manualBudget, 1, 12, 4)) : graftBudgetOf(subtask))

  // 落选方逐块与胜出方比较，越不相似越可能是独有信息；明确篇幅任务禁止追加式嫁接。
  const winnerChunks = splitChunks(winner.text)
  const candidates = []
  if (maxGrafts > 0) {
    for (const chunk of splitChunks(loser.text)) {
      let maxSim = 0
      for (const winnerChunk of winnerChunks) {
        const sim = similarity(chunk, winnerChunk)
        if (sim > maxSim) maxSim = sim
      }
      if (maxSim < threshold && bodyChars(chunk) >= MIN_CHUNK_CHARS) {
        candidates.push({ text: chunk, similarity: round3(maxSim) })
      }
    }
  }
  candidates.sort((left, right) => left.similarity - right.similarity)
  const grafts = candidates.slice(0, maxGrafts).map(candidate => ({
    from: loser.side,
    text: candidate.text,
    similarity: candidate.similarity,
  }))

  const loserLabel = sideLabel(config, loser.side)
  const winnerLabel = sideLabel(config, winner.side)
  let merged = winner.text
  for (const graft of grafts) merged += renderGraft(loserLabel, graft.text)
  merged = merged.trim()

  const notes = []
  notes.push('主选' + winnerLabel + '：仲裁分 ' + winner.final.toFixed(2) + '，' + loserLabel + ' ' + loser.final.toFixed(2))
  if (near) notes.push('两侧接近，已做互补合并')
  if (lengthReq) {
    notes.push('检测到约 ' + lengthReq.target + ' 字约束，追加式嫁接已关闭；由终稿编辑净整合两份候选')
  } else {
    const budgetNote = manual
      ? '手工预算 ' + maxGrafts + ' 块，实嫁接 ' + grafts.length + ' 块'
      : '重要度 ' + weightLabelOf(subtask) + '/5，最多嫁接 ' + maxGrafts + ' 块，实嫁接 ' + grafts.length + ' 块'
    notes.push(budgetNote + (grafts.length ? '' : '（未发现' + loserLabel + '独有内容）'))
  }

  const confidence = clamp(0.4 + 0.4 * gap + 0.2 * winner.score, 0, 1, 0.5)
  return {
    subtaskId,
    winner: winner.side,
    confidence: round3(confidence),
    merged,
    grafts,
    notes,
  }
}

/** 取合并结果：兼容 {subtaskId: MergeResult} 与 MergeResult[] 两种形式。 */
function makeMergeGetter(merges, subtasks) {
  const byId = new Map()
  if (Array.isArray(merges)) {
    merges.forEach((merge, index) => {
      if (!merge || typeof merge !== 'object') return
      const id = merge.subtaskId || subtasks[index]?.id
      if (id) byId.set(String(id), merge)
    })
  } else if (merges && typeof merges === 'object') {
    for (const key of Object.keys(merges)) {
      const merge = merges[key]
      if (!merge || typeof merge !== 'object') continue
      byId.set(String(key), merge)
    }
  }
  return (subtask) => byId.get(String(subtask?.id ?? '')) ?? null
}

function countGrafts(merge) {
  return Array.isArray(merge?.grafts) ? merge.grafts.length : 0
}

function notesText(merge) {
  const notes = merge?.notes
  if (!Array.isArray(notes) || !notes.length) return '—'
  return notes.map(note => String(note ?? '').replace(/[。；;\s]+$/, '')).filter(Boolean).join('；')
}

function compareByWeight(left, right) {
  const diff = (Number(right?.weight) || 3) - (Number(left?.weight) || 3)
  if (diff !== 0) return diff
  return String(left?.id ?? '') < String(right?.id ?? '') ? -1 : 1
}

/** 截断到指定码点数。 */
function sliceChars(text, limit) {
  const chars = Array.from(String(text ?? ''))
  const max = Math.max(1, Math.floor(limit))
  return chars.length <= max ? chars.join('') : chars.slice(0, max).join('')
}

/** 结论先行的摘要句。 */
function summaryPoint(text) {
  const source = String(text ?? '').trim()
  if (!source) return '本步暂无可用结论'
  const lines = source.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const readable = lines.filter(line =>
    !HEADING_MARK.test(line) &&
    !/^```/.test(line) &&
    !/^>/.test(line) &&
    !/^\*\*[^*]{1,24}\*\*$/.test(line),
  )
  const picked = readable[0] || lines.find(line => !HEADING_MARK.test(line)) || lines[0] || ''
  const clean = picked
    .replace(/^[>\-*+\d.\s]+/, '')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  const chars = Array.from(clean)
  return chars.length > 90 ? chars.slice(0, 90).join('') + '…' : (clean || '本步暂无可用结论')
}

function resolveSynthLimit(config) {
  return clamp(config?.fusion?.synthMaxChars, 2000, 200000, DEFAULT_SYNTH_MAX_CHARS)
}

/** 合成终稿的 prompt（按 weight 降序拼装，总量受 synthMaxChars 限制）。 */
function buildSynthPrompt({ task, subtasks, getMerge, config, results }) {
  const limit = resolveSynthLimit(config)
  const direct = subtasks.length === 1
  const lengthReq = direct ? approxCharRequirement(task) : null
  const system = direct
    ? [
        '你是双模型协同的最终编辑，负责把两份候选答案合成用户直接可用的成品。',
        '严格服从总任务的语言、格式、篇幅、条数与内容要求；不得扩写为需求分析或通用报告。',
        '只输出最终成品，不解释合并过程，不出现「子任务」「模型」「步骤」等字眼。',
      ].join('\n')
    : [
        '你是资深中文编辑，负责把多个子任务的产出合成一篇连贯的简体中文终稿。',
        '要求：保留全部关键信息与结论；去掉重复与过程性描述；不要出现「子任务」「模型」「步骤」等字眼。',
        '只输出终稿 Markdown。',
        '不得复述总任务原文；不得输出「分项结果」「分歧与取舍」「出处与权重」「假设清单」等结构标签，也不得自报字数或自我评价。',
      ].join('\n')
  const ordered = subtasks.slice().sort(compareByWeight)
  const requirements = direct
    ? [
        lengthReq
          ? '1. 篇幅硬约束：去除 Markdown 标记和空白后的正文须为 ' + lengthReq.min + '～' + lengthReq.max + ' 字；写完自行核对并压缩至达标；'
          : '1. 总任务中的篇幅限制是硬约束，不得因合并而扩写；',
        '2. 综合两份候选的优点并去重，保留所有用户点名要求的要素，不得编造事实；',
        '3. 除非总任务明确要求，不加标题、任务回显、分歧表、出处表、假设清单或额外章节；',
        '4. 只输出最终成品正文，不要解释，也不要用代码块包裹。',
      ]
    : [
        '1. 输出 Markdown，以一级标题开头，逻辑连贯；',
        '2. 先给结论要点，再分节展开关键内容，最后写风险与建议；',
        '3. 保留各子任务中的必备细节与数据，不要编造事实；',
        '4. 只输出终稿正文，不要解释，也不要用代码块包裹全文。',
      ]
  const head = [
    '【总任务】',
    String(task ?? '').trim() || '（未提供任务描述）',
    '',
    '【合成要求】',
    ...requirements,
    '',
    direct ? '【两份候选答案】' : '【各子任务产出（按重要度降序）】',
  ].join('\n')
  let remaining = limit - charCountOf(head)
  const blocks = []
  for (const subtask of ordered) {
    if (remaining < 300) break
    const merge = getMerge(subtask)
    const candidates = direct
      ? toResultList(results?.[subtask.id]).filter(result => result?.ok && String(result.text ?? '').trim())
      : []
    const sources = candidates.length
      ? candidates.map(result => ({ label: sideLabel(config, result.side), body: cleanModelText(result.text) }))
      : [{ label: sideLabel(config, merge?.winner ?? 'dsh'), body: String(merge?.merged ?? '').trim() }]
    for (const source of sources) {
      const body = String(source.body ?? '').trim()
      if (!body) continue
      const titleLine = direct
        ? '\n=== ' + source.label + ' 候选 ===\n'
        : '\n=== ' + subtask.id + '｜' + subtask.title + '（' + (KIND_LABELS[subtask.kind] || '通用') +
          '，重要度 ' + (subtask.weight ?? 3) + '/5，主要来自 ' + source.label + '）===\n'
      const allowed = Math.max(200, remaining - charCountOf(titleLine) - 40)
      const sliced = sliceChars(body, allowed)
      const block = titleLine + sliced + (sliced.length < charCountOf(body) ? '\n（后文已截断）' : '')
      blocks.push(block)
      remaining -= charCountOf(block)
      if (remaining < 300) break
    }
  }
  const prompt = head + (blocks.length ? blocks.join('\n') : '\n（没有可用的子任务产出）') +
    '\n\n请直接输出终稿 Markdown。'
  return { system, prompt }
}

/** 调用注入的车道：支持函数与 Lane 对象两种形式。 */
async function callLane(lane, request) {
  if (!lane) return null
  if (typeof lane === 'function') return await lane(request)
  if (typeof lane.complete === 'function') return await lane.complete(request)
  return null
}

/** 成品体回退：合成未通过验收时，把各步合并稿按权重接成一篇，不套「分项结果/分歧与取舍/出处与权重」报告模板。 */
function deliverableAssembly({ title, subtasks, getMerge }) {
  const ordered = subtasks.slice().sort(compareByWeight)
  if (ordered.length === 1) {
    // 单步任务本身就是成品：直接交付合并正文，不套标题/模板。
    const solo = cleanModelText(getMerge(ordered[0])?.merged).trim()
    return (solo || '（该任务暂无可用产出。）') + '\n'
  }
  const parts = []
  if (title) parts.push('# ' + title)
  for (const subtask of ordered) {
    const merged = String(getMerge(subtask)?.merged ?? '').trim()
    if (!merged) continue
    const body = cleanModelText(merged).trim()
    if (!body) continue
    parts.push(demoteHeadings(body))
  }
  if (parts.length === 0) parts.push('（本次没有可用产出。）')
  return parts.join('\n\n').trim() + '\n'
}

/** 确定性拼装：无需模型，保证离线也能产出可读终稿。 */
function deterministicAssembly({ title, task, subtasks, getMerge, config }) {
  // 单步任务本身就是最终成品，不再套用报告模板；仲裁细节留在 trace/report。
  if (subtasks.length === 1) {
    const body = cleanModelText(getMerge(subtasks[0])?.merged)
    return (body || '（该任务暂无可用产出。）') + '\n'
  }
  const lines = ['# ' + title, '']
  if (task) {
    // 长任务只回显前 299 字，避免终稿被任务原文撑大
    const taskEcho = charCountOf(task) > 300 ? sliceChars(task, 299) + '…' : task
    lines.push('> 任务：' + taskEcho, '')
  }
  lines.push('## 一、结论先行', '')
  const ordered = subtasks.slice().sort(compareByWeight)
  if (!ordered.length) {
    lines.push('- （计划为空，暂无结论。）')
  } else {
    for (const subtask of ordered) {
      const merge = getMerge(subtask)
      lines.push(
        '- **' + subtask.title + '**（' + (KIND_LABELS[subtask.kind] || '通用') +
        '，重要度 ' + (subtask.weight ?? 3) + '/5）：' + summaryPoint(merge?.merged),
      )
    }
  }
  lines.push('', '## 分项结果', '')
  if (!subtasks.length) {
    lines.push('（没有子任务产出。）')
  } else {
    subtasks.forEach((subtask, index) => {
      const merge = getMerge(subtask)
      const merged = String(merge?.merged ?? '').trim()
      lines.push(
        '### ' + (index + 1) + '. ' + subtask.title + '（' + (KIND_LABELS[subtask.kind] || '通用') +
        '｜重要度 ' + (subtask.weight ?? 3) + '/5）',
        '',
        merged ? demoteHeadings(merged) : '（该子任务暂无可用产出。）',
        '',
      )
    })
  }
  lines.push('## 分歧与取舍', '')
  if (!subtasks.length) {
    lines.push('无合并记录。')
  } else {
    lines.push('| 子任务 | 胜出方 | 置信度 | 嫁接块数 | 说明 |', '|---|---|---|---|---|')
    for (const subtask of subtasks) {
      const merge = getMerge(subtask)
      const winnerLabel = sideLabel(config, merge?.winner ?? 'dsh')
      const confidence = Number.isFinite(merge?.confidence) ? merge.confidence.toFixed(2) : '—'
      lines.push(
        '| ' + (String(subtask.id) + ' ' + String(subtask.title)).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ') +
        ' | ' + winnerLabel +
        ' | ' + confidence +
        ' | ' + countGrafts(merge) +
        ' | ' + notesText(merge).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ') + ' |',
      )
    }
  }
  lines.push('', '## 出处与权重', '')
  for (const subtask of subtasks) {
    const merge = getMerge(subtask)
    const winnerLabel = sideLabel(config, merge?.winner ?? 'dsh')
    const confidence = Number.isFinite(merge?.confidence) ? merge.confidence.toFixed(2) : '—'
    lines.push(
      '- **' + subtask.id + ' ' + subtask.title + '**（重要度 ' + (subtask.weight ?? 3) +
      '/5）：主要来自 ' + winnerLabel + '；嫁接 ' + countGrafts(merge) +
      ' 块；正文 ' + charCountOf(String(merge?.merged ?? '')) + ' 字；置信度 ' + confidence + '。',
    )
  }
  lines.push('', '---', '本终稿由 Cowork 双模型协同生成：子任务按能力权重仲裁，落选方独有内容以引用块补充。')
  return lines.join('\n') + '\n'
}

/**
 * 识别「疑似工具原始返回」的文本：这类内容不是文章而是 JSON 回执，
 * 一旦被当成合成结果写进终稿，用户看到的就是一串 {"target_id":...}。
 */
function looksLikeToolJson(text) {
  const body = String(text || '').trim()
  if (!body.startsWith('{') || !body.endsWith('}')) return false
  if (body.length > 4000) return false
  return /"(target_id|target_name|reply|tool|toolName|ok)"\s*:/.test(body)
}

/**
 * 生成最终总稿：有合成车道时让模型合成一篇连贯终稿（失败回退确定性拼装）。
 * 返回 { finalMarkdown, provenance: [{subtaskId, winner, score, grafts, chars}] }。
 */
export async function assembleFinal(ctx = {}) {
  const plan = ctx.plan && typeof ctx.plan === 'object' ? ctx.plan : {}
  const subtasks = Array.isArray(plan.subtasks) ? plan.subtasks : []
  const config = ctx.config && typeof ctx.config === 'object' ? ctx.config : {}
  const task = String(ctx.task ?? plan.task ?? '').trim()
  const title = String(plan.title ?? '').trim() || 'Cowork 协同结果'
  const getMerge = makeMergeGetter(ctx.merges, subtasks)
  const provenance = subtasks.map(subtask => {
    const merge = getMerge(subtask)
    return {
      subtaskId: String(subtask.id ?? ''),
      winner: merge?.winner === 'kimi' ? 'kimi' : 'dsh',
      score: Number.isFinite(merge?.confidence) ? round3(merge.confidence) : 0,
      grafts: countGrafts(merge),
      chars: charCount(String(merge?.merged ?? '')),
    }
  })

  const direct = subtasks.length === 1
  const lengthReq = direct ? approxCharRequirement(task) : null
  const synthesis = { attempted: false, calls: 0, accepted: false, chars: 0, reason: '未启用合成车道' }
  const synthKind = String(ctx.synthLane?.kind ?? '')
  // 离线演示车道（mock）只会按模板写通用文本，不会真正吸收子任务素材；
  // 这种情况下直接走确定性拼装，保证 demo 终稿包含全部子任务内容。
  if (ctx.synthLane && config?.fusion?.synthesize !== false && synthKind !== 'mock') {
    synthesis.attempted = true
    const payload = buildSynthPrompt({ task, subtasks, getMerge, config, results: ctx.results })
    const maxAttempts = direct && lengthReq ? 2 : 1
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const attemptPayload = attempt === 1 ? payload : {
          system: payload.system,
          prompt: payload.prompt + '\n\n【重新生成要求】\n上一次结果未通过成品验收。这次只输出最终正文，不得解释；' +
            (lengthReq ? '净正文必须为 ' + lengthReq.min + '～' + lengthReq.max + ' 字。' : ''),
        }
        synthesis.calls += 1
        const reply = await callLane(ctx.synthLane, {
          ...attemptPayload,
          temperature: 0.3,
          maxTokens: 4000,
          meta: { subtaskId: 'final', purpose: 'synthesize', attempt },
        })
        const text = cleanModelText(String(reply?.text ?? reply?.content ?? ''))
        const synthIssue = text
          ? replyIssue(text, { prompt: String(attemptPayload.prompt ?? '') + '\n' + String(attemptPayload.system ?? ''), minChars: 0 })
          : { code: 'empty', detail: '合成结果为空' }
        const chars = plainCharCount(text)
        synthesis.chars = chars
        if (text && !looksLikeToolJson(text) && !synthIssue && fitsCharRequirement(text, lengthReq)) {
          const body = direct || /^#\s/.test(text) ? text : '# ' + title + '\n\n' + text
          synthesis.accepted = true
          synthesis.reason = '合成终稿已验收'
          return { finalMarkdown: body.endsWith('\n') ? body : body + '\n', provenance, synthesis }
        }
        synthesis.reason = lengthReq && text && !synthIssue && !fitsCharRequirement(text, lengthReq)
          ? '合成稿净正文 ' + chars + ' 字，不在 ' + lengthReq.min + '～' + lengthReq.max + ' 字内'
          : String(synthIssue?.detail || '合成稿含工具回执或不可用内容')
      } catch (error) {
        synthesis.reason = String(error?.message || error || '合成调用失败')
      }
    }
  }

  return {
    finalMarkdown: deliverableAssembly({ title, subtasks, getMerge }),
    provenance,
    synthesis,
  }
}
