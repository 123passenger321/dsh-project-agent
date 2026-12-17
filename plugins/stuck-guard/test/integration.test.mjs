import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'

// 直接驱动 tools/pre-execute 的接线测试：
// 1) 同参数重复仍要拦截；
// 2) 同名工具 + 不同参数（逐文件 stat→remove）不能被误判成乒乓空转；
// 3) 同签名 A,B 交替仍要拦截。

function makeHarness() {
  const handlers = new Map()
  const cleanups = []
  const ctx = {
    logger: () => ({ warn() {}, info() {} }),
    systemPrompt: { section: () => () => {} },
    effect(fn) {
      const disposable = fn()
      if (typeof disposable === 'function') cleanups.push(disposable)
      return typeof disposable === 'function' ? disposable : () => {}
    },
    on(name, listener) {
      const list = handlers.get(name) || []
      list.push(listener)
      handlers.set(name, list)
      return () => {}
    },
  }
  apply(ctx, { includeInPrompt: false, pollSeconds: 600, stallCancelMinutes: 0, stallMinutes: 999 })

  const agent = { id: 'sess-guard-1' }
  const session = { id: 'sess-guard-1' }
  const emit = (name, ...args) => {
    for (const listener of handlers.get(name) || []) listener(...args)
  }
  emit('agent/created', { agent })
  emit('session/event', session, { type: 'turn/start' })

  const pre = async (name, args) => {
    const exec = { agent, name, arguments: args }
    return handlers.get('tools/pre-execute')[0](exec, async () => ({ kind: 'allow' }))
  }

  return {
    pre,
    dispose() {
      for (const cleanup of cleanups) cleanup()
    },
  }
}

test('同参数重复第 4 次仍被拦截', async () => {
  const h = makeHarness()
  const results = []
  for (let i = 0; i < 4; i += 1) results.push(await h.pre('ops_bash', { command: 'echo hi' }))
  h.dispose()

  assert.equal(results[0].kind, 'allow')
  assert.equal(results[1].kind, 'allow')
  assert.equal(results[2].kind, 'allow')
  assert.equal(results[3].kind, 'deny')
  assert.equal(results[3].info.code, 'STUCK_REPEAT')
})

test('只读观察工具（promptbridge_windows）同参数轮询不被重复拦截', async () => {
  const h = makeHarness()
  const results = []
  for (let i = 0; i < 6; i += 1) results.push(await h.pre('promptbridge_windows', {}))
  h.dispose()

  assert.deepEqual(results.map((result) => result.kind), ['allow', 'allow', 'allow', 'allow', 'allow', 'allow'])
})

test('逐文件 stat→remove（参数不同）不再被误判为空转', async () => {
  const h = makeHarness()
  const files = ['A_header.png', 'B_conclusion.png', 'C_table.png']
  const results = []
  for (const file of files) {
    results.push(await h.pre('ops_stat', { path: file }))
    results.push(await h.pre('ops_remove', { path: file }))
  }
  h.dispose()

  assert.deepEqual(
    results.map((result) => result.kind),
    ['allow', 'allow', 'allow', 'allow', 'allow', 'allow'],
  )
})

test('同签名 A,B 交替到第 3 个循环仍被拦截', async () => {
  const h = makeHarness()
  const results = []
  for (let i = 0; i < 3; i += 1) {
    results.push(await h.pre('ops_bash', { command: 'echo same' }))
    results.push(await h.pre('ops_remove', { path: 'same.png' }))
  }
  h.dispose()

  assert.equal(results[4].kind, 'allow')
  assert.equal(results[5].kind, 'deny')
  assert.equal(results[5].info.code, 'STUCK_PINGPONG')
})
