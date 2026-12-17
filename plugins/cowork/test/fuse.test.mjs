import test from 'node:test'
import assert from 'node:assert/strict'
import { splitChunks, similarity, mergeSubtask, assembleFinal } from '../lib/fuse.mjs'
import { mockConfig, sideResult } from './helpers.mjs'

const subtask = { id: 'T1', title: '离线识别方案', kind: 'coding', weight: 3, zhOutput: true, dependsOn: [] }

test('similarity 对相同文本为 1，对无关文本接近 0', () => {
  assert.equal(similarity('离线识别模型对比', '离线识别模型对比'), 1)
  assert.ok(similarity('离线识别模型对比', '完全不同的另一段话') < 0.3)
})

test('splitChunks 切出段落与列表项并过滤短块', () => {
  const text = '## 标题\n\n这是第一段足够长的正文内容，用于测试分块逻辑是否正常。\n\n- 列表项一，内容也要足够长才能被保留\n- 短\n\n第二段也很长，继续测试分块是否正确处理。'
  const chunks = splitChunks(text)
  assert.ok(chunks.length >= 2)
  for (const c of chunks) assert.ok(c.replace(/\s/g, '').length >= 12)
})

test('两侧都成功时按加权仲裁选胜出方，并嫁接落选方独有内容', () => {
  const cfg = mockConfig()
  const dshText = '## 方案\n\n我们采用 CTC 离线模型，在本地完成解码，延迟可控在 200ms 内。\n\n- 优点：无需联网\n- 风险：需要标定'
  const kimiText = '## 背景脉络\n\n智能眼镜的手语识别长期受限于算力与端侧模型体积，业内普遍先做离线剪枝再上线。\n\n- 补充：可参考 MediaPipe 的端侧推理路径\n- 补充：中文语料需要单独清洗'
  const results = [sideResult('dsh', dshText), sideResult('kimi', kimiText)]
  const judgments = [
    { side: 'dsh', score: 0.82, weight: 0.6, finalScore: 0.82 * (1 - 0.35 + 2 * 0.35 * 0.6), reasons: [] },
    { side: 'kimi', score: 0.7, weight: 0.4, finalScore: 0.7 * (1 - 0.35 + 2 * 0.35 * 0.4), reasons: [] },
  ]
  const merge = mergeSubtask({ subtask, results, judgments, config: cfg })
  assert.equal(merge.winner, 'dsh')
  assert.ok(merge.merged.includes('CTC'))
  assert.ok(merge.grafts.length >= 1, '应嫁接 Kimi 的独到内容')
  assert.ok(merge.grafts.some((g) => g.from === 'kimi'))
  assert.ok(merge.confidence >= 0 && merge.confidence <= 1)
})

test('单侧失败时用另一侧结果并标注单侧产出', () => {
  const cfg = mockConfig()
  const results = [sideResult('dsh', '## 只有 DSH 的产出内容足够长可以入稿', true), sideResult('kimi', '', false)]
  const judgments = [{ side: 'dsh', score: 0.6, weight: 0.5, finalScore: 0.6, reasons: [] }]
  const merge = mergeSubtask({ subtask, results, judgments, config: cfg })
  assert.equal(merge.winner, 'dsh')
  assert.ok(merge.notes.join('').includes('单侧'))
  assert.deepEqual(merge.grafts, [])
})

test('两侧都失败也不抛异常', () => {
  const cfg = mockConfig()
  const results = [sideResult('dsh', '', false), sideResult('kimi', '', false)]
  const merge = mergeSubtask({ subtask, results, judgments: [], config: cfg })
  assert.ok(typeof merge.merged === 'string')
})

test('合成车道返回工具原始 JSON 时不写进终稿，回退确定性拼装', async () => {
  const cfg = mockConfig()
  const plan = { id: 'p', task: 't', title: '测试任务', goal: 'g', subtasks: [subtask], meta: {} }
  const merges = { T1: { subtaskId: 'T1', winner: 'dsh', confidence: 0.8, merged: '## 合并正文\n\n这是合并后的正文。', grafts: [], notes: [] } }
  const synthLane = {
    kind: 'host-llm',
    complete: async () => ({ text: '{"target_id":"kimi-code","target_name":"Kimi","reply":"噪声","ok":true}' }),
  }
  const out = await assembleFinal({ task: 't', plan, merges, config: cfg, synthLane })
  assert.ok(!out.finalMarkdown.includes('target_id'), '终稿不应包含工具 JSON：' + out.finalMarkdown)
  assert.ok(out.finalMarkdown.includes('合并正文'), '应回退到确定性拼装：' + out.finalMarkdown)
})

test('合成车道返回正常文本时直接采用', async () => {
  const cfg = mockConfig()
  const plan = { id: 'p', task: 't', title: '测试任务', goal: 'g', subtasks: [subtask], meta: {} }
  const merges = { T1: { subtaskId: 'T1', winner: 'dsh', confidence: 0.8, merged: '## 合并正文', grafts: [], notes: [] } }
  const synthLane = { kind: 'host-llm', complete: async () => ({ text: '# 测试任务\n\n合成后的完整终稿。' }) }
  const out = await assembleFinal({ task: 't', plan, merges, config: cfg, synthLane })
  assert.ok(out.finalMarkdown.includes('合成后的完整终稿'))
})

test('单步任务无合成模型时直接交付成品，不附通用报告模板', async () => {
  const cfg = mockConfig()
  const plan = { id: 'p', task: 't', title: '测试任务', goal: 'g', subtasks: [subtask], meta: {} }
  const results = { T1: [sideResult('dsh', '内容 A'), sideResult('kimi', '内容 B')] }
  const merges = { T1: { subtaskId: 'T1', winner: 'dsh', confidence: 0.8, merged: '## 合并正文\n\n这是合并后的正文。', grafts: [], notes: ['测试'] } }
  const out = await assembleFinal({ task: 't', plan, results, merges, config: cfg, synthLane: null })
  assert.ok(out.finalMarkdown.startsWith('## 合并正文'))
  assert.ok(!out.finalMarkdown.includes('# 测试任务'))
  assert.ok(!out.finalMarkdown.includes('分歧与取舍'))
  assert.ok(!out.finalMarkdown.includes('> 任务：'))
  assert.equal(out.provenance.length, 1)
  assert.equal(out.provenance[0].subtaskId, 'T1')
})


test('明确约字数时禁止追加式嫁接，主答案保持独立成品', () => {
  const cfg = mockConfig()
  const directSubtask = { ...subtask, prompt: '【总任务】\n写一份约 150 字的中文说明，包含工程核查建议和用户价值总结。' }
  const dshText = '本机通道使用会话序号隔离历史消息。\n\n- **工程核查建议**：重放旧会话。\n- **用户价值总结**：减少误操作。'
  const kimiText = '## 标题\n\n另一份完整回答。\n\n**工程核查建议**：检查日志。\n\n**用户价值总结**：更加安心。'
  const results = [sideResult('dsh', dshText), sideResult('kimi', kimiText)]
  const judgments = [
    { side: 'dsh', score: 0.9, weight: 0.6, finalScore: 0.95, reasons: [] },
    { side: 'kimi', score: 0.8, weight: 0.4, finalScore: 0.75, reasons: [] },
  ]
  const merge = mergeSubtask({ subtask: directSubtask, results, judgments, config: cfg })
  assert.equal(merge.merged, dshText)
  assert.deepEqual(merge.grafts, [])
  assert.ok(!merge.merged.includes('Kimi 补充'))
  assert.ok(merge.notes.join('').includes('追加式嫁接已关闭'))
})

test('单步合成读取两份原始候选，超长结果重试并通过净字数闸门', async () => {
  const cfg = mockConfig()
  const task = '围绕历史串话写一份约 150 字的中文说明'
  const plan = { id: 'p', task, title: '测试任务', goal: 'g', subtasks: [subtask], meta: {} }
  const results = {
    T1: [
      sideResult('dsh', 'DSH 原始候选：会话隔离与序号校验。'),
      sideResult('kimi', 'Kimi 原始候选：重连后清理缓存。'),
    ],
  }
  const merges = { T1: { subtaskId: 'T1', winner: 'dsh', confidence: 0.8, merged: 'DSH 原始候选：会话隔离与序号校验。', grafts: [], notes: [] } }
  const calls = []
  const accepted = '本机控制通道应以会话标识隔离消息，并在每次回复前校验任务序号、窗口归属和完成标记，避免把历史内容误当本轮结果。工程核查建议：重放旧会话并模拟断线重连，核对请求日志、缓存清理和序号拒绝是否生效，同时确认相邻窗口不会参与读取。用户价值总结：减少历史串话造成的误操作，让双模型协作的输出更稳定，也让用户能够放心复核和持续使用。'
  const oversized = accepted + '额外补充一段仅用于构造超长结果的说明，验证第二次生成会重新压缩正文，而不是绕过篇幅验收。'
  const synthLane = {
    kind: 'kimi-control',
    complete: async (request) => {
      calls.push(request)
      return { text: calls.length === 1 ? oversized : accepted }
    },
  }
  const out = await assembleFinal({ task, plan, results, merges, config: cfg, synthLane })
  assert.equal(calls.length, 2)
  assert.ok(calls[0].prompt.includes('DSH 原始候选'))
  assert.ok(calls[0].prompt.includes('Kimi 原始候选'))
  assert.ok(!calls[0].prompt.includes('【Kimi 补充】'))
  assert.ok(calls[1].prompt.includes('128～173'))
  assert.equal(out.finalMarkdown.trim(), accepted)
  assert.deepEqual(out.synthesis, { attempted: true, calls: 2, accepted: true, chars: 160, reason: '合成终稿已验收' })
})
