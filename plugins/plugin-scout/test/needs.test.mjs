/**
 * needs.mjs 单元测试（W1）。
 *
 * 覆盖：中英双语解析、意图/分类映射、搜索词生成、无关文本低相关、类型错误、粗排打分。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { analyzeTask, scoreTextMatch, intentCategorySet, INTENTS } from '../lib/needs.mjs'
import { makeNeed } from './helpers.mjs'

test('INTENTS 词典：≥24 项且覆盖契约要求的全部意图', () => {
  assert.ok(INTENTS.length >= 24, `INTENTS 只有 ${INTENTS.length} 项`)
  const required = [
    'browser', 'desktop', 'docs', 'data', 'office', 'code', 'git', 'test', 'memory', 'search',
    'voice', 'vision', 'model', 'mcp', 'automation', 'security', 'performance', 'i18n',
    'notify', 'dev', 'theme', 'agi', 'usage', 'market', 'ui', 'translate', 'workflow',
  ]
  const ids = new Set(INTENTS.map((intent) => intent.id))
  for (const id of required) {
    assert.ok(ids.has(id), `缺少意图 ${id}`)
  }
  for (const intent of INTENTS) {
    assert.equal(typeof intent.label, 'string', `${intent.id} 缺少 label`)
    assert.ok(intent.label.length > 0)
    assert.ok(Array.isArray(intent.zh) && intent.zh.length > 0, `${intent.id} 缺少中文词典`)
    assert.ok(Array.isArray(intent.en) && intent.en.length > 0, `${intent.id} 缺少英文词典`)
    assert.ok(Array.isArray(intent.categories) && intent.categories.length > 0, `${intent.id} 缺少分类`)
    assert.ok(typeof intent.weight === 'number' && intent.weight > 0, `${intent.id} weight 非法`)
  }
})

test('analyzeTask：中文办公任务识别出 data 意图且分类含 docs', () => {
  const need = analyzeTask('帮我分析这个 Excel 并生成报告')
  assert.equal(typeof need.task, 'string')
  assert.deepEqual(need.languages.sort(), ['en', 'zh'])
  const ids = need.intents.map((intent) => intent.id)
  assert.ok(ids.includes('data'), `intents 缺少 data：${ids.join(',')}`)
  assert.ok(need.categories.includes('docs'), `categories 缺少 docs：${need.categories.join(',')}`)
  assert.ok(need.intents.every((intent) => intent.score > 0 && intent.score <= 1))
  assert.equal(typeof need.summary, 'string')
  assert.ok(need.summary.includes('能力'), `summary 不是能力描述：${need.summary}`)
})

test('analyzeTask：网页自动化任务同时命中 browser 与 automation', () => {
  const need = analyzeTask('让网页自动点击登录按钮')
  const ids = need.intents.map((intent) => intent.id)
  assert.ok(ids.includes('browser'), `intents：${ids.join(',')}`)
  assert.ok(ids.includes('automation'), `intents：${ids.join(',')}`)
  assert.ok(need.categories.includes('browser'))
  assert.ok(need.categories.includes('automation'))
  assert.equal(need.languages[0], 'zh')
})

test('analyzeTask：明显无关文本不产生意图，粗排相关度 < 0.2', () => {
  for (const text of ['嗯', 'hello']) {
    const need = analyzeTask(text)
    assert.deepEqual(need.intents, [], `${text} 不应识别出意图`)
    assert.deepEqual(need.categories, [], `${text} 不应映射分类`)
    const match = scoreTextMatch(text, need)
    assert.ok(match.relevance < 0.2, `${text} relevance=${match.relevance} 应 < 0.2`)
    assert.deepEqual(match.matched, [])
    assert.deepEqual(match.categories, [])
  }
})

test('analyzeTask：queries 形状合法、最多 6 条、maxQueries 可收紧', () => {
  const need = analyzeTask('记忆、浏览器、工作流、文档、数据分析都要')
  assert.ok(need.queries.length <= 6)
  for (const query of need.queries) {
    assert.equal(typeof query.query, 'string')
    assert.ok(query.query.length > 0)
    assert.ok(['search', 'topic'].includes(query.kind), `非法 kind：${query.kind}`)
    assert.ok(query.weight >= 0 && query.weight <= 1, `weight 越界：${query.weight}`)
  }
  // 契约示例形状：deepseek harness plugin memory
  const memoryNeed = analyzeTask('实现跨会话项目记忆')
  assert.ok(
    memoryNeed.queries.some((query) => query.query === 'deepseek harness plugin memory'),
    `缺少记忆搜索词：${memoryNeed.queries.map((q) => q.query).join(' | ')}`,
  )
  const limited = analyzeTask('记忆、浏览器、工作流', { maxQueries: 2 })
  assert.ok(limited.queries.length <= 2, `maxQueries=2 却返回 ${limited.queries.length} 条`)
})

test('analyzeTask：类型错误抛 TypeError，空任务可安全处理', () => {
  assert.throws(() => analyzeTask(null), TypeError)
  assert.throws(() => analyzeTask(42), TypeError)
  const empty = analyzeTask('   ')
  assert.equal(empty.task, '')
  assert.deepEqual(empty.intents, [])
  assert.deepEqual(empty.languages, [])
  assert.ok(empty.queries.length <= 6)
  assert.ok(empty.summary.length > 0)
})

test('scoreTextMatch：相关文本高分、无关文本 0 分、matched 形状正确', () => {
  const need = analyzeTask('实现跨会话项目记忆')
  const relevant = scoreTextMatch('Project memory plugin for dsh: cross-session notes and context.', need)
  assert.ok(relevant.relevance > 0.5, `related relevance=${relevant.relevance}`)
  assert.ok(relevant.matched.length > 0)
  assert.ok(relevant.matched.every((item) => typeof item.intentId === 'string' && typeof item.token === 'string' && typeof item.weight === 'number'))
  assert.ok(relevant.categories.includes('memory'))

  const unrelated = scoreTextMatch('a static blog theme with dark mode', need)
  assert.equal(unrelated.matched.length, 0)
  assert.ok(unrelated.relevance < 0.2, `unrelated relevance=${unrelated.relevance}`)

  assert.throws(() => scoreTextMatch(123, need), TypeError)
})

test('scoreTextMatch：兼容手工构造的 Need（makeNeed）', () => {
  const need = makeNeed()
  const match = scoreTextMatch('Project memory plugin for dsh sessions', need)
  assert.equal(match.relevance, 1)
  assert.deepEqual(match.categories, ['memory'])
  assert.ok(match.matched.some((item) => item.intentId === 'memory' && item.token === 'memory'))

  // 空 Need / 无关键词时安全退化。
  assert.deepEqual(scoreTextMatch('anything', {}), { relevance: 0, matched: [], categories: [] })
  const keywordOnly = scoreTextMatch('a memory tool', { keywords: ['memory'] })
  assert.ok(keywordOnly.relevance > 0)
  assert.deepEqual(keywordOnly.matched.map((item) => item.token), ['memory'])
})

test('intentCategorySet：并集去重、忽略未知 id', () => {
  assert.deepEqual(intentCategorySet(['data', 'docs', 'data']), ['data', 'docs'])
  assert.deepEqual(intentCategorySet(['nope', 'memory', '']), ['memory'])
  assert.deepEqual(intentCategorySet([]), [])
  assert.deepEqual(intentCategorySet(undefined), [])
})
