import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { startMockGitHub, basesOf, makeTempDir, removeDir } from './helpers.mjs'
import { parseGitHubUrl, planFor } from '../lib/parse.mjs'
import { downloadPlan, MANIFEST_NAME } from '../lib/download.mjs'
import { createHttpClient } from '../lib/http.mjs'

let mock
let bases
const dirs = []

before(async () => {
  mock = await startMockGitHub()
  bases = basesOf(mock)
})

after(async () => {
  await mock.close()
  for (const dir of dirs) await removeDir(dir)
})

async function newDir() {
  const dir = await makeTempDir()
  dirs.push(dir)
  return dir
}

function planOf(url, extra = {}) {
  return planFor(parseGitHubUrl(url), extra)
}

function options(dir, extra = {}) {
  return {
    destDir: dir,
    http: createHttpClient({ retries: 0 }),
    bases,
    allowInsecure: true,
    overwrite: false,
    ...extra,
  }
}

test('raw strategy downloads one file and writes a manifest', async () => {
  const dir = await newDir()
  const result = await downloadPlan(planOf('https://github.com/o/r/blob/main/src/a.txt'), options(dir))
  assert.equal(result.fileCount, 1)
  assert.equal(await fsp.readFile(path.join(dir, 'a.txt'), 'utf8'), 'hello raw\n')
  const manifest = JSON.parse(await fsp.readFile(path.join(dir, MANIFEST_NAME), 'utf8'))
  assert.equal(manifest.mode, 'raw')
  assert.equal(manifest.files[0].path, 'a.txt')
  assert.equal(manifest.files[0].sha256.length, 64)
})

test('api strategy downloads a single file', async () => {
  const dir = await newDir()
  const result = await downloadPlan(planOf('https://api.github.com/repos/o/r/contents/a.txt'), options(dir))
  assert.equal(result.strategy, 'api-file')
  assert.equal(await fsp.readFile(path.join(dir, 'a.txt'), 'utf8'), 'hello api\n')
})

test('api strategy mirrors a directory through the trees API', async () => {
  const dir = await newDir()
  const result = await downloadPlan(planOf('https://github.com/o/r/tree/main/src', { mode: 'api' }), options(dir))
  assert.deepEqual(result.files.map((file) => file.path).sort(), ['a.txt', path.join('sub', 'b.txt').split(path.sep).join('/')])
  assert.equal(await fsp.readFile(path.join(dir, 'a.txt'), 'utf8'), 'hello api\n')
  assert.equal(await fsp.readFile(path.join(dir, 'sub', 'b.txt'), 'utf8'), 'api b\n')
})

test('archive strategy extracts only the requested subpath', async () => {
  const dir = await newDir()
  const result = await downloadPlan(planOf('https://github.com/o/r/tree/main/src', { mode: 'archive' }), options(dir))
  assert.equal(result.strategy, 'archive')
  assert.deepEqual(result.files.map((file) => file.path).sort(), ['a.txt', 'sub/b.txt'])
  assert.equal(await fsp.readFile(path.join(dir, 'a.txt'), 'utf8'), 'zip a\n')
  await assert.rejects(fsp.access(path.join(dir, 'README.md')))
})

test('archive strategy can keep the zip instead of extracting', async () => {
  const dir = await newDir()
  const result = await downloadPlan(planOf('https://github.com/o/r/archive/refs/heads/main.zip', { extract: false }), options(dir))
  assert.equal(result.fileCount, 1)
  assert.ok(result.files[0].path.endsWith('.zip'))
  const buffer = await fsp.readFile(path.join(dir, result.files[0].path))
  assert.equal(buffer.subarray(0, 2).toString('utf8'), 'PK')
})

test('release strategy filters assets by glob', async () => {
  const dir = await newDir()
  const result = await downloadPlan(planOf('https://github.com/o/r/releases/latest', { asset: '*.zip' }), options(dir))
  assert.equal(result.strategy, 'release')
  assert.deepEqual(result.files.map((file) => file.path), ['tool.zip'])
  assert.equal(await fsp.readFile(path.join(dir, 'tool.zip'), 'utf8'), 'ASSET')
})

test('gist strategy downloads all files into a gist folder', async () => {
  const dir = await newDir()
  const result = await downloadPlan(planOf('https://gist.github.com/user/g1'), options(dir))
  assert.equal(result.strategy, 'gist')
  assert.equal(await fsp.readFile(path.join(dir, 'gist-g1', 'a.txt'), 'utf8'), 'gist a\n')
  assert.equal(await fsp.readFile(path.join(dir, 'gist-g1', 'b.txt'), 'utf8'), 'gist b\n')
})

test('missing files surface github/not-found', async () => {
  const dir = await newDir()
  await assert.rejects(downloadPlan(planOf('https://github.com/o/r/blob/main/missing.txt'), options(dir)), (error) => error.code === 'github/not-found')
})

test('existing files are refused unless overwrite is set', async () => {
  const dir = await newDir()
  await downloadPlan(planOf('https://github.com/o/r/blob/main/src/a.txt'), options(dir))
  await assert.rejects(downloadPlan(planOf('https://github.com/o/r/blob/main/src/a.txt'), options(dir)), (error) => error.code === 'github/file-exists')
  const again = await downloadPlan(planOf('https://github.com/o/r/blob/main/src/a.txt'), options(dir, { overwrite: true }))
  assert.equal(again.fileCount, 1)
})

test('token is sent as an authorization header', async () => {
  const dir = await newDir()
  const http = createHttpClient({ token: 'test-token-123', retries: 0 })
  await downloadPlan(planOf('https://github.com/o/r/blob/main/a.txt'), options(dir, { http }))
  const call = mock.calls.filter((item) => item.path === '/raw/o/r/main/a.txt').pop()
  assert.equal(call.auth, 'Bearer test-token-123')
})
test('raw falls back to the contents API when the raw host is unreachable', async () => {
  const dir = await newDir()
  const http = createHttpClient({ retries: 0 })
  const result = await downloadPlan(
    planOf('https://github.com/o/r/blob/main/a.txt'),
    { destDir: dir, http, bases: { ...bases, raw: 'http://127.0.0.1:1' }, allowInsecure: true },
  )
  assert.equal(result.strategy, 'raw-api')
  assert.equal(await fsp.readFile(path.join(dir, 'a.txt'), 'utf8'), 'hello api\n')
})

test('git mode falls back to archive when git cannot spawn', async (t) => {
  const { spawn } = await import('node:child_process')
  const canSpawn = await new Promise((resolve) => {
    try {
      const child = spawn('git', ['--version'])
      child.on('error', () => resolve(false))
      child.on('close', () => resolve(true))
    } catch {
      resolve(false)
    }
  })
  if (canSpawn) {
    t.skip('git spawning is allowed in this environment')
    return
  }
  const dir = await newDir()
  const result = await downloadPlan(planOf('https://github.com/o/r', { mode: 'git' }), options(dir))
  assert.equal(result.strategy, 'archive-fallback')
  assert.ok(result.files.some((file) => file.path === 'README.md'))
})
