/**
 * 上下文蒸馏层：发挥 DSH 侧的中文长文阅读能力，把长材料压成高信号中文简报，
 * 再发给另一侧（默认 Kimi），降低上下文与 token 成本、提高命中率。
 * 纯函数、确定性、零第三方依赖；不读文件、不发网络请求、不打印日志。
 */
import { clamp, bodyChars } from './types.mjs'

const DEFAULT_BUDGET_CHARS = 4000
const DEFAULT_THRESHOLD_CHARS = 6000
/** 代码围栏字符（避免源码里出现反引号）。 */
const FENCE = String.fromCharCode(96, 96, 96)
const MAX_FACT_ITEMS = 12
const MAX_CONSTRAINT_ITEMS = 8
const MAX_ANCHOR_ITEMS = 5
const MAX_MATERIAL_ITEMS = 40
const MAX_KEYWORDS = 30

/** 命中即视为「硬性约束」的词。 */
const CONSTRAINT_RE = /必须|禁止|不得|至少|最多|严禁|只能|不能|务必|优先|超时|预算|格式|上限|下限|限制|要求|注意|风险/
/** 命中即视为「值得引用」的词。 */
const QUOTE_TRIGGER_RE = /必须|不得|务必|需要|注意|风险/
/** 带单位 / 百分号 / 时间 / 金额的数字片段。 */
const NUMBER_RE = /(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)\s*(%|％|ms|毫秒|秒|分钟|小时|天|年|月|周|万|亿|千|倍|元|块|美元|人|次|条|个|页|字|token|tokens|KB|MB|GB|TB|kg|km|g|℃|度)/gi

/** 关键词去停用：中文二元组与短词。 */
const CN_STOP = new Set([
  '总任', '任务', '本步', '步目', '目标', '前置', '置产', '产出', '出要', '要求', '简体', '体中', '中文',
  '格式', '内容', '使用', '进行', '以及', '并且', '需要', '我们', '可以', '通过', '基于', '不要', '一个',
  '这些', '如何', '什么', '按照', '以下', '上述', '上面', '下面', '没有', '如果', '说明', '直接', '必须',
  '应该', '尽量', '可能', '输出', '给出', '提供', '包含', '结构', '组织', '清晰', '篇幅', '重要', '匹配',
  '罗列', '思考', '过程', '信息', '不足', '明确', '写出', '假设', '确认', '补充', '描述', '背景', '用户',
  '完成', '聚焦', '重复', '其它', '步骤', '开始', '依赖', '即可', '便于', '进入', '终稿', '层级', '请',
  '给定', '文字', '一句', '时请', '注意', '风险', '优先', '预算', '超时', '限制', '要求', '格式', '产出',
  '本步', '任务', '中文', '同时', '然后', '其中', '对于', '关于', '需要', '进行', '按照', '根据', '围绕',
])
/** 关键词去停用：英文词。 */
const EN_STOP = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'your', 'you', 'are', 'was', 'were', 'will',
  'can', 'should', 'would', 'must', 'not', 'use', 'using', 'or', 'of', 'to', 'in', 'on', 'at', 'by', 'is',
  'it', 'as', 'be', 'do', 'does', 'did', 'has', 'have', 'had', 'markdown', 'json', 'previous', 'please',
  'write', 'output', 'content', 'result', 'task', 'step', 'note', 'notes',
])

/** 是否 CJK 字符（含扩展区）。 */
function isCjkCode(code) {
  return (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0x20000 && code <= 0x2fa1f)
}

/** 按码点计字数。 */
function charCountOf(text) {
  return Array.from(String(text ?? '')).length
}

/** 按码点截取。 */
function sliceChars(text, limit) {
  const chars = Array.from(String(text ?? ''))
  const max = Math.max(0, Math.floor(limit))
  return chars.length <= max ? chars.join('') : chars.slice(0, max).join('')
}

/** 硬上限截断：只截断不补齐。 */
function hardLimit(text, limit) {
  const source = String(text ?? '')
  const max = Math.max(0, Math.floor(limit))
  return charCountOf(source) <= max ? source : sliceChars(source, max)
}

/** 截断并加省略号，常用于条目。 */
function truncateText(text, limit) {
  const source = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (charCountOf(source) <= limit) return source
  return sliceChars(source, Math.max(1, limit - 1)) + '…'
}

/** 归一化键：去掉空白、Markdown 符号与标点，用于去重。 */
function normalizeKey(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s#>*_|`~\[\]()【】《》「」""''，,。.；;：:！!？?、\-]/g, '')
    .slice(0, 400)
}

/** 中文友好的字符二元组集合。 */
function bigramSet(text) {
  const normalized = String(text ?? '').toLowerCase().replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '').slice(0, 400)
  const set = new Set()
  if (!normalized) return set
  if (normalized.length <= 2) {
    set.add(normalized)
    return set
  }
  for (let i = 0; i + 1 < normalized.length; i++) set.add(normalized.slice(i, i + 2))
  return set
}

/** 两条文本的二元组 Jaccard 相似度。 */
function unitSimilarity(a, b) {
  const setA = bigramSet(a)
  const setB = bigramSet(b)
  if (!setA.size && !setB.size) return 1
  if (!setA.size || !setB.size) return 0
  let intersection = 0
  for (const gram of setA) if (setB.has(gram)) intersection += 1
  const union = setA.size + setB.size - intersection
  return union > 0 ? intersection / union : 0
}

/** 粗估 token：CJK 字符按 1/1.6，其余按 1/4，向上取整。 */
export function estimateTokens(text) {
  const source = String(text ?? '')
  if (!source) return 0
  let cjk = 0
  let total = 0
  for (const char of source) {
    total += 1
    const code = char.codePointAt(0) ?? 0
    if (isCjkCode(code)) cjk += 1
  }
  return Math.ceil(cjk / 1.6 + (total - cjk) / 4)
}

/** 按句末标点切句（保留标点），换行不参与句子切分。 */
function splitSentences(text) {
  const source = String(text ?? '').replace(/\r\n?/g, '\n')
  const out = []
  const matches = source.match(/[^。！？；\n]+[。！？；]?/g) || []
  for (const piece of matches) {
    const trimmed = piece.trim()
    if (trimmed) out.push(trimmed)
  }
  return out
}

/** 抽取句子级信号用的正文：去掉标题行与表格行，避免标题污染约束原句。 */
function proseTextOf(raw) {
  const source = String(raw ?? '').replace(/\r\n?/g, '\n')
  const kept = []
  for (const line of source.split('\n')) {
    const text = line.trim()
    if (!text) continue
    if (/^#{1,6}\s+/.test(text)) continue
    if (/^\s*\|.*\|\s*$/.test(text)) continue
    kept.push(text)
  }
  return kept.join(' ')
}

/** 是否是有信息量的语义单元。 */
function isMeaningfulUnit(unit) {
  const text = String(unit ?? '').trim()
  if (!text) return false
  if (bodyChars(text) < 2) return false
  return /[\u4e00-\u9fa5A-Za-z0-9]/.test(text)
}

/** 把一「段」拆成语义单元：标题 / 表格行 / 列表项各自成块，其余按句切分。 */
function pushParagraphUnits(lines, units) {
  let buffer = []
  const flushBuffer = () => {
    const text = buffer.join(' ').trim()
    buffer = []
    if (!text) return
    for (const sentence of splitSentences(text)) {
      const trimmed = sentence.trim()
      if (trimmed) units.push(trimmed)
    }
  }
  for (const rawLine of lines) {
    const line = String(rawLine ?? '').trim()
    if (!line) continue
    const isTableRow = /^\s*\|.*\|\s*$/.test(line)
    const isHeading = /^#{1,6}\s+/.test(line)
    const isListItem = /^(?:[-*+]|\d{1,2}[.、)）])\s+/.test(line)
    if (isTableRow || isHeading || isListItem) {
      flushBuffer()
      units.push(line)
    } else {
      buffer.push(line)
    }
  }
  flushBuffer()
}

/** 去掉空白单元与重复单元（精确重复全局去重，相邻近似重复按相似度去重）。 */
function dedupeUnits(units) {
  const out = []
  const seen = new Set()
  for (const unit of units) {
    const key = normalizeKey(unit)
    if (!key) continue
    if (seen.has(key)) continue
    const previous = out[out.length - 1]
    if (previous && unitSimilarity(previous, unit) >= 0.85) continue
    seen.add(key)
    out.push(unit)
  }
  return out
}

/**
 * 切成「语义单元」：按空行分段、中文句末标点切句；
 * 代码块与表格行整体保留；去掉纯空白与重复单元。
 */
export function splitUnits(text) {
  const source = String(text ?? '').replace(/\r\n?/g, '\n')
  if (!source.trim()) return []
  const units = []
  let codeLines = null
  let proseLines = []
  const flushProse = () => {
    if (!proseLines.length) return
    const paragraphs = []
    let current = []
    for (const line of proseLines) {
      if (!line.trim()) {
        if (current.length) {
          paragraphs.push(current)
          current = []
        }
        continue
      }
      current.push(line)
    }
    if (current.length) paragraphs.push(current)
    proseLines = []
    for (const paragraph of paragraphs) pushParagraphUnits(paragraph, units)
  }
  for (const line of source.split('\n')) {
    if (codeLines) {
      codeLines.push(line)
      if (line.trimStart().startsWith(FENCE)) {
        units.push(codeLines.join('\n').trim())
        codeLines = null
      }
      continue
    }
    if (line.trimStart().startsWith(FENCE)) {
      flushProse()
      codeLines = [line]
      continue
    }
    proseLines.push(line)
  }
  if (codeLines) units.push(codeLines.join('\n').trim())
  flushProse()
  return dedupeUnits(units.filter(isMeaningfulUnit))
}

/** 去重并追加，返回是否追加成功。 */
function pushUniqueItem(items, usedKeys, text, maxLength) {
  const value = truncateText(text, maxLength)
  const key = normalizeKey(value)
  if (!key) return false
  if (usedKeys.has(key)) return false
  usedKeys.add(key)
  items.push(value)
  return true
}

/** 从文本中抽取名词类英文标识（含 _ - . / 的标识符、全大写、驼峰、行内代码）。 */
function extractNames(raw) {
  const names = []
  const seen = new Set()
  const push = (value) => {
    const text = String(value ?? '').trim()
    if (text.length < 2) return
    const key = text.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    names.push(text)
  }
  const bt = FENCE.charAt(0)
  const inlineRe = new RegExp(bt + '([^' + bt + '\\n]{2,60})' + bt, 'g')
  let inline = inlineRe.exec(String(raw ?? ''))
  while (inline) {
    push(inline[1])
    inline = inlineRe.exec(String(raw ?? ''))
  }
  const tokens = String(raw ?? '').match(/[A-Za-z][A-Za-z0-9_.\-/]{1,60}/g) || []
  for (const token of tokens) {
    const cleaned = token.replace(/[.,;:]+$/, '')
    const hasSeparator = /[_.\-/]/.test(cleaned)
    const isAllCaps = /^[A-Z0-9_]+$/.test(cleaned) && cleaned.length >= 2
    const isCamel = /[a-z][A-Z]/.test(cleaned)
    if (!hasSeparator && !isAllCaps && !isCamel) continue
    push(cleaned)
    if (names.length >= 30) break
  }
  return names
}

/** 从子任务标题与提示词里抽关键词：中文 2-4 字词 + 英文词，去停用词。 */
function extractKeywords(subtask) {
  const sources = [String(subtask?.title ?? ''), String(subtask?.prompt ?? '')]
  const out = []
  const seen = new Set()
  const push = (word) => {
    if (!word || seen.has(word)) return
    seen.add(word)
    out.push(word)
  }
  for (const source of sources) {
    const english = String(source).match(/[A-Za-z][A-Za-z0-9_+#.-]{2,}/g) || []
    for (const word of english) {
      const lower = word.toLowerCase()
      if (!EN_STOP.has(lower)) push(lower)
    }
    const segments = String(source).split(/[^\u4e00-\u9fa5]+/).filter(Boolean)
    for (const segment of segments) {
      if (segment.length >= 2 && segment.length <= 4) {
        if (!CN_STOP.has(segment)) push(segment)
        continue
      }
      if (segment.length > 4 && !CN_STOP.has(segment)) {
        for (let i = 0; i + 2 <= segment.length; i++) {
          const gram = segment.slice(i, i + 2)
          if (!CN_STOP.has(gram)) push(gram)
        }
      }
    }
    if (out.length >= MAX_KEYWORDS) break
  }
  return out.slice(0, MAX_KEYWORDS)
}

/**
 * 抽取结构化信号：
 * numbers（带单位数字）、quotes（书引号短语或含约束词的句子）、headings（标题/编号小节）、
 * constraints（硬性约束原句）、names（标识符/路径/命令）、keywords（来自子任务的关键词）。
 */
export function extractSignals(input = {}) {
  const raw = String(input?.raw ?? '')
  const subtask = input?.subtask && typeof input.subtask === 'object' ? input.subtask : {}
  const numbers = []
  const numberKeys = new Set()
  const numberRe = new RegExp(NUMBER_RE.source, 'gi')
  let numberMatch = numberRe.exec(raw)
  while (numberMatch) {
    const text = String(numberMatch[0]).replace(/\s+/g, '')
    const key = normalizeKey(text)
    if (key && !numberKeys.has(key)) {
      numberKeys.add(key)
      numbers.push(text)
    }
    numberMatch = numberRe.exec(raw)
  }

  const sentences = splitSentences(proseTextOf(raw))
  const constraints = []
  const constraintKeys = new Set()
  for (const sentence of sentences) {
    if (!CONSTRAINT_RE.test(sentence)) continue
    if (pushUniqueItem(constraints, constraintKeys, sentence, 160)) {
      if (constraints.length >= 50) break
    }
  }

  const quotes = []
  const quoteKeys = new Set()
  const quoteRe = /[「『“"《〈]([^」』”"》〉\n]{2,80})[」』”"》〉]/g
  let quoteMatch = quoteRe.exec(raw)
  while (quoteMatch) {
    pushUniqueItem(quotes, quoteKeys, quoteMatch[0], 120)
    quoteMatch = quoteRe.exec(raw)
  }
  for (const sentence of sentences) {
    if (!QUOTE_TRIGGER_RE.test(sentence)) continue
    pushUniqueItem(quotes, quoteKeys, sentence, 160)
    if (quotes.length >= 40) break
  }

  const headings = []
  const headingKeys = new Set()
  for (const match of raw.match(/^#{1,6}\s+.+$/gm) || []) {
    pushUniqueItem(headings, headingKeys, match.trim(), 80)
    if (headings.length >= 12) break
  }
  for (const line of raw.split('\n')) {
    const text = line.trim()
    if (!text) continue
    const isNumberedSection = /^第[一二三四五六七八九十百]+[章节部分]/.test(text) ||
      /^[一二三四五六七八九十]+[、.．]/.test(text) ||
      /^\d+(?:\.\d+)*[.、．)）]\s*\S/.test(text)
    if (!isNumberedSection) continue
    pushUniqueItem(headings, headingKeys, text, 80)
    if (headings.length >= 20) break
  }

  return {
    numbers: numbers.slice(0, 40),
    quotes: quotes.slice(0, 40),
    headings: headings.slice(0, 20),
    constraints: constraints.slice(0, 50),
    names: extractNames(raw),
    keywords: extractKeywords(subtask),
  }
}

/** 关键词覆盖率：命中比例（子串命中，中文按字），无关键词返回 1。 */
export function measureCoverage(text, subtask = {}) {
  const keywords = extractKeywords(subtask)
  if (!keywords.length) return 1
  const haystack = String(text ?? '').toLowerCase()
  if (!haystack) return 0
  let hit = 0
  for (const word of keywords) {
    if (haystack.includes(String(word).toLowerCase())) hit += 1
  }
  return Math.round((hit / keywords.length) * 1000) / 1000
}

/** 解析压缩预算：budgetChars 可以是数字或 { dsh, kimi }，非正值回落默认 4000。 */
function resolveBudgetChars(config, side) {
  const block = config?.context?.budgetChars
  let value = null
  if (Number.isFinite(block)) value = block
  else if (block && typeof block === 'object') {
    if (Number.isFinite(block[side])) value = block[side]
    else if (Number.isFinite(block.kimi)) value = block.kimi
    else if (Number.isFinite(block.dsh)) value = block.dsh
  }
  if (!Number.isFinite(value) || value <= 0) value = DEFAULT_BUDGET_CHARS
  return Math.max(200, Math.min(200000, Math.floor(value)))
}

/** 解析需要压缩的侧别（默认 kimi）。 */
function resolveSide(config, side) {
  const explicit = String(side ?? config?.context?.side ?? '').trim()
  return explicit === 'dsh' || explicit === 'kimi' ? explicit : 'kimi'
}

/** 透传阈值（字符数）。 */
function resolveThresholdChars(config) {
  return clamp(config?.context?.thresholdChars, 0, 1000000, DEFAULT_THRESHOLD_CHARS)
}

/** 从子任务里提取「一句要求」。 */
function goalLineOf(subtask) {
  const title = String(subtask?.title ?? '').trim()
  const prompt = String(subtask?.prompt ?? '')
  const lines = prompt.split(/\r?\n/)
  let goal = ''
  for (let i = 0; i < lines.length; i++) {
    const index = lines[i].indexOf('【本步目标】')
    if (index < 0) continue
    const inline = lines[i].slice(index + '【本步目标】'.length).trim()
    if (inline) {
      goal = inline
      break
    }
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j].trim()
      if (next) {
        goal = next
        break
      }
    }
    break
  }
  if (!goal) {
    goal = lines.map(line => line.trim()).find(line => line && !line.startsWith('【') && !line.startsWith('{{')) || ''
  }
  goal = goal.replace(/^第\s*\d+\s*\/\s*\d+\s*步[：:]\s*/, '').trim()
  if (title && goal.startsWith(title)) {
    goal = goal.slice(title.length).replace(/^[：:（(\s]+/, '').replace(/）$/, '').trim()
  }
  if (!goal) goal = '围绕本步任务输出可直接使用的结论与要点'
  return truncateText(goal, 100)
}

/** 关键词命中数（用于材料单元排序）。 */
function keywordScore(text, keywords) {
  if (!keywords.length) return 0
  const haystack = String(text ?? '').toLowerCase()
  let score = 0
  for (const word of keywords) {
    if (word && haystack.includes(word)) score += 1
  }
  return score
}

/** 组装 stats（字符/token/节省/覆盖/单元数/模式）。 */
function buildStats({ rawText, promptText, subtask, mode, unitsKept }) {
  const inChars = charCountOf(rawText)
  const outChars = charCountOf(promptText)
  const inTokens = estimateTokens(rawText)
  const outTokens = estimateTokens(promptText)
  const savedChars = Math.max(0, inChars - outChars)
  return {
    inChars,
    outChars,
    inTokens,
    outTokens,
    savedChars,
    savedRatio: inChars > 0 ? Math.round((savedChars / inChars) * 1000) / 1000 : 0,
    coverage: measureCoverage(promptText, subtask),
    unitsKept: Number.isFinite(unitsKept) ? unitsKept : 0,
    mode,
  }
}

/**
 * 启发式蒸馏：把 raw 压到预算内，输出固定结构的 Markdown 简报。
 * 预算内优先保留约束与数字，材料单元按关键词相关度排序后填充。
 */
export function distillHeuristic(input = {}) {
  const raw = String(input?.raw ?? '')
  const subtask = input?.subtask && typeof input.subtask === 'object' ? input.subtask : {}
  const config = input?.config && typeof input.config === 'object' ? input.config : {}
  const side = resolveSide(config, input?.side)
  const budgetChars = resolveBudgetChars(config, side)
  const signals = extractSignals({ raw, subtask })
  const units = splitUnits(raw)

  const header = '## 任务目标\n' +
    (String(subtask.title ?? '').trim() || '完成本步任务') + '：' + goalLineOf(subtask)

  const usedKeys = new Set()
  const constraintItems = []
  for (const item of signals.constraints) {
    if (constraintItems.length >= MAX_CONSTRAINT_ITEMS) break
    pushUniqueItem(constraintItems, usedKeys, item, 120)
  }
  const factItems = []
  for (const item of signals.numbers) {
    if (factItems.length >= MAX_FACT_ITEMS) break
    pushUniqueItem(factItems, usedKeys, item, 120)
  }
  for (const item of signals.quotes) {
    if (factItems.length >= MAX_FACT_ITEMS) break
    pushUniqueItem(factItems, usedKeys, item, 120)
  }

  const keywords = signals.keywords
  const scored = units.map((unit, index) => ({ unit, index, score: keywordScore(unit, keywords) }))
  scored.sort((left, right) => (right.score - left.score) || (left.index - right.index))
  const materialCandidates = []
  for (const entry of scored) {
    if (materialCandidates.length >= MAX_MATERIAL_ITEMS) break
    if (/^#{1,6}\s+/.test(entry.unit)) continue
    if (materialCandidates.some(picked => unitSimilarity(picked, entry.unit) >= 0.9)) continue
    materialCandidates.push(entry.unit)
  }

  let constraintLines = constraintItems.map(item => '- ' + item)
  let factLines = factItems.map(item => '- ' + item)
  let materialLines = materialCandidates.map(item => '- ' + truncateText(item, 120))
  const anchorPool = []
  for (const unit of materialCandidates) {
    if (anchorPool.length >= MAX_ANCHOR_ITEMS) break
    const anchorKey = normalizeKey(truncateText(unit, 60))
    if (usedKeys.has(anchorKey)) continue
    anchorPool.push(unit)
  }
  if (anchorPool.length < 3) {
    for (const unit of materialCandidates) {
      if (anchorPool.length >= MAX_ANCHOR_ITEMS) break
      if (!anchorPool.includes(unit)) anchorPool.push(unit)
    }
  }
  let anchorLines = anchorPool.map(item => '- 「' + truncateText(item, 60) + '」')

  const assemble = () => [
    header,
    '',
    '## 必守约束',
    ...(constraintLines.length ? constraintLines : ['- （未识别到显式约束）']),
    '',
    '## 关键事实与数字',
    ...(factLines.length ? factLines : ['- （未识别到关键数字）']),
    '',
    '## 材料要点',
    ...(materialLines.length ? materialLines : ['- （无可用材料要点）']),
    '',
    '## 原始引用锚点',
    ...(anchorLines.length ? anchorLines : ['- （无可用引用）']),
  ].join('\n')

  // 超出预算时按优先级回退：先砍材料，再砍锚点，最后砍数字与约束
  let guard = 0
  while (charCountOf(assemble()) > budgetChars && guard < 500) {
    guard += 1
    if (materialLines.length) {
      materialLines = materialLines.slice(0, -1)
      continue
    }
    if (anchorLines.length) {
      anchorLines = anchorLines.slice(0, -1)
      continue
    }
    if (factLines.length) {
      factLines = factLines.slice(0, -1)
      continue
    }
    if (constraintLines.length) {
      constraintLines = constraintLines.slice(0, -1)
      continue
    }
    break
  }
  const prompt = hardLimit(assemble(), budgetChars)
  const stats = buildStats({
    rawText: raw,
    promptText: prompt,
    subtask,
    mode: 'heuristic',
    unitsKept: materialLines.length,
  })
  return { prompt, stats }
}

/** 让 DSH 侧模型做压缩的提示词：只输出固定结构的中文 Markdown 简报。 */
export function buildPrepPrompt(input = {}) {
  const raw = String(input?.raw ?? '')
  const subtask = input?.subtask && typeof input.subtask === 'object' ? input.subtask : {}
  const config = input?.config && typeof input.config === 'object' ? input.config : {}
  const side = resolveSide(config, input?.side)
  const budgetChars = resolveBudgetChars(config, side)
  const title = String(subtask.title ?? '').trim() || '完成本步任务'
  const goal = goalLineOf(subtask)
  const system = [
    '你是 DSH 侧的长文阅读与压缩专家，擅长中文长上下文。',
    '任务：把用户给出的长材料压成一份高信号中文简报，供另一侧模型（Kimi）直接使用。',
    '硬性要求：',
    '1. 只从材料中抽取，绝对不得编造；保留关键数字、单位、时间、金额与专有名词。',
    '2. 原文中的硬性约束必须原文引用，不要改写、不要概括。',
    '3. 严格按以下结构输出 Markdown：## 任务目标 / ## 必守约束 / ## 关键事实与数字 / ## 材料要点 / ## 原始引用锚点。',
    '4. 总长度不超过 ' + budgetChars + ' 个字符（含标题），超出会被截断。',
    '5. 只输出 Markdown 简报，不要解释，不要复述本提示词，不要加代码块包裹全文。',
  ].join('\n')
  const prompt = [
    '【本步目标】' + title + '：' + goal,
    '【压缩预算】发送总长不超过 ' + budgetChars + ' 字符。',
    '',
    '【原始材料】',
    raw,
  ].join('\n')
  return { system, prompt }
}

/** 调用注入的车道：支持函数与 Lane 对象两种形式。 */
async function callLane(lane, request) {
  if (!lane) return null
  if (typeof lane === 'function') return await lane(request)
  if (typeof lane.complete === 'function') return await lane.complete(request)
  return null
}

/**
 * 上下文蒸馏入口：小文本透传；配置允许且有 prepLane 时用 LLM 压缩；
 * 否则走启发式；任何异常都回退，绝不抛穿。输出永远不超过预算字符数。
 */
export async function distillContext(input = {}) {
  const raw = String(input?.raw ?? '')
  const subtask = input?.subtask && typeof input.subtask === 'object' ? input.subtask : {}
  const config = input?.config && typeof input.config === 'object' ? input.config : {}
  const prepLane = input?.prepLane ?? null
  const side = resolveSide(config, input?.side)
  const budgetChars = resolveBudgetChars(config, side)
  const thresholdChars = resolveThresholdChars(config)
  const inChars = charCountOf(raw)
  try {
    if (inChars < thresholdChars) {
      const prompt = hardLimit(raw, budgetChars)
      const stats = buildStats({ rawText: raw, promptText: prompt, subtask, mode: 'passthrough', unitsKept: 0 })
      return { prompt, stats, mode: 'passthrough' }
    }
    const configured = String(config?.context?.mode ?? 'auto')
    const canUseLane = Boolean(prepLane) && (configured === 'llm' || configured === 'auto')
    if (canUseLane) {
      try {
        const payload = buildPrepPrompt({ raw, subtask, config, side })
        const reply = await callLane(prepLane, {
          ...payload,
          temperature: 0.2,
          maxTokens: 2000,
          meta: { subtaskId: subtask.id, purpose: 'prep', side },
        })
        const text = typeof reply === 'string' ? reply : String(reply?.text ?? reply?.content ?? '')
        const trimmed = text.trim()
        if (trimmed) {
          const prompt = hardLimit(trimmed, budgetChars)
          const stats = buildStats({ rawText: raw, promptText: prompt, subtask, mode: 'llm', unitsKept: 0 })
          return { prompt, stats, mode: 'llm' }
        }
      } catch (error) {
        // 模型失败：落到启发式回退
      }
      const fallback = distillHeuristic({ raw, subtask, config, side })
      fallback.stats.mode = 'heuristic(fallback)'
      return { prompt: fallback.prompt, stats: fallback.stats, mode: 'heuristic(fallback)' }
    }
    const heuristic = distillHeuristic({ raw, subtask, config, side })
    return { prompt: heuristic.prompt, stats: heuristic.stats, mode: 'heuristic' }
  } catch (error) {
    const prompt = hardLimit(raw, budgetChars)
    const stats = buildStats({ rawText: raw, promptText: prompt, subtask, mode: 'heuristic(fallback)', unitsKept: 0 })
    return { prompt, stats, mode: 'heuristic(fallback)' }
  }
}
