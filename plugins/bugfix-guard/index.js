// @local/dsh-bugfix-guard — 缺陷修复自查闸门
// 解决的问题：用户只说一句「修复bug」时，DSH 容易凭印象直接改代码，不先定位/复现/自验。
// 本插件把「缺陷修复类指令默认先自查」做成常驻机制：
//   1. 常驻系统提示段：触发条件 + 定位→复现→修复→自验→报告 五步；
//   2. 观察会话里的真实用户消息并分类（只记录，不打断）；
//   3. /selfcheck 命令：任何时候让当前会话立即做一次缺陷自查；
//   4. bugfix_guard_status 工具：查看插件是否在线、本会话最近一条消息是否被判为缺陷修复；
//   5. 反问闸门：信息不足先反问（最多 3 问、每题带默认），提供 /clarify 与 bugfix_clarify_check。
// 零第三方依赖，只用 Node 内置模块。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export const name = 'dsh-bugfix-guard'
export const inject = ['systemPrompt']

const VERSION = '0.2.1'
const PROMPT_ORDER = 42
const MAX_HEAD = 160
const MAX_LOG_BYTES = 512 * 1024

const DEFAULTS = {
  enabled: true,
  includeInPrompt: true,
  language: 'zh',
  logEvents: true,
}

export function normalizeConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  return {
    enabled: c.enabled !== false,
    includeInPrompt: c.includeInPrompt !== false,
    language: c.language === 'en' ? 'en' : 'zh',
    logEvents: c.logEvents !== false,
  }
}

// 缺陷修复意图：命中任意一条即视为「修复类指令」。
// 只用于提示词规则之外的状态记录与 /selfcheck 语境，不阻断任何操作。
const INTENT_PATTERNS = [
  /修复/,
  /修\s*(一下|下|好|复)/,
  /报错|出错|错误|异常|崩溃|闪退|卡死|无响应|没反应|白屏|黑屏/,
  /不能用|用不了|打不开|无法(使用|启动|打开|运行)/,
  /不生效|没生效|失效|不起作用|不工作/,
  /结果不对|数据不对|显示不对|不对(劲)?|有(个)?问题/,
  /失败|坏了/,
  /\bfix\b|\bbug\b|\berror\b|\bcrash(es|ed|ing)?\b|\bbroken\b|\bfail(s|ed|ing)?\b|not working|doesn'?t work|\bexception\b/i,
]

export function classifyIntent(text) {
  const s = String(text || '')
  if (!s.trim()) return { hit: false, matched: '' }
  for (const re of INTENT_PATTERNS) {
    const m = s.match(re)
    if (m) return { hit: true, matched: String(m[0]) }
  }
  return { hit: false, matched: '' }
}

// 缺陷描述四要素：对象、现象、复现、期望。缺得越多，越应先反问而不是猜。
const CLARIFY_SLOTS = [
  { key: 'object', label: '对象', re: /(项目|文件|目录|模块|页面|界面|接口|脚本|服务|功能|平台|系统|网站|应用|程序|工具|插件|模型|数据库|仓库|版本|v\d+|\.(py|js|mjs|ts|tsx|json|md|bat|ps1|css|html|yml|yaml)|[A-Za-z]:[\/\\])/i },
  { key: 'symptom', label: '现象', re: /(报错|错误|异常|崩溃|闪退|卡死|无响应|没反应|白屏|黑屏|不能用|用不了|打不开|无法|不生效|没生效|失效|不起作用|不工作|结果不对|数据不对|显示不对|不对|失败|坏了|超时|很慢|变慢)/ },
  { key: 'repro', label: '复现', re: /(复现|步骤|输入|命令|日志|截图|traceback|stack|error:|exception|报错信息|提示|第.步)/i },
  { key: 'expect', label: '期望', re: /(应该|期望|预期|希望|改成|变成|正确|正常|而不是|想要)/ },
]

export function assessClarity(text) {
  const s = String(text || '').trim()
  const cls = classifyIntent(s)
  const slots = {}
  const missing = []
  for (const slot of CLARIFY_SLOTS) {
    const ok = slot.re.test(s)
    slots[slot.key] = ok
    if (!ok) missing.push(slot.label)
  }
  const tooShort = s.length <= 10
  const needsClarify = cls.hit && (tooShort || missing.length >= 3)
  return { hit: cls.hit, matched: cls.matched, length: s.length, slots, missing, needsClarify, tooShort }
}

const CLARIFY_BANK = {
  对象: '要修的是哪个项目/产物？（例如：训练平台 train_studio、notebook 插件、某个具体文件；默认按本会话最近改动的项目处理）',
  现象: '具体现象是什么？（报错原文 / 截图 / 哪一步不对；默认按你消息里的关键词先复现）',
  复现: '怎么复现？（操作步骤 / 命令 / 输入数据；默认先跑最近一次失败的测试或训练）',
  期望: '期望行为是什么？（正确结果应该是什么样；默认保持现有行为不变，只修异常）',
}

export function buildClarifyQuestions(text, missing) {
  const list = Array.isArray(missing) ? missing : assessClarity(text).missing
  const keys = list.length ? list : ['对象', '现象', '复现']
  return keys.slice(0, 3).map((k) => CLARIFY_BANK[k] || (k + '：请补充说明（给一个可执行的默认假设）'))
}

export function buildAskText(taskText, extra) {
  const text = String(taskText || '').trim()
  const a = assessClarity(text)
  const qs = buildClarifyQuestions(text, a.missing)
  const tail = extra ? '\n补充说明：' + clip(extra, 300) : ''
  return [
    '【反问 · dsh-bugfix-guard】',
    '当前缺陷指令信息不足，先不要改代码。请先用 ask_user_question 向用户反问（一次问完，最多 3 个，每题给选项和推荐默认）：',
    ...qs.map((q, i) => (i + 1) + '. ' + q),
    '用户不回答就按每题的默认假设继续，并在报告里写明假设；不要重复追问。',
    '任务：' + (clip(text, 600) || '（当前会话任务）') + tail,
  ].join('\n')
}

function clip(s, n) {
  const text = String(s || '')
  return text.length > n ? text.slice(0, n) + '…' : text
}

function textOfContent(content) {
  if (typeof content === 'string') return content.trim()
  if (Array.isArray(content)) {
    const parts = content.map((p) => {
      if (typeof p === 'string') return p
      if (p && typeof p.text === 'string') return p.text
      return ''
    }).filter(Boolean)
    return parts.join('\n').trim()
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text.trim()
  return ''
}

function keyOf(agent) {
  if (!agent) return ''
  const id = agent.id || (agent.session && agent.session.id) || ''
  return String(id)
}

export const PROMPT_TEXT = [
  '## 缺陷修复自查闸门（dsh-bugfix-guard，默认开启）',
  '- 触发：用户指令属于缺陷修复类（修 bug / 修复 / 修一下 / 报错 / 异常 / 崩溃 / 闪退 / 卡死 / 不能用 / 打不开 / 不生效 / 结果不对 / 失败 / 坏了 / fix / bug / error / crash / broken），或上一轮任务刚失败时。**默认先自查，不需要用户再提醒。**',
  '- 固定顺序，缺一步不算完成：',
  '  1. 定位：先确认对象（哪个项目/产物/版本、上次改了什么），再查日志、测试、复现步骤或代码确认根因；没有证据先取证，禁止凭印象直接改。',
  '  2. 复现：能复现的必须复现，记下命令/输入/输出；不能复现就说明原因并给出最可能路径。',
  '  3. 修复：只改与根因相关的最小范围，不夹带重构或无关改动。',
  '  4. 自验：用同一复现步骤重跑 + 相关测试/构建，贴关键输出；失败就继续，不得宣布完成。',
  '  5. 报告：按「根因 → 改动 → 证据 → 风险/未覆盖」四段回报；禁止只说“已修复”而无证据。',
  '- 开工前疑义检查（对所有任务生效）：动手前先看本轮提示词有没有实质歧义；有就先 ask_user_question 弹问话框（一次问完、给选项和推荐默认），阻塞本轮的问题不得只写进笔记本。',
  '- 反问闸门（信息不足才问，禁止猜）：先按第 1-2 步自查项目/最近产物/日志/测试；自查后仍缺「对象、现象、复现、期望」中的关键项时，先反问再动手：',
  '  · 一次问完，最多 3 个问题；每题给 2-3 个选项并标注推荐默认；',
  '  · 不要问自查能回答的事，不要问与本轮无关的偏好；',
  '  · 用户没回答：按标注的默认假设继续，并在报告里写明假设；不要重复追问；',
  '  · 阻塞本轮执行的当场用 ask_user_question 弹问话框；notebook_ask 只用于不阻塞本轮、需要跨会话长期记住的决策；',
  '  · 可以先用 bugfix_clarify_check 判断是否真的信息不足。',
  '- 例外：纯提问、查资料、写新功能不触发；用户明确说“直接改、不用查”时可跳过，但要在回复里写明跳过了哪一步。',
].join('\n')

/** 合法的 UserMessage：agent.followup 只接受消息对象，传字符串会写坏会话日志。 */
export function userMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: String(text == null ? '' : text) }],
    source: { kind: 'user' },
  }
}

/** 统一的 followup 发送口：永远把文本包装成 UserMessage。 */
export function sendFollowup(agent, text) {
  if (!agent || typeof agent.followup !== 'function') throw new Error('当前会话不支持追加消息。')
  const message = userMessage(text)
  agent.followup(message)
  return message
}

export function buildSelfCheckText(taskText, extra) {
  const task = clip(String(taskText || '').trim(), 800) || '（当前会话任务）'
  const tail = extra ? '\n补充说明：' + clip(extra, 300) : ''
  return [
    '【缺陷修复自查 · dsh-bugfix-guard】',
    '请立即对当前任务做一次真实自查（不要只复述计划，要给证据）：',
    '1. 定位：确认对象与上次改动；查日志/测试/代码，给出根因判断。',
    '2. 复现：给出可复现的命令或输入与输出；不能复现就说明原因。',
    '3. 修复：已改则列出改动文件与最小范围；未改则说明准备怎么改。',
    '4. 自验：跑同一复现步骤 + 相关测试/构建，贴关键输出。',
    '5. 结论：按「根因 → 改动 → 证据 → 风险/未覆盖」回报。',
    '任务：' + task + tail,
  ].join('\n')
}

export function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig)
  if (!cfg.enabled) return
  const states = new Map()

  const stateFor = (id) => {
    const key = String(id || '')
    let st = states.get(key)
    if (!st) {
      st = { id: key, createdAt: Date.now(), lastUserText: '', lastUserId: '', lastHit: false, lastMatched: '', hits: 0 }
      states.set(key, st)
    }
    return st
  }

  const eventLog = path.join(os.homedir(), '.dsh', 'bugfix-guard', 'events.jsonl')

  const logEvent = (entry) => {
    if (!cfg.logEvents) return
    try {
      const dir = path.dirname(eventLog)
      fs.mkdirSync(dir, { recursive: true })
      try {
        const st = fs.statSync(eventLog)
        if (st.size > MAX_LOG_BYTES) fs.renameSync(eventLog, eventLog + '.1')
      } catch { /* 文件还不存在 */ }
      fs.appendFileSync(eventLog, JSON.stringify(entry) + '\n')
    } catch { /* 日志失败不影响主流程 */ }
  }

  if (cfg.includeInPrompt) {
    try {
      ctx.effect(() => ctx.systemPrompt.section({ name: 'bugfix-guard', order: PROMPT_ORDER, text: PROMPT_TEXT }))
    } catch { /* 系统提示不可用也不能让插件挂掉 */ }
  }

  ctx.on('agent/created', (payload) => {
    try {
      const agent = payload && payload.agent
      if (agent) stateFor(keyOf(agent)).createdAt = Date.now()
    } catch { /* 忽略 */ }
  })

  ctx.on('agent/disposed', (payload) => {
    try {
      const agent = payload && payload.agent
      if (agent) states.delete(keyOf(agent))
    } catch { /* 忽略 */ }
  })

  ctx.on('session/event', (session, event) => {
    try {
      if (!event || event.type !== 'user/message') return
      const message = event.data
      if (!message) return
      const source = message.source || {}
      if (source.kind !== 'user') return
      const text = textOfContent(message.content)
      if (!text) return
      const st = stateFor(String(session && session.id))
      if (String(message.id || '') && String(message.id) === st.lastUserId) return
      st.lastUserText = clip(text, 1200)
      st.lastUserId = String(message.id || '')
      const cls = classifyIntent(text)
      st.lastHit = cls.hit
      st.lastMatched = cls.matched
      if (cls.hit) {
        st.hits += 1
        logEvent({ ts: new Date().toISOString(), session: st.id, matched: cls.matched, head: clip(text, MAX_HEAD) })
      }
    } catch { /* 事件处理绝不抛错 */ }
  })

  ctx.inject(['commands'], (scope) => {
    try {
      scope.effect(() => scope.commands.register({
        name: 'selfcheck',
        description: '对当前任务做一次缺陷自查：定位/复现/修复/自验/报告，并立即发起自查轮次。',
        input: { hint: '可选：补充说明（会附在自查要求后面）' },
        handler: (invocation) => {
          try {
            const agent = invocation && invocation.agent
            if (!agent) return { kind: 'error', text: '没有可自查的会话。' }
            if (typeof agent.followup !== 'function') return { kind: 'error', text: '当前会话不支持追加消息。' }
            const st = stateFor(keyOf(agent))
            const extra = String((invocation && invocation.rawInput) || '').trim()
            sendFollowup(agent, buildSelfCheckText(st.lastUserText, extra))
            logEvent({ ts: new Date().toISOString(), session: st.id, matched: 'manual:/selfcheck', head: clip(st.lastUserText, MAX_HEAD) })
            return { kind: 'success', text: '已发起自查：按 定位 → 复现 → 修复 → 自验 → 报告 执行，并在回复里附证据。' }
          } catch (error) {
            return { kind: 'error', text: '自查启动失败：' + (error && error.message ? error.message : String(error)) }
          }
        },
      }))
      scope.effect(() => scope.commands.register({
        name: 'clarify',
        description: '信息不足时先反问：基于当前任务生成最多 3 个确认问题（每题带推荐默认），并发起一轮反问。',
        input: { hint: '可选：补充说明（会附在反问要求后面）' },
        handler: (invocation) => {
          try {
            const agent = invocation && invocation.agent
            if (!agent) return { kind: 'error', text: '没有可反问的会话。' }
            if (typeof agent.followup !== 'function') return { kind: 'error', text: '当前会话不支持追加消息。' }
            const st = stateFor(keyOf(agent))
            const extra = String((invocation && invocation.rawInput) || '').trim()
            sendFollowup(agent, buildAskText(st.lastUserText, extra))
            logEvent({ ts: new Date().toISOString(), session: st.id, matched: 'manual:/clarify', head: clip(st.lastUserText, MAX_HEAD) })
            return { kind: 'success', text: '已发起反问：会用 ask_user_question 一次问完（最多 3 个），每题带推荐默认。' }
          } catch (error) {
            return { kind: 'error', text: '反问启动失败：' + (error && error.message ? error.message : String(error)) }
          }
        },
      }))
    } catch { /* 命令服务不可用时静默降级 */ }
  })

  ctx.inject(['tools'], (scope) => {
    try {
      scope.effect(() => scope.tools.register({
        name: 'bugfix_guard_status',
        description: 'Show whether dsh-bugfix-guard is active, whether the last user message of this session looks like a bug-fix request, the recorded match, and the event log path.',
        parameters: {},
        timeoutMs: 10000,
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, value) => [{ type: 'text', text: (value && typeof value.text === 'string') ? value.text : JSON.stringify(value, null, 2) }],
        },
        async execute() {
          try {
            const agents = ctx.get('agents')
            const initiator = agents && typeof agents.currentInitiator === 'function' ? agents.currentInitiator() : undefined
            const sid = keyOf(initiator)
            const st = sid ? states.get(sid) : undefined
            const clarity = st ? assessClarity(st.lastUserText) : null
            const data = {
              ok: true, plugin: name, version: VERSION,
              enabled: cfg.enabled, includeInPrompt: cfg.includeInPrompt,
              sessionId: sid || null,
              lastUserMatched: st ? st.lastHit : null,
              lastMatched: st ? st.lastMatched : '',
              hits: st ? st.hits : 0,
              needsClarify: clarity ? clarity.needsClarify : null,
              missing: clarity ? clarity.missing : [],
              eventLog,
              rule: '缺陷修复类指令默认先自查：定位→复现→修复→自验→报告',
            }
            return { ...data, text: JSON.stringify(data, null, 2) }
          } catch (error) {
            return { ok: false, text: 'status failed: ' + (error && error.message ? error.message : String(error)) }
          }
        },
      }))
      scope.effect(() => scope.tools.register({
        name: 'bugfix_clarify_check',
        description: 'Assess whether the current bug-fix request has enough detail (object / symptom / reproduction / expectation). Returns needsClarify, missing slots, and up to 3 suggested back-questions with defaults. Call before touching code when the request is vague.',
        parameters: {
          text: { type: 'string', description: 'Optional text to assess; defaults to the last user message in this session.' },
        },
        timeoutMs: 10000,
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, value) => [{ type: 'text', text: (value && typeof value.text === 'string') ? value.text : JSON.stringify(value, null, 2) }],
        },
        async execute(args) {
          try {
            const agents = ctx.get('agents')
            const initiator = agents && typeof agents.currentInitiator === 'function' ? agents.currentInitiator() : undefined
            const sid = keyOf(initiator)
            const st = sid ? states.get(sid) : undefined
            const input = args && typeof args.text === 'string' ? args.text : (st ? st.lastUserText : '')
            const a = assessClarity(input)
            const questions = buildClarifyQuestions(input, a.missing)
            const data = {
              ok: true, needsClarify: a.needsClarify, matched: a.matched,
              missing: a.missing, questions,
              rule: '信息不足先反问：最多 3 问、每题带默认；用户不答按默认继续',
            }
            return { ...data, text: JSON.stringify(data, null, 2) }
          } catch (error) {
            return { ok: false, text: 'clarify check failed: ' + (error && error.message ? error.message : String(error)) }
          }
        },
      }))
    } catch { /* 工具服务不可用时静默降级 */ }
  })
}

export const __internals = { classifyIntent, normalizeConfig, buildSelfCheckText, assessClarity, buildClarifyQuestions, buildAskText, userMessage, sendFollowup, PROMPT_TEXT, VERSION }
