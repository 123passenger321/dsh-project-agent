/**
 * lib/install.mjs 单元测试（W3）。
 *
 * 覆盖：confirm 门禁、manager 缺失、no-install-spec、applied/restart-required/failed、
 *       异常捕获、ledger 写入（recordExtra / __record / record:false / ledger 失败）、
 *       remove、listBundles、类型错误。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createInstaller } from '../lib/install.mjs'
import { fakeLogger, fakeManager, makeInspection } from './helpers.mjs'

const FIXED_NOW = 1_800_000_000_000
const fixedNow = () => FIXED_NOW
const NOW_ISO = new Date(FIXED_NOW).toISOString()

/** 内存 ledger 替身。 */
function fakeLedger(outcome) {
  const calls = { records: [], removed: [], updates: [] }
  return {
    calls,
    async record(entry) {
      calls.records.push(entry)
      if (typeof outcome === 'function') return outcome(entry)
      return { ok: true, entry }
    },
    async remove(name) {
      calls.removed.push(name)
      return { ok: true, removed: true }
    },
    async update(name, patch) {
      calls.updates.push({ name, patch })
      return { ok: true, entry: { name, ...patch } }
    },
  }
}

test('confirm 门禁：未确认时返回 needs-confirmation 且不调用 manager', async () => {
  const manager = fakeManager()
  const ledger = fakeLedger()
  const installer = createInstaller({ manager, ledger, now: fixedNow })

  const result = await installer.install(makeInspection(), {})

  assert.equal(result.ok, false)
  assert.equal(result.application, 'skipped')
  assert.equal(result.error.code, 'needs-confirmation')
  assert.equal(result.error.message, '安装第三方插件需要用户确认：传 confirm:true')
  assert.match(result.nextStep, /确认/)
  assert.equal(manager.calls.install.length, 0)
  assert.equal(ledger.calls.records.length, 0)
})

test('manager 缺失：confirm:true 也返回 manager-unavailable', async () => {
  const installer = createInstaller({ ledger: fakeLedger() })
  const result = await installer.install(makeInspection(), { confirm: true })

  assert.equal(result.ok, false)
  assert.equal(result.application, 'skipped')
  assert.equal(result.error.code, 'manager-unavailable')
  assert.match(result.nextStep, /插件管理器/)
})

test('无 installSpec：返回 no-install-spec 且不调用 manager', async () => {
  const manager = fakeManager()
  const installer = createInstaller({ manager })
  const result = await installer.install(makeInspection({ installSpec: null }), { confirm: true })

  assert.equal(result.ok, false)
  assert.equal(result.application, 'skipped')
  assert.equal(result.error.code, 'no-install-spec')
  assert.match(result.nextStep, /inspect|installSpec/)
  assert.equal(manager.calls.install.length, 0)
})

test('applied：调用 installBundle 的参数正确，并按 recordExtra 写入 ledger', async () => {
  const manager = fakeManager({
    application: 'applied',
    bundle: '@test/dsh-project-memory',
    version: '0.3.2',
    packageResult: { modules: ['@test/dsh-project-memory/tools'] },
  })
  const ledger = fakeLedger()
  const installer = createInstaller({ manager, ledger, log: fakeLogger(), now: fixedNow })
  const inspection = makeInspection()

  const result = await installer.install(inspection, {
    confirm: true,
    approvedBuilds: ['@test/dsh-project-memory'],
    requestId: 'req-42',
    recordExtra: {
      fullName: 'bob/dsh-project-memory',
      score: 88,
      verdict: 'huge',
      source: 'index',
      tools: ['@test/dsh-project-memory/tools'],
      commit: 'a'.repeat(40),
    },
  })

  assert.equal(result.ok, true)
  assert.equal(result.application, 'applied')
  assert.equal(result.bundle, '@test/dsh-project-memory')
  assert.equal(result.version, '0.3.2')
  assert.equal(result.score, 88)
  assert.match(result.nextStep, /安装已生效/)
  assert.deepEqual(manager.calls.install[0], {
    spec: '@test/dsh-project-memory@0.3.1',
    options: { enabled: true, saveExact: true, approvedBuilds: ['@test/dsh-project-memory'], requestId: 'req-42' },
  })

  assert.equal(ledger.calls.records.length, 1)
  const entry = ledger.calls.records[0]
  assert.equal(entry.name, '@test/dsh-project-memory')
  assert.equal(entry.fullName, 'bob/dsh-project-memory')
  assert.equal(entry.installSpec, '@test/dsh-project-memory@0.3.1')
  assert.equal(entry.version, '0.3.2')
  assert.equal(entry.commit, 'a'.repeat(40))
  assert.equal(entry.score, 88)
  assert.equal(entry.verdict, 'huge')
  assert.deepEqual(entry.tools, ['@test/dsh-project-memory/tools'])
  assert.equal(entry.installedAt, NOW_ISO)
  assert.equal(entry.lastUsedAt, null)
  assert.equal(entry.uses, 0)
  assert.equal(entry.source, 'index')
  assert.deepEqual(result.ledger, entry)
  assert.deepEqual(result.packageResult, { modules: ['@test/dsh-project-memory/tools'] })
})

test('saveExact:false 会透传给 installBundle', async () => {
  const manager = fakeManager()
  const installer = createInstaller({ manager })
  const result = await installer.install(makeInspection(), { confirm: true, saveExact: false })

  assert.equal(result.ok, true)
  assert.equal(manager.calls.install[0].options.saveExact, false)
})

test('restart-required：视为成功（ok:true），nextStep 提示重启，且不写 ledger', async () => {
  const manager = fakeManager({ application: 'restart-required', bundle: '@test/dsh-project-memory', reason: 'bundle 已注册但需重载' })
  const ledger = fakeLedger()
  const installer = createInstaller({ manager, ledger, now: fixedNow })

  const result = await installer.install(makeInspection(), { confirm: true })

  assert.equal(result.ok, true)
  assert.equal(result.application, 'restart-required')
  assert.match(result.nextStep, /重启/)
  assert.match(result.nextStep, /bundle 已注册但需重载/)
  assert.equal(ledger.calls.records.length, 0)
  assert.equal(result.ledger, undefined)
})

test('failed：保留 incompatible-version 错误码并映射中文 nextStep', async () => {
  const manager = fakeManager({
    application: 'failed',
    bundle: '@test/x',
    error: { code: 'incompatible-version', message: '需要 dsh >= 2.0.0' },
  })
  const ledger = fakeLedger()
  const installer = createInstaller({ manager, ledger, now: fixedNow })

  const result = await installer.install(makeInspection(), { confirm: true })

  assert.equal(result.ok, false)
  assert.equal(result.application, 'failed')
  assert.deepEqual(result.error, { code: 'incompatible-version', message: '需要 dsh >= 2.0.0' })
  assert.match(result.nextStep, /不兼容/)
  assert.equal(ledger.calls.records.length, 0)
})

test('failed 但未给原因：补 install-failed 兜底错误码', async () => {
  const manager = fakeManager({ application: 'failed' })
  const installer = createInstaller({ manager, now: fixedNow })

  const result = await installer.install(makeInspection(), { confirm: true })

  assert.equal(result.ok, false)
  assert.equal(result.application, 'failed')
  assert.equal(result.error.code, 'install-failed')
  assert.match(result.nextStep, /失败|重试/)
})

test('manager 抛异常：转成 operation-error，不吞异常信息', async () => {
  const manager = fakeManager(new Error('boom: registry unreachable'))
  const log = fakeLogger()
  const installer = createInstaller({ manager, log })

  const result = await installer.install(makeInspection(), { confirm: true })

  assert.equal(result.ok, false)
  assert.equal(result.application, 'failed')
  assert.equal(result.error.code, 'operation-error')
  assert.equal(result.error.message, 'boom: registry unreachable')
  assert.match(result.nextStep, /异常/)
  assert.ok(log.lines.some((line) => line.level === 'warn'))
})

test('record:false：安装成功但不写 ledger', async () => {
  const ledger = fakeLedger()
  const installer = createInstaller({ manager: fakeManager(), ledger, now: fixedNow })

  const result = await installer.install(makeInspection(), { confirm: true, record: false })

  assert.equal(result.ok, true)
  assert.equal(ledger.calls.records.length, 0)
  assert.equal(result.ledger, undefined)
})

test('无 recordExtra 时：ledger 用 inspection 字段兜底', async () => {
  const ledger = fakeLedger()
  const installer = createInstaller({ manager: fakeManager(), ledger, now: fixedNow })

  const result = await installer.install(makeInspection(), { confirm: true })
  const entry = ledger.calls.records[0]

  assert.equal(result.ok, true)
  assert.equal(entry.name, '@test/dsh-project-memory')
  assert.equal(entry.fullName, 'bob/dsh-project-memory')
  assert.equal(entry.verdict, 'useful')
  assert.equal(entry.source, 'npm')
  assert.equal(entry.score, 0)
  assert.equal(entry.commit, null)
  assert.deepEqual(entry.tools, ['@test/dsh-project-memory'])
  assert.equal(entry.installedAt, NOW_ISO)
})

test('inspection.__record 作为旧兜底：字段覆盖 inspection 默认值', async () => {
  const ledger = fakeLedger()
  const installer = createInstaller({ manager: fakeManager(), ledger, now: fixedNow })
  const inspection = makeInspection({
    __record: {
      fullName: 'carol/dsh-runner',
      score: 91,
      verdict: 'huge',
      source: 'github',
      tools: ['@test/dsh-runner/tools'],
      commit: 'c'.repeat(40),
    },
  })

  await installer.install(inspection, { confirm: true })
  const entry = ledger.calls.records[0]

  assert.equal(entry.fullName, 'carol/dsh-runner')
  assert.equal(entry.score, 91)
  assert.equal(entry.verdict, 'huge')
  assert.equal(entry.source, 'github')
  assert.deepEqual(entry.tools, ['@test/dsh-runner/tools'])
  assert.equal(entry.commit, 'c'.repeat(40))
})

test('ledger.record 抛异常：安装仍成功，仅记录告警', async () => {
  const log = fakeLogger()
  const ledger = {
    async record() {
      throw new Error('disk full')
    },
  }
  const installer = createInstaller({ manager: fakeManager(), ledger, log, now: fixedNow })

  const result = await installer.install(makeInspection(), { confirm: true })

  assert.equal(result.ok, true)
  assert.equal(result.application, 'applied')
  assert.equal(result.ledger, undefined)
  assert.ok(log.lines.some((line) => line.level === 'warn'))
})

test('ledger.record 返回 ok:false：安装成功但不带 ledger 字段', async () => {
  const log = fakeLogger()
  const ledger = fakeLedger(() => ({ ok: false, error: { code: 'io', message: '写入失败' } }))
  const installer = createInstaller({ manager: fakeManager(), ledger, log, now: fixedNow })

  const result = await installer.install(makeInspection(), { confirm: true })

  assert.equal(result.ok, true)
  assert.equal(result.ledger, undefined)
  assert.ok(log.lines.some((line) => line.level === 'warn'))
})

test('remove：调用 removeBundle 并清理 ledger', async () => {
  const manager = fakeManager()
  const ledger = fakeLedger()
  const installer = createInstaller({ manager, ledger, now: fixedNow })

  const result = await installer.remove('@test/dsh-project-memory')

  assert.equal(result.ok, true)
  assert.equal(result.application, 'applied')
  assert.equal(result.bundle, '@test/dsh-project-memory')
  assert.match(result.nextStep, /移除|重新安装/)
  assert.deepEqual(manager.calls.remove, ['@test/dsh-project-memory'])
  assert.deepEqual(ledger.calls.removed, ['@test/dsh-project-memory'])
})

test('remove：空插件名 → invalid-name，不调用 manager', async () => {
  const manager = fakeManager()
  const installer = createInstaller({ manager })
  const result = await installer.remove('   ')

  assert.equal(result.ok, false)
  assert.equal(result.application, 'skipped')
  assert.equal(result.error.code, 'invalid-name')
  assert.equal(manager.calls.remove.length, 0)
})

test('remove：manager 缺失 → manager-unavailable', async () => {
  const installer = createInstaller({})
  const result = await installer.remove('@test/x')

  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'manager-unavailable')
})

test('remove：manager 抛异常 → operation-error / failed', async () => {
  const manager = fakeManager()
  manager.removeBundle = async () => {
    throw new Error('remove boom')
  }
  const installer = createInstaller({ manager })
  const result = await installer.remove('@test/x')

  assert.equal(result.ok, false)
  assert.equal(result.application, 'failed')
  assert.equal(result.error.code, 'operation-error')
  assert.equal(result.error.message, 'remove boom')
})

test('listBundles：数组原样返回；manager 缺失/抛错有对应错误码', async () => {
  const bundles = [{ name: '@test/a', version: '1.0.0' }]
  const manager = fakeManager()
  manager.listBundles = async () => bundles
  const installer = createInstaller({ manager })

  const ok = await installer.listBundles()
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.bundles, bundles)

  const missing = await createInstaller({}).listBundles()
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'manager-unavailable')

  manager.listBundles = async () => {
    throw new Error('list boom')
  }
  const thrown = await createInstaller({ manager }).listBundles()
  assert.equal(thrown.ok, false)
  assert.equal(thrown.error.code, 'operation-error')
  assert.equal(thrown.error.message, 'list boom')
})

test('listBundles：支持 { ok:true, bundles } 包装', async () => {
  const manager = fakeManager()
  manager.listBundles = async () => ({ ok: true, bundles: [{ name: 'a' }] })
  const result = await createInstaller({ manager }).listBundles()

  assert.equal(result.ok, true)
  assert.deepEqual(result.bundles, [{ name: 'a' }])
})

test('类型错误：inspection 非对象、remove 非字符串一律 throw TypeError', async () => {
  const installer = createInstaller({ manager: fakeManager() })
  await assert.rejects(() => installer.install(null), TypeError)
  await assert.rejects(() => installer.install('not-an-object'), TypeError)
  await assert.rejects(() => installer.remove(42), TypeError)
})
