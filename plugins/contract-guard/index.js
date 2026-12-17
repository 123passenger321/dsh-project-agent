// @local/dsh-contract-guard — DSH 运行时契约兜底 + 会话日志扫描修复
//
// 背景（2026-12-03 真实事故）：DSH 核心的 agent/inbox 入队（dsh-agent-loop）与
// Session.append（dsh-session）都不校验参数类型。插件把 string 传给 agent.followup()
// 时，字符串被原样写进 agent/inbox/spliced.inserted；v4 读取侧要求 inserted 全是
// 消息对象（dsh-session-format-v3-to-v4 抛 "requires message objects"），整条会话
// 因此被判损坏、无法再打开。
//
// 本插件在不修改 app.asar / 安装目录的前提下补三层：
//
//   A. 运行时兜底（Session.prototype.append，所有会话事件的唯一落盘入口）
//      - agent/inbox/spliced.inserted、session/title-llm-request.messages、
//        user/message：原语（string/number/boolean/bigint/null）归一化成合法
//        UserMessage；合法对象原样通过。
//      - 数组 / 函数 / 缺 id|role|content|source 的对象：在调用原 append 之前抛
//        TypeError，绝不写坏日志；数组批量 append 形式同样处理。
//      - system/assistant/tool/developer 的 message：必须是对象，原语无法安全推断
//        role，直接拒绝。
//
//   B. 通用守门（已核实签名的公开方法）
//      - Agent.send / followup / steer / inject / cancel
//      - AgentRegistry.get / list / currentInitiator
//      - Session.append（含批量）
//      - tools.register、commands.register
//      合法调用零改动；非法参数在原方法执行前抛清晰 TypeError，并写入事件日志。
//      未核实签名的方法一律不盲包，见 SKIPPED_METHODS / README。
//
//   C. 审计与修复（工具 contract_guard_scan / contract_guard_status）
//      - 递归扫描 ~/.dsh/sessions 下的 session.v4.jsonl.zstd，定位坏事件的
//        seq / 字段 / 索引；默认只报告。
//      - repair:true 时：先备份 .bak-contract-guard-<时间戳>，保留 header 帧原样，
//        只把可安全归一化的原语包成 UserMessage，事件重压为一个 zstd 帧，
//        临时文件 + 原子 rename，修复后自检。
//
// 全部只用 Node 内置模块（fs/os/path/zlib/crypto），零第三方依赖。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { randomUUID } from 'node:crypto'

export const name = 'dsh-contract-guard'
export const inject = ['tools', 'systemPrompt']

export const VERSION = '0.1.0'

/** Session.prototype.append 的包装标记（Symbol.for 保证跨模块唯一，重复加载只包一次）。 */
export const APPEND_MARK = Symbol.for('dsh-contract-guard.append')
/** 每个原型上已包装方法名的标记集合。 */
const METHODS_MARK = Symbol.for('dsh-contract-guard.methods')
/** 本插件自己抛出的 TypeError 标记，用来和核心自身的 TypeError 区分。 */
const CONTRACT_ERROR = Symbol.for('dsh-contract-guard.type-error')

/** zstd 帧魔数（小端 0xFD2FB528）。 */
const ZSTD_MAGIC = 0xfd2fb528
const EVENT_LOG_MAX_BYTES = 1024 * 1024
const DEFAULT_MAX_FILES = 500
const SESSION_LOG_FILENAME = 'session.v4.jsonl.zstd'

const defaultStateDir = () => path.join(os.homedir(), '.dsh', 'contract-guard')
const defaultSessionsRoot = () => path.join(os.homedir(), '.dsh', 'sessions')

/** 默认落盘位置（供 status 与测试核对：事件日志必须落在 ~/.dsh/contract-guard）。 */
export function defaultPaths() {
  const stateDir = defaultStateDir()
  return { stateDir, eventLog: path.join(stateDir, 'events.jsonl'), sessionsRoot: defaultSessionsRoot() }
}

export const DEFAULTS = {
  enabled: true,
  // 写路径上是否真的归一化（false = 只审计不修改，仍会对非法值抛错）
  repairOnWrite: true,
  scanOnStart: true,
  logEvents: true,
  includeInPrompt: true,
  stateDir: '',
  eventLogPath: '',
  scanRoot: '',
  scanMaxFiles: DEFAULT_MAX_FILES,
}

export function normalizeConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  return {
    enabled: c.enabled !== false,
    repairOnWrite: c.repairOnWrite !== false,
    scanOnStart: c.scanOnStart !== false,
    logEvents: c.logEvents !== false,
    includeInPrompt: c.includeInPrompt !== false,
    stateDir: typeof c.stateDir === 'string' ? c.stateDir.trim() : '',
    eventLogPath: typeof c.eventLogPath === 'string' ? c.eventLogPath.trim() : '',
    scanRoot: typeof c.scanRoot === 'string' ? c.scanRoot.trim() : '',
    scanMaxFiles: clampInt(c.scanMaxFiles, 1, 50000, DEFAULTS.scanMaxFiles),
  }
}

// ---------------------------------------------------------------------------
// 运行时状态
// ---------------------------------------------------------------------------

const PATCHED = {
  session: new Set(),
  agent: new Set(),
  registry: new Set(),
  tools: new Set(),
  commands: new Set(),
}

export const RUNTIME = {
  guard: 'disabled', // guarded | degraded | disabled
  degradeReason: '',
  config: { ...DEFAULTS },
  stateDir: defaultStateDir(),
  eventLog: path.join(defaultStateDir(), 'events.jsonl'),
  logEnabled: true,
  startedAt: 0,
  counts: {
    normalizedEvents: 0,
    normalizedItems: 0,
    rejected: 0,
    repairedFiles: 0,
    repairedEvents: 0,
    unrepairableItems: 0,
    degradedEvents: 0,
  },
  wrapped: {
    sessionPrototypes: 0,
    agentPrototypes: 0,
    registryPrototypes: 0,
    toolServices: 0,
    commandServices: 0,
    methods: [],
  },
  lastScan: null,
  skipped: [],
}

/** 未核实签名、因此**不**盲包的方法；README 与 contract_guard_status 都会列出。 */
export const SKIPPED_METHODS = [
  {
    method: 'Session.commit / Session.publicationEntry',
    reason: '核心内部提交原语，未在提取源码中核实公开签名；所有事件的公共落盘入口 Session.append 已覆盖。',
  },
  {
    method: 'AgentRegistry.register / enter / withInitiator / runWithInitiator',
    reason: 'Cordis 生命周期原语：返回值是可 await 的 effect disposer，身份被框架依赖，包装会改变 teardown 顺序；参数也由核心构造，不是用户输入。',
  },
  {
    method: 'Agent.runMaintenance / runTurn / wakeDriver / setPhase',
    reason: '内部驱动方法，参数与调用时机由核心掌握；插件不应调用，包装会干扰状态机。',
  },
  {
    method: 'SessionStore / SessionPreparation 的 create / fork / open',
    reason: '未在本机核心提取中核实完整公开签名，盲包风险大于收益。',
  },
  {
    method: 'tools.unregister / commands.unregister',
    reason: '卸载必须与注册返回的 disposer 完全对应，包装会破坏 identity。',
  },
  {
    method: 'ctx.on / ctx.emit / ctx.effect',
    reason: 'Cordis 框架方法，属于插件基础设施而非 DSH 公开契约，改包会影响所有插件加载。',
  },
]

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function clampInt(value, min, max, fallback) {
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function errorMessage(error) {
  if (error === undefined || error === null) return ''
  if (typeof error === 'string') return error
  if (typeof error === 'object' && typeof error.message === 'string') return error.message
  try {
    return String(error)
  } catch {
    return '<unrenderable>'
  }
}

export function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function valueTypeOf(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (value === undefined) return 'undefined'
  return typeof value
}

function typeLabel(value) {
  const type = valueTypeOf(value)
  if (type === 'array') return '数组'
  if (type === 'function') return '函数'
  if (type === 'undefined') return 'undefined'
  if (type === 'object') return '对象'
  return type
}

/** 只允许包装真正的类原型；拒绝把方法打到 Object.prototype 上污染全局。 */
function isPatchablePrototype(proto) {
  return Boolean(proto) &&
    (typeof proto === 'object' || typeof proto === 'function') &&
    proto !== Object.prototype &&
    proto !== Function.prototype
}

function isNormalizablePrimitive(value) {
  return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint'
}

function primitiveText(value) {
  if (value === null) return ''
  if (typeof value === 'bigint') return value.toString()
  return String(value)
}

function nowStamp(date) {
  const at = date || new Date()
  const pad = (v) => String(v).padStart(2, '0')
  return String(at.getFullYear()) + pad(at.getMonth() + 1) + pad(at.getDate()) + '-' + pad(at.getHours()) + pad(at.getMinutes()) + pad(at.getSeconds())
}

function stackFrames(limit) {
  const max = limit || 5
  try {
    const holder = {}
    if (typeof Error.captureStackTrace === 'function') Error.captureStackTrace(holder)
    const raw = String(holder.stack || '')
    return raw.split('\n').slice(1, 1 + max).map((line) => line.trim()).filter(Boolean)
  } catch {
    return []
  }
}

function contractError(message) {
  const error = new TypeError(message)
  try {
    Object.defineProperty(error, CONTRACT_ERROR, { value: true, enumerable: false })
  } catch {
    /* ignore */
  }
  return error
}

export function isContractError(error) {
  return Boolean(error && error[CONTRACT_ERROR])
}

// ---------------------------------------------------------------------------
// 事件日志（失败绝不影响 append 主流程）
// ---------------------------------------------------------------------------

export function logEvent(entry) {
  if (!RUNTIME.logEnabled) return
  try {
    const file = RUNTIME.eventLog
    fs.mkdirSync(path.dirname(file), { recursive: true })
    let size = 0
    try {
      size = fs.statSync(file).size
    } catch {
      size = 0
    }
    if (size > EVENT_LOG_MAX_BYTES) {
      const rotated = file + '.1'
      try {
        fs.rmSync(rotated, { force: true })
      } catch {
        /* ignore */
      }
      try {
        fs.renameSync(file, rotated)
      } catch {
        /* ignore */
      }
    }
    const payload = { time: new Date().toISOString(), version: VERSION, ...entry }
    fs.appendFileSync(file, JSON.stringify(payload) + '\n', 'utf8')
  } catch {
    /* 日志失败绝不能影响 append 主流程 */
  }
}

function reportNormalized(detail) {
  const repairs = Array.isArray(detail.repairs) ? detail.repairs : []
  let items = 0
  for (const row of repairs) items += Array.isArray(row.repairs) ? row.repairs.length : 0
  RUNTIME.counts.normalizedEvents += 1
  RUNTIME.counts.normalizedItems += items
  logEvent({ kind: 'normalize', ...detail, items, stack: stackFrames(5) })
}

function reportReject(detail) {
  RUNTIME.counts.rejected += 1
  logEvent({ kind: 'reject', ...detail, stack: stackFrames(6) })
}

function markDegraded(reason, detail) {
  RUNTIME.guard = 'degraded'
  // 只保留第一条原因：后面的连带失败通常是它的后果，先到的信息量最大。
  if (!RUNTIME.degradeReason) RUNTIME.degradeReason = String(reason)
  RUNTIME.counts.degradedEvents += 1
  logEvent({ kind: 'degraded', reason: String(reason), ...detail, stack: stackFrames(4) })
}

/**
 * 插件行可能先于 agents 服务激活：那时拿不到服务并不代表核心形状变化。
 * 第一个 agent 成功包装后自动恢复 guarded，避免长期误报降级。
 */
function maybeRecoverGuard() {
  if (RUNTIME.guard !== 'degraded') return
  if (!RUNTIME.degradeReason.includes('agents 服务')) return
  RUNTIME.guard = 'guarded'
  RUNTIME.degradeReason = ''
  logEvent({ kind: 'lifecycle', action: 'recovered', reason: 'agents 服务在首个 agent/created 后可用' })
}

// ---------------------------------------------------------------------------
// UserMessage 形状
// ---------------------------------------------------------------------------

/** 合法 UserMessage 的构造（DESIGN §2 Layer A）。 */
export function buildUserMessage(value) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: isNormalizablePrimitive(value) ? primitiveText(value) : '' }],
    source: { kind: 'user' },
  }
}

/** 返回缺失/不合法的字段名列表；空数组表示这是合法 UserMessage。 */
export function missingMessageFields(message) {
  if (!isObject(message)) return ['object']
  const missing = []
  if (typeof message.id !== 'string' || message.id.length === 0) missing.push('id')
  if (message.role !== 'user') missing.push('role')
  if (!Array.isArray(message.content)) missing.push('content')
  if (!isObject(message.source) || typeof message.source.kind !== 'string' || message.source.kind.length === 0) missing.push('source')
  return missing
}

// ---------------------------------------------------------------------------
// 事件归一化：strict（写路径，非法即抛）/ repair（扫描修复，不猜）
// ---------------------------------------------------------------------------

const LIST_FIELD_EVENTS = {
  'agent/inbox/spliced': 'inserted',
  'session/title-llm-request': 'messages',
}

const NESTED_MESSAGE_EVENTS = new Set(['system/message', 'assistant/message', 'tool/result', 'developer/message'])

function processMessageValue(value, where, mode, sink) {
  if (isObject(value)) {
    const missing = missingMessageFields(value)
    if (missing.length === 0) return { message: value, changed: false }
    const reason = '不是合法 UserMessage（缺 ' + missing.join('/') + '）'
    if (mode === 'repair') {
      sink.push({ field: where.field, index: where.index, reason, valueType: 'object', repairable: false })
      return { message: value, changed: false }
    }
    throw contractError('contract-guard: ' + where.label + ' ' + reason + '；已拒绝写入，避免损坏 v4 会话日志。')
  }
  if (!isNormalizablePrimitive(value)) {
    const type = valueTypeOf(value)
    const reason = '类型 ' + type + ' 无法安全归一化'
    if (mode === 'repair') {
      sink.push({ field: where.field, index: where.index, reason, valueType: type, repairable: false })
      return { message: value, changed: false }
    }
    throw contractError('contract-guard: ' + where.label + ' 是' + typeLabel(value) + '（typeof ' + type + '），' + reason + '；已拒绝写入，避免损坏 v4 会话日志。')
  }
  const message = buildUserMessage(value)
  sink.push({
    field: where.field,
    index: where.index,
    reason: '原语已归一化为 UserMessage',
    valueType: valueTypeOf(value),
    repairable: true,
    repaired: true,
    preview: primitiveText(value).slice(0, 80),
  })
  return { message, changed: true }
}

function processMessageList(list, where, mode, sink) {
  const wasArray = Array.isArray(list)
  const items = wasArray ? list : [list]
  let changed = false
  const out = items.map((item, index) => {
    const result = processMessageValue(item, { ...where, index }, mode, sink)
    if (result.changed) changed = true
    return result.message
  })
  if (!wasArray) {
    // v4 读取侧要求 inserted/messages 是消息数组；单个消息对象（哪怕是合法 UserMessage）
    // 也必须包成单元素数组，否则同样写坏日志。
    const packed = out[0]
    const packedValid = isObject(packed) && missingMessageFields(packed).length === 0
    const repairable = packedValid || isNormalizablePrimitive(list)
    sink.push({
      field: where.field,
      index: null,
      reason: where.field + ' 不是数组，已包成单元素数组（v4 读取侧要求消息数组）',
      valueType: valueTypeOf(list),
      repairable,
      repaired: repairable,
    })
    return { list: out, changed: true }
  }
  return { list: changed ? out : list, changed }
}

/**
 * 处理单个事件（内部实现）。
 * strict 模式：非法值抛 TypeError；repair 模式：不抛错，把不可修复项记进 sink。
 */
export function processEvent(type, data, mode, sink) {
  const currentMode = mode === 'repair' ? 'repair' : 'strict'
  const problems = Array.isArray(sink) ? sink : []
  if (typeof type !== 'string') return { data, changed: false }

  const field = LIST_FIELD_EVENTS[type]
  if (field !== undefined) {
    if (!isObject(data)) {
      const reason = 'data 必须是对象（收到 ' + valueTypeOf(data) + '）'
      if (currentMode === 'repair') {
        problems.push({ field: 'data', index: null, reason, valueType: valueTypeOf(data), repairable: false })
        return { data, changed: false }
      }
      throw contractError('contract-guard: ' + type + ' 的 ' + reason + '；已拒绝写入。')
    }
    const raw = data[field]
    if (raw === undefined) {
      const reason = '缺少 ' + field + ' 字段'
      if (currentMode === 'repair') {
        problems.push({ field, index: null, reason, valueType: 'undefined', repairable: false })
        return { data, changed: false }
      }
      throw contractError('contract-guard: ' + type + ' 的 ' + reason + '；已拒绝写入。')
    }
    const result = processMessageList(raw, { label: type + ' 的 ' + field, eventType: type, field }, currentMode, problems)
    if (!result.changed) return { data, changed: false }
    const next = { ...data }
    next[field] = result.list
    return { data: next, changed: true }
  }

  if (type === 'user/message') {
    const result = processMessageValue(data, { label: type + ' 的 data', eventType: type, field: 'data', index: null }, currentMode, problems)
    return { data: result.changed ? result.message : data, changed: result.changed }
  }

  if (NESTED_MESSAGE_EVENTS.has(type)) {
    if (!isObject(data)) {
      const reason = 'data 必须是对象（收到 ' + valueTypeOf(data) + '）'
      if (currentMode === 'repair') {
        problems.push({ field: 'data', index: null, reason, valueType: valueTypeOf(data), repairable: false })
        return { data, changed: false }
      }
      throw contractError('contract-guard: ' + type + ' 的 ' + reason + '；已拒绝写入。')
    }
    const message = data.message
    if (!isObject(message)) {
      const reason = 'data.message 必须是消息对象（收到 ' + valueTypeOf(message) + '），原语无法安全推断 role'
      if (currentMode === 'repair') {
        problems.push({ field: 'message', index: null, reason, valueType: valueTypeOf(message), repairable: false })
        return { data, changed: false }
      }
      throw contractError('contract-guard: ' + type + ' 的 ' + reason + '；已拒绝写入。')
    }
    return { data, changed: false }
  }

  // 其余事件类型：data 必须是 JSON 对象（v4 事件 envelope 的硬要求）。
  // 原语/数组/null 写进去与消息类事件一样会损坏日志，因此在原 append 之前拒绝。
  if (!isObject(data)) {
    const reason = 'data 必须是对象（收到 ' + valueTypeOf(data) + '）'
    if (currentMode === 'repair') {
      problems.push({ field: 'data', index: null, reason, valueType: valueTypeOf(data), repairable: false })
      return { data, changed: false }
    }
    throw contractError('contract-guard: ' + type + ' 的 ' + reason + '；已拒绝写入，避免损坏 v4 会话日志。')
  }
  return { data, changed: false }
}

/** 写路径归一化：返回 {data, changed, repairs}；非法值抛 TypeError。 */
export function normalizeEvent(type, data) {
  const sink = []
  const result = processEvent(type, data, 'strict', sink)
  return { data: result.data, changed: result.changed, repairs: sink.filter((row) => row.repaired) }
}

/** 扫描/修复用的宽松归一化：返回 {data, changed, problems}；任何情况都不抛错。 */
export function repairEvent(type, data) {
  const sink = []
  const result = processEvent(type, data, 'repair', sink)
  return { data: result.data, changed: result.changed, problems: sink }
}

// ---------------------------------------------------------------------------
// Layer A：Session.prototype.append
// ---------------------------------------------------------------------------

export function prepareAppend(type, data, opts) {
  const options = Array.isArray(opts) ? opts : []
  if (typeof type !== 'string') {
    if (!Array.isArray(type)) return { args: [type, data, ...options], changed: false }
    const repairs = []
    const rows = type.map((row, index) => {
      if (!Array.isArray(row)) {
        throw contractError('contract-guard: session.append 批量形式的第 ' + index + ' 项必须是 [type, data, opts] 数组，收到 ' + valueTypeOf(row) + '；已拒绝写入。')
      }
      const innerType = row[0]
      const innerData = row[1]
      const innerOpts = row[2]
      if (typeof innerType !== 'string') return row
      const result = normalizeEvent(innerType, innerData)
      if (!result.changed) return row
      repairs.push({ event: innerType, batchIndex: index, repairs: result.repairs })
      return [innerType, result.data, innerOpts]
    })
    return { args: [rows, ...options], changed: repairs.length > 0, repairs, batch: true }
  }
  const result = normalizeEvent(type, data)
  if (!result.changed) return { args: [type, data, ...options], changed: false }
  return { args: [type, result.data, ...options], changed: true, repairs: [{ event: type, repairs: result.repairs }] }
}

/**
 * 包装 Session.prototype.append。用 Symbol.for('dsh-contract-guard.append') 标记，重复调用只包一次。
 * @returns {{ok: boolean, already?: boolean, reason?: string}}
 */
export function patchSessionAppend(proto) {
  if (!isPatchablePrototype(proto)) {
    return { ok: false, reason: 'Session 原型不可用（不能是 Object.prototype）' }
  }
  if (proto[APPEND_MARK]) {
    PATCHED.session.add(proto)
    RUNTIME.wrapped.sessionPrototypes = PATCHED.session.size
    return { ok: true, already: true, reason: '' }
  }
  const original = proto.append
  if (typeof original !== 'function') {
    return { ok: false, reason: 'Session.prototype.append 不存在（核心形状变化）' }
  }

  const wrapped = function append(type, data, ...opts) {
    let prepared
    try {
      prepared = prepareAppend(type, data, opts)
    } catch (error) {
      if (isContractError(error)) {
        reportReject({
          scope: 'session.append',
          event: Array.isArray(type) ? 'batch' : String(type),
          valueType: valueTypeOf(Array.isArray(type) ? type : data),
          message: errorMessage(error),
        })
        throw error
      }
      // 兜底代码自己出错：绝不阻断主流程，原样放行。
      markDegraded('session.append 归一化内部错误: ' + errorMessage(error))
      return original.call(this, type, data, ...opts)
    }
    if (!prepared.changed) return original.apply(this, prepared.args)
    if (!RUNTIME.config.repairOnWrite) {
      // 只审计模式：记录但不改写。
      RUNTIME.counts.normalizedEvents += 1
      logEvent({ kind: 'normalize-audit-only', scope: 'session.append', repairs: prepared.repairs, stack: stackFrames(4) })
      return original.call(this, type, data, ...opts)
    }
    reportNormalized({ scope: 'session.append', event: prepared.batch ? 'batch' : String(type), repairs: prepared.repairs })
    return original.apply(this, prepared.args)
  }

  try {
    Object.defineProperty(proto, 'append', { value: wrapped, writable: true, configurable: true, enumerable: false })
    Object.defineProperty(proto, APPEND_MARK, { value: wrapped, configurable: true })
  } catch (error) {
    return { ok: false, reason: 'Session.prototype.append 不可写: ' + errorMessage(error) }
  }
  PATCHED.session.add(proto)
  RUNTIME.wrapped.sessionPrototypes = PATCHED.session.size
  if (!RUNTIME.wrapped.methods.includes('Session.append')) RUNTIME.wrapped.methods.push('Session.append')
  return { ok: true, already: false, reason: '' }
}

// ---------------------------------------------------------------------------
// Layer B：通用参数守门
// ---------------------------------------------------------------------------

function messageArgument(args, label, position) {
  const index = typeof position === 'number' ? position : 0
  const value = args[index]
  if (!isObject(value)) {
    const type = valueTypeOf(value)
    return {
      ok: false,
      label,
      scope: 'agent',
      valueType: type,
      message: '第 ' + (index + 1) + ' 个参数必须是 UserMessage 对象，收到 ' + type + '。请传 { id, role: "user", content: [{ type: "text", text }], source: { kind } }；字符串等原语一旦落盘会写坏 v4 会话日志的 agent/inbox/spliced。',
    }
  }
  // 与 Session.append 兜底共用同一套 UserMessage 形状判定（id/role/content/source），
  // 这样 API 边界与落盘边界不会出现"这里放行、那里拒绝"的裂缝。
  const missing = missingMessageFields(value)
  if (missing.length > 0) {
    return {
      ok: false,
      label,
      scope: 'agent',
      valueType: 'object',
      message: '消息不是合法 UserMessage（缺 ' + missing.join('/') + '）；必须包含 id、role: "user"、content 数组与 source.kind，否则一旦落盘会写坏 v4 会话日志的 agent/inbox/spliced。',
    }
  }
  return { ok: true }
}

export const VALIDATORS = {
  send: (args) => {
    const base = messageArgument(args, 'Agent.send')
    if (!base.ok) return base
    if (args.length > 1 && args[1] !== undefined) {
      const target = args[1]
      if (target !== 'next-turn' && target !== 'next-step') {
        return { ok: false, label: 'Agent.send', scope: 'agent', valueType: valueTypeOf(target), message: '第 2 个参数 target 必须是 "next-turn" 或 "next-step"，收到 ' + valueTypeOf(target) + '。' }
      }
    }
    if (args.length > 2 && args[2] !== undefined && typeof args[2] !== 'boolean') {
      return { ok: false, label: 'Agent.send', scope: 'agent', valueType: valueTypeOf(args[2]), message: '第 3 个参数 wakeup 必须是 boolean，收到 ' + valueTypeOf(args[2]) + '。' }
    }
    return { ok: true }
  },
  followup: (args) => messageArgument(args, 'Agent.followup'),
  steer: (args) => messageArgument(args, 'Agent.steer'),
  inject: (args) => messageArgument(args, 'Agent.inject'),
  cancel: (args) => {
    if (args.length > 1 && args[1] !== undefined && !isObject(args[1])) {
      return { ok: false, label: 'Agent.cancel', scope: 'agent', valueType: valueTypeOf(args[1]), message: '第 2 个参数 options 必须是对象，收到 ' + valueTypeOf(args[1]) + '。' }
    }
    return { ok: true }
  },
  registryGet: (args) => {
    const id = args[0]
    if (typeof id !== 'string' || id.length === 0) {
      return { ok: false, label: 'AgentRegistry.get', scope: 'registry', valueType: valueTypeOf(id), message: 'id 必须是非空字符串，收到 ' + valueTypeOf(id) + '。' }
    }
    return { ok: true }
  },
  registryList: (args) => {
    if (args.length > 0) {
      return { ok: false, label: 'AgentRegistry.list', scope: 'registry', valueType: valueTypeOf(args[0]), message: '不接受参数（收到 ' + args.length + ' 个）。' }
    }
    return { ok: true }
  },
  registryCurrentInitiator: (args) => {
    if (args.length > 0) {
      return { ok: false, label: 'AgentRegistry.currentInitiator', scope: 'registry', valueType: valueTypeOf(args[0]), message: '不接受参数（收到 ' + args.length + ' 个）。' }
    }
    return { ok: true }
  },
  toolsRegister: (args) => {
    const definition = args[0]
    if (!isObject(definition)) {
      return { ok: false, label: 'tools.register', scope: 'tools', valueType: valueTypeOf(definition), message: 'definition 必须是对象，收到 ' + valueTypeOf(definition) + '。' }
    }
    if (typeof definition.name !== 'string' || definition.name.length === 0) {
      return { ok: false, label: 'tools.register', scope: 'tools', valueType: 'object', message: 'definition.name 必须是非空字符串。' }
    }
    if (definition.description !== undefined && typeof definition.description !== 'string') {
      return { ok: false, label: 'tools.register', scope: 'tools', valueType: valueTypeOf(definition.description), message: 'definition.description 必须是字符串，收到 ' + valueTypeOf(definition.description) + '。' }
    }
    return { ok: true }
  },
  commandsRegister: (args) => {
    const definition = args[0]
    if (!isObject(definition)) {
      return { ok: false, label: 'commands.register', scope: 'commands', valueType: valueTypeOf(definition), message: 'definition 必须是对象，收到 ' + valueTypeOf(definition) + '。' }
    }
    if (typeof definition.name !== 'string' || definition.name.length === 0) {
      return { ok: false, label: 'commands.register', scope: 'commands', valueType: 'object', message: 'definition.name 必须是非空字符串。' }
    }
    if (typeof definition.description !== 'string' || definition.description.trim().length === 0) {
      return { ok: false, label: 'commands.register', scope: 'commands', valueType: valueTypeOf(definition.description), message: 'definition.description 必须是非空字符串（与核心 normalizeDefinition 一致）。' }
    }
    if (typeof definition.handler !== 'function') {
      return { ok: false, label: 'commands.register', scope: 'commands', valueType: valueTypeOf(definition.handler), message: 'definition.handler 必须是函数（与核心 normalizeDefinition 一致）。' }
    }
    if (definition.input !== undefined) {
      if (!isObject(definition.input) || typeof definition.input.hint !== 'string' || definition.input.hint.trim().length === 0) {
        return { ok: false, label: 'commands.register', scope: 'commands', valueType: valueTypeOf(definition.input), message: 'definition.input.hint 必须是非空字符串（与核心 normalizeDefinition 一致）。' }
      }
    }
    return { ok: true }
  },
}

/**
 * 给一个原型上的方法注册参数校验。合法调用原样转发；非法参数先抛 TypeError。
 * @returns {{method: string, ok: boolean, already?: boolean, reason?: string}}
 */
export function patchMethod(proto, method, validate) {
  if (!proto || (typeof proto !== 'object' && typeof proto !== 'function')) {
    return { method, ok: false, reason: '原型不可用' }
  }
  const original = proto[method]
  if (typeof original !== 'function') return { method, ok: false, reason: '方法不存在' }

  let marks = proto[METHODS_MARK]
  if (!marks || typeof marks.has !== 'function') {
    marks = new Set()
    try {
      Object.defineProperty(proto, METHODS_MARK, { value: marks, configurable: true })
    } catch (error) {
      return { method, ok: false, reason: '原型不可写: ' + errorMessage(error) }
    }
  }
  if (marks.has(method)) return { method, ok: true, already: true }

  const wrapped = function guarded(...args) {
    let verdict
    try {
      verdict = validate(args, this)
    } catch (error) {
      // 校验器自身出错不能影响调用方
      verdict = null
      markDegraded(method + ' 校验器内部错误: ' + errorMessage(error))
    }
    if (verdict && verdict.ok === false) {
      const error = contractError('contract-guard: ' + verdict.label + ' ' + verdict.message)
      reportReject({
        scope: verdict.scope || 'method',
        event: method,
        valueType: verdict.valueType || '',
        message: errorMessage(error),
      })
      throw error
    }
    return original.apply(this, args)
  }

  try {
    Object.defineProperty(proto, method, { value: wrapped, writable: true, configurable: true, enumerable: false })
  } catch (error) {
    return { method, ok: false, reason: '方法不可写: ' + errorMessage(error) }
  }
  marks.add(method)
  if (!RUNTIME.wrapped.methods.includes(method)) RUNTIME.wrapped.methods.push(method)
  return { method, ok: true }
}

/** 包装 Agent 原型（send/followup/steer/inject/cancel）。 */
export function patchAgentPrototype(proto) {
  if (!isPatchablePrototype(proto)) {
    return { ok: false, reason: 'Agent 原型不可用（不能是 Object.prototype）', results: [] }
  }
  const results = [
    patchMethod(proto, 'send', VALIDATORS.send),
    patchMethod(proto, 'followup', VALIDATORS.followup),
    patchMethod(proto, 'steer', VALIDATORS.steer),
    patchMethod(proto, 'inject', VALIDATORS.inject),
    patchMethod(proto, 'cancel', VALIDATORS.cancel),
  ]
  PATCHED.agent.add(proto)
  RUNTIME.wrapped.agentPrototypes = PATCHED.agent.size
  return { ok: results.some((row) => row.ok), results }
}

/** 包装 AgentRegistry 原型（get/list/currentInitiator）。 */
export function patchRegistryPrototype(proto) {
  if (!isPatchablePrototype(proto)) {
    return { ok: false, reason: 'AgentRegistry 原型不可用（不能是 Object.prototype）', results: [] }
  }
  const results = [
    patchMethod(proto, 'get', VALIDATORS.registryGet),
    patchMethod(proto, 'list', VALIDATORS.registryList),
    patchMethod(proto, 'currentInitiator', VALIDATORS.registryCurrentInitiator),
  ]
  PATCHED.registry.add(proto)
  RUNTIME.wrapped.registryPrototypes = PATCHED.registry.size
  return { ok: results.some((row) => row.ok), results }
}

/** 包装 tools/commands 的 register()；实例自有方法就包实例，否则包原型。 */
export function patchServiceRegister(service, kind) {
  const validate = kind === 'tools' ? VALIDATORS.toolsRegister : VALIDATORS.commandsRegister
  if (!service || typeof service.register !== 'function') {
    return { method: 'register', ok: false, reason: kind + '.register 不可用（服务不存在或核心形状变化）' }
  }
  const own = Object.prototype.hasOwnProperty.call(service, 'register')
  const holder = own ? service : Object.getPrototypeOf(service)
  if (!isPatchablePrototype(holder)) {
    return { method: 'register', ok: false, reason: kind + '.register 的宿主原型不可包装（不能是 Object.prototype）' }
  }
  const result = patchMethod(holder, 'register', validate)
  if (result.ok && !result.already) {
    const bucket = kind === 'tools' ? PATCHED.tools : PATCHED.commands
    bucket.add(holder)
    if (kind === 'tools') RUNTIME.wrapped.toolServices = bucket.size
    else RUNTIME.wrapped.commandServices = bucket.size
  }
  return result
}

// ---------------------------------------------------------------------------
// zstd 多帧容器（与 dsh-session-persistence-jsonl 相同的帧布局）
// ---------------------------------------------------------------------------

/**
 * 按 zstd 帧结构切分字节流（不解压）。
 * @returns {{frames: Array<{start: number, end: number}>, tornStart?: number}}
 */
export function scanZstdFrames(buffer, maxFrames) {
  const limit = typeof maxFrames === 'number' && Number.isFinite(maxFrames) ? maxFrames : Number.POSITIVE_INFINITY
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error('corrupt Zstandard session log: invalid frame magic at byte ' + offset)
    }
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 24) !== 0) throw new Error('corrupt Zstandard session log: reserved frame-header bit at byte ' + (offset - 1))
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : (1 << contentSizeFlag)
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) throw new Error('corrupt Zstandard session log: reserved block type at byte ' + (offset - 3))
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
    if (frames.length === limit) return { frames }
  }
  return { frames }
}

/** 解出 header 帧（原样字节）+ 事件正文字节。 */
export function decodeSessionLog(buffer) {
  const scanned = scanZstdFrames(buffer)
  if (scanned.frames.length === 0) throw new Error('corrupt Zstandard session log: no complete frame')
  const headerFrame = buffer.subarray(scanned.frames[0].start, scanned.frames[0].end)
  const header = zlib.zstdDecompressSync(headerFrame)
  if (header.length === 0 || header.indexOf(10) !== header.length - 1) {
    throw new Error('corrupt Zstandard session log: first frame is not exactly one header line')
  }
  const parts = []
  for (let index = 1; index < scanned.frames.length; index += 1) {
    const frame = scanned.frames[index]
    parts.push(zlib.zstdDecompressSync(buffer.subarray(frame.start, frame.end)))
  }
  return {
    headerFrame: Buffer.from(headerFrame),
    headerText: header.toString('utf8'),
    body: Buffer.concat(parts),
    frames: scanned.frames,
    tornStart: scanned.tornStart,
  }
}

const ZSTD_CHECKSUM_OPTIONS = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } }

/** 压缩一个独立可解码、带校验和的 zstd 帧。 */
export function compressFrame(text) {
  return zlib.zstdCompressSync(Buffer.from(text, 'utf8'), ZSTD_CHECKSUM_OPTIONS)
}

/** 把事件正文字节切行；报告末行是否缺少换行结束符。 */
export function splitEventLines(body) {
  const text = body.toString('utf8')
  if (text.length === 0) return { lines: [], trailingNewline: true }
  const trailingNewline = text.endsWith('\n')
  const raw = text.split('\n')
  if (trailingNewline) raw.pop()
  return { lines: raw.map((line, index) => ({ number: index + 1, text: line })), trailingNewline }
}

// ---------------------------------------------------------------------------
// Layer C：扫描 / 修复
// ---------------------------------------------------------------------------

/** 分析一个会话文件：返回坏事件定位（行号 / seq / 字段 / 索引）。 */
export function analyzeSessionFile(file) {
  let buffer
  try {
    buffer = fs.readFileSync(file)
  } catch (error) {
    return { file, ok: false, corrupt: 0, problems: [], error: '读取失败: ' + errorMessage(error) }
  }
  let decoded
  try {
    decoded = decodeSessionLog(buffer)
  } catch (error) {
    return { file, ok: false, corrupt: 0, problems: [], undecodable: true, error: errorMessage(error) }
  }
  const split = splitEventLines(decoded.body)
  const problems = []
  for (const line of split.lines) {
    if (line.text.trim().length === 0) continue
    let row
    try {
      row = JSON.parse(line.text)
    } catch (error) {
      problems.push({ line: line.number, seq: null, type: null, field: 'row', index: null, reason: 'JSON 解析失败: ' + errorMessage(error), valueType: 'string', repairable: false })
      continue
    }
    if (!isObject(row)) {
      problems.push({ line: line.number, seq: null, type: null, field: 'row', index: null, reason: '事件不是对象（' + valueTypeOf(row) + '）', valueType: valueTypeOf(row), repairable: false })
      continue
    }
    const type = typeof row.type === 'string' ? row.type : null
    if (type === null) continue
    const result = repairEvent(type, row.data)
    for (const problem of result.problems) {
      problems.push({
        line: line.number,
        seq: typeof row.seq === 'number' ? row.seq : null,
        type,
        field: problem.field,
        index: problem.index,
        reason: problem.reason,
        valueType: problem.valueType,
        repairable: problem.repairable,
      })
    }
  }
  if (!split.trailingNewline && split.lines.length > 0) {
    problems.push({ line: split.lines.length, seq: null, type: null, field: 'row', index: null, reason: '最后一个事件行没有换行结束符', valueType: 'string', repairable: false })
  }
  return {
    file,
    ok: true,
    corrupt: problems.length,
    problems,
    torn: decoded.tornStart !== undefined,
    frames: decoded.frames.length,
    headerText: decoded.headerText.trim(),
  }
}

/**
 * 修复一个会话文件：备份 → 保留 header 帧 → 只归一化可修复的原语 → 原子替换 → 自检。
 */
export function repairSessionFile(file) {
  let buffer
  try {
    buffer = fs.readFileSync(file)
  } catch (error) {
    return { file, ok: false, repaired: 0, unrepairable: 0, backup: null, changed: false, reason: '读取失败: ' + errorMessage(error) }
  }
  let decoded
  try {
    decoded = decodeSessionLog(buffer)
  } catch (error) {
    return { file, ok: false, repaired: 0, unrepairable: 0, backup: null, changed: false, reason: errorMessage(error) }
  }
  if (decoded.tornStart !== undefined) {
    return { file, ok: false, repaired: 0, unrepairable: 0, backup: null, changed: false, reason: '文件末尾有未完成的 zstd 帧，拒绝自动修复' }
  }

  const split = splitEventLines(decoded.body)
  let repaired = 0
  let unrepairable = 0
  const outLines = split.lines.map((line) => {
    if (line.text.trim().length === 0) return line.text
    let row
    try {
      row = JSON.parse(line.text)
    } catch {
      unrepairable += 1
      return line.text
    }
    if (!isObject(row) || typeof row.type !== 'string') return line.text
    const result = repairEvent(row.type, row.data)
    let fixed = 0
    let broken = 0
    for (const problem of result.problems) {
      if (problem.repairable) fixed += 1
      else broken += 1
    }
    unrepairable += broken
    if (!result.changed || fixed === 0) return line.text
    repaired += fixed
    row.data = result.data
    return JSON.stringify(row)
  })

  if (repaired === 0) {
    return { file, ok: unrepairable === 0, repaired: 0, unrepairable, backup: null, changed: false }
  }

  const backup = file + '.bak-contract-guard-' + nowStamp()
  try {
    fs.copyFileSync(file, backup)
  } catch (error) {
    return { file, ok: false, repaired: 0, unrepairable, backup: null, changed: false, reason: '备份失败: ' + errorMessage(error) }
  }

  const body = outLines.length === 0 ? '' : outLines.join('\n') + '\n'
  const next = Buffer.concat([decoded.headerFrame, compressFrame(body)])
  const tmp = file + '.' + randomUUID().slice(0, 8) + '.tmp'
  try {
    fs.writeFileSync(tmp, next)
    try {
      const fd = fs.openSync(tmp, 'r+')
      try {
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      /* fsync 不可用也不影响正确性 */
    }
    fs.renameSync(tmp, file)
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      /* ignore */
    }
    return { file, ok: false, repaired: 0, unrepairable, backup, changed: false, reason: '写入失败: ' + errorMessage(error) }
  }

  const check = analyzeSessionFile(file)
  return {
    file,
    ok: check.corrupt === 0,
    repaired,
    unrepairable,
    backup,
    changed: true,
    selfCheckCorrupt: check.corrupt,
    selfCheckProblems: check.problems.slice(0, 10),
  }
}

function findSessionLogs(root, maxFiles) {
  const files = []
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (files.length >= maxFiles) return { files, truncated: true }
      if (entry.isSymbolicLink && entry.isSymbolicLink()) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue
        stack.push(full)
      } else if (entry.isFile() && entry.name === SESSION_LOG_FILENAME) {
        files.push(full)
      }
    }
  }
  return { files, truncated: false }
}

/**
 * 扫描（可选修复）会话日志。
 * @param {{repair?: boolean, root?: string, maxFiles?: number, persist?: boolean}} options
 */
export function scanSessions(options) {
  const opts = options && typeof options === 'object' ? options : {}
  const repair = opts.repair === true
  const root = typeof opts.root === 'string' && opts.root.trim().length > 0
    ? path.resolve(opts.root.trim())
    : (RUNTIME.config.scanRoot || defaultSessionsRoot())
  const maxFiles = clampInt(opts.maxFiles, 1, 50000, RUNTIME.config.scanMaxFiles || DEFAULT_MAX_FILES)
  const persist = opts.persist !== false

  const summary = {
    ok: true,
    time: new Date().toISOString(),
    root,
    repair,
    scanned: 0,
    corrupt: 0,
    repaired: 0,
    unrepairable: 0,
    backups: [],
    files: [],
    errors: [],
    truncated: false,
  }

  let found
  try {
    found = findSessionLogs(root, maxFiles)
  } catch (error) {
    summary.ok = false
    summary.errors.push({ root, error: errorMessage(error) })
    return summary
  }
  summary.truncated = found.truncated

  for (const file of found.files) {
    const analysis = analyzeSessionFile(file)
    summary.scanned += 1
    if (analysis.corrupt === 0 && !analysis.undecodable) continue
    summary.corrupt += 1
    const entry = {
      file,
      corrupt: analysis.corrupt,
      torn: analysis.torn === true,
      error: analysis.error || null,
      problems: analysis.problems.slice(0, 25),
      repaired: 0,
    }
    if (analysis.undecodable) summary.errors.push({ file, error: analysis.error })
    if (repair && analysis.corrupt > 0) {
      const result = repairSessionFile(file)
      entry.repaired = result.repaired
      entry.backup = result.backup
      entry.repairError = result.reason || null
      entry.selfCheckCorrupt = result.selfCheckCorrupt === undefined ? null : result.selfCheckCorrupt
      summary.repaired += result.repaired
      if (result.backup) summary.backups.push(result.backup)
      if (result.repaired > 0) {
        RUNTIME.counts.repairedFiles += 1
        RUNTIME.counts.repairedEvents += result.repaired
      }
      if (result.reason) summary.errors.push({ file, error: result.reason })
    }
    let brokenItems = 0
    for (const problem of analysis.problems) if (!problem.repairable) brokenItems += 1
    summary.unrepairable += brokenItems
    RUNTIME.counts.unrepairableItems += brokenItems
    summary.files.push(entry)
  }

  summary.ok = summary.errors.length === 0
  RUNTIME.lastScan = {
    time: summary.time,
    root,
    repair,
    scanned: summary.scanned,
    corrupt: summary.corrupt,
    repaired: summary.repaired,
    unrepairable: summary.unrepairable,
    files: summary.files.length,
    truncated: summary.truncated,
  }

  if (persist) {
    try {
      const target = path.join(RUNTIME.stateDir, 'last-scan.json')
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, JSON.stringify(summary, null, 2), 'utf8')
    } catch {
      /* 写不了扫描摘要也不能影响返回结果 */
    }
  }

  logEvent({
    kind: repair ? 'repair-scan' : 'scan',
    root,
    scanned: summary.scanned,
    corrupt: summary.corrupt,
    repaired: summary.repaired,
    unrepairable: summary.unrepairable,
    maxFiles,
    truncated: summary.truncated,
  })
  return summary
}

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------

/** contract_guard_status 的数据形状（internals 级别即可测试）。 */
export function describeStatus() {
  return {
    name,
    version: VERSION,
    guard: RUNTIME.guard,
    degradeReason: RUNTIME.degradeReason || null,
    enabled: RUNTIME.config.enabled,
    repairOnWrite: RUNTIME.config.repairOnWrite,
    startedAt: RUNTIME.startedAt ? new Date(RUNTIME.startedAt).toISOString() : null,
    wrapped: {
      sessionPrototypes: PATCHED.session.size,
      agentPrototypes: PATCHED.agent.size,
      registryPrototypes: PATCHED.registry.size,
      toolServices: PATCHED.tools.size,
      commandServices: PATCHED.commands.size,
      methods: [...RUNTIME.wrapped.methods].sort(),
    },
    counts: { ...RUNTIME.counts },
    lastScan: RUNTIME.lastScan,
    eventLog: RUNTIME.eventLog,
    stateDir: RUNTIME.stateDir,
    // 扁平清单：快速判断"哪些方法真的被守门 / 哪些明确未覆盖"
    guardedMethods: [...RUNTIME.wrapped.methods].sort(),
    skippedMethods: SKIPPED_METHODS.map((row) => row.method),
    skipped: SKIPPED_METHODS.map((row) => ({ ...row })),
    config: { ...RUNTIME.config },
  }
}

export function statusText(status) {
  const lines = []
  lines.push('契约兜底 v' + status.version + ' · 状态 ' + status.guard)
  if (status.degradeReason) lines.push('降级原因：' + status.degradeReason)
  lines.push('已包装：Session 原型 ' + status.wrapped.sessionPrototypes + ' · Agent 原型 ' + status.wrapped.agentPrototypes + ' · 注册表原型 ' + status.wrapped.registryPrototypes + ' · tools ' + status.wrapped.toolServices + ' · commands ' + status.wrapped.commandServices)
  lines.push('方法：' + (status.wrapped.methods.length ? status.wrapped.methods.join(', ') : '（尚未包装）'))
  lines.push('计数：归一化事件 ' + status.counts.normalizedEvents + '（项 ' + status.counts.normalizedItems + '） · 拒绝 ' + status.counts.rejected + ' · 修复文件 ' + status.counts.repairedFiles + '（事件 ' + status.counts.repairedEvents + '）')
  if (status.lastScan) {
    lines.push('最近扫描：' + status.lastScan.time + ' · ' + status.lastScan.root + ' · 扫描 ' + status.lastScan.scanned + ' · 损坏 ' + status.lastScan.corrupt + ' · 修复 ' + status.lastScan.repaired)
  } else {
    lines.push('最近扫描：无（contract_guard_scan 可递归扫描 ~/.dsh/sessions）')
  }
  lines.push('事件日志：' + status.eventLog)
  lines.push('守门方法 ' + (status.guardedMethods || []).length + ' 个 · 未覆盖方法 ' + (status.skippedMethods || []).length + ' 个（见 guardedMethods / skippedMethods / skipped 字段与 README）')
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// 系统提示
// ---------------------------------------------------------------------------

export const PROMPT_TEXT = [
  '<contract-guard>',
  '调用 agent.followup / steer / inject 时必须传 UserMessage 对象：{ id, role: "user", content: [{ type: "text", text }], source: { kind } }。',
  'contract-guard 会在 Session.append 边界兜底并记录；数组、函数、缺字段对象会被直接拒绝（TypeError）。',
  '已损坏的 v4 会话日志用 contract_guard_scan 定位；只有显式 repair:true 才会备份并修复。',
  '</contract-guard>',
].join('\n')

// ---------------------------------------------------------------------------
// 插件入口
// ---------------------------------------------------------------------------

function attachAgent(agent) {
  let sessionProto
  try {
    const session = agent && agent.session
    sessionProto = session ? Object.getPrototypeOf(session) : undefined
  } catch (error) {
    markDegraded('读取 agent.session 失败: ' + errorMessage(error))
    return { ok: false }
  }
  if (!sessionProto) {
    markDegraded('agent.session 不可用（核心形状变化）')
    return { ok: false }
  }
  const sessionResult = patchSessionAppend(sessionProto)
  if (!sessionResult.ok) markDegraded(sessionResult.reason || 'Session.prototype.append 包装失败')

  let agentResult = { ok: false, results: [] }
  try {
    agentResult = patchAgentPrototype(Object.getPrototypeOf(agent))
    for (const row of agentResult.results) {
      if (!row.ok) markDegraded('Agent.' + row.method + ' 包装失败: ' + row.reason)
    }
  } catch (error) {
    markDegraded('Agent 原型包装失败: ' + errorMessage(error))
  }
  if (sessionResult.ok) maybeRecoverGuard()
  return { ok: sessionResult.ok || agentResult.ok }
}

export function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig)
  RUNTIME.config = cfg
  RUNTIME.stateDir = cfg.stateDir || defaultStateDir()
  RUNTIME.eventLog = cfg.eventLogPath || path.join(RUNTIME.stateDir, 'events.jsonl')
  RUNTIME.logEnabled = cfg.logEvents
  RUNTIME.startedAt = Date.now()
  RUNTIME.skipped = SKIPPED_METHODS

  if (!cfg.enabled) {
    RUNTIME.guard = 'disabled'
    logEvent({ kind: 'lifecycle', action: 'disabled' })
    return
  }
  RUNTIME.guard = 'guarded'
  RUNTIME.degradeReason = ''

  if (cfg.includeInPrompt) {
    try {
      ctx.effect(() => ctx.systemPrompt.section({ name: 'contract-guard', order: 43, text: PROMPT_TEXT }))
    } catch {
      /* 系统提示不可用也不能让插件挂掉 */
    }
  }

  // 1) AgentRegistry 原型 + 已有 Agent（Session.append / Agent 方法）
  try {
    const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
    if (agents && typeof agents.list === 'function') {
      const registryResult = patchRegistryPrototype(Object.getPrototypeOf(agents))
      for (const row of registryResult.results) {
        if (!row.ok) markDegraded('AgentRegistry.' + row.method + ' 包装失败: ' + row.reason)
      }
      const live = agents.list()
      for (const agent of Array.isArray(live) ? live : []) attachAgent(agent)
      const initiator = typeof agents.currentInitiator === 'function' ? agents.currentInitiator() : undefined
      if (initiator) attachAgent(initiator)
    } else {
      markDegraded('拿不到 agents 服务（ctx.get("agents") 不可用）')
    }
  } catch (error) {
    markDegraded('初始化 agents 失败: ' + errorMessage(error))
  }

  // 2) 新 Agent
  try {
    ctx.on('agent/created', (payload) => {
      try {
        const agent = payload && typeof payload === 'object' && payload.agent ? payload.agent : payload
        if (agent && typeof agent === 'object') attachAgent(agent)
      } catch (error) {
        markDegraded('agent/created 处理失败: ' + errorMessage(error))
      }
    })
  } catch (error) {
    markDegraded('订阅 agent/created 失败: ' + errorMessage(error))
  }

  // 3) tools.register / commands.register
  for (const kind of ['tools', 'commands']) {
    try {
      const service = typeof ctx.get === 'function' ? ctx.get(kind) : undefined
      const result = patchServiceRegister(service, kind)
      if (!result.ok) markDegraded(kind + '.register 未覆盖: ' + result.reason)
    } catch (error) {
      markDegraded(kind + '.register 包装失败: ' + errorMessage(error))
    }
  }

  // 4) 模型工具
  try {
    ctx.effect(() =>
      ctx.tools.register({
        name: 'contract_guard_status',
        description:
          'Read contract-guard status: patch state (guarded/degraded/disabled), how many Session/Agent prototypes are wrapped, normalization/rejection/repair counters, the latest session-log scan, skipped methods and the event-log path. Use it when you need to know whether the runtime contract guard is active.',
        parameters: {},
        timeoutMs: 15000,
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, value) => {
            const status = value && value.status ? value.status : value
            return [{ type: 'text', text: statusText(status) }]
          },
        },
        async execute() {
          const status = describeStatus()
          return { ok: status.guard !== 'degraded', text: statusText(status), status }
        },
      }),
    )
  } catch (error) {
    markDegraded('注册 contract_guard_status 失败: ' + errorMessage(error))
  }

  try {
    ctx.effect(() =>
      ctx.tools.register({
        name: 'contract_guard_scan',
        description:
          'Scan DSH v4 session logs (session.v4.jsonl.zstd) for contract-breaking events such as agent/inbox/spliced.inserted entries that are not message objects. Reports the file, event seq, field and item index. Default is report-only; pass repair:true to back up, normalize only safely-repairable primitives, keep the header frame, atomically replace the file and self-check afterwards.',
        parameters: {
          repair: { type: 'boolean', description: 'Repair instead of only reporting (default false). Backs up to <file>.bak-contract-guard-<timestamp> first.' },
          root: { type: 'string', description: 'Session storage root; defaults to ~/.dsh/sessions.' },
          maxFiles: { type: 'number', description: 'Maximum session log files to scan (default 500).' },
        },
        timeoutMs: 120000,
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, value) => {
            const lines = []
            lines.push('扫描完成：' + value.root + ' · 文件 ' + value.scanned + ' · 损坏 ' + value.corrupt + ' · 修复事件 ' + value.repaired + ' · 无法修复 ' + value.unrepairable)
            for (const entry of (value.files || []).slice(0, 10)) {
              lines.push('- ' + entry.file)
              lines.push('  坏事件 ' + entry.corrupt + (entry.repaired ? '，已修复 ' + entry.repaired : '') + (entry.backup ? '，备份 ' + entry.backup : ''))
              for (const problem of (entry.problems || []).slice(0, 5)) {
                lines.push('  · seq=' + problem.seq + ' type=' + problem.type + ' 字段=' + problem.field + ' 索引=' + (problem.index === null || problem.index === undefined ? '-' : problem.index) + ' (' + problem.reason + ')')
              }
            }
            return [{ type: 'text', text: lines.join('\n') }]
          },
        },
        async execute(args) {
          const summary = scanSessions({
            repair: args && args.repair === true,
            root: args && typeof args.root === 'string' ? args.root : undefined,
            maxFiles: args && args.maxFiles !== undefined ? args.maxFiles : undefined,
          })
          return summary
        },
      }),
    )
  } catch (error) {
    markDegraded('注册 contract_guard_scan 失败: ' + errorMessage(error))
  }

  logEvent({
    kind: 'lifecycle',
    action: 'applied',
    guard: RUNTIME.guard,
    stateDir: RUNTIME.stateDir,
    sessionPrototypes: PATCHED.session.size,
  })

  // 5) 启动时只读扫描（延迟、单次、不影响启动）
  if (cfg.scanOnStart) {
    try {
      const timer = setTimeout(() => {
        try {
          scanSessions({ repair: false })
        } catch {
          /* 启动扫描失败不影响运行 */
        }
      }, 8000)
      if (timer && typeof timer.unref === 'function') timer.unref()
    } catch {
      /* ignore */
    }
  }
}

export const __internals = {
  VERSION,
  APPEND_MARK,
  DEFAULTS,
  SKIPPED_METHODS,
  RUNTIME,
  PATCHED,
  defaultPaths,
  normalizeConfig,
  isObject,
  valueTypeOf,
  typeLabel,
  isPatchablePrototype,
  isContractError,
  buildUserMessage,
  missingMessageFields,
  processEvent,
  normalizeEvent,
  repairEvent,
  prepareAppend,
  patchSessionAppend,
  patchMethod,
  patchAgentPrototype,
  patchRegistryPrototype,
  patchServiceRegister,
  VALIDATORS,
  scanZstdFrames,
  decodeSessionLog,
  compressFrame,
  splitEventLines,
  analyzeSessionFile,
  repairSessionFile,
  scanSessions,
  describeStatus,
  statusText,
  logEvent,
  markDegraded,
  PROMPT_TEXT,
}
