/**
 * 能力权重解析与归一化（v0.2：静态能力 + 中文加成 + 历史证据）。
 * 纯函数模块：不读文件、不发网络请求、不打印日志。
 * 能力值来自 config.weights.capability[side][kind]，缺失时依次回落 other、0.5。
 */
import { clamp, SIDES } from './types.mjs'

const DEFAULT_CAPABILITY = 0.5
const DEFAULT_MIN_WEIGHT = 0.05
const DEFAULT_MAX_WEIGHT = 5
/** Kimi 保底注意力份额默认值：按子任务重要度质量占比算，而不是按调用次数。 */
export const DEFAULT_KIMI_MIN_SHARE = 0.34
/** 证据乘子的最大偏移；0 表示完全关闭历史证据。 */
const DEFAULT_EVIDENCE_INFLUENCE = 0.25

/** 读取权重配置块（容错，允许 config 缺字段）。 */
function weightConfig(config) {
  const block = config?.weights
  return block && typeof block === 'object' ? block : {}
}

/** 某侧的中文加成（任务要求中文产出时叠加）。 */
function zhBoostOf(config, side) {
  const raw = weightConfig(config)?.zhBoost?.[side]
  return Number.isFinite(raw) ? Math.max(0, raw) : 0
}

/** 把一侧的能力值限制在 0..1。 */
export function resolveCapability(config, side, kind) {
  const table = weightConfig(config)?.capability?.[side]
  let raw
  if (table && typeof table === 'object') {
    if (Number.isFinite(table[kind])) raw = table[kind]
    else if (Number.isFinite(table.other)) raw = table.other
  }
  if (!Number.isFinite(raw)) raw = DEFAULT_CAPABILITY
  return clamp(raw, 0, 1, DEFAULT_CAPABILITY)
}

/** 配置里的默认权重（两侧都无能力值时使用）。 */
function defaultWeights(config) {
  const fallback = weightConfig(config)?.default
  const dsh = Number.isFinite(fallback?.dsh) ? clamp(fallback.dsh, 0, 1, 0.5) : 0.5
  const kimi = Number.isFinite(fallback?.kimi) ? clamp(fallback.kimi, 0, 1, 0.5) : 0.5
  const sum = dsh + kimi
  if (sum > 0) return { dsh: dsh / sum, kimi: kimi / sum }
  return { dsh: 0.5, kimi: 0.5 }
}

/** 读取 Kimi 保底注意力份额（0..0.8）：低于它的计划会被标记 belowTarget 并触发修复提示。 */
export function kimiMinShareOf(config) {
  const raw = weightConfig(config)?.kimiMinShare
  if (!Number.isFinite(raw)) return DEFAULT_KIMI_MIN_SHARE
  return Math.max(0, Math.min(0.8, raw))
}

/**
 * 历史证据乘子：同一插件版本的历史胜率做 EWMA，冷启动中性 0.5。
 * 胜率高于 0.5 放大该侧权重，低于则收缩；influence=0 时完全关闭（恒为 1）。
 * history 形如 { dsh: {winRate}, kimi: {winRate} }（lib/trace.mjs 的 ledgerStats 返回值）。
 */
export function evidenceOf(config, side, history) {
  const block = weightConfig(config)?.evidence
  const enabled = block && block.enabled === false ? false : true
  const samples = Number.isFinite(history?.samples) ? history.samples : 0
  if (!enabled || samples <= 0) return { winRate: 0.5, multiplier: 1, samples }
  const winRate = Number.isFinite(history?.[side]?.winRate) ? clamp(history[side].winRate, 0, 1, 0.5) : 0.5
  const influence = Number.isFinite(block?.influence) ? clamp(block.influence, 0, 1, DEFAULT_EVIDENCE_INFLUENCE) : DEFAULT_EVIDENCE_INFLUENCE
  const multiplier = clamp(1 + influence * (winRate - 0.5) * 2, 0.6, 1.4, 1)
  return { winRate: Math.round(winRate * 1000) / 1000, multiplier, samples }
}

/**
 * 车道可靠性（0..1）：可用 1、探测失败/未知 0.5、明确不可用 0。
 * 只影响「要不要把子任务派给这一侧」的选择，不直接改融合权重。
 */
export function reliabilityOf(side, availability) {
  if (!Array.isArray(availability)) return 0.5
  const hit = availability.find((item) => item && item.side === side)
  if (!hit) return 0.5
  if (hit.ok === true) return 1
  if (hit.ok === false) return 0
  return 0.5
}

/** 内部：某侧在某子任务上的原始权重（能力 + 中文加成）乘以证据乘子。 */
function rawWeightOf(config, subtask, side, history) {
  const cap = resolveCapability(config, side, subtask?.kind)
  const zh = Boolean(subtask?.zhOutput) ? zhBoostOf(config, side) : 0
  const evidence = evidenceOf(config, side, history)
  return Math.max(0, (cap + zh) * evidence.multiplier)
}

/**
 * 计算某子任务上两侧的归一化权重（和为 1）。
 * 权重 = (能力值 + 中文加成) × 历史证据乘子；两侧都为 0 时回落到 config.weights.default；
 * 最后按 minWeight / maxWeight 夹取，夹取时把差额转移给另一侧，保证和仍为 1。
 * opts.history 省略时证据乘子为 1（行为与 v0.1 一致，保证既有测试与离线演示稳定）。
 */
export function sideWeights(config, subtask, opts) {
  const history = opts && typeof opts === 'object' ? opts.history : null
  const raw = {}
  for (const side of SIDES) raw[side] = rawWeightOf(config, subtask, side, history)
  const sum = raw.dsh + raw.kimi
  let pair = sum > 0 ? { dsh: raw.dsh / sum, kimi: raw.kimi / sum } : defaultWeights(config)

  const block = weightConfig(config)
  const minW = clamp(block.minWeight, 0, 0.5, DEFAULT_MIN_WEIGHT)
  const maxW = clamp(block.maxWeight, 0.5, 10, DEFAULT_MAX_WEIGHT)

  let dsh = pair.dsh
  let kimi = pair.kimi
  if (dsh > maxW) {
    dsh = maxW
    kimi = 1 - dsh
  }
  if (kimi > maxW) {
    kimi = maxW
    dsh = 1 - kimi
  }
  if (dsh < minW) {
    dsh = minW
    kimi = 1 - dsh
  }
  if (kimi < minW) {
    kimi = minW
    dsh = 1 - kimi
  }
  if (!Number.isFinite(dsh) || !Number.isFinite(kimi) || dsh < 0 || kimi < 0) {
    return defaultWeights(config)
  }
  return { dsh, kimi }
}

/**
 * 解释每侧权重构成，供运行报告与网页展示：
 * { dsh: {cap, zh, evidence, reliability, weight, final, reason}, kimi: {...} }
 * cap 为能力值，zh 为中文加成，evidence 为历史证据乘子，reliability 为车道可靠性，
 * weight 为未归一化的合成权重，final 为实际采用的归一化权重。
 */
export function explainWeights(config, subtask, opts) {
  const options = opts && typeof opts === 'object' ? opts : {}
  const history = options.history || null
  const finalWeights = sideWeights(config, subtask, options)
  const zhOutput = Boolean(subtask?.zhOutput)
  const explained = {}
  for (const side of SIDES) {
    const cap = resolveCapability(config, side, subtask?.kind)
    const zh = zhOutput ? zhBoostOf(config, side) : 0
    const evidence = evidenceOf(config, side, history)
    const reliability = reliabilityOf(side, options.availability)
    const weight = Math.max(0, (cap + zh) * evidence.multiplier)
    const reason = [
      '能力 ' + cap.toFixed(2),
      zh ? '中文 +' + zh.toFixed(2) : '',
      evidence.multiplier !== 1 ? '证据 ×' + evidence.multiplier.toFixed(2) + '（胜率 ' + Math.round(evidence.winRate * 100) + '%）' : '',
      '可靠 ' + reliability,
    ].filter(Boolean).join(' · ')
    explained[side] = {
      cap,
      zh,
      evidence: evidence.multiplier,
      evidenceWinRate: evidence.winRate,
      reliability,
      weight,
      final: finalWeights[side],
      reason,
    }
  }
  return explained
}

/** 内部：某子任务对 Kimi 的亲和度（0..1，含中文加成；只用于挑选，不参与仲裁）。 */
function kimiAffinityOf(config, subtask) {
  const kimi = resolveCapability(config, 'kimi', subtask?.kind) + (subtask?.zhOutput ? zhBoostOf(config, 'kimi') : 0)
  const dsh = resolveCapability(config, 'dsh', subtask?.kind) + (subtask?.zhOutput ? zhBoostOf(config, 'dsh') : 0)
  const total = kimi + dsh
  return total > 0 ? kimi / total : 0.5
}

/**
 * 挑选 Kimi 负责的子任务（v0.2 保底份额规则）。
 *
 * 规则（按顺序）：
 * 1. 重要度 importance = 子任务权重 × Kimi 亲和度，按重要度降序；
 * 2. 先取「Kimi 相对有优势」的子任务（亲和度 ≥ 0.5 - 0.05），避免把编码类子任务硬塞给 Kimi；
 * 3. 预算（kimiMaxCallsPerRun）用完或累计质量覆盖达到 kimiMinShare 即停；
 * 4. 若优势集覆盖不足保底份额，再从剩余子任务按重要度补足（belowTarget=true 表示预算也不够）。
 *
 * @returns {{selected:string[], skipped:Array<{id:string,reason:string}>, coverage:number, minShareTarget:number, budget:number, belowTarget:boolean}}
 */
export function pickKimiSubtasks(plan, opts) {
  const options = opts && typeof opts === 'object' ? opts : {}
  const subtasks = Array.isArray(plan?.subtasks) ? plan.subtasks : []
  const config = options.config || {}
  const budget = clamp(options.budget, 0, 100, 4)
  const minShare = Number.isFinite(options.minShare) ? clamp(options.minShare, 0, 1, DEFAULT_KIMI_MIN_SHARE) : kimiMinShareOf(config)
  const totalMass = subtasks.reduce((sum, item) => sum + (Number(item?.weight) || 0), 0)
  const items = subtasks.map((item) => {
    const weight = Number(item?.weight) || 0
    const affinity = kimiAffinityOf(config, item)
    return {
      id: String(item?.id ?? ''),
      weight,
      affinity,
      importance: weight * affinity,
      competitive: affinity >= 0.45,
    }
  })
  const byImportance = items.slice().sort((a, b) => b.importance - a.importance || b.weight - a.weight)
  const selected = []
  const selectedSet = new Set()
  let covered = 0
  function take(item) {
    if (selected.length >= budget || selectedSet.has(item.id)) return false
    selected.push(item.id)
    selectedSet.add(item.id)
    covered += item.weight
    return true
  }
  for (const item of byImportance) {
    if (item.competitive) take(item)
    if (selected.length >= budget) break
    if (totalMass > 0 && covered / totalMass >= minShare) break
  }
  if (totalMass > 0 && covered / totalMass < minShare) {
    for (const item of byImportance) {
      if (selected.length >= budget) break
      take(item)
      if (covered / totalMass >= minShare) break
    }
  }
  const skipped = items
    .filter((item) => !selectedSet.has(item.id))
    .sort((a, b) => b.importance - a.importance)
    .map((item) => ({
      id: item.id,
      reason: !item.competitive
        ? 'Kimi 亲和度低，交给 DSH'
        : (selected.length >= budget ? 'kimiMaxCallsPerRun 预算用尽' : '保底份额已满足，剩余预算留给 DSH'),
    }))
  const coverage = totalMass > 0 ? covered / totalMass : 0
  return {
    selected,
    skipped,
    coverage: Math.round(coverage * 1000) / 1000,
    minShareTarget: Math.round(minShare * 1000) / 1000,
    budget,
    belowTarget: coverage + 1e-9 < minShare,
  }
}
