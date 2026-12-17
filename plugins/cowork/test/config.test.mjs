import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { writeFile } from 'node:fs/promises'
import { loadConfig, normalizeConfig, deepMerge, DEFAULT_CONFIG } from '../lib/config.mjs'
import { withTempDir } from './helpers.mjs'

test('normalizeConfig 深合并并夹取数值', () => {
  const cfg = normalizeConfig({ limits: { concurrency: 99 }, weights: { zhBoost: { kimi: 0.3 } } })
  assert.equal(cfg.limits.concurrency, 8)
  assert.equal(cfg.weights.zhBoost.kimi, 0.3)
  assert.equal(cfg.weights.zhBoost.dsh, 0)
  assert.equal(cfg.sides.dsh.lane.type, 'openai')
})

test('normalizeConfig 非法 planner.mode 回落 auto', () => {
  const cfg = normalizeConfig({ planner: { mode: '乱写' } })
  assert.equal(cfg.planner.mode, 'auto')
})

test('normalizeConfig 路由默认值与夹取', () => {
  const cfg = normalizeConfig({ routing: { kimiPolicy: 'on', longContextChars: 12, circuitBreaker: { minOkRate: 9 } } })
  assert.equal(cfg.routing.kimiPolicy, 'always')
  assert.equal(cfg.routing.longContextChars, 500)
  assert.equal(cfg.routing.circuitBreaker.minOkRate, 1)
  assert.equal(cfg.routing.circuitBreaker.window, 6)
  assert.equal(normalizeConfig({}).routing.kimiPolicy, 'auto')
  assert.equal(normalizeConfig({}).routing.importance.highThreshold, 0.68)
  assert.equal(normalizeConfig({}).routing.dominance.minKimiShare, 0.45)
})

test('normalizeConfig 重要度阈值：低阈值不得高于高阈值', () => {
  const cfg = normalizeConfig({ routing: { importance: { highThreshold: 0.5, lowThreshold: 0.6 }, dominance: { minKimiShare: 9 } } })
  assert.equal(cfg.routing.importance.highThreshold, 0.5)
  assert.ok(cfg.routing.importance.lowThreshold <= 0.45)
  assert.equal(cfg.routing.dominance.minKimiShare, 1)
})

test('deepMerge 数组整体替换而不是拼接', () => {
  const merged = deepMerge({ a: [1, 2], b: { c: 1 } }, { a: [3], b: { d: 2 } })
  assert.deepEqual(merged.a, [3])
  assert.deepEqual(merged.b, { c: 1, d: 2 })
})

test('loadConfig 找不到文件时返回默认配置且 source=null', async () => {
  await withTempDir(async (dir) => {
    const cfg = await loadConfig({ cwd: dir })
    assert.equal(cfg.source, null)
    assert.equal(cfg.sides.kimi.lane.type, 'openai')
    assert.equal(cfg.warnings.length, 0)
    assert.equal(DEFAULT_CONFIG.limits.concurrency, 3)
  })
})

test('loadConfig 读取 cwd/cowork.config.json 并记录 source', async () => {
  await withTempDir(async (dir) => {
    await writeFile(path.join(dir, 'cowork.config.json'), JSON.stringify({ fusion: { capabilityInfluence: 0.5 } }), 'utf8')
    const cfg = await loadConfig({ cwd: dir })
    assert.ok(cfg.source && cfg.source.endsWith('cowork.config.json'))
    assert.equal(cfg.fusion.capabilityInfluence, 0.5)
    assert.equal(cfg.fusion.graftThreshold, DEFAULT_CONFIG.fusion.graftThreshold)
  })
})

test('loadConfig 坏 JSON 记 warning 并回落默认', async () => {
  await withTempDir(async (dir) => {
    await writeFile(path.join(dir, 'cowork.config.json'), '坏掉的 json 内容', 'utf8')
    const cfg = await loadConfig({ cwd: dir })
    assert.equal(cfg.source, null)
    assert.ok(cfg.warnings.length >= 1)
  })
})

test('loadConfig 支持 explicitPath 与 overrides', async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, 'custom.json')
    await writeFile(file, JSON.stringify({ output: { dir: 'out-a' } }), 'utf8')
    const cfg = await loadConfig({ cwd: dir, explicitPath: file, overrides: { output: { dir: 'out-b' } } })
    assert.equal(cfg.output.dir, 'out-b')
    assert.ok(cfg.source.endsWith('custom.json'))
  })
})
