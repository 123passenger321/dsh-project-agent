import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { startMockGitHub, basesOf, makeTempDir, removeDir } from './helpers.mjs'
import { apply } from '../index.js'

function createFakeContext() {
  const disposers = []
  const toolMap = new Map()
  const routes = new Map()
  const effect = (fn) => {
    const disposer = fn()
    if (typeof disposer === 'function') disposers.push(disposer)
    return disposer
  }
  const ctx = {
    logger: () => ({ info() {}, warn() {}, error() {} }),
    effect,
    tools: {
      register(tool) {
        toolMap.set(tool.name, tool)
        return () => toolMap.delete(tool.name)
      },
    },
    inject(_names, callback) {
      callback({
        effect,
        connection: {
          fetch: {
            register(route) {
              routes.set(route.path, route)
              return () => routes.delete(route.path)
            },
          },
        },
      })
    },
  }
  return {
    ctx,
    tools: toolMap,
    routes,
    dispose: () => {
      for (const disposer of disposers.reverse()) {
        try {
          disposer()
        } catch {
          /* ignore */
        }
      }
    },
  }
}

function postJson(route, payload) {
  return route.fetch(
    new Request('http://localhost/api/github-downloader', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  )
}

test('host plugin registers tools and serves downloads through the API route', async () => {
  const mock = await startMockGitHub()
  const home = await makeTempDir()
  const dest = await makeTempDir()
  const dest2 = await makeTempDir()
  process.env.DSH_HOME = home
  const fake = createFakeContext()
  try {
    await apply(fake.ctx, { enabled: true, defaultDest: dest, baseUrls: basesOf(mock), concurrency: 1 })
    assert.deepEqual([...fake.tools.keys()].sort(), [
      'github_activity',
      'github_download',
      'github_download_many',
      'github_ensure',
      'github_install',
      'github_list_files',
      'github_net',
      'github_resolve',
      'github_skill_search',
    ])
    assert.ok(fake.routes.has('/api/github-downloader'))

    const download = fake.tools.get('github_download')
    const out = await download.execute({ url: 'https://github.com/o/r/blob/main/a.txt', dest })
    assert.equal(out.ok, true)
    assert.match(out.text, /已完成/)
    assert.equal(await fsp.readFile(path.join(dest, 'a.txt'), 'utf8'), 'hello raw\n')

    const route = fake.routes.get('/api/github-downloader')
    const stateResponse = await route.fetch(new Request('http://localhost/api/github-downloader?action=state'))
    const state = await stateResponse.json()
    assert.equal(state.ok, true)
    assert.equal(state.jobs[0].status, 'completed')

    const resolved = await (await postJson(route, { action: 'resolve', url: 'https://github.com/o/r' })).json()
    assert.equal(resolved.ok, true)
    assert.equal(resolved.repo.fullName, 'o/r')

    const configured = await (await postJson(route, { action: 'config', dest: dest2, token: 'tok-123456', saveToken: true })).json()
    assert.equal(configured.ok, true)
    assert.equal(configured.config.hasToken, true)
    assert.equal(configured.config.dest, dest2)
    const saved = JSON.parse(await fsp.readFile(path.join(home, 'github-downloader', 'config.json'), 'utf8'))
    assert.equal(saved.token, 'tok-123456')
    assert.equal(saved.saveToken, true)

    const listed = await (await postJson(route, { action: 'list', url: 'https://github.com/o/r', path: 'src' })).json()
    assert.equal(listed.ok, true)
    assert.deepEqual(listed.entries.map((entry) => entry.path), ['src/a.txt', 'src/sub/b.txt'])

    const manyDest = await makeTempDir()
    const many = fake.tools.get('github_download_many')
    const manyOut = await many.execute({
      urls: ['https://github.com/o/r/blob/main/a.txt', 'https://github.com/o/r/blob/main/src/a.txt'],
      dest: manyDest,
    })
    assert.equal(manyOut.ok, true)
    assert.match(manyOut.text, /成功 2/)
    assert.equal(await fsp.readFile(path.join(manyDest, '01-o-r-main', 'a.txt'), 'utf8'), 'hello raw\n')
    assert.equal(await fsp.readFile(path.join(manyDest, '02-o-r-main', 'a.txt'), 'utf8'), 'hello raw\n')

    // 工作痕迹：下载开始/结束都应落在 activity.jsonl，并能通过 API 与工具读取
    const activity = await (await route.fetch(new Request('http://localhost/api/github-downloader?action=activity&limit=20'))).json()
    assert.equal(activity.ok, true)
    assert.ok(activity.entries.some((entry) => entry.kind === 'download' && entry.phase === 'end' && entry.status === 'completed'))
    const activityTool = fake.tools.get('github_activity')
    const activityOut = await activityTool.execute({ limit: 10 })
    assert.equal(activityOut.ok, true)
    assert.match(activityOut.text, /工作痕迹/)

    // 网络状态接口与工具：2026-12-19 起固定直连，Clash 兜底已移除
    const net = await (await route.fetch(new Request('http://localhost/api/github-downloader?action=net'))).json()
    assert.equal(net.ok, true)
    assert.equal(net.mode, 'direct')
    assert.equal(net.autoStart, false)
    assert.equal(net.running, false)
    const netTool = fake.tools.get('github_net')
    const netOut = await netTool.execute({ action: 'status' })
    assert.equal(netOut.ok, true)
    assert.match(netOut.text, /直连/)
    assert.match(netOut.text, /兜底已移除/)
    const ensureOut = await netTool.execute({ action: 'ensure' })
    assert.equal(ensureOut.ok, true)
    assert.match(ensureOut.text, /不会启动 Clash Verge/)
    assert.equal(ensureOut.data.error, 'clash-removed')
    assert.equal(ensureOut.data.running, false)
    const setOut = await netTool.execute({ action: 'set', mode: 'proxy', autoStart: true })
    assert.equal(setOut.ok, true)
    assert.match(setOut.text, /忽略了旧/)
    assert.equal(setOut.data.network.mode, 'direct')
    assert.equal(setOut.data.network.autoStart, false)
    const after = await (await route.fetch(new Request('http://localhost/api/github-downloader?action=net'))).json()
    assert.equal(after.mode, 'direct')
    assert.equal(after.autoStart, false)

    // 任务评估 + GitHub 技能检索（走 mock 的 search API）
    const searchTool = fake.tools.get('github_skill_search')
    const searchOut = await searchTool.execute({ task: '插件检索回归', kind: 'plugin', limit: 3 })
    assert.equal(searchOut.ok, true)
    assert.match(searchOut.text, /任务评估/)
    assert.match(searchOut.text, /o\/agent-demo/)
    const searched = await (await postJson(route, { action: 'search', task: '插件检索回归', kind: 'plugin', limit: 3 })).json()
    assert.equal(searched.ok, true)
    assert.equal(searched.candidates[0].fullName, 'o/agent-demo')
  } finally {
    fake.dispose()
    delete process.env.DSH_HOME
    await mock.close()
    await removeDir(home)
    await removeDir(dest)
    await removeDir(dest2)
  }
})
