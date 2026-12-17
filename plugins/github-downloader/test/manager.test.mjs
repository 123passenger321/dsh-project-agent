import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { startMockGitHub, basesOf, makeTempDir, removeDir } from './helpers.mjs'
import { createManager } from '../lib/manager.mjs'

test('manager queues a job, completes it and persists history', async () => {
  const mock = await startMockGitHub()
  const home = await makeTempDir()
  const dest = await makeTempDir()
  const manager = createManager({ homeDir: home, config: { dest, baseUrls: basesOf(mock), concurrency: 1 } })
  try {
    const job = await manager.start({ url: 'https://github.com/o/r/blob/main/a.txt', dest })
    assert.ok(['queued', 'resolving', 'downloading'].includes(job.status))
    const done = await manager.waitForJob(job.id, { timeoutMs: 15000 })
    assert.equal(done.status, 'completed')
    assert.equal(await fsp.readFile(path.join(dest, 'a.txt'), 'utf8'), 'hello raw\n')
    const state = await manager.state()
    assert.equal(state.jobs[0].status, 'completed')
    assert.equal(state.config.dest, dest)
    assert.equal(state.config.hasToken, false)
    const saved = JSON.parse(await fsp.readFile(path.join(home, 'github-downloader', 'jobs.json'), 'utf8'))
    assert.equal(saved.jobs[0].status, 'completed')
    assert.equal(saved.jobs[0].url, 'https://github.com/o/r/blob/main/a.txt')
  } finally {
    await manager.shutdown()
    await mock.close()
    await removeDir(home)
    await removeDir(dest)
  }
})

test('manager rejects invalid destinations and reports cancelled jobs', async () => {
  const home = await makeTempDir()
  const manager = createManager({ homeDir: home, config: { dest: path.join(home, 'dl') } })
  try {
    await assert.rejects(manager.start({ url: 'https://github.com/o/r/blob/main/a.txt', dest: 'relative/dir' }), (error) => error.code === 'github/invalid-dest')
    await assert.rejects(manager.cancel('missing-id'), (error) => error.code === 'github/job-not-found')
  } finally {
    await manager.shutdown()
    await removeDir(home)
  }
})
