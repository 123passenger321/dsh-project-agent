// contract-guard 单元测试（node:test，零第三方依赖）
//
// 覆盖 DESIGN.md §4 的 7 项：
//   1) agent/inbox/spliced.inserted 字符串/混合数组 → 全部变成合法 UserMessage
//   2) 合法对象原样通过；缺 id/role/content/source 的对象 → TypeError
//   3) 数组/函数项 → TypeError，且原 append 从未被调用
//   4) 假 Session 类：包装后原 append 收到全对象；重复包装只包一次
//   5) fixture：含坏事件的 zstd 日志 → scan 报告 → repair 备份+修复 → 再 scan 0 损坏
//   6) session/title-llm-request.messages 与 user/message 原语归一化
//   7) contract_guard_status 的数据形状
// 另加 B 范围（Agent/Registry/tools/commands 守门）、事件日志、degraded、skipped、apply。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  VERSION,
  apply,
  __internals as I,
} from '../index.js'

const { RUNTIME, PATCHED } = I

// ---------------------------------------------------------------------------
// 测试脚手架
// ---------------------------------------------------------------------------

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'contract-guard-'))
}

function resetRuntime() {
  PATCHED.session.clear()
  PATCHED.agent.clear()
  PATCHED.registry.clear()
  PATCHED.tools.clear()
  PATCHED.commands.clear()
  const dir = tmpDir('cg-state-')
  RUNTIME.stateDir = dir
  RUNTIME.eventLog = path.join(dir, 'events.jsonl')
  RUNTIME.logEnabled = true
  RUNTIME.guard = 'guarded'
  RUNTIME.degradeReason = ''
  RUNTIME.config = { ...I.DEFAULTS, stateDir: dir, eventLogPath: RUNTIME.eventLog }
  RUNTIME.counts = {
    normalizedEvents: 0,
    normalizedItems: 0,
    rejected: 0,
    repairedFiles: 0,
    repairedEvents: 0,
    unrepairableItems: 0,
    degradedEvents: 0,
  }
  RUNTIME.wrapped = {
    sessionPrototypes: 0,
    agentPrototypes: 0,
    registryPrototypes: 0,
    toolServices: 0,
    commandServices: 0,
    methods: [],
  }
  RUNTIME.lastScan = null
  return dir
}

function readLog() {
  try {
    return fs.readFileSync(RUNTIME.eventLog, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

const legalMessage = (text) => ({
  id: 'm-' + Math.random().toString(16).slice(2),
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'user' },
})

/** 每个测试用全新的假 Session 类，避免 Symbol 标记跨测试串味。 */
function sessionClass() {
  return class FakeSession {
    constructor() {
      this.calls = []
    }
    append(type, data, ...opts) {
      this.calls.push({ type, data, opts })
      return { type, data }
    }
  }
}

/** 与核心一致的 Agent 方法集合。 */
function agentClass() {
  return class FakeAgent {
    constructor() {
      this.sent = []
      this.cancelled = []
    }
    send(message, target, wakeup) {
      this.sent.push({ message, target, wakeup })
      return 'sent'
    }
    followup(input) {
      return this.send(input, 'next-turn', true)
    }
    steer(input) {
      return this.send(input, 'next-step', true)
    }
    inject(input) {
      return this.send(input, 'next-step', false)
    }
    cancel(cause, options) {
      this.cancelled.push({ cause, options })
      return 'cancelled'
    }
  }
}

function registryClass() {
  return class FakeRegistry {
    constructor(agents) {
      this.agents = agents || []
    }
    get(id) {
      return this.agents.find((agent) => agent.id === id)
    }
    list() {
      return this.agents.slice()
    }
    currentInitiator() {
      return this.agents[0]
    }
  }
}

function buildSessionFile(dir, events, options) {
  const opts = options || {}
  const id = opts.id || 'session-fixture'
  const header = JSON.stringify({
    type: 'session',
    version: 4,
    id,
    createdAt: 1,
    cwd: 'C:/tmp/fixture',
    isSeeded: false,
  }) + '\n'
  const headerFrame = I.compressFrame(header)
  const frames = (events || []).map((event) => I.compressFrame(JSON.stringify(event) + '\n'))
  const buffer = Buffer.concat([headerFrame, ...frames])
  const file = path.join(dir, id, 'session.v4.jsonl.zstd')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, buffer)
  return { file, headerFrame, buffer }
}

function readEvents(file) {
  const buffer = fs.readFileSync(file)
  const decoded = I.decodeSessionLog(buffer)
  const split = I.splitEventLines(decoded.body)
  return split.lines.filter((line) => line.text.trim()).map((line) => JSON.parse(line.text))
}

function isUserMessage(value) {
  return I.isObject(value) &&
    typeof value.id === 'string' && value.id.length > 0 &&
    value.role === 'user' &&
    Array.isArray(value.content) &&
    I.isObject(value.source) && typeof value.source.kind === 'string'
}

// ---------------------------------------------------------------------------
// 1) agent/inbox/spliced.inserted：字符串 / 混合数组 → 合法 UserMessage
// ---------------------------------------------------------------------------

test('1a. agent/inbox/spliced 的字符串 inserted 被归一化成合法 UserMessage', () => {
  resetRuntime()
  const result = I.normalizeEvent('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: 'hello' })
  assert.equal(result.changed, true)
  assert.equal(result.data.inserted.length, 1)
  const message = result.data.inserted[0]
  assert.ok(isUserMessage(message))
  assert.equal(message.content[0].text, 'hello')
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'user')
  assert.equal(result.data.target, 'next-turn')
  assert.equal(result.data.start, 0)
})

test('1b. 字符串 / 数字 / 布尔 / null 混合数组全部变成合法 UserMessage', () => {
  resetRuntime()
  const result = I.normalizeEvent('agent/inbox/spliced', { inserted: ['hello', 42, true, null] })
  assert.equal(result.changed, true)
  const inserted = result.data.inserted
  assert.equal(inserted.length, 4)
  for (const message of inserted) assert.ok(isUserMessage(message))
  assert.equal(inserted[0].content[0].text, 'hello')
  assert.equal(inserted[1].content[0].text, '42')
  assert.equal(inserted[2].content[0].text, 'true')
  assert.equal(inserted[3].content[0].text, '')
  assert.equal(new Set(inserted.map((message) => message.id)).size, 4)
})

test('1c. inserted/messages 是单个消息对象时也必须包成数组（strict + repair）', () => {
  resetRuntime()
  const message = legalMessage('single object')
  const strict = I.normalizeEvent('agent/inbox/spliced', { inserted: message })
  assert.equal(strict.changed, true, '单个对象也必须被包成数组，因此一定有变更')
  assert.ok(Array.isArray(strict.data.inserted), 'v4 读取侧要求消息数组')
  assert.equal(strict.data.inserted.length, 1)
  assert.equal(strict.data.inserted[0], message, '合法消息对象本身不重建')

  const title = I.normalizeEvent('session/title-llm-request', { messages: legalMessage('title') })
  assert.equal(title.changed, true)
  assert.ok(Array.isArray(title.data.messages))

  // repair 模式：单个合法消息对象 → 安全包成数组并标 repairable
  const repaired = I.repairEvent('agent/inbox/spliced', { inserted: legalMessage('repair me') })
  assert.equal(repaired.changed, true)
  assert.ok(Array.isArray(repaired.data.inserted))
  const wrap = repaired.problems.find((problem) => problem.field === 'inserted' && problem.index === null)
  assert.ok(wrap, '必须记录"不是数组、已包成数组"这一项')
  assert.equal(wrap.repairable, true)

  // 单条原语同样包成数组
  const primitive = I.repairEvent('agent/inbox/spliced', { inserted: 'bare' })
  assert.equal(primitive.changed, true)
  assert.ok(Array.isArray(primitive.data.inserted))
  assert.ok(isUserMessage(primitive.data.inserted[0]))
})

test('1d. 单个消息对象经 append 守门后，原 append 收到的是数组', () => {
  resetRuntime()
  const Session = sessionClass()
  I.patchSessionAppend(Session.prototype)
  const session = new Session()
  const message = legalMessage('single through append')
  session.append('agent/inbox/spliced', { target: 'next-turn', inserted: message })
  assert.equal(session.calls.length, 1)
  assert.ok(Array.isArray(session.calls[0].data.inserted))
  assert.equal(session.calls[0].data.inserted[0], message)
})

// ---------------------------------------------------------------------------
// 2) 合法对象原样通过；缺字段对象 → TypeError
// ---------------------------------------------------------------------------

test('2a. 合法 UserMessage 原样通过（对象身份不变、不产生变更）', () => {
  resetRuntime()
  const message = legalMessage('already valid')
  const data = { target: 'next-turn', start: 0, inserted: [message] }
  const result = I.normalizeEvent('agent/inbox/spliced', data)
  assert.equal(result.changed, false)
  assert.equal(result.data, data)
  assert.equal(result.data.inserted[0], message)
  assert.equal(result.repairs.length, 0)
})

test('2b. 缺 id/role/content/source 的对象抛 TypeError 并说明缺哪个字段', () => {
  resetRuntime()
  const cases = [
    ['id', { role: 'user', content: [], source: { kind: 'user' } }],
    ['role', { id: 'x', content: [], source: { kind: 'user' } }],
    ['content', { id: 'x', role: 'user', source: { kind: 'user' } }],
    ['source', { id: 'x', role: 'user', content: [] }],
  ]
  for (const [field, message] of cases) {
    assert.throws(
      () => I.normalizeEvent('agent/inbox/spliced', { inserted: [message] }),
      (error) => {
        assert.ok(error instanceof TypeError, 'expected TypeError for missing ' + field)
        assert.match(error.message, /缺 /)
        assert.ok(error.message.includes(field), 'message should mention ' + field + ', got: ' + error.message)
        assert.equal(I.isContractError(error), true)
        return true
      },
    )
  }
  // 直接调用归一化不写拒绝计数（只有 append 守门写）
  assert.equal(RUNTIME.counts.rejected, 0)
  assert.equal(readLog().filter((row) => row.kind === 'reject').length, 0)
})

// ---------------------------------------------------------------------------
// 3) 数组 / 函数项 → TypeError，且原 append 从未被调用
// ---------------------------------------------------------------------------

test('3a. 数组项 / 函数项在调用原 append 之前抛 TypeError，日志不会被写坏', () => {
  resetRuntime()
  const Session = sessionClass()
  assert.equal(I.patchSessionAppend(Session.prototype).ok, true)
  const session = new Session()

  assert.throws(() => session.append('agent/inbox/spliced', { inserted: [['nested']] }), TypeError)
  assert.throws(() => session.append('agent/inbox/spliced', { inserted: [() => {}] }), TypeError)
  assert.throws(() => session.append('agent/inbox/spliced', { inserted: [undefined] }), TypeError)

  assert.equal(session.calls.length, 0, '原 append 不能被调用')
  const rejects = readLog().filter((row) => row.kind === 'reject')
  assert.equal(rejects.length, 3)
  assert.equal(rejects[0].scope, 'session.append')
  assert.equal(RUNTIME.counts.rejected, 3)
})

test('3b. 批量 append 形式的数组项同样在调用原 append 之前被拒绝', () => {
  resetRuntime()
  const Session = sessionClass()
  I.patchSessionAppend(Session.prototype)
  const session = new Session()
  assert.throws(() => session.append([['agent/inbox/spliced', { inserted: [['bad']] }]]), TypeError)
  assert.throws(() => session.append(['not-a-row']), TypeError)
  assert.equal(session.calls.length, 0)
})

test('3c. 非消息类事件（turn/start、session/end-seed）的 data 非对象时提前拒绝', () => {
  resetRuntime()
  const Session = sessionClass()
  I.patchSessionAppend(Session.prototype)
  const session = new Session()
  const badCases = [
    ['turn/start', 'string-data'],
    ['turn/start', null],
    ['session/end-seed', 42],
    ['session/end-seed', ['array']],
    ['session/end-seed', undefined],
  ]
  for (const [type, bad] of badCases) {
    assert.throws(() => session.append(type, bad), TypeError, type + ' / ' + typeof bad)
  }
  assert.equal(session.calls.length, 0, '非法 data 不能到达原 append')

  // 合法对象照常通过（零改动）
  session.append('turn/start', { turn: 1 })
  session.append('session/end-seed', {})
  assert.equal(session.calls.length, 2)
  assert.deepEqual(session.calls[0].data, { turn: 1 })

  // repair 模式：data 非对象标 unrepairable，不猜
  const repaired = I.repairEvent('turn/start', 'nope')
  assert.equal(repaired.changed, false)
  assert.equal(repaired.problems.length, 1)
  assert.equal(repaired.problems[0].field, 'data')
  assert.equal(repaired.problems[0].repairable, false)

  // analyzeSessionFile 能定位这类坏事件，且不会产生备份
  const dir = tmpDir('cg-bad-data-')
  const built = buildSessionFile(dir, [
    { type: 'turn/start', seq: 0, time: 1, data: 'not-an-object' },
    { type: 'session/end-seed', seq: 1, time: 2, data: 42 },
  ])
  const analysis = I.analyzeSessionFile(built.file)
  assert.equal(analysis.corrupt, 2)
  assert.ok(analysis.problems.every((problem) => problem.field === 'data' && problem.repairable === false))
  assert.deepEqual(analysis.problems.map((problem) => problem.seq), [0, 1])
  const result = I.repairSessionFile(built.file)
  assert.equal(result.repaired, 0)
  assert.equal(result.backup, null)
})

// ---------------------------------------------------------------------------
// 4) 假 Session：原 append 收到全对象；重复包装只包一次
// ---------------------------------------------------------------------------

test('4a. 包装后原 append 收到的 inserted 全是对象，opts 原样转发', () => {
  resetRuntime()
  const Session = sessionClass()
  I.patchSessionAppend(Session.prototype)
  const session = new Session()
  session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: ['a', 1, null] }, { surfaceOp: 'append' })
  assert.equal(session.calls.length, 1)
  const call = session.calls[0]
  assert.equal(call.type, 'agent/inbox/spliced')
  assert.equal(call.data.inserted.length, 3)
  for (const message of call.data.inserted) assert.ok(isUserMessage(message))
  assert.deepEqual(call.opts, [{ surfaceOp: 'append' }])
})

test('4b. 重复包装只包一次（Symbol.for 标记）', () => {
  resetRuntime()
  const Session = sessionClass()
  const first = I.patchSessionAppend(Session.prototype)
  const second = I.patchSessionAppend(Session.prototype)
  assert.equal(first.ok, true)
  assert.equal(first.already, false)
  assert.equal(second.ok, true)
  assert.equal(second.already, true)
  assert.equal(typeof Session.prototype[I.APPEND_MARK], 'function')
  assert.equal(RUNTIME.wrapped.sessionPrototypes, 1)

  const session = new Session()
  session.append('user/message', 'only-once')
  assert.equal(session.calls.length, 1, '每次 append 只能到达原方法一次')
  assert.ok(isUserMessage(session.calls[0].data))
})

test('4c. 批量 append：每一项都被归一化，且只调用原 append 一次', () => {
  resetRuntime()
  const Session = sessionClass()
  I.patchSessionAppend(Session.prototype)
  const session = new Session()
  const result = session.append([
    ['agent/inbox/spliced', { target: 'next-turn', inserted: ['x'] }],
    ['user/message', 'y'],
    ['session/end-seed', {}, { surfaceOp: 'append' }],
  ])
  assert.equal(session.calls.length, 1)
  const rows = session.calls[0].type
  assert.equal(rows.length, 3)
  assert.ok(isUserMessage(rows[0][1].inserted[0]))
  assert.ok(isUserMessage(rows[1][1]))
  assert.deepEqual(rows[2][1], {})
  assert.deepEqual(rows[2][2], { surfaceOp: 'append' })
  assert.equal(result.type.length, 3)
})

// ---------------------------------------------------------------------------
// 5) fixture：scan → repair → 再 scan
// ---------------------------------------------------------------------------

test('5a. scan 能定位坏事件的 seq / 字段 / 索引；repair 生成备份、保留 header、自检 0 坏项', () => {
  resetRuntime()
  const dir = tmpDir('cg-fixture-')
  const badEvents = [
    { type: 'permission/preset', seq: 0, time: 1, data: { preset: 'workspace-write' } },
    { type: 'agent/inbox/spliced', seq: 1, time: 2, data: { target: 'next-turn', start: 0, inserted: ['injected string', 42] } },
    { type: 'session/title-llm-request', seq: 2, time: 3, data: { messages: ['title prompt'] } },
  ]
  const built = buildSessionFile(dir, badEvents)

  const before = I.analyzeSessionFile(built.file)
  assert.equal(before.ok, true)
  assert.equal(before.corrupt, 3, 'string + 42 + title 消息 = 3 个坏项')
  const inboxProblems = before.problems.filter((row) => row.type === 'agent/inbox/spliced')
  assert.equal(inboxProblems.length, 2)
  assert.equal(inboxProblems[0].seq, 1)
  assert.equal(inboxProblems[0].field, 'inserted')
  assert.equal(inboxProblems[0].index, 0)
  assert.equal(inboxProblems[1].index, 1)
  assert.equal(inboxProblems[0].repairable, true)
  const titleProblem = before.problems.find((row) => row.type === 'session/title-llm-request')
  assert.equal(titleProblem.seq, 2)
  assert.equal(titleProblem.field, 'messages')
  assert.equal(titleProblem.index, 0)

  const scanOnly = I.scanSessions({ root: dir, persist: false })
  assert.equal(scanOnly.scanned, 1)
  assert.equal(scanOnly.corrupt, 1)
  assert.equal(scanOnly.repaired, 0)
  assert.equal(scanOnly.files[0].corrupt, 3)
  assert.equal(I.analyzeSessionFile(built.file).corrupt, 3, '默认只扫描，不改文件')

  const repaired = I.scanSessions({ root: dir, repair: true, persist: false })
  assert.equal(repaired.repaired, 3)
  assert.equal(repaired.backups.length, 1)
  assert.match(repaired.backups[0], /\.bak-contract-guard-\d{8}-\d{6}$/)
  assert.ok(fs.existsSync(repaired.backups[0]), '备份文件必须存在')

  const after = fs.readFileSync(built.file)
  const frames = I.scanZstdFrames(after).frames
  const headerAfter = after.subarray(frames[0].start, frames[0].end)
  assert.deepEqual(Buffer.from(headerAfter), Buffer.from(built.headerFrame), 'header 帧必须逐字节保留')

  const events = readEvents(built.file)
  assert.equal(events.length, 3)
  assert.deepEqual(events.map((event) => event.seq), [0, 1, 2])
  for (const message of events[1].data.inserted) assert.ok(isUserMessage(message))
  assert.equal(events[1].data.inserted[0].content[0].text, 'injected string')
  assert.ok(isUserMessage(events[2].data.messages[0]))

  const selfCheck = I.analyzeSessionFile(built.file)
  assert.equal(selfCheck.corrupt, 0)
  const second = I.scanSessions({ root: dir, repair: true, persist: false })
  assert.equal(second.corrupt, 0)
  assert.equal(second.repaired, 0, '重复扫描无新增修复')

  const persisted = I.scanSessions({ root: dir })
  assert.equal(persisted.corrupt, 0)
  assert.ok(fs.existsSync(path.join(RUNTIME.stateDir, 'last-scan.json')))
})

test('5b. 无法安全推断的项标记 unrepairable，不猜、不写坏、不生成备份', () => {
  resetRuntime()
  const dir = tmpDir('cg-fixture-bad-')
  const built = buildSessionFile(dir, [
    { type: 'agent/inbox/spliced', seq: 0, time: 1, data: { target: 'next-turn', inserted: [{ foo: 'bar' }, ['nested']] } },
  ])
  const analysis = I.analyzeSessionFile(built.file)
  assert.equal(analysis.corrupt, 2)
  assert.ok(analysis.problems.every((row) => row.repairable === false))

  const report = I.scanSessions({ root: dir, persist: false })
  assert.equal(report.corrupt, 1)
  assert.equal(report.repaired, 0)
  assert.equal(report.unrepairable, 2)

  const result = I.repairSessionFile(built.file)
  assert.equal(result.repaired, 0)
  assert.equal(result.unrepairable, 2)
  assert.equal(result.backup, null)
  const sessionDir = path.dirname(built.file)
  assert.equal(fs.readdirSync(sessionDir).some((name) => name.includes('.bak-contract-guard-')), false)
  assert.equal(I.analyzeSessionFile(built.file).corrupt, 2)
})

test('5c. scan 递归 root 并遵守 maxFiles', () => {
  resetRuntime()
  const dir = tmpDir('cg-multi-')
  buildSessionFile(dir, [{ type: 'user/message', seq: 0, time: 1, data: 'bad-one' }], { id: 'session-a' })
  buildSessionFile(dir, [{ type: 'user/message', seq: 0, time: 1, data: 'bad-two' }], { id: 'session-b' })
  const all = I.scanSessions({ root: dir, persist: false })
  assert.equal(all.scanned, 2)
  assert.equal(all.corrupt, 2)
  const limited = I.scanSessions({ root: dir, persist: false, maxFiles: 1 })
  assert.equal(limited.scanned, 1)
  assert.equal(limited.truncated, true)
})

// ---------------------------------------------------------------------------
// 6) title-llm-request / user/message 归一化；system/assistant/tool/developer 拒绝
// ---------------------------------------------------------------------------

test('6a. session/title-llm-request.messages 与 user/message 的原语被归一化', () => {
  resetRuntime()
  const title = I.normalizeEvent('session/title-llm-request', { messages: 'generate a title' })
  assert.equal(title.changed, true)
  assert.ok(isUserMessage(title.data.messages[0]))
  assert.equal(title.data.messages[0].content[0].text, 'generate a title')

  const user = I.normalizeEvent('user/message', 'hello from a plugin')
  assert.equal(user.changed, true)
  assert.ok(isUserMessage(user.data))
  assert.equal(user.data.content[0].text, 'hello from a plugin')

  const userObject = legalMessage('kept')
  const kept = I.normalizeEvent('user/message', userObject)
  assert.equal(kept.changed, false)
  assert.equal(kept.data, userObject)
})

test('6b. system/assistant/tool/developer 的 message 原语被拒绝', () => {
  resetRuntime()
  for (const type of ['system/message', 'assistant/message', 'tool/result', 'developer/message']) {
    assert.throws(() => I.normalizeEvent(type, { message: 'a bare string' }), TypeError, type)
    assert.throws(() => I.normalizeEvent(type, 42), TypeError, type)
    const ok = I.normalizeEvent(type, { message: { id: 'x', role: 'assistant', content: [] } })
    assert.equal(ok.changed, false)
  }
  assert.equal(RUNTIME.counts.rejected, 0)
})

// ---------------------------------------------------------------------------
// 7) contract_guard_status 的数据形状
// ---------------------------------------------------------------------------

test('7. contract_guard_status 的数据形状（版本/状态/包装数/计数/最近扫描/事件日志/skipped）', () => {
  resetRuntime()
  const Session = sessionClass()
  const Agent = agentClass()
  I.patchSessionAppend(Session.prototype)
  I.patchAgentPrototype(Agent.prototype)
  const dir = tmpDir('cg-status-')
  buildSessionFile(dir, [{ type: 'user/message', seq: 0, time: 1, data: 'bad' }])
  I.scanSessions({ root: dir, persist: false })

  const status = I.describeStatus()
  assert.equal(status.name, 'dsh-contract-guard')
  assert.equal(status.version, VERSION)
  assert.equal(status.guard, 'guarded')
  assert.equal(status.wrapped.sessionPrototypes, 1)
  assert.equal(status.wrapped.agentPrototypes, 1)
  assert.ok(status.wrapped.methods.includes('Session.append'))
  assert.ok(status.wrapped.methods.includes('followup'))
  assert.equal(typeof status.counts.normalizedEvents, 'number')
  assert.equal(typeof status.counts.rejected, 'number')
  assert.equal(typeof status.counts.repairedFiles, 'number')
  assert.equal(status.lastScan.corrupt, 1)
  assert.match(status.eventLog, /events\.jsonl$/)
  // 新增字段：guardedMethods / skippedMethods（保留原 wrapped.methods 与 skipped）
  assert.ok(Array.isArray(status.guardedMethods))
  assert.ok(status.guardedMethods.includes('Session.append'))
  assert.ok(status.guardedMethods.includes('followup'))
  assert.ok(Array.isArray(status.skippedMethods))
  assert.equal(status.skippedMethods.length, status.skipped.length)
  assert.ok(status.skippedMethods.every((name) => typeof name === 'string' && name.length > 5))
  assert.ok(status.skippedMethods.some((name) => name.includes('AgentRegistry.register')))
  // 默认落盘位置必须是 ~/.dsh/contract-guard/events.jsonl
  const defaults = I.defaultPaths()
  assert.equal(defaults.stateDir, path.join(os.homedir(), '.dsh', 'contract-guard'))
  assert.equal(defaults.eventLog, path.join(os.homedir(), '.dsh', 'contract-guard', 'events.jsonl'))
  assert.equal(defaults.sessionsRoot, path.join(os.homedir(), '.dsh', 'sessions'))
  assert.ok(Array.isArray(status.skipped) && status.skipped.length > 0)
  for (const row of status.skipped) {
    assert.equal(typeof row.method, 'string')
    assert.equal(typeof row.reason, 'string')
    assert.ok(row.reason.length > 10)
  }
  const text = I.statusText(status)
  assert.match(text, /契约兜底 v0\.1\.0/)
  assert.match(text, /最近扫描/)
})

// ---------------------------------------------------------------------------
// B 范围：Agent / AgentRegistry / tools.register / commands.register 守门
// ---------------------------------------------------------------------------

test('B1. Agent.followup/steer/inject：合法对象零改动，字符串等原语抛 TypeError', () => {
  resetRuntime()
  const Agent = agentClass()
  I.patchAgentPrototype(Agent.prototype)
  const agent = new Agent()
  const message = legalMessage('go on')

  assert.equal(agent.followup(message), 'sent')
  assert.equal(agent.steer(message), 'sent')
  assert.equal(agent.inject(message), 'sent')
  assert.equal(agent.sent.length, 3)
  assert.equal(agent.sent[0].message, message)
  assert.equal(agent.sent[0].target, 'next-turn')
  assert.equal(agent.sent[1].target, 'next-step')
  assert.equal(agent.sent[2].wakeup, false)

  for (const value of ['a bare string', 42, null, ['array'], () => {}]) {
    assert.throws(() => agent.followup(value), TypeError)
  }
  assert.equal(agent.sent.length, 3, '非法调用不能到达原方法')
  const rejects = readLog().filter((row) => row.kind === 'reject')
  assert.equal(rejects.length, 5)
  assert.ok(rejects.every((row) => row.scope === 'agent'))
  assert.ok(rejects[0].message.includes('UserMessage'))
})

test('B2. Agent.send 的 target/wakeup 与 Agent.cancel 的 options 被校验', () => {
  resetRuntime()
  const Agent = agentClass()
  I.patchAgentPrototype(Agent.prototype)
  const agent = new Agent()
  const message = legalMessage('x')
  assert.equal(agent.send(message, 'next-step', true), 'sent')
  assert.throws(() => agent.send(message, 'later', true), TypeError)
  assert.throws(() => agent.send(message, 'next-step', 'yes'), TypeError)
  assert.equal(agent.send(message), 'sent')
  assert.equal(agent.cancel({ kind: 'user' }, { keepInbox: true }), 'cancelled')
  assert.throws(() => agent.cancel({ kind: 'user' }, 'not-options'), TypeError)
  assert.equal(agent.cancelled.length, 1)
})

test('B3. AgentRegistry.get/list/currentInitiator 参数校验', () => {
  resetRuntime()
  const Registry = registryClass()
  I.patchRegistryPrototype(Registry.prototype)
  const Agent = agentClass()
  const agent = new Agent()
  agent.id = 'agent-1'
  const registry = new Registry([agent])

  assert.equal(registry.get('agent-1'), agent)
  assert.deepEqual(registry.list(), [agent])
  assert.equal(registry.currentInitiator(), agent)
  assert.equal(registry.get('missing'), undefined)

  assert.throws(() => registry.get(42), TypeError)
  assert.throws(() => registry.get(''), TypeError)
  assert.throws(() => registry.list('extra'), TypeError)
  assert.throws(() => registry.currentInitiator('extra'), TypeError)
})

test('B4. tools.register / commands.register：合法定义零改动，非法定义先抛 TypeError', () => {
  resetRuntime()
  class FakeTools {
    constructor() {
      this.definitions = []
    }
    register(definition) {
      this.definitions.push(definition)
      return () => {}
    }
  }
  class FakeCommands {
    constructor() {
      this.definitions = []
    }
    register(definition) {
      this.definitions.push(definition)
      return () => {}
    }
  }

  const tools = new FakeTools()
  const commands = new FakeCommands()
  assert.equal(I.patchServiceRegister(tools, 'tools').ok, true)
  assert.equal(I.patchServiceRegister(commands, 'commands').ok, true)

  const toolDefinition = { name: 'demo_tool', description: 'demo', parameters: {}, execute: async () => ({}) }
  tools.register(toolDefinition)
  assert.equal(tools.definitions.length, 1)
  assert.equal(tools.definitions[0], toolDefinition)

  const commandDefinition = { name: 'demo', description: 'demo command', handler: async () => {} }
  commands.register(commandDefinition)
  assert.equal(commands.definitions.length, 1)

  assert.throws(() => tools.register('demo_tool'), TypeError)
  assert.throws(() => tools.register({ description: 'no name' }), TypeError)
  assert.throws(() => tools.register({ name: 'x', description: 42 }), TypeError)
  assert.throws(() => commands.register({ name: 'x', description: 'ok' }), TypeError)
  assert.throws(() => commands.register({ name: 'x', description: '', handler: () => {} }), TypeError)
  assert.throws(() => commands.register({ name: 'x', description: 'ok', handler: () => {}, input: { hint: '' } }), TypeError)

  assert.equal(tools.definitions.length, 1)
  assert.equal(commands.definitions.length, 1)
})

test('B5. messageArgument 复用 UserMessage 形状：role/content/source 都被前置校验（bugfix-guard 真实形状回归）', async () => {
  resetRuntime()
  const Agent = agentClass()
  I.patchAgentPrototype(Agent.prototype)
  const agent = new Agent()

  // 用真实插件 @local/dsh-bugfix-guard 导出的 userMessage 做回归（装不上时退回同形状字面量）
  let userMessage
  try {
    ({ userMessage } = await import('../../../bugfix-guard/bundle/index.js'))
  } catch {
    userMessage = (text) => ({ id: 'fallback-id', role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
  }
  const realMessage = userMessage('真实插件形状')
  assert.deepEqual(Object.keys(realMessage).sort(), ['content', 'id', 'role', 'source'])
  assert.equal(agent.followup(realMessage), 'sent')
  assert.equal(agent.sent[0].message, realMessage, '合法消息零改动')
  assert.equal(agent.steer(realMessage), 'sent')
  assert.equal(agent.inject(realMessage), 'sent')

  const invalid = [
    { id: 'x', role: 'user', content: [] }, // 缺 source
    { id: 'x', role: 'user', source: { kind: 'user' } }, // 缺 content
    { id: 'x', role: 'assistant', content: [], source: { kind: 'user' } }, // role 不是 user
    { id: 'x', role: 'user', content: [], source: { kind: '' } }, // source.kind 为空
    { id: '', role: 'user', content: [], source: { kind: 'user' } }, // id 为空
  ]
  for (const bad of invalid) assert.throws(() => agent.followup(bad), TypeError)
  assert.equal(agent.sent.length, 3, '非法消息不能到达原方法')
  const rejects = readLog().filter((row) => row.kind === 'reject')
  assert.equal(rejects.length, invalid.length)
  assert.ok(rejects.every((row) => /缺 /.test(row.message)))
})

// ---------------------------------------------------------------------------
// 事件日志 / degraded / apply 契约
// ---------------------------------------------------------------------------

test('L1. 归一化与拒绝写入 ~/.dsh/contract-guard/events.jsonl 形状的事件日志', () => {
  resetRuntime()
  const Session = sessionClass()
  I.patchSessionAppend(Session.prototype)
  const session = new Session()
  session.append('agent/inbox/spliced', { inserted: ['repair me'] })
  assert.throws(() => session.append('agent/inbox/spliced', { inserted: [[]] }), TypeError)

  const rows = readLog()
  const normalize = rows.find((row) => row.kind === 'normalize')
  assert.ok(normalize)
  assert.equal(normalize.scope, 'session.append')
  assert.equal(normalize.event, 'agent/inbox/spliced')
  assert.equal(normalize.items, 1)
  assert.ok(Array.isArray(normalize.stack))
  assert.equal(typeof normalize.time, 'string')
  assert.equal(normalize.version, VERSION)
  const reject = rows.find((row) => row.kind === 'reject')
  assert.ok(reject)
  assert.equal(reject.scope, 'session.append')
  assert.match(reject.message, /数组/)
})

test('L2. 日志写入失败不影响 append 主流程', () => {
  resetRuntime()
  const bad = path.join(RUNTIME.stateDir, 'events-dir')
  fs.mkdirSync(bad, { recursive: true })
  RUNTIME.eventLog = bad

  const Session = sessionClass()
  I.patchSessionAppend(Session.prototype)
  const session = new Session()
  assert.doesNotThrow(() => session.append('user/message', 'still works'))
  assert.equal(session.calls.length, 1)
  assert.ok(isUserMessage(session.calls[0].data))
})

test('L3. 核心形状不符时降级 degraded 且不抛错', () => {
  resetRuntime()
  const result = I.patchSessionAppend({})
  assert.equal(result.ok, false)
  assert.match(result.reason, /append 不存在/)
  I.markDegraded('测试用：核心形状变化')
  const status = I.describeStatus()
  assert.equal(status.guard, 'degraded')
  assert.match(status.degradeReason, /核心形状变化/)
  assert.equal(readLog().filter((row) => row.kind === 'degraded').length, 1)
})

test('L4. apply() 覆盖已有 agents 与 agent/created 新 agent，并装上两个工具', async () => {
  resetRuntime()
  const registered = []
  const sections = []
  const listeners = []

  const Session = sessionClass()
  const AgentBase = agentClass()
  class Agent extends AgentBase {
    constructor() {
      super()
      this.id = 'agent-in-apply'
      this.session = new Session()
    }
  }
  const liveAgent = new Agent()
  const Registry = registryClass()
  const agents = new Registry([liveAgent])

  const toolsService = {
    register(definition) {
      registered.push(definition)
      return () => {}
    },
  }
  const commandsService = {
    register() {
      return () => {}
    },
  }
  const services = { agents, tools: toolsService, commands: commandsService }

  const ctx = {
    get(service) {
      return services[service]
    },
    tools: toolsService,
    commands: commandsService,
    on(event, handler) {
      listeners.push({ event, handler })
    },
    effect(factory) {
      return factory()
    },
    systemPrompt: {
      section(definition) {
        sections.push(definition)
        return () => {}
      },
    },
  }

  assert.doesNotThrow(() => apply(ctx, { scanOnStart: false, stateDir: RUNTIME.stateDir }))
  assert.equal(RUNTIME.guard, 'guarded')
  assert.equal(sections.length, 1)
  assert.equal(sections[0].order, 43)
  assert.match(sections[0].text, /UserMessage/)
  assert.deepEqual(registered.map((definition) => definition.name).sort(), ['contract_guard_scan', 'contract_guard_status'])
  assert.equal(listeners.filter((row) => row.event === 'agent/created').length, 1)

  assert.ok(Object.getPrototypeOf(liveAgent.session)[I.APPEND_MARK], '已有 agent 的 Session 原型必须被包装')

  // 新 agent 通过 agent/created 覆盖
  const created = listeners.find((row) => row.event === 'agent/created')
  const Session2 = sessionClass()
  class Agent2 extends AgentBase {
    constructor() {
      super()
      this.id = 'agent-2'
      this.session = new Session2()
    }
  }
  const second = new Agent2()
  created.handler({ agent: second })
  assert.ok(Object.getPrototypeOf(second.session)[I.APPEND_MARK], 'agent/created 的新 session 原型必须被包装')
  second.session.append('user/message', 'from new agent')
  assert.ok(isUserMessage(second.session.calls[0].data))

  const statusTool = registered.find((definition) => definition.name === 'contract_guard_status')
  assert.ok(statusTool && typeof statusTool.execute === 'function')
  const value = await statusTool.execute({})
  assert.equal(value.status.guard, 'guarded')
  assert.equal(typeof value.text, 'string')
  const scanTool = registered.find((definition) => definition.name === 'contract_guard_scan')
  assert.equal(typeof scanTool.execute, 'function')
  assert.equal(typeof scanTool.parameters.repair.type, 'string')
})

test('L5. 无 agents 服务时 apply 降级为 degraded 但仍注册工具、不抛错', () => {
  resetRuntime()
  const registered = []
  const toolsService = {
    register(definition) {
      registered.push(definition)
      return () => {}
    },
  }
  const ctx = {
    get(service) {
      if (service === 'tools') return toolsService
      return undefined
    },
    tools: toolsService,
    on() {},
    effect(factory) {
      return factory()
    },
    systemPrompt: { section: () => () => {} },
  }
  assert.doesNotThrow(() => apply(ctx, { scanOnStart: false, stateDir: RUNTIME.stateDir }))
  assert.equal(RUNTIME.guard, 'degraded')
  assert.match(RUNTIME.degradeReason, /agents/)
  assert.equal(registered.length, 2)
})

test('L7. 插件行先于 agents 服务激活时，首个 agent/created 后自动恢复 guarded', () => {
  resetRuntime()
  const registered = []
  const listeners = []
  const toolsService = {
    register(definition) {
      registered.push(definition)
      return () => {}
    },
  }
  const ctx = {
    get() {
      return undefined // 模拟服务尚未就绪
    },
    tools: toolsService,
    on(event, handler) {
      listeners.push({ event, handler })
    },
    effect(factory) {
      return factory()
    },
    systemPrompt: { section: () => () => {} },
  }
  apply(ctx, { scanOnStart: false, stateDir: RUNTIME.stateDir })
  assert.equal(RUNTIME.guard, 'degraded')
  assert.match(RUNTIME.degradeReason, /agents/)

  const Session = sessionClass()
  const AgentBase = agentClass()
  class Agent extends AgentBase {
    constructor() {
      super()
      this.id = 'late-agent'
      this.session = new Session()
    }
  }
  const created = listeners.find((row) => row.event === 'agent/created')
  created.handler({ agent: new Agent() })
  assert.equal(RUNTIME.guard, 'guarded')
  assert.equal(RUNTIME.degradeReason, '')
  assert.ok(RUNTIME.wrapped.sessionPrototypes >= 1)
})

test('L6. 插件导出契约：name/inject/apply/__internals', () => {
  resetRuntime()
  const status = I.describeStatus()
  assert.equal(status.name, 'dsh-contract-guard')
  assert.ok(Array.isArray(I.SKIPPED_METHODS) && I.SKIPPED_METHODS.length >= 5)
  assert.equal(typeof I.normalizeEvent, 'function')
  assert.equal(typeof I.patchSessionAppend, 'function')
  assert.equal(typeof I.scanSessions, 'function')
  assert.equal(typeof I.repairSessionFile, 'function')
  assert.equal(typeof I.compressFrame, 'function')
  assert.equal(typeof I.decodeSessionLog, 'function')
  assert.equal(I.VERSION, VERSION)
})
