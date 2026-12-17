// test/guard.test.mjs
// 卡死自愈插件的纯函数单元测试，独立运行：node --test test/guard.test.mjs
// 不依赖 DSH 运行时，只依赖 ../index.js 导出的 __internals。
//
// 实际契约（与 index.js 保持一致）：
//   fingerprintOf(args) -> string
//     规范化参数后序列化；key 顺序无关；超过 2000 字符截断。
//   decideRepeat({ timestamps, now, windowMs, limit }) -> { timestamps, count, deny }
//     timestamps 为毫秒时间戳数组；窗口外的丢弃，本次调用计入；
//     count > limit 时 deny（默认 limit=3，即同参数第 4 次拦截）。
//   decidePingPong({ sequence, cycles }) -> { deny, a?, b? }
//     sequence 为本轮调用序列；元素可以是工具名（字符串），也可以是 { sig, name }。
//     尾部 2*cycles 项严格 A,B 交替且 A!==B 时 deny；签名相同才算同一动作，
//     所以「ops_stat(A)→ops_remove(A)→ops_stat(B)…」这种逐文件清理不会被误判。

import test from 'node:test'
import assert from 'node:assert/strict'
import { __internals } from '../index.js'

const { fingerprintOf, decideRepeat, decidePingPong, normalizeConfig } = __internals

const WINDOW_MS = 10 * 60 * 1000
const LIMIT = 3
const T0 = 1_800_000_000_000

test('指纹：参数 key 顺序无关', () => {
  const a = fingerprintOf({ path: '/x', opts: { b: 2, a: 1 } })
  const b = fingerprintOf({ opts: { a: 1, b: 2 }, path: '/x' })
  assert.equal(a, b)
  assert.notEqual(fingerprintOf({ path: '/x' }), fingerprintOf({ path: '/y' }))
})

test('repeat：同参数第 1-3 次放行，第 4 次 deny', () => {
  let timestamps = []
  for (let n = 1; n <= LIMIT; n++) {
    const r = decideRepeat({ timestamps, now: T0 + n * 1000, windowMs: WINDOW_MS, limit: LIMIT })
    timestamps = r.timestamps
    assert.equal(r.deny, false, `第 ${n} 次不应 deny`)
  }
  const r4 = decideRepeat({ timestamps, now: T0 + (LIMIT + 1) * 1000, windowMs: WINDOW_MS, limit: LIMIT })
  assert.equal(r4.count, LIMIT + 1)
  assert.equal(r4.deny, true, '第 4 次应 deny')
})

test('repeat：窗口过期后计数重置', () => {
  const now = T0
  const stale = [1, 2, 3].map((i) => now - WINDOW_MS - 60_000 + i * 1000)
  const r = decideRepeat({ timestamps: stale, now, windowMs: WINDOW_MS, limit: LIMIT })
  assert.equal(r.count, 1, '过期记录不应计入，只剩本次调用')
  assert.equal(r.deny, false)
})

test('ping-pong：A,B 三循环判定；同工具连发不判定', () => {
  assert.equal(decidePingPong({ sequence: ['bash', 'read', 'bash', 'read', 'bash', 'read'], cycles: 3 }).deny, true)
  assert.equal(decidePingPong({ sequence: ['bash', 'bash', 'bash', 'bash', 'bash', 'bash'], cycles: 3 }).deny, false)
  assert.equal(decidePingPong({ sequence: ['bash', 'read', 'bash', 'read'], cycles: 3 }).deny, false)
})

test('ping-pong：同名工具但参数不同（逐文件清理）不判定', () => {
  const sequence = [
    { sig: 'stat-a', name: 'ops_stat' },
    { sig: 'remove-a', name: 'ops_remove' },
    { sig: 'stat-b', name: 'ops_stat' },
    { sig: 'remove-b', name: 'ops_remove' },
    { sig: 'stat-c', name: 'ops_stat' },
    { sig: 'remove-c', name: 'ops_remove' },
  ]
  assert.equal(decidePingPong({ sequence, cycles: 3 }).deny, false)
})

test('ping-pong：同签名 A,B 交替仍判定，并回传可读工具名', () => {
  const sequence = [
    { sig: 'stat-x', name: 'ops_stat' },
    { sig: 'remove-x', name: 'ops_remove' },
    { sig: 'stat-x', name: 'ops_stat' },
    { sig: 'remove-x', name: 'ops_remove' },
    { sig: 'stat-x', name: 'ops_stat' },
    { sig: 'remove-x', name: 'ops_remove' },
  ]
  const result = decidePingPong({ sequence, cycles: 3 })
  assert.equal(result.deny, true)
  assert.equal(result.a, 'ops_stat')
  assert.equal(result.b, 'ops_remove')
})

test('ping-pong：空/非法序列不抛错', () => {
  assert.equal(decidePingPong({ sequence: undefined, cycles: 3 }).deny, false)
  assert.equal(decidePingPong({ sequence: [], cycles: 3 }).deny, false)
})

test('指纹：超长参数截断后稳定且有界', () => {
  const big = 'x'.repeat(200_000)
  const f1 = fingerprintOf({ cmd: big })
  const f2 = fingerprintOf({ cmd: big })
  assert.equal(f1, f2)
  assert.ok(f1.length <= 2000, `指纹长度应有界，实际 ${f1.length}`)
})

test('exemptTools：只读观察工具默认豁免，可被配置覆盖', () => {
  assert.ok(__internals.DEFAULT_EXEMPT_TOOLS.includes('promptbridge_windows'))
  assert.ok(__internals.DEFAULT_EXEMPT_TOOLS.includes('ops_stat'))
  assert.ok(!__internals.DEFAULT_EXEMPT_TOOLS.includes('ops_bash'))

  const defaults = normalizeConfig({})
  assert.ok(defaults.exemptTools.includes('ops_glob'))

  const custom = normalizeConfig({ exemptTools: ['custom_tool', '  ops_stat  ', ''] })
  assert.deepEqual(custom.exemptTools, ['custom_tool', 'ops_stat'])
})
