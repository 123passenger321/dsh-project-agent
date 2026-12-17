/**
 * lib/render.mjs 单元测试（W3）。
 *
 * 覆盖：truncate 上限、8 个 render 函数的正常/降级/未知 payload 分支、
 *       「下一步」收尾、字段缺失不抛错、超长输入被截断到 12000。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  renderAuto,
  renderFind,
  renderInspect,
  renderInstall,
  renderInvoke,
  renderList,
  renderRemove,
  renderStatus,
  truncate,
} from '../lib/render.mjs'
import { makeInspection } from './helpers.mjs'

const LIMIT = 12000
const FIXED_NOW = 1_800_000_000_000
const NOW_ISO = new Date(FIXED_NOW).toISOString()

const RENDERERS = {
  renderStatus,
  renderFind,
  renderInspect,
  renderInstall,
  renderInvoke,
  renderAuto,
  renderList,
  renderRemove,
}

/** 断言：是字符串、<=12000、以「下一步」建议结尾。 */
function assertRenderable(text, label) {
  assert.equal(typeof text, 'string', `${label} 应返回字符串`)
  assert.ok(text.length <= LIMIT, `${label} 超过 ${LIMIT} 字符：${text.length}`)
  assert.ok(text.includes('**下一步**：'), `${label} 缺少「下一步」建议`)
  assert.ok(text.trimEnd().split('\n').at(-1).startsWith('**下一步**'), `${label} 的「下一步」应在末尾`)
}

test('truncate：短文本原样，长文本截断到上限，自定义 n', () => {
  assert.equal(truncate('hello'), 'hello')
  assert.equal(truncate('abcdef', 3), 'ab…')
  assert.equal(truncate('abc', 0), '')
  assert.equal(truncate('abc', 1), '…')

  const long = 'x'.repeat(20000)
  const cut = truncate(long)
  assert.equal(cut.length, LIMIT)
  assert.ok(cut.endsWith('…'))

  const custom = truncate(long, 100)
  assert.equal(custom.length, 100)
})

test('renderStatus：完整 payload 渲染关键字段', () => {
  const text = renderStatus({
    ok: true,
    runtimeVersion: '1.0.0',
    manager: { available: true, version: '1.2.0', bundleCount: 2 },
    indexes: [
      { url: 'https://cdn.example/index.json', ok: true, count: 12 },
      { url: 'https://bad.example/index.json', ok: false, error: { message: 'HTTP 404' } },
    ],
    github: { token: true, rate: { remaining: 55, limit: 5000, reset: FIXED_NOW } },
    ledger: { entries: [], path: 'C:/dsh/ledger.json' },
    tools: { total: 7 },
    warnings: ['配置来自默认值'],
  })

  assertRenderable(text, 'renderStatus')
  assert.match(text, /plugin-scout 状态/)
  assert.match(text, /运行时版本：1\.0\.0/)
  assert.match(text, /✅ 可用/)
  assert.match(text, /12 个插件/)
  assert.match(text, /HTTP 404/)
  assert.match(text, /GitHub/)
  assert.match(text, /55\/5000/)
  assert.match(text, /安装账本（ledger）/)
  assert.match(text, /可见工具：7 个/)
  assert.match(text, /配置来自默认值/)
})

test('renderFind：候选列表、评分、来源与错误', () => {
  const text = renderFind({
    ok: true,
    task: '把网页内容抓下来整理成中文报告',
    need: { summary: '需要浏览器抓取与文档生成能力', categories: ['browser', 'docs'] },
    candidates: [
      {
        candidate: {
          fullName: 'alice/dsh-web-agent',
          name: 'dsh-web-agent',
          stars: 1200,
          updatedAt: '2026-11-01T00:00:00.000Z',
          installSpec: 'alice/dsh-web-agent@1.2.0',
          description: { zh: '浏览器自动化插件' },
        },
        score: {
          total: 88,
          verdict: 'huge',
          deltaTools: ['browser_fetch'],
          reasons: [{ text: '任务高度相关' }, { text: '新增浏览器工具' }],
          risks: ['会访问网络'],
        },
      },
      {
        fullName: 'bob/dsh-project-memory',
        stars: 42,
        installSpec: '@test/dsh-project-memory@0.3.1',
        score: { total: 61, verdict: 'useful' },
      },
    ],
    sources: [
      { kind: 'index', ref: 'https://cdn.example', count: 2, durationMs: 12, cached: true },
      { kind: 'github', ref: 'search', count: 0, error: { message: 'rate limit' } },
    ],
    errors: [{ source: 'hub', code: 'not-found', message: 'README 不可达' }],
  })

  assertRenderable(text, 'renderFind')
  assert.match(text, /alice\/dsh-web-agent/)
  assert.match(text, /极大提升/)
  assert.match(text, /88 分/)
  assert.match(text, /browser_fetch/)
  assert.match(text, /任务高度相关/)
  assert.match(text, /会访问网络/)
  assert.match(text, /缓存命中/)
  assert.match(text, /rate limit/)
  assert.match(text, /hub：\[not-found\] README 不可达/)
})

test('renderInspect：完整 inspection 渲染 bundle/tools/security/installSpec', () => {
  const inspection = makeInspection({
    notes: ['来自市场索引，维护活跃'],
    fetchErrors: [{ path: 'index.js', message: '404' }],
  })
  const text = renderInspect({ ok: true, inspection, score: { total: 88, verdict: 'huge', deltaTools: ['@test/dsh-project-memory'] } })

  assertRenderable(text, 'renderInspect')
  assert.match(text, /插件检查：bob\/dsh-project-memory/)
  assert.match(text, /是否 bundle：✅ 是/)
  assert.match(text, /安装规格：`@test\/dsh-project-memory@0\.3\.1`/)
  assert.match(text, /声明工具（1 个）/)
  assert.match(text, /安全检查/)
  assert.match(text, /补丁文件（1 个）/)
  assert.match(text, /兼容性/)
  assert.match(text, /来自市场索引/)
  assert.match(text, /抓取失败/)
  assert.match(text, /plugin_scout_install \{ target: "@test\/dsh-project-memory@0\.3\.1", confirm: true \}/)
})

test('renderInspect：可接受裸 Inspection；缺 security/tools 时降级不抛错', () => {
  const bare = makeInspection({ security: undefined, tools: undefined, declaredTools: [], patchFiles: undefined })
  const text = renderInspect(bare)

  assertRenderable(text, 'renderInspect(裸)')
  assert.match(text, /未声明/)
  assert.doesNotMatch(text, /安全检查/)

  const failure = renderInspect({ ok: false, error: { code: 'not-found', message: '仓库 404' } })
  assertRenderable(failure, 'renderInspect(失败)')
  assert.match(failure, /插件检查失败/)
  assert.match(failure, /not-found/)
  assert.match(failure, /仓库 404/)
})

test('renderInstall：applied + ledger，nextStep 优先于默认建议', () => {
  const text = renderInstall({
    ok: true,
    application: 'applied',
    bundle: '@test/dsh-project-memory',
    version: '0.3.2',
    score: 88,
    nextStep: '自定义下一步：立即调用工具。',
    ledger: {
      name: '@test/dsh-project-memory',
      version: '0.3.2',
      verdict: 'huge',
      score: 88,
      uses: 0,
      lastUsedAt: null,
      installedAt: NOW_ISO,
      tools: ['@test/dsh-project-memory/tools'],
      source: 'index',
    },
  })

  assertRenderable(text, 'renderInstall')
  assert.match(text, /插件安装结果/)
  assert.match(text, /✅ 成功/)
  assert.match(text, /已安装/)
  assert.match(text, /已写入安装账本（ledger）/)
  assert.match(text, /使用次数：0/)
  assert.match(text, /安装时间：2027-01-15T08:00:00\.000Z/)
  assert.match(text, /自定义下一步：立即调用工具。/)
})

test('renderInstall：restart-required 与 needs-confirmation 的中文提示', () => {
  const restart = renderInstall({ ok: true, application: 'restart-required', bundle: '@test/x', version: '1.0.0' })
  assertRenderable(restart, 'renderInstall(restart)')
  assert.match(restart, /需重启/)
  assert.match(restart, /重启/)

  const skipped = renderInstall({
    ok: false,
    application: 'skipped',
    error: { code: 'needs-confirmation', message: '安装第三方插件需要用户确认：传 confirm:true' },
  })
  assertRenderable(skipped, 'renderInstall(skipped)')
  assert.match(skipped, /确认/)
  assert.match(skipped, /needs-confirmation/)
})

test('renderInvoke：成功输出、工具错误、未知工具（带可用列表）', () => {
  const ok = renderInvoke({ ok: true, tool: 'alice/dsh-web-agent/fetch', text: '# 标题\n正文', isError: false })
  assertRenderable(ok, 'renderInvoke(ok)')
  assert.match(ok, /工具调用结果/)
  assert.match(ok, /✅ 成功/)
  assert.match(ok, /```text/)
  assert.match(ok, /# 标题/)

  const softError = renderInvoke({ ok: true, tool: 'alice/dsh-web-agent/fetch', text: '工具内部错误', isError: true })
  assertRenderable(softError, 'renderInvoke(isError)')
  assert.match(softError, /工具报告错误/)
  assert.match(softError, /工具内部错误/)

  const unknown = renderInvoke({
    ok: false,
    error: { code: 'unknown-tool', message: '未找到工具「foo」' },
    available: ['alice/dsh-web-agent/fetch', 'dsh_web_agent_screenshot'],
  })
  assertRenderable(unknown, 'renderInvoke(unknown)')
  assert.match(unknown, /可用工具/)
  assert.match(unknown, /`alice\/dsh-web-agent\/fetch`/)
  assert.match(unknown, /plugin_scout_list/)
})

test('renderAuto：安装、调用与步骤摘要', () => {
  const text = renderAuto({
    ok: true,
    task: '把网页内容抓下来整理成中文报告',
    install: { ok: true, application: 'applied', bundle: 'alice/dsh-web-agent', version: '1.2.0', score: 88 },
    invoke: { ok: true, tool: 'alice/dsh-web-agent/fetch', text: 'hello world' },
    steps: [
      { ok: true, label: '发现候选', tool: 'find' },
      '安装插件',
      { ok: false, label: '调用工具', error: { message: 'boom' } },
    ],
    candidates: [{ candidate: { fullName: 'alice/dsh-web-agent' }, score: { total: 88, verdict: 'huge' } }],
  })

  assertRenderable(text, 'renderAuto')
  assert.match(text, /自动发现与调用/)
  assert.match(text, /安装：✅ alice\/dsh-web-agent/)
  assert.match(text, /调用：✅/)
  assert.match(text, /1\. ✅ 发现候选（find）/)
  assert.match(text, /2\. 安装插件/)
  assert.match(text, /3\. ❌ 调用工具/)
  assert.match(text, /boom/)
})

test('renderList：bundles 表格、空列表、warnings', () => {
  const text = renderList({
    ok: true,
    bundles: [
      { name: '@test/dsh-project-memory', version: '0.3.1', score: 88, verdict: 'huge', uses: 3, lastUsedAt: '2026-11-08T02:00:00.000Z' },
      { id: '@test/dsh-other', version: '1.0.0' },
    ],
  })

  assertRenderable(text, 'renderList')
  assert.match(text, /\| # \| 名称 \| 版本 \| 评分 \| 判定 \| 使用 \| 最近使用 \|/)
  assert.match(text, /@test\/dsh-project-memory/)
  assert.match(text, /极大提升/)
  assert.match(text, /2026-11-08T02:00:00\.000Z/)
  assert.match(text, /数量：2/)

  const empty = renderList({ ok: true, entries: [], warnings: ['ledger 文件不存在，已创建空表'] })
  assertRenderable(empty, 'renderList(empty)')
  assert.match(empty, /暂无已安装插件/)
  assert.match(empty, /ledger 文件不存在/)
})

test('renderRemove：成功与失败', () => {
  const ok = renderRemove({ ok: true, application: 'applied', bundle: '@test/dsh-project-memory' })
  assertRenderable(ok, 'renderRemove(ok)')
  assert.match(ok, /插件移除结果/)
  assert.match(ok, /已移除/)
  assert.match(ok, /@test\/dsh-project-memory/)

  const failed = renderRemove({
    ok: false,
    application: 'failed',
    bundle: '@test/dsh-project-memory',
    error: { code: 'not-found', message: '未安装' },
  })
  assertRenderable(failed, 'renderRemove(failed)')
  assert.match(failed, /❌ 失败/)
  assert.match(failed, /not-found/)
  assert.match(failed, /未安装/)
})

test('未知/异常 payload：所有渲染函数降级不抛错并输出 JSON 或提示', () => {
  const circular = { note: '环状' }
  circular.self = circular

  for (const [name, render] of Object.entries(RENDERERS)) {
    for (const payload of [undefined, null, 42, 'oops', circular]) {
      const text = render(payload)
      assertRenderable(text, `${name}(${typeof payload})`)
    }
  }

  assert.match(renderStatus(42), /42/)
  assert.match(renderInstall('oops'), /oops/)
  assert.match(renderFind(undefined), /无法识别的 payload/)
})

test('超长输入：所有渲染函数结果都截断到 12000 字符以内', () => {
  const hugeCandidates = Array.from({ length: 400 }, (_, index) => ({
    candidate: { fullName: `owner-${index}/plugin`, description: { zh: '描述'.repeat(120) } },
    score: { total: 60, verdict: 'useful', reasons: [{ text: '理由'.repeat(80) }] },
  }))
  const hugeIndexes = Array.from({ length: 400 }, (_, index) => ({ url: `https://cdn.example/${index}.json`, ok: true, count: index }))

  const payloads = {
    renderStatus: { ok: true, indexes: hugeIndexes, warnings: Array.from({ length: 300 }, () => '提示'.repeat(100)) },
    renderFind: { ok: true, candidates: hugeCandidates, errors: Array.from({ length: 100 }, () => ({ source: 'hub', message: '错误'.repeat(100) })) },
    renderInspect: makeInspection({ notes: Array.from({ length: 300 }, () => '备注'.repeat(120)) }),
    renderInstall: { ok: true, application: 'applied', bundle: '@test/x', packageResult: { blob: 'x'.repeat(50000) } },
    renderInvoke: { ok: true, tool: 'big', text: 'y'.repeat(50000) },
    renderAuto: { ok: true, steps: hugeCandidates.map((item) => ({ ok: true, label: item.candidate.description.zh })) },
    renderList: { ok: true, bundles: hugeCandidates.map((item, index) => ({ name: item.candidate.fullName, version: `1.0.${index}`, score: 60 })) },
    renderRemove: { ok: true, application: 'applied', bundle: 'b'.repeat(20000) },
  }

  for (const [name, payload] of Object.entries(payloads)) {
    const text = RENDERERS[name](payload)
    assertRenderable(text, name)
  }
})
