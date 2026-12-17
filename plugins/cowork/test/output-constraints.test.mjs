import test from 'node:test'
import assert from 'node:assert/strict'
import { approxCharRequirement, plainCharCount, fitsCharRequirement } from '../lib/output-constraints.mjs'

test('约 N 字使用净正文计数并按 ±15% 四舍五入', () => {
  assert.deepEqual(approxCharRequirement('写一份约 150 字的中文说明'), { target: 150, min: 128, max: 173 })
  assert.equal(plainCharCount('## 标题\n\n- **工程核查建议**：检查队列。'), '标题工程核查建议：检查队列。'.length)
  assert.equal(fitsCharRequirement('字'.repeat(128), approxCharRequirement('约150字')), true)
  assert.equal(fitsCharRequirement('字'.repeat(173), approxCharRequirement('约150字')), true)
  assert.equal(fitsCharRequirement('字'.repeat(174), approxCharRequirement('约150字')), false)
})

test('无明确约字数约束时不添加字数闸门', () => {
  assert.equal(approxCharRequirement('写一份中文说明'), null)
  assert.equal(fitsCharRequirement('任意长度', null), true)
})
