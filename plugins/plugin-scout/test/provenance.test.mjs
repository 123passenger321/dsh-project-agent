/**
 * provenance.mjs 测试：原子写 / 损坏恢复 / 覆盖 / 更新 / 删除 / 200 条上限 / 并发串行。
 * 只用 memoryFs（test/helpers.mjs），不碰真实磁盘。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { createLedger } from '../lib/provenance.mjs'
import { memoryFs } from './helpers.mjs'

const FILE = '/mem/plugin-scout/ledger.json'
const FIXED_NOW = 1_800_000_000_000

function makeEntry(overrides = {}) {
  return {
    name: '@test/dsh-project-memory',
    fullName: 'bob/dsh-project-memory',
    installSpec: '@test/dsh-project-memory@0.3.1',
    version: '0.3.1',
    commit: null,
    score: 82,
    verdict: 'huge',
    tools: ['@test/dsh-project-memory/tools'],
    installedAt: '2026-11-01T00:00:00.000Z',
    lastUsedAt: null,
    uses: 0,
    source: 'index',
    ...overrides,
  }
}

function makeLedger(initial = {}) {
  const fs = memoryFs(initial)
  const ledger = createLedger({ fs, file: FILE, now: () => FIXED_NOW })
  return { fs, ledger }
}

test('createLedger：file 必填（类型错误直接 throw）', () => {
  assert.throws(() => createLedger({}), TypeError)
  assert.throws(() => createLedger({ file: '' }), TypeError)
})

test('record + load：原子写（tmp 后再 rename）并补齐默认字段', async () => {
  const { fs, ledger } = makeLedger()

  const written = await ledger.record(makeEntry({ uses: undefined, lastUsedAt: undefined }))
  assert.equal(written.ok, true)
  assert.equal(written.entry.uses, 0)
  assert.equal(written.entry.lastUsedAt, null)
  assert.equal(written.entry.installedAt, '2026-11-01T00:00:00.000Z')

  // 文件内容已落盘，且写入顺序是「先 tmp 再 rename」，不存在直接写目标文件。
  assert.ok(fs.files.has(FILE))
  const ops = fs.log.map((item) => item.op)
  assert.ok(ops.includes('write'))
  assert.ok(ops.includes('rename'))
  assert.ok(fs.log.some((item) => item.op === 'write' && /\.tmp-/.test(item.path)))
  assert.ok(fs.log.some((item) => item.op === 'rename' && item.to === FILE))

  const loaded = await ledger.load()
  assert.equal(loaded.ok, true)
  assert.equal(loaded.entries.length, 1)
  assert.deepEqual(loaded.entries[0], written.entry)
  assert.deepEqual(loaded.warnings, [])

  // list 与 load 同形。
  const list = await ledger.list()
  assert.equal(list.ok, true)
  assert.equal(list.entries.length, 1)
})

test('record：同 name 覆盖；get 可取单条、不存在为 null', async () => {
  const { ledger } = makeLedger()
  await ledger.record(makeEntry({ score: 60, verdict: 'useful' }))
  await ledger.record(makeEntry({ score: 88, verdict: 'huge', note: '再次安装' }))

  const loaded = await ledger.load()
  assert.equal(loaded.entries.length, 1)
  assert.equal(loaded.entries[0].score, 88)
  assert.equal(loaded.entries[0].note, '再次安装')

  const got = await ledger.get('@test/dsh-project-memory')
  assert.equal(got.ok, true)
  assert.equal(got.entry.score, 88)
  const missing = await ledger.get('@test/absent')
  assert.equal(missing.ok, true)
  assert.equal(missing.entry, null)

  const invalid = await ledger.record({ fullName: 'x/y' })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.error.code, 'invalid-entry')
})

test('update / remove：更新字段、not-found、删除幂等', async () => {
  const { ledger } = makeLedger()
  await ledger.record(makeEntry())

  const updated = await ledger.update('@test/dsh-project-memory', {
    uses: 3,
    lastUsedAt: '2026-11-08T00:00:00.000Z',
  })
  assert.equal(updated.ok, true)
  assert.equal(updated.entry.uses, 3)
  assert.equal(updated.entry.lastUsedAt, '2026-11-08T00:00:00.000Z')

  const notFound = await ledger.update('@test/absent', { uses: 1 })
  assert.equal(notFound.ok, false)
  assert.equal(notFound.error.code, 'not-found')

  const removed = await ledger.remove('@test/dsh-project-memory')
  assert.deepEqual(removed, { ok: true, removed: true })
  const removedAgain = await ledger.remove('@test/dsh-project-memory')
  assert.equal(removedAgain.removed, false)
  assert.equal((await ledger.load()).entries.length, 0)
})

test('损坏 JSON：备份为 .corrupt-<ts>、返回空表 + warning，之后可正常写入', async () => {
  const { fs, ledger } = makeLedger({ [FILE]: '{"version":1,"entries":[{' })

  const loaded = await ledger.load()
  assert.equal(loaded.ok, true)
  assert.deepEqual(loaded.entries, [])
  assert.equal(loaded.warnings.length, 1)
  assert.match(loaded.warnings[0], /备份为/)

  const backups = [...fs.files.keys()].filter((key) => /\.corrupt-\d+$/.test(key))
  assert.equal(backups.length, 1)
  assert.equal(backups[0], `${FILE}.corrupt-${FIXED_NOW}`)
  // 损坏文件被移走，原路径不再存在。
  assert.equal(fs.files.has(FILE), false)

  const written = await ledger.record(makeEntry())
  assert.equal(written.ok, true)
  assert.equal((await ledger.load()).entries.length, 1)
})

test('结构不正确的 JSON 也按损坏处理（备份 + warning）', async () => {
  const { fs, ledger } = makeLedger({ [FILE]: '{"version":1,"items":[]}' })
  const loaded = await ledger.load()
  assert.deepEqual(loaded.entries, [])
  assert.equal(loaded.warnings.length, 1)
  assert.ok([...fs.files.keys()].some((key) => /\.corrupt-\d+$/.test(key)))
})

test('最多 200 条：超出时淘汰 lastUsedAt/installedAt 最旧的记录', async () => {
  const { ledger } = makeLedger()
  for (let index = 0; index < 205; index += 1) {
    const stamp = new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString()
    await ledger.record(
      makeEntry({
        name: `pkg-${String(index).padStart(3, '0')}`,
        installSpec: `pkg-${index}@1.0.0`,
        installedAt: stamp,
      }),
    )
  }
  const loaded = await ledger.load()
  assert.equal(loaded.entries.length, 200)
  const names = new Set(loaded.entries.map((entry) => entry.name))
  // 最旧 5 条被淘汰，最新 200 条保留。
  for (let index = 0; index < 5; index += 1) {
    assert.equal(names.has(`pkg-${String(index).padStart(3, '0')}`), false)
  }
  for (let index = 5; index < 205; index += 1) {
    assert.equal(names.has(`pkg-${String(index).padStart(3, '0')}`), true)
  }
})

test('并发 record：Promise 队列串行执行，全部记录都落盘', async () => {
  const { ledger } = makeLedger()
  const results = await Promise.all([
    ledger.record(makeEntry({ name: 'a' })),
    ledger.record(makeEntry({ name: 'b' })),
    ledger.record(makeEntry({ name: 'c' })),
  ])
  assert.ok(results.every((result) => result.ok === true))
  const loaded = await ledger.load()
  assert.deepEqual(loaded.entries.map((entry) => entry.name).sort(), ['a', 'b', 'c'])
})

test('clear：清空全部记录；缺失文件时 load 返回空表', async () => {
  const { ledger } = makeLedger()
  await ledger.record(makeEntry({ name: 'a' }))
  await ledger.record(makeEntry({ name: 'b' }))
  const cleared = await ledger.clear()
  assert.equal(cleared.ok, true)
  assert.equal(cleared.cleared, 2)
  assert.equal((await ledger.load()).entries.length, 0)

  const fresh = makeLedger().ledger
  const empty = await fresh.load()
  assert.deepEqual(empty, { ok: true, entries: [], warnings: [] })
})
