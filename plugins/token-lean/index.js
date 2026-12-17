/**
 * dsh-token-lean —— 常驻「输出精简」指令。
 *
 * 打开后每一轮 system prompt 末尾追加：
 * 「token 至少减 35%，35% 只是最低目标，能省多少省多少，质量不变」。
 *
 * 注入方式：Session.prototype.append 是唯一落盘入口。DSH 的 message/data 全被
 * Object.freeze（实测 options、messages、message、content 全部冻结），所以不能原地改。
 * 这里改为「构造新的 data 对象，把新 data 传给原 append」——不修改任何冻结对象。
 *
 * 开关：%DSH_HOME%/command-skill-toggles.json（不在 commands 停用名单 = 开）。
 * 文案：%DSH_HOME%/token-lean/instruction.txt（改完下一轮生效）。
 * 自检：%DSH_HOME%/token-lean/status.json。
 */
import { promises as fsp, readFileSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-token-lean'
export const inject = []
export const VERSION = '0.3.2'
export const COMMAND_NAME = 'tokenlean'

const TOGGLE_KEY = 'tokenlean'
const MARK = '[token-lean]'
const DEFAULT_INSTRUCTION =
  MARK +
  ' 在保证回答质量、事实准确、必要证据（命令、数字、风险提示）不缺失的前提下，把输出压到最短：' +
  'token 用量至少比平时减少 35%，35% 只是最低目标，能省多少就省多少（50%、70% 都行），不设上限；' +
  '删掉一切不影响理解的字。少客套、少复述、少解释显而易见的内容；不重复用户的话，不写无关总结，能一句说清就不写三句。'
const PATCH_MARK = Symbol.for('dsh-token-lean.append')

export function dshHome() {
  const env = String(process.env.DSH_HOME || '').trim()
  return env || path.join(os.homedir(), '.dsh')
}

export function toggleFile() {
  return path.join(dshHome(), 'command-skill-toggles.json')
}

export function instructionFile() {
  return path.join(dshHome(), 'token-lean', 'instruction.txt')
}

export function statusFile() {
  return path.join(dshHome(), 'token-lean', 'status.json')
}

let instructionCache = { mtimeMs: -1, text: DEFAULT_INSTRUCTION }

export function currentInstruction() {
  const file = instructionFile()
  try {
    const st = statSync(file)
    if (st.mtimeMs !== instructionCache.mtimeMs) {
      const text = readFileSync(file, 'utf8').trim()
      instructionCache = {
        mtimeMs: st.mtimeMs,
        text: text ? (text.includes(MARK) ? text : MARK + ' ' + text) : DEFAULT_INSTRUCTION,
      }
    }
  } catch {
    instructionCache = { mtimeMs: -1, text: DEFAULT_INSTRUCTION }
  }
  return instructionCache.text
}

const statusState = {
  loadedAt: null,
  patchedAt: null,
  patched: 0,
  lastSystemAt: null,
  lastSystemEnabled: null,
  lastContentType: null,
  lastContentLen: null,
  lastMessageFrozen: null,
  lastContentFrozen: null,
  lastRequestAt: null,
  lastRequestMessages: null,
  lastInjectResult: null,
  lastInjectMode: null,
  lastInjectError: null,
  lastInjectAt: null,
}

function writeStatus(patch) {
  Object.assign(statusState, patch)
  try {
    void fsp
      .mkdir(path.dirname(statusFile()), { recursive: true })
      .then(() =>
        fsp.writeFile(
          statusFile(),
          JSON.stringify({ version: VERSION, plugin: 'dsh-token-lean', ...statusState }, null, 2) + '\n',
          'utf8',
        ),
      )
      .catch(() => {})
  } catch {
    /* ignore */
  }
}

function readToggle() {
  try {
    const raw = readFileSync(toggleFile(), 'utf8')
    const data = JSON.parse(raw)
    if (!data || typeof data !== 'object') return { exists: true, data: {} }
    return { exists: true, data }
  } catch {
    return { exists: false, data: {} }
  }
}

export function isEnabled() {
  const { exists, data } = readToggle()
  if (!exists) return false
  if (data.tokenLeanEnabled === false) return false
  const list = Array.isArray(data.commands) ? data.commands : []
  return !list.includes(TOGGLE_KEY)
}

export async function setEnabled(enabled) {
  const file = toggleFile()
  let data = {}
  try {
    const parsed = JSON.parse(await fsp.readFile(file, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed
  } catch {
    data = {}
  }
  const list = Array.isArray(data.commands) ? data.commands.filter((x) => typeof x === 'string') : []
  const set = new Set(list)
  if (enabled) set.delete(TOGGLE_KEY)
  else set.add(TOGGLE_KEY)
  data.commands = Array.from(set)
  if (!Number.isSafeInteger(data.version)) data.version = 1
  if (!Number.isSafeInteger(data.defaultsVersion)) data.defaultsVersion = 2
  data.updatedAt = new Date().toISOString()
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp'
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
  await fsp.rename(tmp,file)
  return data
}

function partsHaveMark(parts) {
  return (
    Array.isArray(parts) &&
    parts.some(
      (p) =>
        (typeof p === 'string' && p.includes(MARK)) ||
        (p && typeof p === 'object' && typeof p.text === 'string' && p.text.includes(MARK)),
    )
  )
}

/** 给一条 message 追加约束（幂等，非变异）。 */
export function appendInstruction(message) {
  if (!message || typeof message !== 'object') return false
  const content = message.content
  const instruction = currentInstruction()
  if (typeof content === 'string') {
    if (content.includes(MARK)) return false
    message.content = content + '\n\n' + instruction
    return true
  }
  if (Array.isArray(content)) {
    if (partsHaveMark(content)) return false
    message.content = [...content, { type: 'text', text: instruction }]
    return true
  }
  return false
}

/** 请求层注入（保留导出供测试；DSH 实际冻结 options，线上不依赖它）。 */
export function injectIntoOptions(options) {
  try {
    if (!options || typeof options !== 'object' || !Array.isArray(options.messages)) return false
    const original = options.messages
    const next = original.slice()
    let injected = false
    for (let i = 0; i < next.length; i++) {
      const m = next[i]
      if (!m || m.role !== 'system') continue
      const parts = Array.isArray(m.content)
        ? m.content
        : typeof m.content === 'string'
          ? [{ type: 'text', text: m.content }]
          : []
      if (partsHaveMark(parts)) continue
      next[i] = { ...m, content: [...parts, { type: 'text', text: currentInstruction() }] }
      injected = true
    }
    if (!injected) return false
    try {
      options.messages = next
      return true
    } catch {
      return false
    }
  } catch {
    return false
  }
}

function isSystemEvent(type, data) {
  return type === 'system/message' && data && typeof data === 'object' && data.message && data.message.role === 'system'
}

const ensured = new WeakSet()

function textOf(message) {
  const c = message && message.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) {
    return c.map((p) => (typeof p === 'string' ? p : p && typeof p.text === 'string' ? p.text : '')).join('')
  }
  return ''
}

/**
 * 有的长会话（压缩后）不再每轮重写 system，append 拦截永远看不到。
 * 在 turn/start 时补一条带约束的 system 消息：只补一次，之后请求都会带上。
 */
function ensureInstruction(session, event) {
  try {
    if (!session || ensured.has(session)) return
    if (!event || event.type !== 'turn/start') return
    if (!isEnabled()) return
    const events = typeof session.ownEvents === 'function' ? session.ownEvents() : []
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]
      if (!e || e.type !== 'system/message') continue
      if (textOf(e.data && e.data.message).includes(MARK)) {
        ensured.add(session)
        return
      }
      break
    }
    ensured.add(session)
    const data = { message: { role: 'system', content: [{ type: 'text', text: currentInstruction() }] } }
    if (event.data && typeof event.data.turn === 'number') data.turn = event.data.turn
    if (event.data && typeof event.data.step === 'number') data.step = event.data.step
    session.append('system/message', data)
    writeStatus({ lastInjectAt: new Date().toISOString(), lastInjectMode: 'ensure-instruction' })
  } catch (err) {
    writeStatus({ lastInjectError: String((err && err.message) || err).slice(0, 240) })
  }
}

/**
 * 依据原 data 构造新 data（含追加后的 system message）。
 * 不修改任何冻结对象；不需要注入时原样返回。
 */
function patchedData(rt, rd) {
  if (!isSystemEvent(rt, rd)) return rd
  const enabled = isEnabled()
  const msg = rd.message
  writeStatus({
    lastSystemAt: new Date().toISOString(),
    lastSystemEnabled: enabled,
    lastContentType: Array.isArray(msg.content) ? 'array' : typeof msg.content,
    lastContentLen: Array.isArray(msg.content) ? msg.content.length : null,
    lastMessageFrozen: Object.isFrozen(msg),
    lastContentFrozen: Array.isArray(msg.content) ? Object.isFrozen(msg.content) : null,
  })
  if (!enabled) return rd
  const parts = Array.isArray(msg.content)
    ? msg.content
    : typeof msg.content === 'string'
      ? [{ type: 'text', text: msg.content }]
      : null
  if (!parts || partsHaveMark(parts)) return rd
  const next = {
    ...rd,
    message: { ...msg, content: [...parts, { type: 'text', text: currentInstruction() }] },
  }
  writeStatus({
    lastInjectAt: new Date().toISOString(),
    lastInjectMode: 'append-newdata',
    lastInjectResult: true,
  })
  return next
}

/** 构造包一层注入逻辑的 append（不改任何消息对象）。 */
function makePatchedAppend(previous) {
  function append(type, data, ...opts) {
    try {
      if (Array.isArray(type)) {
        const rows = type.map((row) =>
          Array.isArray(row) ? [row[0], patchedData(row[0], row[1]), ...row.slice(2)] : row,
        )
        return previous.call(this, rows, data, ...opts)
      }
      return previous.call(this, type, patchedData(type, data), ...opts)
    } catch (err) {
      writeStatus({ lastInjectError: String((err && err.message) || err).slice(0, 240) })
      try {
        return previous.call(this, type, data, ...opts)
      } catch {
        return undefined
      }
    }
  }
  append[PATCH_MARK] = true
  return append
}

/** 给一个 Session 挂 append 拦截：实例级 + 原型级都试，幂等。 */
export function patchSession(session) {
  if (!session) return false
  let ok = false
  // 1) 实例级：不同类的会话也能覆盖
  try {
    const own = session.append
    if (typeof own === 'function' && !own[PATCH_MARK]) {
      session.append = makePatchedAppend(own)
      ok = true
    } else if (typeof own === 'function') {
      ok = true
    }
  } catch {
    /* 冻结就跳过 */
  }
  // 2) 原型级：同类实例共享
  try {
    const proto = Object.getPrototypeOf(session)
    if (proto && typeof proto.append === 'function' && !proto.append[PATCH_MARK]) {
      proto.append = makePatchedAppend(proto.append)
      ok = true
    } else if (proto && typeof proto.append === 'function') {
      ok = true
    }
  } catch {
    /* ignore */
  }
  if (ok) writeStatus({ patchedAt: new Date().toISOString(), patched: statusState.patched + 1 })
  return ok
}

function attachAll(ctx) {
  try {
    const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
    if (!agents) return
    if (typeof agents.currentInitiator === 'function') {
      try {
        patchSession(agents.currentInitiator()?.session)
      } catch {
        /* ignore */
      }
    }
    if (typeof agents.list === 'function') {
      for (const agent of agents.list() || []) {
        try {
          patchSession(agent && agent.session)
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* ignore */
  }
}

export function statusText() {
  const { exists, data } = readToggle()
  const list = Array.isArray(data && data.commands) ? data.commands : []
  const on = isEnabled()
  const text = currentInstruction()
  return [
    '输出精简：' + (on ? '已开启 ✅' : '已关闭 ⛔'),
    '开关文件：' + toggleFile() + (exists ? '' : '（不存在）'),
    '停用名单：' + (list.length ? list.join(', ') : '（空）'),
    '指令文案：' + instructionFile() + '（改完下一轮生效）',
    '自检文件：' + statusFile(),
    '当前文案：' + text.slice(0, 120) + (text.length > 120 ? '…' : ''),
    on ? '下一轮起，每轮 system prompt 末尾都会追加这段文案。' : '打开方式：指令面板里打开「tokenlean」，或执行 /tokenlean on。',
  ].join('\n')
}

function registerTokenlean(ctx) {
  try {
    ctx.effect(
      () =>
        ctx.commands.register({
          name: COMMAND_NAME,
          description: '输出精简：打开后每轮要求 token 至少减 35% 且越低越好、质量不变（再执行一次可关闭）',
          input: { hint: 'on | off | status（不带参数 = 切换）' },
          async handler({ agent, rawInput }) {
            try {
              patchSession(agent && agent.session)
            } catch {
              /* ignore */
            }
            const arg = String(rawInput || '').trim().toLowerCase()
            if (arg === 'status' || arg === '状态') return { kind: 'success', text: statusText() }
            if (arg !== '' && arg !== 'on' && arg !== 'off') {
              return { kind: 'error', text: '用法：/tokenlean [on|off|status]' }
            }
            const next = arg === 'on' ? true : arg === 'off' ? false : !isEnabled()
            await setEnabled(next)
            return {
              kind: 'success',
              text: (next ? '已开启' : '已关闭') + '输出精简（下一轮生效）。\n' + statusText(),
            }
          },
        }),
      'dsh-token-lean: /tokenlean',
    )
    return true
  } catch {
    return false
  }
}

export function apply(ctx) {
  writeStatus({ loadedAt: new Date().toISOString() })

  if (!registerTokenlean(ctx) && typeof ctx.inject === 'function') {
    try {
      ctx.inject(['commands'], () => registerTokenlean(ctx))
    } catch {
      /* ignore */
    }
  }

  // 请求层只做观测（DSH 冻结 options，改不动，线上注入走 Session.append）。
  if (typeof ctx.on === 'function') {
    try {
      ctx.on('llm/stream', (options, next) => {
        try {
          writeStatus({
            lastRequestAt: new Date().toISOString(),
            lastRequestMessages: options && Array.isArray(options.messages) ? options.messages.length : null,
          })
        } catch {
          /* ignore */
        }
        return typeof next === 'function' ? next() : undefined
      })
    } catch {
      /* ignore */
    }
  }

  attachAll(ctx)
  if (typeof ctx.on === 'function') {
    try {
      ctx.on('agent/created', (payload) => {
        try {
          const agent = payload && payload.agent ? payload.agent : payload
          patchSession(agent && agent.session)
        } catch {
          /* ignore */
        }
      })
    } catch {
      /* ignore */
    }
    try {
      ctx.on('session/event', (session, event) => {
        try {
          const id = session && session.id
          const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
          const live = agents && typeof agents.get === 'function' && id ? agents.get(id) : undefined
          const target = (live && live.session) || session
          patchSession(target)
          ensureInstruction(target, event)
        } catch {
          /* ignore */
        }
      })
    } catch {
      /* ignore */
    }
  }
}
