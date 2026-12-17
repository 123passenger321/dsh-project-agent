import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveCapability, sideWeights, explainWeights } from '../lib/weights.mjs'
import { mockConfig } from './helpers.mjs'

test('resolveCapability 取能力值，缺失回落 other 再回落 0.5', () => {
  const cfg = mockConfig()
  assert.equal(resolveCapability(cfg, 'dsh', 'coding'), 0.82)
  assert.equal(resolveCapability(cfg, 'dsh', '不存在的类型'), cfg.weights.capability.dsh.other)
  const broken = mockConfig()
  broken.weights.capability = {}
  assert.equal(resolveCapability(broken, 'kimi', 'coding'), 0.5)
})

test('长文通读与中文写作上 Kimi 更重，编码上 DSH 更重', () => {
  const cfg = mockConfig()
  const long = sideWeights(cfg, { kind: 'long_context', weight: 3, zhOutput: true })
  assert.ok(long.kimi > long.dsh)
  const coding = sideWeights(cfg, { kind: 'coding', weight: 3, zhOutput: false })
  assert.ok(coding.dsh > coding.kimi)
})

test('sideWeights 归一化后和为 1 且受 minWeight 约束', () => {
  const cfg = mockConfig()
  for (const kind of ['analysis', 'coding', 'writing', 'long_context', 'other']) {
    const w = sideWeights(cfg, { kind, weight: 2, zhOutput: false })
    assert.ok(Math.abs(w.dsh + w.kimi - 1) < 1e-9, kind + ' 权重和不为 1')
    assert.ok(w.dsh >= cfg.weights.minWeight - 1e-9)
    assert.ok(w.kimi >= cfg.weights.minWeight - 1e-9)
  }
})

test('中文产出加成提高 Kimi 份额', () => {
  const cfg = mockConfig()
  const zh = sideWeights(cfg, { kind: 'analysis', weight: 3, zhOutput: true })
  const en = sideWeights(cfg, { kind: 'analysis', weight: 3, zhOutput: false })
  assert.ok(zh.kimi > en.kimi)
})

test('explainWeights 给出可展示的解释字段', () => {
  const cfg = mockConfig()
  const e = explainWeights(cfg, { kind: 'writing', weight: 4, zhOutput: true })
  for (const side of ['dsh', 'kimi']) {
    assert.ok(typeof e[side].cap === 'number')
    assert.ok(typeof e[side].weight === 'number')
    assert.ok(typeof e[side].final === 'number')
  }
})
