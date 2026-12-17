/**
 * github_ensure / autoDownload 的离线测试。
 * 直接用 __internals.buildTools 注入 stub manager，验证「评估→检索→直接下载」链路；
 * 再用 fake ctx 验证系统提示段注册与 includeInPrompt 开关。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { promises as fsp } from 'node:fs'
import { apply, __internals } from '../index.js'

const { buildTools, AUTO_DOWNLOAD_PROMPT } = __internals

function makeCandidates() {
  return [
    { fullName: 'o/dsh-autotune', url: 'https://github.com/o/dsh-autotune', kind: 'plugin', stars: 9, description: 'auto hyperparameter search for DSH', updatedAt: '2026-01-01T00:00:00Z' },
    { fullName: 'o/skill-tune', url: 'https://github.com/o/skill-tune', kind: 'skill', stars: 4, description: 'tuning skill', updatedAt: '2026-01-01T00:00:00Z' },
    { fullName: 'o/agent-tune', url: 'https://github.com/o/agent-tune', kind: 'agent', stars: 3, description: 'tuning agent', updatedAt: '2026-01-01T00:00:00Z' },
  ]
}

function stubManager(candidates = makeCandidates()) {
  const searchCalls = []
  const startCalls = []
  const jobs = new Map()
  let seq = 0
  return {
    searchCalls,
    startCalls,
    async search(spec) {
      searchCalls.push(spec)
      return {
        task: spec.task,
        kind: spec.kind || 'any',
        keywords: ['tuning'],
        categories: [],
        queries: [],
        candidates: candidates.map((item) => ({ ...item })),
        notes: [],
      }
    },
    async start(spec) {
      startCalls.push(spec)
      const id = 'job-' + (seq += 1)
      jobs.set(id, {
        id,
        url: spec.url,
        dest: '/tmp/dl/' + seq,
        status: 'completed',
        result: { fileCount: 2 + seq, totalBytes: 1024 * seq },
        error: null,
      })
      return { id }
    },
    async waitForJob(id) {
      return jobs.get(id)
    },
  }
}

function toolMap(manager, settings = {}) {
  const tools = new Map()
  for (const tool of buildTools(manager, settings)) tools.set(tool.name, tool)
  return tools
}

test('github_ensure：一次调用完成 评估→检索→直接下载 top N', async () => {
  const manager = stubManager()
  const tools = toolMap(manager, { autoDownloadMax: 2 })
  const ensure = tools.get('github_ensure')
  assert.ok(ensure, 'github_ensure 应已注册')

  const out = await ensure.execute({ task: '自动化超参数搜索 skill', kind: 'any', max: 2, dest: 'C:/tmp/downloads' })
  assert.equal(out.ok, true)
  assert.equal(manager.searchCalls.length, 1)
  assert.equal(manager.startCalls.length, 2)
  assert.equal(manager.startCalls[0].dest, 'C:/tmp/downloads')
  assert.match(out.text, /已直接下载/)
  assert.match(out.text, /✅ o\/dsh-autotune/)
  assert.match(out.text, /下一步：已安装的插件按 nextStep 刷新页面\/重启/)
  assert.equal(out.data.jobs.length, 2)
  assert.equal(out.data.jobs[0].fileCount, 3)
})

test('github_ensure：无候选时不下载，给出换词提示', async () => {
  const manager = stubManager([])
  const tools = toolMap(manager)
  const out = await tools.get('github_ensure').execute({ task: '不存在的冷门能力' })
  assert.equal(out.ok, true)
  assert.equal(manager.startCalls.length, 0)
  assert.match(out.text, /没有匹配候选/)
})

test('github_skill_search：默认按 autoDownload 直下；download:false 只检索', async () => {
  const manager = stubManager()
  const auto = toolMap(manager, { autoDownload: true, autoDownloadMax: 1 })
  const first = await auto.get('github_skill_search').execute({ task: '超参搜索' })
  assert.equal(manager.startCalls.length, 1)
  assert.equal(first.data.jobs.length, 1)

  const second = await auto.get('github_skill_search').execute({ task: '超参搜索', download: false })
  assert.equal(manager.startCalls.length, 1, 'download:false 不应再下载')
  assert.equal(second.data.jobs, null)

  const off = toolMap(manager, { autoDownload: false })
  await off.get('github_skill_search').execute({ task: '超参搜索' })
  assert.equal(manager.startCalls.length, 1, 'autoDownload:false 时默认不下载')
  await off.get('github_skill_search').execute({ task: '超参搜索', download: true })
  assert.equal(manager.startCalls.length, 3, '显式 download:true 应下载（autoDownloadMax 默认 2）')
})

test('github_ensure：max 参数被夹到 1-5', async () => {
  const manager = stubManager()
  const tools = toolMap(manager, { autoDownloadMax: 2 })
  await tools.get('github_ensure').execute({ task: 'x', max: 0 })
  assert.equal(manager.startCalls.length, 1)
  manager.startCalls.length = 0
  await tools.get('github_ensure').execute({ task: 'x', max: 99 })
  assert.equal(manager.startCalls.length, 3, '候选只有 3 个，最多下 3 个')
})

test('系统提示段文案：明确缺失先直下、不要逐次询问', () => {
  assert.match(AUTO_DOWNLOAD_PROMPT, /github_ensure/)
  assert.match(AUTO_DOWNLOAD_PROMPT, /不要先询问用户/)
  assert.match(AUTO_DOWNLOAD_PROMPT, /直接下载/)
})

function fakeApplyContext() {
  const sections = []
  const tools = new Map()
  const ctx = {
    logger: () => ({ info() {}, warn() {}, error() {} }),
    effect(fn) {
      const disposer = fn()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    },
    inject(_names, callback) {
      callback({ effect: ctx.effect, connection: { fetch: { register: () => () => {} } } })
    },
    get(name) {
      return name === 'systemPrompt'
        ? {
            section(definition) {
              sections.push(definition)
              return () => {}
            },
          }
        : undefined
    },
  }
  return { ctx, tools, sections }
}

test('apply：includeInPrompt 默认注册系统提示段，false 时跳过', async () => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'ghd-ensure-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const first = fakeApplyContext()
    await apply(first.ctx, { enabled: true, defaultDest: home })
    assert.ok(first.tools.has('github_ensure'))
    assert.equal(first.sections.length, 1)
    assert.match(first.sections[0].name, /auto-download/)
    assert.match(first.sections[0].text, /github_ensure/)

    const second = fakeApplyContext()
    await apply(second.ctx, { enabled: true, defaultDest: home, includeInPrompt: false })
    assert.ok(second.tools.has('github_ensure'))
    assert.equal(second.sections.length, 0)
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    await fsp.rm(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 })
  }
})
