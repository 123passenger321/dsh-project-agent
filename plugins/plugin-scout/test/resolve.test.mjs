/**
 * resolve.mjs 测试：安装规格 / 仓库地址 / 版本兼容 / HEAD / 调用目标。
 * 全部离线，不联网。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildGitSpec,
  checkCompatibility,
  normalizeRepoUrl,
  pickInvocationTargets,
  resolveHead,
  safeBuildGitSpec,
} from '../lib/resolve.mjs'

const SHA = 'a'.repeat(40)
const SHA_UPPER = 'A'.repeat(40)

test('buildGitSpec：固定 40 位提交并支持子目录', () => {
  assert.equal(
    buildGitSpec({ url: 'https://github.com/alice/dsh-web-agent.git', commit: SHA }),
    `git+https://github.com/alice/dsh-web-agent.git#${SHA}`,
  )
  // 无 .git 后缀、结尾斜杠、git+ 前缀都归一化到同一结果。
  assert.equal(
    buildGitSpec({ url: 'git+https://github.com/alice/dsh-web-agent/', commit: SHA }),
    `git+https://github.com/alice/dsh-web-agent.git#${SHA}`,
  )
  // 大写 SHA 统一小写。
  assert.equal(
    buildGitSpec({ url: 'https://github.com/alice/dsh-web-agent', commit: SHA_UPPER }),
    `git+https://github.com/alice/dsh-web-agent.git#${SHA}`,
  )
  // 子目录：'./packages/plugin/' → &path:/packages/plugin。
  assert.equal(
    buildGitSpec({ url: 'https://github.com/alice/dsh-web-agent.git', commit: SHA, path: './packages/plugin/' }),
    `git+https://github.com/alice/dsh-web-agent.git#${SHA}&path:/packages/plugin`,
  )
  // 根目录（''）不追加 path。
  assert.equal(
    buildGitSpec({ url: 'https://github.com/alice/dsh-web-agent.git', commit: SHA, path: '' }),
    `git+https://github.com/alice/dsh-web-agent.git#${SHA}`,
  )
})

test('buildGitSpec：非法输入抛 TypeError，safeBuildGitSpec 返回 null', () => {
  assert.throws(() => buildGitSpec({ url: 'http://github.com/a/b', commit: SHA }), TypeError)
  assert.throws(() => buildGitSpec({ url: 'git@github.com:a/b.git', commit: SHA }), TypeError)
  assert.throws(() => buildGitSpec({ url: 'https://github.com/a/b', commit: 'abc123' }), TypeError)
  assert.throws(() => buildGitSpec({ url: 'https://github.com/a/b', commit: SHA, path: '../etc' }), TypeError)
  assert.throws(() => buildGitSpec({ url: 'https://github.com/a/b', commit: SHA, path: '/abs/path' }), TypeError)
  assert.throws(() => buildGitSpec(), TypeError)

  assert.equal(safeBuildGitSpec({ url: 'http://x/a/b', commit: SHA }), null)
  assert.equal(safeBuildGitSpec({ url: 'https://github.com/a/b', commit: SHA }), `git+https://github.com/a/b.git#${SHA}`)
})

test('normalizeRepoUrl：兼容常见 GitHub 写法并拒绝非 GitHub', () => {
  const expected = { owner: 'alice', name: 'dsh-web-agent', fullName: 'alice/dsh-web-agent', htmlUrl: 'https://github.com/alice/dsh-web-agent' }
  assert.deepEqual(normalizeRepoUrl('https://github.com/alice/dsh-web-agent'), expected)
  assert.deepEqual(normalizeRepoUrl('https://github.com/alice/dsh-web-agent.git'), expected)
  assert.deepEqual(normalizeRepoUrl('https://github.com/alice/dsh-web-agent/'), expected)
  assert.deepEqual(normalizeRepoUrl('git+https://github.com/alice/dsh-web-agent.git'), expected)
  assert.deepEqual(normalizeRepoUrl('git@github.com:alice/dsh-web-agent.git'), expected)
  assert.deepEqual(normalizeRepoUrl('ssh://git@github.com/alice/dsh-web-agent.git'), expected)
  assert.deepEqual(normalizeRepoUrl('github.com/alice/dsh-web-agent'), expected)

  assert.equal(normalizeRepoUrl('https://gitlab.com/alice/dsh-web-agent'), null)
  assert.equal(normalizeRepoUrl('https://github.com/alice'), null)
  assert.equal(normalizeRepoUrl(''), null)
  assert.equal(normalizeRepoUrl(null), null)
  assert.equal(normalizeRepoUrl(42), null)
})

test('checkCompatibility：范围比较、未知与不兼容原因', () => {
  const pkg = (range) => ({ engines: range === undefined ? {} : { dsh: range } })

  assert.deepEqual(checkCompatibility(pkg('>=0.2.0'), '0.3.0'), { ok: true })
  assert.deepEqual(checkCompatibility(pkg('>=0.2.0'), '0.2.0'), { ok: true })
  const fail = checkCompatibility(pkg('>=0.2.0'), '0.1.0')
  assert.equal(fail.ok, false)
  assert.match(fail.reason, /需要 dsh >=0\.2\.0/)

  // 无 engines / 无运行时版本 / 无法解析 → unknown（ok:true）。
  assert.equal(checkCompatibility(pkg(undefined), '0.3.0').reason, 'unknown')
  assert.equal(checkCompatibility(pkg('>=0.2.0'), null).reason, 'unknown')
  assert.equal(checkCompatibility(pkg('>=0.2.0'), 'not-a-version').reason, 'unknown')
  assert.equal(checkCompatibility(pkg('部署环境'), '0.3.0').reason, 'unknown')

  // ^ / ~ / 精确 / 通配 / 复合范围。
  assert.equal(checkCompatibility(pkg('^1.2.0'), '1.9.9').ok, true)
  assert.equal(checkCompatibility(pkg('^1.2.0'), '2.0.0').ok, false)
  assert.equal(checkCompatibility(pkg('^0.2.0'), '0.2.9').ok, true)
  assert.equal(checkCompatibility(pkg('^0.2.0'), '0.3.0').ok, false)
  assert.equal(checkCompatibility(pkg('~1.2.3'), '1.2.9').ok, true)
  assert.equal(checkCompatibility(pkg('~1.2.3'), '1.3.0').ok, false)
  assert.equal(checkCompatibility(pkg('1.2.3'), '1.2.3').ok, true)
  assert.equal(checkCompatibility(pkg('1.2.3'), '1.2.4').ok, false)
  assert.equal(checkCompatibility(pkg('*'), '0.0.1').ok, true)
  assert.equal(checkCompatibility(pkg('>=1.0.0 <2.0.0'), '1.5.0').ok, true)
  assert.equal(checkCompatibility(pkg('>=1.0.0 <2.0.0'), '2.1.0').ok, false)
})

test('resolveHead：成功固定 40 位 SHA，失败透传错误码', async () => {
  const candidate = { fullName: 'bob/dsh-project-memory' }
  const okGithub = {
    async getHead(fullName) {
      assert.equal(fullName, 'bob/dsh-project-memory')
      return { ok: true, commit: { sha: SHA_UPPER, date: '2026-11-01T00:00:00.000Z' }, branch: 'main', rate: {} }
    },
  }
  const head = await resolveHead(okGithub, candidate)
  assert.equal(head.ok, true)
  assert.equal(head.commit, SHA) // 统一小写
  assert.equal(head.branch, 'main')

  // 缺失客户端。
  const noClient = await resolveHead(null, candidate)
  assert.equal(noClient.ok, false)
  assert.equal(noClient.error.code, 'github-unavailable')

  // GitHub 返回的错误透传。
  const notFound = await resolveHead({ async getHead() { return { ok: false, error: { code: 'not-found', message: 'x' } } } }, candidate)
  assert.equal(notFound.error.code, 'not-found')

  // 抛异常 → network。
  const throwing = await resolveHead({ async getHead() { throw new Error('boom') } }, candidate)
  assert.equal(throwing.error.code, 'network')

  // 非法候选 / 非法 SHA。
  const invalidCandidate = await resolveHead(okGithub, { fullName: 'not-a-full-name' })
  assert.equal(invalidCandidate.error.code, 'invalid-candidate')
  const shortSha = await resolveHead({ async getHead() { return { ok: true, commit: { sha: 'abc' }, branch: 'main' } } }, candidate)
  assert.equal(shortSha.error.code, 'protocol')
})

test('pickInvocationTargets：preferred 优先且过滤未声明项', () => {
  const inspection = { declaredTools: ['@test/memory/tools', '@test/memory/agent', '@test/memory/cli'] }
  const picked = pickInvocationTargets(inspection, ['@test/memory/agent', '@test/absent'])
  assert.equal(picked.primary, '@test/memory/agent')
  assert.deepEqual(picked.candidates, ['@test/memory/agent', '@test/memory/tools', '@test/memory/cli'])

  const fallback = pickInvocationTargets(inspection, [])
  assert.equal(fallback.primary, '@test/memory/tools')

  const empty = pickInvocationTargets({}, ['x'])
  assert.deepEqual(empty, { primary: null, candidates: [] })
})
