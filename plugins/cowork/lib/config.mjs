/**
 * 配置加载与归一化。
 * 优先级：内置默认值 < 配置文件 < 调用方 overrides。
 * 配置文件搜索顺序：explicitPath -> 环境变量 COWORK_CONFIG -> cwd/cowork.config.json -> cwd/.cowork/config.json。
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { clamp, SIDES, TASK_KINDS } from './types.mjs'

export const DEFAULT_CONFIG = {
  version: 1,
  sides: {
    dsh: {
      label: 'DSH',
      role: '工程实现、代码审查、结构化分析、工具调用',
      lane: {
        type: 'openai',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-chat',
        apiKeyEnv: 'DEEPSEEK_API_KEY',
        temperature: 0.3,
        maxTokens: 4000,
        timeoutMs: 180000,
      },
    },
    kimi: {
      label: 'Kimi',
      role: '长上下文通读、中文写作、资料归纳、翻译润色',
      lane: {
        type: 'openai',
        baseUrl: 'https://api.moonshot.cn/v1',
        model: 'kimi-k2-0905-preview',
        apiKeyEnv: 'MOONSHOT_API_KEY',
        temperature: 0.3,
        maxTokens: 8000,
        timeoutMs: 240000,
      },
    },
  },
  weights: {
    default: { dsh: 0.5, kimi: 0.5 },
    capability: {
      dsh: { analysis: 0.72, coding: 0.82, review: 0.78, writing: 0.6, long_context: 0.45, translation: 0.55, ideation: 0.7, factcheck: 0.65, other: 0.65 },
      kimi: { analysis: 0.62, coding: 0.5, review: 0.55, writing: 0.85, long_context: 0.92, translation: 0.8, ideation: 0.66, factcheck: 0.78, other: 0.68 },
    },
    zhBoost: { dsh: 0, kimi: 0.12 },
    minWeight: 0.05,
    maxWeight: 5,
    // v0.2：Kimi 保底注意力份额（按子任务重要度质量占比，不按调用次数）
    kimiMinShare: 0.34,
    // v0.2：历史证据乘子（同一插件版本的历史胜率 EWMA；冷启动中性）
    evidence: { enabled: true, influence: 0.25 },
  },
  // v0.3.2：任务级路由——长中文上下文 / 本地材料 / 字数硬约束默认不拉 Kimi。
  // v0.3.3：重要度低 + DSH 权重占优才省 Kimi；重要任务强制 Kimi 双管齐下。
  routing: {
    kimiPolicy: 'auto',
    longContextChars: 3000,
    importance: { highThreshold: 0.68, lowThreshold: 0.45, forceKimi: true },
    dominance: { minKimiShare: 0.45 },
    circuitBreaker: { enabled: true, window: 6, minAttempts: 3, minOkRate: 0.34 },
  },
  fusion: {
    capabilityInfluence: 0.35,
    graftThreshold: 0.55,
    blendScoreGap: 0.08,
    synthesize: true,
    synthMaxChars: 60000,
    synthSide: null,
    maxGrafts: null,
    allowSingleSide: false,
  },
  context: {
    enabled: true,
    mode: 'auto',
    forSides: ['kimi'],
    thresholdChars: 6000,
    budgetChars: { dsh: 0, kimi: 4000 },
    prepLane: null,
  },
  planner: { mode: 'auto', lane: 'dsh', maxSubtasks: 8 },
  judge: { mode: 'auto', lane: 'dsh', sampleChars: 12000 },
  limits: { concurrency: 3, timeoutMs: 240000, retries: 1, maxSubtasks: 8, kimiMaxCallsPerRun: 6, kimiTimeBudgetMs: 0, replyQualityGate: true },
  output: { dir: '.cowork', language: 'zh-CN', keepRaw: true, perTaskFolder: true },
  demo: { enabled: false },
}

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/** 深度合并：对象递归合并，数组与标量整体替换。 */
export function deepMerge(base, patch) {
  if (!isObj(base) || !isObj(patch)) return isObj(patch) ? { ...patch } : patch
  const out = { ...base }
  for (const key of Object.keys(patch)) {
    out[key] = isObj(out[key]) && isObj(patch[key]) ? deepMerge(out[key], patch[key]) : patch[key]
  }
  return out
}

/** 归一化配置：夹取数值、补齐缺失侧、清洗非法枚举。 */
export function normalizeConfig(raw, overrides) {
  const cfg = deepMerge(deepMerge(DEFAULT_CONFIG, isObj(raw) ? raw : {}), isObj(overrides) ? overrides : {})
  cfg.version = Number(cfg.version) || 1
  cfg.sides = isObj(cfg.sides) ? cfg.sides : {}
  for (const side of ['dsh', 'kimi']) {
    const s = isObj(cfg.sides[side]) ? cfg.sides[side] : {}
    s.label = typeof s.label === 'string' && s.label ? s.label : (side === 'dsh' ? 'DSH' : 'Kimi')
    s.role = typeof s.role === 'string' ? s.role : ''
    s.lane = isObj(s.lane) ? s.lane : { type: 'mock' }
    cfg.sides[side] = s
  }
  const w = isObj(cfg.weights) ? cfg.weights : {}
  cfg.weights = { ...DEFAULT_CONFIG.weights, ...w }
  cfg.weights.capability = isObj(cfg.weights.capability) ? deepMerge(DEFAULT_CONFIG.weights.capability, cfg.weights.capability) : { ...DEFAULT_CONFIG.weights.capability }
  cfg.weights.zhBoost = isObj(cfg.weights.zhBoost) ? { ...DEFAULT_CONFIG.weights.zhBoost, ...cfg.weights.zhBoost } : { ...DEFAULT_CONFIG.weights.zhBoost }
  cfg.weights.minWeight = clamp(cfg.weights.minWeight, 0, 1, 0.05)
  cfg.weights.maxWeight = clamp(cfg.weights.maxWeight, 1, 5, 5)
  cfg.weights.kimiMinShare = clamp(cfg.weights.kimiMinShare, 0, 0.8, 0.34)
  cfg.weights.evidence = deepMerge(DEFAULT_CONFIG.weights.evidence, isObj(cfg.weights.evidence) ? cfg.weights.evidence : {})
  cfg.weights.evidence.influence = clamp(cfg.weights.evidence.influence, 0, 1, 0.25)
  cfg.weights.evidence.enabled = cfg.weights.evidence.enabled !== false
  cfg.routing = deepMerge(DEFAULT_CONFIG.routing, isObj(cfg.routing) ? cfg.routing : {})
  const policy = String(cfg.routing.kimiPolicy || 'auto').toLowerCase()
  cfg.routing.kimiPolicy = policy === 'on' || policy === 'always' ? 'always' : policy === 'off' || policy === 'never' ? 'never' : 'auto'
  cfg.routing.longContextChars = clamp(cfg.routing.longContextChars, 500, 200000, 3000)
  cfg.routing.importance = deepMerge(DEFAULT_CONFIG.routing.importance, isObj(cfg.routing.importance) ? cfg.routing.importance : {})
  cfg.routing.importance.highThreshold = clamp(cfg.routing.importance.highThreshold, 0.3, 0.95, 0.68)
  cfg.routing.importance.lowThreshold = Math.min(
    clamp(cfg.routing.importance.lowThreshold, 0, 0.6, 0.45),
    cfg.routing.importance.highThreshold - 0.05,
  )
  cfg.routing.importance.forceKimi = cfg.routing.importance.forceKimi !== false
  cfg.routing.dominance = deepMerge(DEFAULT_CONFIG.routing.dominance, isObj(cfg.routing.dominance) ? cfg.routing.dominance : {})
  cfg.routing.dominance.minKimiShare = clamp(cfg.routing.dominance.minKimiShare, 0, 1, 0.45)
  cfg.routing.circuitBreaker = deepMerge(DEFAULT_CONFIG.routing.circuitBreaker, isObj(cfg.routing.circuitBreaker) ? cfg.routing.circuitBreaker : {})
  cfg.routing.circuitBreaker.enabled = cfg.routing.circuitBreaker.enabled !== false
  cfg.routing.circuitBreaker.window = clamp(cfg.routing.circuitBreaker.window, 1, 50, 6)
  cfg.routing.circuitBreaker.minAttempts = clamp(cfg.routing.circuitBreaker.minAttempts, 1, 50, 3)
  cfg.routing.circuitBreaker.minOkRate = clamp(cfg.routing.circuitBreaker.minOkRate, 0, 1, 0.34)
  cfg.fusion = deepMerge(DEFAULT_CONFIG.fusion, isObj(cfg.fusion) ? cfg.fusion : {})
  cfg.fusion.capabilityInfluence = clamp(cfg.fusion.capabilityInfluence, 0, 1, 0.35)
  cfg.fusion.graftThreshold = clamp(cfg.fusion.graftThreshold, 0, 0.95, 0.55)
  cfg.fusion.blendScoreGap = clamp(cfg.fusion.blendScoreGap, 0, 0.5, 0.08)
  cfg.fusion.synthMaxChars = clamp(cfg.fusion.synthMaxChars, 2000, 400000, 60000)
  cfg.fusion.synthesize = cfg.fusion.synthesize !== false
  cfg.context = deepMerge(DEFAULT_CONFIG.context, isObj(cfg.context) ? cfg.context : {})
  cfg.context.enabled = cfg.context.enabled !== false
  cfg.context.mode = ['auto', 'llm', 'heuristic'].includes(cfg.context.mode) ? cfg.context.mode : 'auto'
  cfg.context.thresholdChars = clamp(cfg.context.thresholdChars, 500, 400000, 6000)
  cfg.context.budgetChars = isObj(cfg.context.budgetChars) ? cfg.context.budgetChars : {}
  for (const side of SIDES) {
    cfg.context.budgetChars[side] = clamp(cfg.context.budgetChars[side], 0, 200000, side === 'kimi' ? 4000 : 0)
  }
  cfg.context.forSides = Array.isArray(cfg.context.forSides) ? cfg.context.forSides.filter(function (s) { return SIDES.includes(s) }) : ['kimi']
  if (!cfg.context.forSides.length) cfg.context.forSides = ['kimi']
  cfg.context.prepLane = SIDES.includes(cfg.context.prepLane) ? cfg.context.prepLane : null
  cfg.planner = deepMerge(DEFAULT_CONFIG.planner, isObj(cfg.planner) ? cfg.planner : {})
  cfg.planner.mode = ['auto', 'llm', 'heuristic'].includes(cfg.planner.mode) ? cfg.planner.mode : 'auto'
  cfg.judge = deepMerge(DEFAULT_CONFIG.judge, isObj(cfg.judge) ? cfg.judge : {})
  cfg.judge.mode = ['auto', 'llm', 'heuristic'].includes(cfg.judge.mode) ? cfg.judge.mode : 'auto'
  cfg.judge.sampleChars = clamp(cfg.judge.sampleChars, 2000, 200000, 12000)
  cfg.limits = deepMerge(DEFAULT_CONFIG.limits, isObj(cfg.limits) ? cfg.limits : {})
  const maxSubtasks = clamp(cfg.limits.maxSubtasks, 1, 24, 8)
  cfg.limits.maxSubtasks = maxSubtasks
  cfg.planner.maxSubtasks = clamp(cfg.planner.maxSubtasks, 1, maxSubtasks, maxSubtasks)
  cfg.limits.concurrency = clamp(cfg.limits.concurrency, 1, 8, 3)
  cfg.limits.timeoutMs = clamp(cfg.limits.timeoutMs, 10000, 3600000, 240000)
  cfg.limits.retries = clamp(cfg.limits.retries, 0, 5, 1)
  cfg.limits.kimiMaxCallsPerRun = clamp(cfg.limits.kimiMaxCallsPerRun, 0, 100, 6)
  cfg.limits.kimiTimeBudgetMs = clamp(cfg.limits.kimiTimeBudgetMs, 0, 3600000, 0)
  cfg.limits.replyQualityGate = cfg.limits.replyQualityGate !== false
  cfg.output = deepMerge(DEFAULT_CONFIG.output, isObj(cfg.output) ? cfg.output : {})
  cfg.output.dir = typeof cfg.output.dir === 'string' && cfg.output.dir ? cfg.output.dir : '.cowork'
  cfg.output.language = typeof cfg.output.language === 'string' ? cfg.output.language : 'zh-CN'
  cfg.output.perTaskFolder = cfg.output.perTaskFolder !== false
  cfg.demo = deepMerge(DEFAULT_CONFIG.demo, isObj(cfg.demo) ? cfg.demo : {})
  return cfg
}

/** 候选配置文件路径（按优先级）。 */
export function configCandidates(cwd) {
  const base = cwd || process.cwd()
  const list = []
  if (process.env.COWORK_CONFIG) list.push(process.env.COWORK_CONFIG)
  list.push(path.join(base, 'cowork.config.json'))
  list.push(path.join(base, '.cowork', 'config.json'))
  return list
}

/** 读取并归一化配置。返回的 config 附带 source 与 warnings 两个诊断字段。 */
export async function loadConfig(options) {
  const opts = options || {}
  const cwd = opts.cwd || process.cwd()
  const candidates = (opts.explicitPath ? [opts.explicitPath] : []).concat(configCandidates(cwd))
  const warnings = []
  let source = null
  let raw = null
  for (const file of candidates) {
    if (!file) continue
    try {
      const text = await readFile(file, 'utf8')
      raw = JSON.parse(text)
      source = path.resolve(file)
      break
    } catch (error) {
      if (error && error.code !== 'ENOENT') warnings.push('读取配置失败 ' + file + '：' + error.message)
    }
  }
  const cfg = normalizeConfig(raw, opts.overrides)
  cfg.source = source
  cfg.warnings = warnings
  return cfg
}

/** 某侧的车道定义（供 CLI / 插件展示）。 */
export function laneDefOf(config, side) {
  const s = config && config.sides ? config.sides[side] : null
  return s && s.lane ? s.lane : { type: 'mock' }
}

export function kindsList() {
  return TASK_KINDS.slice()
}
