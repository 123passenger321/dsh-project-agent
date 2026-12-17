import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyIntent, normalizeConfig, buildSelfCheckText, assessClarity, buildClarifyQuestions, userMessage, sendFollowup, PROMPT_TEXT } from '../index.js'

test('classifyIntent hits common bugfix requests', () => {
  for (const s of ['修复bug', '这里报错了', '页面不生效', '训练跑失败了', 'fix this bug', 'app crashes on start']) {
    assert.equal(classifyIntent(s).hit, true, s)
  }
})

test('classifyIntent ignores ordinary requests', () => {
  for (const s of ['帮我写一个脚本', '查一下这个接口文档', '什么是 CTC', '']) {
    assert.equal(classifyIntent(s).hit, false, s)
  }
})

test('normalizeConfig defaults on', () => {
  const c = normalizeConfig({})
  assert.equal(c.enabled, true)
  assert.equal(c.includeInPrompt, true)
})

test('prompt text carries the five steps and clarify gate', () => {
  for (const k of ['定位', '复现', '修复', '自验', '报告', '默认先自查', '反问闸门']) {
    assert.ok(PROMPT_TEXT.includes(k), k)
  }
})

test('buildSelfCheckText includes task', () => {
  const t = buildSelfCheckText('修复登录报错', '只改登录')
  assert.ok(t.includes('修复登录报错'))
  assert.ok(t.includes('只改登录'))
})

test('assessClarity flags vague bugfix requests', () => {
  const a = assessClarity('修复bug')
  assert.equal(a.hit, true)
  assert.equal(a.needsClarify, true)
  assert.ok(a.missing.length >= 2)
})

test('assessClarity passes detailed bug reports', () => {
  const a = assessClarity('训练平台导出 CSV 时报错 KeyError: amount，复现：数据页点导出，期望正常下载')
  assert.equal(a.hit, true)
  assert.equal(a.needsClarify, false)
})

test('buildClarifyQuestions returns at most 3 questions with defaults', () => {
  const qs = buildClarifyQuestions('修复bug', ['对象', '现象', '复现', '期望'])
  assert.equal(qs.length, 3)
  assert.ok(qs.every((q) => q.includes('默认')))
})

test('userMessage builds a durable UserMessage object', () => {
  const m = userMessage('检查一下')
  assert.equal(m.role, 'user')
  assert.equal(typeof m.id, 'string')
  assert.ok(m.id.length > 0)
  assert.deepEqual(m.content, [{ type: 'text', text: '检查一下' }])
  assert.deepEqual(m.source, { kind: 'user' })
})

test('sendFollowup never passes a raw string to agent.followup', () => {
  const seen = []
  const agent = { followup: (m) => seen.push(m) }
  const returned = sendFollowup(agent, '真实任务')
  assert.equal(seen.length, 1)
  assert.equal(typeof seen[0], 'object')
  assert.equal(seen[0].role, 'user')
  assert.equal(seen[0].content[0].text, '真实任务')
  assert.equal(seen[0].source.kind, 'user')
  assert.equal(returned, seen[0])
})
