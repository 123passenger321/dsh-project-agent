/**
 * 两侧产出评分：四维启发式兜底，可选调用评审模型（judgeLane）覆盖分数。
 * 本模块不读文件、不发网络请求、不打印日志；模型调用由调用方注入的 Lane 完成。
 */
import { clamp, KIND_LABELS, bodyChars } from './types.mjs'
import { sideWeights } from './weights.mjs'
import { approxCharRequirement, plainCharCount, fitsCharRequirement } from './output-constraints.mjs'

const ZH_RE = /[\u4e00-\u9fa5]/g
const DEFAULT_SAMPLE_CHARS = 12000
const DEFAULT_INFLUENCE = 0.35

/** 评分时忽略的样板词二元组（这些词来自 prompt 模板，不代表任务关键信息）。 */
const STOP_BIGRAMS = new Set([
  '总任', '任务', '本步', '步目', '目标', '前置', '置产', '产出', '出要', '要求',
  '简体', '体中', '中文', '格式', '内容', '使用', '进行', '以及', '并且', '需要',
  '我们', '可以', '通过', '基于', '不要', '一个', '这些', '如何', '什么', '按照',
  '以下', '上述', '上面', '下面', '没有', '如果', '说明', '直接', '必须', '应该',
  '尽量', '可能', '输出', '给出', '提供', '包含', '结构', '组织', '清晰', '篇幅',
  '重要', '匹配', '罗列', '思考', '过程', '信息', '不足', '明确', '写出', '假设',
  '确认', '补充', '描述', '背景', '用户', '完成', '聚焦', '重复', '其它', '步骤',
  '开始', '依赖', '即可', '便于', '进入', '终稿', '层级', '请', '给定', '只',
])
/** 评分时忽略的英文样板词。 */
const STOP_WORDS = new Set(['markdown', 'previous', 'json', 'api'])

/** 按码点取字符数。 */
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

/** 保留位数。 */
function round3(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return 0
  return Math.round(number * 1000) / 1000
}

function pct(value) {
  return Math.round(clamp(value, 0, 1, 0) * 100) + '%'
}

/** 从文本中抽取用于相关性判断的关键词（中文二元组 + 英文单词）。 */
function extractTerms(text) {
  const source = String(text ?? '')
  const runs = source.match(/[A-Za-z][A-Za-z0-9_+#.-]{1,}|[\u4e00-\u9fa5]{2,}/g) || []
  const terms = new Set()
  for (const run of runs) {
    if (/^[A-Za-z]/.test(run)) {
      const word = run.toLowerCase()
      if (!STOP_WORDS.has(word)) terms.add(word)
      continue
    }
    for (let index = 0; index + 1 < run.length; index++) {
      const bigram = run.slice(index, index + 2)
      if (!STOP_BIGRAMS.has(bigram)) terms.add(bigram)
    }
  }
  return terms
}

/** 关键词覆盖率。 */
function coverageOf(terms, text) {
  if (!terms.size) return 0
  let hit = 0
  for (const term of terms) {
    if (text.includes(term)) hit += 1
  }
  return hit / terms.size
}

/** 完整性：长度 + 段落数。 */
function scoreCompleteness(text, chars) {
  const lengthPart = clamp(chars / 600, 0, 1, 0)
  const paragraphs = text.split(/\n\s*\n/).filter(part => part.trim()).length
  const paragraphPart = clamp(paragraphs / 3, 0, 1, 0)
  return { value: clamp(0.75 * lengthPart + 0.25 * paragraphPart, 0, 1, 0), chars, paragraphs }
}

/** 结构：标题、列表、代码块、表格。 */
function scoreStructure(text, paragraphs) {
  const headings = (text.match(/^#{1,6}\s+/gm) || []).length
  const listItems = (text.match(/^\s*(?:[-*+]|\d{1,2}[.、)）])\s+/gm) || []).length
  const codeFences = (text.match(/```/g) || []).length
  const hasTable = /^\s*\|.*\|\s*$/m.test(text)
  let value = 0
  if (headings >= 1) value += 0.3
  if (headings >= 2) value += 0.15
  if (listItems >= 2) value += 0.2
  else if (listItems >= 1) value += 0.1
  if (codeFences >= 2) value += 0.2
  if (hasTable) value += 0.15
  if (value === 0 && paragraphs >= 3) value += 0.15
  return { value: clamp(value, 0, 1, 0), headings, listItems, hasTable }
}

/** 相关性：子任务标题与 prompt 关键词被覆盖的比例。 */
function scoreRelevance(text, subtask) {
  const titleTerms = extractTerms(subtask?.title)
  const promptTerms = extractTerms(subtask?.prompt)
  const titleCoverage = coverageOf(titleTerms, text)
  const promptCoverage = coverageOf(promptTerms, text)
  const titleWeight = titleTerms.size ? 0.6 : 0
  const promptWeight = promptTerms.size ? 0.4 : 0
  const totalWeight = titleWeight + promptWeight
  const value = totalWeight > 0
    ? clamp((titleWeight * titleCoverage + promptWeight * promptCoverage) / totalWeight, 0, 1, 0)
    : 0.6
  return { value, titleCoverage, promptCoverage }
}

/** 中文表达：中文字符占比 + 分段节奏。 */
function scoreChinese(text, paragraphs) {
  const visible = text.replace(/\s+/g, '')
  const zhChars = (text.match(ZH_RE) || []).length
  const ratio = visible.length ? zhChars / visible.length : 0
  const ratioPart = clamp(ratio / 0.45, 0, 1, 0)
  const rhythmPart = clamp(paragraphs / 3, 0, 1, 0)
  return { value: clamp(0.75 * ratioPart + 0.25 * rhythmPart, 0, 1, 0), ratio, paragraphs }
}

/**
 * 启发式四维打分：完整性 0.3 + 结构 0.2 + 任务相关 0.3 + 中文表达 0.2。
 * 返回 { score: 0..1, reasons: 中文一句话数组 }；空内容 score = 0。
 */
export function scoreHeuristic(content, subtask = {}) {
  const text = String(content ?? '')
  if (!text.trim()) return { score: 0, reasons: ['内容为空，无法评分。'] }
  const chars = bodyChars(text)
  const completeness = scoreCompleteness(text, chars)
  const structure = scoreStructure(text, completeness.paragraphs)
  const relevance = scoreRelevance(text, subtask)
  const chinese = scoreChinese(text, completeness.paragraphs)
  const baseScore = clamp(
    0.3 * completeness.value + 0.2 * structure.value + 0.3 * relevance.value + 0.2 * chinese.value,
    0, 1, 0,
  )
  const lengthReq = approxCharRequirement(subtask?.prompt)
  const plainChars = plainCharCount(text)
  const lengthFit = fitsCharRequirement(text, lengthReq)
  const distance = lengthReq
    ? (plainChars < lengthReq.min ? lengthReq.min - plainChars : Math.max(0, plainChars - lengthReq.max))
    : 0
  const lengthScore = lengthReq ? (lengthFit ? 1 : clamp(1 - distance / lengthReq.target, 0, 1, 0)) : 1
  const score = lengthReq ? clamp(baseScore * 0.7 + lengthScore * 0.3, 0, 1, 0) : baseScore
  const structureBits = []
  if (structure.headings) structureBits.push(structure.headings + ' 个标题')
  if (structure.listItems) structureBits.push(structure.listItems + ' 个列表项')
  if (structure.hasTable) structureBits.push('表格')
  const reasons = [
    '完整性：正文 ' + chars + ' 字、' + completeness.paragraphs + ' 段，篇幅得分 ' + completeness.value.toFixed(2),
    '结构：' + (structureBits.length ? structureBits.join('、') : '以纯段落为主') + '，结构得分 ' + structure.value.toFixed(2),
    '相关性：标题关键词覆盖 ' + pct(relevance.titleCoverage) + '，任务描述关键词覆盖 ' + pct(relevance.promptCoverage) + '，得分 ' + relevance.value.toFixed(2),
    '中文表达：中文字符占比 ' + pct(chinese.ratio) + '，分段节奏得分 ' + chinese.value.toFixed(2),
  ]
  if (lengthReq) {
    reasons.push('篇幅约束：净正文 ' + plainChars + ' 字，目标 ' + lengthReq.min + '～' + lengthReq.max + ' 字，' + (lengthFit ? '已达标' : '未达标') + '。')
  }
  return { score: round3(score), reasons }
}

/** 按采样上限截断长文：保留开头与结尾，避免丢失结论。 */
function takeSample(text, limit) {
  const chars = Array.from(String(text ?? ''))
  const max = Math.max(100, Math.floor(limit))
  if (chars.length <= max) return chars.join('')
  const headLength = Math.floor(max * 0.7)
  const tailLength = max - headLength
  return chars.slice(0, headLength).join('') + '\n…（中间内容已截断）…\n' + chars.slice(-tailLength).join('')
}

function sideLabels(config) {
  return {
    dsh: String(config?.sides?.dsh?.label ?? 'DSH'),
    kimi: String(config?.sides?.kimi?.label ?? 'Kimi'),
  }
}

function resolveSampleChars(config) {
  return clamp(config?.judge?.sampleChars, 500, 200000, DEFAULT_SAMPLE_CHARS)
}

/** 构造评审提示词：五维打分，只输出 JSON。 */
export function buildJudgePrompt(ctx = {}) {
  const subtask = ctx.subtask && typeof ctx.subtask === 'object' ? ctx.subtask : {}
  const results = Array.isArray(ctx.results) ? ctx.results : []
  const config = ctx.config && typeof ctx.config === 'object' ? ctx.config : {}
  const sampleChars = resolveSampleChars(config)
  const labels = sideLabels(config)
  const blocks = []
  for (const result of results) {
    if (!result) continue
    const label = labels[result.side] || String(result.side ?? '未知')
    if (!result.ok) {
      blocks.push('### ' + label + ' 侧\n（调用失败：' + String(result.error ?? '未知错误') + '）')
      continue
    }
    blocks.push('### ' + label + ' 侧\n' + takeSample(result.text, sampleChars))
  }
  const system = [
    '你是严格的中文内容评审员，负责比较同一子任务下两个模型的产出。',
    '请按五个维度打分：完整性、准确性、结构性、任务相关性、中文表达。',
    '只输出一个 JSON 对象，不要输出 Markdown 代码块或任何解释。',
    'JSON 结构：{"dsh":{"score":0.85,"reasons":["中文一句话理由"]},"kimi":{"score":0.7,"reasons":["中文一句话理由"]}}',
    'score 取 0..1 之间的小数；reasons 为 1-3 条简体中文短句。',
  ].join('\n')
  const prompt = [
    '【子任务】' + (subtask.id ? '#' + subtask.id + ' ' : '') + String(subtask.title ?? '（未命名）'),
    '【类型】' + (KIND_LABELS[subtask.kind] || '通用'),
    '【重要度】' + (subtask.weight ?? 3) + '/5',
    '',
    '【子任务要求】',
    takeSample(subtask.prompt, sampleChars),
    '',
    '【两侧产出】',
    blocks.length ? blocks.join('\n\n') : '（没有可评分的产出）',
    '',
    '请按五维标准分别给两侧打分，只输出 JSON。',
  ].join('\n')
  return { system, prompt }
}

/** 计算仲裁分：能力权重越高，同等质量得分越高。 */
function finalScoreOf(score, weight, influence) {
  const inf = clamp(influence, 0, 1, DEFAULT_INFLUENCE)
  return clamp(score * (1 - inf + 2 * inf * weight), 0, 1, 0)
}

/** 去掉不存在的侧，保证按 dsh / kimi 顺序输出。 */
function findJudgment(judgments, side) {
  if (!Array.isArray(judgments)) return null
  return judgments.find(item => item && item.side === side) ?? null
}

/** 启发式兜底评分（不依赖模型）。 */
function heuristicJudgments({ subtask, results, config }) {
  const list = toResultList(results)
  const weights = sideWeights(config ?? {}, subtask ?? {})
  const influence = clamp(config?.fusion?.capabilityInfluence, 0, 1, DEFAULT_INFLUENCE)
  return list.map(result => {
    const side = result.side === 'kimi' ? 'kimi' : 'dsh'
    const weight = weights[side]
    if (!result.ok || !String(result.text ?? '').trim()) {
      return {
        side,
        score: 0,
        weight,
        finalScore: 0,
        reasons: ['该侧未产出可用内容（' + String(result.error ?? '调用失败或内容为空') + '），计 0 分。'],
      }
    }
    const heuristic = scoreHeuristic(result.text, subtask)
    return {
      side,
      score: heuristic.score,
      weight,
      finalScore: round3(finalScoreOf(heuristic.score, weight, influence)),
      reasons: heuristic.reasons,
    }
  })
}

/** 解析评审模型返回的 JSON。 */
function parseJudgeJSON(text) {
  if (!text || typeof text !== 'string') return null
  const stripped = text.replace(/```[a-zA-Z]*\n?/g, '').replace(/```/g, '')
  const start = stripped.indexOf('{')
  const end = stripped.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let raw
  try {
    raw = JSON.parse(stripped.slice(start, end + 1))
  } catch {
    return null
  }
  const parsed = {}
  for (const side of ['dsh', 'kimi']) {
    const item = raw?.[side]
    if (!item || typeof item !== 'object') continue
    let score = typeof item.score === 'number' ? item.score : Number(item.score)
    if (!Number.isFinite(score)) continue
    if (score > 1 && score <= 100) score = score / 100
    const reasons = Array.isArray(item.reasons)
      ? item.reasons.map(reason => String(reason ?? '').trim()).filter(Boolean)
      : []
    parsed[side] = { score: clamp(score, 0, 1, 0), reasons }
  }
  return Object.keys(parsed).length ? parsed : null
}

/**
 * 对两侧评分：先跑启发式兜底；judgeLane 可用时再调一次评审模型覆盖分数。
 * 任何异常都被吞掉，保证返回 Judgment[]。
 */
export async function judgePair(ctx = {}) {
  const subtask = ctx?.subtask && typeof ctx.subtask === 'object' ? ctx.subtask : {}
  const results = toResultList(ctx?.results)
  const config = ctx?.config && typeof ctx.config === 'object' ? ctx.config : {}
  const judgeLane = ctx?.judgeLane ?? null

  let judgments
  try {
    judgments = heuristicJudgments({ subtask, results, config })
  } catch {
    return []
  }
  if (!judgeLane || !judgments.length) return judgments

  try {
    const payload = buildJudgePrompt({ subtask, results, config })
    let reply
    if (typeof judgeLane === 'function') {
      reply = await judgeLane({ ...payload, temperature: 0.1, maxTokens: 1200, meta: { subtaskId: subtask.id, purpose: 'judge' } })
    } else if (typeof judgeLane.complete === 'function') {
      reply = await judgeLane.complete({ ...payload, temperature: 0.1, maxTokens: 1200, meta: { subtaskId: subtask.id, purpose: 'judge' } })
    } else {
      return judgments
    }
    const text = typeof reply === 'string' ? reply : String(reply?.text ?? reply?.content ?? '')
    const parsed = parseJudgeJSON(text)
    if (!parsed) {
      for (const judgment of judgments) judgment.reasons.push('评审模型返回无法解析，已沿用启发式评分。')
      return judgments
    }
    const influence = clamp(config?.fusion?.capabilityInfluence, 0, 1, DEFAULT_INFLUENCE)
    for (const judgment of judgments) {
      const scored = parsed[judgment.side]
      if (!scored) continue
      judgment.score = round3(scored.score)
      judgment.finalScore = round3(finalScoreOf(scored.score, judgment.weight, influence))
      const modelReasons = scored.reasons.length
        ? scored.reasons.map(reason => '评审模型：' + reason)
        : []
      judgment.reasons = modelReasons.concat(judgment.reasons.slice(0, 2))
    }
    return judgments
  } catch (error) {
    for (const judgment of judgments) {
      judgment.reasons.push('评审模型调用失败（' + String(error?.message ?? '未知错误') + '），已沿用启发式评分。')
    }
    return judgments
  }
}
