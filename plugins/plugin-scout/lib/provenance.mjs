/**
 * provenance.mjs —— 安装台账（W2）。
 *
 * 对外契约（docs/CONTRACT.md §3.7）：
 *   createLedger({ fs, file, now }) → { load, list, get, record, update, remove, clear }
 *
 * 特性：
 * - 原子写：先写 `<file>.tmp-*` 再 rename，避免半截 JSON；
 * - 损坏恢复：JSON 解析失败 → 备份为 `<file>.corrupt-<ts>`，返回空表 + warning；
 * - 上限：最多 200 条，按 lastUsedAt/installedAt 淘汰最旧；
 * - 并发：进程内 Promise 队列串行，不做跨进程锁。
 *
 * fs 可注入（node:fs/promises 子集：readFile/writeFile/rename/mkdir/rm），
 * 测试用 test/helpers.mjs 的 memoryFs。
 */
import nodeFs from 'node:fs/promises'
import path from 'node:path'

/** 台账最大条数。 */
export const MAX_ENTRIES = 200

const VERDICTS = new Set(['huge', 'useful', 'marginal'])

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/** 统一失败对象。 */
function failure(code, message, extra = {}) {
  return { ok: false, error: { code, message, ...extra } }
}

function messageOf(error) {
  return error?.message ? String(error.message) : String(error)
}

/**
 * 归一化一条台账记录；缺少 name 时返回 null。
 * @param {object} entry
 * @param {() => number} now
 */
function normalizeEntry(entry, now) {
  if (!isObject(entry)) return null
  if (typeof entry.name !== 'string' || entry.name.trim() === '') return null
  const score = Number(entry.score)
  const uses = Number(entry.uses)
  const normalized = {
    name: entry.name,
    fullName: typeof entry.fullName === 'string' ? entry.fullName : '',
    installSpec: typeof entry.installSpec === 'string' ? entry.installSpec : '',
    version: typeof entry.version === 'string' && entry.version !== '' ? entry.version : null,
    commit: typeof entry.commit === 'string' && entry.commit !== '' ? entry.commit : null,
    score: Number.isFinite(score) ? Math.round(score) : 0,
    verdict: VERDICTS.has(entry.verdict) ? entry.verdict : 'useful',
    tools: Array.isArray(entry.tools) ? entry.tools.filter((tool) => typeof tool === 'string' && tool !== '') : [],
    installedAt:
      typeof entry.installedAt === 'string' && entry.installedAt !== ''
        ? entry.installedAt
        : new Date(now()).toISOString(),
    lastUsedAt: typeof entry.lastUsedAt === 'string' && entry.lastUsedAt !== '' ? entry.lastUsedAt : null,
    uses: Number.isFinite(uses) ? Math.max(0, Math.trunc(uses)) : 0,
    source: typeof entry.source === 'string' && entry.source !== '' ? entry.source : 'index',
  }
  if (typeof entry.note === 'string') normalized.note = entry.note
  else if (entry.note === null) normalized.note = null
  // index.js 安装完成后回填「实际可见工具名」，用于 plugin_scout_invoke 记账与过滤。
  if (Array.isArray(entry.visibleTools)) {
    const visibleTools = entry.visibleTools.filter((tool) => typeof tool === 'string' && tool !== '')
    if (visibleTools.length > 0) normalized.visibleTools = visibleTools
  }
  return normalized
}

/** 活动时间（毫秒）；无法解析记 0（视为最旧）。 */
function activityTime(entry) {
  for (const value of [entry?.lastUsedAt, entry?.installedAt]) {
    if (typeof value !== 'string' || value === '') continue
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

/** 超过上限时淘汰最旧的记录，其余保持原有顺序。 */
function trimEntries(entries) {
  if (entries.length <= MAX_ENTRIES) return entries
  const ranked = entries
    .map((entry, index) => ({ entry, index, at: activityTime(entry) }))
    .sort((a, b) => a.at - b.at || a.index - b.index)
  const evicted = new Set(ranked.slice(0, entries.length - MAX_ENTRIES).map((item) => item.entry.name))
  return entries.filter((entry) => !evicted.has(entry.name))
}

/**
 * 创建安装台账。
 *
 * @param {{fs?:object, file:string, now?:() => number}} options
 * @returns {{load:Function, list:Function, get:Function, record:Function, update:Function, remove:Function, clear:Function}}
 */
export function createLedger({ fs = nodeFs, file, now = Date.now } = {}) {
  if (typeof file !== 'string' || file.trim() === '') {
    throw new TypeError('createLedger(file): file 必须是非空字符串')
  }
  const io = isObject(fs) ? fs : nodeFs
  const clock = typeof now === 'function' ? now : Date.now

  /** 进程内串行队列：所有读写按调用顺序执行。 */
  let tail = Promise.resolve()
  let tempSequence = 0

  function enqueue(task) {
    const run = tail.then(task, task)
    tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /** 备份损坏文件；返回备份路径或 null。 */
  async function backupCorruptFile() {
    const backup = `${file}.corrupt-${clock()}`
    try {
      await io.rename(file, backup)
      return backup
    } catch {
      // rename 失败时退化为「读原文 + 写副本」。
      try {
        const text = await io.readFile(file, 'utf8')
        await io.writeFile(backup, String(text), 'utf8')
        return backup
      } catch {
        return null
      }
    }
  }

  /** 读取并解析台账（内部使用，调用方保证串行）。 */
  async function readState() {
    const warnings = []
    let raw
    try {
      raw = await io.readFile(file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return { entries: [], warnings }
      warnings.push(`读取台账失败（${messageOf(error)}），本次按空台账处理`)
      return { entries: [], warnings }
    }

    const text = typeof raw === 'string' ? raw : String(raw)
    if (text.trim() === '') return { entries: [], warnings }

    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      const backup = await backupCorruptFile()
      warnings.push(
        backup === null
          ? `台账 JSON 损坏（${messageOf(error)}），备份失败，本次按空台账处理`
          : `台账 JSON 损坏（${messageOf(error)}），已备份为 ${backup}，本次按空台账处理`,
      )
      return { entries: [], warnings }
    }

    const rawEntries = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.entries) ? parsed.entries : null
    if (rawEntries === null) {
      const backup = await backupCorruptFile()
      warnings.push(
        backup === null
          ? '台账文件结构不正确（缺少 entries 数组），备份失败，本次按空台账处理'
          : `台账文件结构不正确（缺少 entries 数组），已备份为 ${backup}，本次按空台账处理`,
      )
      return { entries: [], warnings }
    }

    const entries = []
    for (const item of rawEntries) {
      const normalized = normalizeEntry(item, clock)
      if (normalized === null) continue
      entries.push(normalized)
    }
    if (entries.length !== rawEntries.length) {
      warnings.push(`台账中有 ${rawEntries.length - entries.length} 条记录无法识别，已忽略`)
    }
    return { entries, warnings }
  }

  /** 原子写入台账（tmp + rename）。 */
  async function writeState(entries) {
    const payload = `${JSON.stringify(
      { version: 1, updatedAt: new Date(clock()).toISOString(), entries },
      null,
      2,
    )}\n`
    const directory = path.dirname(file)
    try {
      await io.mkdir(directory, { recursive: true })
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }
    const temp = `${file}.tmp-${clock()}-${++tempSequence}`
    try {
      await io.writeFile(temp, payload, 'utf8')
      await io.rename(temp, file)
    } catch (error) {
      try {
        await io.rm(temp, { force: true })
      } catch {
        // 清理临时文件失败不影响主错误上报。
      }
      throw error
    }
  }

  /** 读取台账；损坏时自动备份并返回空表 + warning。 */
  function load() {
    return enqueue(async () => {
      const state = await readState()
      return { ok: true, entries: state.entries, warnings: state.warnings }
    })
  }

  /** list 与 load 同形（便于 index.js 直接展示）。 */
  function list() {
    return load()
  }

  /** 按 name 取单条记录；未找到时 entry 为 null。 */
  function get(name) {
    return enqueue(async () => {
      if (typeof name !== 'string' || name === '') {
        return failure('invalid-name', 'get(name): name 必须是非空字符串')
      }
      const state = await readState()
      const entry = state.entries.find((item) => item.name === name) ?? null
      return { ok: true, entry }
    })
  }

  /**
   * 记录一次安装；同 name 覆盖。超过 200 条时淘汰最旧。
   * @returns {Promise<{ok:true,entry:object,warnings:string[],evicted:number}|{ok:false,error:object}>}
   */
  function record(entry) {
    return enqueue(async () => {
      const normalized = normalizeEntry(entry, clock)
      if (normalized === null) {
        return failure('invalid-entry', '台账记录必须包含非空字符串 name')
      }
      const state = await readState()
      const entries = state.entries.filter((item) => item.name !== normalized.name)
      entries.push(normalized)
      const trimmed = trimEntries(entries)
      try {
        await writeState(trimmed)
      } catch (error) {
        return failure('io-error', `写入台账失败：${messageOf(error)}`)
      }
      return {
        ok: true,
        entry: normalized,
      }
    })
  }

  /** 局部更新一条记录。 */
  function update(name, patch) {
    return enqueue(async () => {
      if (typeof name !== 'string' || name === '') {
        return failure('invalid-name', 'update(name): name 必须是非空字符串')
      }
      const state = await readState()
      const index = state.entries.findIndex((item) => item.name === name)
      if (index < 0) return failure('not-found', `未找到台账记录：${name}`)
      const merged = normalizeEntry(
        { ...state.entries[index], ...(isObject(patch) ? patch : {}), name },
        clock,
      )
      if (merged === null) return failure('invalid-entry', '更新内容不合法')
      state.entries[index] = merged
      try {
        await writeState(state.entries)
      } catch (error) {
        return failure('io-error', `写入台账失败：${messageOf(error)}`)
      }
      return { ok: true, entry: merged }
    })
  }

  /** 删除一条记录。 */
  function remove(name) {
    return enqueue(async () => {
      if (typeof name !== 'string' || name === '') {
        return failure('invalid-name', 'remove(name): name 必须是非空字符串')
      }
      const state = await readState()
      const entries = state.entries.filter((item) => item.name !== name)
      const removed = entries.length !== state.entries.length
      if (removed) {
        try {
          await writeState(entries)
        } catch (error) {
          return failure('io-error', `写入台账失败：${messageOf(error)}`)
        }
      }
      return { ok: true, removed }
    })
  }

  /** 清空台账。 */
  function clear() {
    return enqueue(async () => {
      const state = await readState()
      try {
        await writeState([])
      } catch (error) {
        return failure('io-error', `写入台账失败：${messageOf(error)}`)
      }
      return { ok: true, cleared: state.entries.length }
    })
  }

  return { load, list, get, record, update, remove, clear }
}
