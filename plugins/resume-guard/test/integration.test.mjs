import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeHarness(options = {}) {
  const tmp = options.tmp || tempDir('resume-guard-test-')
  const cwd = options.cwd || path.join(tmp, 'workspace')
  fs.mkdirSync(cwd, { recursive: true })
  const stateDir = path.join(tmp, 'state')
  const handlers = new Map()
  const tools = []
  const commands = []
  const followups = []
  const resumes = []

  const session = { id: options.sessionId || 'sess-test-1', header: { cwd }, snapshotEvents: () => options.history || [] }
  const agent = {
    id: session.id,
    session,
    status: 'idle',
    followup(message) {
      followups.push(message)
    },
    inject() {},
    cancel() {},
  }

  let goal = options.goal ? { ...options.goal } : null
  const goals = {
    get(target) {
      if (target !== agent) throw new Error('not live')
      return goal ? { ...goal } : undefined
    },
    resume(target, ref) {
      if (target !== agent) throw new Error('not live')
      assert.equal(ref.id, goal.id)
      resumes.push(ref)
      goal = { ...goal, activation: 'armed' }
      return goal
    },
  }

  const agents = {
    get(id) {
      return id === agent.id ? agent : undefined
    },
    currentInitiator() {
      return agent
    },
  }

  const scope = {
    effect(fn) {
      const d = fn()
      return typeof d === 'function' ? d : () => {}
    },
    commands: {
      register(definition) {
        commands.push(definition)
        return () => {}
      },
    },
  }

  const ctx = {
    logger: () => ({ warn() {}, info() {} }),
    systemPrompt: { section: () => () => {} },
    tools: {
      register(tool) {
        tools.push(tool)
        return () => {}
      },
    },
    effect(fn) {
      const d = fn()
      return typeof d === 'function' ? d : () => {}
    },
    inject(_deps, callback) {
      callback(scope)
    },
    on(name, listener) {
      const list = handlers.get(name) || []
      list.push(listener)
      handlers.set(name, list)
      return () => {}
    },
    get(name) {
      if (name === 'agents') return agents
      if (name === 'goals') return goals
      if (name === 'workingDirectory') return { get: () => cwd }
      return undefined
    },
  }

  const config = {
    stateDir,
    firstDelayMs: 0,
    backoffFactor: 1,
    maxDelayMs: 5,
    maxAutoResume: 3,
    restoreMaxAgeHours: 24,
    ...options.config,
  }

  apply(ctx, config)

  const emit = (name, ...args) => {
    for (const listener of handlers.get(name) || []) listener(...args)
  }

  const userMessage = (text, id = 'm-user-1') => ({
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })

  return {
    tmp,
    cwd,
    stateDir,
    session,
    agent,
    goals,
    tools,
    commands,
    followups,
    resumes,
    emit,
    userMessage,
    get goal() {
      return goal
    },
    set goal(value) {
      goal = value
    },
    checkpointPath: path.join(stateDir, 'sessions', String(session.id).replace(/[^A-Za-z0-9._-]/g, '_') + '.json'),
    readCheckpoint() {
      return JSON.parse(fs.readFileSync(this.checkpointPath, 'utf8'))
    },
    feedTurnError(error = { message: 'upstream 500', code: 'server_error', status: 500 }) {
      emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error } } })
    },
  }
}

test('异常中断：写断点并自动 followup 续跑', async () => {
  const h = makeHarness()
  h.emit('agent/created', { agent: h.agent, source: 'startup' })
  h.emit('session/event', h.session, { type: 'user/message', data: h.userMessage('把 github 下载器优化完') })
  h.emit('session/event', h.session, {
    type: 'tool/call',
    data: { name: 'write', arguments: JSON.stringify({ file_path: 'github_downloader/README.md' }) },
  })
  h.emit('session/event', h.session, {
    type: 'tool/call',
    data: { name: 'todo_write', arguments: JSON.stringify({ todos: [{ content: '补测试', status: 'pending' }] }) },
  })
  h.emit('session/event', h.session, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '正在补测试…' }] } },
  })

  h.feedTurnError()
  await sleep(40)

  assert.equal(h.followups.length, 1, '应当发出一条断点续跑消息')
  const message = h.followups[0]
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'user')
  assert.match(message.content[0].text, /【断点续跑 · 第 1\/3 次】/)
  assert.match(message.content[0].text, /github_downloader\/README\.md/)
  assert.match(message.content[0].text, /补测试/)

  const checkpoint = h.readCheckpoint()
  assert.equal(checkpoint.pending, true)
  assert.equal(checkpoint.status, 'resumed')
  assert.equal(checkpoint.progress.files.includes('github_downloader/README.md'), true)
  assert.equal(checkpoint.objective.user, '把 github 下载器优化完')
})

test('goal active 且被 disarm：重新 arm，不再重复 followup', async () => {
  const h = makeHarness({
    goal: { id: 'goal-1', revision: 3, objective: '优化下载器', phase: 'active', activation: 'disarmed', roundsStarted: 1, maxGoalRounds: 50 },
  })
  h.emit('agent/created', { agent: h.agent, source: 'startup' })
  h.emit('session/event', h.session, { type: 'user/message', data: h.userMessage('优化下载器') })
  h.feedTurnError()
  await sleep(40)

  assert.equal(h.resumes.length, 1, '应当重新 arm goal')
  assert.equal(h.followups.length, 0, 'goal 续跑由官方驱动器负责，不再发第二条消息')
})

test('用户主动停止：不自动续跑，但断点标为 user_stopped', async () => {
  const h = makeHarness()
  h.emit('agent/created', { agent: h.agent, source: 'startup' })
  h.emit('session/event', h.session, { type: 'user/message', data: h.userMessage('做一半我点了停止') })
  h.emit('session/event', h.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  await sleep(30)

  assert.equal(h.followups.length, 0)
  const checkpoint = h.readCheckpoint()
  assert.equal(checkpoint.status, 'user_stopped')
  assert.equal(checkpoint.pending, false)
})

test('普通 hook 中止：按可恢复中断自动续跑', async () => {
  const h = makeHarness()
  h.emit('agent/created', { agent: h.agent, source: 'startup' })
  h.emit('session/event', h.session, { type: 'user/message', data: h.userMessage('继续跑完') })
  h.emit('session/event', h.session, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'tool call aborted' } } },
  })
  await sleep(40)

  assert.equal(h.followups.length, 1)
  assert.match(h.followups[0].content[0].text, /钩子|tool call aborted/)
})

test('卡死守卫中止：不续跑，断点标为 stopped', async () => {
  const h = makeHarness()
  h.emit('agent/created', { agent: h.agent, source: 'startup' })
  h.emit('session/event', h.session, { type: 'user/message', data: h.userMessage('守住别续') })
  h.emit('session/event', h.session, {
    type: 'turn/end',
    data: {
      turn: 1,
      reason: { kind: 'aborted', reason: { kind: 'hook', reason: '本轮已连续 2 次命中重复拦截仍不改正，dsh-stuck-guard 自动结束本轮。' } },
    },
  })
  await sleep(40)

  assert.equal(h.followups.length, 0)
  const checkpoint = h.readCheckpoint()
  assert.equal(checkpoint.status, 'stopped')
  assert.equal(checkpoint.pending, false)
})

test('致命错误（401）：不重试，直接写中断档案', async () => {
  const h = makeHarness()
  h.emit('agent/created', { agent: h.agent, source: 'startup' })
  h.emit('session/event', h.session, { type: 'user/message', data: h.userMessage('跑个长任务') })
  h.feedTurnError({ message: 'invalid api key', code: 'invalid_api_key', status: 401 })
  await sleep(40)

  assert.equal(h.followups.length, 0, '鉴权错误不应重试')
  const reportDir = path.join(h.cwd, '.dsh-guard')
  const files = fs.readdirSync(reportDir).filter((name) => name.endsWith('.md'))
  assert.equal(files.length, 1, '应当留下中断档案')
  const report = fs.readFileSync(path.join(reportDir, files[0]), 'utf8')
  assert.match(report, /# 中断断点报告/)
  assert.match(report, /invalid api key/)
})

test('正常完成：清空链条并把断点标为 completed', async () => {
  const h = makeHarness()
  h.emit('agent/created', { agent: h.agent, source: 'startup' })
  h.emit('session/event', h.session, { type: 'user/message', data: h.userMessage('做完了') })
  h.emit('session/event', h.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await sleep(20)

  assert.equal(h.followups.length, 0)
  const checkpoint = h.readCheckpoint()
  assert.equal(checkpoint.status, 'completed')
  assert.equal(checkpoint.pending, false)
})

test('重开会话：从磁盘断点自动续跑一次', async () => {
  const h = makeHarness()
  h.emit('agent/created', { agent: h.agent, source: 'startup' })
  h.emit('session/event', h.session, { type: 'user/message', data: h.userMessage('断点续跑测试') })
  h.feedTurnError()
  await sleep(40)
  assert.equal(h.followups.length, 1)

  // 模拟进程重启后重新打开同一个会话（共用同一个 stateDir/断点文件）
  const h2 = makeHarness({ tmp: h.tmp, cwd: h.cwd, sessionId: h.session.id })
  h2.emit('agent/created', { agent: h2.agent, source: 'resume' })
  await sleep(40)

  assert.equal(h2.followups.length, 1, '重开会话应当自动接上断点')
  assert.match(h2.followups[0].content[0].text, /断点续跑/)
})

test('/resume-guard 命令已注册，并能手动触发续跑', async () => {
  const h = makeHarness()
  assert.equal(h.commands.length, 1)
  assert.equal(h.commands[0].name, 'resume-guard')

  h.emit('agent/created', { agent: h.agent, source: 'startup' })
  h.emit('session/event', h.session, { type: 'user/message', data: h.userMessage('手动续跑测试') })
  h.feedTurnError()
  await sleep(40)
  const before = h.followups.length

  const result = h.commands[0].handler({ agent: h.agent, rawInput: '重点看测试', commandId: 'c1', attachments: [], signal: new AbortController().signal })
  assert.equal(result.kind, 'success')
  await sleep(380)
  assert.equal(h.followups.length, before + 1)
})

test('resume_guard_status 工具能读到断点', async () => {
  const h = makeHarness()
  const tool = h.tools.find((candidate) => candidate.name === 'resume_guard_status')
  assert.ok(tool, '应当注册 resume_guard_status 工具')

  h.emit('agent/created', { agent: h.agent, source: 'startup' })
  h.emit('session/event', h.session, { type: 'user/message', data: h.userMessage('状态测试') })
  h.feedTurnError()
  await sleep(40)

  const value = await tool.execute({})
  assert.equal(value.ok, true)
  assert.match(value.text, /断点守护/)
  assert.match(value.text, /状态测试/)
})

test('没有断点文件时，/resume-guard 从会话日志重建并续跑', async () => {  const history = [
    { type: 'user/message', data: { id: 'u1', content: [{ type: 'text', text: '把训练平台修好' }], source: { kind: 'user' } } },
    { type: 'tool/call', data: { name: 'edit', arguments: JSON.stringify({ file_path: 'train_studio/server.py' }) } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '正在改服务器…' }] } } },
  ]
  const h = makeHarness({ history })
  h.emit('agent/created', { agent: h.agent, source: 'startup' })

  const result = h.commands[0].handler({ agent: h.agent, rawInput: '', commandId: 'c1', attachments: [], signal: new AbortController().signal })
  assert.equal(result.kind, 'success')
  await sleep(380)

  assert.equal(h.followups.length, 1)
  const text = h.followups[0].content[0].text
  assert.match(text, /把训练平台修好/)
  assert.match(text, /train_studio\/server\.py/)
})

test('插件在会话中途加载：从下一条事件起补挂状态并能续跑', async () => {
  const h = makeHarness()
  // 故意不发 agent/created，模拟插件重载时会话已经开着
  h.emit('session/event', h.session, { type: 'user/message', data: h.userMessage('中途加载也要守护') })
  h.feedTurnError()
  await sleep(40)

  assert.equal(h.followups.length, 1)
  assert.match(h.followups[0].content[0].text, /中途加载也要守护/)
})

const COWORK_QUOTA_TEXT =
  'Cowork 运行报告：判定 kimi-absent（Kimi 缺席）。Kimi 本轮生成失败：You\'ve reached your usage limit for this billing cycle. Error details: resource_exhausted: insufficient balance'

function feedWorkToolResult(h, text, callId = 'call-cowork-1', toolName = 'run_code') {
  h.emit('session/event', h.session, {
    type: 'tool/call',
    data: { callId, name: toolName, arguments: JSON.stringify({ code: 'await tools.cowork_run({})' }) },
  })
  h.emit('session/event', h.session, {
    type: 'tool/result',
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        toolCallId: callId,
        content: [{ type: 'text', text }],
      },
    },
  })
}

test('cowork 另一端没额度：暂停续跑，指出问题并询问下一步', async () => {
  const h = makeHarness()
  h.emit('agent/created', { agent: h.agent, source: 'startup' })
  h.emit('session/event', h.session, { type: 'user/message', data: h.userMessage('让 Kimi 审查这个项目') })
  feedWorkToolResult(h, COWORK_QUOTA_TEXT)
  h.feedTurnError()
  await sleep(60)

  assert.equal(h.followups.length, 1, '只发一条询问消息，不重复续跑')
  const text = h.followups[0].content[0].text
  assert.match(text, /断点续跑已暂停/)
  assert.match(text, /Kimi/)
  assert.match(text, /ask_user_question/)
  assert.match(text, /不要重复调用/)
  assert.doesNotMatch(text, /【断点续跑 · 第/)

  const checkpoint = h.readCheckpoint()
  assert.equal(checkpoint.status, 'blocked')
  assert.equal(checkpoint.pending, false)
  assert.equal(checkpoint.blocker.kind, 'cowork-quota')

  const reportDir = path.join(h.cwd, '.dsh-guard')
  const report = fs
    .readdirSync(reportDir)
    .filter((name) => name.endsWith('.md'))
    .map((name) => fs.readFileSync(path.join(reportDir, name), 'utf8'))
    .join('\n')
  assert.match(report, /检测到的阻塞/)
  assert.match(report, /需要你决定下一步/)
  assert.match(report, /insufficient balance/)

  // 再中断一次也不能重复续跑或重复追问
  h.feedTurnError()
  await sleep(60)
  assert.equal(h.followups.length, 1)
  assert.equal(h.readCheckpoint().status, 'blocked')
})

test('正常完成但剩待办且 cowork 另一端没额度：同样改为询问下一步', async () => {
  const h = makeHarness()
  h.emit('agent/created', { agent: h.agent, source: 'startup' })
  h.emit('session/event', h.session, { type: 'user/message', data: h.userMessage('继续审查') })
  h.emit('session/event', h.session, {
    type: 'tool/call',
    data: { callId: 'todo-1', name: 'todo_write', arguments: JSON.stringify({ todos: [{ content: '等 Kimi 审查', status: 'pending' }] }) },
  })
  feedWorkToolResult(h, COWORK_QUOTA_TEXT, 'call-cowork-2')
  h.emit('session/event', h.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  await sleep(60)

  assert.equal(h.followups.length, 1)
  assert.match(h.followups[0].content[0].text, /断点续跑已暂停/)
  assert.equal(h.readCheckpoint().status, 'blocked')
})

test('用户回答 ask_user_question 后解除阻塞，之后可恢复正常续跑', async () => {
  const h = makeHarness()
  h.emit('agent/created', { agent: h.agent, source: 'startup' })
  h.emit('session/event', h.session, { type: 'user/message', data: h.userMessage('审查代码') })
  feedWorkToolResult(h, COWORK_QUOTA_TEXT)
  h.feedTurnError()
  await sleep(60)
  assert.equal(h.followups.length, 1)

  // 模型调用 ask_user_question，用户选择「仅用 DSH 单侧继续」
  h.emit('session/event', h.session, {
    type: 'tool/call',
    data: { callId: 'ask-1', name: 'ask_user_question', arguments: JSON.stringify({ questions: [] }) },
  })
  h.emit('session/event', h.session, {
    type: 'tool/result',
    data: {
      turn: 2,
      step: 1,
      message: {
        role: 'tool',
        toolCallId: 'ask-1',
        content: [{ type: 'text', text: JSON.stringify({ answers: [{ id: 'next', selected: ['仅用 DSH 单侧继续'] }] }) }],
      },
    },
  })
  h.feedTurnError()
  await sleep(60)

  assert.equal(h.followups.length, 2)
  assert.match(h.followups[1].content[0].text, /【断点续跑 · 第 1\/3 次】/)
  const checkpoint = h.readCheckpoint()
  assert.equal(checkpoint.blocker, null)
  assert.equal(checkpoint.status, 'resumed')
})

test('手动 /resume-guard 可以越过阻塞暂停，按用户要求继续', async () => {
  const h = makeHarness()
  h.emit('agent/created', { agent: h.agent, source: 'startup' })
  h.emit('session/event', h.session, { type: 'user/message', data: h.userMessage('审查代码') })
  feedWorkToolResult(h, COWORK_QUOTA_TEXT)
  h.feedTurnError()
  await sleep(60)
  assert.equal(h.followups.length, 1)

  const result = h.commands[0].handler({
    agent: h.agent,
    rawInput: '只用 DSH 单侧继续',
    commandId: 'c1',
    attachments: [],
    signal: new AbortController().signal,
  })
  assert.equal(result.kind, 'success')
  await sleep(380)
  assert.equal(h.followups.length, 2)
  assert.match(h.followups[1].content[0].text, /【断点续跑 · 第 1\/3 次】/)
  assert.match(h.followups[1].content[0].text, /只用 DSH 单侧继续/)
})

test('普通读文件结果里出现示例文案不会误判为阻塞', async () => {
  const h = makeHarness()
  h.emit('agent/created', { agent: h.agent, source: 'startup' })
  h.emit('session/event', h.session, { type: 'user/message', data: h.userMessage('改完这个插件') })
  feedWorkToolResult(h, COWORK_QUOTA_TEXT, 'read-1', 'read')
  h.feedTurnError()
  await sleep(60)

  assert.equal(h.followups.length, 1)
  assert.match(h.followups[0].content[0].text, /【断点续跑 · 第 1\/3 次】/)
  assert.equal(h.readCheckpoint().status, 'resumed')
})
