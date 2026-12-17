/**
 * plugin-scout 共享测试工具（Lead 维护）。
 *
 * 目标：所有模块测试都不联网、不依赖真实 DSH。
 * 用法：
 *   import { fakeDeps, fakeFetch, jsonResponse, makeIndex, makeCandidate,
 *            makeInspection, fakeTools, fakeManager, makeTempDir } from './helpers.mjs'
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
export const FIXTURES = path.join(TEST_DIR, 'fixtures')
export const PLUGIN_ROOT = path.dirname(TEST_DIR)

// ---------------------------------------------------------------- HTTP

/** 200 JSON Response。 */
export function jsonResponse(value, init = {}) {
  return new Response(JSON.stringify(value), {
    status: 200,
    ...init,
    headers: { 'content-type': 'application/json; charset=utf-8', ...(init.headers ?? {}) },
  })
}

/** 指定状态码的 JSON Response（用于 404 / 403 测试）。 */
export function jsonResponseOf(status, value, headers = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  })
}

/** 纯文本 Response。 */
export function textResponse(text, init = {}) {
  return new Response(String(text), {
    status: 200,
    ...init,
    headers: { 'content-type': 'text/plain; charset=utf-8', ...(init.headers ?? {}) },
  })
}

/** GitHub 限流响应头。 */
export function rateHeaders(remaining = 59, limit = 60, resetEpochSeconds = Math.floor(Date.now() / 1000) + 3600) {
  return {
    'x-ratelimit-limit': String(limit),
    'x-ratelimit-remaining': String(remaining),
    'x-ratelimit-reset': String(resetEpochSeconds),
  }
}

/**
 * 可路由的假 fetch。按 routes 顺序匹配第一个命中的规则。
 * @param {Array<[string|RegExp|((url:string,init:object)=>boolean), Response|object|((url:string,init:object)=>any)]>} routes
 */
export function fakeFetch(routes = []) {
  const calls = []

  async function fetchImpl(url, init = {}) {
    const u = String(url)
    calls.push({ url: u, init: init ?? {} })
    for (const [matcher, handler] of routes) {
      const hit =
        typeof matcher === 'function'
          ? matcher(u, init)
          : matcher instanceof RegExp
            ? matcher.test(u)
            : u.includes(String(matcher))
      if (!hit) continue
      const value = typeof handler === 'function' ? await handler(u, init) : handler
      if (value instanceof Response) return value.clone()
      return jsonResponse(value)
    }
    const error = new Error(`fakeFetch: no route for ${u}`)
    error.code = 'ENOTFOUND'
    throw error
  }

  const matches = (matcher, url) =>
    typeof matcher === 'function'
      ? matcher(url, {})
      : matcher instanceof RegExp
        ? matcher.test(url)
        : String(url).includes(String(matcher))

  fetchImpl.calls = calls
  fetchImpl.count = (matcher) => calls.filter((call) => matches(matcher, call.url)).length
  fetchImpl.urls = () => calls.map((call) => call.url)
  fetchImpl.clear = () => {
    calls.length = 0
  }
  return fetchImpl
}

// ---------------------------------------------------------------- deps

export function fakeLogger() {
  const lines = []
  const record = (level) => (...args) => lines.push({ level, args })
  return {
    lines,
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    dump: () => lines.map((line) => `${line.level}: ${line.args.map(String).join(' ')}`).join('\n'),
  }
}

/** Deps 对象；未给 fetch 时用空路由的 fakeFetch（任何请求都会失败，测试应显式提供路由）。 */
export function fakeDeps(overrides = {}) {
  return {
    fetch: overrides.fetch ?? fakeFetch([]),
    now: overrides.now ?? (() => 1_800_000_000_000),
    log: overrides.log ?? fakeLogger(),
    env: overrides.env ?? {},
    timeoutMs: overrides.timeoutMs ?? 5000,
    ...overrides,
  }
}

// ---------------------------------------------------------------- 临时目录

/** 建一个临时目录，返回 dir 与 cleanup()。 */
export async function makeTempDir(prefix = 'plugin-scout-test-') {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

// ---------------------------------------------------------------- fixture

/** 读取 test/fixtures 下的文本文件。 */
export async function loadFixture(...segments) {
  return readFile(path.join(FIXTURES, ...segments), 'utf8')
}

/** 读取并解析 JSON fixture。 */
export async function loadJsonFixture(...segments) {
  return JSON.parse(await loadFixture(...segments))
}

/** 把文本写进临时目录（自动建父目录）。 */
export async function writeFixtureTo(dir, relPath, content) {
  const target = path.join(dir, relPath)
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, content, 'utf8')
  return target
}

// ---------------------------------------------------------------- 数据构造器

/** format 1 市场索引；plugins 默认 2 条（1 个 npm、1 个 git）。 */
export function makeIndex(overrides = {}) {
  return {
    format: 1,
    title: { en: 'Test Index', zh: '测试索引' },
    description: { en: 'A test plugin index.', zh: '测试插件索引。' },
    metadata: {
      categories: {
        memory: { title: { en: 'Memory', zh: '记忆' } },
        browser: { title: { en: 'Browser', zh: '浏览器' } },
        docs: { title: { en: 'Docs', zh: '文档' } },
      },
      labels: { official: { title: { en: 'Official', zh: '官方' } } },
      sortKeys: {},
    },
    plugins: [
      makeIndexEntry(),
      makeIndexEntry({
        name: 'dsh-web-agent',
        title: 'alice/dsh-web-agent',
        description: { en: 'Browser automation plugin for dsh: click, type, screenshot.', zh: 'dsh 浏览器自动化插件：点击、输入、截图。' },
        homepage: 'https://github.com/alice/dsh-web-agent',
        repository: { url: 'https://github.com/alice/dsh-web-agent' },
        metadata: { category: 'browser', keywords: ['browser', 'automation'], labels: ['official'], sortKeys: {} },
        versions: [
          {
            version: '1.2.0',
            publishTimestamp: 1_793_000_000,
            source: { type: 'git', url: 'https://github.com/alice/dsh-web-agent.git', commit: 'b'.repeat(40) },
            engines: {},
          },
        ],
      }),
    ],
    ...overrides,
  }
}

/** 一条 format 1 索引插件条目。 */
export function makeIndexEntry(overrides = {}) {
  return {
    name: '@test/dsh-project-memory',
    title: 'bob/dsh-project-memory',
    description: { en: 'Project memory plugin for dsh.', zh: 'dsh 项目记忆插件。' },
    homepage: 'https://github.com/bob/dsh-project-memory',
    repository: { url: 'https://github.com/bob/dsh-project-memory' },
    metadata: { category: 'memory', keywords: ['memory'], labels: [], sortKeys: {} },
    versions: [
      { version: '0.3.1', publishTimestamp: 1_793_000_000, source: { type: 'npm' }, engines: {} },
    ],
    ...overrides,
  }
}

/** Candidate 构造器。 */
export function makeCandidate(overrides = {}) {
  return {
    id: 'index:@test/dsh-project-memory',
    kind: 'index',
    fullName: 'bob/dsh-project-memory',
    owner: 'bob',
    name: '@test/dsh-project-memory',
    title: 'bob/dsh-project-memory',
    description: { zh: 'dsh 项目记忆插件。', en: 'Project memory plugin for dsh.' },
    category: 'memory',
    keywords: ['memory'],
    labels: [],
    stars: 42,
    updatedAt: '2026-11-01T00:00:00.000Z',
    homepage: 'https://github.com/bob/dsh-project-memory',
    repositoryUrl: 'https://github.com/bob/dsh-project-memory',
    installSpec: '@test/dsh-project-memory@0.3.1',
    source: { type: 'npm', version: '0.3.1' },
    indexUrl: 'https://example.test/index.json',
    hubRepos: [],
    discoveredBy: 'index',
    ...overrides,
  }
}

/** Need 构造器（避免测试耦合 needs.mjs 实现细节）。 */
export function makeNeed(overrides = {}) {
  return {
    task: '实现项目记忆',
    languages: ['zh'],
    intents: [{ id: 'memory', label: '记忆', weight: 1, score: 1 }],
    queries: [{ query: 'deepseek harness plugin memory', kind: 'search', weight: 1 }],
    categories: ['memory'],
    keywords: ['memory', 'project memory'],
    negativeKeywords: [],
    summary: '需要跨会话的项目记忆能力。',
    ...overrides,
  }
}

/** Inspection 构造器；默认是一个正常可安装的 bundle。 */
export function makeInspection(overrides = {}) {
  return {
    ok: true,
    id: 'index:@test/dsh-project-memory',
    fullName: 'bob/dsh-project-memory',
    sourceKind: 'npm',
    version: '0.3.1',
    commit: null,
    packageDir: '',
    pkg: {
      name: '@test/dsh-project-memory',
      version: '0.3.1',
      description: 'Project memory plugin for dsh.',
      license: 'MIT',
      scripts: {},
      engines: {},
      main: 'index.js',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    },
    isBundle: true,
    patchFiles: [
      {
        path: './cordis.patch.yml',
        rows: [{ id: 'project-memory', name: '@test/dsh-project-memory', group: false, disabled: false }],
        tools: ['@test/dsh-project-memory'],
      },
    ],
    tools: [{ id: 'project-memory', name: '@test/dsh-project-memory', module: '@test/dsh-project-memory' }],
    declaredTools: ['@test/dsh-project-memory'],
    security: { level: 'ok', flags: [] },
    filesInspected: [{ path: 'package.json', bytes: 300 }],
    fetchErrors: [],
    installSpec: '@test/dsh-project-memory@0.3.1',
    notes: [],
    compatibility: { ok: true },
    ...overrides,
  }
}

/** package.json 构造器。 */
export function makePackageJson(overrides = {}) {
  return {
    name: '@test/dsh-project-memory',
    version: '0.3.1',
    description: 'Project memory plugin for dsh.',
    license: 'MIT',
    main: 'index.js',
    scripts: {},
    engines: {},
    dsh: { bundle: { patch: './cordis.patch.yml' } },
    ...overrides,
  }
}

/** 简单 patch yml 文本。 */
export function makeBundlePatchText(rows = [{ id: 'project-memory', name: '@test/dsh-project-memory' }]) {
  return [
    '- insert:',
    ...rows.flatMap((row) => [
      `    - id: ${row.id}`,
      `      name: '${row.name}'`,
      ...(row.config
        ? ['      config:', ...Object.entries(row.config).map(([key, value]) => `        ${key}: ${value}`)]
        : []),
    ]),
  ].join('\n')
}

// ---------------------------------------------------------------- 服务替身

/** tools 服务替身。 */
export function fakeTools(options = {}) {
  const { definitions = [], execute, throwOnDefinitions = false } = options
  const calls = { definitions: 0, execute: [] }
  return {
    calls,
    definitions(agent) {
      calls.definitions += 1
      if (throwOnDefinitions) throw new Error('tools service unavailable')
      return definitions
    },
    async execute(input) {
      calls.execute.push(input)
      if (typeof execute === 'function') return execute(input)
      return execute ?? { results: [], additionalContexts: [], concluded: false }
    },
  }
}

/** 工具定义替身（tool registry 的 definition 形状）。 */
export function makeToolDefinition(name, overrides = {}) {
  return {
    name,
    description: `${name} test tool`,
    parameters: { q: { type: 'string' } },
    output: { schema: { type: 'object', additionalProperties: true }, render: () => [] },
    execute: async () => ({ ok: true }),
    ...overrides,
  }
}

/** pluginManager 服务替身。 */
export function fakeManager(outcome = { application: 'applied', bundle: '@test/dsh-project-memory', version: '0.3.1' }) {
  const calls = { install: [], remove: [], listBundles: 0 }
  return {
    calls,
    async installBundle(spec, options) {
      calls.install.push({ spec, options })
      if (outcome instanceof Error) throw outcome
      return typeof outcome === 'function' ? outcome(spec, options) : { ...outcome }
    },
    async removeBundle(name) {
      calls.remove.push(name)
      return { application: 'applied' }
    },
    async listBundles() {
      calls.listBundles += 1
      return []
    },
  }
}

/**
 * 极简内存 fs（供 provenance 测试）；实现 node:fs/promises 的常用子集。
 * 路径统一用 posix 风格字符串。
 */
export function memoryFs(initial = {}) {
  const files = new Map(Object.entries(initial))
  const log = []
  const normalize = (p) => String(p).replace(/\\/g, '/')
  const fs = {
    files,
    log,
    async readFile(file, encoding) {
      const key = normalize(file)
      const value = files.get(key)
      if (value === undefined) {
        const error = new Error(`ENOENT: ${key}`)
        error.code = 'ENOENT'
        throw error
      }
      return value
    },
    async writeFile(file, data, options) {
      const key = normalize(file)
      files.set(key, String(data))
      log.push({ op: 'write', path: key, data: String(data), options })
    },
    async rename(from, to) {
      const a = normalize(from)
      const b = normalize(to)
      if (!files.has(a)) {
        const error = new Error(`ENOENT: ${a}`)
        error.code = 'ENOENT'
        throw error
      }
      files.set(b, files.get(a))
      files.delete(a)
      log.push({ op: 'rename', from: a, to: b })
    },
    async rm(file, options = {}) {
      const key = normalize(file)
      const existed = files.delete(key)
      log.push({ op: 'rm', path: key })
      if (!existed && options.force !== true) {
        const error = new Error(`ENOENT: ${key}`)
        error.code = 'ENOENT'
        throw error
      }
    },
    async mkdir() {},
    async readdir(dir) {
      const prefix = normalize(dir).replace(/\/$/, '') + '/'
      return [...files.keys()].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length).split('/')[0])
    },
  }
  return fs
}

// ---------------------------------------------------------------- 断言辅助

/** 断言返回值是 { ok: true, ... }，不是则抛出带 detail 的错误。 */
export function assertOk(value, message = 'expected ok result') {
  assert.equal(value?.ok, true, `${message}: ${JSON.stringify(value)}`)
  return value
}

/** 断言失败码。 */
export async function expectErrorCode(fn, code) {
  const value = await fn()
  assert.equal(value?.ok, false, `expected failure: ${JSON.stringify(value)}`)
  assert.equal(value?.error?.code, code, `expected code ${code}, got ${value?.error?.code}`)
  return value
}
