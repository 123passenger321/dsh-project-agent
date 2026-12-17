import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { makeZip, makeTempDir, removeDir } from './helpers.mjs'
import { listZipEntries, extractZipBuffer } from '../lib/zip.mjs'

test('reads central directory and extracts a subpath', async () => {
  const buffer = makeZip([
    { name: 'repo-main/src/a.txt', data: 'A' },
    { name: 'repo-main/src/sub/b.txt', data: 'BB' },
    { name: 'repo-main/README.md', data: 'README' },
  ])
  const entries = listZipEntries(buffer)
  assert.equal(entries.length, 3)
  assert.equal(entries[0].name, 'repo-main/src/a.txt')
  assert.equal(entries[0].uncompressedSize, 1)

  const dir = await makeTempDir()
  try {
    const files = await extractZipBuffer(buffer, dir, { subpath: 'src' })
    assert.deepEqual(files.map((file) => file.path).sort(), ['a.txt', 'sub/b.txt'])
    assert.equal(await fsp.readFile(path.join(dir, 'a.txt'), 'utf8'), 'A')
    assert.equal(await fsp.readFile(path.join(dir, 'sub', 'b.txt'), 'utf8'), 'BB')
    await assert.rejects(fsp.access(path.join(dir, 'README.md')))
  } finally {
    await removeDir(dir)
  }
})

test('drops path traversal entries', async () => {
  const buffer = makeZip([
    { name: 'repo-main/ok.txt', data: 'OK' },
    { name: 'repo-main/../evil.txt', data: 'EVIL' },
  ])
  const dir = await makeTempDir()
  try {
    const files = await extractZipBuffer(buffer, dir)
    assert.deepEqual(files.map((file) => file.path), ['ok.txt'])
    await assert.rejects(fsp.access(path.join(dir, 'evil.txt')))
    await assert.rejects(fsp.access(path.join(path.dirname(dir), 'evil.txt')))
  } finally {
    await removeDir(dir)
  }
})

test('reports corrupt archives', () => {
  assert.throws(() => listZipEntries(Buffer.from('not a zip file at all')), (error) => error.code === 'github/invalid-zip')
})

test('refuses to overwrite by default', async () => {
  const buffer = makeZip([{ name: 'repo-main/a.txt', data: 'A' }])
  const dir = await makeTempDir()
  try {
    await extractZipBuffer(buffer, dir)
    await assert.rejects(extractZipBuffer(buffer, dir), (error) => error.code === 'github/file-exists')
  } finally {
    await removeDir(dir)
  }
})
