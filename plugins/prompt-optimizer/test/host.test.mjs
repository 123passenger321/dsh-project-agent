import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'

/** 用最小 cordis 上下文挂载插件，捕获路由与工具。 */
function mount(services = {}) {
  let route
  let tool
  const ctx = {
    get: (key) => services[key],
    inject(_deps, callback) {
      const scope = {
        effect: (fn) => fn(),
        connection: { fetch: { register(r) { route = r; return async () => {} } } },
        tools: { register(t) { tool = t; return () => {} } },
      }
      callback(scope)
    },
  }
  apply(ctx, {})
  assert.ok(route, 'fetch route registered')
  assert.ok(tool, 'tool registered')
  return {
    route,
    tool,
    async post(text) {
      const response = await route.fetch(new Request('http://dsh.local/api/prompt-optimizer', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
      }))
      return { status: response.status, body: await response.json() }
    },
    async get() {
      const response = await route.fetch(new Request('http://dsh.local/api/prompt-optimizer'))
      return { status: response.status, body: await response.json() }
    },
  }
}

/** 假的宿主模型：按调用次序返回文本或抛错，并记录每次 options。 */
function mockModel(replyFor) {
  const calls = []
  return {
    calls,
    services: {
      agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) },
      llm: {
        stream() { throw new Error('unused direct stream') },
        async prepareCall(config) {
          return {
            config,
            stream(options) {
              calls.push(options)
              const reply = typeof replyFor === 'function' ? replyFor(calls.length, options) : replyFor
              return (async function* () {
                if (reply instanceof Error) throw reply
                yield { type: 'text-delta', text: reply }
                yield { type: 'finish', reason: { kind: 'stop' } }
              })()
            },
          }
        },
      },
    },
  }
}

function bodyOf(toolText) {
  let rest = toolText.slice(toolText.indexOf('\n\n') + 2)
  // 规则回落时引擎行后面会先跟一段（原因说明），真正的正文在它之后。
  if (rest.startsWith('（')) {
    const gap = rest.indexOf('\n\n')
    if (gap >= 0) rest = rest.slice(gap + 2)
  }
  return rest
}

test('rule fallback keeps every original sentence and adds structure + acceptance', async () => {
  const { tool } = mount({})
  const input = '帮我把这个文件夹里的图片都压缩一下，别改原图，输出到 out 目录，路径 E:\\photos\\raw，质量 80%'
  const result = await tool.execute({ text: input }, {})
  assert.match(result.text, /本地规则引擎/)
  const optimized = bodyOf(result.text)
  for (const piece of ['把这个文件夹里的图片都压缩一下', '别改原图', '输出到 out 目录', '路径 E:\\photos\\raw', '质量 80%']) {
    assert.ok(optimized.includes(piece), `missing: ${piece}\n${optimized}`)
  }
  for (const heading of ['目标：', '背景与输入：', '要求：', '输出格式：', '验收标准：']) {
    assert.ok(optimized.includes(heading), `missing heading ${heading}`)
  }
  assert.ok(!optimized.includes('原文：'))
})

test('rule fallback completes acceptance for already-structured drafts and keeps complete ones verbatim', async () => {
  const { tool } = mount({})
  const partial = '目标：优化登录流程\n要求：\n- 不要改动接口\n- 保持兼容'
  const added = bodyOf((await tool.execute({ text: partial }, {})).text)
  assert.ok(added.startsWith(partial))
  assert.ok(added.includes('验收标准：'))

  const complete = `${partial}\n\n验收标准：\n- 登录接口回归通过。`
  const kept = bodyOf((await tool.execute({ text: complete }, {})).text)
  assert.equal(kept, complete)
})

test('GET probe reports readiness and model limits', async () => {
  const mock = mockModel('目标：x\n\n验收标准：\n- y')
  const { get } = mount(mock.services)
  const { status, body } = await get()
  assert.equal(status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.ready, true)
  assert.equal(body.provider, 'deepseek-account')
  assert.equal(body.model, 'deepseek-flash')
  assert.equal(body.version, 2)
})

test('model path returns structured result and repairs omitted hard facts in a second call', async () => {
  let n = 0
  const first = '目标：压缩 E:\\photos\\raw 里的图片并输出到 out 目录。\n\n要求：\n- 别改原图\n\n验收标准：\n- out 目录有压缩后的图片。'
  const second = '目标：压缩 E:\\photos\\raw 里的图片并输出到 out 目录。\n\n要求：\n- 别改原图\n- 质量 80%（可按需调整）\n\n输出格式：\n- 输出到 out 目录\n\n验收标准：\n- 原图未被改动；out 目录内图片体积变小且可正常打开。'
  const mock = mockModel(() => (++n === 1 ? first : second))
  const { post } = mount(mock.services)
  const input = '帮我把 E:\\photos\\raw 里的图片压缩后输出到 out 目录，别改原图，质量 80%'
  const { status, body } = await post(input)
  assert.equal(status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.engine, 'model')
  assert.equal(mock.calls.length, 2)
  assert.ok(body.optimized.includes('80%'))
  assert.ok(body.optimized.includes('E:\\photos\\raw'))
  assert.deepEqual(body.sections, ['目标', '要求', '输出格式', '验收标准'])
  assert.equal(body.inputChars, input.length)
  assert.equal(body.outputChars, body.optimized.length)
  assert.equal(body.changed, true)
  assert.ok(mock.calls[1].messages[0].content[0].text.includes('遗漏'))
})

test('still-missing hard facts are appended under a preserve section after repair', async () => {
  const reply = '目标：压缩图片并输出到 out 目录。\n\n要求：\n- 别改原图\n\n验收标准：\n- 结果可正常打开。'
  const mock = mockModel(reply)
  const { post } = mount(mock.services)
  const input = '帮我把 E:\\photos\\raw 里的图片压缩后输出到 out 目录，别改原图，质量 80%'
  const { body } = await post(input)
  assert.equal(mock.calls.length, 2)
  assert.ok(body.optimized.includes('补充信息（原样保留）'))
  assert.ok(body.optimized.includes('E:\\photos\\raw'))
  assert.ok(body.optimized.includes('80%'))
})

test('model failure falls back to the local rule engine with a note', async () => {
  const mock = mockModel(() => new Error('boom'))
  const { post } = mount(mock.services)
  const { status, body } = await post('帮我写个脚本，把图片压缩，别改原图')
  assert.equal(status, 200)
  assert.equal(body.engine, 'rule')
  assert.match(body.note, /模型调用失败（boom）/)
  assert.ok(body.optimized.includes('验收标准：'))
})

test('model output is unwrapped from code fences', async () => {
  const mock = mockModel('```markdown\n目标：写一个脚本\n\n要求：\n- 别改原图\n\n验收标准：\n- 原图未被修改。\n```')
  const { post } = mount(mock.services)
  const { body } = await post('帮我写个脚本，别改原图')
  assert.ok(body.optimized.startsWith('目标：写一个脚本'))
  assert.ok(!body.optimized.includes('```'))
})

test('empty draft is rejected with EMPTY_TEXT', async () => {
  const { post } = mount({})
  const { status, body } = await post('   ')
  assert.equal(status, 400)
  assert.equal(body.ok, false)
  assert.equal(body.code, 'EMPTY_TEXT')
})
