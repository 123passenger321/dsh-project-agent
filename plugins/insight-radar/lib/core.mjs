/**
 * 疑点雷达 core —— 纯函数与状态模型。
 *
 * 设计目标：
 *  - 不依赖 DSH：只做状态规范化、对话抽取、RSS 解析、去重与疑点规则，可独立单测；
 *  - 输入都是普通 JSON（surface / rss / 已有状态），输出可直接落盘；
 *  - 所有规则可解释：每条提醒都带触发词和证据链接。
 */
import os from 'node:os'
import path from 'node:path'

export const VERSION = 4
export const APP_DIR = 'insight-radar'
export const FINDING_CATEGORIES = ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7']
export const FINDING_TYPES = ['gap', 'risk', 'opportunity', 'reference', 'action']
export const FINDING_TIERS = ['realtime', 'digest', 'inbox', 'dropped']
export const FINDING_STATUSES = ['new', 'seen', 'adopted', 'dismissed']
export const CONTENT_TYPES = ['paper', 'repo', 'dataset', 'news', 'internal']
export const CONTENT_TYPE_LABELS = { paper: '论文文献', repo: '工具库', dataset: '数据集', news: '公开资讯', internal: '项目内部' }
export const PROJECT_DIMENSIONS = ['model_choice', 'architecture', 'training', 'data', 'deployment']
export const DIMENSION_LABELS = { model_choice: '模型选择', architecture: '模型结构', training: '训练方法', data: '数据策略', deployment: '端侧部署' }
export const DIMENSION_GUIDES = [
  { id: 'model_choice', label: '模型选择', question: '识别主干与关键点模型怎么选：继续 BiLSTM/CTC，还是换 Transformer/Mamba/图网络？关键点用 MediaPipe、RTMPose 还是 RTMW？', focus: '模型选型、横向对比与基准评测' },
  { id: 'architecture', label: '模型结构', question: '网络结构怎么调：多流门控融合、时序主干、注意力/池化、CTC 输出头和深度宽度。', focus: '主干结构、融合方式、时序建模与输出头' },
  { id: 'training', label: '训练方法', question: '训练策略怎么定：CTC/blank 惩罚/beam 解码、优化器与调度、数据增强、多数据集联合训练与词表统一。', focus: '损失函数、优化器、调度、增强与联合训练' },
  { id: 'data', label: '数据策略', question: '数据与评测怎么配：CE-CSL / NationalCSL / 新增 CSL 连续句如何混合、去重、划分，词表如何统一，WER 口径如何对齐。', focus: '数据集组合、词表与标注、划分与评测口径' },
  { id: 'deployment', label: '端侧部署', question: '便携眼镜端怎么落地：轻量化、量化、剪枝/蒸馏后的精度—延迟—内存取舍。', focus: '轻量化、量化、蒸馏、实时延迟与内存' },
]
export const DEFAULT_SETTINGS = {
  intervalSec: 45,
  webIntervalSec: 180,
  maxTopicsPerWatch: 2,
  maxCards: 240,
  maxWebItems: 240,
  maxAlerts: 120,
  maxAgeDays: 7,
  maxReleaseAgeDays: 30,
  maxAcademicAgeDays: 14,
  maxFindings: 200,
}

const RUNTIME_MARKERS = [
  'Current runtime context.',
  'Time sampled while preparing turn',
  'Elapsed since the preceding',
  '<system-reminder>',
  '【笔记本】',
  '## Handoff context',
  '[Plugin context from',
  'This is an automatically generated checkpoint',
  '【断点续跑】',
  'AgentTeams message from',
  '[Source task ',
  '【疑点雷达】',
  'The user changed the approval policy',
  'Current working directory:',
  '<goal_round>',
  '<goal_complete>',
]

const CLAIM_RE = /已|正在|必须|不能|不要|需要|支持|不支持|通过|失败|错误|问题|风险|建议|版本|安装|配置|报错|修复|完成|弃用|兼容|默认|限制|可用|不可用/
const RISK_WORDS = ['弃用', 'deprecated', 'breaking change', 'breaking', '不兼容', '移除', 'removed', '漏洞', 'cve', 'security', '安全风险', '崩溃', 'crash', '失败', 'error', 'bug', '已知问题', 'known issue', '回滚', 'revert', 'regression', '风险']
const NEGATIVE_RE = /不支持|不可用|失败|弃用|移除|不兼容|错误|报错|风险|漏洞|崩溃|回滚|已知问题|不能|禁止|不再/
const POSITIVE_RE = /支持|可用|已经?通过|成功|推荐|稳定|正常|可以|已修复/
const STOPWORDS = new Set(['the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'your', 'you', 'use', 'using', 'http', 'https', 'html', 'json', 'true', 'false', 'null', 'undefined', 'const', 'return', 'import', 'export', 'function', 'async', 'await', 'error', 'info', 'warn', 'data', 'text'])

export function nowIso() {
  return new Date().toISOString()
}

export function defaultHome() {
  const home = (process.env.DSH_HOME || '').trim()
  return home || path.join(os.homedir(), '.dsh')
}

export function stateFile(homeDir = defaultHome()) {
  return path.join(homeDir, APP_DIR, 'state.json')
}

export function emptyState() {
  return { version: VERSION, settings: { ...DEFAULT_SETTINGS }, sessions: {} }
}

function clampInt(value, min, max, fallback) {
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function text(value, max = 2000) {
  return typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim().slice(0, max) : ''
}

function stringArray(value, max = 8, maxChars = 500) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    const v = text(item, maxChars)
    if (v && !out.includes(v)) out.push(v)
    if (out.length >= max) break
  }
  return out
}

export function normalizeState(raw) {
  const state = emptyState()
  if (!raw || typeof raw !== 'object') return state
  const fromVersion = Math.max(1, Math.floor(Number(raw.version) || 1))
  state.version = VERSION
  state.migratedFrom = fromVersion < VERSION ? fromVersion : null
  if (raw.settings && typeof raw.settings === 'object') {
    state.settings.intervalSec = clampInt(raw.settings.intervalSec, 15, 3600, DEFAULT_SETTINGS.intervalSec)
    state.settings.webIntervalSec = clampInt(raw.settings.webIntervalSec, 60, 3600, DEFAULT_SETTINGS.webIntervalSec)
    state.settings.maxTopicsPerWatch = clampInt(raw.settings.maxTopicsPerWatch, 1, 4, DEFAULT_SETTINGS.maxTopicsPerWatch)
    state.settings.maxCards = clampInt(raw.settings.maxCards, 20, 2000, DEFAULT_SETTINGS.maxCards)
    state.settings.maxWebItems = clampInt(raw.settings.maxWebItems, 20, 2000, DEFAULT_SETTINGS.maxWebItems)
    state.settings.maxAlerts = clampInt(raw.settings.maxAlerts, 20, 1000, DEFAULT_SETTINGS.maxAlerts)
    state.settings.maxAgeDays = clampInt(raw.settings.maxAgeDays, 1, 90, DEFAULT_SETTINGS.maxAgeDays)
    state.settings.maxReleaseAgeDays = clampInt(raw.settings.maxReleaseAgeDays, 1, 180, DEFAULT_SETTINGS.maxReleaseAgeDays)
    state.settings.maxAcademicAgeDays = clampInt(raw.settings.maxAcademicAgeDays, 1, 90, DEFAULT_SETTINGS.maxAcademicAgeDays)
    state.settings.maxFindings = clampInt(raw.settings.maxFindings, 20, 1000, DEFAULT_SETTINGS.maxFindings)
  }
  const sessions = raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {}
  for (const [id, value] of Object.entries(sessions)) {
    if (!id || !value || typeof value !== 'object') continue
    state.sessions[id] = sanitizeSession(normalizeSession(id, value), state.settings)
  }
  return state
}

export function normalizeFinding(raw) {
  if (!raw || typeof raw !== 'object') return null
  const title = text(raw.title, 300)
  if (!title) return null
  const category = FINDING_CATEGORIES.indexOf(text(raw.category, 4)) >= 0 ? text(raw.category, 4) : 'C1'
  const type = FINDING_TYPES.indexOf(text(raw.type, 20)) >= 0 ? text(raw.type, 20) : 'reference'
  const tier = FINDING_TIERS.indexOf(text(raw.tier, 20)) >= 0 ? text(raw.tier, 20) : 'inbox'
  const status = FINDING_STATUSES.indexOf(text(raw.status, 20)) >= 0 ? text(raw.status, 20) : 'new'
  const key = text(raw.key, 240) || idOf('finding:' + category + ':' + title)
  const contentType = CONTENT_TYPES.indexOf(text(raw.contentType, 20)) >= 0 ? text(raw.contentType, 20) : classifyContentType(raw)
  const givenDims = Array.isArray(raw.dimensions) ? Array.from(new Set(raw.dimensions.map(function (d) { return text(d, 30) }).filter(function (d) { return PROJECT_DIMENSIONS.indexOf(d) >= 0 }))).slice(0, 3) : []
  let dimensions = givenDims
  if (!dimensions.length) dimensions = inferDimensions(findingTextOf(raw))
  if (!dimensions.length) dimensions = fallbackDimensions(contentType)
  const macro = typeof raw.macro === 'boolean' ? raw.macro && contentType !== 'internal' : (dimensions.length > 0 && contentType !== 'internal')
  const at = nowIso()
  return {
    id: text(raw.id, 60) || idOf('finding:' + key),
    key: key,
    category: category,
    type: type,
    contentType: contentType,
    dimensions: dimensions,
    macro: macro,
    title: title,
    summary: text(raw.summary, 1600),
    intro: text(raw.intro, 900),
    viewpoint: text(raw.viewpoint, 1200),
    concepts: Array.isArray(raw.concepts) ? raw.concepts.filter(function (item) { return item && item.term }).slice(0, 4).map(function (item) { return { term: text(item.term, 40), explain: text(item.explain, 220) } }) : [],
    why: text(raw.why, 800),
    action: text(raw.action, 500),
    source: text(raw.source, 1200),
    url: text(raw.url, 1200),
    mergedFrom: stringArray(raw.mergedFrom, 8, 240),
    novelty: clampInt(raw.novelty, 0, 100, 0),
    relevance: clampInt(raw.relevance, 0, 100, 0),
    actionability: clampInt(raw.actionability, 0, 100, 0),
    timeliness: clampInt(raw.timeliness, 0, 100, 0),
    confidence: clampInt(raw.confidence, 0, 100, 0),
    penalty: clampInt(raw.penalty, 0, 25, 0),
    score: clampInt(raw.score, 0, 100, 0),
    impact: text(raw.impact, 20) || 'unknown',
    tier: tier,
    status: status,
    feedback: text(raw.feedback, 40),
    localized: raw.localized === true,
    gateReasons: stringArray(raw.gateReasons, 8, 160),
    createdAt: text(raw.createdAt, 40) || at,
    updatedAt: text(raw.updatedAt, 40) || at,
    lastSeenAt: text(raw.lastSeenAt, 40) || at,
  }
}

function normalizeSession(id, raw) {
  const s = createSession(id, {})
  s.title = text(raw.title, 200)
  s.cwd = text(raw.cwd, 500)
  s.armed = raw.armed === true
  s.armedAt = text(raw.armedAt, 40) || null
  s.disabledAt = text(raw.disabledAt, 40) || null
  s.createdAt = text(raw.createdAt, 40) || s.createdAt
  s.updatedAt = text(raw.updatedAt, 40) || s.updatedAt
  s.seenSeq = Math.max(0, Number(raw.seenSeq) || 0)
  s.seenCount = Math.max(0, Number(raw.seenCount) || 0)
  s.lastScanAt = text(raw.lastScanAt, 40) || null
  s.lastWebAt = text(raw.lastWebAt, 40) || null
  s.lastError = text(raw.lastError, 500)
  const topics = Array.isArray(raw.topics) ? raw.topics : []
  for (const t of topics) {
    if (!t || typeof t !== 'object') continue
    const name = text(t.name, 60)
    if (!name) continue
    s.topics.push({ name, hits: Math.max(0, Number(t.hits) || 0), lastAt: text(t.lastAt, 40) || null })
    if (s.topics.length >= 80) break
  }
  const cards = Array.isArray(raw.cards) ? raw.cards : []
  for (const c of cards) {
    if (!c || typeof c !== 'object') continue
    const statement = text(c.statement, 800)
    if (!statement) continue
    s.cards.push({
      id: text(c.id, 60) || idOf('card:' + statement),
      kind: text(c.kind, 30) || 'self',
      topic: text(c.topic, 60),
      statement,
      evidence: text(c.evidence, 300),
      publishedAt: text(c.publishedAt, 80) || null,
      source: text(c.source, 20) || sourceFromUrl(text(c.evidence, 300)),
      confidence: Math.max(0, Math.min(1, Number(c.confidence) || 0.5)),
      score: clampInt(c.score, 0, 100, 0),
      feedback: text(c.feedback, 40),
      at: text(c.at, 40) || s.createdAt,
    })
    if (s.cards.length >= DEFAULT_SETTINGS.maxCards) break
  }
  const web = Array.isArray(raw.web) ? raw.web : []
  for (const w of web) {
    if (!w || typeof w !== 'object') continue
    const url = text(w.url, 1200)
    if (!url) continue
    s.web.push({
      id: text(w.id, 60) || idOf('web:' + url),
      topic: text(w.topic, 60),
      title: text(w.title, 300),
      url,
      snippet: text(w.snippet, 600),
      publishedAt: text(w.publishedAt, 80) || null,
      fetchedAt: text(w.fetchedAt, 40) || s.updatedAt,
      source: text(w.source, 20) || sourceFromUrl(url),
      risk: w.risk === true,
      riskWords: stringArray(w.riskWords, 6, 40),
      score: clampInt(w.score, 0, 100, 0),
      feedback: text(w.feedback, 40),
    })
    if (s.web.length >= DEFAULT_SETTINGS.maxWebItems) break
  }
  const alerts = Array.isArray(raw.alerts) ? raw.alerts : []
  for (const a of alerts) {
    if (!a || typeof a !== 'object') continue
    const title = text(a.title, 300)
    if (!title) continue
    s.alerts.push({
      id: text(a.id, 60) || idOf('alert:' + title),
      severity: a.severity === 'high' || a.severity === 'low' ? a.severity : 'medium',
      kind: text(a.kind, 20) || 'doubt',
      title,
      detail: text(a.detail, 1200),
      evidence: stringArray(a.evidence, 6, 1200),
      url: text(a.url, 1200) || null,
      at: text(a.at, 40) || s.updatedAt,
      ack: a.ack === true,
      key: text(a.key, 200),
      feedback: text(a.feedback, 40),
    })
    if (s.alerts.length >= DEFAULT_SETTINGS.maxAlerts) break
  }
  const rawFindings = Array.isArray(raw.findings) ? raw.findings : []
  for (const finding of rawFindings) {
    const clean = normalizeFinding(finding)
    if (!clean) continue
    s.findings.push(clean)
    if (s.findings.length >= DEFAULT_SETTINGS.maxFindings) break
  }
  if (raw.lastWatch && typeof raw.lastWatch === 'object') {
    s.lastWatch = {
      at: text(raw.lastWatch.at, 40) || null,
      fetched: Math.max(0, Number(raw.lastWatch.fetched) || 0),
      added: Math.max(0, Number(raw.lastWatch.added) || 0),
      findingsAdded: Math.max(0, Number(raw.lastWatch.findingsAdded) || 0),
      dropped: Math.max(0, Number(raw.lastWatch.dropped) || 0),
      sources: raw.lastWatch.sources && typeof raw.lastWatch.sources === 'object' ? raw.lastWatch.sources : {},
      dropReasons: raw.lastWatch.dropReasons && typeof raw.lastWatch.dropReasons === 'object' ? {
        freshness: Math.max(0, Number(raw.lastWatch.dropReasons.freshness) || 0),
        relevance: Math.max(0, Number(raw.lastWatch.dropReasons.relevance) || 0),
        duplicate: Math.max(0, Number(raw.lastWatch.dropReasons.duplicate) || 0),
        other: Math.max(0, Number(raw.lastWatch.dropReasons.other) || 0),
      } : { freshness: 0, relevance: 0, duplicate: 0, other: 0 },
      errors: stringArray(raw.lastWatch.errors, 4, 300),
    }
  } else {
    s.lastWatch = null
  }
  s.stats.turns = Math.max(0, Number(raw.stats?.turns) || 0)
  s.stats.cards = s.cards.length
  s.stats.web = s.web.length
  s.stats.alerts = s.alerts.length
  s.stats.findings = s.findings.length
  return s
}

export function createSession(id, meta = {}) {
  const at = nowIso()
  return {
    id,
    title: text(meta.title, 200),
    cwd: text(meta.cwd, 500),
    armed: false,
    armedAt: null,
    disabledAt: null,
    createdAt: text(meta.createdAt, 40) || at,
    updatedAt: text(meta.updatedAt, 40) || at,
    seenSeq: 0,
    seenCount: 0,
    lastScanAt: null,
    lastWebAt: null,
    lastError: '',
    topics: [],
    cards: [],
    web: [],
    alerts: [],
    findings: [],
    stats: { turns: 0, cards: 0, web: 0, alerts: 0, findings: 0 },
    lastWatch: null,
  }
}

export function ensureSession(state, id, meta = {}) {
  if (!state.sessions[id]) state.sessions[id] = createSession(id, meta)
  const s = state.sessions[id]
  if (meta.title) s.title = text(meta.title, 200)
  if (meta.cwd) s.cwd = text(meta.cwd, 500)
  if (meta.createdAt && !s.createdAt) s.createdAt = text(meta.createdAt, 40)
  if (meta.updatedAt) s.updatedAt = text(meta.updatedAt, 40)
  return s
}

export function idOf(value) {
  const input = String(value)
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

export function clip(value, max) {
  const chars = Array.from(String(value ?? ''))
  if (chars.length <= max) return { text: chars.join(''), clipped: false }
  return { text: chars.slice(0, Math.max(0, max - 1)).join('') + '…', clipped: true }
}

export function firstLine(value, max = 80) {
  const line = String(value ?? '').split('\n').find((v) => v.trim()) || ''
  return clip(line.trim(), max).text
}

export function splitSentences(value) {
  return String(value ?? '')
    .replace(/\r\n/g, '\n')
    .split(/(?<=[。！？!?；;])|\n+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

export function contentText(content) {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

function isRuntimeInjected(value) {
  const head = String(value ?? '').trimStart()
  if (!head) return false
  if (RUNTIME_MARKERS.some((m) => head.startsWith(m))) return true
  const probe = head.slice(0, 800)
  if (/automatically generated checkpoint|Plugin context from|AgentTeams message from|\[Source task |attempt_id|Current working directory:|Time sampled while preparing turn|The user changed the approval policy/i.test(probe)) return true
  if (/^\[(Plugin context|AgentTeams|Source task|System|System-reminder)/i.test(head)) return true
  return false
}

function eventTime(event) {
  const t = Number(event?.time)
  if (!Number.isFinite(t) || t <= 0) return nowIso()
  return new Date(t > 1e12 ? t : t * 1000).toISOString()
}

/**
 * 从 sessionQuery.readSurface 的快照里抽出用户/助手消息。
 * 只取 user/message 与 assistant/message 的文本块；跳过运行时注入。
 */
export function extractSurface(snapshot) {
  const events = Array.isArray(snapshot?.events) ? snapshot.events.slice() : []
  events.sort((a, b) => (Number(a?.seq) || 0) - (Number(b?.seq) || 0))
  const messages = []
  let maxSeq = 0
  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    const seq = Number(event.seq) || 0
    if (seq > maxSeq) maxSeq = seq
    if (event.type !== 'user/message' && event.type !== 'assistant/message') continue
    const data = event.data && typeof event.data === 'object' ? event.data : {}
    const message = data.message && typeof data.message === 'object' ? data.message : data
    const body = contentText(message.content)
    if (!body) continue
    if (event.type === 'user/message' && isRuntimeInjected(body)) continue
    messages.push({
      role: event.type === 'user/message' ? 'user' : 'assistant',
      seq,
      at: eventTime(event),
      text: clip(body, 20000).text,
    })
  }
  return { messages, maxSeq, userCount: messages.filter((m) => m.role === 'user').length }
}

export function cleanTopic(value) {
  return String(value ?? '')
    .replace(/[`"'“”「」]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 48)
}

const GENERIC_TOPICS = new Set([
  'bug','bugs','error','errors','fix','fixes','issue','issues','debug','test','tests','code','file','files','path','data',
  'true','false','null','undefined','http','https','json','html','api','id','yes','no','ok','await','async','promise',
  'function','const','return','import','export','node','npm','git','bash','shell','pwsh','cmd','tool','tools','call','calls',
  'args','result','results','output','input','step','steps','todo','plan','panel','locale','slot','slots','module','imports',
  'use','using','this','that','with','from','into','the','and','for','your','you','ops_glob','ops_bash','ops_read_files',
  'ops_grep','ops_load_sdk','insight_status','insight_learn','insight_doubt','insight_watch','ouroboros','dsh','deepseek',
  'harness','cowork','kimi','claude','gpt','ai','agent','string','number','boolean','object','class','void','print','console','log',
  '问题','任务','功能','系统','代码','文件','项目','版本','配置','错误','修复','检查','测试','修改','更新','完成','失败','成功',
  '需要','支持','使用','方法','内容','结果','数据','工具','平台','面板','插槽','通过','这个','那个','我们','你们','他们','可以','已经',
  '现在','因为','所以','但是','如果','然后','还是','就是','不是','没有','一个','什么','怎么','为什么','这样','那样','目前',
  '之前','之后','全部','一些','这种','那种','里面','外面','上面','下面','第一','第二','第三','第四','第一个','第二个','第三个',
  '第四个','首先','其次','最后','另外','而且','并且','或者','还有','只是','主要','相关','进行','出现','发现','知道','觉得',
  '认为','希望','想要','应该','必须','一定','可能','大概','比较','非常','特别','更加','最好','直接','正在','准备','开始','结束'
])

const DOMAIN_TERMS = [
  '手语双向交流','智能手语','手语识别','手语翻译','手语眼镜','手语系统','手语数据集','手语视频','手语',
  '训练平台','训练监控','训练历史','训练集','训练','数据集','数据增强','关键点','姿态识别','姿态','视频解码','视频',
  '帧','标注','词表','连续句','孤立词','字符错误率','准确率','推理','部署','实时','摄像头','模型','识别',
  'GlassTrain','MediaPipe','PyTorch','CTC','WER','CE-CSL','NationalCSL','新增CSL','新闻联播',
  'RTMPose','RTMW','YOLO','OpenPose','HRNet','ViTPose','MMPose','BERT','RoBERTa','Transformer','LLM','NLP',
  '视觉模型','视觉识别','姿态估计','双流融合','模型融合','多模型调度','手语训练',
  '疑点雷达','自学习','宽展学习','疑点提醒','右侧栏','插件入口','DSH 插件','会话上下文'
]

const PROJECT_TERMS = [
  '手语','手语识别','手语翻译','手语数据集','姿态估计','关键点','视觉模型','视觉识别',
  'NLP','自然语言处理','大模型','LLM','Transformer','BERT','RoBERTa','CTC','WER',
  'MediaPipe','RTMPose','RTMW','YOLO','OpenPose','HRNet','ViTPose','MMPose','mediapipe','transformers',
  'sign language','pose estimation','hand pose','vision transformer','natural language processing','large language model',
  '数据集','训练','模型融合','双流融合','多模型调度','手语训练',
]

const PROJECT_NEGATIVE = [
  '宝马','BMW','汽车','报价','试驾','螺丝','开户','银行','基金','股票','房产','彩票',
  '汉典','笔顺','词典','字典',
]

const MODEL_TERMS = [
  'RTMPose','RTMW','MediaPipe','YOLO','OpenPose','HRNet','ViTPose','MMPose',
  'Transformer','BERT','RoBERTa','LLM','大模型','NLP','视觉模型','姿态估计',
  '手部关键点','关键点','深度学习','神经网络','模型','算法','CTC','WER',
]

export const PROJECT_QUERIES = [
  { query: 'RTMPose 姿态估计 最新', topic: '姿态估计' },
  { query: 'MediaPipe 手部关键点 最新', topic: '视觉识别模型' },
  { query: '手语识别 翻译 模型 最新', topic: '手语识别' },
  { query: '手势识别 骨架 关键点 最新', topic: '视觉识别模型' },
]

export function isProjectRelevant(value) {
  const text = String(value || '')
  if (!text) return false
  if (PROJECT_NEGATIVE.some(function (word) { return text.indexOf(word) >= 0 })) return false
  return PROJECT_TERMS.some(function (word) { return text.indexOf(word) >= 0 })
}

export function parsePublishedAt(value) {
  const text = String(value || '').trim()
  if (!text) return 0
  const direct = Date.parse(text)
  if (Number.isFinite(direct)) return direct
  const months = ['1月','2月','3月','4月','5月','6月','7月','8月','9月','10月','11月','12月']
  const m = text.match(/(\d{1,2})\s*(1月|2月|3月|4月|5月|6月|7月|8月|9月|10月|11月|12月)\s*(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/)
  if (!m) return 0
  const month = months.indexOf(m[2]) + 1
  if (!month) return 0
  return Date.UTC(Number(m[3]), month - 1, Number(m[1]), Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0))
}

export function sourceFromUrl(value) {
  const url = String(value || '')
  if (/github\.com\/[^/\s]+\/[^/\s]+\/releases|api\.github\.com\/repos\/[^/\s]+\/[^/\s]+\/releases/i.test(url)) return 'github'
  if (/arxiv\.org\/(?:abs|pdf)\//i.test(url)) return 'arxiv'
  if (/huggingface\.co\/papers\//i.test(url)) return 'hf'
  if (/openalex\.org/i.test(url)) return 'openalex'
  return 'web'
}

const DIMENSION_RULES = {
  model_choice: [
    /model selection|model choice|choose (?:a |the )?model|which model|选型|选哪个|换模型|替代方案|模型选择/i,
    /compar(?:e|ison|ing)|versus|\bvs\.?\b|survey|综述|横评/i,
    /benchmark(?:ing)?\s+(?:of|models|detection|recognition)|benchmarking/i,
    /\b(?:rtmpose|rtmw|mediapipe|mmpose|openpose|hrnet|vitpose|yolo(?:v\d+)?|blazepose|wilor|movenet)\b|姿态估计模型|关键点模型/i,
    /backbone|主干|foundation model|预训练模型|pretrained|模型规模|scaling law/i,
  ],
  architecture: [
    /transformer|attention|注意力|self-attention|自注意力/i,
    /architecture|网络结构|模型结构|encoder|decoder|编码器|解码器|hidden layer|隐藏层|\blayers?\b/i,
    /\blstm\b|\bgru\b|\brnn\b|\btcn\b|temporal convolution|时序卷积|mamba|state.?space|状态空间|graph convolution|图卷积|\bgnn\b|\bgcn\b|spiking|脉冲/i,
    /fusion|融合|gated|门控|pooling|池化|keyframe|关键帧|tokenizer|tokenization|\bembedding\b|表示学习|representation learning/i,
  ],
  training: [
    /\bctc\b|connectionist temporal|loss|损失|optimizer|优化器|\bmuon\b|\badam\b|\bsgd\b|learning rate|学习率|scheduler|调度|warmup|weight decay|权重衰减/i,
    /fine.?tun|微调|pretrain|预训练|distill|蒸馏|augment|增强|regulariz|正则|dropout|curriculum|课程学习|self-supervised|自监督|semi-supervised|半监督|few-shot|少样本|zero-shot|meta-learning|元学习|joint training|联合训练|multi.?dataset|多数据集|blank penalty|beam search|解码/i,
  ],
  data: [
    /dataset|数据集|corpus|语料|annotation|标注|labeling|vocab|词表|\bgloss\b|signer|手语者|split|划分|dedup|去重|data quality|数据质量|清洗|采样|sampling|frame rate|帧率|keypoint cache|关键点缓存/i,
    /benchmark|评测|评价指标|protocol|\bwer\b|\bcer\b|准确率/i,
  ],
  deployment: [
    /edge|端侧|on-device|on device|embedded|嵌入式|mobile|移动端|眼镜|glasses|wearable|可穿戴|deploy|部署|jetson|tensorrt|\bonnx\b|openvino|\bnpu\b|移动设备/i,
    /lightweight|轻量|efficient|高效|efficiency|效率|quantiz|量化|prun|剪枝|compression|压缩|distill|蒸馏|real.?time|实时|streaming|流式|latency|延迟|throughput|吞吐|memory|显存|内存|功耗|flops|inference speed|推理加速|accelerat/i,
  ],
}

const DIMENSION_WHY = {
  model_choice: '属于模型选型层面的取舍，决定精度上限和后续训练/部署成本，不是单点小修。',
  architecture: '属于模型结构层面的设计，关系到手语关键点序列怎么融合、建模和输出。',
  training: '属于训练方法层面的调整，关系到收敛速度、WER 和跨数据集泛化。',
  data: '属于数据策略层面，关系到词表、划分和评测口径能否横向比较。',
  deployment: '属于端侧部署层面，关系到便携设备上的精度—延迟—内存取舍。',
}

const DIMENSION_ACTION = {
  model_choice: '全局建议：列入模型选型对比——把候选方案与当前「关键点 + 时序主干 + CTC」按 WER、参数量、推理延迟三项对照，再决定是否更换。',
  architecture: '全局建议：先评估结构可迁移性——看它的时序/融合/注意力模块能否接进现有「关键点 → 融合 → LSTM/CTC」链路，做一组小消融验证增益。',
  training: '全局建议：做一次训练策略对照——固定数据与结构，只改损失/优化器/增强，用验证集 WER 判断是否采用。',
  data: '全局建议：先对齐数据口径——核对词表、帧率、标注和划分方式，再决定是否并入 CE-CSL / NationalCSL / 新增 CSL 连续句的联合训练。',
  deployment: '全局建议：评估端侧取舍——量化/剪枝/蒸馏后的 WER 变化要和延迟、内存一起看，先在便携设备链路跑通实时推理。',
}

const DIMENSION_BRIDGE = {
  model_choice: '看它对比或推荐的模型，能不能作为关键点或识别主干的候选',
  architecture: '看它的结构设计能否接进现有「关键点 → 融合 → 时序主干 → CTC」链路',
  training: '看它的训练策略能否在现有训练平台上直接做对照实验',
  data: '看它的数据、词表与评测口径能否和现有 CSL 数据对齐',
  deployment: '看它的轻量化/实时性设计能否落到便携端',
}

const TITLE_SIGN_RE = /\bsign languages?\b|手语|sign (?:recognition|translation|production|spotting|segmentation|language recognition)|isolated sign|continuous sign|\b(?:asl|bsl|csl|isl|psl)\b|deaf signer/i
const TITLE_POSE_RE = /hand pose|hand keypoint|hand gesture|hand reconstruction|hand shape|hand skeleton|hand motion|hand tracking|gesture recognition|gesture|human pose|pose estimation|pose-heatmap|skeletal|skeleton|keypoint|rtmpose|rtmw|mediapipe|mmpose|openpose|hrnet|vitpose|wilor|手部|手势|关键点|姿态估计/i
const TECH_ANCHOR_RE = /model|learning|neural|network|recognition|translation|production|spotting|segmentation|detection|estimation|classification|dataset|benchmark|corpus|review|survey|transformer|lstm|mamba|ctc|keypoint|pose|gesture|skeleton|vision|video|image|algorithm|人工智能|模型|识别|翻译|数据集|算法/i
const DISCIPLINE_NOISE_RE = /phonolog|morpholog|syntax|linguistic|sociolinguistic|spell-out|proficiency|family communication|deaf adults|psycholog/i

export function inferDimensions(value) {
  const raw = String(value || '')
  if (!raw.trim()) return []
  const scored = []
  for (const guide of DIMENSION_GUIDES) {
    const rules = DIMENSION_RULES[guide.id] || []
    let hits = 0
    for (const rule of rules) {
      const flags = rule.flags.indexOf('g') >= 0 ? rule.flags : rule.flags + 'g'
      const matches = raw.match(new RegExp(rule.source, flags))
      if (matches) hits += matches.length
    }
    if (hits > 0) scored.push({ id: guide.id, hits: hits })
  }
  scored.sort(function (a, b) { return b.hits - a.hits })
  return scored.slice(0, 3).map(function (item) { return item.id })
}

export function classifyContentType(input) {
  const raw = input && typeof input === 'object' ? input : {}
  const source = String(raw.source || '').toLowerCase()
  const url = String(raw.url || '')
  const key = String(raw.key || '')
  const category = String(raw.category || '')
  if (key.indexOf('training:') === 0 || category === 'C7' || /^[a-z]:[\\/]/i.test(source) || source === '训练历史') return 'internal'
  if (source === 'github' || /github\.com\/[^/\s]+\/[^/\s]+/i.test(url) || category === 'C3') return 'repo'
  const text = [raw.title, raw.summary || raw.snippet, raw.intro].filter(Boolean).join(' ')
  const academic = source === 'arxiv' || source === 'hf' || source === 'openalex' || /arxiv\.org|huggingface\.co\/papers|openalex\.org/i.test(url)
  if (academic) return /dataset|benchmark|corpus|数据集|评测基准|词表/i.test(text) ? 'dataset' : 'paper'
  if (category === 'C2') return 'dataset'
  if (category === 'C4' || category === 'C5' || category === 'C6') return /dataset|数据集/i.test(text) ? 'dataset' : 'news'
  return 'news'
}

function fallbackDimensions(contentType) {
  if (contentType === 'paper') return ['architecture']
  if (contentType === 'repo') return ['deployment']
  if (contentType === 'dataset') return ['data']
  if (contentType === 'internal') return ['training']
  return []
}

function findingTextOf(raw) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const concepts = Array.isArray(r.concepts) ? r.concepts.map(function (c) { return c && c.term ? c.term : '' }).join(' ') : ''
  return [r.title, r.summary, r.intro, r.viewpoint, r.why, r.action, concepts].filter(Boolean).join(' ')
}

export function classifyFinding(finding) {
  if (!finding || typeof finding !== 'object') return finding
  const contentType = CONTENT_TYPES.indexOf(finding.contentType) >= 0 ? finding.contentType : classifyContentType(finding)
  let dimensions = Array.isArray(finding.dimensions)
    ? finding.dimensions.filter(function (d) { return PROJECT_DIMENSIONS.indexOf(d) >= 0 })
    : []
  if (!dimensions.length) dimensions = inferDimensions(findingTextOf(finding))
  if (!dimensions.length) dimensions = fallbackDimensions(contentType)
  finding.contentType = contentType
  finding.dimensions = Array.from(new Set(dimensions)).slice(0, 3)
  finding.macro = finding.dimensions.length > 0 && contentType !== 'internal'
  return finding
}

export function isBigPictureRelevant(item) {
  if (!item || !item.url) return false
  const text = String(item.title || '') + ' ' + String(item.snippet || '')
  if (!text.trim()) return false
  if (JUNK_TITLE_RE.test(text) || isJunkUrl(item.url)) return false
  if (PROJECT_NEGATIVE.some(function (word) { return text.indexOf(word) >= 0 })) return false
  if (STALE_CONTENT_RE.test(text)) return false
  const source = String(item.source || sourceFromUrl(item.url))
  if (source === 'github') return /mediapipe|mmpose|rtmpose|rtmw|sign|手语|pose|keypoint|gesture|skeleton/i.test(text)
  const title = cleanRawTitle(item.title)
  if (!title || DISCIPLINE_NOISE_RE.test(title)) return false
  if (TITLE_POSE_RE.test(title)) return true
  if (TITLE_SIGN_RE.test(title)) return TECH_ANCHOR_RE.test(text)
  return false
}

export function buildBigPicture(findings) {
  const list = Array.isArray(findings) ? findings : []
  return DIMENSION_GUIDES.map(function (guide) {
    const items = list.filter(function (f) {
      return f && f.status !== 'dismissed' && f.macro === true && Array.isArray(f.dimensions) && f.dimensions.indexOf(guide.id) >= 0
    }).sort(function (a, b) {
      const sa = Number(a.score) || 0
      const sb = Number(b.score) || 0
      if (sb !== sa) return sb - sa
      return (Date.parse(b.lastSeenAt || b.updatedAt || '') || 0) - (Date.parse(a.lastSeenAt || a.updatedAt || '') || 0)
    })
    return {
      id: guide.id,
      label: guide.label,
      question: guide.question,
      focus: guide.focus,
      count: items.length,
      items: items.slice(0, 3).map(function (f) {
        return { id: f.id, title: f.title, contentType: f.contentType, score: f.score, action: f.action, url: f.url }
      }),
    }
  })
}

export function isFreshPublished(value, now, maxAgeDays) {
  const published = parsePublishedAt(value)
  if (!published) return false
  const current = Number.isFinite(now) ? now : Date.now()
  const days = Number.isFinite(maxAgeDays) ? maxAgeDays : DEFAULT_SETTINGS.maxAgeDays
  const age = current - published
  return age >= -2 * 86400000 && age <= days * 86400000
}

export const EVERGREEN_RE = /(教程|入门|是什么|一文读懂|全攻略|攻略|下载|注册|官网|安装|课程|百科|简介|学习|基础|速成|指南|手册|文档|说明书|实验室|首页|主页|导航|论坛|社区|博客|公众号|素材|图片|字体|插画|视觉中国|重新定义|详解|原理|综述|解读|剖析|横评|选型|入门到精通)/i

export const STALE_CONTENT_RE = /(DeepSeek-R1|R1 正式版|o1 正式版|2025年|2024年|2023年|GPT-4(?!o)|GPT-3|Llama ?2|YOLOv5|OpenPose|BERT-base|ResNet50)/i

export const WEB_TOPIC_TERMS = {
  '视觉识别模型': ['视觉','图像','检测','分割','姿态','关键点','RTMPose','MediaPipe','mediapipe','YOLO','OpenPose','HRNet','ViTPose','MMPose','CNN','ViT','手势','手语','摄像头','vision','detection','segmentation','sign language','hand pose'],
  '姿态估计': ['姿态','关键点','RTMPose','RTMW','MMPose','MediaPipe','OpenPose','HRNet','YOLO','手部','骨骼','关节','pose','keypoint'],
  'NLP 模型': ['NLP','自然语言','语言模型','大模型','LLM','Transformer','transformers','BERT','GPT','文本','翻译','语义','language model','natural language'],
  '手语识别': ['手语','sign language'],
  '手语训练': ['手语','sign language'],
  'RTMW': ['RTMW'],
}

export function isWebTopicRelevant(topic, text) {
  const terms = WEB_TOPIC_TERMS[cleanTopic(topic)]
  if (!terms) return false
  const value = String(text || '')
  return terms.some(function (term) { return value.indexOf(term) >= 0 })
}

const JUNK_HOSTS = [
  'dictionary.cambridge.org','baike.baidu.com','zhidao.baidu.com','quora.com','weblio','merriam-webster.com',
  'iciba.com','youdao.com','zhihu.com','freedictionary.com','dict.cn','hanyu.baidu.com','bugndev.web.app'
]

const JUNK_TITLE_RE = /英文单词|词典|在线翻译|翻译网站|是什么意思|百科|知乎|Quora|Cambridge|Merriam|Weblio|爱词霸|有道|OPS电脑|OPS是什么/i
const TOOL_NOISE_RE = /已调用工具|运行了代码|正在调用|正在分析|已停止|已重试|已写入文件|已读取|后台任务|等待|正在读取|已安装|已创建|已修改文件|已提交|已保存|已拉取|已加载/i
const CONCRETE_RE = /([A-Za-z]:[\\/]|\/[\w.-]+\/|\bnode\b|\bnpm\b|\bpnpm\b|\bpython\b|\bgit\b|\bpwsh\b|\d+\s*\/\s*\d+|v?\d+\.\d+\.\d+|@local\/|\b[A-Za-z_$][\w$]*\s*\(|\d+\s*(秒|分钟|小时|天|ms|MB|KB|GB|%))/i

function isJunkUrl(url) {
  const value = String(url || '').toLowerCase()
  if (!value) return false
  return JUNK_HOSTS.some(function (host) { return value.indexOf(host) >= 0 })
}

export function isChineseText(value) {
  const text = String(value || '')
  const cjk = (text.match(/[\u4e00-\u9fa5]/g) || []).length
  const compact = text.replace(/\s+/g, '')
  return cjk >= 4 && cjk / Math.max(1, compact.length) >= 0.15
}

export function isGenericTopic(value) {
  return GENERIC_TOPICS.has(cleanTopic(value).toLowerCase())
}

const TOPIC_STOPWORDS = new Set([
  'plugin','plugins','context','contexts','list','lists','only','batch','core','dependencies','per-call','percall',
  'attempt','attempts','source','sources','task','tasks','message','messages','agent','agents','teams','checkpoint',
  'runtime','system','reminder','output','input','call','calls','search','watch','learn','status','panel','slot','slots',
  'summary','result','results','error','errors','warning','warnings','instruction','instructions','preference',
  'preferences','handoff','conversation','conversations','session','sessions','event','events','thought','thinking',
])

const GENERIC_DOMAIN_TOPICS = new Set([
  '模型','训练','数据集','视频','帧','标注','推理','部署','实时','摄像头','识别','姿态','关键点','训练集',
])

const KNOWN_ENGLISH_TOPICS = new Set([
  'rtmpose','rtmw','mediapipe','yolo','openpose','hrnet','vitpose','mmpose','transformer','transformers',
  'bert','roberta','llm','nlp','ctc','wer','ce-csl','nationalcsl','glasstrain','csl',
])

export function isSearchableTopic(value) {
  const t = cleanTopic(value)
  if (!t) return false
  if (t.length > 48) return false
  const lower = t.toLowerCase()
  const exact = DOMAIN_TERMS.find(function (term) { return term.toLowerCase() === lower })
  if (exact) return !GENERIC_DOMAIN_TOPICS.has(lower)
  if (TOPIC_STOPWORDS.has(lower)) return false
  if (/[·×（）()【】\[\]@/\\=]/.test(t) || t.indexOf('.') >= 0) return false
  if (/^(比如|例如|增加|添加|支持|需要|可以|当前|这个是|那个是)/.test(t)) return false
  if (/^[a-z]+[A-Z][A-Za-z0-9]*$/.test(t)) return false
  if (/^(load|pass|fail|live|state|runtime|error|test|code|file|path|data)$/i.test(t)) return false
  if (GENERIC_TOPICS.has(lower)) return false
  if (/^(ops_|insight_|await\s|tools\.|path$|bug$|error$|fix$)/i.test(t)) return false
  if (/[的了把是在和与就都还也吗呢吧啊]$/.test(t)) return false
  if (/^[A-Za-z0-9_.@/-]+$/.test(t)) {
    if (t.length < 4) return false
    if (KNOWN_ENGLISH_TOPICS.has(lower)) return true
    if (/^[a-z][a-z0-9_-]*$/.test(t)) return false
    return false
  }
  const hasDomain = DOMAIN_TERMS.some(function (term) { return lower.includes(term.toLowerCase()) }) || KNOWN_ENGLISH_TOPICS.has(lower)
  if (!hasDomain) return false
  if (/^[\u4e00-\u9fa5]+$/.test(t)) {
    if (t.length > 8) return false
    if (/[的了着过把被是在和与就都还也吗呢吧啊要需跟对从到为以及或但而则其此该]/.test(t)) return false
    return t.length >= 2 && !GENERIC_TOPICS.has(t)
  }
  return t.length >= 3 && !GENERIC_TOPICS.has(lower)
}

export function domainContext(topics) {
  const all = (topics || []).join(' ')
  if (/手语|识别|训练|数据集|姿态|视频|WER|CTC|模型/.test(all)) return '手语'
  return ''
}

export function cleanStatement(value) {
  let s = String(value || '').replace(/\r\n/g, '\n').trim()
  if (!s) return ''
  if (/^#{1,6}\s/.test(s) || /^\|/.test(s) || /^[-*]\s*$/.test(s)) return ''
  s = s.replace(/^\s*(?:[-*+]|\d+[.)、])\s+/, '')
  s = s.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
  s = s.replace(/[*_\x60>#|]/g, '')
  s = s.replace(/\s+/g, ' ').trim()
  if (!s || s.length < 8 || s.length > 220) return ''
  if (TOOL_NOISE_RE.test(s)) return ''
  return s
}

export function isConcreteFact(value) {
  const s = String(value || '')
  if (!s) return false
  if (CONCRETE_RE.test(s)) return true
  return DOMAIN_TERMS.some(function (term) { return s.indexOf(term) >= 0 })
}

export function isSpecificFact(value) {
  const s = String(value || '')
  if (!s) return false
  if (CONCRETE_RE.test(s)) return true
  return /(RTMPose|RTMW|MediaPipe|YOLO|OpenPose|HRNet|ViTPose|MMPose|CTC|WER|Transformer|BERT|RoBERTa|LLM|双流融合|模型融合|DeepSeek|Qwen|Llama)/.test(s)
}

export function extractTopics(value) {
  const raw = String(value || '')
  const out = []
  function add(candidate) {
    const t = cleanTopic(candidate)
    if (!t || !isSearchableTopic(t) || out.indexOf(t) >= 0) return
    out.push(t)
  }
  let m
  for (m of raw.matchAll(/\x60([^\x60\n]{2,48})\x60/g)) add(m[1])
  for (m of raw.matchAll(/[「“"]([^「」“”"\n]{2,32})[」”"]/g)) add(m[1])
  const terms = DOMAIN_TERMS.slice().sort(function (a, b) { return b.length - a.length })
  for (const term of terms) {
    if (raw.indexOf(term) >= 0) add(term)
  }
  for (m of raw.matchAll(/([\u4e00-\u9fa5]{2,10}(?:模型|训练|数据集|插件|平台|系统|接口|版本|功能|项目|脚本|配置|终端|浏览器|笔记本|任务|流程|代码|方案|服务|右侧栏|面板|插槽|雷达|提醒|学习|识别|姿态|视频|数据))/g)) add(m[1])
  for (const part of raw.split(/[，。！？；：、\s,.;:!?()（）\[\]【】《》<>]+/)) {
    const p = part.trim()
    if (p.length >= 2 && p.length <= 10 && /^[\u4e00-\u9fa5]+$/.test(p) && !GENERIC_TOPICS.has(p)) add(p)
  }
  for (m of raw.matchAll(/(?:^|[^A-Za-z0-9_])([A-Za-z][A-Za-z0-9_.@/-]{3,40})(?=$|[^A-Za-z0-9_])/g)) {
    const t = m[1]
    if (/^[A-Z]/.test(t) || /[A-Z].*[A-Z]/.test(t)) add(t)
  }
  return out.slice(0, 8)
}

export function extractTopic(value) {
  const topics = extractTopics(value)
  return topics.length ? topics[0] : ''
}

export function learnFromMessages(messages, options = {}) {
  const maxCards = clampInt(options.maxCards, 1, 20, 8)
  const cards = []
  const topicHits = new Map()
  const seen = new Set()
  let topTopics = []
  function addCard(statement, msg) {
    if (cards.length >= maxCards) return
    const clean = cleanStatement(statement)
    if (!clean) return
    const key = clean.replace(/\s+/g, '').toLowerCase().slice(0, 140)
    if (seen.has(key)) return
    let topic = ''
    for (const t of topTopics) {
      if (clean.indexOf(t) >= 0) { topic = t; break }
    }
    if (!topic) topic = extractTopic(clean)
    if (!topic && topTopics.length) topic = topTopics[0]
    if (!isSearchableTopic(topic)) return
    seen.add(key)
    cards.push({
      id: idOf('card:' + key),
      kind: 'self',
      topic: topic,
      statement: clip(clean, 180).text,
      evidence: msg.role === 'user' ? '对话·用户任务' : '对话·助手结论',
      confidence: msg.role === 'user' ? 0.7 : 0.62,
      at: msg.at || nowIso(),
    })
  }
  const userMsgs = messages.filter(function (m) { return m && m.role === 'user' && m.text && !isRuntimeInjected(m.text) })
  for (const msg of userMsgs) {
    for (const topic of extractTopics(msg.text)) topicHits.set(topic, (topicHits.get(topic) || 0) + 1)
  }
  if (!topicHits.size) {
    for (const msg of messages) {
      if (!msg || !msg.text) continue
      for (const topic of extractTopics(msg.text)) topicHits.set(topic, (topicHits.get(topic) || 0) + 1)
    }
  }
  topTopics = Array.from(topicHits.entries()).sort(function (a, b) { return b[1] - a[1] }).map(function (entry) { return entry[0] })
  if (userMsgs.length) addCard(userMsgs[userMsgs.length - 1].text.slice(0, 220), userMsgs[userMsgs.length - 1])
  if (userMsgs.length > 1) addCard(userMsgs[userMsgs.length - 2].text.slice(0, 220), userMsgs[userMsgs.length - 2])
  const domainSeen = new Set()
  for (const msg of messages) {
    if (!msg || !msg.text || cards.length >= maxCards) continue
    for (const sentence of splitSentences(msg.text)) {
      if (cards.length >= maxCards) break
      const clean = cleanStatement(sentence)
      if (!clean || clean.length < 12) continue
      if (!PROJECT_TERMS.some(function (term) { return clean.indexOf(term) >= 0 })) continue
      if (!isSpecificFact(clean)) continue
      if (/网络关注|疑点雷达|Bing|RSS|面板|卡片|右侧栏|自学习/.test(clean)) continue
      const key = clean.replace(/\s+/g, '').toLowerCase().slice(0, 140)
      if (domainSeen.has(key) || seen.has(key)) continue
      domainSeen.add(key)
      addCard(clean, msg)
    }
  }
  for (let i = messages.length - 1; i >= 0 && cards.length < maxCards; i -= 1) {
    const msg = messages[i]
    if (!msg || msg.role !== 'assistant' || !msg.text) continue
    for (const sentence of splitSentences(msg.text)) {
      if (cards.length >= maxCards) break
      const clean = cleanStatement(sentence)
      if (!clean || !isSpecificFact(clean)) continue
      addCard(clean, msg)
    }
  }
  return { cards: cards.slice(0, maxCards), topics: topTopics.slice(0, 6) }
}

export function topicQueries(topic, options = {}) {
  const t = cleanTopic(topic)
  if (!isSearchableTopic(t)) return []
  const domain = options && typeof options.domain === 'string' ? options.domain.trim() : ''
  const prefix = domain && t.indexOf(domain) < 0 ? domain + ' ' : ''
  return [prefix + t + ' 最新 进展 问题', prefix + t + ' 风险 兼容 弃用']
}


function metaContent(html, key) {
  const escaped = String(key).replace(/[.*+?^$()|[\]\\]/g, '\\$&')
  const tag = new RegExp("<meta[^>]+(?:property|name)=['\"]" + escaped + "['\"][^>]*>", 'i').exec(String(html || ''))
  if (!tag) return ''
  const content = tag[0].match(/content=["']([^"']*)["']/i)
  return content ? decodeXml(content[1]) : ''
}

function extractElementById(html, id) {
  const input = String(html || '')
  let at = input.indexOf('id="' + id + '"')
  if (at < 0) at = input.indexOf("id='" + id + "'")
  if (at < 0) return ''
  const start = input.lastIndexOf('<div', at)
  if (start < 0) return ''
  const openEnd = input.indexOf('>', start)
  if (openEnd < 0) return ''
  const re = /<\/?div\b[^>]*>/gi
  re.lastIndex = openEnd + 1
  let depth = 1
  let match
  while ((match = re.exec(input))) {
    if (/^<\/div/i.test(match[0])) depth -= 1
    else depth += 1
    if (depth === 0) return input.slice(openEnd + 1, match.index)
  }
  return input.slice(openEnd + 1)
}

function extractElementByTag(html, tag) {
  const input = String(html || '')
  const open = new RegExp('<' + tag + '\\b[^>]*>', 'i').exec(input)
  if (!open) return ''
  const re = new RegExp('<\\/?' + tag + '\\b[^>]*>', 'gi')
  re.lastIndex = open.index + open[0].length
  let depth = 1
  let match
  while ((match = re.exec(input))) {
    if (new RegExp('^<\\/' + tag + '\\b', 'i').test(match[0])) depth -= 1
    else depth += 1
    if (depth === 0) return input.slice(open.index + open[0].length, match.index)
  }
  return input.slice(open.index + open[0].length)
}

export function htmlToText(value) {
  return decodeXml(String(value || ''))
    .replace(/\*\*/g, '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|main|h[1-6]|li|tr|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#160;/g, ' ')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/unset\s+unset/gi, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .split('\n')
    .map(function (line) { return line.trim() })
    .filter(function (line) { return line.length > 0 })
    .join('\n')
    .trim()
}

export function extractHtmlArticle(html, url) {
  const input = String(html || '')
  let title = metaContent(input, 'og:title') || metaContent(input, 'twitter:title')
  if (!title) {
    const found = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(input)
    if (found) title = decodeXml(found[1])
  }
  title = htmlToText(title).replace(/\s*[-_|]\s*(微信公众平台|微信|知乎|CSDN|简书|搜狐|新浪).*$/i, '').trim()
  const description = htmlToText(metaContent(input, 'og:description') || metaContent(input, 'description'))
  let content = extractElementById(input, 'js_content')
  if (!content) content = extractElementByTag(input, 'article')
  if (!content) content = extractElementByTag(input, 'main')
  if (!content) content = extractElementByTag(input, 'body') || input
  let text = htmlToText(content)
  if (text.length < 80 && description) text = description
  let host = ''
  try { host = new URL(url).hostname } catch { host = '' }
  return { title: title || url, description: description, text: text, url: url, host: host }
}

export const ALGORITHM_NOTES = [
  {
    key: 'dqnoa',
    name: 'DQNOA（Deep Q-Network Optimization Algorithm）',
    aliases: ['DQNOA', 'Deep Q-Network Optimization Algorithm', '深度Q网络优化算法', '深度 Q 网络优化算法'],
    oneLine: '文章提出的一种元启发式优化算法，灵感来自 DQN：用神经网络从 9 种启发式算子中选择搜索策略，并用种群调控保持多样性；它不是直接训练一个玩游戏的动作网络。',
    points: [
      '三部分：9 种启发式算子组成的动作空间、DQN 智能体、种群调控机制。',
      'DQN 智能体以个体位置为状态，输出 9 个动作的 Q 值，并用搜索反馈在线训练。',
      '和标准 DQN 的区别：动作是“选哪种搜索算子”，奖励来自优化过程，不是游戏分数。',
      '种群调控：剔除适应度重复的冗余个体，并动态缩减种群规模，维持多样性。',
    ],
    source: '文章摘录 + 通用解释',
  },
  {
    key: 'dqn',
    name: 'DQN（Deep Q-Network，深度 Q 网络）',
    aliases: ['DQN', 'Deep Q-Network', '深度Q网络', '深度 Q 网络'],
    oneLine: 'DQN 用神经网络代替 Q 表：输入状态，输出每个动作的 Q 值，再用 Q-learning 的目标更新网络。',
    points: [
      '经验回放：把历史 (状态, 动作, 奖励, 下一状态) 存进缓冲区，随机抽样训练，减少样本相关性。',
      '目标网络：用一份延迟更新的网络计算目标 Q，避免目标跟着当前网络一起抖动。',
      'ε-greedy 探索：以一定概率随机试动作，其余时间选 Q 值最大的动作。',
      '适合离散动作；连续控制通常改用 DDPG、SAC 或 PPO。',
    ],
    source: '通用解释',
  },
  {
    key: 'qlearning',
    name: 'Q-learning',
    aliases: ['Q-learning', 'Q learning', 'Q学习', 'Q 学习'],
    oneLine: 'Q-learning 用一张 Q 表记录“在状态 s 做动作 a 的长期价值”，再用奖励不断更新这张表。',
    points: ['不依赖环境模型，靠试错更新。', 'Q 表太大时，用神经网络近似，就变成 DQN。'],
    source: '通用解释',
  },
  {
    key: 'ppo',
    name: 'PPO（Proximal Policy Optimization）',
    aliases: ['PPO', 'Proximal Policy Optimization'],
    oneLine: 'PPO 直接优化策略，并限制每次更新的幅度，训练比原始策略梯度更稳。',
    points: ['适合连续和离散动作。', '常见于机器人和游戏智能体。'],
    source: '通用解释',
  },
  {
    key: 'cnn',
    name: 'CNN（卷积神经网络）',
    aliases: ['CNN', '卷积神经网络', 'Convolutional Neural Network'],
    oneLine: 'CNN 用卷积核在图像上滑动提取局部特征，适合图片、视频帧和关键点热图。',
    points: ['局部感受野 + 权重共享，参数比全连接少。', '常和姿态估计、手部检测、图像分类搭配。'],
    source: '通用解释',
  },
  {
    key: 'transformer',
    name: 'Transformer',
    aliases: ['Transformer', '自注意力', 'Self-Attention'],
    oneLine: 'Transformer 用自注意力让每个位置直接看其他位置，擅长长序列和并行计算。',
    points: ['是 BERT、GPT、LLM 的基础结构。', '在视觉里也有 ViT、DETR 等变体。'],
    source: '通用解释',
  },
  {
    key: 'bert',
    name: 'BERT',
    aliases: ['BERT', 'Bidirectional Encoder Representations'],
    oneLine: 'BERT 是 Transformer 编码器，用“遮住一个词再猜”和“判断两句是否相邻”做预训练。',
    points: ['擅长文本理解、分类、抽取。', '不是自回归生成模型；生成通常用 GPT 类模型。'],
    source: '通用解释',
  },
  {
    key: 'lstm',
    name: 'LSTM（长短期记忆网络）',
    aliases: ['LSTM', '长短期记忆', 'Long Short-Term Memory'],
    oneLine: 'LSTM 用门控结构记住长序列里的重要信息，适合语音、视频和手语序列建模。',
    points: ['输入门、遗忘门、输出门控制信息流。', '比普通 RNN 更不容易梯度消失。'],
    source: '通用解释',
  },
  {
    key: 'gan',
    name: 'GAN（生成对抗网络）',
    aliases: ['GAN', '生成对抗网络', 'Generative Adversarial Network'],
    oneLine: 'GAN 让生成器和判别器互相对抗：生成器造假样本，判别器分辨真假。',
    points: ['可做图像/视频生成。', '训练不稳定是常见问题。'],
    source: '通用解释',
  },
  {
    key: 'yolo',
    name: 'YOLO（目标检测）',
    aliases: ['YOLO', 'You Only Look Once'],
    oneLine: 'YOLO 把目标检测当成一次回归：一次前向就输出框和类别，速度快。',
    points: ['适合实时摄像头/视频。', '手部、人体检测常用。'],
    source: '通用解释',
  },
  {
    key: 'mediapipe',
    name: 'MediaPipe',
    aliases: ['MediaPipe', 'Mediapipe'],
    oneLine: 'MediaPipe 是 Google 的跨平台视觉流水线，自带手部、姿态、人脸等关键点模型。',
    points: ['适合端侧实时推理。', '手语项目常拿它做手部关键点提取。'],
    source: '通用解释',
  },
  {
    key: 'ctc',
    name: 'CTC（Connectionist Temporal Classification）',
    aliases: ['CTC', 'Connectionist Temporal Classification', '联结时序分类'],
    oneLine: 'CTC 解决“输入帧和输出词不等长”的对齐问题，常用于语音识别和手语连续句识别。',
    points: ['训练时不需要逐帧对齐标签。', '解码时合并重复字符并去掉 blank。'],
    source: '通用解释',
  },
]

export function detectAlgorithmNotes(value, limit = 3) {
  const text = String(value || '').toLowerCase()
  if (!text) return []
  const found = []
  for (const note of ALGORITHM_NOTES) {
    if (note.aliases.some(function (alias) { return text.indexOf(alias.toLowerCase()) >= 0 })) found.push(note)
  }
  return found.slice(0, limit)
}

export function answerAlgorithmTopic(value) {
  const note = detectAlgorithmNotes(value, 1)[0]
  if (!note) return null
  return {
    kind: 'topic',
    title: note.name,
    summary: note.oneLine,
    keyPoints: note.points.slice(0, 5),
    algorithms: [note],
    url: null,
    host: '本地算法说明',
  }
}

const ARTICLE_AD_RE = /(免费获取|点赞|推荐|关注公众号|扫码|二维码|课程|报名|私信|广告|公众号|投稿|版权|转载|阅读原文|PS[:：]|Ps[:：])/i

export function pickArticleKeyPoints(value, limit = 5) {
  const sentences = splitSentences(value)
  const ranked = []
  for (let index = 0; index < sentences.length; index += 1) {
    const sentence = sentences[index].replace(/\s+/g, ' ').trim()
    if (!sentence) continue
    if (/^unset\b/i.test(sentence) || /^(一|二|三|四|五|六|七|八|九|十)[、.．]/.test(sentence)) continue
    if (sentence.length < 16 || sentence.length > 260) continue
    if (ARTICLE_AD_RE.test(sentence)) continue
    let score = 0
    if (/DQNOA|DQN|算法|优化|智能体|动作空间|经验回放|目标网络|Q\s*值|奖励|种群|算子|收敛|训练/i.test(sentence)) score += 8
    if (index < Math.max(3, Math.ceil(sentences.length * 0.2))) score += 4
    if (/是一种|定义为|包括|由.*组成|分为|步骤|流程|思想|核心|框架/i.test(sentence)) score += 3
    if (sentence.length >= 40 && sentence.length <= 170) score += 2
    if (/作者|期刊|发表|SCI|论文/i.test(sentence)) score += 1
    ranked.push({ sentence: sentence, index: index, score: score })
  }
  ranked.sort(function (a, b) { return b.score - a.score || a.index - b.index })
  const picked = []
  const seen = new Set()
  for (const row of ranked) {
    const key = row.sentence.slice(0, 36)
    if (seen.has(key)) continue
    seen.add(key)
    picked.push(row)
    if (picked.length >= limit) break
  }
  picked.sort(function (a, b) { return a.index - b.index })
  return picked.map(function (row) { return row.sentence })
}

export function summarizeArticle(article) {
  const title = String(article && article.title ? article.title : '未命名文章')
  const text = String(article && article.text ? article.text : '')
  const description = String(article && article.description ? article.description : '')
  const notes = detectAlgorithmNotes(title + '\n' + text, 2)
  const keyPoints = pickArticleKeyPoints(text, 5)
  const dqnoa = notes.find(function (note) { return note.key === 'dqnoa' })
  const dqn = notes.find(function (note) { return note.key === 'dqn' })
  const articlePoints = keyPoints.filter(function (sentence) {
    return /DQNOA|DQN|动作空间|种群|算子|Q\s*值|经验回放|目标网络|智能体/i.test(sentence)
  }).slice(0, 4)
  const algorithms = notes.map(function (note) {
    const copy = Object.assign({}, note, { points: note.points.slice(0, 6) })
    if (note.key === 'dqnoa' && articlePoints.length) {
      copy.points = Array.from(new Set(note.points.concat(articlePoints))).slice(0, 6)
      copy.source = '文章摘录 + 通用解释'
    }
    return copy
  })
  let summary = ''
  if (dqnoa) {
    summary = '这篇文章介绍 DQNOA：它把 DQN 的 Q 值决策用在“选哪种搜索算子”上，而不是直接训练一个玩游戏的动作网络。简单说，DQN 智能体看当前位置，从 9 种算子里选一个，搜索反馈当奖励，再用种群调控保持多样性。'
  } else if (dqn) {
    summary = dqn.oneLine
  } else if (keyPoints.length) {
    summary = keyPoints.slice(0, 2).join(' ')
  } else {
    summary = description || '文章正文较短，暂时没有提炼出足够内容。'
  }
  if (description && !keyPoints.length) summary = description
  return {
    kind: 'article',
    title: title,
    url: article && article.url ? article.url : '',
    host: article && article.host ? article.host : '',
    summary: summary,
    keyPoints: keyPoints.slice(0, 5),
    algorithms: algorithms,
    textLength: text.length,
    fetchedAt: nowIso(),
  }
}

export function parseArxiv(xml, limit = 8) {
  const input = String(xml ?? '')
  const items = []
  const re = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi
  let match
  while ((match = re.exec(input)) && items.length < limit) {
    const block = match[1]
    const title = stripHtml(decodeXml(readTag(block, 'title')))
    const id = decodeXml(readTag(block, 'id')).trim()
    if (!title || !id) continue
    const summary = stripHtml(decodeXml(readTag(block, 'summary')))
    const published = decodeXml(readTag(block, 'published')).trim() || decodeXml(readTag(block, 'updated')).trim()
    items.push({
      title: clip(title, 300).text,
      url: id,
      snippet: clip(summary, 600).text,
      publishedAt: published || null,
    })
  }
  return items
}

function openAlexAbstract(index) {
  if (!index || typeof index !== 'object') return ''
  const words = []
  for (const [word, positions] of Object.entries(index)) {
    if (!Array.isArray(positions)) continue
    for (const position of positions) {
      if (Number.isInteger(position) && position >= 0) words[position] = word
    }
  }
  return words.filter(Boolean).join(' ')
}

export function parseOpenAlex(data, limit = 8) {
  const results = Array.isArray(data && data.results) ? data.results : Array.isArray(data) ? data : []
  const items = []
  for (const work of results) {
    if (!work || typeof work !== 'object') continue
    const title = stripHtml(String(work.title || work.display_name || ''))
    if (!title) continue
    const url = String((work.primary_location && work.primary_location.landing_page_url) || work.doi || work.id || '').trim()
    if (!url) continue
    const published = String(work.publication_date || work.published_date || '').trim()
    const abstract = stripHtml(openAlexAbstract(work.abstract_inverted_index))
    items.push({
      title: clip(title, 300).text,
      url: url,
      snippet: clip(abstract, 600).text,
      publishedAt: published ? published + 'T00:00:00.000Z' : null,
    })
    if (items.length >= limit) break
  }
  return items
}

export function parseRss(xml, limit = 8) {
  const input = String(xml ?? '')
  const items = []
  const re = /<item\b[^>]*>([\s\S]*?)<\/item>/gi
  let match
  while ((match = re.exec(input)) && items.length < limit) {
    const block = match[1]
    const title = stripHtml(decodeXml(readTag(block, 'title')))
    const link = decodeXml(readTag(block, 'link')).trim()
    if (!title || !link) continue
    items.push({
      title: clip(title, 300).text,
      url: link,
      snippet: clip(stripHtml(decodeXml(readTag(block, 'description'))), 400).text,
      publishedAt: decodeXml(readTag(block, 'pubDate')).trim() || null,
    })
  }
  return items
}

function readTag(block, name) {
  const cdata = new RegExp(`<${name}[^>]*>\\s*<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>\\s*<\\/${name}>`, 'i').exec(block)
  if (cdata) return cdata[1]
  const plain = new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i').exec(block)
  return plain ? plain[1] : ''
}

export function decodeXml(value) {
  return String(value ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
}

export function stripHtml(value) {
  return String(value ?? '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function riskHits(value) {
  const lower = String(value ?? '').toLowerCase()
  return RISK_WORDS.filter((word) => lower.includes(word.toLowerCase()))
}

export function positiveHits(value) {
  return String(value ?? '').match(POSITIVE_RE) ? [String(value).match(POSITIVE_RE)[0]] : []
}

export function negativeHits(value) {
  return String(value ?? '').match(NEGATIVE_RE) ? [String(value).match(NEGATIVE_RE)[0]] : []
}

export function sameTopic(a, b) {
  const x = cleanTopic(a).toLowerCase()
  const y = cleanTopic(b).toLowerCase()
  if (!x || !y) return false
  return x === y || x.includes(y) || y.includes(x)
}

export function mergeCards(session, cards, maxCards = DEFAULT_SETTINGS.maxCards) {
  const seen = new Set(session.cards.map((c) => c.statement.replace(/\s+/g, '').toLowerCase().slice(0, 140)))
  const added = []
  for (const card of cards) {
    if (!card || !card.statement) continue
    const key = card.statement.replace(/\s+/g, '').toLowerCase().slice(0, 140)
    if (seen.has(key)) continue
    seen.add(key)
    session.cards.push(card)
    added.push(card)
  }
  if (session.cards.length > maxCards) session.cards = session.cards.slice(session.cards.length - maxCards)
  session.stats.cards = session.cards.length
  return added
}

export function mergeTopics(session, names) {
  const at = nowIso()
  for (const name of names) {
    const topic = cleanTopic(name)
    if (!topic) continue
    const found = session.topics.find((t) => t.name.toLowerCase() === topic.toLowerCase())
    if (found) {
      found.hits += 1
      found.lastAt = at
    } else {
      session.topics.push({ name: topic, hits: 1, lastAt: at })
    }
  }
  session.topics.sort((a, b) => b.hits - a.hits)
  if (session.topics.length > 80) session.topics = session.topics.slice(0, 80)
  return session.topics
}

export function scoreFinding(fields) {
  const input = fields && typeof fields === 'object' ? fields : {}
  const relevance = clampInt(input.relevance, 0, 100, 0)
  const actionability = clampInt(input.actionability, 0, 100, 0)
  const timeliness = clampInt(input.timeliness, 0, 100, 0)
  const confidence = clampInt(input.confidence, 0, 100, 0)
  const novelty = clampInt(input.novelty, 0, 100, 0)
  const penalty = clampInt(input.penalty, 0, 25, 0)
  const score = Math.max(0, Math.min(100, Math.round((relevance * 0.3) + (actionability * 0.25) + (timeliness * 0.2) + (confidence * 0.15) + (novelty * 0.1) - penalty)))
  const tier = score >= 78 ? 'realtime' : score >= 60 ? 'digest' : score >= 40 ? 'inbox' : 'dropped'
  return Object.assign({}, input, { relevance: relevance, actionability: actionability, timeliness: timeliness, confidence: confidence, novelty: novelty, penalty: penalty, score: score, tier: tier })
}

const SOURCE_CONFIDENCE = { github: 90, arxiv: 84, hf: 78, openalex: 76, web: 55, hn: 68 }

function timelinessOf(publishedAt) {
  const ms = parsePublishedAt(publishedAt)
  if (!ms) return 55
  const days = Math.max(0, (Date.now() - ms) / 86400000)
  if (days <= 2) return 100
  if (days <= 7) return 85
  if (days <= 14) return 68
  if (days <= 30) return 48
  return 25
}

const SOURCE_LABELS = { github: '代码仓库', arxiv: '预印本', hf: '每日论文', openalex: '学术索引', web: '公开网页', hn: '技术社区' }

const AUTO_LABEL_RULES = [
  [/sign language|手语/i, '手语识别'],
  [/hand pose|hand keypoint|hand gesture|手部|手语手型/i, '手部姿态'],
  [/human pose|pose estimation|keypoint|skeleton|姿态估计|关键点/i, '姿态估计'],
  [/dataset|benchmark|评测|数据集/i, '数据集/评测'],
  [/multimodal|多模态/i, '多模态'],
  [/large language model|language model|llm|大语言模型|nlp|自然语言/i, '大语言模型'],
  [/transformer|自注意力/i, '注意力模型'],
  [/diffusion|扩散模型/i, '扩散模型'],
  [/reinforcement|强化学习/i, '强化学习'],
  [/world model|世界模型/i, '世界模型'],
  [/video|视频/i, '视频理解'],
  [/3d|三维/i, '三维视觉'],
  [/gesture|手势/i, '手势识别'],
  [/vision|视觉|image|图像|detection|segmentation/i, '视觉模型'],
  [/agent|智能体/i, '智能体'],
  [/game|游戏/i, '游戏智能体'],
  [/medical|医疗/i, '医疗应用'],
]

function autoLabels(value) {
  const text = String(value || '')
  const labels = []
  for (const rule of AUTO_LABEL_RULES) {
    if (rule[0].test(text) && labels.indexOf(rule[1]) < 0) labels.push(rule[1])
  }
  return labels.slice(0, 3)
}

const AUTO_HINT_RULES = [
  [/online|real-time|streaming|实时|在线/i, '在线/实时'],
  [/boundary|segmentation|切分/i, '连续句切分'],
  [/lightweight|efficient|轻量/i, '轻量化'],
  [/quantiz|量化/i, '量化'],
  [/instruction|指令/i, '指令数据'],
  [/benchmark|evaluation|评测/i, '评测'],
  [/long-horizon|long horizon|长程/i, '长程决策'],
  [/game|游戏/i, '游戏环境'],
  [/puzzle|explore|探索|think/i, '探索/推理'],
  [/self-improve|self improvement|自改进/i, '自改进'],
  [/historical|history|scholarship|历史|学术史/i, '历史文本'],
  [/requirements|maintenance|测试维护|需求/i, '测试维护'],
  [/superposition|depth|token|深层|长序列/i, '深层/长序列'],
  [/generation|生成/i, '生成'],
  [/medical|clinical|医疗/i, '医疗可靠性'],
  [/dataset|数据集/i, '数据/标注'],
  [/agent|智能体/i, '智能体'],
]

function autoHints(value) {
  const text = String(value || '')
  const hints = []
  for (const rule of AUTO_HINT_RULES) {
    if (rule[0].test(text) && hints.indexOf(rule[1]) < 0) hints.push(rule[1])
  }
  return hints.slice(0, 3)
}

export function findingSourceLabel(source) {
  return SOURCE_LABELS[String(source || '')] || '公开来源'
}

const CONCEPT_LIBRARY = [
  ['手语识别', /sign language|手语/i, '把手语视频转成词或句子。'],
  ['连续句切分', /boundary|segmentation|连续句切分/i, '判断连续手语流的句子边界。'],
  ['在线推理', /online|real-time|streaming|实时|在线/i, '边采集边推理，不能等整段视频结束。'],
  ['轻量化', /lightweight|efficient|轻量化/i, '在保持效果的前提下降低模型大小和计算量。'],
  ['量化', /quantiz|量化/i, '把权重或激活降到低精度，换取更小更快的模型。'],
  ['指令数据', /instruction|指令/i, '用“指令—回答”或“指令—动作”组织训练样本。'],
  ['评测基准', /benchmark|evaluation|评测/i, '固定数据、指标和流程，用来横向比较方法。'],
  ['多模态', /multimodal|multi-modal|多模态/i, '同时处理文本、图像、视频等不同输入。'],
  ['大语言模型', /large language model|language model|llm|大语言模型/i, '在海量文本上训练、能理解和生成语言的模型。'],
  ['Transformer', /transformer/i, '用注意力机制建模长距离依赖的网络结构。'],
  ['强化学习', /reinforcement learning|强化学习/i, '靠奖励信号试错，学习多步决策策略。'],
  ['智能体', /agent|智能体/i, '能感知环境并采取行动完成目标的模型。'],
  ['世界模型', /world model|世界模型/i, '学习环境如何变化，用于预测和规划。'],
  ['长程任务', /long-horizon|long horizon|长程/i, '需要连续多步决策、不能只看一步的任务。'],
  ['姿态估计', /pose estimation|human pose|姿态/i, '从图像或视频中定位人体关键点。'],
  ['数据集', /dataset|数据集/i, '训练和评测用的样本集合。'],
  ['自监督', /self-supervised|自监督/i, '用数据自身构造监督信号，减少人工标注。'],
  ['对比学习', /contrastive|对比学习/i, '拉近相似样本、推远不同样本的表示学习方法。'],
  ['扩散模型', /diffusion|扩散/i, '通过逐步去噪生成数据的模型。'],
  ['模型压缩', /compression|pruning|distillation|压缩/i, '用剪枝、蒸馏或量化降低模型成本。'],
]

const LABEL_EXPLAIN = {
  '手语识别': '把手语视频转成词或句子。',
  '手部姿态': '从画面中定位手部关键点。',
  '姿态估计': '从图像或视频中定位人体关键点。',
  '数据集/评测': '用固定数据与指标比较不同方法。',
  '多模态': '同时处理文本、图像、视频等不同输入。',
  '大语言模型': '在海量文本上训练、能理解和生成语言的模型。',
  '注意力模型': '用注意力分配权重的网络结构。',
  '扩散模型': '通过逐步去噪生成数据。',
  '强化学习': '靠奖励信号试错，学习多步决策。',
  '世界模型': '学习环境变化，用于预测和规划。',
  '视频理解': '从视频中识别动作、事件和时序关系。',
  '三维视觉': '处理三维空间中的视觉信息。',
  '手势识别': '识别手势类别。',
  '视觉模型': '处理图像或视频的模型。',
  '智能体': '能感知环境并行动完成目标。',
  '游戏智能体': '在游戏环境中训练和评测的智能体。',
  '医疗应用': '医疗场景中的模型应用。',
}

const HINT_EXPLAIN = {
  '在线/实时': '边采集边推理，不能等整段视频结束。',
  '连续句切分': '判断连续手语流的句子边界。',
  '轻量化': '在保持效果的前提下降低模型大小和计算量。',
  '量化': '把权重或激活降到低精度，换取更小更快的模型。',
  '指令数据': '用“指令—回答”或“指令—动作”组织训练样本。',
  '评测': '固定数据、指标和流程，用来横向比较方法。',
  '长程决策': '需要连续多步决策，不能只看一步。',
  '游戏环境': '用于训练或评测智能体的交互式游戏任务。',
  '探索/推理': '行动前先探索和多步推理。',
  '自改进': '用自身输出或反馈继续提升。',
  '历史文本': '历史文献或学术文本，语言风格和事实核查要求高。',
  '测试维护': '需求与测试长期对齐、控制维护成本。',
  '深层/长序列': '更深的网络层和更长的序列。',
  '医疗可靠性': '医疗场景对错误检测、可解释性和安全边界要求高。',
  '数据/标注': '数据规模、标注规范和许可条件。',
}

function conceptOf(term, explain) {
  return { term: term, explain: explain || '需要结合原文确认具体含义。' }
}

function conceptsFor(text, labels, hints) {
  const out = []
  const seen = new Set()
  function add(term, explain) {
    if (!term || seen.has(term) || out.length >= 3) return
    seen.add(term)
    out.push(conceptOf(term, explain))
  }
  const raw = String(text || '')
  for (const entry of CONCEPT_LIBRARY) {
    if (entry[1].test(raw)) add(entry[0], entry[2])
  }
  for (const hint of hints || []) add(hint, HINT_EXPLAIN[hint])
  for (const label of labels || []) add(label, LABEL_EXPLAIN[label])
  return out
}

function cleanRawTitle(value) {
  return String(value || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/^(arXiv\s*新论文|HF\s*每日论文|OpenAlex\s*新论文|GitHub\s*最新发布|GitHub)\s*[:：]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140)
}

function rawAbstract(value) {
  return String(value || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/^摘要\s*[:：]\s*/, '')
    .replace(/[（(]\s*来源\s*[:：][^）)]*[）)]\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function excerptOf(value, max) {
  const raw = String(value || '').replace(/\s+/g, ' ').trim()
  if (raw.length <= max) return raw
  const cut = raw.slice(0, max)
  const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('。'), cut.lastIndexOf('; '), cut.lastIndexOf('；'))
  return (stop > max * 0.45 ? cut.slice(0, stop + 1) : cut) + '…'
}

const REPO_DISPLAY_NAMES = { mediapipe: 'MediaPipe', mmpose: 'MMPose', transformers: 'Transformers', rtmpose: 'RTMPose', ultralytics: 'Ultralytics', pytorch: 'PyTorch' }

function repoNameOf(rawTitle, url) {
  const fromUrl = String(url || '').match(/github\.com\/([^/\s]+)\/([^/?#\s]+)/i)
  if (fromUrl) {
    const key = fromUrl[2].toLowerCase().replace(/\.git$/, '')
    return REPO_DISPLAY_NAMES[key] || fromUrl[2]
  }
  const fromTitle = String(rawTitle || '').match(/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/)
  if (fromTitle) {
    const key = fromTitle[1].split('/').pop().toLowerCase()
    return REPO_DISPLAY_NAMES[key] || fromTitle[1]
  }
  return ''
}

function paperIntro(labels, hints, contentType, dimensions) {
  const dim = dimensions[0] || 'architecture'
  const dimLabel = DIMENSION_LABELS[dim] || '模型结构'
  const labelText = labels.length ? labels.join(' / ') : '手语/姿态相关'
  const focus = hints.length ? hints.slice(0, 2).join('、') : labelText
  const kind = contentType === 'dataset' ? '数据集/评测' : '研究'
  return '属于「' + labelText + '」方向的' + kind + '，重点是「' + focus + '」；放到项目大局里是「' + dimLabel + '」层面的参考：' + (DIMENSION_BRIDGE[dim] || DIMENSION_BRIDGE.architecture) + '。'
}

const PAPER_CORE_RULES = [
  [/boundary-controlled|online sign language recognition|\bbcp\b/i, '论文提出一个轻量化的边界控制框架，用于在线连续手语识别。核心是把连续手语的句子边界显式建模，让模型边采集边判断句子是否结束，而不是等整段视频结束再识别。'],
  [/plaid|prompt-level axis-controlled instruction/i, '论文构建了一个按提示层级控制的指令数据集，用来评测模型对指令的遵循。核心是把指令拆成可控维度，让评测能定位“模型到底没听懂哪一部分”，而不是只给一个总分。'],
  [/historical scholarship|use and limitations of large language models/i, '论文分析大语言模型在历史研究中的用法和局限。核心观点是：LLM 可以辅助检索、整理和写作，但不能替代史料考证；需要把可验证的事实和模型生成内容分开。'],
  [/requirements-test alignment|quantized llms|cost-effective maintenance/i, '论文研究用低成本、量化后的大语言模型维护需求与测试的对齐。核心观点是不必每次都上大模型，小模型加针对性流程也能发现需求变更后失效的测试。'],
  [/medlean|formal medical verification|safety wrapper/i, '论文把形式化医疗验证做成一个“安全包装层”，在不改动主模型的情况下增加可验证的医疗安全检查。核心是让安全约束可以独立审计，而不是埋在模型参数里。'],
  [/stagegate|recursive self-improvement|stage-decoupled/i, '论文提出分阶段归因加统计门控的递归自改进方法。核心是把“哪一步变好”拆开评估，并用统计门槛决定是否接受下一轮自改进，避免无效迭代。'],
  [/gamestation|long-horizon modern games|benchmarking multimodal agents/i, '论文提出一个面向长程现代游戏的多模态智能体评测基准。核心是测试智能体在需要连续规划、记忆和操作的游戏中，能不能把多步任务做完，而不只是单步答题。'],
  [/puzzlemix|explore, think, and act/i, '论文研究多模态大模型在长程任务中的“探索—思考—行动”流程。核心是让模型先探索环境和拆解目标，再决定动作；直接给答案或单步推理在长任务里不够。'],
  [/recurloop|superposition across depth and tokens/i, '论文提出 Recurloop Transformer，在深度和 token 维度复用、叠加表示。核心是让同一套计算在多层和长序列上重复利用，降低长序列建模成本，同时尽量保持效果。'],
  [/liteca|memory-efficient feature caching|feature caching for diffusion/i, '论文提出 LiteCa，用更省内存的特征缓存加速扩散 Transformer。核心观点是：扩散模型跨时间步的模块特征可以预测和复用，但缓存本身很占内存；LiteCa 通过轻量缓存降低这块开销，同时保持加速效果。'],
  [/nostos|place permanence|interactive world generation/i, '论文研究交互式视频世界生成中的“地点持久性”：用户离开再回到旧视角时，场景应该还在。核心观点是现有流式世界模型即使有长时 KV 缓存，过去的 token 仍绑定在原相机视角，场景会漂移；Nostos 用视角对齐的表示来解决这个问题。'],
  [/probabilistic transformers|probformer/i, '论文提出概率 Transformer（ProbFormer），把 token 表示建模成高斯分布，显式传播 token 级不确定性。核心观点是确定性 token 表示把不确定性藏掉了，而显式方差不需要额外训练就能用于生成模型。'],
  [/dominant-beacon|orthogonal preemption|compiling deterministic and continuous programs/i, '论文提出 Dominant-Beacon Orthogonal Preemption，把确定性或连续程序编译进预训练 Transformer 的权重，尤其是混合专家里未被激活的“休眠专家”。核心观点是预训练权重里存在可利用的休眠参数，可以用闭式、零梯度方法写入程序。'],
  [/arc3d|agentic reconstruction|complete and decomposable 3d environments/i, '论文提出 ARC3D，用 LLM 智能体从多视角视频和 LiDAR 重建完整、可分解的 3D 场景。核心观点是重建不只是补可见表面，还要把建筑、车辆等拆成独立对象，并补全不可见几何。'],
  [/skillvec|composable skills|weight-space editing/i, '论文提出 SkillVec，通过权重空间编辑提取可组合技能。核心观点是 LoRA 等轻量适配器虽然能注入单个技能，但直接相加不一定能组合，需要把技能变成可组合的权重向量。'],
  [/copanion|trustworthy autonomous research agent/i, '论文提出 Copanion，一个面向可信自主研究的智能体。核心观点是研究智能体不能只追求自动完成，还要让检索、分析、写作过程可追踪、可核验，减少不可信输出。'],
  [/intervention to skill|small--large language model collaboration|small-large language model collaboration/i, '论文研究小模型与大模型的协作：从干预过程中演化出可复用技能。核心观点是不要固定为“小模型或大模型单干”，而要让小模型在需要时调用大模型，并把协作经验沉淀成技能。'],
]

function paperViewpoint(rawTitle, rawSnippet, labels, hints) {
  const raw = String(rawTitle || '') + ' ' + String(rawSnippet || '')
  for (const rule of PAPER_CORE_RULES) {
    if (rule[0].test(raw)) return rule[1]
  }
  const abstract = rawAbstract(rawSnippet)
  if (abstract && abstract.length >= 40) return '原文摘要：' + excerptOf(abstract, 280)
  const labelText = labels && labels.length ? labels.join(' / ') : '项目相关'
  const focus = hints && hints.length ? hints.slice(0, 2).join('、') : labelText
  return '这条内容聚焦「' + focus + '」；具体做法和结论需要点开原文核对。'
}

const PAPER_VIEWPOINT_BY_URL = {
  '2612.04936': '论文提出 Copanion，一个面向可信自主研究的智能体。核心观点是研究智能体不能只追求自动完成，还要让检索、分析、写作过程可追踪、可核验，减少不可信输出。',
  '2612.05100': '论文研究小模型与大模型的协作：从干预过程中演化出可复用技能。核心观点是不要固定为“小模型或大模型单干”，而要让小模型在需要时调用大模型，并把协作经验沉淀成技能。',
}

function viewpointForUrl(url) {
  const match = String(url || '').match(/papers\/([A-Za-z0-9._-]+)/)
  return match ? (PAPER_VIEWPOINT_BY_URL[match[1]] || '') : ''
}

function webViewpoint(rawTitle, rawSnippet) {
  const text = String(rawTitle || '') + ' ' + String(rawSnippet || '')
  if (/百度自然语言处理/i.test(text)) return '这条内容介绍百度 NLP 的语言理解、生成、对话和翻译技术栈，核心是展示平台能力与产业应用；它不是一篇可复现论文，价值在于了解国内 NLP 工具链。'
  if (/清华大学证明RL|强化学习.*推理|RL.*推理/i.test(text)) return '这篇文章讨论“强化学习并不能让大模型真正获得推理能力”这一观点，核心是质疑 RL 训练带来的推理提升是否来自真实推理，而不是记忆或模式匹配。'
  if (/[\u4e00-\u9fa5]/.test(String(rawTitle || ''))) return '这条内容讨论「' + String(rawTitle || '') + '」，属于资讯或观点；具体数据和结论需要点原文核对。'
  return '这条内容讨论一个与项目相关的公开话题；具体数据和结论需要点原文核对。'
}

export function buildWebNarrative(item) {
  const source = String(item && item.source ? item.source : sourceFromUrl(item && item.url))
  const topic = cleanTopic(item && item.topic ? item.topic : '')
  const rawTitle = String(item && item.title ? item.title : '')
  const rawSnippet = String(item && item.snippet ? item.snippet : '')
  const titleText = cleanRawTitle(rawTitle)
  const abstract = rawAbstract(rawSnippet)
  const contentText = titleText + ' ' + abstract
  const contentType = classifyContentType({ source: source, url: item && item.url, title: rawTitle, summary: rawSnippet })
  let dimensions = inferDimensions(contentText)
  if (!dimensions.length) dimensions = fallbackDimensions(contentType)
  const primary = dimensions[0] || 'architecture'
  const dimLabel = DIMENSION_LABELS[primary] || '模型结构'
  const labels = autoLabels(contentText)
  const labelText = labels.length ? labels.join(' / ') : (topic || '项目相关')
  if (source === 'github') {
    const version = (rawTitle.match(/v?\d+(?:\.\d+){1,3}/) || [])[0] || ''
    const repo = repoNameOf(rawTitle, item && item.url)
    const title = '工具库新版本：' + (repo || topic || '代码仓库') + (version ? ' ' + version : '')
    return {
      title: title,
      contentType: contentType,
      dimensions: dimensions,
      macro: true,
      summary: '代码仓库发布了新版本，属于「' + dimLabel + '」层面的依赖更新；先看版本说明和兼容性，再决定是否升级。',
      intro: '这是 ' + (repo || '代码仓库') + ' 的一次版本更新，涉及「' + (topic || labels[0] || '项目') + '」相关依赖和接口；放到项目大局里看是「' + dimLabel + '」层面的选择。',
      concepts: [conceptOf('版本升级', '新版本可能带来接口变化、依赖冲突或性能变化。'), conceptOf('兼容性', '现有采集/推理链路是否能不改代码直接升级。')],
      why: DIMENSION_WHY[primary] || '',
      action: '可以怎么用：先看版本说明里的破坏性变更；在隔离环境升级，跑一次采集/推理回归（关键点输出、延迟、显存）。',
    }
  }
  if (source === 'arxiv' || source === 'hf' || source === 'openalex') {
    const hints = autoHints(contentText)
    const focus = hints.length ? hints.slice(0, 2).join('、') : labelText
    const title = titleText || ('论文观察：' + labelText)
    const summary = '研究方向：' + labelText + '；重点：' + focus + '。'
    const intro = paperIntro(labels, hints, contentType, dimensions)
    const viewpoint = paperViewpoint(rawTitle, rawSnippet, labels, hints)
    const concepts = conceptsFor(contentText, labels, hints)
    return {
      title: title,
      contentType: contentType,
      dimensions: dimensions,
      macro: true,
      summary: summary,
      intro: intro,
      viewpoint: viewpoint,
      concepts: concepts,
      why: DIMENSION_WHY[primary] || '',
      action: DIMENSION_ACTION[primary] || DIMENSION_ACTION.architecture,
    }
  }
  const hasChinese = /[\u4e00-\u9fa5]/.test(rawTitle)
  const title = hasChinese ? rawTitle : (titleText || '项目相关动态：' + (labels.slice(0, 2).join(' + ') || topic || '项目'))
  const summary = hasChinese && /[\u4e00-\u9fa5]/.test(rawSnippet)
    ? '这条公开信息与「' + (topic || labels[0] || '项目') + '」相关，值得先核对来源和时效。'
    : '这条公开信息与「' + (topic || labels[0] || '项目') + '」相关。'
  const hasDims = dimensions.length > 0
  return {
    title: title,
    contentType: contentType,
    dimensions: dimensions,
    macro: hasDims,
    summary: summary,
    intro: '这条信息来自公开网页，主题是「' + (topic || labels[0] || '项目') + '」；先核对来源和日期，再判断是否值得跟进。',
    viewpoint: webViewpoint(rawTitle, rawSnippet),
    concepts: conceptsFor(contentText, labels, []),
    why: hasDims ? (DIMENSION_WHY[primary] || '') : '',
    action: hasDims ? (DIMENSION_ACTION[primary] || '') : '可以怎么用：打开原文核对来源与日期；能落到手语任务的再入库，不确定的先只入库不打扰。',
  }
}

export function trainingDisplayName(value) {
  return String(value || '')
    .replace(/csl-video-full-extract/gi, 'CSL 视频全量提取实验')
    .replace(/optuna-study/gi, 'Optuna 调参实验')
    .replace(/mediapipe/gi, 'MediaPipe 手部关键点')
    .replace(/bilstm/gi, '双向 LSTM')
    .replace(/\bm3\b/gi, 'M3 实验')
}

export function localizeTrainingFinding(finding) {
  if (!finding || finding.localized) return finding
  const text = String(finding.title || '') + ' ' + String(finding.summary || '')
  const blankMatch = text.match(/blank\s*([\d.]+)%/i)
  const blank = blankMatch ? Number(blankMatch[1]) : NaN
  const statusMatch = text.match(/状态\s*([A-Za-z_-]+)/i)
  const epochMatch = text.match(/(\d+)\s*\/\s*(\d+)\s*epoch/i)
  const status = statusMatch ? statusMatch[1] : ''
  const done = epochMatch ? Number(epochMatch[1]) : 0
  const total = epochMatch ? Number(epochMatch[2]) : 0
  const failed = /异常|失败|中断|interrupted|failed|cancelled|killed/i.test(text)
  const running = /running|进行中/i.test(text)
  const shortRun = total > 0 && total <= 1
  let why = ''
  let action = ''
  if (failed) {
    why = '问题：训练在 ' + done + '/' + total + ' 轮中断，当前指标只代表前 ' + done + ' 轮，不能直接当最终结论。'
    action = '初步方向：先看日志尾部的错误栈，检查数据路径、显存和中断点；从最近检查点续跑剩余轮次，再和完整实验对比。'
  } else if (running) {
    why = '问题：训练还在 ' + done + '/' + total + ' 轮，指标还没有收敛，现在改配置容易把问题归因错。'
    action = '初步方向：先等下一轮评估，重点看验证错误率和空白帧占比是否下降；收敛前不要改配置。'
  } else if (Number.isFinite(blank) && blank >= 95) {
    why = '问题：空白帧占比 ' + (Number.isFinite(blank) ? blank.toFixed(1) + '%' : '很高') + '，模型可能塌缩到只输出空白标签，当前错误率不可信。'
    action = '初步方向：先做小样本过拟合，检查标签对齐、CTC 空白标签和学习率；仍异常就回退到上一稳定实验。'
  } else if (shortRun) {
    why = '问题：这次只跑了 ' + done + '/' + total + ' 轮，当前错误率不足以判断模型好坏。'
    action = '初步方向：至少跑到 20-30 轮或触发早停，再和 M3 实验的 56.2% 基线对比；期间不要换数据。'
  } else {
    why = '问题：这次训练给出了一个可对比的基线，但还要确认它是否稳定、是否值得复现。'
    action = '初步方向：和历史最佳对比；提升就保留配置，变差就查数据、超参和随机种子差异。'
  }
  const translate = function (value) {
    return String(value || '')
      .replace(/dev WER/gi, '验证错误率')
      .replace(/test WER/gi, '测试错误率')
      .replace(/\bblank\b/gi, '空白帧占比')
      .replace(/\bepoch\b/gi, '轮')
      .replace(/\bcheckpoint\b/gi, '检查点')
      .replace(/\bWER\b/g, '错误率')
      .replace(/\bCTC blank\b/gi, 'CTC 空白标签')
  }
  const chinese = translate(finding.title).replace(/最佳\s+验证错误率/g, '最佳验证错误率')
  const chineseSummary = translate(finding.summary).replace(/最佳\s+验证错误率/g, '最佳验证错误率').replace(/状态\s*interrupted/gi, '状态 已中断').replace(/状态\s*failed/gi, '状态 失败').replace(/状态\s*running/gi, '状态 运行中').replace(/状态\s*completed/gi, '状态 已完成')
  finding.title = trainingDisplayName(chinese).replace(/^训练异常：/, '训练观察：').replace(/^训练结果：/, '训练观察：')
  finding.summary = chineseSummary
  finding.intro = '这是项目内部的一次真实训练记录，下面是自动整理出的状态和下一步。'
  finding.concepts = [
    { term: '验证错误率', explain: '模型在验证集上的错误比例，越低越好。' },
    { term: '空白帧占比', explain: 'CTC 输出中空白标签的比例，过高可能说明模型塌缩。' },
  ]
  finding.why = translate(why)
  finding.action = translate(action)
  finding.localized = true
  return finding
}

export function localizeAutoFinding(finding, sourceItem) {
  if (!finding) return finding
  const key = String(finding.key || '')
  if (key.indexOf('training:') === 0) {
    if (!finding.localized) localizeTrainingFinding(finding)
    if (!finding.intro) finding.intro = '这是项目内部的一次真实训练记录，下面是自动整理出的状态和下一步。'
    if (!Array.isArray(finding.concepts) || !finding.concepts.length) {
      finding.concepts = [
        { term: '验证错误率', explain: '模型在验证集上的错误比例，越低越好。' },
        { term: '空白帧占比', explain: 'CTC 输出中空白标签的比例，过高可能说明模型塌缩。' },
      ]
    }
    finding.contentType = 'internal'
    finding.dimensions = ['training']
    finding.macro = false
    return finding
  }
  if (key.indexOf('web:') !== 0) return finding
  if (finding.localized && !sourceItem) {
    if (!finding.viewpoint) {
      const academic = finding.source === 'arxiv' || finding.source === 'hf' || finding.source === 'openalex'
      finding.viewpoint = viewpointForUrl(finding.url) || (academic ? '' : webViewpoint(finding.title, finding.summary))
    }
    return finding
  }
  const narrative = buildWebNarrative(sourceItem || {
    source: finding.source,
    title: finding.title,
    snippet: finding.summary,
    url: finding.url,
    topic: '',
    risk: finding.type === 'risk',
  })
  finding.title = narrative.title
  finding.summary = narrative.summary
  finding.intro = narrative.intro || ''
  finding.viewpoint = narrative.viewpoint || viewpointForUrl(finding.url)
  finding.concepts = narrative.concepts || []
  finding.why = narrative.why || ''
  finding.action = narrative.action
  if (CONTENT_TYPES.indexOf(narrative.contentType) >= 0) finding.contentType = narrative.contentType
  if (Array.isArray(narrative.dimensions)) finding.dimensions = narrative.dimensions.slice()
  finding.macro = narrative.macro === true
  finding.localized = true
  return finding
}

export function findingFromWebItem(item, options) {
  if (!item || !item.url) return null
  if (!isBigPictureRelevant(item)) return null
  const source = String(item.source || sourceFromUrl(item.url))
  const topic = cleanTopic(item.topic)
  const text = String(item.title || '') + ' ' + String(item.snippet || '')
  const risk = item.risk === true || riskHits(text).length > 0
  const narrative = buildWebNarrative(item)
  const contentType = narrative.contentType
  const category = contentType === 'repo' ? 'C3' : contentType === 'dataset' ? 'C2' : 'C1'
  const type = risk ? 'risk' : 'opportunity'
  const confidence = SOURCE_CONFIDENCE[source] || 55
  const relevance = isProjectRelevant(text) ? 88 : 70
  const actionability = item.url && item.title ? (source === 'github' ? 84 : 80) : 30
  const timeliness = timelinessOf(item.publishedAt)
  const novelty = 82
  const penalty = /广告|优惠|抽奖|课程|报名|加微信|扫码/i.test(text) ? 20 : 0
  const scored = scoreFinding({ relevance: relevance, actionability: actionability, timeliness: timeliness, confidence: confidence, novelty: novelty, penalty: penalty })
  return normalizeFinding({
    key: 'web:' + item.url,
    category: category,
    type: type,
    contentType: contentType,
    dimensions: narrative.dimensions,
    macro: narrative.macro,
    title: narrative.title,
    summary: narrative.summary,
    intro: narrative.intro || '',
    viewpoint: narrative.viewpoint || viewpointForUrl(item.url),
    concepts: narrative.concepts || [],
    why: narrative.why || '',
    action: narrative.action,
    localized: true,
    source: source,
    url: item.url,
    relevance: scored.relevance,
    actionability: scored.actionability,
    timeliness: scored.timeliness,
    confidence: scored.confidence,
    novelty: scored.novelty,
    penalty: scored.penalty,
    score: scored.score,
    impact: risk ? 'high' : 'medium',
    tier: scored.tier,
    status: 'new',
    feedback: '',
    gateReasons: scored.tier === 'dropped' ? ['score_below_40'] : [],
  })
}

export function mergeFindings(session, findings, maxFindings = DEFAULT_SETTINGS.maxFindings) {
  if (!session) return []
  if (!Array.isArray(session.findings)) session.findings = []
  const byKey = new Map(session.findings.map(function (finding) { return [finding.key, finding] }))
  const added = []
  for (const raw of findings || []) {
    const finding = normalizeFinding(raw)
    if (!finding) continue
    const existing = byKey.get(finding.key)
    if (existing) {
      if (finding.title) existing.title = finding.title
      if (finding.summary) existing.summary = finding.summary
      if (finding.intro) existing.intro = finding.intro
      if (finding.viewpoint) existing.viewpoint = finding.viewpoint
      if (finding.concepts && finding.concepts.length) existing.concepts = finding.concepts
      if (finding.why) existing.why = finding.why
      if (finding.action) existing.action = finding.action
      if (finding.source) existing.source = finding.source
      if (finding.url) existing.url = finding.url
      if (CONTENT_TYPES.indexOf(finding.contentType) >= 0) existing.contentType = finding.contentType
      if (Array.isArray(finding.dimensions) && finding.dimensions.length) existing.dimensions = finding.dimensions.slice()
      if (typeof finding.macro === 'boolean') existing.macro = finding.macro
      if (finding.mergedFrom.length) existing.mergedFrom = Array.from(new Set(existing.mergedFrom.concat(finding.mergedFrom))).slice(0, 8)
      if (finding.gateReasons.length) existing.gateReasons = Array.from(new Set(existing.gateReasons.concat(finding.gateReasons))).slice(0, 8)
      existing.localized = true
      existing.updatedAt = nowIso()
      existing.lastSeenAt = nowIso()
      continue
    }
    session.findings.push(finding)
    byKey.set(finding.key, finding)
    added.push(finding)
  }
  if (session.findings.length > maxFindings) session.findings = session.findings.slice(session.findings.length - maxFindings)
  session.stats = session.stats || {}
  session.stats.findings = session.findings.length
  return added
}

export function mergeWeb(session, items, maxWebItems = DEFAULT_SETTINGS.maxWebItems) {
  const seen = new Map(session.web.map((w) => [w.url, w]))
  const added = []
  for (const item of items) {
    if (!item || !item.url) continue
    const existing = seen.get(item.url)
    if (existing) {
      if (item.title) existing.title = item.title
      if (item.snippet) existing.snippet = item.snippet
      if (item.topic) existing.topic = item.topic
      if (item.publishedAt) existing.publishedAt = item.publishedAt
      if (item.fetchedAt) existing.fetchedAt = item.fetchedAt
      if (item.source) existing.source = item.source
      if (item.risk === true) existing.risk = true
      if (Array.isArray(item.riskWords) && item.riskWords.length) {
        existing.riskWords = Array.from(new Set((existing.riskWords || []).concat(item.riskWords))).slice(-6)
      }
      continue
    }
    const next = Object.assign({}, item, { source: item.source || sourceFromUrl(item.url) })
    session.web.push(next)
    seen.set(next.url, next)
    added.push(next)
  }
  if (session.web.length > maxWebItems) session.web = session.web.slice(session.web.length - maxWebItems)
  session.stats.web = session.web.length
  return added
}

export function addAlert(session, alert, maxAlerts = DEFAULT_SETTINGS.maxAlerts) {
  if (!alert || !alert.title) return false
  if (alert.key && session.alerts.some((a) => a.key === alert.key)) return false
  if (!alert.key && session.alerts.some((a) => a.title === alert.title && a.evidence.join('|') === (alert.evidence || []).join('|'))) return false
  session.alerts.push(alert)
  if (session.alerts.length > maxAlerts) session.alerts = session.alerts.slice(session.alerts.length - maxAlerts)
  session.stats.alerts = session.alerts.length
  return true
}

export function ackAlert(session, id) {
  const alert = session.alerts.find((a) => a.id === id)
  if (!alert) return false
  alert.ack = true
  return true
}

export function ackAllAlerts(session) {
  let count = 0
  for (const alert of session.alerts) {
    if (!alert.ack) {
      alert.ack = true
      count += 1
    }
  }
  return count
}

/**
 * 疑点规则：
 *  1) 网络结果命中风险词，且对话里有同主题结论 → 高风险「网络最新内容对某主题发出风险信号」；
 *  2) 网络结果是负面表述，而对话里同主题是正面结论 → 「疑点：结论与网络最新信息冲突」；
 *  3) 同一批里没有主题卡片但风险词 ≥2 个 → 低风险「网络关注到风险信号」。
 */
const ACADEMIC_TOPIC_PATTERNS = {
  '姿态估计': {
    context: /(human|hand|body|sign language|gesture|skeleton|keypoint|关节|手部|人体|骨骼)/i,
    need: /(pose|keypoint|skeleton|姿态|关键点)/i,
  },
  '视觉识别模型': {
    context: /(sign language|hand|pose|gesture|vision|image|detection|segmentation|skeleton|keypoint|手语|手部|视觉|关键点)/i,
    need: /(model|learning|neural|recognition|detection|estimation|reconstruction|generation|synthesis|benchmark|dataset|transformer|cnn|mediapipe|rtmpose|模型|识别|估计)/i,
  },
  'NLP 模型': {
    context: /(language model|llm|nlp|natural language|transformer|bert|gpt|语言模型|大模型|自然语言)/i,
    need: null,
  },
  '手语识别': {
    context: /(sign language|手语)/i,
    need: /(recognition|model|learning|translation|gesture|pose|识别|模型|翻译)/i,
  },
  '手语训练': {
    context: /(sign language|手语)/i,
    need: /(recognition|model|learning|translation|gesture|pose|识别|模型|翻译)/i,
  },
}

export function isAcademicTopicRelevant(topic, text) {
  const spec = ACADEMIC_TOPIC_PATTERNS[cleanTopic(topic)]
  if (!spec) return false
  const value = String(text || '')
  if (!spec.context.test(value)) return false
  if (spec.need && !spec.need.test(value)) return false
  return true
}

export function isRelevantItem(item, topics, options) {
  if (!item || !item.url) return false
  const text = String(item.title || '') + ' ' + String(item.snippet || '')
  if (!(options && options.allowEnglish) && !isChineseText(text)) return false
  if (isJunkUrl(item.url)) return false
  if (JUNK_TITLE_RE.test(text)) return false
  if (!isProjectRelevant(text)) return false
  const ownTopic = cleanTopic(item.topic)
  if (!isWebTopicRelevant(ownTopic, text)) return false
  if (EVERGREEN_RE.test(text)) return false
  if (STALE_CONTENT_RE.test(text)) return false
  const list = (topics || []).map(function (topic) { return cleanTopic(topic) }).filter(Boolean)
  if (!list.length) return false
  if (options && options.allowEnglish) return isAcademicTopicRelevant(ownTopic, text)
  const lower = text.toLowerCase()
  const broad = ['视觉识别模型', 'NLP 模型', '手语训练', '手语项目']
  return list.some(function (topic) {
    if (text.indexOf(topic) >= 0) return true
    if (broad.indexOf(topic) >= 0) return true
    const words = topic.match(/[A-Za-z][A-Za-z0-9-]{2,}/g) || []
    if (words.some(function (word) { return lower.indexOf(word.toLowerCase()) >= 0 })) return true
    const chunks = topic.match(/[\u4e00-\u9fa5]{2,}/g) || []
    return chunks.some(function (chunk) {
      for (let i = 0; i + 2 <= chunk.length; i += 2) {
        if (text.indexOf(chunk.slice(i, i + 2)) >= 0) return true
      }
      return false
    })
  })
}

function riskLabelOf(word) {
  const w = String(word || '').toLowerCase()
  if (/deprecated|弃用/.test(w)) return '弃用'
  if (/breaking|不兼容|破坏性/.test(w)) return '不兼容'
  if (/removed|移除/.test(w)) return '已移除'
  if (/vulnerab|security|cve|安全|漏洞/.test(w)) return '安全风险'
  if (/crash|崩溃|闪退/.test(w)) return '崩溃'
  if (/regression|回归/.test(w)) return '回归'
  if (/bug|缺陷/.test(w)) return '缺陷'
  if (/失败|error|异常/.test(w)) return '异常'
  if (/风险/.test(w)) return '风险'
  return ''
}

export function detectAlerts({ cards = [], webItems = [], existing = [], sessionId = '' } = {}) {
  const alerts = []
  const seen = new Set()
  const all = Array.isArray(existing) ? existing : []
  const seenUrls = new Set(all.map(function (alert) { return alert && alert.url }).filter(Boolean))
  for (const item of webItems) {
    if (alerts.length >= 3) break
    if (!item || !item.url) continue
    if (seenUrls.has(item.url)) continue
    const alertCountBefore = alerts.length
    if (!isSearchableTopic(item.topic)) continue
    const text = String(item.title || '') + ' ' + String(item.snippet || '')
    if (!isChineseText(text)) continue
    if (isJunkUrl(item.url) || JUNK_TITLE_RE.test(text)) continue
    const related = cards.filter(function (card) {
      return card && isSearchableTopic(card.topic) && sameTopic(card.topic, item.topic)
    })
    if (!related.length) continue
    const titleRisk = riskHits(item.title || '')
    const snippetRisk = riskHits(item.snippet || '')
    const riskWords = Array.from(new Set(titleRisk.concat(snippetRisk).map(riskLabelOf).filter(Boolean)))
    const titleNegative = negativeHits(item.title || '')
    const snippetNegative = negativeHits(item.snippet || '')
    const negative = Array.from(new Set(titleNegative.concat(snippetNegative).map(riskLabelOf).filter(Boolean)))
    const positive = related.some(function (card) { return POSITIVE_RE.test(String(card.statement || '')) })
    const detail = clip(String(item.title || '') + (item.snippet ? ' — ' + item.snippet : ''), 280).text
    const strongRisk = titleRisk.length > 0 || riskWords.length >= 2
    if (riskWords.length && strongRisk) {
      const key = 'risk:' + item.url
      if (!seen.has(key) && !all.some(function (a) { return a.url === item.url })) {
        seen.add(key)
        alerts.push({
          id: idOf('alert:' + key + ':' + sessionId),
          severity: 'high',
          kind: 'risk',
          title: '「' + item.topic + '」最新内容出现风险：' + riskWords.slice(0, 3).join('、'),
          detail: detail,
          evidence: [item.url],
          url: item.url,
          at: nowIso(),
          ack: false,
        })
        seenUrls.add(item.url)
      }
    }
    if (negative.length && positive && !seenUrls.has(item.url) && (titleNegative.length > 0 || negative.length >= 2)) {
      const key = 'conflict:' + item.url
      if (!seen.has(key) && !all.some(function (a) { return a.url === item.url })) {
        seen.add(key)
        alerts.push({
          id: idOf('alert:' + key + ':' + sessionId),
          severity: 'high',
          kind: 'conflict',
          title: '「' + item.topic + '」出现结论冲突：' + negative.slice(0, 2).join('、'),
          detail: '对话中记录「' + clip(related[0].statement, 100).text + '」；网络内容显示「' + negative.slice(0, 2).join('、') + '」。',
          evidence: [item.url],
          url: item.url,
          at: nowIso(),
          ack: false,
        })
        seenUrls.add(item.url)
      }
    }
    if (!seen.has('risk:' + item.url) && !seenUrls.has(item.url) && riskWords.length >= 2 && alerts.length < 3) {
      seen.add('risk:' + item.url)
      alerts.push({
        id: idOf('alert:signal:' + item.url + ':' + sessionId),
        severity: 'medium',
        kind: 'signal',
        title: '「' + item.topic + '」网络内容有风险信号：' + riskWords.slice(0, 3).join('、'),
        detail: detail,
        evidence: [item.url],
        url: item.url,
        at: nowIso(),
        ack: false,
      })
    }
    if (alerts.length > alertCountBefore) seenUrls.add(item.url)
  }
  return alerts
}

function ageLimitForSource(source, settings, fallback) {
  const value = String(source || '')
  if (value === 'github') return (settings && Number(settings.maxReleaseAgeDays)) || DEFAULT_SETTINGS.maxReleaseAgeDays
  if (value === 'arxiv' || value === 'openalex' || value === 'hf') return (settings && Number(settings.maxAcademicAgeDays)) || DEFAULT_SETTINGS.maxAcademicAgeDays
  return fallback
}

export function sanitizeSession(session, settings) {
  if (!session || typeof session !== 'object') return session
  const maxAgeDays = settings && Number.isFinite(settings.maxAgeDays) ? settings.maxAgeDays : DEFAULT_SETTINGS.maxAgeDays
  const current = Date.now()
  const cards = Array.isArray(session.cards) ? session.cards : []
  session.cards = cards.filter(function (card) {
    if (!card || !isSearchableTopic(card.topic)) return false
    const statement = String(card.statement || '')
    if (/^#{1,6}\s/.test(statement) || /^\|/.test(statement)) return false
    if (TOOL_NOISE_RE.test(statement)) return false
    const cardSource = card.source || sourceFromUrl(card.evidence)
    if (card.kind === 'extended') {
      const ageLimit = ageLimitForSource(cardSource, settings, maxAgeDays)
      if (!isFreshPublished(card.publishedAt, current, ageLimit)) return false
    }
    if (card.kind === 'extended' && /^https?:/i.test(String(card.evidence || ''))) return false
    const evidence = String(card.evidence || '')
    if (/助手/.test(evidence) && !isSpecificFact(statement)) return false
    if (card.kind === 'self' && !/用户任务/.test(evidence) && !isSpecificFact(statement)) return false
    return statement.length >= 8
  })
  const grouped = { self: [], extended: [], agent: [], other: [] }
  for (const card of session.cards) {
    const key = grouped[card.kind] ? card.kind : 'other'
    grouped[key].push(card)
  }
  session.cards = grouped.self.slice(-12).concat(grouped.extended.slice(-12), grouped.agent.slice(-20), grouped.other)
  const web = Array.isArray(session.web) ? session.web : []
  session.web = web.filter(function (item) {
    if (!item || !isSearchableTopic(item.topic)) return false
    const text = String(item.title || '') + ' ' + String(item.snippet || '')
    if (isJunkUrl(item.url)) return false
    if (!isProjectRelevant(text)) return false
    if (!isWebTopicRelevant(item.topic, text)) return false
    if (EVERGREEN_RE.test(text)) return false
    if (STALE_CONTENT_RE.test(text)) return false
    const itemSource = item.source || sourceFromUrl(item.url)
    item.source = itemSource
    const ageLimit = ageLimitForSource(itemSource, settings, maxAgeDays)
    if (!isFreshPublished(item.publishedAt, current, ageLimit)) return false
    if (JUNK_TITLE_RE.test(text)) return false
    return isBigPictureRelevant(item)
  })
  const alerts = Array.isArray(session.alerts) ? session.alerts : []
  session.alerts = alerts.filter(function (alert) {
    if (!alert) return false
    const title = String(alert.title || '')
    if (/「bug」|风险信号：bug|风险信号：Bug/i.test(title)) return false
    if (JUNK_TITLE_RE.test(title)) return false
    const text = title + ' ' + String(alert.detail || '')
    if (PROJECT_NEGATIVE.some(function (word) { return text.indexOf(word) >= 0 })) return false
    if (STALE_CONTENT_RE.test(text)) return false
    if (alert.at && !isFreshPublished(alert.at, current, maxAgeDays)) return false
    return true
  })
  const findings = Array.isArray(session.findings) ? session.findings : []
  const webByUrl = new Map(session.web.map(function (item) { return [item.url, item] }))
  const keptFindings = []
  for (const finding of findings) {
    if (!finding || !finding.title) continue
    if (FINDING_CATEGORIES.indexOf(finding.category) < 0) continue
    if (FINDING_TYPES.indexOf(finding.type) < 0) continue
    if (finding.url && !/^https?:\/\//i.test(finding.url)) continue
    const key = String(finding.key || '')
    if (key.indexOf('web:') === 0) {
      const item = finding.url ? webByUrl.get(finding.url) : null
      if (!item) continue
      if (!isBigPictureRelevant(item)) continue
      localizeAutoFinding(finding, item)
    } else {
      localizeAutoFinding(finding, null)
    }
    if (finding.category === 'C1' && !finding.viewpoint) {
      const source = String(finding.source || '')
      const academic = source === 'arxiv' || source === 'hf' || source === 'openalex'
      if (!academic) finding.viewpoint = webViewpoint(finding.title, finding.summary)
    }
    classifyFinding(finding)
    keptFindings.push(finding)
  }
  session.findings = keptFindings
  const maxFindings = settings && Number(settings.maxFindings) ? Number(settings.maxFindings) : DEFAULT_SETTINGS.maxFindings
  if (session.findings.length > maxFindings) session.findings = session.findings.slice(session.findings.length - maxFindings)
  const topics = Array.isArray(session.topics) ? session.topics : []
  session.topics = topics.filter(function (topic) { return topic && isSearchableTopic(topic.name) })
  session.stats = session.stats || {}
  session.stats.cards = session.cards.length
  session.stats.web = session.web.length
  session.stats.alerts = session.alerts.length
  session.stats.findings = session.findings.length
  return session
}


export function publicSession(session, limits = {}) {
  if (!session) return null
  const cards = session.cards.slice(-(limits.cards ?? 30)).reverse()
  const web = session.web.slice(-(limits.web ?? 30)).reverse()
  const alerts = session.alerts.slice(-(limits.alerts ?? 20)).reverse()
  const findings = session.findings.slice(-(limits.findings ?? 80)).reverse()
  return {
    id: session.id,
    title: session.title,
    cwd: session.cwd,
    armed: session.armed,
    armedAt: session.armedAt,
    disabledAt: session.disabledAt,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    lastScanAt: session.lastScanAt,
    lastWebAt: session.lastWebAt,
    lastError: session.lastError,
    lastWatch: session.lastWatch,
    seenSeq: session.seenSeq,
    seenCount: session.seenCount,
    topics: session.topics.slice(0, 12),
    counts: {
      cards: session.cards.length,
      web: session.web.length,
      alerts: session.alerts.length,
      findings: session.findings.length,
      findingsNew: session.findings.filter((a) => a.status === 'new').length,
      unread: session.alerts.filter((a) => !a.ack).length,
    },
    cards,
    web,
    alerts,
    findings,
    bigPicture: buildBigPicture(session.findings),
  }
}

export function sessionSummary(session) {
  if (!session) return null
  return {
    id: session.id,
    title: session.title,
    armed: session.armed,
    lastScanAt: session.lastScanAt,
    lastWebAt: session.lastWebAt,
    lastError: session.lastError,
    lastWatch: session.lastWatch,
    counts: {
      cards: session.cards.length,
      web: session.web.length,
      alerts: session.alerts.length,
      findings: session.findings.length,
      findingsNew: session.findings.filter((a) => a.status === 'new').length,
      unread: session.alerts.filter((a) => !a.ack).length,
    },
  }
}
