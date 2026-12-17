import test from 'node:test'
import assert from 'node:assert/strict'
import { assessKimiNeed, assessKimiDominance, assessTaskImportance, describeRouting, normalizeKimiPolicy } from '../lib/routing.mjs'
import { normalizeConfig } from '../lib/config.mjs'
import { planHeuristic, validatePlan } from '../lib/plan.mjs'

const cfg = normalizeConfig({})

function planOf(task) {
  return validatePlan(planHeuristic(task, { maxSubtasks: 8 }), { maxSubtasks: 8 })
}

const LONG_ZH = '这是一段用于验证长中文上下文路由的中文材料，描述项目背景、技术路线、创新点与预期成果。'.repeat(90)

test('截图场景：根据申请书 + 字数上限 → 跳过 Kimi', () => {
  const routing = assessKimiNeed('根据新版大创书完成项目简介（200字以内）、创新点和难点（100字以内）、预期成果形式（100字以内）', { config: cfg })
  assert.equal(routing.decision, 'skip')
  assert.equal(routing.origin, 'heuristic')
  assert.equal(routing.signals.hardLimit, true)
  assert.match(routing.reason, /字数硬约束/)
  assert.match(describeRouting(routing), /跳过 Kimi/)
})

test('三栏压缩到字数上限 → 跳过 Kimi', () => {
  const routing = assessKimiNeed('把下面三栏文字压缩到硬性字数上限内（附件2 汇总表用），事实与口径不得变。', { config: cfg })
  assert.equal(routing.decision, 'skip')
  assert.match(routing.reason, /字数硬约束/)
})

test('本地附件 + 要点清单（无显式字数）→ 跳过 Kimi', () => {
  const routing = assessKimiNeed('根据附件2 汇总表整理一份要点清单。', { config: cfg })
  assert.equal(routing.decision, 'skip')
  assert.match(routing.reason, /本地文件|附件/)
})

test('长原文 + 短摘要 → 跳过；长原文 + 长文 → 仍用 Kimi', () => {
  const short = assessKimiNeed(LONG_ZH + '\n请提炼成 150 字以内的要点。', { config: cfg })
  assert.equal(short.decision, 'skip')
  assert.equal(short.signals.longPasted, true)

  const long = assessKimiNeed(LONG_ZH + '\n请写一篇 2000 字的中文评析。', { config: cfg })
  assert.equal(long.decision, 'use')
  assert.equal(long.origin, 'default')
})

test('本地文件 + 深度长文 → 不跳过，但提示两条车道都读不到文件', () => {
  const routing = assessKimiNeed('根据申请书.docx 写一篇 1500 字的深度分析。', { config: cfg })
  assert.equal(routing.decision, 'use')
  assert.match(routing.notice, /没有文件工具/)
})

test('显式「不要用 Kimi」优先于一切启发式；「必须 Kimi」可反选', () => {
  const off = assessKimiNeed('帮我改写这段中文，不要用 Kimi，直接给结果。', { config: cfg, override: 'on' })
  assert.equal(off.decision, 'skip')
  assert.equal(off.origin, 'explicit-off')

  const on = assessKimiNeed('必须让 Kimi 参与：写一段 100 字以内的项目简介。', { config: cfg })
  assert.equal(on.decision, 'use')
  assert.equal(on.origin, 'explicit-on')
})

test('配置 kimiPolicy=always / never 与调用方覆盖', () => {
  const always = normalizeConfig({ routing: { kimiPolicy: 'always' } })
  assert.equal(assessKimiNeed('把这段中文压缩到 100 字以内。', { config: always }).decision, 'use')
  assert.equal(assessKimiNeed('把这段中文压缩到 100 字以内。', { config: always }).origin, 'policy-always')

  const never = normalizeConfig({ routing: { kimiPolicy: 'never' } })
  assert.equal(assessKimiNeed('写一篇中文行业综述。', { config: never }).decision, 'skip')

  assert.equal(normalizeKimiPolicy('off'), 'never')
  assert.equal(normalizeKimiPolicy('on'), 'always')
  assert.equal(normalizeKimiPolicy('乱写'), 'auto')
})

test('熔断：最近尝试成功率过低时跳过，策略性跳过不计入', () => {
  const history = [
    { kimiAttempted: 1, kimiOk: 0 },
    { kimiAttempted: 0, kimiOk: 0 },
    { kimiAttempted: 1, kimiOk: 0 },
    { kimiAttempted: 1, kimiOk: 0 },
  ]
  const routing = assessKimiNeed('写一篇中文行业综述，梳理三条技术路线。', { config: cfg, history })
  assert.equal(routing.decision, 'skip')
  assert.equal(routing.origin, 'circuit')
  assert.match(routing.reason, /熔断/)

  const healthy = assessKimiNeed('写一篇中文行业综述，梳理三条技术路线。', {
    config: cfg,
    history: [{ kimiAttempted: 2, kimiOk: 2 }, { kimiAttempted: 1, kimiOk: 1 }],
  })
  assert.equal(healthy.decision, 'use')
})

test('demo / 测试模式关闭自动路由，但仍认显式 off', () => {
  const task = '根据新版大创书完成项目简介（200字以内）。'
  const normal = assessKimiNeed(task, { config: cfg })
  assert.equal(normal.decision, 'skip')

  const demo = assessKimiNeed(task, { config: cfg, enabled: false })
  assert.equal(demo.decision, 'use')
  assert.equal(demo.origin, 'disabled')

  const forcedOff = assessKimiNeed(task, { config: cfg, enabled: false, override: 'off' })
  assert.equal(forcedOff.decision, 'skip')
})

test('任务重要度：截图文案判低，模型训练判高', () => {
  const low = assessTaskImportance('根据新版大创书完成项目简介（200字以内）、创新点（100字以内）', { config: cfg, plan: planOf('根据新版大创书完成项目简介（200字以内）') })
  assert.equal(low.level, 'low')
  assert.ok(low.score <= 0.45)

  const high = assessTaskImportance('搭建模型训练平台：数据清洗、训练脚本、评测基准、上线部署，最终交付可复现流程', { config: cfg })
  assert.equal(high.level, 'high')
  assert.ok(high.score >= 0.68)
})

test('权重占优：DSH 占优的简单任务 → 跳过 Kimi；中文写作 → Kimi 占优', () => {
  const coder = planOf('实现一个 CSV 解析函数并补两个单测')
  const coderDom = assessKimiDominance(coder, { config: cfg })
  assert.equal(coderDom.dominant, 'dsh')

  const routing = assessKimiNeed('实现一个 CSV 解析函数并补两个单测', { config: cfg, plan: coder })
  assert.equal(routing.decision, 'skip')
  assert.equal(routing.origin, 'dominance')

  const writer = planOf('写一段中文产品介绍，给非技术用户看')
  const writerDom = assessKimiDominance(writer, { config: cfg })
  assert.equal(writerDom.dominant, 'kimi')
  assert.equal(assessKimiNeed('写一段中文产品介绍，给非技术用户看', { config: cfg, plan: writer }).decision, 'use')
})

test('重要任务即使 DSH 占优也强制 Kimi 双管齐下', () => {
  const task = '搭建模型训练平台：数据清洗、训练脚本、评测基准、上线部署'
  const plan = planOf(task)
  assert.equal(assessKimiDominance(plan, { config: cfg }).dominant, 'dsh')
  const routing = assessKimiNeed(task, { config: cfg, plan })
  assert.equal(routing.decision, 'use')
  assert.equal(routing.origin, 'importance-high')
  assert.equal(routing.forceKimi, true)
  assert.match(describeRouting(routing), /强制 Kimi/)
})

test('任务里明确「不要用 Kimi」仍优先于重要度', () => {
  const task = '搭建模型训练平台并上线，但这次不要用 Kimi。'
  const routing = assessKimiNeed(task, { config: cfg, plan: planOf(task), override: 'auto' })
  assert.equal(routing.decision, 'skip')
  assert.equal(routing.origin, 'explicit-off')
})
