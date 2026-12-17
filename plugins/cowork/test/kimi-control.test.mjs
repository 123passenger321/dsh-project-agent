import test from 'node:test'
import assert from 'node:assert/strict'
import { createKimiControlLane, extractKimiMessageText } from '../lib/lanes/kimi-control.mjs'
import { createLane } from '../lib/lanes/index.mjs'

const FEATURES = [
  'conversations.create', 'conversations.send', 'conversations.cancel', 'conversations.getMessages',
  'conversations.message.complete', 'conversations.message.error', 'conversations.message.cancelled',
]

function assistantMessage(text, turnId = 'turn-1') {
  return {
    id: 'message-1', role: 'assistant', turnId,
    parts: [
      { kind: 'thinking', text: '不应进入正文的思考' },
      { kind: 'text', text },
    ],
  }
}

test('kimi-control 消息提取只保留可见正文', () => {
  assert.equal(extractKimiMessageText(assistantMessage('本轮答案')), '本轮答案')
  assert.equal(extractKimiMessageText({ role: 'assistant', parts: [{ kind: 'thinking', text: 'x' }] }), '')
})

test('kimi-control available 检查 control.v1 必需能力', async () => {
  const lane = createKimiControlLane({ type: 'kimi-control', endpoint: { url: 'ws://127.0.0.1:1/control', token: 'x' } }, {
    connect: async () => ({
      request: async (method) => method === 'capabilities.get' ? { features: FEATURES } : {},
      close() {},
    }),
  })
  const result = await lane.available()
  assert.equal(result.ok, true, result.detail)
  assert.match(result.detail, /无 OCR/)
})

test('kimi-control available 缺能力时如实不可用', async () => {
  const lane = createKimiControlLane({ type: 'kimi-control', endpoint: { url: 'ws://127.0.0.1:1/control', token: 'x' } }, {
    connect: async () => ({ request: async () => ({ features: ['conversations.send'] }), close() {} }),
  })
  const result = await lane.available()
  assert.equal(result.ok, false)
  assert.match(result.detail, /conversations.create/)
})

test('kimi-control 独立会话 + turnId，且在 send 响应前到达的 complete 也不丢', async () => {
  let notify
  let createParams
  let sendParams
  const lane = createKimiControlLane({ type: 'kimi-control', endpoint: { url: 'ws://127.0.0.1:1/control', token: 'x' } }, {
    connect: async (_endpoint, options) => {
      notify = options.onNotification
      return {
        request: async (method, params) => {
          if (method === 'conversations.create') {
            createParams = params
            return { conversation: { conversationKey: 'session-1:conversation:conv-1' } }
          }
          if (method === 'conversations.send') {
            sendParams = params
            notify({ method: 'conversations.message.complete', params: {
              conversationKey: 'other', turnId: 'turn-1', message: assistantMessage('历史消息'),
            } })
            notify({ method: 'conversations.message.complete', params: {
              conversationKey: params.conversationKey, turnId: 'turn-1', message: assistantMessage('本轮真实回答'),
            } })
            return { accepted: true, turnId: 'turn-1' }
          }
          throw new Error('unexpected ' + method)
        },
        close() {},
      }
    },
  })
  const reply = await lane.complete({ system: '中文写作', prompt: '写一个句子' })
  assert.equal(reply.text, '本轮真实回答')
  assert.equal(reply.turnId, 'turn-1')
  assert.equal(reply.transport, 'control.v1')
  assert.equal(createParams.activate, false)
  assert.equal(createParams.origin, 'client')
  assert.match(createParams.clientInstructions, /COWORK-TOOLS/)
  assert.match(createParams.clientInstructions, /由 DSH 侧替你执行/)
  assert.match(createParams.clientInstructions, /中文写作/)
  assert.equal(sendParams.permissionMode, 'manual')
  assert.match(sendParams.text, /^【COWORK-/)
})

test('kimi-control 收到本轮 error 时失败，不回退历史文本', async () => {
  let notify
  const lane = createKimiControlLane({ type: 'kimi-control', endpoint: { url: 'ws://127.0.0.1:1/control', token: 'x' }, timeoutMs: 1000 }, {
    connect: async (_endpoint, options) => {
      notify = options.onNotification
      return {
        request: async (method, params) => {
          if (method === 'conversations.create') return { conversation: { conversationKey: 's:conversation:c' } }
          if (method === 'conversations.send') {
            setImmediate(() => notify({ method: 'conversations.message.error', params: {
              conversationKey: params.conversationKey, turnId: 'turn-e', error: { message: '模型不可用' },
            } }))
            return { accepted: true, turnId: 'turn-e' }
          }
          return {}
        },
        close() {},
      }
    },
  })
  await assert.rejects(() => lane.complete({ prompt: '测试' }), /模型不可用/)
})

test('kimi-control 已注册为真实车道类型', () => {
  const lane = createLane({ type: 'kimi-control', endpoint: { url: 'ws://127.0.0.1:1/control', token: 'x' } })
  assert.equal(lane.kind, 'kimi-control')
})
