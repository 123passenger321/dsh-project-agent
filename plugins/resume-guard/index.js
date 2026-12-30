// @local/dsh-resume-guard — 断点守护：异常中断自动续跑 + 中断档案
//
// 解决的真实问题：长任务跑到一半，轮次因模型请求失败 / 输出截断 / 进程中断而结束，
// 会话停在「已停止」，既没有结果，也没有任何「做到哪了」的记录；goal 的目标还挂着，
// 但自动续跑已经被 DSH 的 goal 驱动器在 error 时 disarm 掉了。
//
// 本插件做四件事：
//   1. 观察每个会话的轮次结束原因，识别「异常中断」；
//   2. 把断点（目标、改动文件、待办、最后一段输出）写进 ~/.dsh/resume-guard；
//   3. 在有限次数内自动续跑：有 goal 就重新 arm（走官方 goal 驱动器），
//      没有 goal 就发一条 followup 让模型从断点继续；
//   4. 次数用尽仍无结果时，在工作区写一份人可读的中断档案，保证「至少留下结果」。
//
// 只使用 Node 内置模块，不依赖任何第三方包。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export const name = 'dsh-resume-guard'
export const inject = ['tools', 'systemPrompt']

const VERSION = '0.2.0'

const DEFAULTS = {
  enabled: true,
  autoResume: true,
  maxAutoResume: 3,          // 一条用户消息触发的链条里，最多自动续跑几次
  maxResumesPerHour: 8,      // 每小时最多自动续跑次数（防病态循环）
  firstDelayMs: 5000,        // 第一次续跑前的等待
  backoffFactor: 4,          // 之后每次等待 = 上次 × 该系数
  maxDelayMs: 120000,
  resumeOnRestore: true,     // 重开/重启会话时，从磁盘断点自动续跑
  restoreMaxAgeHours: 24,
  resumeSubagents: false,
  resumeSilentStops: false,  // completed 且没有结果时也续跑（默认关闭）
  writeReport: true,
  reportDir: '',             // 默认 <会话 cwd>/.dsh-guard
  stateDir: '',              // 默认 ~/.dsh/resume-guard
  includeInPrompt: true,
  askOnBlocker: true,        // 检测到外部阻塞（如 cowork 另一端没额度）时：暂停续跑并询问下一步
}

const MAX_TEXT = 2000
const MAX_LAST_ASSISTANT = 1500
const MAX_FILES = 40
const MAX_TODOS = 60
const MAX_OWN_IDS = 40

function clampInt(value, min, max, fallback) {
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

export function normalizeConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  return {
    enabled: c.enabled !== false,
    autoResume: c.autoResume !== false,
    maxAutoResume: clampInt(c.maxAutoResume, 0, 20, DEFAULTS.maxAutoResume),
    maxResumesPerHour: clampInt(c.maxResumesPerHour, 1, 200, DEFAULTS.maxResumesPerHour),
    firstDelayMs: clampInt(c.firstDelayMs, 0, 600000, DEFAULTS.firstDelayMs),
    backoffFactor: clampInt(c.backoffFactor, 1, 20, DEFAULTS.backoffFactor),
    maxDelayMs: clampInt(c.maxDelayMs, 1000, 3600000, DEFAULTS.maxDelayMs),
    resumeOnRestore: c.resumeOnRestore !== false,
    restoreMaxAgeHours: clampInt(c.restoreMaxAgeHours, 1, 720, DEFAULTS.restoreMaxAgeHours),
    resumeSubagents: c.resumeSubagents === true,
    resumeSilentStops: c.resumeSilentStops === true,
    writeReport: c.writeReport !== false,
    reportDir: typeof c.reportDir === 'string' ? c.reportDir.trim() : '',
    stateDir: typeof c.stateDir === 'string' ? c.stateDir.trim() : '',
    includeInPrompt: c.includeInPrompt !== false,
    askOnBlocker: c.askOnBlocker !== false,
  }
}

// ---------- 纯函数（供 __internals 导出与测试） ----------

/**
 * 把一轮的结束原因翻译成插件自己的分类。
 * 只有「模型/运行时出错、输出被截断、进程中断」才算可续跑的异常；
 * 用户主动停止、被 hook 取消、会话被释放都不自动续跑。
 */
export function classifyTurnEnd(reason) {
  const kind = reason && typeof reason === 'object' ? reason.kind : undefined
  if (kind === 'completed') return { kind: 'completed', abnormal: false, resumable: false, label: '正常完成' }
  if (kind === 'error') {
    return {
      kind: 'error',
      abnormal: true,
      resumable: true,
      label: '模型请求失败',
      failure: normalizeFailure(reason.error),
    }
  }
  if (kind === 'max-tokens') return { kind: 'max_tokens', abnormal: true, resumable: true, label: '输出达到上限被截断' }
  if (kind === 'interrupted') return { kind: 'interrupted', abnormal: true, resumable: true, label: '本轮被中断' }
  if (kind === 'blocked') return { kind: 'blocked', abnormal: true, resumable: false, label: '被策略阻断' }
  if (kind === 'forked') return { kind: 'forked', abnormal: false, resumable: false, label: '已分叉' }
  if (kind === 'aborted') {
    const cause = reason && reason.reason && reason.reason.kind
    const hookReason = cause === 'hook' && reason && reason.reason && typeof reason.reason.reason === 'string' ? reason.reason.reason : ''
    // 卡死守卫的 cancel 是「真的在打转」的结论，不能自动续跑；
    // 其余 hook（运行器中止、插件重载等）按一次可恢复的中断处理，交给上限与退避兜底。
    const guardStop = cause === 'hook' && /stuck-guard|卡死守卫/i.test(hookReason)
    const labels = {
      user: '用户主动停止',
      parent: '父级会话停止',
      hook: '被插件/钩子停止',
      disposed: '会话被释放',
      legacy: '旧版中止',
    }
    const resumable = cause === 'hook' && !guardStop
    return {
      kind: 'aborted',
      abnormal: resumable,
      resumable,
      label: guardStop ? '被卡死守卫结束本轮' : labels[cause] || '已中止',
      cause: cause || 'unknown',
      message: hookReason,
    }
  }
  return { kind: 'unknown', abnormal: false, resumable: false, label: '未知结束原因' }
}

function normalizeFailure(error) {
  if (!error || typeof error !== 'object') {
    return { message: error === undefined ? '' : String(error), code: '', status: 0 }
  }
  const message = typeof error.message === 'string' ? error.message : String(error)
  const code = typeof error.code === 'string' ? error.code : ''
  const status = Number(error.status) || 0
  return { message, code, status }
}

/** 重试也没有意义的错误：鉴权、余额、模型不存在、请求非法。 */
export function isFatalFailure(error) {
  const { message, code, status } = normalizeFailure(error)
  if ([400, 401, 402, 403, 404, 422].includes(status)) return true
  const c = code.toLowerCase()
  if (/auth|unauthor|forbidden|invalid.?api.?key|permission|quota|billing|insufficient|model.?not.?found|context.?length|invalid.?request|resource.?exhausted|usage.?limit/.test(c)) return true
  if (/余额|额度|欠费|无权|未登录|请升级|鉴权|invalid\s*api\s*key|unauthorized|forbidden|model\s*not\s*found|context.?length|usage\s*limit|insufficient\s*(?:balance|quota)|resource_exhausted|billing\s*cycle|套餐暂不支持|quota/i.test(message)) return true
  return false
}

/** 决定这一次是否续跑：resume / giveup / skip。 */
export function decideResume(state, cfg, now) {
  if (!cfg.enabled) return { action: 'skip', reason: 'disabled' }
  if (!cfg.autoResume) return { action: 'skip', reason: 'auto-resume-off' }
  if (state.gaveUp) return { action: 'skip', reason: 'gave-up' }
  if (state.blocker) return { action: 'skip', reason: 'blocked' }
  if (state.chainCount >= cfg.maxAutoResume) return { action: 'giveup', reason: 'cap' }
  const hourAgo = now - 3600_000
  const recent = (state.resumeTimes || []).filter((t) => Number(t) > hourAgo)
  if (recent.length >= cfg.maxResumesPerHour) return { action: 'giveup', reason: 'hourly-cap' }
  const exponent = Math.min(10, state.chainCount)
  const delay = Math.min(cfg.maxDelayMs, cfg.firstDelayMs * Math.pow(cfg.backoffFactor, exponent))
  return { action: 'resume', attempt: state.chainCount + 1, delay }
}

function formatClock(ms) {
  const raw = typeof ms === 'string' ? Date.parse(ms) : Number(ms)
  const date = new Date(Number.isFinite(raw) && raw > 0 ? raw : Date.now())
  const pad = (v) => String(v).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function clip(text, max) {
  const value = typeof text === 'string' ? text : String(text ?? '')
  return value.length > max ? value.slice(0, max) + '…' : value
}

/** 自动续跑时发给模型的那条消息。 */
export function buildResumeText(checkpoint, attempt, max) {
  const progress = checkpoint.progress || {}
  const files = Array.isArray(progress.files) ? progress.files : []
  const todos = Array.isArray(progress.todos) ? progress.todos : []
  const pendingTodos = todos.filter((t) => t && t.status !== 'completed')
  const cause = checkpoint.cause || {}
  const lines = []

  lines.push(`【断点续跑 · 第 ${attempt}/${max} 次】`)
  lines.push(`上一轮在 ${formatClock(cause.at)} 因「${cause.label || '异常中断'}」结束，会话没有产出最终结果。`)
  if (cause.message) lines.push(`原因：${clip(cause.message, 300)}`)
  lines.push('')
  lines.push('已完成线索（来自会话日志，可能不完整，务必先核实）：')
  lines.push(`- 工具调用：${progress.toolCalls || 0} 次`)
  if (files.length) lines.push(`- 改动文件：${files.slice(0, 12).join('、')}${files.length > 12 ? ` 等 ${files.length} 个` : ''}`)
  if (todos.length) {
    lines.push(`- 待办：${pendingTodos.length} 项未完成 / ${todos.length} 项总计`)
    for (const todo of pendingTodos.slice(0, 8)) lines.push(`  · [${todo.status || 'pending'}] ${clip(todo.content || '', 120)}`)
  }
  const objective = checkpoint.objective || {}
  if (objective.goal) lines.push(`- 目标（goal）：${clip(objective.goal, 300)}`)
  else if (objective.user) lines.push(`- 用户要求：${clip(objective.user, 300)}`)
  if (cause.manualNote) lines.push(`- 用户补充：${clip(cause.manualNote, 300)}`)
  lines.push('')
  lines.push('请按这个顺序继续：')
  lines.push('1. 先读上面这些文件和待办，确认当前真实状态，不要凭记忆假设；')
  lines.push('2. 直接从断点继续做，不要重做已完成的步骤；')
  lines.push('3. 本轮结束前必须给出结果或明确卡点；若确实卡住，写清卡点和下一步再结束，不要静默停下。')
  return lines.join('\n')
}

// ---------- 阻塞检测（先查问题，再决定续不续跑） ----------

const QUOTA_TEXT_RE = /(?:you['’]?ve\s+)?reached\s+your\s+usage\s+limit|usage\s+limit\s+for\s+this\s+billing\s+cycle|insufficient\s+balance|resource_exhausted|quota\s+will\s+be\s+refreshed|余额不足|额度(?:已)?(?:用[完尽]|不足|耗尽)|配额(?:已)?(?:用[完尽]|不足|耗尽)|积分不足|请升级会员|套餐暂不支持|没\s*token|没有\s*token|缺\s*token|token\s*(?:已)?(?:用[完尽]|耗尽|不足)|没(?:有)?(?:额度|配额)/i
const LANE_HINT_RE = /(kimi|kimi-absent|kimi-degraded|kimi\s*缺席|kimi\s*本轮生成失败|kimi\s*未覆盖|cowork|另一侧|对面)/i
const PARTNER_DOWN_RE = /(尚未发布本机控制端点|控制连接被拒绝|本机控制端点文件|缺少\s*api\s*key|api\s*key\s*未配置|未登录|请登录|登录已过期|invalid\s*api\s*key|unauthorized)/i
const FILE_READ_TOOLS = new Set(['read', 'grep', 'glob', 'edit', 'write', 'apply_patch', 'ops_read_files', 'ops_grep', 'ops_glob', 'ops_write'])

const PARTNER_OPTIONS = [
  'A. 仅用 DSH 单侧继续完成本次任务（本次不要求 Kimi 参与）',
  'B. 更换 Kimi 账号 / 充值或恢复额度后重试',
  'C. 先暂停，保留断点，稍后手动 /resume-guard 继续',
  'D. 终止本次任务',
]

function snippetAround(text, regex, radius = 140) {
  const match = regex.exec(text)
  if (!match) return clip(text, 300)
  const start = Math.max(0, match.index - radius)
  const end = Math.min(text.length, match.index + match[0].length + radius)
  return (start > 0 ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ').trim() + (end < text.length ? '…' : '')
}

/**
 * 从最近的工具结果 / 模型回复里找「未解决的外部阻塞」。
 * 只认明确证据（例如 cowork 报告里的 Kimi 额度用尽 / 未登录），避免把普通报错当成阻塞。
 * signals: [{ kind: 'tool'|'assistant', name?, text, at }]（最新在后）
 */
export function detectBlocker(signals) {
  if (!Array.isArray(signals)) return null
  for (let index = signals.length - 1; index >= 0; index -= 1) {
    const signal = signals[index]
    if (!signal || typeof signal.text !== 'string' || !signal.text) continue
    const text = signal.text
    const at = Number(signal.at) || 0
    if (signal.kind === 'tool' && FILE_READ_TOOLS.has(String(signal.name || ''))) continue
    const laneHint = LANE_HINT_RE.test(text)
    if (laneHint && QUOTA_TEXT_RE.test(text)) {
      const evidence = snippetAround(text, QUOTA_TEXT_RE)
      return {
        kind: 'cowork-quota',
        scope: 'partner',
        label: 'Cowork 另一端（Kimi）额度/余额已用尽',
        detail: evidence,
        evidence,
        at,
        options: PARTNER_OPTIONS.slice(),
      }
    }
    if (laneHint && PARTNER_DOWN_RE.test(text)) {
      const evidence = snippetAround(text, PARTNER_DOWN_RE)
      return {
        kind: 'cowork-unavailable',
        scope: 'partner',
        label: 'Cowork 另一端（Kimi）当前不可用（需要人工处理）',
        detail: evidence,
        evidence,
        at,
        options: PARTNER_OPTIONS.slice(),
      }
    }
  }
  return null
}

function blockerFromFailure(cause) {
  const message = (cause && (cause.message || (cause.failure && cause.failure.message))) || ''
  const status = Number(cause && cause.status) || 0
  const quota = status === 402 || /(quota|billing|insufficient|余额|额度|欠费|usage\s*limit|resource_exhausted|充值)/i.test(message)
  const auth = status === 401 || status === 403 || /invalid\s*api\s*key|unauthorized|forbidden|鉴权|未登录|请升级会员|无权|套餐暂不支持/i.test(message)
  const label = quota ? '模型/账号额度或余额不足，无法继续请求' : auth ? '模型/账号鉴权失败，无法继续请求' : '遇到不可自动恢复的错误'
  return {
    kind: quota ? 'model-quota' : auth ? 'model-auth' : 'fatal',
    scope: 'own',
    label,
    detail: clip(message, 300),
    evidence: clip(message, 300),
    at: (cause && cause.at) || Date.now(),
    options: [
      'A. 充值 / 更换账号 / 更新凭据后，手动输入 /resume-guard 继续',
      'B. 先暂停，保留断点，稍后处理',
      'C. 终止本次任务',
    ],
  }
}

/** 检测到阻塞时发给模型的那条消息：指出问题并要求向用户询问下一步（不是续跑）。 */
export function buildBlockedText(checkpoint) {
  const cp = checkpoint || {}
  const blocker = cp.blocker || {}
  const objective = cp.objective || {}
  const progress = cp.progress || {}
  const todos = Array.isArray(progress.todos) ? progress.todos : []
  const pendingTodos = todos.filter((todo) => todo && todo.status !== 'completed')
  const resume = cp.resume || {}
  const lines = []

  lines.push('【断点续跑已暂停 · 检测到阻塞，需要你决定下一步】')
  lines.push(`系统在自动续跑前检查了最近执行记录，发现一个问题：${blocker.label || '任务被外部条件阻塞'}`)
  if (blocker.detail) lines.push(`- 具体原因：${clip(blocker.detail, 300)}`)
  if (blocker.evidence && blocker.evidence !== blocker.detail) lines.push(`- 原始证据：${clip(blocker.evidence, 300)}`)
  lines.push(`- 自动续跑已暂停：不会再自动重试本次任务（已自动续跑 ${resume.attempts || 0}/${resume.max || 0} 次），直到你或用户给出新的指示。`)
  if (objective.user) lines.push(`- 原任务：${clip(objective.user, 200)}`)
  if (pendingTodos.length) lines.push(`- 剩余待办：${pendingTodos.length} 项（如后续继续，先核实进度，不要重做已完成步骤）`)
  lines.push('')
  lines.push('请按下面做，不要自行重试原任务：')
  lines.push('1. 先向用户明确指出上面这个问题（用通俗的话：会发生什么 → 为什么 → 我该怎么办），不要把它说成任务完成；')
  lines.push('2. 用 ask_user_question 询问下一步（如果当前没有该工具，就在回复里直接列出选项），选项至少包含：')
  const options = Array.isArray(blocker.options) && blocker.options.length ? blocker.options : ['A. 继续', 'B. 先暂停', 'C. 终止']
  for (const option of options) lines.push(`   - ${option}`)
  lines.push('3. 在用户明确选择之前，不要重复调用同一条失败的路（例如 cowork_run / cowork 修复重跑），也不要自行继续。')
  return lines.join('\n')
}

/** 放弃自动续跑时写到工作区的中断档案。 */
export function buildReport(checkpoint) {
  const progress = checkpoint.progress || {}
  const objective = checkpoint.objective || {}
  const cause = checkpoint.cause || {}
  const todos = Array.isArray(progress.todos) ? progress.todos : []
  const files = Array.isArray(progress.files) ? progress.files : []
  const lines = []

  lines.push('# 中断断点报告')
  lines.push('')
  lines.push(`- 会话：\`${checkpoint.sessionId}\``)
  lines.push(`- 时间：${formatClock(cause.at || checkpoint.updatedAt)}`)
  lines.push(`- 原因：${cause.label || '异常中断'}${cause.message ? '（' + clip(cause.message, 300) + '）' : ''}`)
  lines.push(`- 自动续跑：已尝试 ${checkpoint.resume?.attempts || 0}/${checkpoint.resume?.max || 0} 次，未得到最终结果`)
  if (checkpoint.blocker) {
    const blocker = checkpoint.blocker
    lines.push('')
    lines.push('## 检测到的阻塞（已暂停自动续跑）')
    lines.push(`- 类型：${blocker.label || blocker.kind || '外部阻塞'}`)
    if (blocker.detail) lines.push(`- 说明：${clip(blocker.detail, 500)}`)
    if (blocker.evidence && blocker.evidence !== blocker.detail) lines.push(`- 证据：${clip(blocker.evidence, 500)}`)
    if (Array.isArray(blocker.options) && blocker.options.length) {
      lines.push('')
      lines.push('## 需要你决定下一步')
      for (const option of blocker.options) lines.push(`- ${option}`)
      lines.push('')
      lines.push('选定后直接回复本会话即可；选「暂停」则保留断点，之后输入 `/resume-guard` 可手动继续。')
    }
  }
  lines.push('')
  lines.push('## 要做到什么')
  if (objective.goal) lines.push(`- 目标：${clip(objective.goal, 1000)}`)
  if (objective.user) lines.push(`- 用户要求：${clip(objective.user, 1000)}`)
  if (!objective.goal && !objective.user) lines.push('- （会话里没有记录到明确的任务描述）')
  lines.push('')
  lines.push('## 做到哪了')
  lines.push(`- 工具调用：${progress.toolCalls || 0} 次`)
  if (files.length) {
    lines.push(`- 改动过的文件（${files.length}）：`)
    for (const file of files.slice(0, MAX_FILES)) lines.push(`  - \`${file}\``)
  } else {
    lines.push('- 改动过的文件：没有记录到')
  }
  if (todos.length) {
    lines.push('- 待办：')
    for (const todo of todos.slice(0, MAX_TODOS)) {
      lines.push(`  - [${todo.status === 'completed' ? 'x' : ' '}] ${clip(todo.content || '', 160)}`)
    }
  }
  if (progress.lastAssistant) {
    lines.push('')
    lines.push('## 最后一段模型输出')
    lines.push('> ' + clip(progress.lastAssistant, MAX_LAST_ASSISTANT).replace(/\n/g, '\n> '))
  }
  lines.push('')
  lines.push('## 怎么继续')
  lines.push('- 回到这个会话，输入 `/resume-guard`，或直接说「继续」。')
  lines.push('- 也可以把本文件路径发给任意会话，让新的 agent 从这里接手。')
  lines.push('')
  lines.push('## 原始断点（JSON）')
  lines.push('```json')
  lines.push(JSON.stringify(checkpoint, null, 2))
  lines.push('```')
  return lines.join('\n')
}

export const __internals = {
  classifyTurnEnd,
  normalizeFailure,
  isFatalFailure,
  decideResume,
  buildResumeText,
  detectBlocker,
  buildBlockedText,
  buildReport,
  normalizeConfig,
}

// ---------- 插件入口 ----------

const PROMPT_TEXT = [
  '## 断点续跑守则（dsh-resume-guard）',
  '- 长任务每完成一个阶段就更新待办（todo_write），这样异常中断后的断点摘要才准确。',
  '- 看到「【断点续跑】」消息时：先读断点摘要里列出的文件和待办，核实当前状态，再从未完成处继续；不要重做已完成步骤。',
  '- 收到「【断点续跑】」后，本轮必须给出结果或明确卡点，不要再次静默停下。',
  '- 续跑前先检查上一轮工具结果/回复里有没有未解决的阻塞（例如 cowork 另一端没 token / 额度用尽、需要登录或升级）：发现阻塞就停止重试，明确告诉用户问题是什么，并用 ask_user_question 询问下一步（单侧继续 / 换账号或充值后重试 / 暂停保留断点 / 终止），不要反复调用同一条失败的路。',
].join('\n')

function textOfContent(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

function sanitizeId(id) {
  return String(id || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)
}

function fileStamp(ms) {
  const date = new Date(Number(ms) || Date.now())
  const pad = (v) => String(v).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

export function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig)
  const states = new Map() // sessionId -> state
  const stateDir = cfg.stateDir || path.join(os.homedir(), '.dsh', 'resume-guard')
  const checkpointDir = path.join(stateDir, 'sessions')

  let log = console
  if (typeof ctx.logger === 'function') {
    try {
      log = ctx.logger('dsh-resume-guard')
    } catch {
      log = console
    }
  }

  const warn = (message) => {
    try {
      if (log && typeof log.warn === 'function') log.warn('[resume-guard] ' + message)
      else console.warn('[resume-guard] ' + message)
    } catch {
      /* ignore */
    }
  }

  if (cfg.includeInPrompt) {
    try {
      ctx.effect(() => ctx.systemPrompt.section({ name: 'resume-guard', order: 41, text: PROMPT_TEXT }))
    } catch {
      /* 系统提示不可用也不能让插件挂掉 */
    }
  }

  // ---------- 状态 ----------

  function freshState(agent) {
    return {
      id: String(agent.id),
      agent,
      cwd: '',
      createdAt: Date.now(),
      // 进度
      toolCalls: 0,
      files: new Map(), // path -> 时间
      todos: [],
      lastAssistant: '',
      // 真实用户输入
      lastUserText: '',
      lastUserAt: 0,
      // 自动续跑
      chainCount: 0,
      resumeTimes: [],
      gaveUp: false,
      pendingCause: null,
      timer: null,
      timerAt: 0,
      ownMessageIds: new Set(),
      lastErrorTurn: -1,
      lastPersisted: '',
      cwdResolved: false,
      signals: [],
      toolNames: new Map(),
      blocker: null,
      blockerNotified: false,
    }
  }

  function stateFor(agent) {
    const id = String(agent.id)
    let state = states.get(id)
    if (!state) {
      state = freshState(agent)
      states.set(id, state)
    }
    state.agent = agent
    return state
  }

  function currentAgent(state) {
    const agents = ctx.get('agents')
    if (!agents || typeof agents.get !== 'function') return undefined
    const live = agents.get(state.id)
    return live === state.agent ? live : undefined
  }

  function setToolName(state, callId, name) {
    if (!callId || !name) return
    state.toolNames.set(String(callId), String(name))
    if (state.toolNames.size > 80) state.toolNames.delete(state.toolNames.keys().next().value)
  }

  function pushSignal(state, signal) {
    state.signals.push(signal)
    if (state.signals.length > 16) state.signals.splice(0, state.signals.length - 16)
  }

  function sendOwnFollowup(state, text) {
    const message = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }
    state.ownMessageIds.add(message.id)
    if (state.ownMessageIds.size > MAX_OWN_IDS) state.ownMessageIds.delete(state.ownMessageIds.values().next().value)
    state.agent.followup(message)
  }

  function sessionCwd(state) {
    if (state.cwd) return state.cwd
    try {
      const fromHeader = state.agent && state.agent.session && state.agent.session.header && state.agent.session.header.cwd
      if (fromHeader) {
        state.cwd = fromHeader
        return state.cwd
      }
    } catch {
      /* ignore */
    }
    try {
      const working = ctx.get('workingDirectory')
      if (working && typeof working.get === 'function') {
        const value = working.get(state.agent.session)
        if (value) state.cwd = value
      }
    } catch {
      /* ignore */
    }
    return state.cwd
  }

  // ---------- 断点文件 ----------

  function checkpointFile(id) {
    return path.join(checkpointDir, sanitizeId(id) + '.json')
  }

  function writeJsonAtomic(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = file + '.' + process.pid + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
    fs.renameSync(tmp, file)
  }

  function readCheckpoint(id) {
    try {
      const raw = fs.readFileSync(checkpointFile(id), 'utf8')
      const value = JSON.parse(raw)
      if (!value || typeof value !== 'object' || value.version !== 1) return null
      return value
    } catch {
      return null
    }
  }

  function progressSnapshot(state) {
    return {
      toolCalls: state.toolCalls,
      files: [...state.files.keys()].slice(-MAX_FILES),
      todos: state.todos.slice(-MAX_TODOS),
      lastAssistant: clip(state.lastAssistant, MAX_LAST_ASSISTANT),
    }
  }

  function goalSnapshot(state) {
    try {
      const goals = ctx.get('goals')
      if (!goals || typeof goals.get !== 'function') return null
      const goal = goals.get(state.agent)
      if (!goal) return null
      return {
        id: String(goal.id),
        revision: goal.revision,
        objective: clip(goal.objective, 1000),
        phase: goal.phase,
        activation: goal.activation,
        roundsStarted: goal.roundsStarted,
        maxGoalRounds: goal.maxGoalRounds,
      }
    } catch {
      return null
    }
  }

  function persist(state, status) {
    try {
      const now = Date.now()
      const existing = readCheckpoint(state.id)
      const goal = goalSnapshot(state)
      const checkpoint = {
        version: 1,
        sessionId: state.id,
        cwd: sessionCwd(state) || '',
        updatedAt: new Date(now).toISOString(),
        pending: status === 'interrupted' || status === 'resumed' || status === 'restored',
        status,
        cause: state.pendingCause || (existing && existing.cause) || null,
        objective: {
          user: clip(state.lastUserText, MAX_TEXT),
          goal: goal ? goal.objective : '',
          goalState: goal,
        },
        progress: progressSnapshot(state),
        blocker: state.blocker || null,
        resume: {
          attempts: state.chainCount,
          max: cfg.maxAutoResume,
          lastAt: state.resumeTimes.length ? new Date(state.resumeTimes[state.resumeTimes.length - 1]).toISOString() : null,
        },
      }
      const serialized = JSON.stringify(checkpoint)
      if (serialized !== state.lastPersisted) {
        writeJsonAtomic(checkpointFile(state.id), checkpoint)
        state.lastPersisted = serialized
      }
      return checkpoint
    } catch (error) {
      warn('写断点失败：' + (error && error.message ? error.message : String(error)))
      return null
    }
  }

  function writeReportFile(state, checkpoint) {
    if (!cfg.writeReport || !checkpoint) return ''
    try {
      const base = cfg.reportDir || path.join(sessionCwd(state) || stateDir, '.dsh-guard')
      fs.mkdirSync(base, { recursive: true })
      const file = path.join(base, `中断断点_${sanitizeId(state.id).slice(0, 8)}_${fileStamp(Date.now())}.md`)
      fs.writeFileSync(file, buildReport(checkpoint), 'utf8')
      return file
    } catch (error) {
      warn('写中断档案失败：' + (error && error.message ? error.message : String(error)))
      return ''
    }
  }

  // ---------- 续跑 ----------

  function clearTimer(state) {
    if (state.timer) {
      clearTimeout(state.timer)
      state.timer = null
    }
    state.timerAt = 0
  }

  function schedule(state, cause) {
    if (!cfg.enabled) return
    const decision = decideResume(state, cfg, Date.now())
    if (decision.action === 'giveup') {
      state.pendingCause = state.pendingCause || cause
      giveUp(state, decision.reason)
      return
    }
    if (decision.action !== 'resume') return
    if (state.blocker) return
    if (state.timer) return
    state.pendingCause = cause
    state.timerAt = Date.now() + decision.delay
    state.timer = setTimeout(() => {
      state.timer = null
      state.timerAt = 0
      void attemptResume(state)
    }, decision.delay)
    try {
      state.timer.unref?.()
    } catch {
      /* ignore */
    }
    persist(state, 'interrupted')
  }

  function giveUp(state, why) {
    clearTimer(state)
    state.gaveUp = true
    if (why === 'fatal' && !state.blocker) state.blocker = blockerFromFailure(state.pendingCause)
    const checkpoint = persist(state, 'gave_up')
    const file = checkpoint ? writeReportFile(state, checkpoint) : ''
    const reason = why === 'fatal' ? '遇到不可自动恢复的错误' : why === 'hourly-cap' ? '本小时自动续跑次数已达上限' : '自动续跑次数已用尽'
    warn(`会话 ${state.id} ${reason}，模型仍未给出结果。` + (file ? ` 中断档案：${file}` : ''))
    state.lastReportFile = file
  }

  /** 检测到外部阻塞：暂停自动续跑、写报告，并发一条「指出问题 + 询问下一步」的消息（不重试原任务）。 */
  function blockAndAsk(state, blocker) {
    clearTimer(state)
    state.blocker = blocker
    state.gaveUp = true
    state.pendingCause = state.pendingCause || { kind: 'blocked', label: blocker.label, message: blocker.detail, at: blocker.at || Date.now() }
    const checkpoint = persist(state, 'blocked')
    const file = checkpoint ? writeReportFile(state, checkpoint) : ''
    if (file) state.lastReportFile = file
    warn(`会话 ${state.id} 检测到阻塞「${blocker.label}」，已暂停自动续跑。` + (file ? ` 中断档案：${file}` : ''))
    if (!cfg.askOnBlocker || state.blockerNotified) return
    const agent = currentAgent(state)
    if (!agent) return
    if (agent.status !== 'idle') {
      if (!state.timer) {
        state.timer = setTimeout(() => {
          state.timer = null
          state.timerAt = 0
          if (state.blocker) blockAndAsk(state, state.blocker)
        }, 5000)
        state.timer.unref?.()
      }
      return
    }
    state.blockerNotified = true
    try {
      const text = buildBlockedText(checkpoint || persist(state, 'blocked'))
      sendOwnFollowup(state, text)
    } catch (error) {
      state.blockerNotified = false
      warn('发送阻塞询问失败：' + (error && error.message ? error.message : String(error)))
    }
  }

  async function attemptResume(state) {
    try {
      const agent = currentAgent(state)
      if (!agent) return
      if (agent.status !== 'idle') {
        // 还在跑就别插队；稍后再看一次
        if (!state.timer && state.pendingCause) {
          state.timer = setTimeout(() => {
            state.timer = null
            void attemptResume(state)
          }, Math.min(10000, cfg.maxDelayMs))
          state.timer.unref?.()
        }
        return
      }
      const cause = state.pendingCause
      if (!cause) return
      if (state.lastUserAt > (cause.at || 0)) {
        // 用户已经自己接着说了，尊重用户
        state.pendingCause = null
        return
      }
      if (cause.kind === 'fatal' || isFatalFailure(cause.failure)) {
        state.pendingCause = cause
        giveUp(state, 'fatal')
        return
      }
      const decision = decideResume(state, cfg, Date.now())
      if (decision.action === 'giveup') {
        giveUp(state, decision.reason)
        return
      }
      if (decision.action !== 'resume') return

      const goal = goalSnapshot(state)
      if (goal && goal.phase === 'active' && goal.activation === 'armed') {
        // 官方 goal 驱动器自己会续，别重复发消息
        state.pendingCause = null
        persist(state, 'resumed')
        return
      }

      // 先记账再发，防止 followup 成功但进程立刻崩溃导致无限重复
      state.chainCount += 1
      state.resumeTimes.push(Date.now())
      persist(state, 'resumed')

      let via = ''
      if (goal && goal.phase === 'active' && goal.roundsStarted < goal.maxGoalRounds) {
        try {
          const goals = ctx.get('goals')
          goals.resume(state.agent, { id: goal.id, revision: goal.revision })
          via = 'goal'
        } catch (error) {
          warn('重新 arm goal 失败，改用普通续跑：' + (error && error.message ? error.message : String(error)))
        }
      }

      if (!via) {
        const checkpoint = readCheckpoint(state.id) || persist(state, 'resumed')
        const text = buildResumeText(checkpoint, state.chainCount, cfg.maxAutoResume)
        sendOwnFollowup(state, text)
        via = 'followup'
      }

      state.pendingCause = null
      warn(`会话 ${state.id} 已自动续跑（第 ${state.chainCount}/${cfg.maxAutoResume} 次，方式 ${via}）。`)
    } catch (error) {
      warn('自动续跑失败：' + (error && error.message ? error.message : String(error)))
      const cause = state.pendingCause || {
        kind: 'error',
        label: '续跑异常',
        message: String(error && error.message ? error.message : error),
        at: Date.now(),
      }
      state.pendingCause = cause
      if (isFatalFailure(cause.failure)) {
        giveUp(state, 'fatal')
        return
      }
      if (state.chainCount < cfg.maxAutoResume) {
        persist(state, 'interrupted')
        schedule(state, cause)
      } else {
        giveUp(state, 'resume-error')
      }
    }
  }

  function markAbnormal(state, cause) {
    if (state.gaveUp) return // 已经放弃；等用户下一条真实消息再重置
    state.pendingCause = state.pendingCause || cause
    if (cause.kind === 'fatal') {
      giveUp(state, 'fatal')
      return
    }
    const blocker = detectBlocker(state.signals)
    if (blocker) {
      blockAndAsk(state, blocker)
      return
    }
    persist(state, 'interrupted')
    schedule(state, state.pendingCause)
  }

  // ---------- 事件 ----------

  ctx.on('agent/created', (payload) => {
    try {
      const agent = payload && payload.agent
      if (!agent) return
      const isSubagent = Boolean(agent.session && agent.session.header && agent.session.header.origin === 'subagent')
      if (isSubagent && !cfg.resumeSubagents) return
      const state = stateFor(agent)
      state.createdAt = Date.now()

      const checkpoint = readCheckpoint(state.id)
      if (!checkpoint) return
      hydrate(state, checkpoint)

      if (!cfg.resumeOnRestore || !checkpoint.pending) return
      if (state.chainCount >= cfg.maxAutoResume) return // 这条断点已经用尽自动续跑，等用户手动 /resume-guard
      if (checkpoint.status !== 'interrupted' && checkpoint.status !== 'resumed' && checkpoint.status !== 'restored') return
      const age = Date.now() - Date.parse(checkpoint.updatedAt || 0)
      if (!Number.isFinite(age) || age > cfg.restoreMaxAgeHours * 3600_000) return
      if (payload.source !== 'resume' && payload.source !== 'startup') return

      markAbnormal(state, {
        kind: 'restore',
        label: '上次会话异常中断（重开/重启）',
        message: checkpoint.cause && checkpoint.cause.message ? checkpoint.cause.message : '',
        at: Date.now(),
      })
    } catch (error) {
      warn('恢复断点失败：' + (error && error.message ? error.message : String(error)))
    }
  })

  function hydrate(state, checkpoint) {
    try {
      const progress = checkpoint.progress || {}
      if (Array.isArray(progress.files)) for (const file of progress.files) state.files.set(String(file), 0)
      if (Array.isArray(progress.todos)) state.todos = progress.todos.slice(-MAX_TODOS)
      if (typeof progress.lastAssistant === 'string') state.lastAssistant = progress.lastAssistant
      if (typeof progress.toolCalls === 'number') state.toolCalls = progress.toolCalls
      const objective = checkpoint.objective || {}
      if (typeof objective.user === 'string') state.lastUserText = objective.user
      const resume = checkpoint.resume || {}
      if (Number.isFinite(Number(resume.attempts))) state.chainCount = Math.max(0, Number(resume.attempts))
      if (checkpoint.cause) state.pendingCause = checkpoint.cause
      if (checkpoint.blocker) state.blocker = checkpoint.blocker
      if (checkpoint.status === 'gave_up' || checkpoint.status === 'blocked') state.gaveUp = true
      state.cwd = checkpoint.cwd || state.cwd
      state.hydratedFrom = checkpoint.status
    } catch {
      /* ignore */
    }
  }

  ctx.on('agent/disposed', ({ agent }) => {
    try {
      const state = states.get(String(agent.id))
      if (!state) return
      clearTimer(state)
      states.delete(String(agent.id))
    } catch {
      /* ignore */
    }
  })

  ctx.on('agent/error', (payload) => {
    try {
      const agent = payload && payload.agent
      if (!agent) return
      let state = states.get(String(agent.id))
      if (!state) {
        const isSubagent = Boolean(agent.session && agent.session.header && agent.session.header.origin === 'subagent')
        if (isSubagent && !cfg.resumeSubagents) return
        state = stateFor(agent)
      }
      const turn = Number(payload.turn)
      if (Number.isFinite(turn) && state.lastErrorTurn === turn) return
      state.lastErrorTurn = Number.isFinite(turn) ? turn : state.lastErrorTurn
      const failure = normalizeFailure(payload.error)
      const fatal = isFatalFailure(payload.error)
      markAbnormal(state, {
        kind: fatal ? 'fatal' : 'error',
        label: '模型请求失败',
        message: failure.message,
        code: failure.code,
        status: failure.status,
        failure,
        at: Date.now(),
      })
    } catch {
      /* ignore */
    }
  })

  ctx.on('session/event', (session, event) => {
    try {
      if (!event) return
      const id = String(session && session.id)
      let state = states.get(id)
      if (!state) {
        // 插件安装/重载时已经打开的会话不会再有 agent/created：从下一条事件起补挂状态
        const agents = ctx.get('agents')
        const live = agents && typeof agents.get === 'function' ? agents.get(id) : undefined
        if (!live) return
        const isSubagent = Boolean(live.session && live.session.header && live.session.header.origin === 'subagent')
        if (isSubagent && !cfg.resumeSubagents) return
        state = stateFor(live)
        const checkpoint = readCheckpoint(id)
        if (checkpoint) hydrate(state, checkpoint)
      }

      if (event.type === 'user/message') {
        const message = event.data
        if (!message) return
        if (state.ownMessageIds.has(String(message.id))) return
        const source = message.source || {}
        if (source.kind !== 'user') return
        const text = textOfContent(message.content)
        if (!text) return
        state.lastUserText = clip(text, MAX_TEXT)
        state.lastUserAt = Date.now()
        state.chainCount = 0
        state.resumeTimes = []
        state.gaveUp = false
        state.pendingCause = null
        state.blocker = null
        state.blockerNotified = false
        state.signals = []
        state.toolNames.clear()
        clearTimer(state)
        return
      }

      if (event.type === 'turn/start') {
        // 新一轮开始（用户、goal 轮次或本插件续跑）→ 取消待执行的续跑
        clearTimer(state)
        return
      }

      if (event.type === 'tool/call') {
        const data = event.data || {}
        state.toolCalls += 1
        setToolName(state, data.callId, data.name)
        captureTool(state, data.name, data.arguments)
        return
      }

      if (event.type === 'tool/ptc-dispatch') {
        const data = event.data || {}
        setToolName(state, data.subCallId, data.name)
        return
      }

      if (event.type === 'tool/result') {
        const data = event.data || {}
        const message = data.message || {}
        const callId = String(message.toolCallId || message.callId || (message.source && message.source.callId) || '')
        const toolName = state.toolNames.get(callId) || 'tool'
        const text = textOfToolResult(data)
        if (text) {
          pushSignal(state, { kind: 'tool', name: toolName, text: clip(text, 6000), at: Date.now() })
        }
        if (toolName === 'ask_user_question' || /"answers"\s*:\s*\[/.test(text)) {
          // 用户已经回答「下一步」询问 → 解除阻塞暂停，恢复守护
          state.blocker = null
          state.blockerNotified = false
          state.gaveUp = false
          state.pendingCause = null
          state.chainCount = 0
          state.resumeTimes = []
          state.signals = []
        }
        return
      }

      if (event.type === 'assistant/message') {
        const data = event.data || {}
        const message = data.message
        if (message && Array.isArray(message.content)) {
          const text = textOfContent(message.content)
          if (text) {
            state.lastAssistant = clip(text, MAX_LAST_ASSISTANT)
            pushSignal(state, { kind: 'assistant', text: clip(text, 4000), at: Date.now() })
          }
        }
        return
      }

      if (event.type === 'turn/end') {
        const data = event.data || {}
        const verdict = classifyTurnEnd(data.reason)
        if (verdict.kind === 'completed') {
          clearTimer(state)
          if (state.gaveUp && state.blocker) {
            // 已进入阻塞暂停：模型这轮的询问不算任务完成，继续等用户决定
            persist(state, 'blocked')
            return
          }
          const goal = goalSnapshot(state)
          const pendingTodos = state.todos.some((todo) => todo && todo.status !== 'completed')
          if (goal && goal.phase === 'active') {
            if (goal.activation === 'armed') {
              // goal 驱动器会自己续，别重复发消息；链条次数保留
              state.pendingCause = null
              persist(state, 'resumed')
            } else {
              // goal 还挂着，但自动续跑已被解除：这正是「已停止、无结果」的典型现场
              const blocker = detectBlocker(state.signals)
              if (blocker) {
                blockAndAsk(state, blocker)
                return
              }
              markAbnormal(state, { kind: 'silent', label: 'goal 仍在进行，但自动续跑已解除', at: Date.now() })
            }
          } else if (pendingTodos || cfg.resumeSilentStops) {
            const blocker = detectBlocker(state.signals)
            if (blocker) {
              blockAndAsk(state, blocker)
              return
            }
            if (cfg.resumeSilentStops) {
              markAbnormal(state, { kind: 'silent', label: '轮次正常结束但没有结果', at: Date.now() })
            } else {
              state.pendingCause = null
              persist(state, 'completed')
            }
          } else {
            state.pendingCause = null
            state.chainCount = 0
            state.resumeTimes = []
            state.blocker = null
            state.blockerNotified = false
            persist(state, 'completed')
          }
          return
        }

        if (verdict.abnormal && verdict.resumable) {
          const failure = verdict.failure || normalizeFailure(data.reason && data.reason.error)
          const fatal = isFatalFailure(failure)
          const cause = {
            kind: fatal ? 'fatal' : verdict.kind,
            label: verdict.label,
            message: verdict.message || failure.message,
            code: failure.code,
            status: failure.status,
            failure,
            at: Date.now(),
          }
          if (fatal) {
            state.pendingCause = state.pendingCause || cause
            giveUp(state, 'fatal')
            return
          }
          const blocker = detectBlocker(state.signals)
          if (blocker) {
            state.pendingCause = state.pendingCause || cause
            blockAndAsk(state, blocker)
            return
          }
          markAbnormal(state, cause)
          return
        }

        // 用户主动停止 / 卡死守卫收尾 / 会话释放：不自动续跑，但留下断点。
        // 用 stopped（pending=false）而不是 interrupted，避免重开会话时把「守卫判定打转」重新拉起来。
        clearTimer(state)
        state.pendingCause = null
        persist(state, verdict.kind === 'aborted' && verdict.cause === 'user' ? 'user_stopped' : 'stopped')
      }
    } catch (error) {
      warn('处理会话事件失败：' + (error && error.message ? error.message : String(error)))
    }
  })

  /**
   * 从会话日志里重建最近一条任务线索。
   * 用于「插件安装前就已经停掉」或「断点文件丢了」的会话：此时没有磁盘断点，
   * 但 transcript 里还有用户要求、工具调用和待办，手动 /resume-guard 仍然能接上。
   */
  function reconstructFromSession(agent) {
    const result = { lastUserText: '', toolCalls: 0, files: [], todos: [], lastAssistant: '' }
    try {
      const session = agent && agent.session
      if (!session || typeof session.snapshotEvents !== 'function') return result
      const events = session.snapshotEvents()
      const files = new Set()
      let lastAssistant = ''
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index]
        if (!event) continue
        if (event.type === 'user/message') {
          const message = event.data
          const text = textOfContent(message && message.content)
          if (text && message && message.source && message.source.kind === 'user' && !text.startsWith('【断点续跑')) {
            result.lastUserText = clip(text, MAX_TEXT)
            break
          }
          continue
        }
        if (event.type === 'tool/call' && event.data) {
          result.toolCalls += 1
          const name = String(event.data.name || '')
          if (name === 'todo_write') {
            try {
              const args = JSON.parse(event.data.arguments || '{}')
              if (Array.isArray(args.todos)) {
                result.todos = args.todos
                  .filter((todo) => todo && typeof todo === 'object')
                  .map((todo) => ({ content: clip(todo.content, 200), status: todo.status === 'completed' ? 'completed' : 'pending' }))
                  .slice(-MAX_TODOS)
              }
            } catch {
              /* ignore */
            }
          } else if (name === 'write' || name === 'edit' || name === 'ops_write' || name === 'apply_patch' || name === 'multi_edit') {
            try {
              const args = JSON.parse(event.data.arguments || '{}')
              const file = args.file_path || args.path || args.file
              if (typeof file === 'string' && file) files.add(file)
            } catch {
              /* ignore */
            }
          }
        }
        if (event.type === 'assistant/message' && !lastAssistant) {
          const text = textOfContent(event.data && event.data.message && event.data.message.content)
          if (text) lastAssistant = clip(text, MAX_LAST_ASSISTANT)
        }
      }
      result.files = [...files]
      result.lastAssistant = lastAssistant
    } catch {
      /* ignore */
    }
    return result
  }

  function hydrateFromReconstruction(state, recon) {
    if (recon.lastUserText) state.lastUserText = recon.lastUserText
    if (recon.toolCalls) state.toolCalls = recon.toolCalls
    for (const file of recon.files) state.files.set(file, 0)
    if (recon.todos.length) state.todos = recon.todos
    if (recon.lastAssistant) state.lastAssistant = recon.lastAssistant
  }

  function captureTool(state, name, rawArguments) {
    try {
      const toolName = String(name || '')
      if (!rawArguments || typeof rawArguments !== 'string' || rawArguments.length > 200_000) return
      const args = JSON.parse(rawArguments)
      if (!args || typeof args !== 'object') return

      if (toolName === 'todo_write' && Array.isArray(args.todos)) {
        state.todos = args.todos
          .filter((todo) => todo && typeof todo === 'object')
          .map((todo) => ({ content: clip(todo.content, 200), status: todo.status === 'completed' ? 'completed' : 'pending' }))
          .slice(-MAX_TODOS)
        return
      }

      if (toolName === 'write' || toolName === 'edit' || toolName === 'ops_write' || toolName === 'apply_patch' || toolName === 'multi_edit') {
        const file = args.file_path || args.path || args.file
        if (typeof file === 'string' && file) state.files.set(file, Date.now())
      }
    } catch {
      /* 工具参数不是 JSON 就忽略 */
    }
  }

  function textOfToolResult(data) {
    try {
      const message = data && data.message
      if (!message) return ''
      if (typeof message.content === 'string') return message.content.trim()
      return textOfContent(message.content)
    } catch {
      return ''
    }
  }

  // ---------- 界面命令 ----------

  ctx.inject(['commands'], (scope) => {
    try {
      scope.effect(() =>
        scope.commands.register({
          name: 'resume-guard',
          description: '从断点继续：读取本会话的中断档案，并立即发起一次续跑。',
          input: { hint: '可选：补充说明（会附在续跑消息前面）' },
          handler: (invocation) => {
            try {
              const agent = invocation && invocation.agent
              if (!agent) return { kind: 'error', text: '没有可续跑的会话。' }
              const state = stateFor(agent)
              let checkpoint = readCheckpoint(state.id)
              if (!checkpoint && !state.pendingCause) {
                // 没有磁盘断点（插件安装前停掉的会话、断点被删）时，从 transcript 现场重建
                const recon = reconstructFromSession(agent)
                if (!recon.lastUserText) {
                  return { kind: 'error', text: '本会话既没有断点记录，也没有找到可续跑的用户请求。' }
                }
                hydrateFromReconstruction(state, recon)
              }
              if (checkpoint) hydrate(state, checkpoint)
              clearTimer(state)
              state.gaveUp = false
              state.blocker = null
              state.blockerNotified = false
              state.chainCount = 0
              state.resumeTimes = []
              state.signals = []
              state.pendingCause = checkpoint && checkpoint.cause
                ? checkpoint.cause
                : { kind: 'manual', label: '用户手动续跑', at: Date.now() }
              const extra = String(invocation.rawInput || '').trim()
              if (extra) state.pendingCause.manualNote = clip(extra, 500)
              state.timer = setTimeout(() => {
                state.timer = null
                void attemptResume(state)
              }, 300)
              state.timer.unref?.()
              return {
                kind: 'success',
                text: '已从断点发起续跑。若模型仍然失败，会自动重试并在用尽后写一份中断档案到工作区 `.dsh-guard/`。',
              }
            } catch (error) {
              return { kind: 'error', text: '续跑失败：' + (error && error.message ? error.message : String(error)) }
            }
          },
        }),
      )
    } catch {
      /* 命令服务不可用时静默降级 */
    }
  })

  // ---------- 模型工具 ----------

  try {
    ctx.effect(() =>
      ctx.tools.register({
        name: 'resume_guard_status',
        description:
          'Read the resume-guard state for this session: the latest interruption checkpoint, how many automatic resumes were attempted, pending todos/files, and whether the guard gave up. Use it when a task was interrupted and you need to know where work stopped.',
        parameters: {
          session: { type: 'string', description: 'Optional session id; defaults to the current session.' },
        },
        timeoutMs: 15000,
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, value) => {
            const text = value && typeof value.text === 'string' ? value.text : JSON.stringify(value, null, 2)
            return [{ type: 'text', text }]
          },
        },
        async execute(args) {
          try {
            let id = args && typeof args.session === 'string' ? args.session.trim() : ''
            let state
            if (id) {
              state = states.get(id)
            } else {
              const agents = ctx.get('agents')
              const initiator = agents && typeof agents.currentInitiator === 'function' ? agents.currentInitiator() : undefined
              if (initiator) {
                id = String(initiator.id)
                state = states.get(id)
              }
            }
            const checkpoint = id ? readCheckpoint(id) : null
            if (!state && !checkpoint) {
              return { ok: false, text: '断点守护 v' + VERSION + '：没有这个会话的记录。' }
            }
            const lines = []
            lines.push('断点守护 v' + VERSION + ' · 会话 ' + (id || '未知'))
            if (state) {
              lines.push(`本轮链条：已自动续跑 ${state.chainCount}/${cfg.maxAutoResume} 次` + (state.gaveUp ? '（已放弃自动续跑）' : ''))
              if (state.pendingCause) lines.push('待续跑原因：' + (state.pendingCause.label || state.pendingCause.kind || '未知'))
              if (state.blocker) lines.push('阻塞（已暂停，等待用户决定）：' + (state.blocker.label || state.blocker.kind || '未知'))
              if (state.lastReportFile) lines.push('中断档案：' + state.lastReportFile)
            }
            if (checkpoint) {
              lines.push('最近断点：' + formatClock(Date.parse(checkpoint.updatedAt || 0)) + ' · ' + (checkpoint.status || 'unknown'))
              const cause = checkpoint.cause || {}
              if (cause.label) lines.push('原因：' + cause.label + (cause.message ? ' · ' + clip(cause.message, 200) : ''))
              if (checkpoint.blocker) {
                lines.push('检测到的阻塞：' + (checkpoint.blocker.label || checkpoint.blocker.kind || '未知'))
                if (checkpoint.blocker.detail) lines.push('阻塞明细：' + clip(checkpoint.blocker.detail, 200))
                if (Array.isArray(checkpoint.blocker.options)) lines.push('可选下一步：' + checkpoint.blocker.options.join('；'))
              }
              const objective = checkpoint.objective || {}
              if (objective.goal) lines.push('目标：' + clip(objective.goal, 300))
              else if (objective.user) lines.push('用户要求：' + clip(objective.user, 300))
              const progress = checkpoint.progress || {}
              lines.push(`进度：工具 ${progress.toolCalls || 0} 次 · 文件 ${(progress.files || []).length} 个 · 待办 ${(progress.todos || []).filter((t) => t.status !== 'completed').length} 项未完成`)
            }
            lines.push('文件：' + checkpointFile(id))
            return { ok: true, text: lines.join('\n'), data: { checkpoint } }
          } catch (error) {
            return { ok: false, text: '读取断点失败：' + (error && error.message ? error.message : String(error)) }
          }
        },
      }),
    )
  } catch (error) {
    warn('注册工具失败：' + (error && error.message ? error.message : String(error)))
  }
}
