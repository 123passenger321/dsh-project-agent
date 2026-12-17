import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { promises as fsp } from 'node:fs'

const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'token-lean-'))
process.env.DSH_HOME = home
const mod = await import('../index.js')

test('默认关闭：没有开关文件时不注入', () => {
  assert.equal(mod.isEnabled(), false)
})

test('setEnabled 写入/移除停用名单，保留其它项', async () => {
  const file = path.join(home, 'command-skill-toggles.json')
  await fsp.writeFile(file, JSON.stringify({ version: 1, defaultsVersion: 2, commands: ['other-plugin'], skills: [] }), 'utf8')
  await mod.setEnabled(false)
  let raw = JSON.parse(await fsp.readFile(file, 'utf8'))
  assert.equal(raw.commands.includes('tokenlean'), true)
  assert.equal(raw.commands.includes('other-plugin'), true)
  assert.equal(mod.isEnabled(), false)
  await mod.setEnabled(true)
  raw = JSON.parse(await fsp.readFile(file, 'utf8'))
  assert.equal(raw.commands.includes('tokenlean'), false)
  assert.equal(mod.isEnabled(), true)
})

test('appendInstruction 对数组 content 只加一次', () => {
  const msg = { role: 'system', content: [{ type: 'text', text: 'base' }] }
  assert.equal(mod.appendInstruction(msg), true)
  assert.equal(mod.appendInstruction(msg), false)
  assert.match(msg.content.at(-1).text, /\[token-lean\]/)
})

test('appendInstruction 支持字符串 content', () => {
  const msg = { role: 'system', content: 'base' }
  assert.equal(mod.appendInstruction(msg), true)
  assert.match(msg.content, /\[token-lean\]/)
})

test('patchSession：开启时注入，关闭时不注入', async () => {
  class FakeSession {
    constructor() { this.events = [] }
    append(type, data) { this.events.push({ type, data }); return { type, seq: this.events.length } }
  }
  const session = new FakeSession()
  assert.equal(mod.patchSession(session), true)
  assert.equal(mod.patchSession(session), true, '幂等')

  await mod.setEnabled(true)
  session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys-1' }] } })
  assert.match(session.events[0].data.message.content.at(-1).text, /\[token-lean\]/)

  await mod.setEnabled(false)
  session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys-2' }] } })
  assert.equal(session.events[1].data.message.content.length, 1)
})

test('patchSession：批量 append 也能注入', async () => {
  class FakeSession {
    constructor() { this.events = [] }
    append(type, data) { this.events.push({ type, data }); return { type, seq: this.events.length } }
  }
  const session = new FakeSession()
  assert.equal(mod.patchSession(session), true)
  await mod.setEnabled(true)
  const msg = { role: 'system', content: [{ type: 'text', text: 'batch-sys' }] }
  session.append([['system/message', { message: msg }]], undefined)
  const rows = session.events[0].type
  assert.match(rows[0][1].message.content.at(-1).text, /\[token-lean\]/)
})

test('injectIntoOptions：请求层注入 system 消息', async () => {
  const options = { messages: [{ role: 'system', content: [{ type: 'text', text: 'base' }] }, { role: 'user', content: 'hi' }] }
  const ok = mod.injectIntoOptions(options)
  assert.equal(ok, true)
  assert.match(options.messages[0].content.at(-1).text, /\[token-lean\]/)
  assert.equal(mod.injectIntoOptions(options), false, '幂等')
})

test('patchSession：对冻结的 system message 也能注入（传新 data 给原 append）', async () => {
  class FakeSession {
    constructor() { this.events = [] }
    append(type, data) { this.events.push({ type, data }); return { type, seq: this.events.length } }
  }
  const s = new FakeSession()
  mod.patchSession(s)
  await mod.setEnabled(true)
  const msg = Object.freeze({ role: 'system', content: Object.freeze([{ type: 'text', text: 'frozen-sys' }]) })
  s.append('system/message', Object.freeze({ message: msg }))
  const got = s.events[0].data.message
  assert.match(got.content.at(-1).text, /\[token-lean\]/)
  assert.equal(Object.isFrozen(got), false)
})
