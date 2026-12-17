import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { readFile } from 'node:fs/promises'
import { runCoWork, resolveRuntime } from '../lib/engine.mjs'
import { runnableConfig, withTempDir } from './helpers.mjs'

const TASK = '帮我规划智能眼镜项目：1. 梳理竞品与需求；2. 实现离线识别核心代码；3. 写一篇中文总结报告'

test('resolveRuntime 在 demo 模式下两侧可用', async () => {
  const runtime = await resolveRuntime({ config: runnableConfig(), mode: 'demo' })
  assert.equal(runtime.availability.length, 2)
  assert.ok(runtime.availability.every((a) => a.ok))
  assert.ok(runtime.lanes.get('dsh') && runtime.lanes.get('kimi'))
})

test('离线 demo 跑通完整流水线、事件齐全、产物落盘', async () => {
  await withTempDir(async (dir) => {
    const events = []
    const run = await runCoWork(TASK, {
      config: runnableConfig(),
      mode: 'demo',
      outputDir: path.join(dir, '.cowork'),
      onEvent: (e) => events.push(e.type),
      writeArtifacts: true,
    })
    assert.ok(run.runId.startsWith('run-'))
    assert.ok(run.plan.subtasks.length >= 3)
    assert.ok(run.finalMarkdown.length > 120, '终稿太短：' + run.finalMarkdown.length)
    assert.ok(run.reportMarkdown.length > 80)
    for (const type of ['lane:availability', 'plan', 'subtask:start', 'side:done', 'judge', 'merge', 'final']) {
      assert.ok(events.includes(type), '缺少事件 ' + type)
    }
    // v0.2：DSH 每个子任务都跑，Kimi 只跑入选子任务（保底份额 + 预算），所以不再是「子任务数 × 2」。
    assert.ok(run.stats.laneCalls >= run.stats.subtasks, 'laneCalls 至少覆盖全部子任务的 DSH 侧')
    assert.ok(run.stats.kimiCalls <= run.stats.kimiCallLimit, 'Kimi 调用不应超预算')
    assert.ok(run.trace && run.trace.attendance, '应产出溯源与参与度判定')
    assert.ok(run.stats.tokens.totalTokens > 0)
    assert.ok(run.artifacts.trace && run.artifacts.trace.endsWith('trace.json'), '应落盘 trace.json')
    assert.ok(run.artifacts.traceMarkdown && run.artifacts.traceMarkdown.endsWith('TRACE.md'), '应落盘 TRACE.md')
    assert.ok(run.artifacts && run.artifacts.final.endsWith('final.md'))
    const finalText = await readFile(run.artifacts.final, 'utf8')
    assert.equal(finalText, run.finalMarkdown)
    const reportText = await readFile(run.artifacts.report, 'utf8')
    assert.ok(reportText.length > 50)
    assert.ok(run.outputDir && run.outputDir.includes(run.runId))
  })
})

test('空任务直接报中文错误', async () => {
  await assert.rejects(() => runCoWork('   ', { config: runnableConfig(), mode: 'demo' }), /任务不能为空/)
})

test('默认硬门禁：一侧不可用时不降级，直接抛中文错误', async () => {
  await withTempDir(async (dir) => {
    const cfg = runnableConfig({
      demo: { enabled: false },
      sides: { kimi: { lane: { type: 'command', command: 'cowork-definitely-missing-cmd', args: [] } } },
    })
    await assert.rejects(
      () => runCoWork('写一段中文说明', { config: cfg, mode: 'auto', outputDir: path.join(dir, 'o') }),
      (error) => {
        assert.match(String(error.message), /双模型协同已中止/)
        assert.match(String(error.message), /Kimi/)
        return true
      },
    )
  })
})

test('显式单侧模式：allowSingleSide 下独立完成，并在终稿顶部打警示', async () => {
  await withTempDir(async (dir) => {
    const cfg = runnableConfig({
      demo: { enabled: false },
      sides: { kimi: { lane: { type: 'command', command: 'cowork-definitely-missing-cmd', args: [] } } },
    })
    const run = await runCoWork('写一段中文说明', {
      config: cfg,
      mode: 'auto',
      allowSingleSide: true,
      outputDir: path.join(dir, 'o'),
    })
    assert.ok(run.finalMarkdown.length > 50)
    assert.ok(run.finalMarkdown.startsWith('> ⚠'), '终稿顶部应有单侧警示')
    assert.equal(run.stats.singleSide, true)
    assert.ok(run.warnings.some((w) => w.indexOf('单侧') >= 0))
    assert.ok(run.availability.some((a) => a.side === 'kimi' && a.ok === false))
  })
})

test('maxSubtasks 与 planner:heuristic 覆盖生效', async () => {
  await withTempDir(async (dir) => {
    const run = await runCoWork(TASK, {
      config: runnableConfig(),
      mode: 'demo',
      planner: 'heuristic',
      maxSubtasks: 2,
      outputDir: path.join(dir, 'o'),
    })
    assert.ok(run.plan.subtasks.length <= 2)
    assert.equal(run.plan.meta.planner, 'heuristic')
  })
})

test('sides 覆盖只跑指定一侧', async () => {
  await withTempDir(async (dir) => {
    const run = await runCoWork('写一段中文说明', {
      config: runnableConfig(),
      mode: 'demo',
      sides: ['kimi'],
      outputDir: path.join(dir, 'o'),
    })
    for (const key of Object.keys(run.results)) {
      assert.equal(run.results[key].length, 1)
      assert.equal(run.results[key][0].side, 'kimi')
    }
  })
})

test('工具车道（桌面版 Kimi）：invokeTool 贯通引擎，按双模型完成且不触发单侧', async () => {
  await withTempDir(async (dir) => {
    const calls = []
    const invokeTool = async (name, args) => {
      calls.push({ name, args })
      const tail = '这是一段足够长的中文说明，用于验证最终稿的合成路径与终稿字数门限。'.repeat(6)
      return { ok: true, text: '## 桌面版 Kimi 产出\n\n' + String(args.text || '').slice(0, 60) + '\n\n' + tail }
    }
    const cfg = runnableConfig({
      demo: { enabled: false },
      sides: {
        dsh: { lane: { type: 'mock', model: 'mock-dsh' } },
        kimi: { lane: { type: 'tool', toolName: 'promptbridge_ask', argName: 'text', args: { target_id: 'kimi-code' }, model: 'Kimi 桌面版' } },
      },
    })
    const run = await runCoWork('写一段中文说明', {
      config: cfg,
      mode: 'auto',
      invokeTool,
      outputDir: path.join(dir, 'o'),
    })
    assert.ok(calls.length >= 1, '工具车道应被调用')
    assert.equal(calls[0].name, 'promptbridge_ask')
    assert.equal(calls[0].args.target_id, 'kimi-code')
    assert.ok(String(calls[0].args.text).length > 0)
    assert.equal(run.stats.singleSide, false)
    assert.equal(run.availability.find((a) => a.side === 'kimi').ok, true)
    assert.ok(run.finalMarkdown.length > 100)
  })
})

test('工具车道缺 invokeTool 时硬门禁生效（不会假装双模型跑完）', async () => {
  await withTempDir(async (dir) => {
    const cfg = runnableConfig({
      demo: { enabled: false },
      sides: { kimi: { lane: { type: 'tool', toolName: 'promptbridge_ask', argName: 'text', args: { target_id: 'kimi-code' } } } },
    })
    await assert.rejects(
      () => runCoWork('写一段中文说明', { config: cfg, mode: 'auto', outputDir: path.join(dir, 'o') }),
      (error) => {
        assert.match(String(error.message), /双模型协同已中止/)
        assert.match(String(error.message), /Kimi/)
        return true
      },
    )
  })
})

test('工具车道调用失败时，显式单侧模式下终稿打警示', async () => {
  await withTempDir(async (dir) => {
    const invokeTool = async () => ({ ok: false, error: '未找到窗口：标题包含「Kimi」' })
    const cfg = runnableConfig({
      demo: { enabled: false },
      sides: {
        dsh: { lane: { type: 'mock', model: 'mock-dsh' } },
        kimi: { lane: { type: 'tool', toolName: 'promptbridge_ask', argName: 'text', args: { target_id: 'kimi-code' } } },
      },
    })
    const run = await runCoWork('写一段中文说明', {
      config: cfg,
      mode: 'auto',
      invokeTool,
      allowSingleSide: true,
      outputDir: path.join(dir, 'o'),
    })
    assert.equal(run.stats.singleSide, true)
    assert.ok(run.finalMarkdown.startsWith('> ⚠'))
    assert.ok(run.warnings.some((w) => w.indexOf('Kimi') >= 0))
  })
})

test('上下文蒸馏：长材料下 Kimi 侧提示被压缩，DSH 侧保持原文', async () => {
  await withTempDir(async (dir) => {
    const longTask = '调研智能眼镜项目并给中文结论。\n' + '背景材料：准确率 92%，延迟 200ms，预算 120 万元，必须离线运行，不得上传影像。\n'.repeat(400)
    const cfg = runnableConfig({ context: { mode: 'heuristic', thresholdChars: 2000, budgetChars: { dsh: 0, kimi: 2500 } } })
    const run = await runCoWork(longTask, { config: cfg, mode: 'demo', outputDir: path.join(dir, 'o') })
    assert.ok(run.stats.compression, '应有压缩统计')
    assert.ok(run.stats.compression.inChars > run.stats.compression.outChars)
    assert.ok(run.stats.compression.savedChars > 0)
    assert.ok(run.stats.compression.coverageAvg > 0)
    const kimiResults = []
    const dshResults = []
    for (const key of Object.keys(run.results)) {
      for (const r of run.results[key]) {
        if (r.invoked === false) continue // v0.2：按计划跳过的侧不产生调用，自然没有 prep
        if (r.side === 'kimi') kimiResults.push(r)
        if (r.side === 'dsh') dshResults.push(r)
      }
    }
    assert.ok(kimiResults.length >= 1)
    assert.ok(kimiResults.every((r) => r.prep && r.prep.inChars > 0), 'Kimi 侧每次调用都应有 prep 记录')
    assert.ok(kimiResults.every((r) => r.prep.outChars <= 2500), 'Kimi 侧压缩后不应超过预算')
    assert.ok(dshResults.every((r) => !r.prep), 'DSH 侧默认不做压缩')
  })
})

test('宿主账号车道（host-llm）：llmService 贯通引擎，无需 API Key 跑双模型', async () => {
  await withTempDir(async (dir) => {
    const calls = []
    const llmService = {
      stream: async function* (options) {
        calls.push(options)
        yield { kind: 'text-delta', text: '## 宿主模型产出\n\n' }
        yield { kind: 'text-delta', text: '这是 DSH 账号模型生成的中文内容。'.repeat(20) }
        yield { kind: 'finish' }
      },
    }
    const cfg = runnableConfig({
      demo: { enabled: false },
      sides: {
        dsh: { lane: { type: 'host-llm', provider: 'deepseek-account', model: 'deepseek-flash' } },
        kimi: { lane: { type: 'mock', model: 'mock-kimi' } },
      },
    })
    const run = await runCoWork('写一段中文说明', {
      config: cfg,
      mode: 'auto',
      llmService,
      outputDir: path.join(dir, 'o'),
    })
    assert.ok(calls.length >= 1, '宿主模型应被调用')
    assert.equal(calls[0].provider, 'deepseek-account')
    assert.equal(calls[0].model, 'deepseek-flash')
    assert.equal(run.stats.singleSide, false)
    assert.equal(run.availability.find((a) => a.side === 'dsh').ok, true)
    assert.ok(run.finalMarkdown.length > 100)
  })
})

test('宿主账号车道缺 llmService 时硬门禁生效', async () => {
  await withTempDir(async (dir) => {
    const cfg = runnableConfig({
      demo: { enabled: false },
      sides: {
        dsh: { lane: { type: 'host-llm', provider: 'deepseek-account', model: 'deepseek-flash' } },
        kimi: { lane: { type: 'mock', model: 'mock-kimi' } },
      },
    })
    await assert.rejects(
      () => runCoWork('写一段中文说明', { config: cfg, mode: 'auto', outputDir: path.join(dir, 'o') }),
      (error) => {
        assert.match(String(error.message), /双模型协同已中止/)
        assert.match(String(error.message), /DSH/)
        return true
      },
    )
  })
})

test('每个任务单独文件夹：输出落在 <out>/<slug>-<runId>/，不再有 runs 层', async () => {
  await withTempDir(async (dir) => {
    const out = path.join(dir, '.cowork')
    const run = await runCoWork('给训练平台写三条中文界面文案', { config: runnableConfig(), mode: 'demo', outputDir: out })
    assert.ok(path.isAbsolute(run.outputDir))
    assert.equal(path.dirname(run.outputDir), out)
    assert.ok(path.basename(run.outputDir).endsWith(run.runId), '文件夹名应含 runId：' + path.basename(run.outputDir))
    assert.ok(!run.outputDir.split(path.sep).includes('runs'), '不应再有 runs 层')
    assert.ok(run.artifacts.final.indexOf(run.outputDir) === 0)
  })
})

test('简单任务默认只做一次双模型协同并直接输出成品', async () => {
  await withTempDir(async (dir) => {
    const run = await runCoWork('写一段约 80 字的中文说明', { config: runnableConfig(), mode: 'demo', outputDir: path.join(dir, 'o') })
    assert.equal(run.plan.subtasks.length, 1)
    assert.equal(run.stats.laneCalls, 2)
    assert.equal(run.stats.singleSide, false)
    assert.ok(!run.finalMarkdown.includes('分歧与取舍'))
    assert.ok(!run.finalMarkdown.includes('> 任务：'))
  })
})

test('Kimi 调用预算：kimiMaxCallsPerRun=1 时只调用一次，其余子任务单侧产出并告警', async () => {
  await withTempDir(async (dir) => {
    const cfg = runnableConfig({ limits: { kimiMaxCallsPerRun: 1 }, context: { mode: 'heuristic' } })
    const run = await runCoWork(TASK, { config: cfg, mode: 'demo', outputDir: path.join(dir, 'o') })
    assert.equal(run.stats.kimiCalls, 1)
    assert.equal(run.stats.kimiCallLimit, 1)
    assert.equal(run.stats.singleSide, true)
    assert.ok(run.warnings.some((w) => w.indexOf('预算') >= 0), 'warning: ' + run.warnings.join(' | ').slice(0, 200))
    assert.ok(run.finalMarkdown.startsWith('> ⚠'))
  })
})


test('短单步跳过 LLM 评审，并记录一次已验收的终稿合成', async () => {
  await withTempDir(async (dir) => {
    const hostCalls = []
    const toolCalls = []
    const synthesized = '本机控制通道按会话隔离消息，并在回复前校验序号。工程核查建议：重放旧会话，确认不读取相邻窗口，同时检查重连后的缓存清理。用户价值总结：减少历史串话与误操作，让协作结果更稳定可信。'
    const llmService = {
      stream: async function* (options) {
        hostCalls.push(options)
        yield { kind: 'text-delta', text: 'DSH 候选答案，包含工程核查建议和用户价值总结。' }
        yield { kind: 'finish' }
      },
    }
    const invokeTool = async (name, args) => {
      toolCalls.push({ name, args })
      const isSynth = String(args.text || '').includes('【两份候选答案】')
      return { ok: true, text: isSynth ? synthesized : 'Kimi 候选答案，包含工程核查建议和用户价值总结。' }
    }
    const cfg = runnableConfig({
      demo: { enabled: false },
      sides: {
        dsh: { lane: { type: 'host-llm', provider: 'deepseek-account', model: 'deepseek-flash' } },
        kimi: { lane: { type: 'tool', toolName: 'promptbridge_ask', argName: 'text', args: { target_id: 'kimi-code' }, model: 'Kimi 桌面版' } },
      },
    })
    const run = await runCoWork('写一段约 80 字的中文说明', {
      config: cfg,
      mode: 'auto',
      llmService,
      invokeTool,
      outputDir: path.join(dir, 'o'),
    })
    assert.equal(run.plan.subtasks.length, 1)
    assert.equal(run.stats.laneCalls, 2)
    assert.equal(hostCalls.filter(call => call.meta?.purpose === 'judge').length, 0)
    assert.equal(toolCalls.filter(call => String(call.args.text || '').includes('【两份候选答案】')).length, 1)
    assert.equal(run.stats.synthesis.accepted, true)
    assert.equal(run.stats.synthesis.calls, 1)
    assert.equal(run.stats.synthesis.chars, 89)
    assert.equal(run.finalMarkdown.trim(), synthesized)
    assert.ok(run.reportMarkdown.includes('子任务车道调用：2'))
    assert.ok(run.reportMarkdown.includes('终稿合成：1 次（已验收'))
  })
})

const ZH_LIMIT_TASK = '根据新版大创书完成项目简介（200字以内）、创新点和难点（100字以内）、预期成果形式（100字以内）'

test('任务级路由：长中文 + 字数硬约束自动跳过 Kimi', async () => {
  await withTempDir(async (dir) => {
    const run = await runCoWork(ZH_LIMIT_TASK, {
      config: runnableConfig({ demo: { enabled: false } }),
      mode: 'auto',
      outputDir: path.join(dir, '.cowork'),
      writeArtifacts: true,
    })
    assert.equal(run.routing.decision, 'skip')
    assert.equal(run.stats.attendance.verdict, 'kimi-not-needed')
    assert.equal(run.stats.kimiCalls, 0)
    assert.ok(run.finalMarkdown.startsWith('> ℹ'), '终稿应以路由说明开头：' + run.finalMarkdown.slice(0, 60))
    assert.equal(run.trace.repairHint, null)
    assert.ok(run.warnings.some((w) => w.includes('路由')))
    assert.ok(!run.finalMarkdown.includes('cowork_repair{symptom'))
    assert.ok(run.artifacts.trace && run.artifacts.trace.endsWith('trace.json'))
  })
})

test('kimi:"on" 覆盖任务路由，仍调用 Kimi', async () => {
  await withTempDir(async (dir) => {
    const run = await runCoWork(ZH_LIMIT_TASK, {
      config: runnableConfig({ demo: { enabled: false } }),
      mode: 'auto',
      kimiPolicy: 'on',
      outputDir: path.join(dir, '.cowork'),
      writeArtifacts: false,
    })
    assert.equal(run.routing.decision, 'use')
    assert.ok(run.stats.kimiCalls > 0)
    assert.notEqual(run.stats.attendance.verdict, 'kimi-not-needed')
  })
})

test('重要任务在权重占优分析下仍保留 Kimi 预算', async () => {
  await withTempDir(async (dir) => {
    const run = await runCoWork('搭建模型训练平台：数据清洗、训练脚本、评测基准、上线部署', {
      config: runnableConfig({ demo: { enabled: false } }),
      mode: 'auto',
      outputDir: path.join(dir, '.cowork'),
      writeArtifacts: false,
    })
    assert.equal(run.routing.origin, 'importance-high')
    assert.equal(run.routing.forceKimi, true)
    assert.ok(run.stats.kimiCalls > 0, '重要任务应至少调用一次 Kimi')
    assert.equal(run.stats.kimiPlan.forced, true)
    assert.notEqual(run.stats.attendance.verdict, 'kimi-not-needed')
  })
})

test('简单编码任务：DSH 占优且重要度低 → 自动跳过 Kimi', async () => {
  await withTempDir(async (dir) => {
    const run = await runCoWork('实现一个 CSV 解析函数并补两个单测', {
      config: runnableConfig({ demo: { enabled: false } }),
      mode: 'auto',
      outputDir: path.join(dir, '.cowork'),
      writeArtifacts: false,
    })
    assert.equal(run.routing.origin, 'dominance')
    assert.equal(run.routing.importance.level, 'low')
    assert.equal(run.stats.kimiCalls, 0)
    assert.equal(run.stats.attendance.verdict, 'kimi-not-needed')
  })
})
