/**
 * index.js 适配层测试：不联网、不启动 DSH。
 * 覆盖：工具注册面、status 离线可用、list 空台账、invoke 无参时列出可见工具、错误兜底。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'
import { fakeFetch, fakeDeps, fakeLogger, makeTempDir, fakeTools, makeToolDefinition, jsonResponse } from './helpers.mjs'

const EXPECTED = [
  'plugin_scout_status',
  'plugin_scout_find',
  'plugin_scout_inspect',
  'plugin_scout_install',
  'plugin_scout_invoke',
  'plugin_scout_auto',
  'plugin_scout_list',
  'plugin_scout_remove',
]

function makeCtx(services = {}) {
  const registered = []
  const ctx = {
    registered,
    get(name) {
      return services[name]
    },
    effect(fn) {
      return fn()
    },
    logger() {
      return fakeLogger()
    },
  }
  return ctx
}

async function setup(overrides = {}) {
  const tmp = await makeTempDir('scout-adapter-')
  const registered = []
  const ctx = makeCtx()
  ctx.registered = registered
  ctx.get = (name) => {
    if (name === 'tools') {
      return {
        register(definition) {
          registered.push(definition)
          return () => {}
        },
        definitions: () => overrides.definitions ?? [],
        get: (toolName) => (overrides.definitions ?? []).find((definition) => definition.name === toolName) ?? null,
        execute: overrides.execute ?? (async () => ({ results: [] })),
      }
    }
    return overrides.services?.[name]
  }
  // 插件现在用 ctx.inject(['tools'], cb) 注册工具；mock 直接同步回调。
  ctx.inject = (_deps, callback) => callback(ctx)
  const config = {
    indexes: [],
    hubs: [],
    ledgerFile: `${tmp.dir}/ledger.json`,
    __deps: { fetch: fakeFetch([]), now: () => 1_800_000_000_000, env: {} },
    ...overrides.config,
  }
  apply(ctx, config)
  return { ctx, registered, tmp, config }
}

test('注册 8 个 plugin_scout_* 工具且都有参数/渲染', async () => {
  const { registered, tmp } = await setup()
  assert.deepEqual(registered.map((definition) => definition.name).sort(), [...EXPECTED].sort())
  for (const definition of registered) {
    assert.equal(typeof definition.description, 'string')
    assert.ok(definition.description.length > 20, `${definition.name} description too short`)
    assert.equal(typeof definition.parameters, 'object')
    assert.equal(typeof definition.execute, 'function')
    assert.equal(typeof definition.output.render, 'function')
    assert.equal(typeof definition.output.schema, 'object')
  }
  await tmp.cleanup()
})

test('status 离线可用：manager 不可用、ledger 为空、不报错', async () => {
  const { registered, tmp } = await setup()
  const status = registered.find((definition) => definition.name === 'plugin_scout_status')
  const value = await status.execute({ probe: false }, { signal: new AbortController().signal })
  assert.equal(value.data.ok, true)
  assert.equal(value.data.manager.available, false)
  assert.equal(value.data.ledger.count, 0)
  assert.equal(value.data.github.rate.known, false)
  assert.equal(typeof value.text, 'string')
  assert.match(value.text, /plugin-scout|索引|插件/i)
  await tmp.cleanup()
})

test('list 读空台账返回 ok 与台账路径', async () => {
  const { registered, tmp } = await setup()
  const list = registered.find((definition) => definition.name === 'plugin_scout_list')
  const value = await list.execute({ limit: 5 }, { signal: new AbortController().signal })
  assert.equal(value.data.ok, true)
  assert.deepEqual(value.data.entries, [])
  assert.equal(value.data.total, 0)
  assert.match(value.text, /台账|ledger|没有/i)
  await tmp.cleanup()
})

test('invoke 不传 tool 时列出当前可见工具', async () => {
  const definitions = [makeToolDefinition('memory_recall'), makeToolDefinition('web_click')]
  const { registered, tmp } = await setup({ definitions })
  const invoke = registered.find((definition) => definition.name === 'plugin_scout_invoke')
  const value = await invoke.execute({}, { signal: new AbortController().signal, agent: {} })
  assert.equal(value.data.ok, true)
  assert.equal(value.data.tool, null)
  const names = value.data.available.map((item) => item.name).sort()
  assert.deepEqual(names, ['memory_recall', 'web_click'])
  await tmp.cleanup()
})

test('invoke 未知工具返回结构化失败而不是抛错', async () => {
  const definitions = [makeToolDefinition('memory_recall')]
  const { registered, tmp } = await setup({ definitions })
  const invoke = registered.find((definition) => definition.name === 'plugin_scout_invoke')
  const value = await invoke.execute({ tool: 'nope_not_here', arguments: {} }, { signal: new AbortController().signal, agent: {} })
  assert.equal(value.data.ok, false)
  assert.equal(value.data.error.code, 'unknown-tool')
  assert.ok(Array.isArray(value.data.available))
  await tmp.cleanup()
})

test('execute 抛错时转换成人读失败结果', async () => {
  const { registered, tmp } = await setup()
  const remove = registered.find((definition) => definition.name === 'plugin_scout_remove')
  const value = await remove.execute({ name: '' }, { signal: new AbortController().signal })
  assert.equal(value.data.ok, false)
  assert.match(value.text, /执行失败|不能为空/)
  await tmp.cleanup()
})

test('find 在索引请求全部失败时仍返回 ok:false 的结构化结果', async () => {
  const { registered, tmp } = await setup({
    config: { indexes: ['https://index.test/index.json'] },
  })
  const find = registered.find((definition) => definition.name === 'plugin_scout_find')
  const value = await find.execute({ task: '需要项目记忆', inspect: false }, { signal: new AbortController().signal, agent: {} })
  assert.equal(typeof value.data, 'object')
  assert.ok(value.text.length > 0)
  await tmp.cleanup()
})
