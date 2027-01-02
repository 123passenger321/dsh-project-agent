import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, extractClaims, auditText, renderAudit, normalizeConfig, buildKnowledgeContext, PROMPT_TEXT, isFactTask, extractLogprobSamples, evaluateLogprobs, buildDriftReminder } from '../index.js'

test('extractClaims finds paths, numbers, commands and urls', () => {
  const text = '读取 `tools/workspace-knowledge.mjs` 第 42 行，90% 通过，见 https://example.com/a ，运行 `node tools/workspace-knowledge.mjs --check`。'
  const claims = extractClaims(text)
  const kinds = new Set(claims.map((c) => c.kind))
  for (const k of ['path', 'number', 'command', 'url']) assert.ok(kinds.has(k), k)
  assert.ok(claims.some((c) => c.kind === 'path' && c.value === 'tools/workspace-knowledge.mjs'))
  assert.ok(claims.some((c) => c.kind === 'command' && c.value.includes('node tools/workspace-knowledge.mjs --check')))
  assert.ok(claims.some((c) => c.kind === 'url' && c.value === 'https://example.com/a'))
  assert.ok(claims.some((c) => c.kind === 'number' && c.value === '90%'))
})

test('extractClaims ignores version numbers', () => {
  const claims = extractClaims('DSH 版本 0.4.0-rc.2 与 preset 0.1.5')
  assert.equal(claims.filter((c) => c.kind === 'number').length, 0)
})

test('auditText verifies claims present in evidence', () => {
  const r = auditText('文件 src/app.js 共 42 行，运行 node test.js 通过，90% 覆盖率，见 https://example.com/x', {
    evidence: [{ tool: 'pwsh', args: 'node test.js', text: 'src/app.js 42 lines\n90% coverage\nhttps://example.com/x' }],
  })
  assert.ok(r.total >= 4)
  assert.equal(r.unverifiedCount, 0)
  assert.equal(r.verified, r.total)
})

test('auditText flags claims not backed by evidence', () => {
  const r = auditText('读取 C:\\missing\\file.txt，共 123 个，见 https://nope.example/z', {
    evidence: [],
    cwd: os.tmpdir(),
  })
  assert.ok(r.unverifiedCount >= 2)
  const text = renderAudit(r)
  assert.ok(text.includes('未验证'))
  assert.ok(text.includes('https://nope.example/z'))
  assert.ok(text.includes('C:\\missing\\file.txt'))
})

test('auditText verifies existing workspace file path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-audit-'))
  try {
    fs.mkdirSync(path.join(dir, 'src'))
    fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'export const x = 1\n')
    const r = auditText('见 src/app.js', { cwd: dir, evidence: [] })
    assert.equal(r.unverifiedCount, 0)
    assert.equal(r.claims[0].status, 'verified')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('normalizeConfig keeps defaults and respects switches', () => {
  const c = normalizeConfig({})
  assert.equal(c.enabled, true)
  assert.equal(c.workspaceKnowledge, true)
  assert.equal(c.maxKnowledgeChars, 2400)
  assert.equal(c.driftGuard, true)
  assert.equal(c.driftWarnTurns, 5)
  assert.equal(c.autoAudit, true)
  const d = normalizeConfig({ enabled: false, workspaceKnowledge: false, maxKnowledgeChars: 600, promptOrder: 50 })
  assert.equal(d.enabled, false)
  assert.equal(d.workspaceKnowledge, false)
  assert.equal(d.maxKnowledgeChars, 600)
  assert.equal(d.promptOrder, 50)
  const clamped = normalizeConfig({ driftWarnTurns: 999, driftGuard: false, autoAudit: false })
  assert.equal(clamped.driftWarnTurns, 100)
  assert.equal(clamped.driftGuard, false)
  assert.equal(clamped.autoAudit, false)
})

test('PROMPT_TEXT and knowledge wrapper carry the key rules', () => {
  for (const k of ['未验证', 'ask_user_question', 'evidence_audit', 'logprobs', '防漂移']) assert.ok(PROMPT_TEXT.includes(k), k)
  const ctx = buildKnowledgeContext('# 知识包\n- `a.md`', 100)
  assert.ok(ctx.includes('工作区知识包'))
  assert.ok(ctx.includes('`a.md`'))
})

test('isFactTask separates factual/coding tasks from creative or small talk', () => {
  for (const s of ['核对一下这个文件的版本', 'check the build log', '帮我修复报错', '统计测试通过率']) assert.equal(isFactTask(s), true, s)
  for (const s of ['写一首关于秋天的诗', '你好', '讲个笑话', '给我起个名字', '']) assert.equal(isFactTask(s), false, s)
})

test('extractLogprobSamples reads only real logprob nodes', () => {
  const chunk = { id: 'c1', choices: [{ logprobs: { content: [{ token: '读取', logprob: -0.1 }, { token: '文件', logprob: -2.3 }] } }], text: '读取文件' }
  const samples = extractLogprobSamples(chunk)
  assert.equal(samples.length, 2)
  assert.deepEqual(samples.map((s) => s.token), ['读取', '文件'])
  assert.equal(extractLogprobSamples({ choices: [{ text: 'no logprobs here' }] }).length, 0)
  assert.equal(extractLogprobSamples({ content: [{ type: 'text', text: 'x' }] }).length, 0)
})

test('evaluateLogprobs handles missing, normal and low-confidence samples', () => {
  const none = evaluateLogprobs([])
  assert.equal(none.available, false)
  assert.equal(none.averageLogprob, null)
  const good = evaluateLogprobs(Array.from({ length: 25 }, () => ({ logprob: -0.2 })))
  assert.equal(good.available, true)
  assert.equal(good.flagged, false)
  const low = evaluateLogprobs(Array.from({ length: 25 }, (_, i) => ({ logprob: i < 10 ? -2.5 : -0.2 })))
  assert.equal(low.flagged, true)
  assert.equal(low.lowConfidenceCount, 10)
  const tiny = evaluateLogprobs([{ logprob: -3 }], { logprobMinTokens: 20 })
  assert.equal(tiny.flagged, false)
})

test('renderAudit reports logprobs honestly when present or absent', () => {
  const base = auditText('见 https://example.com/x', { evidence: [{ tool: 'pwsh', args: '', text: 'https://example.com/x' }] })
  assert.equal(renderAudit(base).includes('logprobs'), false)
  const missing = renderAudit(base, { logprobs: null })
  assert.ok(missing.includes('当前 provider 未返回'))
  const present = renderAudit(base, { logprobs: evaluateLogprobs(Array.from({ length: 25 }, () => ({ logprob: -0.5 }))) })
  assert.ok(present.includes('平均 -0.5'))
  assert.ok(present.includes('在阈值内'))
})

function makeFakeCtx(agent) {
  const handlers = {}
  const tools = []
  const contexts = []
  const ctx = {
    on(name, fn) { (handlers[name] ||= []).push(fn) },
    effect(fn) { fn() },
    inject(_deps, fn) { fn({ effect: (f) => f(), tools: { register: (t) => tools.push(t) } }) },
    get(name) { return name === 'agents' ? { currentInitiator: () => agent } : undefined },
    systemPrompt: { section() {}, context(entry) { contexts.push(entry) } },
  }
  return { ctx, handlers, tools, contexts }
}

test('apply lowers temperature only for factual tasks and keeps other fields', async () => {
  const agent = { id: 'fake-agent-1', session: { id: 'fake-agent-1' } }
  const { ctx, handlers } = makeFakeCtx(agent)
  apply(ctx, { includeInPrompt: false, workspaceKnowledge: false })
  const onEvent = handlers['session/event'][0]
  const onRequest = handlers['agent/request'][0]
  assert.equal(typeof onRequest, 'function')
  onEvent({ id: 'fake-agent-1' }, { type: 'user/message', data: { message: { content: [{ type: 'text', text: '核对一下这个文件的版本' }] } } })
  const seed = { provider: 'deepseek-account', model: 'deepseek-v3', reasoningEffort: 'high', maxTokens: 4096 }
  const out = await onRequest({ agent }, async () => seed)
  assert.equal(out.temperature, 0.2)
  assert.equal(out.provider, seed.provider)
  assert.equal(out.model, seed.model)
  assert.equal(out.reasoningEffort, seed.reasoningEffort)
  assert.equal(out.maxTokens, seed.maxTokens)
  onEvent({ id: 'fake-agent-1' }, { type: 'user/message', data: { message: { content: [{ type: 'text', text: '写一首关于秋天的诗' }] } } })
  const unchanged = await onRequest({ agent }, async () => seed)
  assert.deepEqual(unchanged, seed)
  onEvent({ id: 'fake-agent-1' }, { type: 'user/message', data: { message: { content: [{ type: 'text', text: '统计测试通过率' }] } } })
  const alreadyLow = await onRequest({ agent }, async () => ({ ...seed, temperature: 0.1 }))
  assert.equal(alreadyLow.temperature, 0.1)
})

test('apply collects logprobs when stream returns them and stays silent otherwise', async () => {
  const agent = { id: 'fake-agent-2', session: { id: 'fake-agent-2' } }
  const { ctx, handlers, tools } = makeFakeCtx(agent)
  apply(ctx, { includeInPrompt: false, workspaceKnowledge: false })
  const streamHook = handlers['llm/stream'][0]
  const audit = tools.find((t) => t.name === 'evidence_audit')
  assert.ok(audit)
  const plain = async function* () { yield { choices: [{ text: 'hi' }] } }
  for await (const _ of streamHook({}, plain)) { /* consume */ }
  const noLp = await audit.execute({ text: '见 https://example.com/x' }, { agent })
  assert.equal(noLp.logprobs, null)
  assert.ok(noLp.text.includes('当前 provider 未返回'))
  const withLp = async function* () { yield { choices: [{ logprobs: { content: Array.from({ length: 25 }, () => ({ token: 't', logprob: -0.3 })) } }] } }
  for await (const _ of streamHook({}, withLp)) { /* consume */ }
  const got = await audit.execute({ text: '见 https://example.com/x' }, { agent })
  assert.equal(got.logprobs.available, true)
  assert.equal(got.logprobs.count, 25)
  assert.ok(got.text.includes('logprobs：平均 -0.3'))
})

test('buildDriftReminder activates after turn threshold, compaction, or unverified audit', () => {
  assert.equal(buildDriftReminder({ turns: 2, compactions: 0 }, { driftWarnTurns: 5 }), '')
  const atTurn = buildDriftReminder({ turns: 5, compactions: 0 }, { driftWarnTurns: 5 })
  assert.ok(atTurn.includes('已进行 5 轮'))
  assert.ok(atTurn.includes('本轮尚未调用 evidence_audit'))
  assert.ok(atTurn.includes('历史助手消息'))
  const compacted = buildDriftReminder({ turns: 1, compactions: 1 }, { driftWarnTurns: 5 })
  assert.ok(compacted.includes('1 次上下文压缩/裁剪'))
  const previous = buildDriftReminder({
    turns: 3,
    compactions: 0,
    lastAudit: { turn: 2, total: 3, verified: 1, unverifiedCount: 2, unverified: [{ kind: 'path', value: 'x.txt' }, { kind: 'number', value: '42' }] },
  }, { driftWarnTurns: 5 })
  assert.equal(previous.includes('长对话防漂移'), false)
  assert.ok(previous.includes('上一轮回答自动审计（第 2 轮）发现 2 条'))
  assert.ok(previous.includes('[path] x.txt'))
  const current = buildDriftReminder({
    turns: 5,
    compactions: 0,
    lastAudit: { turn: 5, explicit: true, total: 2, verified: 2, unverifiedCount: 0, unverified: [] },
  }, { driftWarnTurns: 5 })
  assert.ok(current.includes('本轮已调用 evidence_audit'))
  const currentBad = buildDriftReminder({
    turns: 5,
    compactions: 0,
    lastAudit: { turn: 5, explicit: true, total: 3, verified: 2, unverifiedCount: 1, unverified: [{ kind: 'number', value: '9' }] },
  }, { driftWarnTurns: 5 })
  assert.ok(currentBad.includes('本轮 evidence_audit 发现 1 条未验证项'))
  assert.equal(currentBad.includes('尚未调用 evidence_audit'), false)
  const noGuard = buildDriftReminder({ turns: 1, lastAudit: { turn: 0, total: 1, verified: 0, unverifiedCount: 1, unverified: [{ kind: 'number', value: '9' }] } }, { driftGuard: false })
  assert.ok(noGuard.includes('上一轮回答自动审计'))
  assert.equal(buildDriftReminder({ turns: 99, lastAudit: { turn: 98, total: 0, verified: 0, unverifiedCount: 0, unverified: [] } }, { driftGuard: false, driftWarnTurns: 5 }), '')
})

test('apply injects drift reminder and auto-audits after many turns', async () => {
  const agent = { id: 'fake-agent-9', session: { id: 'fake-agent-9' } }
  const { ctx, handlers, tools, contexts } = makeFakeCtx(agent)
  apply(ctx, { includeInPrompt: false, workspaceKnowledge: false, temperatureControl: false, logprobsThreshold: false, driftGuard: true, driftWarnTurns: 3, autoAudit: true })
  const onEvent = handlers['session/event'][0]
  const drift = () => {
    const entry = contexts.find((c) => c.name === 'anti-hallucination:drift')
    return entry && typeof entry.text === 'function' ? entry.text({ scope: { id: 'fake-agent-9' } }) : ''
  }
  const user = (text, kind = 'user') => onEvent({ id: 'fake-agent-9' }, { type: 'user/message', data: { id: 'u', role: 'user', content: [{ type: 'text', text }], source: { kind } } })
  const assistant = (text) => onEvent({ id: 'fake-agent-9' }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })
  const endTurn = () => onEvent({ id: 'fake-agent-9' }, { type: 'turn/end', data: { turn: 1 } })
  user('第一轮'); assistant('ok'); endTurn()
  user('第二轮'); assistant('ok'); endTurn()
  assert.equal(drift(), '')
  user('第三轮')
  assert.ok(drift().includes('已进行 3 轮'))
  assert.ok(drift().includes('本轮尚未调用 evidence_audit'))
  const audit = tools.find((t) => t.name === 'evidence_audit')
  const got = await audit.execute({ text: '全部完成，没有路径或数字。' }, { agent })
  assert.equal(got.ok, true)
  assert.ok(drift().includes('本轮已调用 evidence_audit'))
  assistant('读取 C:/missing/drift-check-123.txt，共 98765 个。')
  endTurn()
  user('第四轮')
  const afterAuto = drift()
  assert.ok(afterAuto.includes('上一轮回答自动审计（第 3 轮）发现'))
  assert.ok(afterAuto.includes('C:/missing/drift-check-123.txt'))
  assert.ok(afterAuto.includes('尚未调用 evidence_audit'))
})

test('apply counts compaction and ignores runtime-context user messages', () => {
  const agent = { id: 'fake-agent-10', session: { id: 'fake-agent-10' } }
  const { ctx, handlers, contexts } = makeFakeCtx(agent)
  apply(ctx, { includeInPrompt: false, workspaceKnowledge: false, temperatureControl: false, logprobsThreshold: false, driftGuard: true, driftWarnTurns: 5, autoAudit: true })
  const onEvent = handlers['session/event'][0]
  const drift = () => {
    const entry = contexts.find((c) => c.name === 'anti-hallucination:drift')
    return entry && typeof entry.text === 'function' ? entry.text({ scope: { id: 'fake-agent-10' } }) : ''
  }
  const user = (text, kind = 'user') => onEvent({ id: 'fake-agent-10' }, { type: 'user/message', data: { id: 'u', role: 'user', content: [{ type: 'text', text }], source: { kind } } })
  for (let i = 0; i < 4; i++) user('q' + i)
  user('上下文快照', 'runtime-context')
  assert.equal(drift().includes('长对话防漂移'), false)
  onEvent({ id: 'fake-agent-10' }, { type: 'compaction/start', data: { compactionId: 'c1' } })
  onEvent({ id: 'fake-agent-10' }, { type: 'compaction/end', data: { compactionId: 'c1' } })
  const text = drift()
  assert.ok(text.includes('已进行 4 轮'))
  assert.ok(text.includes('1 次上下文压缩/裁剪'))
})

test('apply seeds turn and compaction counts when attached to an existing session', () => {
  const events = []
  for (let i = 0; i < 5; i++) {
    events.push({ seq: i * 2 + 1, type: 'user/message', data: { content: [{ type: 'text', text: 'q' + i }], source: { kind: 'user' } } })
    events.push({ seq: i * 2 + 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'a' + i }] } } })
  }
  events.push({ seq: 20, type: 'compaction/end', data: { compactionId: 'c1' } })
  const session = { id: 'seed-agent', header: {}, ownEvents: () => events }
  const agent = { id: 'seed-agent', session }
  const { ctx, handlers, contexts } = makeFakeCtx(agent)
  apply(ctx, { includeInPrompt: false, workspaceKnowledge: false, temperatureControl: false, logprobsThreshold: false, driftGuard: true, driftWarnTurns: 5, autoAudit: true })
  handlers['agent/created'][0]({ agent })
  const entry = contexts.find((c) => c.name === 'anti-hallucination:drift')
  const text = entry.text({ scope: { id: 'seed-agent' } })
  assert.ok(text.includes('已进行 5 轮'))
  assert.ok(text.includes('1 次上下文压缩/裁剪'))
})
