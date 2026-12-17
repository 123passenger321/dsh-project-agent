/**
 * github.mjs 单元测试（W1）。
 *
 * 覆盖：搜索/仓库/HEAD/raw/JSON、请求头、限流、缓存、404、网络、协议错误、类型错误。
 * 全部离线：使用 helpers.fakeFetch。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createGithub } from '../lib/github.mjs'
import { fakeDeps, fakeFetch, jsonResponse, jsonResponseOf, textResponse, rateHeaders } from './helpers.mjs'

/** 一条完整的 GitHub 仓库 API 响应。 */
function repoPayload(overrides = {}) {
  return {
    full_name: 'bob/dsh-project-memory',
    owner: { login: 'bob' },
    name: 'dsh-project-memory',
    description: 'Project memory for dsh',
    stargazers_count: 42,
    forks_count: 3,
    topics: ['dsh', 'memory'],
    updated_at: '2026-11-01T00:00:00Z',
    pushed_at: '2026-11-02T00:00:00Z',
    default_branch: 'main',
    archived: false,
    license: { spdx_id: 'MIT' },
    html_url: 'https://github.com/bob/dsh-project-memory',
    size: 120,
    ...overrides,
  }
}

/** 搜索响应 + 限流头。 */
function searchResponse(items, headers = rateHeaders(59, 60, 1_900_000_000)) {
  return jsonResponse({ total_count: items.length, items }, { headers })
}

test('searchRepositories：映射 Repo、附带限流、请求头正确', async () => {
  const fetchImpl = fakeFetch([
    ['/search/repositories', searchResponse([repoPayload(), repoPayload({ full_name: 'alice/dsh-web-agent', owner: { login: 'alice' }, name: 'dsh-web-agent', description: null, stargazers_count: 7, topics: [], license: null })])],
  ])
  const github = createGithub(fakeDeps({ fetch: fetchImpl }), { token: 'secret-token', userAgent: 'scout-test/9' })

  const result = await github.searchRepositories('deepseek harness plugin memory', { limit: 2 })
  assert.equal(result.ok, true)
  assert.equal(result.total, 2)
  assert.equal(result.items.length, 2)
  const [first, second] = result.items
  assert.equal(first.fullName, 'bob/dsh-project-memory')
  assert.equal(first.owner, 'bob')
  assert.equal(first.name, 'dsh-project-memory')
  assert.equal(first.stars, 42)
  assert.deepEqual(first.topics, ['dsh', 'memory'])
  assert.equal(first.license, 'MIT')
  assert.equal(first.defaultBranch, 'main')
  assert.equal(second.description, null)
  assert.equal(second.license, null)

  // rate reset 必须是 epoch 毫秒（1900000000 秒 → *1000）。
  assert.deepEqual(result.rate, { known: true, remaining: 59, reset: 1_900_000_000_000, limit: 60 })

  const call = fetchImpl.calls[0]
  assert.equal(call.init.headers.Authorization, 'Bearer secret-token')
  assert.equal(call.init.headers.Accept, 'application/vnd.github+json')
  assert.equal(call.init.headers['User-Agent'], 'scout-test/9')
  const searchParams = new URLSearchParams(call.url.split('?')[1] ?? '')
  assert.equal(searchParams.get('q'), 'deepseek harness plugin memory')
  assert.equal(searchParams.get('per_page'), '2')
})

test('searchRepositories：缓存命中不再发请求，clearCache 后重新请求', async () => {
  const fetchImpl = fakeFetch([['/search/repositories', searchResponse([repoPayload()])]])
  const github = createGithub(fakeDeps({ fetch: fetchImpl }), { cacheTtlMs: 600000 })

  const first = await github.searchRepositories('memory')
  assert.equal(first.ok, true)
  assert.equal(fetchImpl.count('/search/repositories'), 1)

  const second = await github.searchRepositories('memory')
  assert.equal(second.ok, true)
  assert.equal(second.cached, true)
  assert.equal(fetchImpl.count('/search/repositories'), 1)

  github.clearCache()
  const third = await github.searchRepositories('memory')
  assert.equal(third.ok, true)
  assert.equal(fetchImpl.count('/search/repositories'), 2)
})

test('getRepo / getHead：仓库、默认分支 HEAD、指定 ref', async () => {
  const sha = 'c'.repeat(40)
  const fetchImpl = fakeFetch([
    ['/repos/bob/dsh-project-memory/commits/main', jsonResponse({ sha, commit: { author: { date: '2026-10-01T00:00:00Z' } } }, { headers: rateHeaders(58) })],
    ['/repos/bob/dsh-project-memory/commits/v1', jsonResponse({ sha: 'd'.repeat(40), commit: { committer: { date: '2026-09-01T00:00:00Z' } } }, { headers: rateHeaders(57) })],
    ['/repos/bob/dsh-project-memory', jsonResponse(repoPayload(), { headers: rateHeaders(56) })],
  ])
  const github = createGithub(fakeDeps({ fetch: fetchImpl }))

  const repo = await github.getRepo('bob/dsh-project-memory')
  assert.equal(repo.ok, true)
  assert.equal(repo.repo.fullName, 'bob/dsh-project-memory')
  assert.equal(repo.repo.stars, 42)
  assert.equal(repo.rate.remaining, 56)

  const head = await github.getHead('bob/dsh-project-memory')
  assert.equal(head.ok, true)
  assert.equal(head.branch, 'main')
  assert.deepEqual(head.commit, { sha, date: '2026-10-01T00:00:00Z' })

  const tagged = await github.getHead('bob/dsh-project-memory', 'v1')
  assert.equal(tagged.ok, true)
  assert.equal(tagged.branch, 'v1')
  assert.deepEqual(tagged.commit, { sha: 'd'.repeat(40), date: '2026-09-01T00:00:00Z' })
})

test('getRawFile：成功、截断、404、非法路径', async () => {
  const smallGithub = createGithub(
    fakeDeps({ fetch: fakeFetch([['/bob/dsh-project-memory/main/big.txt', textResponse('hello world')]]) }),
    { maxBytes: 5 },
  )
  const truncated = await smallGithub.getRawFile('bob/dsh-project-memory', 'big.txt', 'main')
  assert.equal(truncated.ok, true)
  assert.equal(truncated.text, 'hello')
  assert.equal(truncated.bytes, 5)
  assert.equal(truncated.truncated, true)

  const github = createGithub(
    fakeDeps({
      fetch: fakeFetch([
        ['/bob/dsh-project-memory/main/package.json', textResponse('{"name":"x"}')],
        ['/bob/dsh-project-memory/main/missing.txt', jsonResponseOf(404, { message: 'Not Found' })],
      ]),
    }),
  )
  const small = await github.getRawFile('bob/dsh-project-memory', 'package.json', 'main')
  assert.equal(small.ok, true)
  assert.equal(small.truncated, false)
  assert.equal(small.text, '{"name":"x"}')

  const notFound = await github.getRawFile('bob/dsh-project-memory', 'missing.txt', 'main')
  assert.equal(notFound.ok, false)
  assert.equal(notFound.error.code, 'not-found')

  const traversal = await github.getRawFile('bob/dsh-project-memory', '../secret')
  assert.equal(traversal.ok, false)
  assert.equal(traversal.error.code, 'invalid-path')
})

test('getJsonFile：解析成功与失败（protocol）', async () => {
  const fetchImpl = fakeFetch([
    ['/bob/x/main/package.json', textResponse(JSON.stringify({ name: 'x', version: '1.0.0' }))],
    ['/bob/x/main/bad.json', textResponse('not json')],
  ])
  const github = createGithub(fakeDeps({ fetch: fetchImpl }))

  const good = await github.getJsonFile('bob/x', 'package.json', 'main')
  assert.equal(good.ok, true)
  assert.deepEqual(good.value, { name: 'x', version: '1.0.0' })

  const bad = await github.getJsonFile('bob/x', 'bad.json', 'main')
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'protocol')
})

test('错误映射：404、rate-limit、network、protocol', async () => {
  const notFound = createGithub(fakeDeps({ fetch: fakeFetch([['/repos/no/such', jsonResponseOf(404, { message: 'Not Found' })]]) }))
  await assert.doesNotReject(async () => {
    const result = await notFound.getRepo('no/such')
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'not-found')
    assert.equal(typeof result.error.message, 'string')
  })

  const resetSeconds = 1_900_000_123
  const limited = createGithub(
    fakeDeps({ fetch: fakeFetch([['/search/repositories', jsonResponseOf(403, { message: 'API rate limit exceeded' }, rateHeaders(0, 60, resetSeconds))]]) }),
  )
  const limitedResult = await limited.searchRepositories('memory')
  assert.equal(limitedResult.ok, false)
  assert.equal(limitedResult.error.code, 'rate-limit')
  assert.equal(limitedResult.error.retryAt, new Date(resetSeconds * 1000).toISOString())

  const offline = createGithub(fakeDeps({ fetch: fakeFetch([['/search/repositories', () => { throw Object.assign(new Error('boom'), { code: 'ENOTFOUND' }) }]]) }))
  const offlineResult = await offline.searchRepositories('memory')
  assert.equal(offlineResult.ok, false)
  assert.equal(offlineResult.error.code, 'network')

  const broken = createGithub(fakeDeps({ fetch: fakeFetch([['/search/repositories', new Response('not-json', { status: 200 })]]) }))
  const brokenResult = await broken.searchRepositories('memory')
  assert.equal(brokenResult.ok, false)
  assert.equal(brokenResult.error.code, 'protocol')
})

test('rate() 初始未知、类型错误抛 TypeError、空搜索词失败', async () => {
  const github = createGithub(fakeDeps({ fetch: fakeFetch([]) }))
  assert.deepEqual(github.rate(), { known: false, remaining: null, reset: null, limit: null })

  await assert.rejects(github.searchRepositories(123), TypeError)
  await assert.rejects(github.getRepo(null), TypeError)

  const empty = await github.searchRepositories('   ')
  assert.equal(empty.ok, false)
  assert.equal(empty.error.code, 'invalid-query')

  const invalidRepo = await github.getRepo('not-a-repo')
  assert.equal(invalidRepo.ok, false)
  assert.equal(invalidRepo.error.code, 'invalid-repo')
})
