/**
 * sources.mjs 单元测试（W1）。
 *
 * 覆盖：索引校验/版本选择/installSpec、索引加载与缓存、hub README 解析与加载、
 * 候选合并、三路发现（含失败保底、owner 过滤、截断）以及常量重导出。
 * 全部离线：使用 helpers.fakeFetch + fixtures。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_INDEXES,
  DEFAULT_HUBS,
  loadIndex,
  validateIndex,
  candidateFromIndexEntry,
  loadHub,
  parseHubReadme,
  discoverCandidates,
  mergeCandidates,
} from '../lib/sources.mjs'
import { DEFAULT_INDEXES as CONFIG_INDEXES, DEFAULT_HUBS as CONFIG_HUBS } from '../lib/config.mjs'
import {
  fakeDeps,
  fakeFetch,
  jsonResponse,
  jsonResponseOf,
  textResponse,
  rateHeaders,
  loadJsonFixture,
  loadFixture,
  makeIndex,
  makeIndexEntry,
  makeNeed,
} from './helpers.mjs'

const HUB = 'awesome-dsh-plugin/awesome-dsh-plugin'

/** 读取共享 fixture：market-index.json。 */
async function marketIndex() {
  return loadJsonFixture('market-index.json')
}

/** 读取共享 fixture：hub-readme.md。 */
async function hubReadme() {
  return loadFixture('hub-readme.md')
}

/** 一条能通过格式校验的完整索引响应。 */
function indexResponse(json, headers = rateHeaders(50)) {
  return jsonResponse(json, { headers })
}

test('常量：DEFAULT_INDEXES / DEFAULT_HUBS 来自 config.mjs 的重导出', () => {
  assert.deepEqual(DEFAULT_INDEXES, CONFIG_INDEXES)
  assert.deepEqual(DEFAULT_HUBS, CONFIG_HUBS)
  assert.ok(Array.isArray(DEFAULT_INDEXES) && DEFAULT_INDEXES.length > 0)
  assert.ok(DEFAULT_INDEXES.every((url) => /^https?:\/\//.test(url)))
  assert.ok(Array.isArray(DEFAULT_HUBS) && DEFAULT_HUBS.length > 0)
  assert.ok(DEFAULT_HUBS.every((repo) => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)))
})

test('validateIndex：合法索引通过，顶层非法报 invalid-index，坏条目跳过并记 errors', async () => {
  const json = await marketIndex()
  const valid = validateIndex(json)
  assert.equal(valid.ok, true)
  assert.equal(valid.value.format, 1)
  assert.equal(valid.value.plugins.length, 2, 'fixture 里 1 条坏条目应被跳过')
  assert.equal(valid.value.errors.length, 1)
  assert.equal(valid.value.errors[0].code, 'missing-versions')
  assert.ok(valid.value.categories.memory, 'categories 应保留 metadata.categories')

  assert.equal(validateIndex(null).error.code, 'invalid-index')
  assert.equal(validateIndex({ plugins: [] }).error.code, 'invalid-index')
  assert.equal(validateIndex({ format: 1, plugins: {} }).error.code, 'invalid-index')
  assert.equal(validateIndex({ format: 1, plugins: [null, { name: 'x', versions: [] }] }).value.plugins.length, 0)
})

test('candidateFromIndexEntry：npm / git 的 installSpec 与字段映射', async () => {
  const json = await marketIndex()
  const npmCandidate = candidateFromIndexEntry(json.plugins[0], 'https://cdn.test/index.json', json.title)
  assert.equal(npmCandidate.id, 'index:@test/dsh-project-memory')
  assert.equal(npmCandidate.kind, 'index')
  assert.equal(npmCandidate.fullName, 'bob/dsh-project-memory')
  assert.equal(npmCandidate.owner, 'bob')
  assert.equal(npmCandidate.name, '@test/dsh-project-memory')
  assert.equal(npmCandidate.installSpec, '@test/dsh-project-memory@0.3.1')
  assert.deepEqual(npmCandidate.source, { type: 'npm', version: '0.3.1' })
  assert.equal(npmCandidate.category, 'memory')
  assert.equal(npmCandidate.description.zh, '为 dsh 提供项目级持久记忆：会话待办与读过的文件自动沉淀为跨会话任务记录，任务与文件自动关联。')
  assert.ok(npmCandidate.description.en.includes('Project memory'))
  assert.equal(npmCandidate.indexUrl, 'https://cdn.test/index.json')
  assert.equal(npmCandidate.discoveredBy, 'index')

  const gitCandidate = candidateFromIndexEntry(json.plugins[1], 'https://cdn.test/index.json', json.title)
  assert.equal(gitCandidate.fullName, 'alice/dsh-web-agent')
  // 默认选择最高版本 1.2.0，并按 git 规则拼 installSpec。
  assert.equal(gitCandidate.source.version, '1.2.0')
  assert.equal(
    gitCandidate.installSpec,
    `git+https://github.com/alice/dsh-web-agent.git#${'b'.repeat(40)}&path:/packages/plugin`,
  )

  // defaultVersion 优先于最高版本。
  const preferred = candidateFromIndexEntry(
    makeIndexEntry({
      defaultVersion: '0.2.0',
      versions: [
        { version: '0.3.1', source: { type: 'npm' } },
        { version: '0.2.0', source: { type: 'npm' } },
      ],
    }),
    'https://cdn.test/index.json',
    'Test',
  )
  assert.equal(preferred.source.version, '0.2.0')
  assert.equal(preferred.installSpec, '@test/dsh-project-memory@0.2.0')

  // 非法 git source：候选保留，但 installSpec 为 null。
  const badGit = candidateFromIndexEntry(
    makeIndexEntry({ versions: [{ version: '1.0.0', source: { type: 'git', url: 'http://insecure/x.git', commit: 'zzz' } }] }),
    'https://cdn.test/index.json',
    'Test',
  )
  assert.ok(badGit)
  assert.equal(badGit.installSpec, null)

  // 必填缺失 → null。
  assert.equal(candidateFromIndexEntry({ name: 'x' }, 'u', 't'), null)
  assert.equal(candidateFromIndexEntry({ versions: [] }, 'u', 't'), null)
  assert.equal(candidateFromIndexEntry({ name: 'x', versions: [{ version: '1.0.0', source: { type: 'tar' } }] }, 'u', 't'), null)
})

test('loadIndex：成功、缓存命中、JSON 损坏、404', async () => {
  const json = await marketIndex()
  const fetchImpl = fakeFetch([['index.json', indexResponse(json)]])
  const deps = fakeDeps({ fetch: fetchImpl })

  const first = await loadIndex('https://cdn.test/index.json', deps, {})
  assert.equal(first.ok, true)
  assert.equal(first.entries.length, 2)
  assert.equal(first.errors.length, 1)
  assert.equal(first.cached, false)
  assert.equal(typeof first.fetchedAt, 'string')
  assert.ok(Number.isFinite(Date.parse(first.fetchedAt)))

  const second = await loadIndex('https://cdn.test/index.json', deps, {})
  assert.equal(second.ok, true)
  assert.equal(second.cached, true)
  assert.equal(fetchImpl.count('index.json'), 1, '缓存命中后不应再发请求')

  const brokenFetch = fakeFetch([['index.json', textResponse('{not json')]])
  const broken = await loadIndex('https://cdn.test/index.json', fakeDeps({ fetch: brokenFetch }), {})
  assert.equal(broken.ok, false)
  assert.equal(broken.error.code, 'invalid-index')

  const missingFetch = fakeFetch([['missing.json', jsonResponseOf(404, { message: 'Not Found' })]])
  const missing = await loadIndex('https://cdn.test/missing.json', fakeDeps({ fetch: missingFetch }), {})
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'not-found')

  await assert.rejects(loadIndex(123, deps, {}), TypeError)
})

test('loadIndex：deps.buildGitSpec 可注入，覆盖默认 installSpec', async () => {
  const json = await marketIndex()
  const deps = fakeDeps({ fetch: fakeFetch([['index.json', indexResponse(json)]]) })
  deps.buildGitSpec = () => 'git+https://injected.test/repo.git#' + 'f'.repeat(40)
  const result = await loadIndex('https://cdn.test/index.json', deps, {})
  assert.equal(result.ok, true)
  const gitCandidate = result.entries.find((entry) => entry.name === 'dsh-web-agent')
  assert.equal(gitCandidate.installSpec, 'git+https://injected.test/repo.git#' + 'f'.repeat(40))
})

test('parseHubReadme：提取链接、排除自身/聚合/路径链接、按行生成描述', async () => {
  const readme = await hubReadme()
  const { entries, stats } = parseHubReadme(readme, HUB)
  assert.deepEqual(
    entries.map((entry) => entry.fullName),
    ['bob/dsh-project-memory', 'carol/dsh-brain', 'alice/dsh-web-agent'],
  )
  assert.equal(stats.links, 7, 'fixture 里共有 7 个 github 链接')
  assert.equal(stats.kept, 3)
  assert.equal(stats.truncated, false)
  assert.equal(entries[0].id, 'hub:bob/dsh-project-memory')
  assert.equal(entries[0].kind, 'hub')
  assert.equal(entries[0].owner, 'bob')
  assert.equal(entries[0].name, 'dsh-project-memory')
  assert.equal(entries[0].description.en, 'Project memory for dsh sessions.')
  assert.deepEqual(entries[0].hubRepos, [HUB])
  assert.equal(entries[0].installSpec, null)
  assert.equal(entries[0].discoveredBy, 'hub')

  // 重复链接去重；自引用被忽略。
  const duplicated = parseHubReadme(
    [
      '- [bob/dsh-project-memory](https://github.com/bob/dsh-project-memory) - first',
      '- [bob/dsh-project-memory](https://github.com/bob/dsh-project-memory) - second',
      `- [self](${`https://github.com/${HUB}`}) - self list`,
    ].join('\n'),
    HUB,
  )
  assert.equal(duplicated.stats.kept, 1)
  assert.equal(duplicated.entries[0].description.en, 'first')

  assert.throws(() => parseHubReadme(null, HUB), TypeError)
})

test('loadHub：先 main 再 master 抓 README、缓存、截断统计', async () => {
  const readme = await hubReadme()
  const repoPayload = {
    full_name: HUB,
    owner: { login: 'awesome-dsh-plugin' },
    name: 'awesome-dsh-plugin',
    description: 'curated list',
    default_branch: 'main',
    html_url: `https://github.com/${HUB}`,
  }
  const fetchImpl = fakeFetch([
    [/raw\.githubusercontent\.com\/awesome-dsh-plugin\/awesome-dsh-plugin\/main\/README\.md/, jsonResponseOf(404, { message: 'Not Found' })],
    [/raw\.githubusercontent\.com\/awesome-dsh-plugin\/awesome-dsh-plugin\/master\/README\.md/, textResponse(readme)],
    [`/repos/${HUB}`, jsonResponse(repoPayload, { headers: rateHeaders(40) })],
  ])
  const deps = fakeDeps({ fetch: fetchImpl })

  const hub = await loadHub(HUB, deps, {})
  assert.equal(hub.ok, true)
  assert.equal(hub.repo.fullName, HUB)
  assert.equal(hub.entries.length, 3)
  assert.equal(hub.stats.kept, 3)
  assert.equal(hub.stats.truncated, false)
  assert.ok(hub.entries.every((entry) => entry.hubRepos.includes(HUB)))
  assert.equal(hub.cached, false)

  const cached = await loadHub(HUB, deps, {})
  assert.equal(cached.cached, true)

  // README 超过上限：stats.truncated=true（文本仍能解析出前部链接）。
  const longReadme = `${readme}\n${'x'.repeat(20000)}`
  const longDeps = fakeDeps({
    fetch: fakeFetch([
      [/raw\.githubusercontent\.com\/awesome-dsh-plugin\/awesome-dsh-plugin\/main\/README\.md/, textResponse(longReadme)],
      [`/repos/${HUB}`, jsonResponse(repoPayload)],
    ]),
  })
  const longHub = await loadHub(HUB, longDeps, { hubMaxBytes: 16 * 1024 })
  assert.equal(longHub.ok, true)
  assert.equal(longHub.stats.truncated, true)

  const bad = await loadHub('not-a-repo', deps, {})
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'invalid-hub')
})

test('mergeCandidates：按 fullName 去重、hubRepos/labels 并集、补全 installSpec', async () => {
  const base = {
    id: 'index:@test/dsh-project-memory',
    kind: 'index',
    fullName: 'bob/dsh-project-memory',
    owner: 'bob',
    name: '@test/dsh-project-memory',
    title: 'bob/dsh-project-memory',
    description: { en: 'Project memory' },
    keywords: ['memory'],
    labels: [],
    stars: 42,
    updatedAt: null,
    homepage: null,
    repositoryUrl: null,
    installSpec: '@test/dsh-project-memory@0.3.1',
    source: { type: 'npm', version: '0.3.1' },
    indexUrl: 'https://cdn.test/index.json',
    hubRepos: [],
    discoveredBy: 'index',
  }
  const hubEntry = {
    ...base,
    id: 'hub:bob/dsh-project-memory',
    kind: 'hub',
    installSpec: null,
    indexUrl: null,
    keywords: ['session', 'memory'],
    labels: ['official'],
    hubRepos: [HUB],
    description: { zh: '项目记忆' },
  }
  const merged = mergeCandidates([[base], [hubEntry], [null, { name: 'no-fullname', fullName: '', installSpec: 'x@1' }]])
  assert.equal(merged.length, 2)
  const bob = merged[0]
  assert.equal(bob.id, 'index:@test/dsh-project-memory', '保留先出现候选的 id')
  assert.deepEqual(bob.hubRepos, [HUB])
  assert.deepEqual(bob.labels, ['official'])
  assert.deepEqual(bob.keywords, ['memory', 'session'])
  assert.equal(bob.installSpec, '@test/dsh-project-memory@0.3.1')
  assert.deepEqual(bob.description, { en: 'Project memory', zh: '项目记忆' })
  assert.equal(merged[1].fullName, '')
  assert.deepEqual(mergeCandidates([]), [])
  assert.deepEqual(mergeCandidates(undefined), [])
})

test('discoverCandidates：三路来源、失败保底、去重、排序与截断', async () => {
  const json = await marketIndex()
  const readme = await hubReadme()
  const fetchImpl = fakeFetch([
    [/raw\.githubusercontent\.com\/awesome-dsh-plugin\/awesome-dsh-plugin\/main\/README\.md/, textResponse(readme)],
    [`/repos/${HUB}`, jsonResponse({ full_name: HUB, owner: { login: 'awesome-dsh-plugin' }, name: 'awesome-dsh-plugin', default_branch: 'main', html_url: `https://github.com/${HUB}` })],
    ['index.json', indexResponse(json)],
    ['/search/repositories', jsonResponseOf(500, { message: 'server down' })],
  ])
  const deps = fakeDeps({ fetch: fetchImpl })
  const need = makeNeed()
  const config = { indexes: ['https://cdn.test/index.json'], hubs: [HUB], maxCandidates: 12 }

  const result = await discoverCandidates(need, deps, config)
  assert.equal(result.ok, true)
  assert.ok(Array.isArray(result.candidates))
  assert.ok(Array.isArray(result.sources))
  assert.ok(Array.isArray(result.errors))
  assert.deepEqual(result.rate, { known: false, remaining: null, reset: null, limit: null })

  const kinds = result.sources.map((source) => source.kind)
  assert.ok(kinds.includes('index'))
  assert.ok(kinds.includes('github'))
  assert.ok(kinds.includes('hub'))
  // GitHub 500 失败被记录但不影响整体。
  assert.ok(result.errors.some((error) => error.source.includes('github:')))
  assert.equal(result.candidates.length, 3, 'index 2 + hub 3，其中 bob/alice 去重 → 3')

  const bob = result.candidates.find((candidate) => candidate.fullName === 'bob/dsh-project-memory')
  assert.ok(bob)
  assert.deepEqual(bob.hubRepos, [HUB], '索引与 hub 提到的同一仓库应合并 hubRepos')
  assert.ok(bob.prematch, '候选应带 prematch')
  assert.ok(bob.prematch.relevance > 0.5, `memory 候选 relevance=${bob.prematch.relevance}`)
  assert.ok(bob.prematch.matched.length > 0)

  // relevance 降序：memory 相关候选排在前面。
  for (let i = 1; i < result.candidates.length; i += 1) {
    assert.ok(
      result.candidates[i - 1].prematch.relevance >= result.candidates[i].prematch.relevance,
      '候选未按 prematch.relevance 降序',
    )
  }

  // 截断。
  const limited = await discoverCandidates(need, deps, { ...config, maxCandidates: 1 })
  assert.equal(limited.candidates.length, 1)

  // owner 过滤。
  const blocked = await discoverCandidates(need, deps, { ...config, blockedOwners: ['bob'] })
  assert.ok(blocked.candidates.every((candidate) => candidate.owner !== 'bob'))
  const allowed = await discoverCandidates(need, deps, { ...config, allowedOwners: ['carol'] })
  assert.ok(allowed.candidates.length > 0)
  assert.ok(allowed.candidates.every((candidate) => candidate.owner === 'carol'))

  await assert.rejects(discoverCandidates(null, deps, config), TypeError)
})

test('discoverCandidates：显式空 sources 时无来源也返回 ok 空结果', async () => {
  const result = await discoverCandidates(makeNeed(), fakeDeps({ fetch: fakeFetch([]) }), {
    indexes: [],
    hubs: [],
    maxSearchQueries: 0,
    maxCandidates: 12,
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.candidates, [])
  assert.deepEqual(result.sources, [])
  assert.deepEqual(result.errors, [])
  assert.equal(result.rate.known, false)

  // 未给 config 时使用默认索引/精选列表（这里是空路由，必然失败，但整体仍 ok）。
  const withDefaults = await discoverCandidates(makeNeed(), fakeDeps({ fetch: fakeFetch([]) }), {})
  assert.equal(withDefaults.ok, true)
  assert.ok(withDefaults.errors.length > 0, '默认来源全部失败时应记录 errors 而不是抛错')
})
