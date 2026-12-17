import test from 'node:test'
import assert from 'node:assert/strict'
import { parseGitHubUrl, planFor, describePlan, globMatch, slugOf } from '../lib/parse.mjs'

test('parses repo, blob, tree, raw and shorthand', () => {
  const repo = parseGitHubUrl('https://github.com/octocat/Hello-World')
  assert.equal(repo.kind, 'repo')
  assert.equal(repo.owner, 'octocat')
  assert.equal(repo.repo, 'Hello-World')

  const blob = parseGitHubUrl('https://github.com/octocat/Hello-World/blob/master/src/a.txt')
  assert.equal(blob.kind, 'file')
  assert.equal(blob.ref, 'master')
  assert.equal(blob.path, 'src/a.txt')

  const tree = parseGitHubUrl('https://github.com/octocat/Hello-World/tree/dev/src/lib')
  assert.equal(tree.kind, 'tree')
  assert.equal(tree.ref, 'dev')
  assert.equal(tree.path, 'src/lib')

  const raw = parseGitHubUrl('https://raw.githubusercontent.com/octocat/Hello-World/main/README.md')
  assert.equal(raw.kind, 'file')
  assert.equal(raw.ref, 'main')
  assert.equal(raw.path, 'README.md')

  const short = parseGitHubUrl('octocat/Hello-World@dev')
  assert.equal(short.kind, 'repo')
  assert.equal(short.ref, 'dev')
})

test('parses releases, archives, gists and api contents', () => {
  const tag = parseGitHubUrl('https://github.com/o/r/releases/tag/v1.2.3')
  assert.equal(tag.kind, 'release')
  assert.equal(tag.ref, 'v1.2.3')

  const asset = parseGitHubUrl('https://github.com/o/r/releases/download/v1.2.3/app.zip')
  assert.equal(asset.kind, 'release-asset')
  assert.equal(asset.ref, 'v1.2.3')
  assert.equal(asset.asset, 'app.zip')

  const archive = parseGitHubUrl('https://github.com/o/r/archive/refs/heads/main.zip')
  assert.equal(archive.kind, 'archive')
  assert.equal(archive.ref, 'main')
  assert.equal(archive.format, 'zip')

  const codeload = parseGitHubUrl('https://codeload.github.com/o/r/zip/refs/heads/main')
  assert.equal(codeload.kind, 'archive')
  assert.equal(codeload.ref, 'main')

  const gist = parseGitHubUrl('https://gist.github.com/user/aa5a315d61ae9438b18d')
  assert.equal(gist.kind, 'gist')
  assert.equal(gist.gistId, 'aa5a315d61ae9438b18d')

  const api = parseGitHubUrl('https://api.github.com/repos/o/r/contents/src?ref=dev')
  assert.equal(api.kind, 'api')
  assert.equal(api.ref, 'dev')
  assert.equal(api.path, 'src')
})

test('rejects non-GitHub and insecure URLs', () => {
  assert.throws(() => parseGitHubUrl('https://example.com/o/r'), (error) => error.code === 'github/host-not-allowed')
  assert.throws(() => parseGitHubUrl('http://github.com/o/r'), (error) => error.code === 'github/insecure-url')
  assert.throws(() => parseGitHubUrl('not a url'), (error) => error.code === 'github/invalid-url')
})

test('auto plan picks raw/api/archive/release/gist', () => {
  const raw = planFor(parseGitHubUrl('https://github.com/o/r/blob/main/a.txt'))
  assert.equal(raw.mode, 'raw')
  assert.equal(raw.path, 'a.txt')

  const archive = planFor(parseGitHubUrl('https://github.com/o/r/tree/main/src'))
  assert.equal(archive.mode, 'archive')
  assert.equal(archive.path, 'src')

  const release = planFor(parseGitHubUrl('https://github.com/o/r/releases/tag/v1'))
  assert.equal(release.mode, 'release')
  assert.equal(release.ref, 'v1')

  const gist = planFor(parseGitHubUrl('https://gist.github.com/u/abc'))
  assert.equal(gist.mode, 'gist')

  assert.throws(() => planFor(parseGitHubUrl('https://github.com/o/r'), { mode: 'raw' }), (error) => error.code === 'github/invalid-path')
  assert.throws(() => planFor(parseGitHubUrl('https://github.com/o/r'), { mode: 'nope' }), (error) => error.code === 'github/invalid-mode')
})

test('glob matching and slugs', () => {
  assert.equal(globMatch('*.zip', 'tool.zip'), true)
  assert.equal(globMatch('*.zip', 'tool.tar.gz'), false)
  assert.equal(globMatch('app-?.txt', 'app-1.txt'), true)
  const plan = planFor(parseGitHubUrl('https://github.com/o/r/tree/main/src'))
  assert.equal(slugOf(plan), 'o-r-main')
  assert.ok(describePlan(plan).includes('zip'))
})
