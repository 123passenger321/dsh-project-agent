import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import {
  TRACE_SCHEMA,
  attendanceOf,
  buildTrace,
  configFingerprint,
  ledgerStats,
  readLedger,
  replyIssue,
  renderTraceMarkdown,
  writeTraceArtifacts,
  appendLedger,
} from '../lib/trace.mjs'
import { pickKimiSubtasks, sideWeights, explainWeights } from '../lib/weights.mjs'
import { normalizeConfig } from '../lib/config.mjs'
import { doctor, repair, readPaused, REPAIR_LEDGER_FILE } from '../lib/selfheal.mjs'
import { withTempDir } from './helpers.mjs'

function cfg(patch) {
  const base = normalizeConfig({ sides: { dsh: { lane: { type: 'mock' } }, kimi: { lane: { type: 'mock' } } } })
  return normalizeConfig(Object.assign({}, base, patch || {}))
}

function traceCtx(overrides) {
  const subtasks = [
    { id: 'T1', title: '需求分析', kind: 'analysis', weight: 5, zhOutput: true },
    { id: 'T2', title: '写文档', kind: 'writing', weight: 4, zhOutput: true },
    { id: 'T3', title: '实现代码', kind: 'coding', weight: 3 },
  ]
  const results = {
    T1: [
      { side: 'dsh', ok: true, text: 'DSH 的分析' .repeat(20), lane: 'mock', model: 'dsh-mock', latencyMs: 10 },
      { side: 'kimi', ok: true, text: 'Kimi 的分析'.repeat(20), lane: 'mock', model: 'kimi-mock', latencyMs: 20 },
    ],
    T2: [
      { side: 'dsh', ok: true, text: 'DSH 的文档'.repeat(20), lane: 'mock', model: 'dsh-mock', latencyMs: 10 },
      { side: 'kimi', ok: true, text: 'Kimi 的文档'.repeat(20), lane: 'mock', model: 'kimi-mock', latencyMs: 20 },
    ],
    T3: [
      { side: 'dsh', ok: true, text: 'DSH 的代码'.repeat(20), lane: 'mock', model: 'dsh-mock', latencyMs: 10 },
      { side: 'kimi', ok: false, invoked: false, skippedReason: '未入选 Kimi 保底份额', text: '', lane: 'mock', model: 'kimi-mock', latencyMs: 0 },
    ],
  }
  const merges = {
    T1: { winner: 'kimi', confidence: 0.6, grafts: [], merged: '' },
    T2: { winner: 'dsh', confidence: 0.7, grafts: [{ from: 'kimi', text: 'Kimi 的独有段落' }], merged: '' },
    T3: { winner: 'dsh', confidence: 0.5, grafts: [], merged: '' },
  }
  return Object.assign({
    runId: 'run-test',
    task: '测试任务',
    mode: 'auto',
    pluginVersion: '0.2.0',
    configFingerprint: 'cfg-test',
    startedAt: 1,
    finishedAt: 2,
    expectedSides: ['dsh', 'kimi'],
    sides: {
      dsh: { label: 'DSH', lane: { type: 'mock' }, model: 'dsh-mock', ok: true },
      kimi: { label: 'Kimi', lane: { type: 'mock' }, model: 'kimi-mock', ok: true },
    },
    plan: { subtasks },
    results,
    merges,
    judgments: {},
    kimiPlan: { selected: ['T1', 'T2'], skipped: [{ id: 'T3', reason: 'Kimi 亲和度低' }], coverage: 0.75, minShareTarget: 0.34, budget: 2 },
    kimiCalls: 2,
    kimiCallLimit: 2,
  }, overrides || {})
}

test('buildTrace：结构、attendance、采纳方与指纹齐全', () => {
  const trace = buildTrace(traceCtx())
  assert.equal(trace.schema, TRACE_SCHEMA)
  assert.equal(trace.subtasks.length, 3)
  assert.equal(trace.attendance.verdict, 'both-participated')
  assert.equal(trace.attendance.kimiAttempted, 2)
  assert.equal(trace.attendance.kimiOk, 2)
  assert.ok(trace.attendance.coverage > 0.34)
  assert.deepEqual(trace.attendance.adoptedByKimi.sort(), ['T1', 'T2'])
  assert.ok(trace.subtasks[0].sides.kimi.replySha256.length === 64)
  const md = renderTraceMarkdown(trace)
  assert.ok(md.includes('Cowork 溯源报告'))
  assert.ok(md.includes('| 子任务 | 权重 | DSH 参与 | Kimi 参与 | 采纳 | 指纹（回复） |'))
})

test('attendance：Kimi 0 调用判 kimi-absent，部分失败判 kimi-degraded', () => {
  const absent = buildTrace(traceCtx({
    kimiPlan: { selected: [], skipped: [{ id: 'T1', reason: '预算用尽' }], coverage: 0, minShareTarget: 0.34, budget: 0 },
    results: {
      T1: [{ side: 'dsh', ok: true, text: 'x'.repeat(60) }],
      T2: [{ side: 'dsh', ok: true, text: 'y'.repeat(60) }],
      T3: [{ side: 'dsh', ok: true, text: 'z'.repeat(60) }],
    },
    kimiCalls: 0,
  }))
  assert.equal(absent.attendance.verdict, 'kimi-absent')
  assert.match(absent.attendance.verdictReason, /一次都没有被调用/)

  const degraded = buildTrace(traceCtx({
    results: Object.assign({}, traceCtx().results, {
      T2: [
        traceCtx().results.T2[0],
        { side: 'kimi', ok: false, invoked: true, error: '读回内容缺少约定标记', text: '', lane: 'promptbridge', model: 'kimi', latencyMs: 5 },
      ],
    }),
  }))
  assert.equal(degraded.attendance.verdict, 'kimi-degraded')
  assert.ok(degraded.repairHint && degraded.repairHint.steps.length >= 1)
})

test('replyIssue：空/过短/回显提示词/工具回执都会被判失败', () => {
  assert.equal(replyIssue('')?.code, 'empty')
  assert.equal(replyIssue('太短')?.code, 'too-short')
  assert.equal(replyIssue('{"ok":true,"reply":"这是一个工具回执不是内容产出，长度也够判定了"}')?.code, 'tool-json')
  const prompt = '请分析这份报告并给出三条可核查结论。'.repeat(20)
  assert.equal(replyIssue(prompt, { prompt: prompt + '\n' + '同一段内容' })?.code, 'echoes-prompt')
  assert.equal(replyIssue('正常的答案。'.repeat(10), { prompt: '提示词'.repeat(50) }), null)
  assert.equal(replyIssue('有内容但没有标记'.repeat(8), { requireMarker: true, markerFound: false, marker: '<<<COWORK>>>' })?.code, 'marker-missing')
})

test('configFingerprint 稳定且随车道配置变化', () => {
  const a = configFingerprint(cfg())
  const b = configFingerprint(cfg())
  assert.equal(a, b)
  const changed = normalizeConfig(Object.assign({}, cfg(), { sides: { dsh: { lane: { type: 'mock' } }, kimi: { lane: { type: 'openai', model: 'kimi-k2' } } } }))
  assert.notEqual(a, configFingerprint(changed))
})

test('pickKimiSubtasks：按重要度入选、覆盖保底份额、编码类让给 DSH', () => {
  const config = cfg()
  const plan = {
    subtasks: [
      { id: 'T1', kind: 'long_context', weight: 5, zhOutput: true },
      { id: 'T2', kind: 'writing', weight: 4, zhOutput: true },
      { id: 'T3', kind: 'coding', weight: 5 },
      { id: 'T4', kind: 'analysis', weight: 2, zhOutput: true },
    ],
  }
  const plan2 = pickKimiSubtasks(plan, { budget: 2, config })
  assert.deepEqual(plan2.selected, ['T1', 'T2'])
  assert.ok(plan2.coverage >= plan2.minShareTarget)
  assert.ok(plan2.skipped.some((item) => item.id === 'T3' && /亲和度低/.test(item.reason)))

  const tight = pickKimiSubtasks(plan, { budget: 1, minShare: 0.5, config })
  assert.equal(tight.selected.length, 1)
  assert.equal(tight.belowTarget, true)
})

test('sideWeights：历史证据乘子改变权重，explainWeights 给出原因', () => {
  const config = cfg()
  const subtask = { kind: 'writing', weight: 4, zhOutput: true }
  const base = sideWeights(config, subtask)
  const boosted = sideWeights(config, subtask, { history: { samples: 5, dsh: { winRate: 0.3 }, kimi: { winRate: 0.8 } } })
  assert.ok(boosted.kimi > base.kimi)
  const explained = explainWeights(config, subtask, { history: { samples: 5, dsh: { winRate: 0.3 }, kimi: { winRate: 0.8 } } })
  assert.ok(explained.kimi.evidence > 1)
  assert.match(explained.kimi.reason, /证据/)
})

test('trace 落盘 + 账本：trace.json/TRACE.md 生成，账本可读且统计出 Kimi 可用率', async () => {
  await withTempDir(async (dir) => {
    const trace = buildTrace(traceCtx())
    const files = await writeTraceArtifacts(dir, trace)
    assert.ok(files.trace.endsWith('trace.json'))
    const parsed = JSON.parse(await readFile(files.trace, 'utf8'))
    assert.equal(parsed.attendance.verdict, 'both-participated')
    await appendLedger(dir, trace)
    const entries = await readLedger(dir, { limit: 10 })
    assert.equal(entries.length, 1)
    assert.equal(entries[0].verdict, 'both-participated')
    const stats = ledgerStats(entries)
    assert.equal(stats.kimi.availability, 1)
    assert.ok(stats.lastHealthy && stats.lastHealthy.runId === 'run-test')
  })
})

test('doctor：坏 index.json 与超墙钟的 Kimi 预算都能被发现', async () => {
  await withTempDir(async (dir) => {
    const config = cfg({ limits: { kimiMaxCallsPerRun: 10 }, sides: { dsh: { lane: { type: 'mock', timeoutMs: 240000 } }, kimi: { lane: { type: 'mock', timeoutMs: 240000 } } } })
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'index.json'), '{ this is not json', 'utf8')
    const report = await doctor({
      config,
      cwd: dir,
      outputDir: dir,
      pluginDir: path.resolve(import.meta.dirname, '..'),
      availability: [{ side: 'dsh', ok: true }, { side: 'kimi', ok: true }],
      runTimeoutMs: 600000,
    })
    assert.equal(report.ok, false)
    const ids = report.checks.filter((item) => item.status === 'fail').map((item) => item.id)
    assert.ok(ids.includes('index-json'))
    assert.ok(ids.includes('wall-clock-budget'))
    assert.ok(report.repairPlan.includes('rebuild-index'))
    assert.ok(report.repairPlan.includes('cap-kimi-budget'))
  })
})

test('doctor：kimi-control 是合法车道，不再误报未知类型', async () => {
  await withTempDir(async (dir) => {
    const config = cfg({
      sides: {
        dsh: { lane: { type: 'mock' } },
        kimi: { lane: { type: 'kimi-control', endpointFile: '本机端点文件（测试不读取）' } },
      },
    })
    const report = await doctor({
      config,
      cwd: dir,
      outputDir: dir,
      pluginDir: path.resolve(import.meta.dirname, '..'),
      availability: [{ side: 'dsh', ok: true }, { side: 'kimi', ok: true }],
    })
    const fields = report.checks.find((item) => item.id === 'config-fields')
    assert.equal(fields.status, 'ok', fields.detail)
    assert.doesNotMatch(fields.detail, /未知/)
  })
})

test('repair：暂停留痕 → 重建索引 → 收敛预算 → 复检 → 写修复账本', async () => {
  await withTempDir(async (dir) => {
    const config = cfg({ limits: { kimiMaxCallsPerRun: 10 }, sides: { dsh: { lane: { type: 'mock', timeoutMs: 240000 } }, kimi: { lane: { type: 'mock', timeoutMs: 240000 } } } })
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'index.json'), 'not json', 'utf8')
    const report = await repair({
      config,
      cwd: dir,
      outputDir: dir,
      pluginDir: path.resolve(import.meta.dirname, '..'),
      symptom: 'kimi-degraded',
      runId: 'run-broken',
      task: '原任务',
      availability: [{ side: 'dsh', ok: true }, { side: 'kimi', ok: true }],
      runTimeoutMs: 600000,
    })
    assert.equal(report.paused.runId, 'run-broken')
    const paused = await readPaused(dir)
    assert.equal(paused.symptom, 'kimi-degraded')
    assert.ok(report.fixes.some((fix) => fix.id === 'rebuild-index' && fix.applied))
    const patch = report.configPatch || {}
    assert.ok(Number(patch.limits.kimiMaxCallsPerRun) >= 1)
    assert.ok(Number(patch.limits.kimiMaxCallsPerRun) < 10)
    assert.equal(report.after.ok, true)
    const ledger = JSON.parse(await readFile(path.join(dir, REPAIR_LEDGER_FILE), 'utf8'))
    assert.equal(ledger.entries.length, 1)
    assert.equal(ledger.entries[0].symptom, 'kimi-degraded')
  })
})

test('attendanceOf：单侧配置直接判 single-side', () => {
  const trace = buildTrace(traceCtx({ expectedSides: ['dsh'] }))
  assert.equal(attendanceOf(trace).verdict, 'single-side')
})

test('attendanceOf：路由主动跳过判 kimi-not-needed，不给修复建议', () => {
  const trace = buildTrace(traceCtx({
    expectedSides: ['dsh'],
    routing: { version: 'cowork-routing/v1', decision: 'skip', origin: 'heuristic', policy: 'auto', reason: '中文成品有字数硬约束', confidence: 0.85, signals: { hardLimit: true }, circuit: null },
    kimiCalls: 0,
  }))
  assert.equal(trace.attendance.verdict, 'kimi-not-needed')
  assert.equal(trace.attendance.verdictLabel, '按策略单侧（Kimi 非必需）')
  assert.equal(trace.repairHint, null)
  assert.match(renderTraceMarkdown(trace), /路由：跳过 Kimi/)
})
