import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { audit, formatHuman, formatBytes, parseArgs, CACHE_LIMIT_BYTES } from '../ops-audit.mjs'

function tempSetup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ops-audit-'))
  const dshHome = path.join(root, '.dsh')
  const profileDir = path.join(dshHome, 'profiles', 'desktop')
  const repoDir = path.join(root, 'repo')
  fs.mkdirSync(path.join(dshHome, 'cache', 'session-search'), { recursive: true })
  fs.mkdirSync(path.join(dshHome, 'insight-radar'), { recursive: true })
  fs.mkdirSync(path.join(dshHome, 'sessions'), { recursive: true })
  fs.mkdirSync(path.join(profileDir, 'node_modules', '@local'), { recursive: true })
  fs.mkdirSync(repoDir, { recursive: true })
  fs.writeFileSync(path.join(repoDir, '.dsh-version'), '0.4.0-rc.2\n')
  return { root, dshHome, profileDir, repoDir, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

test('formatBytes and parseArgs work', () => {
  assert.equal(formatBytes(1024), '1.0 KB')
  assert.equal(formatBytes(2 * 1024 * 1024), '2.0 MB')
  const opts = parseArgs(['--json', '--fix', '--cache-limit-mb', '2'])
  assert.equal(opts.json, true)
  assert.equal(opts.fix, true)
  assert.equal(opts.cacheLimitBytes, 2 * 1024 * 1024)
  assert.equal(CACHE_LIMIT_BYTES, 100 * 1024 * 1024)
  assert.throws(() => parseArgs(['--bad']))
})

test('audit is read-only by default and reports cache, temp files and broken local links', () => {
  const env = tempSetup()
  try {
    fs.writeFileSync(path.join(env.dshHome, 'cache', 'session-search', 'index.bin'), Buffer.alloc(512, 1))
    fs.writeFileSync(path.join(env.dshHome, 'sessions', 'keep.jsonl'), 'keep')
    const tmp = path.join(env.dshHome, 'insight-radar', 'state.json.123.456.tmp')
    fs.writeFileSync(tmp, '{}')
    const old = new Date(Date.now() - 60 * 60 * 1000)
    fs.utimesSync(tmp, old, old)
    fs.writeFileSync(path.join(env.dshHome, 'insight-radar', 'state.json'), '{}')
    const target = path.join(env.root, 'linked-target')
    fs.mkdirSync(target)
    const link = path.join(env.profileDir, 'node_modules', '@local', 'dsh-broken')
    let madeLink = false
    try { fs.symlinkSync(target, link, 'junction'); fs.rmSync(target, { recursive: true, force: true }); madeLink = true } catch { /* symlink may be unsupported */ }

    const report = audit({ dshHome: env.dshHome, profileDir: env.profileDir, repoDir: env.repoDir, cacheLimitBytes: 100, skipInstalledVersion: true, now: Date.now() })
    assert.equal(report.cache.overLimit, true)
    assert.equal(report.cache.removed, false)
    assert.equal(fs.existsSync(tmp), true, 'dry-run does not delete temp files')
    assert.equal(fs.existsSync(path.join(env.dshHome, 'cache', 'session-search', 'index.bin')), true)
    assert.equal(report.insightTmp.stale.length, 1)
    assert.equal(report.insightTmp.removed.length, 0)
    if (madeLink) assert.deepEqual(report.localLinks.broken.map((e) => e.name), ['dsh-broken'])
    assert.ok(report.issues.some((s) => s.includes('缓存')))
    assert.ok(report.issues.some((s) => s.includes('insight-radar')))
    assert.ok(report.dshDirs.entries.some((e) => e.name === 'sessions'))
    assert.equal(report.ok, false)
    assert.match(formatHuman(report), /运维体检发现/)
  } finally { env.cleanup() }
})

test('audit --fix only removes over-limit cache and stale insight temp files', () => {
  const env = tempSetup()
  try {
    const cacheDir = path.join(env.dshHome, 'cache', 'session-search')
    fs.writeFileSync(path.join(cacheDir, 'index.bin'), Buffer.alloc(600, 1))
    const tmp = path.join(env.dshHome, 'insight-radar', 'state.json.123.456.tmp')
    fs.writeFileSync(tmp, '{}')
    const old = new Date(Date.now() - 60 * 60 * 1000)
    fs.utimesSync(tmp, old, old)
    const fresh = path.join(env.dshHome, 'insight-radar', 'state.json.999.999.tmp')
    fs.writeFileSync(fresh, '{}')
    fs.writeFileSync(path.join(env.dshHome, 'insight-radar', 'state.json'), '{"keep":true}')
    fs.writeFileSync(path.join(env.dshHome, 'sessions', 'keep.jsonl'), 'keep')

    const report = audit({ dshHome: env.dshHome, profileDir: env.profileDir, repoDir: env.repoDir, cacheLimitBytes: 100, skipInstalledVersion: true, fix: true })
    assert.equal(report.cache.removed, true)
    assert.equal(report.cache.removedBytes, 600)
    assert.equal(fs.existsSync(cacheDir), false)
    assert.equal(fs.existsSync(tmp), false)
    assert.equal(fs.existsSync(fresh), true, 'fresh temp file is kept')
    assert.equal(fs.readFileSync(path.join(env.dshHome, 'insight-radar', 'state.json'), 'utf8'), '{"keep":true}')
    assert.equal(fs.readFileSync(path.join(env.dshHome, 'sessions', 'keep.jsonl'), 'utf8'), 'keep')
    assert.ok(report.actions.some((s) => s.includes('session-search')))
    assert.ok(report.actions.some((s) => s.includes('insight-radar')))
    // After cleanup only the fresh temp file remains; the report should not claim stale leftovers.
    assert.equal(report.insightTmp.stale.every((item) => !item.stale || report.insightTmp.removed.includes(item.name)), true)
  } finally { env.cleanup() }
})

test('under-limit cache is preserved even with --fix', () => {
  const env = tempSetup()
  try {
    const cacheDir = path.join(env.dshHome, 'cache', 'session-search')
    fs.writeFileSync(path.join(cacheDir, 'index.bin'), Buffer.alloc(50, 1))
    const report = audit({ dshHome: env.dshHome, profileDir: env.profileDir, repoDir: env.repoDir, cacheLimitBytes: 100, skipInstalledVersion: true, fix: true })
    assert.equal(report.cache.overLimit, false)
    assert.equal(report.cache.removed, false)
    assert.equal(fs.existsSync(path.join(cacheDir, 'index.bin')), true)
  } finally { env.cleanup() }
})

test('all-green human report is a single line', () => {
  const report = { generatedAt: '2026-01-01T00:00:00.000Z', ok: true, issues: [], actions: [] }
  assert.equal(formatHuman(report), '运维体检正常（2026-01-01 00:00:00）')
})
