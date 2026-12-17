/**
 * github_install / 下载后自动安装 的离线测试。
 * 用 __internals.buildTools 注入 stub 服务，验证：
 *   - 本地已构建 bundle 可以安装；
 *   - 源码目录（缺构建产物）被拒绝；
 *   - 非 bundle 目录被拒绝；
 *   - npm 包规格直接交给 pluginManager；
 *   - github_download / github_ensure 的 install:true 与 autoInstall 配置生效。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { promises as fsp } from 'node:fs'
import { __internals } from '../index.js'

const { buildTools, inspectLocalBundle } = __internals

async function makeTempDir(prefix) {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix))
}

async function writeFiles(dir, files) {
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name)
    await fsp.mkdir(path.dirname(target), { recursive: true })
    await fsp.writeFile(target, content, 'utf8')
  }
}

async function makeBundleDir(prefix, { built = true, name = 'demo-bundle', version = '1.0.0', dsh = true } = {}) {
  const dir = await makeTempDir(prefix)
  const pkg = { name, version, main: 'index.js' }
  if (dsh) pkg.dsh = { bundle: { patch: './cordis.patch.yml' } }
  await writeFiles(dir, {
    'package.json': JSON.stringify(pkg, null, 2),
    'cordis.patch.yml': '- insert:\n    - id: demo\n      name: demo\n',
    ...(built ? { 'index.js': 'export function apply() {}\n' } : {}),
  })
  return dir
}

function stubServices() {
  const calls = []
  const services = {
    installBundle: async (spec) => {
      calls.push(spec)
      return { application: 'applied', bundle: 'demo-bundle', version: '1.0.0' }
    },
  }
  return { services, calls }
}

function toolMap(manager, settings = {}, services = {}) {
  const map = new Map()
  for (const tool of buildTools(manager, settings, services)) map.set(tool.name, tool)
  return map
}

test('github_install：安装已构建的本地 bundle', async () => {
  const dir = await makeBundleDir('ghd-install-ok-')
  const { services, calls } = stubServices()
  const out = await toolMap({}, {}, services).get('github_install').execute({ target: dir })
  assert.equal(out.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0], path.resolve(dir))
  assert.equal(out.data.ok, true)
  assert.equal(out.data.application, 'applied')
  assert.match(out.text, /已安装/)
})

test('github_install：源码目录缺构建产物时拒绝并提示', async () => {
  const dir = await makeBundleDir('ghd-install-src-', { built: false, name: 'src-only' })
  const { services, calls } = stubServices()
  const out = await toolMap({}, {}, services).get('github_install').execute({ target: dir })
  assert.equal(calls.length, 0)
  assert.equal(out.data.ok, false)
  assert.equal(out.data.error.code, 'not-built')
  assert.match(out.text, /缺少构建产物/)
})

test('github_install：非 DSH 插件目录被拒绝', async () => {
  const dir = await makeTempDir('ghd-install-plain-')
  await writeFiles(dir, { 'package.json': JSON.stringify({ name: 'plain', version: '1.0.0' }) })
  const { services, calls } = stubServices()
  const out = await toolMap({}, {}, services).get('github_install').execute({ target: dir })
  assert.equal(calls.length, 0)
  assert.equal(out.data.error.code, 'not-bundle')
})

test('github_install：npm 包规格直接交给 installBundle', async () => {
  const { services, calls } = stubServices()
  const out = await toolMap({}, {}, services).get('github_install').execute({ target: 'dsh-better-sidebar@0.33.0' })
  assert.equal(out.data.ok, true)
  assert.deepEqual(calls, ['dsh-better-sidebar@0.33.0'])
})

test('github_install：没有 pluginManager 时返回 manager-unavailable', async () => {
  const out = await toolMap({}, {}, {}).get('github_install').execute({ target: 'some-package@1.0.0' })
  assert.equal(out.data.ok, false)
  assert.equal(out.data.error.code, 'manager-unavailable')
})

test('inspectLocalBundle：缺 patch 文件时拒绝', async () => {
  const dir = await makeTempDir('ghd-install-patch-')
  await writeFiles(dir, {
    'package.json': JSON.stringify({ name: 'x', version: '1.0.0', main: 'index.js', dsh: { bundle: { patch: './cordis.patch.yml' } } }),
    'index.js': 'export {}\n',
  })
  const inspected = await inspectLocalBundle(dir)
  assert.equal(inspected.ok, false)
  assert.equal(inspected.error.code, 'missing-patch')
})

function completedJob(dest) {
  return {
    id: 'job-1',
    status: 'completed',
    mode: 'archive',
    url: 'https://github.com/o/r',
    dest,
    result: { fileCount: 3, totalBytes: 1024, files: [] },
  }
}

function downloadManager(dest) {
  return {
    async start() {
      return { id: 'job-1' }
    },
    async waitForJob() {
      return completedJob(dest)
    },
  }
}

test('github_download：install:true 下载完成后自动安装', async () => {
  const dir = await makeBundleDir('ghd-install-dl-')
  const { services, calls } = stubServices()
  const tools = toolMap(downloadManager(dir), {}, services)
  const out = await tools.get('github_download').execute({ url: 'https://github.com/o/r', dest: dir, install: true })
  assert.equal(calls.length, 1)
  assert.equal(out.data.installed.ok, true)
  assert.match(out.text, /已安装/)
})

test('github_download：autoInstall 配置让缺省行为也安装', async () => {
  const dir = await makeBundleDir('ghd-install-auto-')
  const { services, calls } = stubServices()
  const tools = toolMap(downloadManager(dir), { autoInstall: true }, services)
  const out = await tools.get('github_download').execute({ url: 'https://github.com/o/r', dest: dir })
  assert.equal(calls.length, 1)
  assert.equal(out.data.installed.ok, true)
})

test('github_ensure：install:true 对每个下载成功的候选尝试安装', async () => {
  const dir = await makeBundleDir('ghd-install-ensure-')
  const { services, calls } = stubServices()
  const manager = {
    async search() {
      return {
        task: 'demo',
        kind: 'plugin',
        keywords: ['plugin'],
        categories: [],
        queries: [],
        candidates: [
          { fullName: 'o/r', url: 'https://github.com/o/r', kind: 'plugin', stars: 1 },
          { fullName: 'o/r2', url: 'https://github.com/o/r2', kind: 'plugin', stars: 1 },
        ],
        notes: [],
      }
    },
    ...downloadManager(dir),
  }
  const tools = toolMap(manager, {}, services)
  const out = await tools.get('github_ensure').execute({ task: 'demo', max: 2, dest: dir, install: true })
  assert.equal(calls.length, 2, '两个候选都下载成功，应各尝试安装一次')
  assert.equal(out.data.jobs.filter((job) => job.installed?.ok === true).length, 2)
  assert.match(out.text, /已安装/)
})
