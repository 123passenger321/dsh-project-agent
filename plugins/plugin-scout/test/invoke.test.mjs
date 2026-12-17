/**
 * lib/invoke.mjs 单元测试（W3）。
 *
 * 覆盖：definitions 读取/过滤/limit、resolveToolName 精确/后缀/歧义、
 *       execute 调用参数、content 拼接、isError、未知工具、无结果、超时、abort、
 *       参数序列化失败、tools 服务缺失。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { invokeTool, listAvailableTools, resolveToolName } from '../lib/invoke.mjs'
import { fakeTools, makeToolDefinition } from './helpers.mjs'

const AGENT = { id: 'agent-1' }

const DEFINITIONS = [
  makeToolDefinition('@test/dsh-project-memory/memory_search', {
    description: '搜索项目记忆',
    parameters: { query: { type: 'string' } },
  }),
  makeToolDefinition('@test/dsh-project-memory/memory_write'),
  makeToolDefinition('@test/dsh-web-agent/click'),
  makeToolDefinition('dsh_web_agent_screenshot'),
]

const NAMES = DEFINITIONS.map((definition) => definition.name)

/** 构造一个总是成功的 tools 替身。 */
function toolsWithResult(result, extra = {}) {
  return fakeTools({
    definitions: DEFINITIONS,
    execute: async () => ({ results: [{ result }] }),
    ...extra,
  })
}

test('listAvailableTools：带出全部定义（name/description/parameters 原样）', () => {
  const tools = fakeTools({ definitions: DEFINITIONS })
  const result = listAvailableTools({ tools, agent: AGENT })

  assert.equal(result.ok, true)
  assert.equal(result.total, 4)
  assert.equal(result.tools.length, 4)
  assert.equal(result.tools[0].name, '@test/dsh-project-memory/memory_search')
  assert.equal(result.tools[0].description, '搜索项目记忆')
  assert.deepEqual(result.tools[0].parameters, { query: { type: 'string' } })
  assert.equal(result.tools[1].description, '@test/dsh-project-memory/memory_write test tool')
  assert.equal(tools.calls.definitions, 1)
})

test('listAvailableTools：names / prefixes / limit 过滤', () => {
  const tools = fakeTools({ definitions: DEFINITIONS })

  const byNames = listAvailableTools({ tools, agent: AGENT }, { names: ['dsh_web_agent_screenshot', '@test/dsh-web-agent/click'] })
  assert.equal(byNames.ok, true)
  assert.equal(byNames.total, 2)
  assert.deepEqual(byNames.tools.map((tool) => tool.name), ['dsh_web_agent_screenshot', '@test/dsh-web-agent/click'])

  const byPrefix = listAvailableTools({ tools, agent: AGENT }, { prefixes: ['@test/dsh-project-memory/'] })
  assert.equal(byPrefix.total, 2)

  const limited = listAvailableTools({ tools, agent: AGENT }, { limit: 2 })
  assert.equal(limited.total, 4)
  assert.equal(limited.tools.length, 2)

  const noMatch = listAvailableTools({ tools, agent: AGENT }, { names: ['nope'] })
  assert.equal(noMatch.ok, true)
  assert.equal(noMatch.total, 0)
  assert.deepEqual(noMatch.tools, [])
})

test('listAvailableTools：definitions 缺失/抛错 → tools-unavailable', () => {
  const missing = listAvailableTools({ tools: {}, agent: AGENT })
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'tools-unavailable')

  const broken = listAvailableTools({ tools: fakeTools({ throwOnDefinitions: true }), agent: AGENT })
  assert.equal(broken.ok, false)
  assert.equal(broken.error.code, 'tools-unavailable')
  assert.match(broken.error.message, /读取工具列表失败/)
})

test('resolveToolName：精确优先，唯一后缀次之，歧义/未知返回 null', () => {
  // 精确匹配优先于后缀匹配（'foo' 同时是 'plugin/foo' 的后缀）。
  assert.equal(resolveToolName('foo', ['plugin/foo', 'foo']), 'foo')
  // 唯一后缀匹配。
  assert.equal(resolveToolName('memory_search', NAMES), '@test/dsh-project-memory/memory_search')
  assert.equal(resolveToolName('click', NAMES), '@test/dsh-web-agent/click')
  // 大小写不敏感精确匹配。
  assert.equal(resolveToolName('DSH_WEB_AGENT_SCREENSHOT', NAMES), 'dsh_web_agent_screenshot')
  // 歧义（多个后缀命中）→ null。
  assert.equal(resolveToolName('foo', ['a/foo', 'b/foo']), null)
  // 未知 / 空值 / 非字符串 → null。
  assert.equal(resolveToolName('nope', NAMES), null)
  assert.equal(resolveToolName('', NAMES), null)
  assert.equal(resolveToolName(undefined, NAMES), null)
  assert.equal(resolveToolName('x', 'not-an-array'), null)
})

test('invokeTool：成功调用，calls 参数与结果适配正确', async () => {
  const tools = toolsWithResult({
    content: [
      { type: 'text', text: '第一行' },
      { type: 'text', text: '第二行' },
      { type: 'image', data: 'base64' },
    ],
    isError: false,
  })

  const result = await invokeTool({
    tools,
    agent: AGENT,
    callId: 'call-9',
    name: 'memory_search',
    arguments: { query: '项目记忆' },
  })

  assert.equal(result.ok, true)
  assert.equal(result.tool, '@test/dsh-project-memory/memory_search')
  assert.equal(result.text, '第一行\n第二行')
  assert.equal(result.isError, false)
  assert.equal(result.content.length, 3)
  assert.equal(tools.calls.execute.length, 1)
  const input = tools.calls.execute[0]
  assert.equal(input.calls.length, 1)
  assert.equal(input.calls[0].id, 'call-9')
  assert.equal(input.calls[0].name, '@test/dsh-project-memory/memory_search')
  assert.deepEqual(JSON.parse(input.calls[0].arguments), { query: '项目记忆' })
  assert.ok(input.signal instanceof AbortSignal)
  assert.deepEqual(input.agent, AGENT)
})

test('invokeTool：默认 callId 为 scout-1，缺省 arguments 序列化为 {}', async () => {
  const tools = toolsWithResult({ content: [{ type: 'text', text: 'ok' }] })
  const result = await invokeTool({ tools, agent: AGENT, name: 'dsh_web_agent_screenshot' })

  assert.equal(result.ok, true)
  assert.equal(tools.calls.execute[0].calls[0].id, 'scout-1')
  assert.equal(tools.calls.execute[0].calls[0].arguments, '{}')
})

test('invokeTool：未知工具 → unknown-tool，并返回 available 列表', async () => {
  const tools = fakeTools({ definitions: DEFINITIONS })
  const result = await invokeTool({ tools, agent: AGENT, name: 'totally_unknown_tool' })

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'unknown-tool')
  assert.match(result.error.message, /totally_unknown_tool/)
  assert.deepEqual(result.available, NAMES)
  assert.equal(tools.calls.execute.length, 0)
})

test('invokeTool：工具报告 isError → ok:true + isError:true（协议成功）', async () => {
  const tools = toolsWithResult({ content: [{ type: 'text', text: '工具内部错误' }], isError: true })
  const result = await invokeTool({ tools, agent: AGENT, name: 'memory_search' })

  assert.equal(result.ok, true)
  assert.equal(result.isError, true)
  assert.equal(result.text, '工具内部错误')
})

test('invokeTool：result.error → tool-error', async () => {
  const tools = toolsWithResult({ content: [], error: { message: '参数 query 缺失' } })
  const result = await invokeTool({ tools, agent: AGENT, name: 'memory_search' })

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'tool-error')
  assert.equal(result.error.message, '参数 query 缺失')
})

test('invokeTool：无结果 → no-result；execute 抛普通异常 → invoke-failed', async () => {
  const empty = fakeTools({ definitions: DEFINITIONS, execute: async () => ({ results: [] }) })
  const noResult = await invokeTool({ tools: empty, agent: AGENT, name: 'memory_search' })
  assert.equal(noResult.ok, false)
  assert.equal(noResult.error.code, 'no-result')

  const broken = fakeTools({
    definitions: DEFINITIONS,
    execute: async () => {
      throw new Error('execute exploded')
    },
  })
  const failed = await invokeTool({ tools: broken, agent: AGENT, name: 'memory_search' })
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'invoke-failed')
  assert.equal(failed.error.message, 'execute exploded')
})

test('invokeTool：超时（AbortSignal.timeout）→ timeout', async () => {
  const tools = fakeTools({
    definitions: DEFINITIONS,
    execute: (input) =>
      new Promise((_resolve, reject) => {
        const onAbort = () => {
          const error = new Error('工具调用超时')
          error.name = 'AbortError'
          reject(error)
        }
        if (input.signal?.aborted) onAbort()
        else input.signal?.addEventListener('abort', onAbort, { once: true })
      }),
  })

  const result = await invokeTool({ tools, agent: AGENT, name: 'memory_search', timeoutMs: 20 })

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'timeout')
  assert.match(result.error.message, /超时/)
})

test('invokeTool：外部 signal 已 abort → timeout', async () => {
  const controller = new AbortController()
  controller.abort()
  const tools = fakeTools({
    definitions: DEFINITIONS,
    execute: (input) => {
      if (input.signal?.aborted) {
        const error = new Error('aborted by caller')
        error.name = 'AbortError'
        throw error
      }
      return { results: [] }
    },
  })

  const result = await invokeTool({ tools, agent: AGENT, name: 'memory_search', signal: controller.signal })

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'timeout')
  assert.match(result.error.message, /取消/)
})

test('invokeTool：循环引用参数 → invalid-arguments，不调用 execute', async () => {
  const tools = fakeTools({ definitions: DEFINITIONS })
  const circular = {}
  circular.self = circular

  const result = await invokeTool({ tools, agent: AGENT, name: 'memory_search', arguments: circular })

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'invalid-arguments')
  assert.equal(tools.calls.execute.length, 0)
})

test('invokeTool：tools 服务缺失 → tools-unavailable；非对象参数 → TypeError', async () => {
  const missing = await invokeTool({})
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'tools-unavailable')

  const noExecute = fakeTools({ definitions: DEFINITIONS })
  noExecute.execute = undefined
  const result = await invokeTool({ tools: noExecute, agent: AGENT, name: 'memory_search' })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'tools-unavailable')

  await assert.rejects(() => invokeTool(null), TypeError)
})
