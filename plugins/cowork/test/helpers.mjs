/** 测试公共工具：临时目录、离线配置、伪造结果。 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { normalizeConfig } from '../lib/config.mjs'

/** 造一个两侧都是 mock 车道的配置（完全离线）。 */
export function mockConfig(overrides) {
  const base = {
    demo: { enabled: true },
    sides: {
      dsh: { label: 'DSH', role: '工程实现', lane: { type: 'mock', model: 'mock-dsh' } },
      kimi: { label: 'Kimi', role: '中文写作', lane: { type: 'mock', model: 'mock-kimi' } },
    },
    limits: { concurrency: 2, maxSubtasks: 6 },
    output: { dir: '.cowork' },
  }
  return normalizeConfig(base, overrides)
}

/** 造一个 runCoWork 可直接用的配置对象（带 source/warnings 诊断字段）。 */
export function runnableConfig(overrides) {
  const cfg = mockConfig(overrides)
  cfg.source = null
  cfg.warnings = []
  return cfg
}

/** 临时目录 + 自动清理。 */
export async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cowork-test-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** 造一条侧结果。 */
export function sideResult(side, text, ok) {
  return {
    side,
    text: ok === false ? '' : text,
    ok: ok !== false,
    error: ok === false ? '模拟失败' : undefined,
    latencyMs: 10,
    usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
  }
}
