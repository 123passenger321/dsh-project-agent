import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('bundle manifest, patch, locales and required files are consistent', async () => {
  const pkg = JSON.parse(await fsp.readFile(path.join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.name, '@local/dsh-github-downloader')
  assert.equal(pkg.version, '1.3.1')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar-right'))

  const files = [
    'index.js',
    'client.js',
    'cordis.patch.yml',
    'README.md',
    'icon.svg',
    'locale/zh.json',
    'locale/en.json',
    'lib/download.mjs',
    'lib/http.mjs',
    'lib/manager.mjs',
    'lib/network.mjs',
    'lib/ledger.mjs',
    'lib/proxy.mjs',
    'lib/proxyfetch.mjs',
    'lib/skills.mjs',
    'lib/parse.mjs',
    'lib/safe.mjs',
    'lib/zip.mjs',
    'test/helpers.mjs',
  ]
  for (const file of files) {
    const stat = await fsp.stat(path.join(root, file))
    assert.ok(stat.isFile(), file + ' should exist')
  }

  const patch = await fsp.readFile(path.join(root, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /dsh-github-downloader/)
  assert.match(patch, /@local\/dsh-github-downloader/)

  const locale = JSON.parse(await fsp.readFile(path.join(root, 'locale/zh.json'), 'utf8'))
  assert.equal(locale.meta.title, 'GitHub 下载器')
  const en = JSON.parse(await fsp.readFile(path.join(root, 'locale/en.json'), 'utf8'))
  assert.equal(en.meta.title, 'GitHub Downloader')
})
