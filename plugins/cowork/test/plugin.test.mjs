import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as plugin from '../index.js'

function fakeHost() {
  const registered = []
  const toolsService = { register: (def) => { registered.push(def); return () => undefined } }
  const scope = { get: (name) => (name === 'tools' ? toolsService : undefined), effect: (fn) => fn() }
  const ctx = { inject: (names, cb) => cb(scope) }
  return { ctx, registered }
}

test('插件导出 apply，并注册 6 个 cowork_* 工具', () => {
  assert.equal(typeof plugin.apply, 'function')
  assert.equal(plugin.name, 'cowork')
  assert.deepEqual(plugin.inject, ['tools'])
  const host = fakeHost()
  plugin.apply(host.ctx, {})
  const names = host.registered.map((d) => d.name).sort()
  assert.deepEqual(names, ['cowork_doctor', 'cowork_plan', 'cowork_repair', 'cowork_run', 'cowork_runs', 'cowork_status'])
  for (const def of host.registered) {
    assert.ok(def.description.length > 10, def.name + ' 缺少中文描述')
    assert.equal(def.parameters.type, 'object')
    assert.equal(typeof def.execute, 'function')
    assert.equal(typeof def.output.render, 'function')
  }
})

test('cowork_plan 只做离线拆解并返回计划', async () => {
  const host = fakeHost()
  plugin.apply(host.ctx, {})
  const planTool = host.registered.find((d) => d.name === 'cowork_plan')
  const result = await planTool.execute({ task: '1. 梳理需求；2. 实现核心代码；3. 写中文总结' }, {})
  assert.equal(result.data.ok, true)
  assert.ok(result.text.includes('计划'))
  assert.ok(result.data.plan.subtasks.length >= 3)
  const rendered = planTool.output.render({}, result)
  assert.ok(Array.isArray(rendered) && rendered[0].type === 'text')
  assert.ok(rendered[0].text.includes('计划'))
})

test('cowork_plan 空任务给出中文提示而不是抛错', async () => {
  const host = fakeHost()
  plugin.apply(host.ctx, {})
  const planTool = host.registered.find((d) => d.name === 'cowork_plan')
  const result = await planTool.execute({ task: '  ' }, {})
  assert.equal(result.data.ok, false)
  assert.ok(result.text.includes('task'))
})

test('cowork_status 在无 Key 环境下如实报告不可用', async () => {
  const host = fakeHost()
  plugin.apply(host.ctx, {})
  const tool = host.registered.find((d) => d.name === 'cowork_status')
  const result = await tool.execute({}, {})
  assert.equal(typeof result.text, 'string')
  assert.ok(result.text.includes('DSH'))
  assert.ok(result.text.includes('Kimi'))
  assert.ok(/不可用|缺少|Key/.test(result.text), '体检输出应说明不可用原因：' + result.text.slice(0, 200))
})

test('cowork_run 在 demo 模式跑通并返回终稿与产物路径', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cowork-plugin-'))
  try {
    const host = fakeHost()
    plugin.apply(host.ctx, { outputDir: dir, defaultMode: 'demo' })
    const tool = host.registered.find((d) => d.name === 'cowork_run')
    const result = await tool.execute({ task: '为双模型协同写一份中文发布计划', mode: 'demo' }, {})
    assert.equal(result.data.ok, true, result.text.slice(0, 400))
    assert.ok(result.text.includes('最终稿'))
    assert.ok(result.data.runId)
    assert.ok(result.data.stats.subtasks >= 1)
    assert.ok(result.data.outputDir.includes(path.basename(dir)))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('cowork_runs 无历史时也能正常返回', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cowork-plugin-runs-'))
  try {
    const host = fakeHost()
    plugin.apply(host.ctx, { outputDir: dir })
    const tool = host.registered.find((d) => d.name === 'cowork_runs')
    const result = await tool.execute({ limit: 5 }, {})
    assert.equal(typeof result.text, 'string')
    assert.ok(result.text.length > 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
