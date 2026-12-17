/**
 * 任务级路由（v0.3.3）：在拆计划之前判断「这一轮要不要 Kimi 上场」。
 *
 * 结论只有两种：`use`（照旧双模型）与 `skip`（只跑 DSH，判定记 `kimi-not-needed`）。
 * 目的不是削弱 Kimi，而是省掉「把长中文再传给 Kimi + 失败重试 + 自愈重跑」的循环：
 * Kimi 真正有优势的是「它自己能拿到材料」的长上下文中文任务；下面几类它拿不到额外信息：
 *
 *  1. 材料在本地文件 / 附件里（docx、pdf、xlsx……），交付物是短中文或字数受限的摘写：
 *     Kimi 车道没有 DSH 的工具权限，读不到原稿，只能读 DSH 的转述。
 *  2. 给定中文的「压缩 / 改写 / 摘成 N 字以内」：确定性字数约束，DSH 单侧更容易一次过，
 *     引擎侧还有 lib/output-constraints.mjs 收口。
 *  3. 长中文原文已经贴在任务里，交付物又很短：再传给 Kimi 只是重复搬运一遍长文。
 *
 * v0.3.3 再加入两层：
 *  - 任务重要度（assessTaskImportance）：模型训练 / 上线 / 评测 / 迁移 / 论文等关键任务判高；
 *    简单文案、缩写、表格、补丁类任务判低。
 *  - 权重占优（assessKimiDominance）：用 engine 实际的 sideWeights 公式算每个子任务谁占优；
 *    任务重要度低、且大部分子任务 DSH 占优时，不拉 Kimi；任务重要度高时，即使 DSH 占优也强制
 *    Kimi 双管齐下（forceKimi=true）。
 *
 * 另外：Kimi 最近几次尝试成功率过低时熔断（避免「修复 → 重跑 → 再失败」）；任务里明确
 * 「必须 Kimi」或调用方传 kimi:"on" 可以强制上场。
 */

import { clamp } from './types.mjs'
import { sideWeights } from './weights.mjs'

/** 中日韩汉字（判断是否中文任务用）。 */
const CJK_SOURCE = '[\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff]'
const CJK_RE = new RegExp(CJK_SOURCE, 'g')
const HAS_CJK = new RegExp(CJK_SOURCE)

/** 本地文件 / 附件 / 工作区材料。 */
const LOCAL_FILE_RE = /\.(?:docx?|pdf|xlsx?|pptx?|md|txt|csv|json)\b/i
const LOCAL_WORD_RE = /(?:本地文件|工作区|文件夹|源文件|附件\s*[0-9一二三四五六七八九十]*)/
const MATERIAL_HINT_RE = /(?:根据|参考|基于|按照|依据|读取?|打开|看)\s*[^\n。；]{0,24}(?:申请书|申报书|大创书|附件|汇总表|文档|材料|表格|文件|报告)/

/** 字数硬约束：不超过 / 以内 / 上限 / 压缩到 N 字。 */
const HARD_LIMIT_RE = /(?:不超过|不多于|至多|最多|控制在|压缩到|精简到|删到|缩短到|限制在?)\s*\d{1,5}\s*(?:个)?(?:字|字符)|(?:\d{1,5})\s*(?:个)?(?:字|字符)\s*(?:以内|以下|上限|封顶)|字数\s*(?:上限|要求|不超过|限制)/

/** 改写 / 压缩 / 提炼类动词。 */
const REWRITE_RE = /(?:压缩|精简|缩写|改写|提炼|概括|摘要|简介|润色|校对|节选|删减|缩短|裁到|压到|削到)/

/** 短交付物：N 字以内、N 栏、提纲、要点、清单、表格等。 */
const SHORT_OUTPUT_RE = /(?:\d{1,4})\s*(?:个)?(?:字|字符)\s*(?:以内|以下|内)|(?:\d{1,3}|[一二三四五六七八九十两])\s*(?:栏|个要点|个小节|条要点)|提纲|要点|清单|表格|标题|短文案|一句话/

/** 明确不要 / 必须要 Kimi。 */
const EXPLICIT_OFF_RE = /(?:不用|不要|无需|不需要|别|跳过|不调用|关闭|禁用)\s*(?:用|让|跑|调用|叫)?\s*(?:kimi|Kimi|KIMI)|(?:kimi|Kimi|KIMI)\s*(?:不用|不需要|别用)|只(?:用|跑|要)?\s*DSH|DSH\s*单侧|单侧(?:即可|就行)/
const EXPLICIT_ON_RE = /(?:必须|一定要|务必|需要|让)\s*(?:让\s*)?(?:kimi|Kimi|KIMI)(?:参与|上场|来写)?|(?:kimi|Kimi|KIMI)\s*(?:必须|参与|上场)/

/** v0.3.3：任务重要度信号。 */
const IMPORTANCE_HIGH_RE = /模型训练|训练平台|训练框架|微调|蒸馏|评测|上线|生产环境|量产|安全审计|合规审查|数据迁移|架构迁移|核心模块|不可逆|最终交付|答辩|论文|系统设计|全流程/g
const IMPORTANCE_EMPHASIS_RE = /(?:很|非常|特别|极其)?重要|关键|务必|严谨|不能出错|不许出错|最终版|正式版|认真对待|双管齐下/
const IMPORTANCE_LOW_RE = /润色|改写|扩写|缩写|压缩|精简|摘要|简介|短文案|标题|表格|排版|校对|格式|草稿|简单|随手|填空|字数/g
const LONG_DELIVERABLE_RE = /万字|长文|完整方案|详细设计|完整报告|系统设计|全流程/

export const ROUTING_VERSION = 'cowork-routing/v2'
export const KIMI_POLICIES = ['auto', 'always', 'never']
const IMPORTANCE_LABELS = { high: '高', medium: '中', low: '低' }

/** 内部：数字兜底。 */
function num(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/** 内部：中文字符数。 */
function cjkCount(text) {
  const matched = String(text == null ? '' : text).match(CJK_RE)
  return matched ? matched.length : 0
}

/** 内部：总字符数（按码点）。 */
function charCount(text) {
  return Array.from(String(text == null ? '' : text)).length
}

/** 内部：把 policy 归一成 auto / always / never。 */
export function normalizeKimiPolicy(value, fallback = 'auto') {
  const raw = String(value == null ? '' : value).trim().toLowerCase()
  if (raw === 'on' || raw === 'always' || raw === 'force' || raw === 'kimi') return 'always'
  if (raw === 'off' || raw === 'never' || raw === 'none' || raw === 'dsh') return 'never'
  if (raw === 'auto') return 'auto'
  return KIMI_POLICIES.includes(fallback) ? fallback : 'auto'
}

/**
 * 内部：Kimi 近期稳定性熔断。
 * 只统计「真的调用过 Kimi」的记录；策略性跳过（kimiAttempted=0）不计入，避免越跳过越熔断。
 */
function circuitOf(entries, routingConfig) {
  const opts = routingConfig && routingConfig.circuitBreaker ? routingConfig.circuitBreaker : {}
  if (opts.enabled === false) return null
  const window = clamp(opts.window, 1, 50, 6)
  const minAttempts = clamp(opts.minAttempts, 1, 50, 3)
  const minOkRate = clamp(opts.minOkRate, 0, 1, 0.34)
  const recent = (Array.isArray(entries) ? entries : []).slice(-window)
  let attempted = 0
  let ok = 0
  for (const entry of recent) {
    if (!entry || typeof entry !== 'object') continue
    attempted += Math.max(0, num(entry.kimiAttempted, 0))
    ok += Math.max(0, num(entry.kimiOk, 0))
  }
  if (attempted < minAttempts) return null
  const rate = ok / attempted
  if (rate >= minOkRate) return null
  return {
    attempted,
    ok,
    rate: Math.round(rate * 1000) / 1000,
    window,
    minOkRate,
  }
}

/** 内部：三位小数。 */
function round3(value) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : 0
}

/**
 * 任务重要度（0..1）。
 *
 * 目的：区分「简单文案 / 压缩 / 表格 / 单步补丁」与「模型训练、上线、评测、迁移、论文」这类
 * 关键工作。低重要度才允许在 DSH 占优时省掉 Kimi；高重要度会强制 Kimi 双管齐下。
 * 评分来自任务原文（关键信号、用户强调、轻量信号、字数约束）与计划规模（子任务数 / 权重）。
 *
 * @param {string} task
 * @param {{config?:object, plan?:object}} [options]
 * @returns {{score:number, level:'high'|'medium'|'low', label:string, reasons:string[], highThreshold:number, lowThreshold:number}}
 */
export function assessTaskImportance(task, options) {
  const opts = options && typeof options === 'object' ? options : {}
  const config = opts.config && typeof opts.config === 'object' ? opts.config : {}
  const importanceConfig = config.routing && config.routing.importance && typeof config.routing.importance === 'object'
    ? config.routing.importance
    : {}
  const highThreshold = clamp(importanceConfig.highThreshold, 0.3, 0.95, 0.68)
  const lowThreshold = Math.min(clamp(importanceConfig.lowThreshold, 0, 0.6, 0.45), highThreshold - 0.05)
  const text = String(task == null ? '' : task)
  const plan = opts.plan && typeof opts.plan === 'object' ? opts.plan : null
  const subtasks = plan && Array.isArray(plan.subtasks) ? plan.subtasks : []
  const reasons = []
  let score = 0.4

  const highHits = Array.from(new Set(text.match(IMPORTANCE_HIGH_RE) || []))
  if (highHits.length) {
    const delta = Math.min(0.55, highHits.length * 0.3)
    score += delta
    reasons.push('关键信号：' + highHits.slice(0, 3).join('、') + '（+' + delta.toFixed(2) + '）')
  }
  if (IMPORTANCE_EMPHASIS_RE.test(text)) {
    score += 0.25
    reasons.push('用户强调重要性（+0.25）')
  }
  const totalWeight = subtasks.reduce(function (sum, st) {
    return sum + (Number(st && st.weight) || 0)
  }, 0)
  if (subtasks.length >= 4 || totalWeight >= 14) {
    score += 0.12
    reasons.push('范围较大（' + subtasks.length + ' 个子任务 / 权重 ' + totalWeight + '，+0.12）')
  }
  if (LONG_DELIVERABLE_RE.test(text)) {
    score += 0.12
    reasons.push('长交付物（+0.12）')
  }
  const lowHits = Array.from(new Set(text.match(IMPORTANCE_LOW_RE) || []))
  if (lowHits.length) {
    const delta = Math.min(0.3, lowHits.length * 0.15)
    score -= delta
    reasons.push('轻量信号：' + lowHits.slice(0, 3).join('、') + '（-' + delta.toFixed(2) + '）')
  }
  if (HARD_LIMIT_RE.test(text) && !LONG_DELIVERABLE_RE.test(text)) {
    score -= 0.1
    reasons.push('字数硬约束（-0.10）')
  }
  if (subtasks.length === 1) {
    score -= 0.05
    reasons.push('单步任务（-0.05）')
  }

  score = Math.round(clamp(score, 0, 1, 0.4) * 100) / 100
  const level = score >= highThreshold ? 'high' : score <= lowThreshold ? 'low' : 'medium'
  return {
    score,
    level,
    label: IMPORTANCE_LABELS[level],
    reasons,
    highHits,
    lowHits,
    totalWeight,
    subtasks: subtasks.length,
    highThreshold,
    lowThreshold,
  }
}

/**
 * 权重占优分析：用引擎实际使用的 sideWeights（能力 + 中文加成 + 历史证据）逐子任务算分，
 * 看「Kimi 胜出的子任务质量占比」是否达到 dominance.minKimiShare。
 * 只有 dominant='dsh' 才可能在低重要度任务上省掉 Kimi；占比接近时仍保留 Kimi。
 *
 * @param {object} plan
 * @param {{config?:object, history?:object}} [options]
 */
export function assessKimiDominance(plan, options) {
  const opts = options && typeof options === 'object' ? options : {}
  const config = opts.config && typeof opts.config === 'object' ? opts.config : {}
  const routingConfig = config.routing && typeof config.routing === 'object' ? config.routing : {}
  const dominanceConfig = routingConfig.dominance && typeof routingConfig.dominance === 'object' ? routingConfig.dominance : {}
  const minKimiShare = clamp(dominanceConfig.minKimiShare, 0, 1, 0.45)
  const subtasks = plan && Array.isArray(plan.subtasks) ? plan.subtasks : []
  const history = opts.history && typeof opts.history === 'object' ? opts.history : null
  const items = []
  let totalMass = 0
  let kimiMass = 0
  let dshMass = 0
  let evenMass = 0

  for (const st of subtasks) {
    const weight = Math.max(0, Number(st && st.weight) || 0)
    let pair = { dsh: 0.5, kimi: 0.5 }
    try {
      pair = sideWeights(config, st, { history: history }) || pair
    } catch {
      pair = { dsh: 0.5, kimi: 0.5 }
    }
    const margin = pair.kimi - pair.dsh
    const winner = margin > 0.02 ? 'kimi' : margin < -0.02 ? 'dsh' : 'even'
    totalMass += weight
    if (winner === 'kimi') kimiMass += weight
    else if (winner === 'dsh') dshMass += weight
    else evenMass += weight
    items.push({
      id: String(st && st.id || ''),
      kind: String(st && st.kind || ''),
      weight,
      dsh: round3(pair.dsh),
      kimi: round3(pair.kimi),
      winner,
    })
  }

  const kimiShare = totalMass > 0 ? kimiMass / totalMass : 0
  const dshShare = totalMass > 0 ? dshMass / totalMass : 0
  const dominant = kimiShare + 1e-9 >= minKimiShare ? 'kimi' : (dshShare + 1e-9 >= minKimiShare ? 'dsh' : 'even')
  return {
    kimiShare: round3(kimiShare),
    dshShare: round3(dshShare),
    evenShare: round3(totalMass > 0 ? evenMass / totalMass : 0),
    minKimiShare,
    dominant,
    items,
  }
}

/**
 * 判定本轮是否需要 Kimi。
 *
 * @param {string} task 用户任务原文
 * @param {object} [options]
 * @param {object} [options.config] 归一化后的 cowork 配置
 * @param {object} [options.plan] 计划（用于重要度规模与权重占优；省略则不做占优判定）
 * @param {Array<object>} [options.history] trace-ledger 记录（只用于熔断）
 * @param {object} [options.historyStats] ledgerStats 结果（用于 sideWeights 的证据乘子）
 * @param {'auto'|'always'|'never'|'on'|'off'} [options.override] 调用方显式指定
 * @param {boolean} [options.enabled] false 时只认显式指定（demo / 测试用）
 * @returns {object} 路由结论
 */
export function assessKimiNeed(task, options) {
  const opts = options && typeof options === 'object' ? options : {}
  const config = opts.config && typeof opts.config === 'object' ? opts.config : {}
  const routingConfig = config.routing && typeof config.routing === 'object' ? config.routing : {}
  const text = String(task == null ? '' : task)
  const policy = normalizeKimiPolicy(opts.override, normalizeKimiPolicy(routingConfig.kimiPolicy, 'auto'))
  const longContextChars = clamp(routingConfig.longContextChars, 500, 200000, 3000)
  const circuit = circuitOf(opts.history, routingConfig)
  const importance = assessTaskImportance(text, { config: config, plan: opts.plan })
  const dominance = opts.plan ? assessKimiDominance(opts.plan, { config: config, history: opts.historyStats }) : null
  const forceKimi = importance.level === 'high' && (routingConfig.importance ? routingConfig.importance.forceKimi !== false : true)

  const signals = {
    chars: charCount(text),
    cjkChars: cjkCount(text),
    zh: HAS_CJK.test(text),
    hardLimit: HARD_LIMIT_RE.test(text),
    rewriteIntent: REWRITE_RE.test(text),
    localMaterial: LOCAL_FILE_RE.test(text) || LOCAL_WORD_RE.test(text) || MATERIAL_HINT_RE.test(text),
    shortOutput: HAS_CJK.test(text) && SHORT_OUTPUT_RE.test(text),
    explicitOff: EXPLICIT_OFF_RE.test(text),
    explicitOn: EXPLICIT_ON_RE.test(text),
    longPasted: cjkCount(text) >= longContextChars,
  }

  const constrainedZh = signals.zh && signals.hardLimit && (signals.rewriteIntent || signals.shortOutput)
  const localShort = signals.localMaterial && (signals.hardLimit || signals.shortOutput || (signals.rewriteIntent && signals.shortOutput))
  const longPastedShort = signals.longPasted && (signals.shortOutput || signals.hardLimit)

  let decision = 'use'
  let origin = 'default'
  let reason = ''

  function skip(nextOrigin, nextReason) {
    decision = 'skip'
    origin = nextOrigin
    reason = nextReason
  }

  if (signals.explicitOff) {
    skip('explicit-off', '任务里明确要求不用 Kimi，本轮只跑 DSH')
  } else if (policy === 'never') {
    skip('policy-never', '配置 routing.kimiPolicy=never，本轮只跑 DSH')
  } else if (policy === 'always') {
    decision = 'use'
    origin = 'policy-always'
    reason = '配置 routing.kimiPolicy=always，强制 Kimi 上场'
  } else if (signals.explicitOn) {
    decision = 'use'
    origin = 'explicit-on'
    reason = '任务里明确要求 Kimi 参与'
  } else if (opts.enabled === false) {
    decision = 'use'
    origin = 'disabled'
    reason = '离线演示 / 测试模式不启用任务路由'
  } else if (constrainedZh) {
    const snippet = (text.match(HARD_LIMIT_RE) || ['字数硬约束'])[0].replace(/\s+/g, '').slice(0, 16)
    skip('heuristic', '中文成品有字数硬约束（' + snippet + '），DSH 单侧一次过的把握更高')
  } else if (localShort) {
    skip('heuristic', '材料在本地文件 / 附件里，Kimi 车道没有文件工具，读不到原稿')
  } else if (longPastedShort) {
    skip('heuristic', '中文原文已经贴在任务里（约 ' + signals.cjkChars + ' 字），再传给 Kimi 只是重复搬运')
  } else if (forceKimi) {
    decision = 'use'
    origin = 'importance-high'
    reason = '任务重要度高（' + importance.score.toFixed(2) + '，' + importance.label + '），即使 DSH 在权重式下占优也强制 Kimi 双管齐下'
  } else if (circuit) {
    skip('circuit', 'Kimi 最近 ' + circuit.window + ' 次里尝试 ' + circuit.attempted + ' 次、只成功 ' + circuit.ok + ' 次，先熔断')
  } else if (dominance && importance.level === 'low' && dominance.dominant === 'dsh') {
    skip('dominance', '任务重要度低（' + importance.score.toFixed(2) + '，' + importance.label + '），且权重式下 DSH 占优（Kimi 胜出子任务权重占比 ' +
      Math.round(dominance.kimiShare * 100) + '%，低于阈值 ' + Math.round(dominance.minKimiShare * 100) + '%），不拉 Kimi')
  } else {
    decision = 'use'
    origin = 'default'
    reason = 'Kimi 车道能拿到材料，且任务不是「低重要度 + DSH 占优」'
  }

  return {
    version: ROUTING_VERSION,
    decision,
    origin,
    policy,
    reason,
    notice: decision === 'use' && signals.localMaterial
      ? '任务提到本地文件 / 附件，但两条车道都没有文件工具：请把正文贴进 task，或传 kimi:"off" 由 DSH 直接完成'
      : '',
    importance,
    dominance,
    forceKimi: decision === 'use' && forceKimi,
    signals,
    circuit,
    longContextChars,
    confidence: decision === 'skip'
      ? (origin === 'heuristic' ? 0.85 : origin === 'circuit' ? 0.6 : origin === 'dominance' ? 0.8 : 1)
      : (origin === 'default' ? 0.7 : 1),
  }
}

/** 一句话路由说明（计划表、状态页、运行报告共用）。 */
export function describeRouting(routing) {
  const r = routing && typeof routing === 'object' ? routing : null
  if (!r || !r.decision) return '未判定'
  const parts = []
  if (r.importance) {
    parts.push('重要度 ' + Number(r.importance.score || 0).toFixed(2) + '（' + (r.importance.label || IMPORTANCE_LABELS[r.importance.level] || '—') + '）')
  }
  if (r.dominance) {
    const label = r.dominance.dominant === 'dsh' ? 'DSH 占优' : r.dominance.dominant === 'kimi' ? 'Kimi 占优' : '接近'
    parts.push('Kimi 权重占比 ' + Math.round(Number(r.dominance.kimiShare || 0) * 100) + '%（' + label + '）')
  }
  return (r.decision === 'skip' ? '跳过 Kimi' : 'Kimi 上场') + '（' + (r.reason || '未给原因') +
    (parts.length ? '；' + parts.join('；') : '') + '）'
}
