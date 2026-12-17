import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createPromptbridgeLane } from '../lib/lanes/promptbridge.mjs'
import { createLane } from '../lib/lanes/index.mjs'

// 自包含夹具：available() 会检查 bridgeDir/pb/cli.py 是否存在。
const PY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cowork-pb-fixture-'))
fs.mkdirSync(path.join(PY_DIR, 'pb'), { recursive: true })
fs.writeFileSync(path.join(PY_DIR, 'pb', 'cli.py'), '# test fixture\n')

/** 伪造 child_process.spawn：按调用序号返回预设 stdout/stderr/退出码。 */
function fakeSpawn(handler) {
  const calls = []
  const spawn = (python, args, options) => {
    const index = calls.length
    calls.push({ python, args, options, payload: (() => { try { return JSON.parse(args[2]) } catch { return null } })() })
    const result = handler(index, python, args, options) || {}
    let closed = false
    const streams = { stdout: [], stderr: [] }
    const makeStream = (name) => ({
      setEncoding() {},
      on(event, cb) { if (event === 'data') streams[name].push(cb) },
    })
    const child = {
      stdout: makeStream('stdout'),
      stderr: makeStream('stderr'),
      on(event, cb) {
        if (event === 'close') {
          setTimeout(() => { if (closed) return; closed = true; cb(typeof result.code === 'number' ? result.code : 0) }, result.closeDelay ?? 8)
        } else if (event === 'error') {
          if (result.error) setTimeout(() => cb(result.error), 2)
        }
      },
      kill() { closed = true },
    }
    setTimeout(() => {
      if (result.stdout) for (const emit of streams.stdout) emit(result.stdout)
      if (result.stderr) for (const emit of streams.stderr) emit(result.stderr)
    }, result.dataDelay ?? 1)
    return child
  }
  return { spawn, calls }
}

function makeDef(extra) {
  return Object.assign({
    id: 'kimi',
    label: 'Kimi',
    model: 'Kimi 桌面版',
    targetId: 'kimi-code',
    pythonPath: process.execPath,
    bridgeDir: PY_DIR,
    timeoutMs: 5000,
  }, extra || {})
}

test('成功调用：payload 结构正确、带 marker 约定、回复只取 marker 之后内容', async () => {
  const reply = '历史对话：请把上面两个问题一起回答…\n<<<COWORK>>>\n这是本次的干净答案。'
  const fake = fakeSpawn(() => ({ stdout: JSON.stringify({ ok: true, data: { reply, target_id: 'kimi-code', target_name: 'Kimi', elapsed_ms: 1234 } }) }))
  const lane = createPromptbridgeLane(makeDef(), { spawn: fake.spawn })
  const out = await lane.complete({ system: 's', prompt: '写三条中文界面文案' })
  assert.equal(fake.calls.length, 1)
  const call = fake.calls[0]
  assert.equal(call.python, process.execPath)
  assert.deepEqual(call.args.slice(0, 2), ['-m', 'pb.cli'])
  assert.equal(path.resolve(call.options.cwd), path.resolve(PY_DIR))
  assert.equal(call.payload.op, 'ask')
  assert.equal(call.payload.target_id, 'kimi-code')
  assert.ok(call.payload.text.indexOf('写三条中文界面文案') >= 0)
  assert.ok(call.payload.text.indexOf('<<<COWORK>>>') >= 0, '应带 marker 约定')
  assert.equal(out.text, '这是本次的干净答案。')
  assert.ok(out.latencyMs >= 0)
})

test('CLI 返回 ok:false 且目标不可用时，抛中文错误且不重试', async () => {
  const fake = fakeSpawn(() => ({ stdout: JSON.stringify({ ok: false, error: '未找到窗口：标题包含「Kimi」', code: 'target_unavailable' }) }))
  const lane = createPromptbridgeLane(makeDef(), { spawn: fake.spawn })
  await assert.rejects(() => lane.complete({ prompt: 'hi' }), (error) => {
    assert.match(String(error.message), /Kimi 桌面版调用失败/)
    assert.match(String(error.message), /未找到窗口/)
    return true
  })
  assert.equal(fake.calls.length, 1, '目标不可用不应重试')
})

test('空回复会重试一次，第二次成功则返回答案', async () => {
  const fake = fakeSpawn((index) => {
    if (index === 0) return { stdout: JSON.stringify({ ok: true, data: { reply: '' } }) }
    return { stdout: JSON.stringify({ ok: true, data: { reply: '<<<COWORK>>>\n第二次的答案' } }) }
  })
  const lane = createPromptbridgeLane(makeDef(), { spawn: fake.spawn })
  const out = await lane.complete({ prompt: 'hi' })
  assert.equal(fake.calls.length, 2)
  assert.equal(out.text, '第二次的答案')
})

test('进程启动失败抛中文错误', async () => {
  const fake = fakeSpawn(() => ({ error: new Error('spawn EPERM') }))
  const lane = createPromptbridgeLane(makeDef(), { spawn: fake.spawn })
  await assert.rejects(() => lane.complete({ prompt: 'hi' }), /Kimi 桌面版|EPERM/)
})

test('长提示词被截断，payload.text 不超过 CLI 上限', async () => {
  let captured = ''
  const fake = fakeSpawn((index, python, args) => {
    captured = args[2]
    return { stdout: JSON.stringify({ ok: true, data: { reply: '<<<COWORK>>>\nok' } }) }
  })
  const lane = createPromptbridgeLane(makeDef({ maxTextChars: 1800 }), { spawn: fake.spawn })
  await lane.complete({ prompt: '长'.repeat(9000) })
  const payload = JSON.parse(captured)
  assert.ok(payload.text.length <= 4000, 'text 长度 ' + payload.text.length)
  assert.ok(payload.text.indexOf('已截断') >= 0)
  assert.ok(payload.text.indexOf('尾部保留') >= 0, 'v0.2 应头尾双段保留，不能只留头部')
})

test('读回内容缺少约定标记时判失败（防止把别的窗口内容当产出）', async () => {
  const fake = fakeSpawn(() => ({ stdout: JSON.stringify({ ok: true, data: { reply: '这是某个文档窗口的 OCR 噪声，没有约定标记。' } }) }))
  const lane = createPromptbridgeLane(makeDef(), { spawn: fake.spawn })
  await assert.rejects(() => lane.complete({ prompt: 'hi' }), (error) => {
    assert.equal(error.kind, 'marker-missing')
    assert.match(String(error.message), /缺少约定标记/)
    return true
  })
  assert.equal(fake.calls.length, 1, '标记缺失不重试，直接交给自愈')
})

test('并发调用被串行化（同一时刻只有一个子进程）', async () => {
  let active = 0
  let maxActive = 0
  const fake = fakeSpawn(() => {
    active += 1
    maxActive = Math.max(maxActive, active)
    setTimeout(() => { active -= 1 }, 40)
    return { stdout: JSON.stringify({ ok: true, data: { reply: '<<<COWORK>>>\n排队答案' } }), closeDelay: 50 }
  })
  const lane = createPromptbridgeLane(makeDef({ targetId: 'kimi-serial' }), { spawn: fake.spawn })
  const results = await Promise.all([lane.complete({ prompt: 'a' }), lane.complete({ prompt: 'b' }), lane.complete({ prompt: 'c' })])
  assert.equal(results.length, 3)
  assert.equal(maxActive, 1, '并发数 ' + maxActive)
  assert.equal(fake.calls.length, 3)
})

test('available：目标就绪返回 ok:true，目标不可用返回 ok:false', async () => {
  const okSpawn = fakeSpawn(() => ({ stdout: JSON.stringify({ ok: true, data: { targets: [{ id: 'kimi-code', name: 'Kimi Code (K3.1 Pro)', available: { ok: true, message: '窗口就绪：Kimi' } }] } }) }))
  const okLane = createPromptbridgeLane(makeDef({ targetId: 'kimi-code' }), { spawn: okSpawn.spawn })
  const ok = await okLane.available()
  assert.equal(ok.ok, true)
  assert.match(ok.detail, /窗口就绪|Kimi/)

  const badSpawn = fakeSpawn(() => ({ stdout: JSON.stringify({ ok: true, data: { targets: [{ id: 'kimi-x', name: 'Kimi', available: { ok: false, message: '未找到窗口' } }] } }) }))
  const badLane = createPromptbridgeLane(makeDef({ targetId: 'kimi-x' }), { spawn: badSpawn.spawn })
  const bad = await badLane.available()
  assert.equal(bad.ok, false)
  assert.match(bad.detail, /未找到窗口/)
})

test('createLane 支持 type=promptbridge', () => {
  const lane = createLane({ id: 'kimi', label: 'Kimi', type: 'promptbridge', targetId: 'kimi-code', bridgeDir: PY_DIR, pythonPath: process.execPath }, {})
  assert.equal(lane.kind, 'promptbridge')
  assert.equal(typeof lane.complete, 'function')
})
