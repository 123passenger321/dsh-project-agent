/**
 * cowork/lib/selfheal.mjs — 自愈诊断与安全修复（v0.2）
 *
 * 目标：模式/插件出问题时，不再只给一句报错。流程固定为
 *   ① 暂停当前运行并留下 paused-run.json（不丢已完成的工作）
 *   ② 用 trace-ledger 找回「同一插件版本 + 同模式」最近一次正常运行的配置指纹作参照
 *   ③ 只执行修复白名单里的安全动作（产物目录内、可逆、不碰用户项目文件）
 *   ④ 复检 doctor；绿了就把 configPatch 交给调用方重跑当前任务
 *   ⑤ 修复过程写 .cowork/repair-ledger.json，供下次对照
 *
 * 设计约束：本模块不 import 引擎（避免循环依赖）；所有对外函数返回数据、不抛异常。
 */
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createLaneRegistry } from './lanes/index.mjs'
import { readLedger, configFingerprint } from './trace.mjs'

/** 修复账本文件名（与 trace 账本同目录）。 */
export const REPAIR_LEDGER_FILE = 'repair-ledger.json'
/** 暂停标记文件名。 */
export const PAUSED_FILE = 'paused-run.json'
/** 白名单动作：只有这些会被自动执行，其它一律只报告。 */
export const SAFE_FIXES = ['rebuild-index', 'cap-kimi-budget', 'ensure-output-dir', 'clear-locks', 'reprobe-lanes']
/** 已知车道类型（与 lib/lanes/index.mjs 保持同步）。 */
const LANE_TYPES = ['openai', 'mock', 'command', 'kimi-control', 'promptbridge', 'tool', 'host-llm']
/** 插件必需文件。 */
const REQUIRED_FILES = ['package.json', 'index.js', 'cordis.patch.yml', 'lib', 'locale']
/** 插件运行超时（与 index.js 的 RUN_TIMEOUT_MS 对齐，可由调用方覆盖）。 */
const DEFAULT_RUN_TIMEOUT_MS = 10 * 60 * 1000

/** 内部：安全读 JSON。 */
async function readJson(file) {
  try {
    const text = await readFile(file, 'utf8')
    return { ok: true, value: JSON.parse(text) }
  } catch (error) {
    return { ok: false, error: error && error.message ? error.message : String(error) }
  }
}

/** 内部：路径是否存在。 */
async function exists(target) {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

/** 内部：写 JSON（先写临时文件再改名，避免写坏）。 */
async function writeJsonAtomic(file, value) {
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = file + '.' + process.pid + '-' + Date.now() + '.tmp'
  await writeFile(tmp, JSON.stringify(value, null, 2), 'utf8')
  await rename(tmp, file)
}

/** 内部：递归收集 JSON 键路径，用于 locale 键齐全检查。 */
function keyPaths(value, prefix, out) {
  const target = out || []
  const base = prefix || ''
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of Object.keys(value)) keyPaths(value[key], base ? base + '.' + key : key, target)
  } else {
    target.push(base)
  }
  return target
}

/** 内部：检查结果记录。 */
function check(id, title, status, detail, autoFix, fixId) {
  return {
    id,
    title,
    status,
    detail: detail || '',
    autoFix: Boolean(autoFix),
    fixId: autoFix ? String(fixId || id) : '',
  }
}

/**
 * 体检：跑一遍所有检查，返回结构化报告（不修改任何文件）。
 * @param {{config?:Object, configPath?:string, cwd?:string, outputDir?:string, pluginDir?:string,
 *          mode?:string, availability?:Array, runTimeoutMs?:number, probeLanes?:boolean}} [ctx]
 */
export async function doctor(ctx) {
  const options = ctx && typeof ctx === 'object' ? ctx : {}
  const config = options.config && typeof options.config === 'object' ? options.config : {}
  const cwd = path.resolve(String(options.cwd || process.cwd()))
  const pluginDir = path.resolve(String(options.pluginDir || path.join(cwd, 'cowork')))
  const outputDir = path.resolve(String(options.outputDir || (config.output && config.output.dir) || path.join(cwd, '.cowork')))
  const runTimeoutMs = Number.isFinite(options.runTimeoutMs) ? options.runTimeoutMs : DEFAULT_RUN_TIMEOUT_MS
  const checks = []

  // 1. 配置文件本身能否解析
  const configPath = options.configPath ? path.resolve(String(options.configPath)) : ''
  if (configPath) {
    const parsed = await readJson(configPath)
    checks.push(parsed.ok
      ? check('config-file', '配置文件可解析', 'ok', configPath, false)
      : check('config-file', '配置文件可解析', 'fail', configPath + '：' + parsed.error + '（需要人工改成合法 JSON）', false))
  } else {
    checks.push(check('config-file', '配置文件可解析', 'ok', '使用内置默认配置（没有用户配置文件）', false))
  }

  // 2. 关键字段合法性
  const issues = []
  for (const side of ['dsh', 'kimi']) {
    const lane = config.sides && config.sides[side] && config.sides[side].lane
    const type = lane && typeof lane.type === 'string' ? lane.type : ''
    if (!type) issues.push(side + ' 缺少 lane.type')
    else if (LANE_TYPES.indexOf(type) < 0) issues.push(side + ' 车道类型未知：' + type)
  }
  const calls = Number(config.limits && config.limits.kimiMaxCallsPerRun)
  if (!Number.isFinite(calls) || calls < 0) issues.push('limits.kimiMaxCallsPerRun 非法：' + String(calls))
  checks.push(issues.length
    ? check('config-fields', '关键字段合法', 'fail', issues.join('；'), false)
    : check('config-fields', '关键字段合法', 'ok', '车道类型、调用预算均在允许范围', false))

  // 3. 两侧车道可用性（可用传入的探测结果，避免重复开子进程）
  let availability = Array.isArray(options.availability) ? options.availability : null
  if (!availability && options.probeLanes !== false) {
    try {
      const registry = createLaneRegistry(config, {
        mode: options.mode || 'auto',
        cwd: cwd,
        // host-llm 车道必须拿到宿主 llm 服务，否则体检会误报「DSH 缺宿主 llm 服务」。
        llm: options.llmService || undefined,
      })
      availability = await registry.availability()
    } catch (error) {
      availability = null
      checks.push(check('lanes', '两侧车道可用', 'fail', '探测失败：' + (error && error.message ? error.message : String(error)), false))
    }
  }
  if (availability) {
    const bad = availability.filter((item) => item && item.ok !== true)
    checks.push(bad.length
      ? check('lanes', '两侧车道可用', 'fail', bad.map((item) => (item.label || item.side) + '：' + (item.detail || '不可用')).join('；'),
        SAFE_FIXES.indexOf('reprobe-lanes') >= 0, 'reprobe-lanes')
      : check('lanes', '两侧车道可用', 'ok', availability.map((item) => (item.label || item.side) + '（' + (item.model || '模型未知') + '）').join('；'), false))
  }

  // 4. Kimi 桌面版专用前提（python / 桥目录 / 目标校准 / 前台空闲）
  const kimiLane = config.sides && config.sides.kimi && config.sides.kimi.lane ? config.sides.kimi.lane : {}
  if (String(kimiLane.type || '') === 'promptbridge') {
    const bridgeDir = kimiLane.bridgeDir ? path.resolve(String(kimiLane.bridgeDir)) : ''
    const bridgeOk = bridgeDir ? await exists(path.join(bridgeDir, 'pb', 'cli.py')) : false
    const hit = availability ? availability.find((item) => item && item.side === 'kimi') : null
    const targetOk = Boolean(hit && hit.ok)
    const detail = [
      bridgeOk ? '桥目录就绪' : '桥目录缺少 pb/cli.py：' + (bridgeDir || '未配置'),
      '目标 ' + String(kimiLane.targetId || '未配置'),
      targetOk ? '窗口就绪' : '窗口不可用：' + String((hit && hit.detail) || '未探测'),
    ].join('；')
    checks.push(bridgeOk && targetOk
      ? check('promptbridge', 'Kimi 桌面版前提', 'ok', detail, false)
      : check('promptbridge', 'Kimi 桌面版前提', 'fail', detail + '（需要人工把 Kimi 窗口放到前台并保持空闲）', false))
    const maxText = Number(kimiLane.maxTextChars)
    if (Number.isFinite(maxText) && maxText < 1200) {
      checks.push(check('prompt-budget', '桌面提示词预算', 'warn', 'maxTextChars=' + maxText + ' 偏小，Kimi 拿不到完整指令', false))
    } else {
      checks.push(check('prompt-budget', '桌面提示词预算', 'ok', 'maxTextChars=' + (Number.isFinite(maxText) ? maxText : '默认'), false))
    }
  }

  // 5. 产物目录可写
  try {
    await mkdir(outputDir, { recursive: true })
    const probe = path.join(outputDir, '.doctor-' + process.pid + '.tmp')
    await writeFile(probe, 'ok', 'utf8')
    await unlink(probe)
    checks.push(check('output-dir', '产物目录可写', 'ok', outputDir, false))
  } catch (error) {
    checks.push(check('output-dir', '产物目录可写', 'fail', outputDir + '：' + (error && error.message ? error.message : String(error)), true, 'ensure-output-dir'))
  }

  // 6. 历史索引可解析
  const indexFile = path.join(outputDir, 'index.json')
  if (await exists(indexFile)) {
    const parsed = await readJson(indexFile)
    const runs = parsed.ok ? (Array.isArray(parsed.value) ? parsed.value : parsed.value && parsed.value.runs) : null
    checks.push(parsed.ok && Array.isArray(runs)
      ? check('index-json', '历史索引可解析', 'ok', '记录 ' + runs.length + ' 条', false)
      : check('index-json', '历史索引可解析', 'fail', indexFile + '：' + (parsed.ok ? '结构不是 {runs:[]}' : parsed.error), true, 'rebuild-index'))
  } else {
    checks.push(check('index-json', '历史索引可解析', 'ok', '还没有 index.json（首次运行会创建）', false))
  }

  // 7. 插件主文件齐全
  const missing = []
  for (const name of REQUIRED_FILES) {
    if (!(await exists(path.join(pluginDir, name)))) missing.push(name)
  }
  checks.push(missing.length
    ? check('plugin-files', '插件主文件齐全', 'fail', '缺少：' + missing.join('、') + '（插件目录 ' + pluginDir + '）', false)
    : check('plugin-files', '插件主文件齐全', 'ok', pluginDir, false))

  // 8. locale 键齐全
  const zhFile = path.join(pluginDir, 'locale', 'zh.json')
  const enFile = path.join(pluginDir, 'locale', 'en.json')
  const zh = await readJson(zhFile)
  const en = await readJson(enFile)
  if (zh.ok && en.ok) {
    const zhKeys = new Set(keyPaths(zh.value))
    const enKeys = new Set(keyPaths(en.value))
    const onlyZh = [...zhKeys].filter((key) => !enKeys.has(key))
    const onlyEn = [...enKeys].filter((key) => !zhKeys.has(key))
    checks.push(onlyZh.length || onlyEn.length
      ? check('locale', 'locale 键齐全', 'warn', '仅中文有：' + (onlyZh.join('、') || '无') + '；仅英文有：' + (onlyEn.join('、') || '无'), false)
      : check('locale', 'locale 键齐全', 'ok', zhKeys.size + ' 个键两侧一致', false))
  } else {
    checks.push(check('locale', 'locale 键齐全', 'fail', 'locale JSON 无法解析（zh：' + (zh.ok ? 'ok' : zh.error) + '；en：' + (en.ok ? 'ok' : en.error) + '）', false))
  }

  // 9. 时间预算：Kimi 调用次数 × 单次超时不能超过一次运行的墙钟上限
  const kimiTimeout = Number(kimiLane.timeoutMs) || 240000
  const budgetCalls = Number.isFinite(calls) ? calls : 0
  const worstMs = budgetCalls * kimiTimeout
  const limitMs = Math.min(runTimeoutMs, Number.isFinite(options.runTimeoutMs) ? options.runTimeoutMs : runTimeoutMs)
  if (budgetCalls > 0 && worstMs > limitMs * 0.9) {
    const fit = Math.max(1, Math.floor((limitMs * 0.75) / kimiTimeout))
    checks.push(check('wall-clock-budget', 'Kimi 预算不超墙钟', 'fail',
      '最坏耗时 ' + Math.round(worstMs / 60000) + ' 分钟 > 运行上限 ' + Math.round(limitMs / 60000) +
      ' 分钟（kimiMaxCallsPerRun=' + budgetCalls + '，单次超时 ' + Math.round(kimiTimeout / 1000) + 's，建议降到 ' + fit + '）',
      true, 'cap-kimi-budget'))
  } else {
    checks.push(check('wall-clock-budget', 'Kimi 预算不超墙钟', 'ok',
      '最坏 ' + Math.round(worstMs / 60000) + ' 分钟 ≤ 上限 ' + Math.round(limitMs / 60000) + ' 分钟', false))
  }

  const failCount = checks.filter((item) => item.status === 'fail').length
  const warnCount = checks.filter((item) => item.status === 'warn').length
  return {
    ok: failCount === 0,
    checkedAt: Date.now(),
    mode: String(options.mode || config.mode || 'auto'),
    configFingerprint: configFingerprint(config),
    pluginDir,
    outputDir,
    availability: availability || [],
    checks,
    failCount,
    warnCount,
    repairPlan: [...new Set(checks.filter((item) => item.autoFix).map((item) => item.fixId))],
  }
}

/** 内部：从运行目录重建 index.json（不依赖 server.mjs）。 */
async function rebuildIndex(outputDir) {
  const entries = await readdir(outputDir, { withFileTypes: true }).catch(() => [])
  const runs = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const runFile = path.join(outputDir, entry.name, 'run.json')
    const parsed = await readJson(runFile)
    if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') continue
    const run = parsed.value
    const stats = run.stats && typeof run.stats === 'object' ? run.stats : {}
    runs.push({
      runId: String(run.runId || entry.name),
      task: String(run.task || ''),
      status: 'done',
      title: '',
      startedAt: run.startedAt || null,
      finishedAt: run.finishedAt || null,
      durationMs: stats.durationMs ?? null,
      subtasks: stats.subtasks ?? null,
      winners: stats.winners ?? null,
      tokens: stats.tokens ?? null,
      laneCalls: stats.laneCalls ?? null,
      attendance: stats.attendance || null,
      outputDir: path.join(outputDir, entry.name),
    })
  }
  runs.sort((a, b) => (Number(b.startedAt) || 0) - (Number(a.startedAt) || 0))
  await writeJsonAtomic(path.join(outputDir, 'index.json'), { version: 1, updatedAt: Date.now(), runs: runs.slice(0, 100) })
  return runs.length
}

/** 内部：清理产物目录下的残留锁文件。 */
async function clearLocks(outputDir) {
  const entries = await readdir(outputDir, { withFileTypes: true }).catch(() => [])
  let removed = 0
  for (const entry of entries) {
    if (!entry.isFile() || !/\.lock$/i.test(entry.name)) continue
    try {
      await unlink(path.join(outputDir, entry.name))
      removed += 1
    } catch {
      /* 锁被占用时留给人工，不影响其它修复 */
    }
  }
  return removed
}

/**
 * 暂停当前运行并留痕（不丢已完成子任务：引擎已经落盘的结果保持原样）。
 * @returns {{file:string, record:Object}}
 */
export async function pauseRun(outputDir, info) {
  const dir = path.resolve(String(outputDir || '.cowork'))
  const record = {
    at: Date.now(),
    runId: info && info.runId ? String(info.runId) : '',
    symptom: info && info.symptom ? String(info.symptom) : 'unknown',
    note: info && info.note ? String(info.note) : '检测到模式/插件异常，已暂停当前任务并转入自愈修复',
    task: info && info.task ? String(info.task) : '',
  }
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, PAUSED_FILE)
  await writeJsonAtomic(file, record)
  return { file, record }
}

/** 读取暂停标记（没有则 null）。 */
export async function readPaused(outputDir) {
  const parsed = await readJson(path.join(path.resolve(String(outputDir || '.cowork')), PAUSED_FILE))
  return parsed.ok ? parsed.value : null
}

/** 清除暂停标记（修复并重跑成功后调用）。 */
export async function clearPaused(outputDir) {
  try {
    await rm(path.join(path.resolve(String(outputDir || '.cowork')), PAUSED_FILE))
    return true
  } catch {
    return false
  }
}

/** 内部：追加修复账本。 */
async function appendRepairLedger(outputDir, entry) {
  const file = path.join(path.resolve(String(outputDir || '.cowork')), REPAIR_LEDGER_FILE)
  const parsed = await readJson(file)
  const list = parsed.ok && Array.isArray(parsed.value && parsed.value.entries) ? parsed.value.entries : []
  list.push(entry)
  await writeJsonAtomic(file, { version: 1, updatedAt: Date.now(), entries: list.slice(-100) })
  return file
}

/**
 * 修复：暂停 → 找参照 → 白名单修复 → 复检 → 返回重跑所需的 configPatch。
 * @param {{config?:Object, configPath?:string, cwd?:string, outputDir?:string, pluginDir?:string,
 *          mode?:string, symptom?:string, runId?:string, task?:string, apply?:boolean,
 *          availability?:Array, runTimeoutMs?:number, pluginVersion?:string}} [ctx]
 */
export async function repair(ctx) {
  const options = ctx && typeof ctx === 'object' ? ctx : {}
  const outputDir = path.resolve(String(options.outputDir || '.cowork'))
  const symptom = String(options.symptom || 'unknown')
  const apply = options.apply !== false
  const config = options.config && typeof options.config === 'object' ? options.config : {}

  // ① 暂停 + 留痕（dry-run 只诊断，不写暂停标记）
  const paused = apply ? await pauseRun(outputDir, {
    runId: options.runId,
    symptom,
    task: options.task,
    note: options.note,
  }) : { file: '', record: { at: Date.now(), runId: String(options.runId || ''), symptom, dryRun: true } }

  // ② 参照：同插件版本、最近一次「两侧都正常」的运行
  const ledger = await readLedger(outputDir, { limit: 200 })
  const sameVersion = ledger.filter((entry) => !options.pluginVersion || !entry.pluginVersion || entry.pluginVersion === options.pluginVersion)
  const healthy = sameVersion
    .filter((entry) => (entry.verdict === 'both-participated' || (Number(entry.kimiAttempted) > 0 && Number(entry.kimiOk) >= Number(entry.kimiAttempted))))
    .slice(-1)[0] || null
  const currentFp = configFingerprint(config)
  const changedSinceReference = []
  if (healthy && healthy.configFingerprint && healthy.configFingerprint !== currentFp) {
    changedSinceReference.push('配置指纹变了：参照 ' + healthy.configFingerprint + ' → 当前 ' + currentFp)
  }

  // ③ 修前体检
  const before = await doctor({
    config,
    configPath: options.configPath,
    cwd: options.cwd,
    outputDir,
    pluginDir: options.pluginDir,
    mode: options.mode,
    availability: options.availability,
    runTimeoutMs: options.runTimeoutMs,
    llmService: options.llmService,
  })

  // ④ 白名单修复
  const fixes = []
  let configPatch = null
  let availability = Array.isArray(options.availability) ? options.availability : before.availability
  for (const fixId of before.repairPlan) {
    if (SAFE_FIXES.indexOf(fixId) < 0) {
      fixes.push({ id: fixId, applied: false, detail: '不在安全修复白名单，已跳过（请人工处理）' })
      continue
    }
    if (!apply) {
      fixes.push({ id: fixId, applied: false, detail: 'dry-run：本次只报告，不落盘' })
      continue
    }
    try {
      if (fixId === 'ensure-output-dir') {
        await mkdir(outputDir, { recursive: true })
        fixes.push({ id: fixId, applied: true, detail: '已创建产物目录 ' + outputDir })
      } else if (fixId === 'rebuild-index') {
        const count = await rebuildIndex(outputDir)
        fixes.push({ id: fixId, applied: true, detail: '已按运行目录重建 index.json（' + count + ' 条）' })
      } else if (fixId === 'clear-locks') {
        const removed = await clearLocks(outputDir)
        fixes.push({ id: fixId, applied: true, detail: '已清理 ' + removed + ' 个残留锁文件' })
      } else if (fixId === 'cap-kimi-budget') {
        const kimiLane = config.sides && config.sides.kimi && config.sides.kimi.lane ? config.sides.kimi.lane : {}
        const kimiTimeout = Number(kimiLane.timeoutMs) || 240000
        const runTimeout = Number(options.runTimeoutMs) || DEFAULT_RUN_TIMEOUT_MS
        const fit = Math.max(1, Math.floor((runTimeout * 0.75) / kimiTimeout))
        configPatch = configPatch || {}
        configPatch.limits = Object.assign({}, configPatch.limits, { kimiMaxCallsPerRun: fit })
        fixes.push({ id: fixId, applied: true, detail: '本次运行把 kimiMaxCallsPerRun 收敛到 ' + fit + '（不改你的配置文件）' })
      } else if (fixId === 'reprobe-lanes') {
        const registry = createLaneRegistry(config, { mode: options.mode || 'auto', cwd: options.cwd, llm: options.llmService || undefined })
        availability = await registry.availability()
        fixes.push({ id: fixId, applied: true, detail: '已重新探测车道：' + availability.map((item) => (item.label || item.side) + (item.ok ? '✓' : '✗')).join(' / ') })
      }
    } catch (error) {
      fixes.push({ id: fixId, applied: false, detail: '执行失败：' + (error && error.message ? error.message : String(error)) })
    }
  }

  // ⑤ 复检
  const after = await doctor({
    config: configPatch ? mergePatch(config, configPatch) : config,
    configPath: options.configPath,
    cwd: options.cwd,
    outputDir,
    pluginDir: options.pluginDir,
    mode: options.mode,
    availability,
    runTimeoutMs: options.runTimeoutMs,
    llmService: options.llmService,
  })

  const needsHuman = after.checks
    .filter((item) => item.status === 'fail' && !item.autoFix)
    .map((item) => ({ id: item.id, title: item.title, detail: item.detail }))

  const entry = {
    at: Date.now(),
    symptom,
    runId: String(options.runId || ''),
    pluginVersion: String(options.pluginVersion || ''),
    configFingerprint: currentFp,
    reference: healthy
      ? { runId: healthy.runId || '', at: healthy.at || null, configFingerprint: healthy.configFingerprint || '', verdict: healthy.verdict || '' }
      : null,
    changedSinceReference,
    fixes,
    before: { ok: before.ok, failCount: before.failCount, checks: before.checks.map((item) => item.id + ':' + item.status) },
    after: { ok: after.ok, failCount: after.failCount, checks: after.checks.map((item) => item.id + ':' + item.status) },
    configPatch,
    needsHuman,
  }
  const ledgerFile = await appendRepairLedger(outputDir, entry)

  return {
    ok: after.ok,
    symptom,
    paused: paused.record,
    pausedFile: paused.file,
    reference: entry.reference,
    changedSinceReference,
    fixes,
    before: { ok: before.ok, failCount: before.failCount, checks: before.checks },
    after: { ok: after.ok, failCount: after.failCount, checks: after.checks },
    configPatch,
    rerun: options.task
      ? { task: String(options.task), runId: String(options.runId || ''), hint: '修复已执行完毕：用同一 task 重跑 cowork_run 即可，结果会带新的溯源段' }
      : { task: '', runId: String(options.runId || ''), hint: '修复已执行完毕：重跑当前任务即可' },
    needsHuman,
    ledgerFile,
    availability,
  }
}

/** 内部：把 patch 深合并进配置副本（不改原对象）。 */
function mergePatch(config, patch) {
  const out = Object.assign({}, config)
  for (const key of Object.keys(patch)) {
    const value = patch[key]
    if (value && typeof value === 'object' && !Array.isArray(value)) out[key] = Object.assign({}, out[key], value)
    else out[key] = value
  }
  return out
}
