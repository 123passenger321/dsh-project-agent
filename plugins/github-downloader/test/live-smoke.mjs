import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseGitHubUrl, planFor } from '../lib/parse.mjs'
import { downloadPlan, listRepoTree } from '../lib/download.mjs'
import { createHttpClient } from '../lib/http.mjs'

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ghd-live-'))
const http = createHttpClient({ retries: 1, timeoutMs: 90000 })
let failures = 0

async function run(name, url, extra = {}) {
  const dir = path.join(root, name)
  try {
    const plan = planFor(parseGitHubUrl(url), extra)
    const result = await downloadPlan(plan, { destDir: dir, http })
    console.log('OK  ' + name + ': ' + result.strategy + ' · ' + result.fileCount + ' files · ' + result.totalBytes + ' bytes')
    for (const file of result.files.slice(0, 4)) console.log('     - ' + file.path + ' (' + file.bytes + ' B)')
  } catch (error) {
    failures += 1
    console.log('ERR ' + name + ': ' + (error.code || '') + ' ' + (error.message || error))
  }
}

await run('raw', 'https://github.com/octocat/Hello-World/blob/master/README')
await run('api', 'https://api.github.com/repos/octocat/Hello-World/contents/README')
await run('archive', 'https://github.com/octocat/Hello-World/archive/refs/heads/master.zip')
await run('git', 'https://github.com/octocat/Hello-World', { mode: 'git' })

try {
  const plan = planFor(parseGitHubUrl('https://github.com/octocat/Hello-World'))
  const tree = await listRepoTree(http, { api: 'https://api.github.com' }, { owner: plan.owner, repo: plan.repo, limit: 10 })
  console.log('OK  tree: ref=' + tree.ref + ' · ' + tree.entries.length + ' files')
} catch (error) {
  failures += 1
  console.log('ERR tree: ' + (error.code || '') + ' ' + (error.message || error))
}

console.log('ROOT ' + root)
console.log(failures === 0 ? 'LIVE_OK' : 'LIVE_FAILURES=' + failures)
await fsp.rm(root, { recursive: true, force: true })
process.exitCode = failures === 0 ? 0 : 1
