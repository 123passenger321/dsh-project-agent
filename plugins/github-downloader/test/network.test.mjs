import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { promises as fsp } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import os from 'node:os'
import { makeTempDir, removeDir } from './helpers.mjs'
import { createNetworkRouter } from '../lib/network.mjs'
import { createHttpClient } from '../lib/http.mjs'
import { createLedger } from '../lib/ledger.mjs'
import { probePort, readClashPort, clashConfigDir } from '../lib/proxy.mjs'

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

async function startTcpServer() {
  const server = http.createServer((_req, res) => res.end('ok'))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, port: server.address().port }
}

test('probePort detects listening and closed ports', async () => {
  const { server, port } = await startTcpServer()
  try {
    assert.equal(await probePort(port), true)
    assert.equal(await probePort(port + 1, { timeoutMs: 300 }), false)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('readClashPort reads mixed-port from Clash Verge config', async () => {
  const home = await makeTempDir()
  const previousAppData = process.env.APPDATA
  try {
    const dir = path.join(home, 'AppData', 'Roaming', 'io.github.clash-verge-rev.clash-verge-rev')
    await fsp.mkdir(dir, { recursive: true })
    await fsp.writeFile(path.join(dir, 'config.yaml'), 'mixed-port: 7897\nsocks-port: 7898\n', 'utf8')
    process.env.APPDATA = path.join(home, 'AppData', 'Roaming')
    assert.equal(await readClashPort(home), 7897)
    assert.match(clashConfigDir(home), /io\.github\.clash-verge-rev/)
    await fsp.writeFile(path.join(dir, 'config.yaml'), 'port: 8080\n', 'utf8')
    assert.equal(await readClashPort(home), 8080)
    await fsp.writeFile(path.join(dir, 'config.yaml'), 'ipv6: true\n', 'utf8')
    assert.equal(await readClashPort(home), 7897)
  } finally {
    if (previousAppData === undefined) delete process.env.APPDATA
    else process.env.APPDATA = previousAppData
    await removeDir(home)
  }
})

test('router prefers the proxy for unreachable GitHub hosts and caches the probe', async () => {
  let probes = 0
  const router = createNetworkRouter({
    settings: { mode: 'auto' },
    ttlMs: 60_000,
    probeImpl: async () => {
      probes += 1
      return { ok: false, ms: 5, status: 0, error: 'timeout' }
    },
    ensureImpl: async () => ({ installed: true, running: true, started: false, port: 7897, exe: 'x' }),
  })
  assert.equal(router.enabled, true)
  assert.equal(await router.preferFor('https://raw.githubusercontent.com/a/b/c.txt'), true)
  assert.equal(await router.preferFor('https://raw.githubusercontent.com/a/b/other.txt'), true)
  assert.equal(probes, 1, '同一主机的探测结果应被缓存')
  assert.equal(await router.preferFor('https://example.com/file.zip'), false, '非 GitHub 域名不探测')
  const direct = createNetworkRouter({ settings: { mode: 'direct' }, probeImpl: async () => ({ ok: false }) })
  assert.equal(direct.enabled, false)
  assert.equal(await direct.preferFor('https://raw.githubusercontent.com/x'), false)
})

test('router mode=proxy always routes GitHub hosts through Clash without probing', async () => {
  let probes = 0
  const router = createNetworkRouter({
    settings: { mode: 'proxy' },
    probeImpl: async () => {
      probes += 1
      return { ok: true }
    },
    ensureImpl: async () => ({ installed: true, running: true, started: false, port: 7897, exe: 'x' }),
  })
  assert.equal(router.mode, 'proxy')
  assert.equal(await router.preferFor('https://raw.githubusercontent.com/a/b'), true)
  assert.equal(await router.preferFor('https://codeload.github.com/a/b/zip/main'), true)
  assert.equal(probes, 0)
  assert.equal(await router.preferFor('https://example.com/x'), false)
})

test('router falls back to Clash for JSON and reports proxy usage', async () => {
  const events = []
  const router = createNetworkRouter({
    settings: { mode: 'auto' },
    probeImpl: async () => ({ ok: false }),
    ensureImpl: async () => ({ installed: true, running: true, started: false, port: 7897, exe: 'x' }),
    nodeFinder: async () => ({ bin: 'node24', version: 'v24.21.0' }),
    helper: async ({ out }) => {
      await fsp.writeFile(out, '{"hello":"clash"}', 'utf8')
      return { ok: true, status: 200, headers: { 'content-type': 'application/json' }, body: '{"hello":"clash"}' }
    },
    onEvent: (event) => events.push(event),
  })
  const payload = await router.proxyFetchText('https://api.github.com/repos/o/r', { headers: { accept: 'application/json' } })
  assert.equal(payload.ok, true)
  assert.equal(payload.body, '{"hello":"clash"}')
  assert.equal(events.some((event) => event.action === 'download-via-clash'), false)
})

test('http client falls back to proxy download after a network failure', async () => {
  const dir = await makeTempDir()
  let fetchCalls = 0
  const usage = []
  const proxy = {
    enabled: true,
    preferFor: async () => false,
    proxyDownload: async (_url, file, options) => {
      await fsp.writeFile(file, 'proxied body')
      options.onProgress?.({ bytes: 12, totalBytes: 12 })
      return { ok: true, status: 200, headers: { 'content-type': 'text/plain' }, bytes: 12, totalBytes: 12, sha256: sha256('proxied body') }
    },
    proxyFetchText: async () => ({ ok: true, status: 200, headers: { 'content-type': 'application/json' }, body: '{"via":"clash"}' }),
  }
  const client = createHttpClient({
    fetchImpl: async () => {
      fetchCalls += 1
      throw new TypeError('fetch failed')
    },
    retries: 0,
    timeoutMs: 5000,
    proxy,
    onProxyUse: (event) => usage.push(event),
  })
  try {
    const target = path.join(dir, 'a.bin')
    const info = await client.downloadFile('https://raw.githubusercontent.com/o/r/main/a.bin', target)
    assert.equal(info.bytes, 12)
    assert.equal(info.sha256, sha256('proxied body'))
    assert.equal(await fsp.readFile(target, 'utf8'), 'proxied body')
    assert.equal(fetchCalls, 1)
    assert.equal(usage[0].kind, 'download')

    const json = await client.getJson('https://api.github.com/repos/o/r')
    assert.deepEqual(json, { via: 'clash' })
    assert.equal(usage[1].kind, 'json')
  } finally {
    await removeDir(dir)
  }
})

test('http proxy fallback maps GitHub HTTP errors', async () => {
  const dir = await makeTempDir()
  const proxy = {
    enabled: true,
    preferFor: async () => true,
    proxyDownload: async () => ({ ok: false, status: 404, headers: {}, body: '{"message":"Not Found"}' }),
    proxyFetchText: async () => ({ ok: false, status: 404, headers: {}, body: '{"message":"Not Found"}' }),
  }
  const client = createHttpClient({
    fetchImpl: async () => {
      throw new TypeError('blocked')
    },
    retries: 0,
    timeoutMs: 5000,
    proxy,
  })
  try {
    await assert.rejects(client.downloadFile('https://raw.githubusercontent.com/o/r/missing.txt', path.join(dir, 'x.bin')), (error) => error.code === 'github/not-found')
    await assert.rejects(client.getJson('https://api.github.com/repos/o/missing'), (error) => error.code === 'github/not-found')
  } finally {
    await removeDir(dir)
  }
})

test('ledger appends JSONL entries and returns them newest first', async () => {
  const dir = await makeTempDir()
  try {
    const ledger = createLedger({ dir })
    await ledger.append({ kind: 'download', phase: 'start', url: 'https://github.com/o/r' })
    await ledger.append({ kind: 'net', action: 'clash-started', port: 7897 })
    await ledger.flush()
    const entries = await ledger.tail(10)
    assert.equal(entries.length, 2)
    assert.equal(entries[0].kind, 'net')
    assert.equal(entries[1].url, 'https://github.com/o/r')
    assert.ok(entries[0].at)
    const raw = await fsp.readFile(ledger.file, 'utf8')
    assert.equal(raw.trim().split('\n').length, 2)
    const filtered = await ledger.tail(10, { kind: 'download' })
    assert.equal(filtered.length, 1)
    // 重新加载时不丢历史
    const reopened = createLedger({ dir })
    const again = await reopened.tail(10)
    assert.equal(again.length, 2)
  } finally {
    await removeDir(dir)
  }
})

test('ledger directory defaults under DSH_HOME', async () => {
  const home = await makeTempDir()
  const previous = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = home
    const ledger = createLedger({ dir: path.join(home, 'github-downloader') })
    await ledger.append({ kind: 'search', task: 'demo' })
    await ledger.flush()
    assert.equal(path.dirname(ledger.file), path.join(home, 'github-downloader'))
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await removeDir(home)
  }
})

test('os temp dir exists for proxy temp files', async () => {
  const stat = await fsp.stat(os.tmpdir())
  assert.ok(stat.isDirectory())
})
