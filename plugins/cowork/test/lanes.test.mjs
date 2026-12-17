import test from 'node:test'
import assert from 'node:assert/strict'
import { createLane, createLaneRegistry, runPool } from '../lib/lanes/index.mjs'
import { createToolLane } from '../lib/lanes/tool.mjs'
import { mockConfig } from './helpers.mjs'

test('demo 模式两侧都使用 mock 车道且可用', async () => {
  const cfg = mockConfig()
  const reg = createLaneRegistry(cfg, { mode: 'demo' })
  const availability = await reg.availability()
  assert.equal(availability.length, 2)
  for (const a of availability) {
    assert.equal(a.ok, true, a.side + ' 不可用：' + a.detail)
    assert.equal(reg.get(a.side).kind, 'mock')
  }
  assert.ok(reg.get('dsh') && reg.get('kimi'))
})

test('mock 车道输出确定、两侧风格不同、回显任务关键词', async () => {
  const cfg = mockConfig()
  const reg = createLaneRegistry(cfg, { mode: 'demo' })
  const prompt = '【总任务】智能眼镜手语识别\n\n【本步目标】梳理竞品与需求\n\n要求：Markdown'
  const a1 = await reg.get('dsh').complete({ system: 's', prompt })
  const a2 = await reg.get('dsh').complete({ system: 's', prompt })
  const b = await reg.get('kimi').complete({ system: 's', prompt })
  assert.equal(a1.text, a2.text, 'mock 输出必须确定')
  assert.notEqual(a1.text, b.text, '两侧风格应不同')
  assert.ok(a1.text.includes('智能眼镜') || a1.text.includes('竞品'), '应回显任务信息')
  assert.ok(a1.text.length > 80 && b.text.length > 80)
  assert.ok(a1.usage.totalTokens > 0)
  assert.ok(a1.latencyMs >= 0)
})

test('openai 车道缺 Key 时 available=false，且 complete 抛中文错误', async () => {
  const lane = createLane({
    id: 'kimi',
    label: 'Kimi',
    type: 'openai',
    baseUrl: 'https://api.moonshot.cn/v1',
    model: 'kimi-k2-0905-preview',
    apiKeyEnv: 'COWORK_TEST_MISSING_KEY_XYZ',
    timeoutMs: 2000,
  })
  const availability = await lane.available()
  assert.equal(availability.ok, false)
  assert.ok(availability.detail.length > 0)
  await assert.rejects(() => lane.complete({ system: 's', prompt: 'p' }), (err) => {
    assert.ok(String(err.message).length > 0)
    assert.ok(!String(err.message).includes('sk-'), '错误信息不应包含疑似 Key')
    return true
  })
})

test('command 车道对不存在的命令给出 ok:false 而不是崩溃', async () => {
  const lane = createLane({ id: 'x', label: 'X', type: 'command', command: 'cowork-no-such-command-xyz', args: [] })
  const availability = await lane.available()
  assert.equal(availability.ok, false)
})

test('command 车道能用真实命令作为一侧模型', async (t) => {
  const lane = createLane({
    id: 'echo',
    label: 'Echo',
    type: 'command',
    command: process.execPath,
    args: ['-e', 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write("ECHO:"+s.slice(-20)))'],
  })
  let reply
  try {
    reply = await lane.complete({ system: 's', prompt: '你好世界' })
  } catch (error) {
    if (/EPERM|spawn/i.test(String(error.message))) {
      t.skip('当前沙箱禁止子进程，command 车道需要普通终端环境')
      return
    }
    throw error
  }
  assert.ok(reply.text.startsWith('ECHO:'))
})

test('tool 车道：纯数字哨兵切片，丢弃历史残留与界面噪声', async () => {
  let wire = ''
  const lane = createToolLane(
    { id: 'kimi', label: 'Kimi', toolName: 'promptbridge_ask', argName: 'text' },
    {
      invokeTool: async (_name, args) => {
        wire = String(args.text || '')
        const sentinel = wire.split('\n')[0]
        return {
          ok: true,
          text: [
            '上一轮的旧回答：GlassTrain 1.2 升级设计',
            '℃0以',
            sentinel,
            '请写一段开场白',
            '工作了1秒>',
            '这是本轮真正的回答。',
            '℃0以',
          ].join('\n'),
        }
      },
    },
  )
  const reply = await lane.complete({ prompt: '请写一段开场白' })
  assert.ok(wire.startsWith('[['), '提示词应带哨兵前缀，实际：' + wire.slice(0, 20))
  assert.ok(reply.text.includes('这是本轮真正的回答'), reply.text)
  assert.ok(!reply.text.includes('上一轮'), '历史残留应被丢弃：' + reply.text)
  assert.ok(!reply.text.includes('工作了'), '状态噪声应被丢弃：' + reply.text)
  assert.ok(!reply.text.includes('℃0以'), 'OCR 噪声应被丢弃：' + reply.text)
  assert.ok(!reply.text.includes('请写一段开场白'), '回显的提示词应被丢弃：' + reply.text)
})

test('tool 车道：宿主返回 JSON 包时自动解包出 reply 再清理', async () => {
  const lane = createToolLane(
    { id: 'kimi', label: 'Kimi', toolName: 'promptbridge_ask', argName: 'text' },
    {
      invokeTool: async (_name, args) => {
        const sentinel = String(args.text || '').split('\n')[0]
        const payload = {
          target_id: 'kimi-code',
          reply: [sentinel, '手语模型训练台，双击即用，数据只读。', '℃0以'].join('\n'),
        }
        return { ok: true, text: JSON.stringify(payload) }
      },
    },
  )
  const reply = await lane.complete({ prompt: '写一句开场白' })
  assert.equal(reply.text, '手语模型训练台，双击即用，数据只读。', reply.text)
})

test('tool 车道：只读到界面噪声时抛中文错误而不是返回垃圾', async () => {
  const lane = createToolLane(
    { id: 'kimi', label: 'Kimi', toolName: 'promptbridge_ask', argName: 'text' },
    { invokeTool: async () => ({ ok: true, text: '℃0以\n工作了1秒>\n0' }) },
  )
  await assert.rejects(() => lane.complete({ prompt: '写点什么' }), /界面噪声|空文本|过短/)
})

test('host-llm 车道过滤思考分片、规划噪声与整份重复答案', async () => {
  const answer = '# 正式答案\n\n本机通道按会话标识隔离消息，旧响应直接丢弃，避免历史串话。'
  const lane = createLane(
    { id: 'dsh', type: 'host-llm', provider: 'deepseek-account', model: 'deepseek-flash' },
    {
      llm: {
        stream: async function* () {
          yield { kind: 'reasoning', text: '这段隐藏思考不应进入 rawText 或正文' }
          yield { kind: 'text-delta', text: '我们需要回答用户。所以本步需要控制篇幅。确保不写最终150字说明。好。' + answer + answer }
          yield { kind: 'finish' }
        },
      },
    },
  )
  const reply = await lane.complete({ prompt: '写一段说明' })
  assert.equal(reply.text, answer)
  assert.match(reply.rawText, /我们需要回答用户/)
  assert.doesNotMatch(reply.rawText, /隐藏思考/)
})

test('未知车道类型抛中文错误', () => {
  assert.throws(() => createLane({ id: 'x', type: 'not-a-type' }), /车道|类型|未知/)
})

test('runPool 保持顺序、限制并发、单项异常不影响其它', async () => {
  const items = [1, 2, 3, 4, 5]
  let running = 0
  let maxRunning = 0
  const results = await runPool(items, 2, async (n) => {
    running += 1
    maxRunning = Math.max(maxRunning, running)
    await new Promise((r) => setTimeout(r, 5))
    running -= 1
    if (n === 3) throw new Error('第三项失败')
    return n * 10
  })
  assert.equal(results.length, 5)
  assert.ok(maxRunning <= 2, '并发超过限制：' + maxRunning)
  assert.equal(results[0], 10)
  assert.equal(results[4], 50)
  assert.ok(results[2].__error !== undefined, '失败项应带 __error')
})
