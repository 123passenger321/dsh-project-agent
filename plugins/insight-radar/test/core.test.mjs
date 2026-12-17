import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  detectAlerts,
  ensureSession,
  extractSurface,
  learnFromMessages,
  mergeWeb,
  normalizeState,
  parseRss,
  publicSession,
} from '../lib/core.mjs'
import { __test } from '../index.js'

const NOW = Date.now()
const SURFACE = {
  events: [
    { seq: 1, type: 'user/message', time: NOW, data: { content: [{ type: 'text', text: '帮我把 DSH 插件入口加到右侧栏，任务开始后点一次启用。' }] } },
    { seq: 2, type: 'assistant/message', time: NOW + 1000, data: { message: { content: [{ type: 'text', text: '已经完成入口；DSH 插件现在支持 Bing 搜索，默认每 180 秒关注一次。' }] } } },
    { seq: 3, type: 'user/message', time: NOW + 2000, data: { content: [{ type: 'text', text: 'Current runtime context. 这一段是运行时注入，不是用户任务。' }] } },
  ],
}

function ctxWith(surface) {
  return {
    get(name) {
      if (name !== 'sessionQuery') return undefined
      return {
        async listSessions() {
          return [{ id: 'session-test', title: '测试任务', live: true, updatedAt: new Date(NOW).toISOString() }]
        },
        async readSurface(id) {
          assert.equal(id, 'session-test')
          return surface
        },
        async readTitleSnapshots() {
          return []
        },
      }
    },
    logger() {
      return { warn() {} }
    },
  }
}

async function post(store, ctx, payload) {
  const request = new Request('http://localhost/api/insight-radar', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const response = await __test.handleFetch(request, ctx, store)
  return { status: response.status, body: await response.json() }
}

test('extractSurface：只取 user/assistant 文本，跳过运行时注入', () => {
  const surface = extractSurface(SURFACE)
  assert.equal(surface.messages.length, 2)
  assert.equal(surface.userCount, 1)
  assert.equal(surface.maxSeq, 3)
  assert.equal(surface.messages[1].role, 'assistant')
})

test('learnFromMessages：从对话提炼卡片与主题', () => {
  const learned = learnFromMessages(extractSurface(SURFACE).messages, { maxCards: 6 })
  assert.ok(learned.cards.length >= 1)
  assert.ok(learned.topics.length >= 1)
  for (const card of learned.cards) {
    assert.ok(card.topic)
    assert.ok(card.statement)
    assert.equal(card.kind, 'self')
  }
})

test('parseRss：解析 CDATA、实体与链接', () => {
  const xml = '<rss><channel><item><title><![CDATA[DSH 插件 1.0]]></title><link>https://example.com/a</link><description><![CDATA[<b>hello</b> &amp; world]]></description><pubDate>Mon, 01 Dec 2026 00:00:00 GMT</pubDate></item></channel></rss>'
  const items = parseRss(xml, 5)
  assert.equal(items.length, 1)
  assert.equal(items[0].title, 'DSH 插件 1.0')
  assert.equal(items[0].url, 'https://example.com/a')
  assert.equal(items[0].snippet, 'hello & world')
})

test('mergeWeb：按 URL 去重并保留新增', () => {
  const state = normalizeState({ sessions: { s1: { armed: true } } })
  const session = state.sessions.s1
  const item = { id: 'w1', topic: 'DSH', title: 'a', url: 'https://x/a', snippet: '', fetchedAt: new Date().toISOString(), risk: false, riskWords: [] }
  assert.equal(mergeWeb(session, [item]).length, 1)
  assert.equal(mergeWeb(session, [item]).length, 0)
  assert.equal(session.web.length, 1)
})

test('detectAlerts：同一 URL 的风险/冲突只报一条', () => {
  const cards = [{ topic: 'DSH 插件', statement: 'DSH 插件 支持 新版接口', at: new Date().toISOString() }]
  const webItems = [{
    id: 'w2', topic: 'DSH 插件', title: 'DSH 插件 旧版接口已弃用', url: 'https://example.com/breaking',
    snippet: 'breaking change，请升级', fetchedAt: new Date().toISOString(), risk: true, riskWords: ['弃用', 'breaking change'],
  }]
  const alerts = detectAlerts({ cards, webItems, existing: [], sessionId: 's1' })
  assert.equal(alerts.length, 1)
  assert.ok(alerts.some((a) => a.kind === 'risk' && a.severity === 'high'))
  assert.ok(!alerts.some((a) => a.kind === 'conflict'))
  assert.ok(alerts.every((a) => a.evidence.includes('https://example.com/breaking')))
})

test('normalizeState / publicSession：启用态与未读计数可持久化', () => {
  const state = normalizeState({
    sessions: {
      s1: {
        armed: true,
        cards: [{ statement: 'DSH 右侧栏插件支持 180 秒刷新', topic: 'DSH 插件', at: new Date().toISOString() }],
        alerts: [{ title: 't', at: new Date().toISOString(), ack: false }],
      },
    },
  })
  const again = normalizeState(JSON.parse(JSON.stringify(state)))
  assert.equal(again.sessions.s1.armed, true)
  assert.equal(again.sessions.s1.cards.length, 1)
  const view = publicSession(again.sessions.s1)
  assert.equal(view.counts.cards, 1)
  assert.equal(view.counts.unread, 1)
})

test('API：启用 → 学习 → 联网 → 疑点 → 已读 → 停用 → 持久化', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'insight-radar-test-'))
  const oldHome = process.env.DSH_HOME
  const originalFetch = globalThis.fetch
  process.env.DSH_HOME = home
  try {
    const store = __test.createStore({ warn() {} })
    const ctx = ctxWith(SURFACE)
    const enabled = await post(store, ctx, { action: 'enable', sessionId: 'session-test' })
    assert.equal(enabled.status, 200)
    assert.equal(enabled.body.session.armed, true)
    assert.ok(enabled.body.session.counts.cards >= 1)

    await store.update((state) => {
      state.sessions['session-test'].cards.push({ id: 'manual-1', kind: 'self', topic: '手语识别', statement: '手语识别 支持 新版接口', evidence: 'test', confidence: 0.7, at: new Date().toISOString() })
    })

    globalThis.fetch = async function () {
      return new Response('<rss><channel><item><title><![CDATA[手语识别 旧模型已弃用，建议升级 RTMPose]]></title><link>https://example.com/breaking</link><description><![CDATA[手语识别 旧模型已弃用，breaking change，请升级；RTMPose 姿态估计更稳定。]]></description><pubDate>' + new Date().toUTCString() + '</pubDate></item></channel></rss>', { status: 200 })
    }
    const watch = await __test.watchWeb(ctx, store, 'session-test', { query: '手语识别' })
    assert.ok(watch.added >= 1)
    assert.ok(watch.alerts >= 1)
    assert.ok(watch.findingsAdded >= 1, 'watch should create auto findings')

    const getResponse = await __test.handleFetch(new Request('http://localhost/api/insight-radar?sessionId=session-test'), ctx, store)
    const got = await getResponse.json()
    assert.ok(got.session.counts.web >= 1)
    assert.ok(got.session.counts.unread >= 1)
    const unreadBefore = got.session.counts.unread
    const unread = got.session.alerts.find((a) => !a.ack)
    const acked = await post(store, ctx, { action: 'ack', sessionId: 'session-test', id: unread.id })
    assert.equal(acked.body.session.counts.unread, unreadBefore - 1)
    const ackedAll = await post(store, ctx, { action: 'ackAll', sessionId: 'session-test' })
    assert.equal(ackedAll.body.session.counts.unread, 0)

    const disabled = await post(store, ctx, { action: 'disable', sessionId: 'session-test' })
    assert.equal(disabled.body.session.armed, false)

    let rejected = false
    try {
      await __test.watchWeb(ctx, store, 'session-test', { query: 'x' })
    } catch {
      rejected = true
    }
    assert.equal(rejected, true)

    const store2 = __test.createStore({ warn() {} })
    const persisted = await store2.load()
    assert.equal(persisted.sessions['session-test'].armed, false)
    assert.ok(persisted.sessions['session-test'].web.length >= 1)
  } finally {
    globalThis.fetch = originalFetch
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

test('API：查询未启用会话时不会回退到其它已启用会话', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'insight-radar-binding-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const store = __test.createStore({ warn() {} })
    const ctx = ctxWith(SURFACE)
    await store.update((state) => {
      const armed = ensureSession(state, 'armed-1', { title: '已启用任务' })
      armed.armed = true
      armed.cards.push({ id: 'card-armed', kind: 'self', topic: '手语识别', statement: '手语识别准确率 92%', evidence: 'test', at: new Date().toISOString() })
      ensureSession(state, 'other-2', { title: '别的任务' })
    })
    const res = await __test.handleFetch(new Request('http://localhost/api/insight-radar?sessionId=other-2'), ctx, store)
    const body = await res.json()
    assert.equal(res.status, 200)
    assert.equal(body.sessionId, 'other-2')
    assert.equal(body.session.id, 'other-2')
    assert.equal(body.session.armed, false)
    assert.notEqual(body.session.id, 'armed-1')
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})

test('API：会话没有用户任务消息时拒绝启用', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'insight-radar-empty-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const store = __test.createStore({ warn() {} })
    const ctx = ctxWith({ events: [{ seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '你好' }] } } }] })
    const res = await post(store, ctx, { action: 'enable', sessionId: 'session-test' })
    assert.equal(res.status, 400)
    assert.match(res.body.error, /还没有开始/)
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})
test('API：专项查询输入算法名直接返回简介', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'insight-radar-query-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const store = __test.createStore({ warn() {} })
    const ctx = ctxWith(SURFACE)
    const result = await post(store, ctx, { action: 'query', sessionId: 'session-test', query: 'DQN' })
    assert.equal(result.status, 200)
    assert.equal(result.body.result.kind, 'topic')
    assert.ok(result.body.result.keyPoints.length >= 1)
    assert.ok(/DQN/.test(result.body.result.title))
    assert.ok(result.body.finding && result.body.finding.id, 'query should persist a finding')
    const listed = await post(store, ctx, { action: 'findings', sessionId: 'session-test' })
    assert.equal(listed.status, 200)
    assert.equal(listed.body.session.counts.findings, 1)
    const findingId = result.body.finding.id
    const feedback = await post(store, ctx, { action: 'feedback', sessionId: 'session-test', target: 'finding', id: findingId, value: 'adopted' })
    assert.equal(feedback.status, 200)
    assert.equal(feedback.body.session.findings.find((item) => item.id === findingId).status, 'adopted')
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await rm(home, { recursive: true, force: true })
  }
})