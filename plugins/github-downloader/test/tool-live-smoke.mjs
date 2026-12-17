import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'ghd-tool-home-'))
const dest = await fsp.mkdtemp(path.join(os.tmpdir(), 'ghd-tool-dest-'))
process.env.DSH_HOME = home

const tools = new Map()
const disposers = []
const effect = (fn) => {
  const value = fn()
  if (typeof value === 'function') disposers.push(value)
  return value
}
const ctx = {
  logger: () => ({ info() {}, warn() {}, error() {} }),
  effect,
  tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
  inject(_names, callback) {
    callback({ effect, connection: { fetch: { register(route) { return () => {} } } } })
  },
}

await apply(ctx, { enabled: true, defaultDest: dest, concurrency: 1 })
console.log('tools: ' + [...tools.keys()].sort().join(', '))

const resolve = await tools.get('github_resolve').execute({
  url: 'https://github.com/octocat/Hello-World',
  listFiles: true,
  limit: 10,
})
console.log('resolve ok=' + resolve.ok)
console.log(resolve.text.split('\n').slice(0, 4).join('\n'))

const download = await tools.get('github_download').execute({
  url: 'https://github.com/octocat/Hello-World',
  dest,
})
console.log('download ok=' + download.ok)
console.log(download.text.split('\n').slice(0, 6).join('\n'))

const entries = await fsp.readdir(dest)
console.log('entries: ' + entries.join(', '))
const manifest = JSON.parse(await fsp.readFile(path.join(dest, '.github-downloader.json'), 'utf8'))
console.log('manifest: strategy=' + manifest.strategy + ' files=' + manifest.files.length + ' bytes=' + manifest.totalBytes)

for (const dispose of disposers.reverse()) {
  try { dispose() } catch {}
}
await fsp.rm(home, { recursive: true, force: true })
await fsp.rm(dest, { recursive: true, force: true })
process.exitCode = download.ok && entries.includes('README') ? 0 : 1
