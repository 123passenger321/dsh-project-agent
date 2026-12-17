import test from 'node:test'
import assert from 'node:assert/strict'
import {
  estimateTokens,
  splitUnits,
  extractSignals,
  measureCoverage,
  distillHeuristic,
  distillContext,
  buildPrepPrompt,
} from '../lib/prep.mjs'
import { mockConfig } from './helpers.mjs'

const FENCE = String.fromCharCode(96).repeat(3)

function longMaterial() {
  const parts = []
  parts.push('# 智能眼镜项目资料')
  parts.push('## 一、现状')
  for (let i = 0; i < 40; i++) {
    parts.push('第 ' + i + ' 段背景：项目覆盖 3 个场景，识别准确率 92.4%，端到端延迟 200ms，预算上限 120 万元，必须在 2026 年 Q2 前完成试点。')
  }
  parts.push('## 二、约束')
  parts.push('必须支持离线运行；不得上传用户影像；至少覆盖 500 个手语词；输出格式必须是 UTF-8 JSON。')
  parts.push('## 三、关键路径')
  parts.push('核心文件位于 D:/project/repo/src 目录。')
  parts.push(FENCE + 'js')
  parts.push('export function runStep(input) { return { ok: true, data: input } }')
  parts.push(FENCE)
  parts.push('## 四、重复段')
  for (let i = 0; i < 30; i++) parts.push('重复说明：这是一段会被去重的重复材料，用来测试单元去重与预算裁剪能力。')
  return parts.join('\n')
}

test('estimateTokens 对中文按字估算，非空文本 token 为正', () => {
  assert.ok(estimateTokens('中文十个字左右的一段话') > 0)
  assert.equal(estimateTokens(''), 0)
  assert.ok(estimateTokens('a'.repeat(400)) >= 100)
})

test('splitUnits 保留代码块整体，并去掉重复单元', () => {
  const units = splitUnits(longMaterial())
  assert.ok(units.length > 5)
  const code = units.filter((u) => u.indexOf('runStep') >= 0)
  assert.equal(code.length, 1)
  assert.ok(code[0].indexOf('export function') >= 0)
  const repeats = units.filter((u) => u.indexOf('重复说明') >= 0)
  assert.ok(repeats.length <= 2, '重复段应被去重，实际 ' + repeats.length)
})

test('extractSignals 提取数字、约束、路径与关键词', () => {
  const signals = extractSignals({ raw: longMaterial(), subtask: { title: '风险清单', prompt: '识别准确率与预算约束' } })
  assert.ok(signals.numbers.some((n) => n.indexOf('%') >= 0 || n.indexOf('92') >= 0))
  assert.ok(signals.constraints.some((c) => c.indexOf('必须') >= 0 || c.indexOf('不得') >= 0))
  assert.ok(signals.names.some((n) => n.indexOf('UTF-8') >= 0 || n.indexOf('/') >= 0))
  assert.ok(signals.keywords.length > 0)
  assert.ok(measureCoverage('识别准确率 92% 与预算约束', { title: '风险清单', prompt: '识别准确率与预算约束' }) > 0.5)
})

test('distillHeuristic 压到预算内并保留关键数字与约束', () => {
  const config = mockConfig()
  config.context = Object.assign({}, config.context, { budgetChars: { dsh: 0, kimi: 2500 }, thresholdChars: 100 })
  const out = distillHeuristic({ raw: longMaterial(), subtask: { title: '风险清单', prompt: '识别准确率、预算与离线约束' }, config })
  assert.ok(out.prompt.length <= 2500 + 200, '超预算：' + out.prompt.length)
  assert.ok(out.prompt.indexOf('## ') >= 0)
  assert.ok(/92|120|200ms|500/.test(out.prompt), '应保留关键数字')
  assert.ok(out.prompt.indexOf('必须') >= 0 || out.prompt.indexOf('不得') >= 0)
  assert.ok(out.stats.inChars > out.stats.outChars)
  assert.equal(out.stats.savedChars, out.stats.inChars - out.stats.outChars)
  assert.ok(out.stats.savedRatio > 0)
  assert.ok(out.stats.coverage > 0)
  assert.equal(out.stats.mode, 'heuristic')
})

test('distillHeuristic 极小预算也硬截断不超限', () => {
  const config = mockConfig()
  config.context = Object.assign({}, config.context, { budgetChars: { dsh: 0, kimi: 600 }, thresholdChars: 10 })
  const out = distillHeuristic({ raw: longMaterial(), subtask: { title: 'x', prompt: 'y' }, config })
  assert.ok(out.prompt.length <= 600 + 200)
})

test('buildPrepPrompt 要求结构化简报并带预算', () => {
  const config = mockConfig()
  config.context = Object.assign({}, config.context, { budgetChars: { dsh: 0, kimi: 3000 } })
  const p = buildPrepPrompt({ raw: longMaterial(), subtask: { title: '风险清单', prompt: '约束' }, config })
  assert.ok(p.system.length > 10 && p.prompt.length > 10)
  assert.ok(p.system.indexOf('3000') >= 0 || p.prompt.indexOf('3000') >= 0)
  assert.ok(p.system.indexOf('数字') >= 0 || p.prompt.indexOf('数字') >= 0)
})

test('distillContext 小文本直通、无 prepLane 回退启发式', async () => {
  const config = mockConfig()
  config.context = Object.assign({}, config.context, { thresholdChars: 1000, budgetChars: { dsh: 0, kimi: 2000 } })
  const small = await distillContext({ raw: '很短的材料', subtask: { title: 't', prompt: 'p' }, config, prepLane: null })
  assert.equal(small.mode, 'passthrough')
  assert.equal(small.prompt, '很短的材料')
  const big = await distillContext({ raw: longMaterial(), subtask: { title: 't', prompt: 'p' }, config, prepLane: null })
  assert.ok(big.prompt.length <= 2200)
  assert.equal(big.mode, 'heuristic')
})

test('distillContext LLM 失败时回退启发式且不抛', async () => {
  const config = mockConfig()
  config.context = Object.assign({}, config.context, { thresholdChars: 100, budgetChars: { dsh: 0, kimi: 2000 }, mode: 'llm' })
  const failLane = { available: async () => ({ ok: true }), complete: async () => { throw new Error('boom') } }
  const out = await distillContext({ raw: longMaterial(), subtask: { title: 't', prompt: 'p' }, config, prepLane: failLane })
  assert.equal(out.mode, 'heuristic(fallback)')
  assert.ok(out.prompt.length <= 2200)
})

test('distillContext LLM 成功时采用压缩结果', async () => {
  const config = mockConfig()
  config.context = Object.assign({}, config.context, { thresholdChars: 100, budgetChars: { dsh: 0, kimi: 2000 }, mode: 'llm' })
  const lane = { available: async () => ({ ok: true }), complete: async () => ({ text: '## 任务目标\n压缩后的简报，保留 92% 与 200ms。', usage: {} }) }
  const out = await distillContext({ raw: longMaterial(), subtask: { title: 't', prompt: 'p' }, config, prepLane: lane })
  assert.equal(out.mode, 'llm')
  assert.ok(out.prompt.indexOf('压缩后的简报') >= 0)
})
