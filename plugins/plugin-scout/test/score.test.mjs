/**
 * score.mjs 测试：评分各维度、惩罚、verdict、isHuge、排序。
 * 离线：不联网，只喂 Inspection / Need 构造器。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { rankScored, scoreInspection, verdictOf, WEIGHTS } from '../lib/score.mjs'
import { makeInspection, makeNeed, makePackageJson } from './helpers.mjs'

const NOW = Date.parse('2026-11-08T00:00:00.000Z')

test('scoreInspection：默认 bundle 的五维评分与 verdict', () => {
  const score = scoreInspection(makeInspection(), makeNeed(), { now: NOW })

  assert.equal(score.ok, true)
  assert.equal(score.id, 'index:@test/dsh-project-memory')
  assert.equal(score.relevance, 35) // memory 命中
  assert.equal(score.capability, 14) // 1 个新增工具(12) + 2 个关键词命中
  assert.equal(score.quality, 5) // license 2 + dsh.bundle 工具 3
  assert.equal(score.compatibility, 10)
  assert.equal(score.docs, 2) // 描述 31 字符
  assert.equal(score.penalty, 0)
  assert.equal(score.total, 66)
  assert.equal(score.verdict, 'useful')
  assert.equal(score.isHuge, false)
  assert.deepEqual(score.deltaTools, ['@test/dsh-project-memory'])
  assert.deepEqual(score.risks, [])
  assert.ok(score.reasons.length >= 3)
  assert.ok(score.reasons.every((reason) => typeof reason.text === 'string' && reason.text !== ''))
  // 总分 = 五维之和 - penalty。
  assert.equal(
    score.total,
    score.relevance + score.capability + score.quality + score.compatibility + score.docs - score.penalty,
  )
})

test('scoreInspection：高分候选判定为 huge', () => {
  const declaredTools = ['@test/dsh-memory/tools', '@test/dsh-memory/agent', '@test/dsh-memory/cli']
  const inspection = makeInspection({
    id: 'github:alice/dsh-memory',
    fullName: 'alice/dsh-memory',
    pkg: makePackageJson({
      name: '@test/dsh-memory',
      description: 'x'.repeat(90),
      license: 'MIT',
    }),
    tools: declaredTools.map((name, index) => ({ id: `tool-${index}`, name, module: name })),
    declaredTools,
    stars: 120000,
    updatedAt: '2026-11-01T00:00:00.000Z',
    homepage: 'https://github.com/alice/dsh-memory',
    keywords: ['memory'],
    category: 'memory',
    compatibility: { ok: true },
  })
  const score = scoreInspection(inspection, makeNeed(), { now: NOW, config: { minBoostScore: 80 } })

  assert.equal(score.total, 100)
  assert.equal(score.quality, 20) // stars 8 + 7 天内更新 5 + license 2 + 主页 2 + 工具 3 = 20
  assert.equal(score.docs, 10) // 长描述 6 + keywords 2 + category 2
  assert.equal(score.capability, 25)
  assert.equal(score.isHuge, true)
  assert.equal(score.verdict, 'huge')
})

test('scoreInspection：quality 的 stars/更新时间映射', () => {
  const inspection = makeInspection({
    stars: 50,
    updatedAt: '2025-09-01T00:00:00.000Z', // 距 2026-11-08 超过 365 天
    pkg: makePackageJson({ description: 'Project memory plugin for dsh.' }), // 无 license
  })
  const score = scoreInspection(inspection, makeNeed(), { now: NOW })
  // stars 50 → round(log10(50)/5*8)=3；更新时间 0；license MIT 2；主页 0；工具 3。
  assert.equal(score.quality, 8)
  assert.equal(score.reasons.find((reason) => reason.code === 'quality').weight, 8)
})

test('scoreInspection：注册表已包含全部工具 → deltaTools 为空、capability=0', () => {
  const inspection = makeInspection()
  const score = scoreInspection(inspection, makeNeed(), {
    now: NOW,
    registeredToolNames: ['@test/dsh-project-memory'],
  })
  assert.deepEqual(score.deltaTools, [])
  assert.equal(score.capability, 0)
  assert.equal(score.isHuge, false)
  assert.equal(score.total, 52)
  assert.equal(score.verdict, 'marginal')
})

test('scoreInspection：risk 级安全扫描触发惩罚并判 reject', () => {
  const inspection = makeInspection({
    security: {
      level: 'risk',
      flags: [
        { code: 'install-scripts', severity: 'risk', text: '声明了 preinstall 安装脚本' },
        { code: 'install-scripts', severity: 'risk', text: '声明了 postinstall 安装脚本' },
        { code: 'child-process', severity: 'warn', text: '调用子进程' },
      ],
    },
  })
  const score = scoreInspection(inspection, makeNeed(), { now: NOW })

  assert.equal(score.penalty, 40) // risk 30 + 2 个 risk 旗 *5
  assert.equal(score.isHuge, false)
  assert.equal(score.verdict, 'reject')
  assert.ok(score.risks.some((risk) => risk.includes('安装脚本')))
  assert.ok(score.reasons.some((reason) => reason.code === 'penalty'))
  // 惩罚不超过上限。
  const capped = scoreInspection(
    makeInspection({
      security: {
        level: 'risk',
        flags: ['a', 'b', 'c', 'd'].map((code) => ({ code, severity: 'risk', text: `risk ${code}` })),
      },
    }),
    makeNeed(),
  )
  assert.equal(capped.penalty, WEIGHTS.maxPenalty)
})

test('scoreInspection：warn 级扣分、兼容性失败进入 risks', () => {
  const warn = scoreInspection(
    makeInspection({
      security: { level: 'warn', flags: [{ code: 'child-process', severity: 'warn', text: '调用子进程' }] },
    }),
    makeNeed(),
    { now: NOW },
  )
  assert.equal(warn.penalty, 12)
  assert.equal(warn.verdict, 'marginal')
  assert.ok(warn.risks.some((risk) => risk.includes('子进程')))

  const incompatible = scoreInspection(
    makeInspection({ compatibility: { ok: false, reason: '需要 dsh >=0.9.0，当前运行时 0.3.0' } }),
    makeNeed(),
    { now: NOW },
  )
  assert.equal(incompatible.compatibility, 0)
  assert.ok(incompatible.risks.some((risk) => risk.includes('需要 dsh >=0.9.0')))
  assert.equal(incompatible.total, 56)
})

test('scoreInspection：options.runtimeVersion 可补齐未知兼容性', () => {
  const inspection = makeInspection({
    pkg: makePackageJson({ engines: { dsh: '>=0.2.0' } }),
    compatibility: null,
  })
  const ok = scoreInspection(inspection, makeNeed(), { runtimeVersion: '0.3.0', now: NOW })
  assert.equal(ok.compatibility, 10)

  const bad = scoreInspection(inspection, makeNeed(), { runtimeVersion: '0.1.0', now: NOW })
  assert.equal(bad.compatibility, 0)
  assert.ok(bad.risks.some((risk) => risk.includes('需要 dsh')))
})

test('scoreInspection：isBundle=false 或体检失败 → 直接 reject(total=0)', () => {
  const notBundle = scoreInspection(makeInspection({ isBundle: false }), makeNeed(), { now: NOW })
  assert.equal(notBundle.total, 0)
  assert.equal(notBundle.verdict, 'reject')
  assert.equal(notBundle.isHuge, false)
  assert.ok(notBundle.risks.some((risk) => risk.includes('dsh.bundle')))

  const failed = scoreInspection(
    makeInspection({ ok: false, error: { code: 'not-bundle', message: '不是 bundle' } }),
    makeNeed(),
    { now: NOW },
  )
  assert.equal(failed.total, 0)
  assert.equal(failed.verdict, 'reject')
  assert.ok(failed.risks.some((risk) => risk.includes('不是 bundle')))
})

test('scoreInspection：短描述 + 无 keywords 时 docs 降级；config.minBoostScore 可调', () => {
  const sparse = makeInspection({ pkg: makePackageJson({ description: 'tiny' }) })
  const score = scoreInspection(sparse, makeNeed(), { now: NOW })
  assert.equal(score.docs, 0)

  const hugeAtLowBar = scoreInspection(makeInspection(), makeNeed(), {
    now: NOW,
    config: { minBoostScore: 60 },
  })
  assert.equal(hugeAtLowBar.isHuge, true)
  assert.equal(hugeAtLowBar.verdict, 'huge')
})

test('scoreInspection：类型错误 throw TypeError', () => {
  assert.throws(() => scoreInspection(null, makeNeed()), TypeError)
  assert.throws(() => scoreInspection(undefined), TypeError)
})

test('scoreInspection：needs 不可用或未命中时用 candidatePrematch 兜底', () => {
  // need 为空 → scoreTextMatch relevance 0，退回 index.js 传入的粗排分数。
  const prematch = scoreInspection(makeInspection({ candidatePrematch: 0.8 }), {}, { now: NOW })
  assert.equal(prematch.relevance, 28)

  const absent = scoreInspection(makeInspection(), {}, { now: NOW })
  assert.equal(absent.relevance, 0)
})

test('rankScored：按 total 降序、同分按 relevance 降序且不改原数组', () => {
  const list = [
    { id: 'a', total: 60, relevance: 10 },
    { id: 'b', total: 80, relevance: 20 },
    { id: 'c', total: 60, relevance: 30 },
  ]
  const ranked = rankScored(list)
  assert.deepEqual(ranked.map((item) => item.id), ['b', 'c', 'a'])
  assert.deepEqual(list.map((item) => item.id), ['a', 'b', 'c'])
  assert.deepEqual(rankScored([]), [])
  assert.deepEqual(rankScored(null), [])
})

test('verdictOf：huge / useful / marginal / reject 阈值', () => {
  assert.equal(verdictOf(90, { isHuge: true }), 'huge')
  assert.equal(verdictOf(85, { deltaTools: ['x'] }), 'useful')
  assert.equal(verdictOf(60, { deltaTools: ['x'] }), 'useful')
  assert.equal(verdictOf(85, { deltaTools: [] }), 'marginal')
  assert.equal(verdictOf(60), 'marginal')
  assert.equal(verdictOf(45, { deltaTools: ['x'] }), 'marginal')
  assert.equal(verdictOf(39, { deltaTools: ['x'] }), 'reject')
  assert.equal(verdictOf(0), 'reject')
})
