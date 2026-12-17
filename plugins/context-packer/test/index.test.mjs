/**
 * End-to-end test of the Host half (`index.js`) against fake DSH services.
 *
 * It exercises the real lib modules (session-context / local-context) over a
 * temp directory and a fake session corpus, and checks the exact tool output
 * contracts, the written markdown pack, and the handoff prompt injection.
 */

import assert from 'node:assert/strict'
import fsPromises from 'node:fs/promises'
import nodeFs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply } from '../index.js'

const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'context-packer-e2e-'))
const cleanups = []
try {
  // --- temp workspace -----------------------------------------------------
  await fsPromises.mkdir(path.join(root, 'notes'), { recursive: true })
  await fsPromises.writeFile(path.join(root, 'notes', 'plan.md'), '# Plan\n\n1. read conversations\n2. write pack\n', 'utf8')
  await fsPromises.writeFile(path.join(root, 'package.json'), '{"name":"fixture"}\n', 'utf8')
  await fsPromises.writeFile(path.join(root, 'image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))

  // --- fake fs service ----------------------------------------------------
  const fsService = {
    async resolve(p, opts = {}) {
      assert.ok(typeof p === 'string')
      const absolute = path.isAbsolute(p) ? path.normalize(p) : path.resolve(opts.cwd ?? root, p)
      return { targetKey: absolute, displayPath: absolute }
    },
    processPath(target) {
      return target.targetKey
    },
    async stat(target) {
      try {
        const stat = await fsPromises.stat(target.targetKey)
        return {
          version: 'v1',
          type: stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other',
          size: stat.size,
        }
      } catch {
        return undefined
      }
    },
    async lstat(p, opts = {}) {
      const absolute = path.isAbsolute(p) ? p : path.resolve(opts.cwd ?? root, p)
      try {
        const stat = await fsPromises.lstat(absolute)
        return { version: 'v1', type: stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other', size: stat.size }
      } catch {
        return undefined
      }
    },
    async readText(target) {
      const text = await fsPromises.readFile(target.targetKey, 'utf8')
      if (text.includes('\u0000')) throw new Error('binary file')
      return text
    },
    async readByteRange(target, range) {
      const handle = await fsPromises.open(target.targetKey, 'r')
      try {
        const buffer = Buffer.alloc(range.length)
        const { bytesRead } = await handle.read(buffer, 0, range.length, range.offset)
        return buffer.subarray(0, bytesRead)
      } finally {
        await handle.close()
      }
    },
    async listDir(target) {
      const entries = await fsPromises.readdir(target.targetKey, { withFileTypes: true })
      const out = []
      for (const entry of entries) {
        const absolute = path.join(target.targetKey, entry.name)
        let size
        try {
          size = (await fsPromises.stat(absolute)).size
        } catch {
          size = undefined
        }
        out.push({
          name: entry.name,
          type: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other',
          target: { targetKey: absolute, displayPath: absolute },
          ...(size === undefined ? {} : { size }),
        })
      }
      return out.sort((a, b) => a.name.localeCompare(b.name))
    },
    async writeText(target, content) {
      await fsPromises.mkdir(path.dirname(target.targetKey), { recursive: true })
      await fsPromises.writeFile(target.targetKey, content, 'utf8')
      return { operation: 'update', version: 'v2', before: null, after: content }
    },
  }

  // --- fake session corpus ------------------------------------------------
  const now = Date.now()
  const headers = {
    'session-a': { version: 1, id: 'session-a', createdAt: now - 7200_000, cwd: root, isSeeded: false, agentPreset: 'default' },
    'session-b': { version: 1, id: 'session-b', createdAt: now - 3600_000, cwd: root, isSeeded: false },
    'session-c': { version: 1, id: 'session-c', createdAt: now - 1800_000, cwd: root, isSeeded: false, origin: 'subagent', parentSession: 'session-a' },
  }
  const surfaces = {
    'session-a': [
      { type: 'user/message', seq: 1, time: now - 7200_000, data: { role: 'user', content: [{ type: 'text', text: '请把其他对话整理成上下文，给新任务的 AI 阅读。' }] } },
      {
        type: 'assistant/message',
        seq: 2,
        time: now - 7100_000,
        data: {
          message: {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: 'internal reasoning must not leak' },
              { type: 'text', text: '好的，我先看看工作区里的笔记。' },
              { type: 'tool-call', id: 'call-1', name: 'read_files', arguments: '{"paths":["notes/plan.md"]}' },
            ],
          },
        },
      },
      {
        type: 'tool/result',
        seq: 3,
        time: now - 7000_000,
        data: { message: { role: 'tool', content: [{ type: 'text', text: '# Plan\n1. read conversations\n2. write pack' }], source: { kind: 'tool', callId: 'call-1' } } },
      },
      {
        type: 'assistant/message',
        seq: 4,
        time: now - 6900_000,
        data: { message: { role: 'assistant', content: [{ type: 'text', text: '上下文打包器已完成，工具为 context_build。' }] } },
      },
    ],
    'session-b': [
      { type: 'user/message', seq: 1, time: now - 3600_000, data: { role: 'user', content: [{ type: 'text', text: '把 AI 笔记整理一下，重点是大模型参数。' }] } },
      { type: 'assistant/message', seq: 2, time: now - 3500_000, data: { message: { role: 'assistant', content: [{ type: 'text', text: '笔记已整理为参数表，见 AI_glass_模型参数汇总表.xlsx。' }] } } },
      {
        type: 'tool/result',
        seq: 3,
        time: now - 3400_000,
        data: {
          message: { role: 'tool', content: [{ type: 'text', text: 'ENOENT: file missing' }], isError: true, source: { kind: 'tool', callId: 'call-x' } },
          error: { name: 'FsError', code: 'FS_NOT_FOUND' },
        },
      },
    ],
    'session-c': [
      { type: 'user/message', seq: 1, time: now - 1800_000, data: { role: 'user', content: [{ type: 'text', text: '子代理任务：检查上下文工具。' }] } },
      { type: 'assistant/message', seq: 2, time: now - 1700_000, data: { message: { role: 'assistant', content: [{ type: 'text', text: '检查完成。' }] } } },
    ],
  }
  const titles = {
    'session-a': { title: '@local/context-packer 开发', messageSeqs: [1], source: { kind: 'user' }, eventSeq: 5, updatedAt: now - 6900_000 },
    'session-b': { title: 'AI 笔记整理', messageSeqs: [1], source: { kind: 'user' }, eventSeq: 3, updatedAt: now - 3400_000 },
    'session-c': { title: '子代理检查', messageSeqs: [1], source: { kind: 'user' }, eventSeq: 2, updatedAt: now - 1700_000 },
  }
  const sessionQuery = {
    async listSessions() {
      return ['session-b', 'session-c', 'session-a'].map((id) => ({ header: headers[id], live: false, persisted: true }))
    },
    async readSurface(id, signal) {
      if (!surfaces[id]) throw new Error(`missing session ${id}`)
      return { session: headers[id], inheritedEventCount: 0, capturedThroughSeq: surfaces[id].at(-1).seq, events: surfaces[id] }
    },
    async readTitle(id) {
      return titles[id]
    },
    async readTitleSnapshots(ids) {
      return ids.map((id) => titles[id]
        ? { sessionId: id, status: 'fulfilled', value: { session: headers[id], title: titles[id] } }
        : { sessionId: id, status: 'rejected', reason: new Error('no title') })
    },
    async searchSessions(request) {
      const query = String(request.query ?? '')
      const items = []
      for (const [id, events] of Object.entries(surfaces)) {
        const best = events.find((event) => event.type === 'user/message' && event.data.content.some((block) => block.type === 'text' && block.text.includes(query)))
        if (best) {
          items.push({
            header: headers[id],
            live: false,
            persisted: true,
            bestMatch: {
              sessionId: id,
              seq: best.seq,
              type: best.type,
              time: best.time,
              surface: 'current',
              snippet: best.data.content.find((block) => block.type === 'text').text,
            },
          })
        }
      }
      return { items }
    },
    async searchEvents(request) {
      const events = surfaces[request.sessionId] ?? []
      const items = events
        .filter((event) => event.type === 'user/message' || event.type === 'assistant/message')
        .filter((event) => JSON.stringify(event.data).includes(String(request.query)))
        .map((event) => ({ sessionId: request.sessionId, seq: event.seq, type: event.type, time: event.time, surface: 'current', snippet: 'match snippet' }))
      return { items, session: headers[request.sessionId] }
    },
  }

  // --- fake plugin context ------------------------------------------------
  const registered = new Map()
  const promptContexts = []
  const disposers = []
  const agent = { id: 'session-a' }
  const session = { id: 'session-a', header: headers['session-a'] }
  const fakeCtx = {
    tools: {
      register(definition) {
        assert.ok(typeof definition.name === 'string')
        assert.ok(typeof definition.execute === 'function')
        assert.ok(definition.output && typeof definition.output.render === 'function')
        assert.ok(definition.output.schema)
        registered.set(definition.name, definition)
        return () => registered.delete(definition.name)
      },
    },
    systemPrompt: {
      context(contribution) {
        promptContexts.push(contribution)
        return () => {}
      },
    },
    get(name) {
      if (name === 'sessionQuery') return sessionQuery
      if (name === 'fs') return fsService
      if (name === 'sessions') return { get: (id) => (id === 'session-a' ? session : undefined) }
      if (name === 'workingDirectory') return { get: () => root, defaultDirectory: root }
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: 'workspace-write', workspaceRoot: root }) }
      if (name === 'systemPrompt') return {
        context(contribution) {
          promptContexts.push(contribution)
          return () => {}
        },
      }
      return undefined
    },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    inject(names, callback) {
      assert.deepEqual(names, ['systemPrompt'])
      callback(this)
      return undefined
    },
  }

  apply(fakeCtx, {
    outputDir: '.dsh-context',
    handoff: { enabled: true, path: '.dsh-context/HANDOFF.md', maxChars: 12000 },
  })

  assert.deepEqual([...registered.keys()].sort(), ['context_build', 'context_read', 'context_sources'])
  assert.equal(promptContexts.length, 1, 'handoff prompt context registered')

  const exec = { agent, signal: new AbortController().signal, arguments: {} }
  const call = async (name, args) => {
    const definition = registered.get(name)
    const value = await definition.execute(args, { ...exec, arguments: args })
    const schema = definition.output.schema
    // Contract check: every required field present, no unexpected field.
    for (const required of schema.required ?? []) assert.ok(Object.hasOwn(value, required), `${name} missing ${required}`)
    for (const key of Object.keys(value)) assert.ok(Object.hasOwn(schema.properties, key), `${name} extra ${key}`)
    const content = definition.output.render(args, value)
    assert.ok(Array.isArray(content) && content.length > 0)
    for (const block of content) assert.equal(block.type, 'text')
    return { value, text: content.map((block) => block.text).join('\n') }
  }

  // 1. context_sources lists non-subagent sessions with titles.
  {
    const { value, text } = await call('context_sources', { limit: 10 })
    assert.equal(value.search_used, false)
    assert.equal(value.count, 2)
    assert.ok(value.sessions.every((entry) => entry.id !== 'session-c'))
    const first = value.sessions.find((entry) => entry.id === 'session-a')
    assert.equal(first.title, '@local/context-packer 开发')
    assert.equal(first.cwd, root)
    assert.match(text, /conversation\(s\)/)
  }

  // 2. context_sources full-text search returns a snippet.
  {
    const { value } = await call('context_sources', { query: '整理成上下文' })
    assert.equal(value.search_used, true)
    assert.equal(value.count, 1)
    assert.equal(value.sessions[0].id, 'session-a')
    assert.match(value.sessions[0].match, /上下文/)
  }

  // 3. context_build packs conversations + local files and writes the markdown.
  {
    const { value, text } = await call('context_build', {
      title: 'E2E pack',
      session_ids: ['session-a', 'session-b'],
      paths: [path.join(root, 'notes')],
      max_chars: 60000,
      max_files: 10,
    })
    assert.ok(value.path.endsWith('.md'), value.path)
    assert.equal(value.handoff_path, null)
    assert.ok(value.chars > 300, `pack too small: ${value.chars}`)
    assert.match(text, /Context pack written to/)
    const absolute = path.join(root, value.path)
    const markdown = await fsPromises.readFile(absolute, 'utf8')
    assert.match(markdown, /^# Context pack: E2E pack/mu)
    assert.match(markdown, /## Conversation context/u)
    assert.match(markdown, /请把其他对话整理成上下文/u)
    assert.match(markdown, /AI 笔记整理/u)
    assert.match(markdown, /## Local files/u)
    assert.match(markdown, /plan\.md/u)
    assert.doesNotMatch(markdown, /internal reasoning must not leak/u)
    assert.doesNotMatch(markdown, /ENOENT/u)
    assert.ok(value.files_included >= 1)
    assert.ok(value.sections.some((section) => section.title === 'Conversation context'))
    assert.ok(value.sections.some((section) => section.title === 'Local files'))
  }

  // 4. context_build can write the auto-injected handoff file.
  {
    const { value } = await call('context_build', {
      title: 'Handoff pack',
      session_ids: ['session-b'],
      output_path: '.dsh-context/latest.md',
      write_handoff: true,
      max_chars: 20000,
    })
    assert.equal(value.handoff_path, path.join('.dsh-context', 'HANDOFF.md').replace(/\\/gu, '/'))
    const handoff = await fsPromises.readFile(path.join(root, '.dsh-context', 'HANDOFF.md'), 'utf8')
    assert.match(handoff, /Context pack: Handoff pack/u)
    // The registered prompt context now injects the handoff text.
    const contribution = promptContexts[0]
    const injected = contribution.text({ scope: agent })
    assert.match(injected, /## Handoff context/u)
    assert.match(injected, /Handoff pack/u)
  }

  // 5. context_read reads a session transcript and a local file.
  {
    const sessionRead = await call('context_read', { session_id: 'session-a', max_chars: 12000 })
    assert.equal(sessionRead.value.kind, 'session')
    assert.match(sessionRead.value.text, /上下文打包器已完成/u)
    assert.match(sessionRead.value.text, /read_files/u)

    const fileRead = await call('context_read', { path: path.join(root, 'notes', 'plan.md'), max_chars: 4000 })
    assert.equal(fileRead.value.kind, 'file')
    assert.match(fileRead.value.text, /read conversations/u)

    const missing = await call('context_read', { path: path.join(root, 'missing.txt') })
    assert.ok(missing.value.warnings.length >= 1)
  }

  // 6. Argument validation rejects an empty pack request.
  {
    const definition = registered.get('context_build')
    await assert.rejects(
      () => definition.execute({ include_workspace_tree: false }, { ...exec, arguments: {} }),
      /Nothing to pack/u,
    )
    const readDefinition = registered.get('context_read')
    await assert.rejects(() => readDefinition.execute({}, { ...exec, arguments: {} }), /Pass session_id or path/u)
  }

  // 7. Workspace listing defaults on when no sources are selected.
  {
    const { value } = await call('context_build', { title: 'Workspace only', max_chars: 8000 })
    assert.ok(value.sections.some((section) => section.title === 'Workspace listing'))
    const markdown = await fsPromises.readFile(path.join(root, value.path), 'utf8')
    assert.match(markdown, /## Workspace listing/u)
  }

  console.log(`ok ${registered.size} tools, E2E checks passed`)
} finally {
  for (const disposer of cleanups.reverse()) {
    try {
      await disposer()
    } catch {
      /* ignore */
    }
  }
  await fsPromises.rm(root, { recursive: true, force: true })
}
