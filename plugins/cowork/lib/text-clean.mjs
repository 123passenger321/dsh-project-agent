
/** 模型正文清洗：去掉显式思考块、规划噪声与整段重复，不改变正常多节文档。 */

const THINKING_BLOCK_RE = /<(think|thinking|analysis|reasoning)\b[^>]*>[\s\S]*?<\/\1\s*>/gi
const STRONG_PLANNING_RE = /我们需要回答用户|所以本步|需要控制篇幅|回答要适中[，,]?可以这样|确保不写最终|让我们先|我需要先分析|\bWe need (?:produce|answer|write|synthesize)\b|\bNeed start with\b|\bLet's craft(?: the)? final\b|\bNeed final answer only\b|\bThis is ~\d+/i
const DELIBERATION_OPEN_RE = /^(?:we need|need (?:to )?(?:produce|answer|write|synthesize|start)|let's |let me |i'll |i will |okay[,.]|first[,.]|now[,.]|hmm[,.]?|wait[,.]|so (?:the|we)|this is ~|the user (?:wants|asked)|output only)/i
const DELIBERATION_META_RE = /\b(final answer|final markdown|output format|only output|no extra|sub-?tasks?|synthesi[sz]e|word count|approximately \d+ ?(?:characters|words|字)|markdown only|we need to)\b/i
const CJK_RE = /[\u3400-\u9fff]/

/**
 * 去掉泄漏进正文的英文思考段（"We need produce final Markdown only / Need synthesize sub-tasks …"）。
 * 只删同时满足：无中文字符 + 以思维开场词开头 + 含元指令词 + 段落不超过 2000 字。
 * 含中文或普通技术叙述的段落一律保留，避免误删正文。
 */
export function stripDeliberationParagraphs(value) {
  const blocks = String(value ?? '').split(/\n{2,}/)
  const kept = blocks.filter((block) => {
    const body = block.trim()
    if (!body) return true
    if (CJK_RE.test(body)) return true
    if (body.length > 2000) return true
    if (!DELIBERATION_OPEN_RE.test(body)) return true
    return !DELIBERATION_META_RE.test(body)
  })
  return kept.join('\n\n').trim()
}

const HEADING_RE = /^#{1,6}[ \t]+\S.*$/gm

function normalizedBlock(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s#>*_`|~\[\]()【】《》「」"'"'']/g, '')
    .trim()
}

/** 去除完全重复的整份文本（2～4 份），再按段落去重。 */
export function dedupeModelText(value) {
  let text = String(value ?? '').replace(/\r\n?/g, '\n').trim()
  if (!text) return ''

  for (const parts of [4, 3, 2]) {
    if (text.length % parts !== 0) continue
    const size = text.length / parts
    const first = text.slice(0, size)
    let repeated = true
    for (let index = 1; index < parts; index += 1) {
      if (text.slice(index * size, (index + 1) * size) !== first) {
        repeated = false
        break
      }
    }
    if (repeated && normalizedBlock(first).length >= 8) {
      text = first.trim()
      break
    }
  }

  // 同一首标题把整份答案重复 2～4 次时，即使空白略有差异也只保留第一份。
  const firstHeading = text.split('\n', 1)[0].trim()
  if (/^#{1,6}[ \t]+\S/.test(firstHeading)) {
    const positions = []
    let cursor = text.indexOf(firstHeading)
    while (cursor >= 0) {
      if (cursor === 0 || text[cursor - 1] === '\n') positions.push(cursor)
      cursor = text.indexOf(firstHeading, cursor + firstHeading.length)
    }
    if (positions.length >= 2 && positions.length <= 4) {
      const sections = positions.map((position, index) =>
        text.slice(position, positions[index + 1] ?? text.length).trim())
      const firstKey = normalizedBlock(sections[0])
      if (firstKey.length >= 24 && sections.every(section => normalizedBlock(section) === firstKey)) {
        return sections[0]
      }
    }
  }

  const blocks = text.split(/\n\s*\n/)
  const seen = new Set()
  const kept = []
  for (const block of blocks) {
    const body = block.trim()
    if (!body) continue
    const key = normalizedBlock(body)
    // 标题可能同名但内容不同，不作为独立重复段落处理。
    if (key.length >= 20 && !/^#{1,6}\s+\S+$/.test(body)) {
      if (seen.has(key)) continue
      seen.add(key)
    }
    kept.push(body)
  }
  return kept.join('\n\n').trim()
}

/**
 * 清洗宿主模型正文。
 * 只有检测到强规划噪声时才寻找“规划 → 正文”的边界；普通技术文档不会被截尾。
 */
export function cleanModelText(value) {
  let text = String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(THINKING_BLOCK_RE, '')
    // 有些宿主把“好。# 标题”或“only.# Title”粘在同一行，先恢复标题边界。
    .replace(/([。！？!?.\.])(#{1,6}[ \t]+\S)/g, '$1\n$2')
    .trim()
  text = stripDeliberationParagraphs(text)
  if (!text) return ''

  if (STRONG_PLANNING_RE.test(text)) {
    const headings = []
    HEADING_RE.lastIndex = 0
    let match
    while ((match = HEADING_RE.exec(text)) !== null) {
      headings.push({ index: match.index, text: match[0] })
    }
    for (const heading of headings) {
      const before = text.slice(0, heading.index)
      const answer = text.slice(heading.index).trim()
      if (!STRONG_PLANNING_RE.test(before)) continue
      if (STRONG_PLANNING_RE.test(answer)) continue
      if (normalizedBlock(answer).length < 24) continue
      // 规划阶段的伪答案通常用 ...／… 占位，不能当成正式成品。
      const firstBody = answer.split(/\n\s*\n/).slice(0, 3).join('\n')
      if (/(?:^|\n)\s*(?:\.\.\.|…)\s*(?:\n|$)/.test(firstBody)) continue
      return dedupeModelText(answer)
    }
  }
  return dedupeModelText(text)
}
