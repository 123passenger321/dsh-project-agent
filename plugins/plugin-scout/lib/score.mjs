/**
 * score.mjs —— 候选插件评分（W2）。
 *
 * 对外契约（docs/CONTRACT.md §3.5）：
 *   export const WEIGHTS;
 *   export function scoreInspection(inspection, need, options = {}) → Score
 *   export function rankScored(list)          → 按 total 降序、同分按 relevance 降序
 *   export function verdictOf(total, opts)    → 'huge'|'useful'|'marginal'|'reject'
 *
 * 评分维度：relevance 35 + capability 25 + quality 20 + compatibility 10 + docs 10，
 * 再减去 penalty（最高 45）。isBundle===false 或体检失败直接 reject(total=0)。
 */
import { scoreTextMatch } from './needs.mjs'
import { checkCompatibility } from './resolve.mjs'

/** 各维度满分与惩罚上限。 */
export const WEIGHTS = Object.freeze({
  relevance: 35,
  capability: 25,
  quality: 20,
  compatibility: 10,
  docs: 10,
  maxPenalty: 45,
})

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
const round = (value) => Math.round(value)

/** 从 inspection / inspection.candidate / inspection.__candidate 里取字段（index.js 可能 enrich）。 */
function candidateField(inspection, key) {
  for (const source of [inspection, inspection?.candidate, inspection?.__candidate]) {
    if (!isObject(source)) continue
    const value = source[key]
    if (value !== undefined && value !== null) return value
  }
  return undefined
}

/** 描述文本的最大长度（支持 string 或 {zh,en} 对象）。 */
function descriptionLength(inspection) {
  let max = 0
  const consider = (value) => {
    if (typeof value === 'string') {
      max = Math.max(max, value.trim().length)
    } else if (isObject(value)) {
      for (const item of Object.values(value)) {
        if (typeof item === 'string') max = Math.max(max, item.trim().length)
      }
    }
  }
  consider(inspection?.pkg?.description)
  consider(candidateField(inspection, 'description'))
  consider(inspection?.description)
  return max
}

function licenseOf(inspection) {
  const value = inspection?.pkg?.license ?? candidateField(inspection, 'license')
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  if (isObject(value) && typeof value.type === 'string' && value.type.trim() !== '') return value.type.trim()
  return ''
}

function homepageOf(inspection) {
  for (const value of [
    candidateField(inspection, 'homepage'),
    candidateField(inspection, 'repositoryUrl'),
    candidateField(inspection, 'htmlUrl'),
  ]) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  const repository = inspection?.pkg?.repository
  if (typeof repository === 'string' && repository.trim() !== '') return repository.trim()
  if (isObject(repository) && typeof repository.url === 'string' && repository.url.trim() !== '') {
    return repository.url.trim()
  }
  return ''
}

function starsOf(inspection) {
  const stars = Number(candidateField(inspection, 'stars'))
  return Number.isFinite(stars) && stars > 0 ? stars : 0
}

function updatedAtOf(inspection) {
  const value = candidateField(inspection, 'updatedAt') ?? candidateField(inspection, 'pushedAt')
  return typeof value === 'string' ? value : ''
}

function keywordListOf(inspection) {
  const fromNeedless = [candidateField(inspection, 'keywords'), inspection?.pkg?.keywords]
  const list = []
  for (const value of fromNeedless) {
    if (!Array.isArray(value)) continue
    for (const item of value) if (typeof item === 'string' && item.trim() !== '') list.push(item.trim())
  }
  return list
}

function matchedKeywordCount(text, keywords) {
  if (typeof text !== 'string' || text === '' || !Array.isArray(keywords)) return 0
  const lowerText = text.toLowerCase()
  const seen = new Set()
  let count = 0
  for (const keyword of keywords) {
    if (typeof keyword !== 'string') continue
    const token = keyword.trim().toLowerCase()
    if (token.length < 2 || seen.has(token)) continue
    seen.add(token)
    if (lowerText.includes(token)) count += 1
  }
  return count
}

/** 拼出用于需求匹配的候选文本。 */
function buildMatchText(inspection) {
  const parts = []
  const push = (value) => {
    if (typeof value === 'string' && value.trim() !== '') parts.push(value.trim())
  }
  push(inspection?.id)
  push(inspection?.fullName)
  push(inspection?.pkg?.name)
  push(inspection?.pkg?.description)
  push(inspection?.category)
  for (const keyword of keywordListOf(inspection)) push(keyword)
  const labels = candidateField(inspection, 'labels')
  if (Array.isArray(labels)) for (const label of labels) push(label)
  const description = candidateField(inspection, 'description')
  if (typeof description === 'string') push(description)
  else if (isObject(description)) {
    push(description.zh)
    push(description.en)
  }
  for (const tool of Array.isArray(inspection?.declaredTools) ? inspection.declaredTools : []) push(tool)
  for (const tool of Array.isArray(inspection?.tools) ? inspection.tools : []) push(tool?.name)
  for (const file of Array.isArray(inspection?.patchFiles) ? inspection.patchFiles : []) {
    push(file?.path)
    for (const tool of Array.isArray(file?.tools) ? file.tools : []) push(tool)
  }
  return parts.join(' ')
}

/** 拼出 capability 关键词命中文本（工具名 + 描述）。 */
function buildCapabilityText(inspection) {
  const parts = []
  const push = (value) => {
    if (typeof value === 'string' && value.trim() !== '') parts.push(value.trim())
  }
  push(inspection?.pkg?.description)
  for (const tool of Array.isArray(inspection?.declaredTools) ? inspection.declaredTools : []) push(tool)
  for (const tool of Array.isArray(inspection?.tools) ? inspection.tools : []) {
    push(tool?.name)
    push(tool?.id)
  }
  const description = candidateField(inspection, 'description')
  if (typeof description === 'string') push(description)
  else if (isObject(description)) {
    push(description.zh)
    push(description.en)
  }
  return parts.join(' ')
}

/** 需求相关度：优先 needs.scoreTextMatch；不可用时退回 candidatePrematch。 */
function relevanceOf(inspection, need) {
  let fraction = null
  let tokens = []
  try {
    const match = scoreTextMatch(buildMatchText(inspection), isObject(need) ? need : {})
    if (match && Number.isFinite(Number(match.relevance))) {
      fraction = clamp(Number(match.relevance), 0, 1)
      if (Array.isArray(match.matched)) {
        tokens = match.matched
          .map((item) => (typeof item?.token === 'string' ? item.token : null))
          .filter(Boolean)
          .slice(0, 6)
      }
    }
  } catch {
    fraction = null
  }

  if (fraction === null || fraction === 0) {
    const fallback = [
      inspection?.candidatePrematch,
      inspection?.prematch?.relevance,
      inspection?.candidate?.prematch?.relevance,
      inspection?.__candidate?.prematch?.relevance,
    ].find((value) => Number.isFinite(Number(value)))
    if (fallback !== undefined) {
      const raw = Number(fallback)
      fraction = clamp(raw > 1 ? raw / WEIGHTS.relevance : raw, 0, 1)
    }
  }

  const relevance = round(clamp(fraction ?? 0, 0, 1) * WEIGHTS.relevance)
  return { relevance, tokens }
}

/**
 * 给一个体检后的候选打分。
 *
 * @param {object} inspection Inspection（§2）
 * @param {object} need Need（§2）
 * @param {{registeredToolNames?:string[], runtimeVersion?:string|null, config?:object, now?:number|(()=>number)}} [options]
 * @returns {object} Score（§2）
 */
export function scoreInspection(inspection, need, options = {}) {
  if (!isObject(inspection)) {
    throw new TypeError('scoreInspection(inspection): inspection 必须是对象')
  }
  const opts = isObject(options) ? options : {}
  const config = isObject(opts.config) ? opts.config : {}
  const registered = Array.isArray(opts.registeredToolNames)
    ? opts.registeredToolNames.filter((name) => typeof name === 'string' && name !== '')
    : []
  const registeredSet = new Set(registered)

  const declaredTools = Array.isArray(inspection.declaredTools)
    ? inspection.declaredTools.filter((name) => typeof name === 'string' && name !== '')
    : []
  const deltaTools = [...new Set(declaredTools.filter((name) => !registeredSet.has(name)))]

  const security = isObject(inspection.security) ? inspection.security : { level: 'ok', flags: [] }
  const flags = Array.isArray(security.flags) ? security.flags.filter(isObject) : []
  const riskFlags = flags.filter((flag) => flag.severity === 'risk')
  const risks = []
  const pushRisk = (text) => {
    if (typeof text === 'string' && text.trim() !== '' && !risks.includes(text.trim())) risks.push(text.trim())
  }

  // ---------------- relevance 0..35
  const { relevance, tokens } = relevanceOf(inspection, need)
  const matchDetail = tokens.length > 0 ? `命中 ${tokens.join(', ')}` : '未命中明确关键词'

  // ---------------- capability 0..25
  const baseCapability = deltaTools.length === 0 ? 0 : deltaTools.length === 1 ? 12 : deltaTools.length === 2 ? 18 : 25
  const keywordHits = matchedKeywordCount(buildCapabilityText(inspection), need?.keywords)
  const capability = deltaTools.length === 0 ? 0 : Math.min(WEIGHTS.capability, baseCapability + keywordHits)

  // ---------------- quality 0..20
  const stars = starsOf(inspection)
  const starPoints = stars > 0 ? Math.min(8, round((Math.log10(stars) / 5) * 8)) : 0
  const updatedAt = updatedAtOf(inspection)
  const nowMs =
    typeof opts.now === 'function'
      ? Number(opts.now())
      : Number.isFinite(opts.now)
        ? Number(opts.now)
        : Date.now()
  let updatedPoints = 0
  if (updatedAt !== '') {
    const parsed = Date.parse(updatedAt)
    if (Number.isFinite(parsed)) {
      const days = (nowMs - parsed) / 86_400_000
      if (days <= 30) updatedPoints = 5
      else if (days <= 180) updatedPoints = 3
      else if (days <= 365) updatedPoints = 1
    }
  }
  const licensePoints = licenseOf(inspection) !== '' ? 2 : 0
  const repoPoints = homepageOf(inspection) !== '' ? 2 : 0
  const toolPoints = declaredTools.length > 0 ? 3 : 0
  const quality = Math.min(WEIGHTS.quality, starPoints + updatedPoints + licensePoints + repoPoints + toolPoints)

  // ---------------- compatibility 0..10
  let compatibility = inspection.compatibility
  if (compatibility === undefined) compatibility = null
  if (
    compatibility === null &&
    typeof opts.runtimeVersion === 'string' &&
    opts.runtimeVersion !== '' &&
    isObject(inspection.pkg) &&
    typeof inspection.pkg.engines?.dsh === 'string'
  ) {
    const checked = checkCompatibility(inspection.pkg, opts.runtimeVersion)
    if (checked.reason !== 'unknown') {
      compatibility = { ok: checked.ok }
      if (typeof checked.reason === 'string') compatibility.reason = checked.reason
    }
  }
  let compatibilityScore
  if (compatibility === null) compatibilityScore = 5
  else if (compatibility && compatibility.ok === true) compatibilityScore = WEIGHTS.compatibility
  else compatibilityScore = 0
  if (compatibility && compatibility.ok === false) {
    pushRisk(compatibility.reason ?? '与当前运行时版本不兼容')
  }

  // ---------------- docs 0..10
  const descLength = descriptionLength(inspection)
  let docs = descLength >= 80 ? 6 : descLength >= 40 ? 4 : descLength >= 15 ? 2 : 0
  const labels = candidateField(inspection, 'labels')
  if (keywordListOf(inspection).length > 0 || (Array.isArray(labels) && labels.length > 0)) docs += 2
  const category = candidateField(inspection, 'category')
  if (typeof category === 'string' && category.trim() !== '') docs += 2
  docs = Math.min(WEIGHTS.docs, docs)

  // ---------------- penalty 0..45
  let penalty = security.level === 'risk' ? 30 : security.level === 'warn' ? 12 : 0
  penalty += Math.min(15, riskFlags.length * 5)
  penalty = Math.min(WEIGHTS.maxPenalty, penalty)
  for (const flag of flags) {
    if (flag.severity === 'risk' || flag.severity === 'warn') pushRisk(flag.text)
  }
  if (inspection.isBundle === false) {
    pushRisk('未声明 dsh.bundle.patch，不是 DSH 插件包')
  }
  if (inspection.ok === false) {
    pushRisk(`候选体检失败：${inspection.error?.message ?? inspection.error?.code ?? '未知原因'}`)
  }

  // ---------------- 汇总
  const sum = relevance + capability + quality + compatibilityScore + docs
  let total = round(clamp(sum - penalty, 0, 100))
  const minBoostScore = Number.isFinite(Number(config.minBoostScore)) ? Number(config.minBoostScore) : 80
  let isHuge =
    total >= minBoostScore && relevance >= 21 && deltaTools.length > 0 && security.level !== 'risk'
  let verdict = isHuge ? 'huge' : verdictOf(total, { deltaTools })

  // 不是 bundle / 体检失败：直接 reject，total=0。
  if (inspection.isBundle === false || inspection.ok === false) {
    total = 0
    isHuge = false
    verdict = 'reject'
  }

  const reasons = [
    { code: 'relevance', weight: relevance, text: `需求相关度 ${relevance}/${WEIGHTS.relevance}（${matchDetail}）` },
    {
      code: 'capability',
      weight: capability,
      text:
        deltaTools.length === 0
          ? `没有新增工具模块，capability 为 0（已注册 ${registered.length} 个）`
          : `新增 ${deltaTools.length} 个工具模块，关键词命中 ${keywordHits} 个，capability ${capability}/${WEIGHTS.capability}`,
    },
    {
      code: 'quality',
      weight: quality,
      text: `质量 ${quality}/${WEIGHTS.quality}（stars ${stars}、最近更新 ${updatedAt || '未知'}、license ${licenseOf(inspection) || '无'}、主页/仓库 ${repoPoints > 0 ? '有' : '无'}、bundle 工具 ${declaredTools.length}）`,
    },
    {
      code: 'compatibility',
      weight: compatibilityScore,
      text:
        compatibility === null
          ? `运行时兼容性未知（按 ${compatibilityScore}/10 计）`
          : compatibility.ok === true
            ? `运行时版本兼容（${compatibilityScore}/10）`
            : `运行时版本不兼容：${compatibility.reason ?? '未满足 engines.dsh'}`,
    },
    { code: 'docs', weight: docs, text: `文档信息 ${docs}/${WEIGHTS.docs}（描述 ${descLength} 字符）` },
  ]
  if (penalty > 0) {
    reasons.push({
      code: 'penalty',
      weight: -penalty,
      text: `安全/风险扣分 -${penalty}（安全级别 ${security.level}，risk 旗 ${riskFlags.length} 个）`,
    })
  }
  if (deltaTools.length === 0) {
    reasons.push({ code: 'delta-tools', weight: 0, text: '没有新增（未注册）的工具模块，不构成「极大提升」' })
  }

  return {
    ok: true,
    id: typeof inspection.id === 'string' ? inspection.id : '',
    total,
    relevance,
    capability,
    quality,
    compatibility: compatibilityScore,
    docs,
    penalty,
    reasons,
    verdict,
    isHuge,
    deltaTools,
    risks,
  }
}

/**
 * 按 total 降序排序（同分按 relevance 降序），返回新数组。
 * @param {object[]} list
 * @returns {object[]}
 */
export function rankScored(list) {
  if (!Array.isArray(list)) return []
  return [...list].sort((a, b) => {
    const totalDiff = (Number(b?.total) || 0) - (Number(a?.total) || 0)
    if (totalDiff !== 0) return totalDiff
    return (Number(b?.relevance) || 0) - (Number(a?.relevance) || 0)
  })
}

/**
 * 依据总分与是否新增工具给出结论。
 * @param {number} total 0..100
 * @param {{isHuge?:boolean, deltaTools?:string[], hasDeltaTools?:boolean, deltaToolsCount?:number}} [opts]
 * @returns {'huge'|'useful'|'marginal'|'reject'}
 */
export function verdictOf(total, opts = {}) {
  const options = isObject(opts) ? opts : {}
  const value = clamp(Number(total) || 0, 0, 100)
  if (options.isHuge === true) return 'huge'
  const deltaTools = options.deltaTools
  const hasDelta =
    (Array.isArray(deltaTools) && deltaTools.length > 0) ||
    options.hasDeltaTools === true ||
    (Number.isFinite(Number(options.deltaToolsCount)) && Number(options.deltaToolsCount) > 0)
  if (value >= 60 && hasDelta) return 'useful'
  if (value >= 40) return 'marginal'
  return 'reject'
}
