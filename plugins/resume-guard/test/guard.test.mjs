import test from 'node:test'
import assert from 'node:assert/strict'
import {
  __internals,
  classifyTurnEnd,
  normalizeConfig,
  isFatalFailure,
  decideResume,
  buildResumeText,
  detectBlocker,
  buildBlockedText,
  buildReport,
} from '../index.js'

const cfg = normalizeConfig({ firstDelayMs: 1000, backoffFactor: 3, maxDelayMs: 8000 })

function freshState(overrides = {}) {
  return {
    gaveUp: false,
    chainCount: 0,
    resumeTimes: [],
    ...overrides,
  }
}

test('classifyTurnEnd: 正常完成不续跑', () => {
  const v = classifyTurnEnd({ kind: 'completed' })
  assert.equal(v.abnormal, false)
  assert.equal(v.resumable, false)
})

test('classifyTurnEnd: 模型错误、截断、中断都可续跑', () => {
  assert.equal(classifyTurnEnd({ kind: 'error', error: { message: 'boom' } }).resumable, true)
  assert.equal(classifyTurnEnd({ kind: 'max-tokens' }).resumable, true)
  assert.equal(classifyTurnEnd({ kind: 'interrupted' }).resumable, true)
})

test('classifyTurnEnd: 用户主动停止 / 被策略阻断不自动续跑', () => {
  assert.equal(classifyTurnEnd({ kind: 'aborted', reason: { kind: 'user' } }).resumable, false)
  assert.equal(classifyTurnEnd({ kind: 'blocked' }).resumable, false)
})

test('classifyTurnEnd: 普通 hook 中止可恢复，卡死守卫的收尾不恢复', () => {
  const runner = classifyTurnEnd({ kind: 'aborted', reason: { kind: 'hook', reason: 'tool call aborted' } })
  assert.equal(runner.resumable, true)
  assert.equal(runner.abnormal, true)

  const guard = classifyTurnEnd({
    kind: 'aborted',
    reason: { kind: 'hook', reason: '本轮已连续 2 次命中重复拦截仍不改正，dsh-stuck-guard 自动结束本轮。' },
  })
  assert.equal(guard.resumable, false)
  assert.equal(guard.label, '被卡死守卫结束本轮')
})

test('classifyTurnEnd: error 带出可读原因', () => {
  const v = classifyTurnEnd({ kind: 'error', error: { message: '模型超时', code: 'timeout', status: 504 } })
  assert.equal(v.label, '模型请求失败')
  assert.equal(v.failure.message, '模型超时')
  assert.equal(v.failure.status, 504)
})

test('isFatalFailure: 鉴权/余额/模型不存在是致命错误', () => {
  assert.equal(isFatalFailure({ status: 401 }), true)
  assert.equal(isFatalFailure({ status: 403, message: 'forbidden' }), true)
  assert.equal(isFatalFailure({ code: 'invalid_api_key' }), true)
  assert.equal(isFatalFailure({ message: '账户余额不足' }), true)
  assert.equal(isFatalFailure({ message: 'model not found' }), true)
})

test('isFatalFailure: 超时/限流/5xx 仍可重试', () => {
  assert.equal(isFatalFailure({ status: 429, message: 'rate limited' }), false)
  assert.equal(isFatalFailure({ status: 503, message: 'overloaded' }), false)
  assert.equal(isFatalFailure({ code: 'timeout', message: '请求超时' }), false)
  assert.equal(isFatalFailure(undefined), false)
})

test('isFatalFailure: 额度用尽（Kimi/DeepSeek 文案）也算致命', () => {
  assert.equal(
    isFatalFailure({
      message: "Kimi 本轮生成失败：You've reached your usage limit for this billing cycle. Error details: resource_exhausted: insufficient balance",
    }),
    true,
  )
  assert.equal(isFatalFailure({ code: 'resource_exhausted', message: 'quota' }), true)
})

test('decideResume: 递增延迟并封顶', () => {
  assert.deepEqual(decideResume(freshState(), cfg, 0), { action: 'resume', attempt: 1, delay: 1000 })
  assert.deepEqual(decideResume(freshState({ chainCount: 1 }), cfg, 0), { action: 'resume', attempt: 2, delay: 3000 })
  const high = decideResume(freshState({ chainCount: 2 }), cfg, 0)
  assert.equal(high.action, 'resume')
  assert.equal(high.delay, 8000)
})

test('decideResume: 达到次数上限就放弃', () => {
  const decision = decideResume(freshState({ chainCount: 3 }), cfg, 0)
  assert.equal(decision.action, 'giveup')
  assert.equal(decision.reason, 'cap')
})

test('decideResume: 每小时上限', () => {
  const now = 10 * 3600_000
  const state = freshState({ resumeTimes: Array.from({ length: 8 }, (_, i) => now - i * 1000) })
  const decision = decideResume(state, cfg, now)
  assert.equal(decision.action, 'giveup')
  assert.equal(decision.reason, 'hourly-cap')
})

test('decideResume: 已经放弃后不再自动续跑', () => {
  assert.equal(decideResume(freshState({ gaveUp: true }), cfg, 0).action, 'skip')
  assert.equal(decideResume(freshState(), normalizeConfig({ autoResume: false }), 0).action, 'skip')
})

test('decideResume: 有未解决阻塞时跳过（不重复续跑）', () => {
  const decision = decideResume(freshState({ blocker: { kind: 'cowork-quota' } }), cfg, 0)
  assert.equal(decision.action, 'skip')
  assert.equal(decision.reason, 'blocked')
})

test('normalizeConfig: 非法值回落到默认并夹紧', () => {
  const c = normalizeConfig({ maxAutoResume: -5, firstDelayMs: 'abc', backoffFactor: 999 })
  assert.equal(c.maxAutoResume, 0)
  assert.equal(c.firstDelayMs, 5000)
  assert.equal(c.backoffFactor, 20)
  assert.equal(c.enabled, true)
})

test('buildResumeText: 带次数、原因、文件、待办与继续要求', () => {
  const text = buildResumeText(
    {
      cause: { label: '模型请求失败', message: '连接超时', at: Date.now() },
      objective: { user: '优化 github 下载器', goal: '让插件留下工作痕迹' },
      progress: {
        toolCalls: 21,
        files: ['github_downloader/README.md', 'github_downloader/bundle/client.js'],
        todos: [
          { content: '补 README', status: 'completed' },
          { content: '写测试', status: 'pending' },
        ],
      },
    },
    1,
    3,
  )
  assert.match(text, /断点续跑 · 第 1\/3 次/)
  assert.match(text, /连接超时/)
  assert.match(text, /github_downloader\/README\.md/)
  assert.match(text, /\[pending\] 写测试/)
  assert.match(text, /不要重做已完成的步骤/)
})

test('buildReport: 包含目标、进度、恢复方式和原始 JSON', () => {
  const report = buildReport({
    version: 1,
    sessionId: 'session-abc',
    updatedAt: new Date().toISOString(),
    status: 'gave_up',
    cause: { label: '模型请求失败', message: 'upstream 500', at: Date.now() },
    objective: { user: '修好训练平台', goal: '修复 bug' },
    progress: { toolCalls: 30, files: ['train_studio/server.py'], todos: [{ content: '跑测试', status: 'pending' }], lastAssistant: '正在修复…' },
    resume: { attempts: 3, max: 3 },
  })
  assert.match(report, /# 中断断点报告/)
  assert.match(report, /修好训练平台/)
  assert.match(report, /train_studio\/server\.py/)
  assert.match(report, /\/resume-guard/)
  assert.match(report, /"sessionId": "session-abc"/)
})

test('detectBlocker: 识别 cowork 另一端额度用尽', () => {
  const blocker = detectBlocker([
    {
      kind: 'tool',
      name: 'run_code',
      text: '{"verdict":"kimi-absent","reason":"Kimi 本轮生成失败：You\'ve reached your usage limit for this billing cycle. Error details: resource_exhausted: insufficient balance"}',
      at: 123,
    },
  ])
  assert.ok(blocker)
  assert.equal(blocker.kind, 'cowork-quota')
  assert.match(blocker.label, /Kimi/)
  assert.match(blocker.evidence, /usage limit|insufficient balance/)
  assert.equal(blocker.at, 123)
  assert.ok(blocker.options.length >= 3)
})

test('detectBlocker: 普通超时/报错不当作阻塞', () => {
  assert.equal(detectBlocker([{ kind: 'tool', name: 'pwsh', text: 'Error: request timeout 500', at: 1 }]), null)
  assert.equal(detectBlocker([{ kind: 'tool', name: 'pwsh', text: '余额不足', at: 1 }]), null)
  assert.equal(detectBlocker([]), null)
  assert.equal(detectBlocker(undefined), null)
})

test('detectBlocker: 读文件读到的示例文案不误报', () => {
  const blocker = detectBlocker([
    { kind: 'tool', name: 'read', text: "Kimi usage limit insufficient balance 示例", at: 1 },
  ])
  assert.equal(blocker, null)
})

test('detectBlocker: Kimi 本机控制端点不可用也算阻塞', () => {
  const blocker = detectBlocker([
    { kind: 'tool', name: 'cowork_run', text: 'Kimi Work 尚未发布本机控制端点；请确认客户端正在运行且 control 已启用', at: 2 },
  ])
  assert.ok(blocker)
  assert.equal(blocker.kind, 'cowork-unavailable')
})

test('buildBlockedText: 指出问题并要求询问下一步，而不是继续重试', () => {
  const text = buildBlockedText({
    blocker: {
      kind: 'cowork-quota',
      label: 'Cowork 另一端（Kimi）额度/余额已用尽',
      detail: 'usage limit for this billing cycle',
      evidence: 'Kimi 本轮生成失败：insufficient balance',
      options: ['A. 仅用 DSH 单侧继续', 'B. 充值后重试', 'C. 先暂停'],
    },
    objective: { user: '让 Kimi 审查代码' },
    progress: { todos: [{ content: '审查', status: 'pending' }] },
    resume: { attempts: 0, max: 3 },
  })
  assert.match(text, /断点续跑已暂停/)
  assert.match(text, /Kimi/)
  assert.match(text, /ask_user_question/)
  assert.match(text, /仅用 DSH 单侧继续/)
  assert.match(text, /不要重复调用/)
  assert.doesNotMatch(text, /【断点续跑 · 第/)
})

test('buildReport: 阻塞信息与下一步选项写入报告', () => {
  const report = buildReport({
    version: 1,
    sessionId: 'session-blocked',
    updatedAt: new Date().toISOString(),
    status: 'blocked',
    cause: { label: '模型请求失败', message: 'boom', at: Date.now() },
    blocker: {
      kind: 'cowork-quota',
      label: 'Cowork 另一端（Kimi）额度/余额已用尽',
      detail: 'usage limit',
      evidence: 'insufficient balance',
      options: ['A. 仅用 DSH 单侧继续完成本次任务', 'B. 更换 Kimi 账号 / 充值后重试'],
    },
    objective: { user: '审查代码' },
    progress: { toolCalls: 3, files: [], todos: [], lastAssistant: '' },
    resume: { attempts: 0, max: 3 },
  })
  assert.match(report, /检测到的阻塞/)
  assert.match(report, /需要你决定下一步/)
  assert.match(report, /仅用 DSH 单侧继续/)
  assert.match(report, /insufficient balance/)
})

test('__internals 暴露纯函数，且 classify 对未知原因安全', () => {
  assert.equal(typeof __internals.decideResume, 'function')
  assert.equal(classifyTurnEnd(undefined).kind, 'unknown')
  assert.equal(classifyTurnEnd({ kind: 'something-new' }).resumable, false)
})
