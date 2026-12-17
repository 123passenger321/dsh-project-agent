import test from 'node:test'
import assert from 'node:assert/strict'
import { cleanModelText, dedupeModelText } from '../lib/text-clean.mjs'

test('规划噪声后的正式答案被保留，整份重复答案只留一份', () => {
  const answer = '# 正式答案\n\n本机通道按会话标识隔离消息，旧响应直接丢弃，避免历史串话。'
  const noisy = [
    '我们需要回答用户。所以本步需要给出分析。可以这样：',
    '# 草稿',
    '...',
    '需要控制篇幅。确保不写最终150字说明。好。',
    answer,
    answer,
  ].join('\n\n')
  assert.equal(cleanModelText(noisy), answer)
})

test('英文规划噪声也不会进入最终成品', () => {
  const answer = '# 正式答案\n\n每个请求绑定会话标识和递增序号，旧消息直接丢弃。'
  const noisy = 'We need produce final Markdown only. Need start with a heading.\n\n' +
    'Need final answer only.' + answer + answer
  assert.equal(cleanModelText(noisy), answer)
})

test('正常多节技术文档不因标题或内容被截尾', () => {
  const document = '# 隔离方案\n\n第一节说明会话标识与消息序号。\n\n## 重连处理\n\n第二节说明队列清理、去重和审计日志。'
  assert.equal(cleanModelText(document), document)
})

test('显式思考块与重复段落被移除', () => {
  const paragraph = '这是一段足够长的正式正文，用于验证重复段落不会再次进入结果。'
  const text = '<think>内部分析</think>\n\n' + paragraph + '\n\n' + paragraph
  assert.equal(cleanModelText(text), paragraph)
  assert.equal(dedupeModelText(paragraph + paragraph), paragraph)
})
