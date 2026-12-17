import { test } from 'node:test'
import assert from 'node:assert/strict'
import { extractKeywords, classifyTask, buildQueries, inferKind, scoreRepo, searchSkills, formatAssessment } from '../lib/skills.mjs'

function repo(overrides = {}) {
  return {
    full_name: 'someone/demo',
    html_url: 'https://github.com/someone/demo',
    description: 'demo repository',
    stargazers_count: 10,
    updated_at: new Date().toISOString(),
    topics: [],
    default_branch: 'main',
    ...overrides,
  }
}

test('extractKeywords maps Chinese task words to English search terms', () => {
  const keywords = extractKeywords('给手语识别项目加一个 CTC 训练插件')
  assert.ok(keywords.includes('sign language'))
  assert.ok(keywords.includes('recognition'))
  assert.ok(keywords.includes('training'))
  assert.ok(keywords.includes('plugin'))
  assert.ok(keywords.includes('CTC'))
})

test('classifyTask detects domain categories', () => {
  const categories = classifyTask('用 DSH 插件把视频训练流程自动化，并且从 GitHub 下载模型')
  const names = categories.map((item) => item.name)
  assert.ok(names.includes('机器学习 / 数据处理'))
  assert.ok(names.includes('DSH 插件开发'))
  assert.ok(names.includes('网络与下载'))
})

test('buildQueries returns kind specific GitHub queries', () => {
  const plugin = buildQueries('手语识别训练插件', 'plugin')
  assert.ok(plugin.queries.some((item) => item.q.includes('"dsh plugin" in:readme')))
  assert.ok(plugin.queries.some((item) => item.q.includes('cordis plugin')))
  const skill = buildQueries('写一份实验报告 skill', 'skill')
  assert.ok(skill.queries.some((item) => item.q.includes('SKILL.md')))
  const any = buildQueries('通用任务', 'any')
  assert.ok(any.queries.length <= 4)
})

test('inferKind and scoreRepo favour DSH agent/skill repos', () => {
  assert.equal(inferKind({ full_name: 'o/dsh-agent-demo', description: '', topics: [] }), 'agent')
  assert.equal(inferKind({ full_name: 'o/skill-pack', description: '', topics: [] }), 'skill')
  assert.equal(inferKind({ full_name: 'o/cordis-bundle', description: '', topics: [] }), 'plugin')
  const dshRepo = scoreRepo(repo({ full_name: 'o/dsh-agent', description: 'deepseek harness agent preset', topics: ['dsh'] }), ['agent'])
  const plainRepo = scoreRepo(repo({ full_name: 'o/random', description: 'unrelated tool' }), ['agent'])
  assert.ok(dshRepo > plainRepo)
})

test('searchSkills dedupes results, ranks by score and caches per task', async () => {
  const calls = []
  const getJson = async (requestPath) => {
    calls.push(requestPath)
    if (calls.length === 1) {
      return {
        items: [
          repo({ full_name: 'o/dsh-plugin', description: 'dsh plugin for training pipelines', topics: ['dsh'], stargazers_count: 3 }),
          repo({ full_name: 'o/other-plugin', description: 'random plugin', stargazers_count: 300 }),
        ],
      }
    }
    if (calls.length === 2) return { items: [repo({ full_name: 'o/dsh-plugin', description: 'dsh plugin for training pipelines', topics: ['dsh'], stargazers_count: 3 })] }
    return { items: [] }
  }
  const result = await searchSkills({ getJson, task: '手语训练插件', kind: 'plugin', limit: 5 })
  assert.equal(result.candidates.length, 2)
  assert.equal(result.candidates[0].fullName, 'o/dsh-plugin')
  assert.ok(result.candidates[0].score > result.candidates[1].score)
  assert.ok(result.candidates[0].matched.length >= 1)
  const before = calls.length
  const cached = await searchSkills({ getJson, task: '手语训练插件', kind: 'plugin', limit: 5 })
  assert.equal(cached.cached, true)
  assert.equal(calls.length, before, '第二次同任务应走缓存，不再请求 GitHub')
  const text = formatAssessment(result)
  assert.match(text, /任务评估/)
  assert.match(text, /o\/dsh-plugin/)
  assert.match(text, /github_download/)
})

test('searchSkills records rate-limit notes instead of throwing', async () => {
  const error = Object.assign(new Error('限流'), { code: 'github/rate-limit' })
  const result = await searchSkills({
    getJson: async () => {
      throw error
    },
    task: 'agent 编排',
    kind: 'agent',
    limit: 3,
    isRateLimit: (candidate) => candidate && candidate.code === 'github/rate-limit',
  })
  assert.equal(result.candidates.length, 0)
  assert.ok(result.notes.some((note) => note.includes('限流')))
})
