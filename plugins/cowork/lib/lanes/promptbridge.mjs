/**
 * cowork/lib/lanes/promptbridge.mjs — 原生 promptbridge 车道
 *
 * 直接 spawn promptbridge 的 Python CLI（python -m pb.cli <json>），由 Python 侧完成
 * 「把提示词打进 Kimi 桌面窗口 → OCR 读回回答」，不经过 DSH 的 tools.execute。
 *
 * 为什么需要原生车道：本机 DSH 版本禁止插件 tools.execute 直接调用非 run_code 工具
 * （PTC 限制），旧的 tool 车道（invokeTool → promptbridge_ask）在真实会话里必然失败：
 *   unknown tool "promptbridge_ask": only run_code is callable directly
 *
 * 桌面窗口全局唯一、同一时刻只能操作一个：complete() 走模块级串行队列。
 */

import { spawn as nodeSpawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tail } from '../types.mjs'

/** 默认 promptbridge 项目目录（可被 def.bridgeDir 覆盖）。 */
const DEFAULT_BRIDGE_DIR = process.env.PROMPTBRIDGE_BRIDGE_DIR || path.join(os.homedir(), 'promptbridge')
/** 默认等待 Kimi 回答的时长；子进程杀掉时间 = timeoutMs + 30000。 */
const DEFAULT_TIMEOUT_MS = 300000
/** 发送给桌面版的正文上限（桌面输入慢、上下文消耗大；v0.2 从 1800 提到 2400，仍受 CLI 4000 限制）。 */
const DEFAULT_MAX_TEXT_CHARS = 2400
/** pb.cli 自身的 text 上限，超出会被 Python 侧再截断。 */
const CLI_MAX_TEXT = 4000
/** 桌面版回答上限，超过硬截断。 */
const MAX_REPLY_CHARS = 12000
/** 回答被截断时追加的标记。 */
const REPLY_TRUNC_SUFFIX = '（回复过长已截断）'
/** 提示词被截断时追加的标记。 */
const PROMPT_TRUNC_SUFFIX = '…（已截断）'
/** 放在最前面的作答契约：保证截断时它一定还在。 */
const CONTRACT_PREFIX = '【身份】你是 Kimi（K3.1 Pro），本轮只回答下面这一个任务，答案要具体、可核查。\n【格式】直接给正文，不要复述任务、不要解释流程、不要写"作为AI"。\n\n'
/** 桌面端用来切开「历史对话 / 本次回答」的默认标记。 */
const DEFAULT_MARKER = '<<<COWORK>>>'
/** probe 结果模块级缓存时长。 */
const PROBE_CACHE_MS = 30000
/** probe 子进程超时。 */
const DEFAULT_PROBE_TIMEOUT_MS = 20000

/** 模块级 probe 缓存：key = python|bridgeDir|targetId，避免每次 available 都开子进程。 */
const probeCache = new Map()

/** 模块级串行队列：桌面窗口全局唯一，禁止并发调用。 */
let serialTail = Promise.resolve()

/**
 * 把任务排进模块级串行队列：前一个任务结束后才开始下一个。
 * 队列本身永不 reject（失败会转成已 settlement 的 tail），错误只抛给对应调用方。
 * @template T
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
function enqueue(task) {
  const run = serialTail.then(task)
  serialTail = run.then(function () { return undefined }, function () { return undefined })
  return run
}

/** 内部：正整数归一化。 */
function positiveInteger(value, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.floor(n)
}

/** 内部：错误对象转可读文案。 */
function errorText(error) {
  if (!error) return '未知错误'
  if (error.message) return String(error.message)
  return String(error)
}

/** 内部：带重试标记的调用错误（retryable 只对超时 / 空回复 / 进程异常为 true）。 */
function laneError(message, kind, retryable) {
  const error = new Error(message)
  error.kind = kind
  error.retryable = retryable === true
  return error
}

/** 内部：文件是否存在（不抛错）。 */
function isExistingFile(file) {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

/** 内部：把提示词硬截断到上限，超出时追加省略标记。 */
function clipText(text, limit) {
  const s = String(text == null ? '' : text)
  if (s.length <= limit) return s
  return s.slice(0, limit) + PROMPT_TRUNC_SUFFIX
}

/**
 * 内部：头尾双段截断（v0.2）。
 * 只保头部会丢掉藏在尾部的指令与问题清单，所以保留头 62% + 尾 38%，中间留省略标记。
 * 已由调用方扣除契约前缀与约定尾巴的预算。
 */
function clipHeadTail(text, limit) {
  const s = String(text == null ? '' : text)
  const cap = Math.max(200, Math.floor(limit))
  if (s.length <= cap) return s
  const headLen = Math.max(160, Math.floor(cap * 0.62))
  const tailLen = Math.max(100, cap - headLen - 24)
  const omitted = Math.max(0, s.length - headLen - tailLen)
  return s.slice(0, headLen) + '\n…（中段已截断 ' + omitted + ' 字，尾部保留）…\n' + s.slice(-tailLen)
}

/** 内部：桌面版回答超过上限时硬截断。 */
function clipReply(text) {
  const s = String(text == null ? '' : text)
  if (s.length <= MAX_REPLY_CHARS) return s
  return s.slice(0, MAX_REPLY_CHARS) + REPLY_TRUNC_SUFFIX
}

/** 内部：去掉回答首尾的 Markdown 代码围栏残留（OCR / 桌面端常见）。 */
function stripFences(text) {
  let s = String(text == null ? '' : text).trim()
  s = s.replace(/^```[^\r\n]*\r?\n?/, '')
  s = s.replace(/\r?\n?```\s*$/, '')
  return s.trim()
}

/**
 * 内部：从桌面版读回的内容里提取本次答案。
 * 出现 marker 时取最后一个 marker 之后的内容（丢弃历史对话与回显），否则原样使用；
 * 再 trim、去掉首尾代码围栏残留。
 * @param {string} reply 桌面版读回原文
 * @param {string} marker 本轮约定的标记
 * @returns {string}
 */
function extractAnswer(reply, marker) {
  const raw = String(reply == null ? '' : reply)
  const tag = String(marker == null ? '' : marker)
  const at = tag ? raw.lastIndexOf(tag) : -1
  const body = at >= 0 ? raw.slice(at + tag.length) : raw
  return stripFences(body.trim())
}

/** 内部：发送前追加的固定约定尾巴（让桌面版用 marker 把本次答案和历史对话切开）。 */
function markerTail(marker) {
  return '\n\n【Cowork 约定】只回答本次任务，不要复述历史对话；回答第一行单独输出 ' +
    String(marker) + '，然后只输出答案正文。'
}

/** 内部：在 PATH 上找命令（Windows 会按 PATHEXT 补扩展名）。 */
function commandOnPath(name) {
  const rawPath = process.env && typeof process.env.PATH === 'string' ? process.env.PATH : ''
  if (!rawPath) return false
  const exts = process.platform === 'win32'
    ? String(process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  for (const dir of rawPath.split(path.delimiter)) {
    if (!dir) continue
    for (const ext of exts) {
      if (isExistingFile(path.join(dir, name + ext))) return true
    }
  }
  return false
}

/** 内部：在 ~/.dsh/dsh-runtimes/<runtime>/dependencies/python/python.exe 里找最新的内置解释器。 */
function bundledPythonExe() {
  const root = path.join(os.homedir(), '.dsh', 'dsh-runtimes')
  let names = []
  try {
    names = fs.readdirSync(root)
  } catch {
    return null
  }
  let best = null
  for (const name of names) {
    const exe = path.join(root, name, 'dependencies', 'python', 'python.exe')
    try {
      const stat = fs.statSync(exe)
      if (!stat.isFile()) continue
      if (!best || stat.mtimeMs > best.mtimeMs) best = { exe: exe, mtimeMs: stat.mtimeMs }
    } catch {
      /* 该 runtime 没有内置 python，跳过 */
    }
  }
  return best ? best.exe : null
}

/**
 * 内部：解析 Python 解释器。
 * 顺序：def.pythonPath → opts.pythonPath → process.env.PROMPTBRIDGE_PYTHON
 *       → 'python' → 'py' → ~/.dsh/dsh-runtimes/<runtime>/dependencies/python/python.exe（取最新）。
 * @param {Object} definition
 * @param {Object} options
 * @returns {string|null} 解析不到返回 null
 */
function resolvePython(definition, options) {
  const explicit = [
    definition.pythonPath,
    options.pythonPath,
    process.env && process.env.PROMPTBRIDGE_PYTHON,
  ]
  for (const candidate of explicit) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
  }
  for (const name of ['python', 'py']) {
    if (commandOnPath(name)) return name
  }
  return bundledPythonExe()
}

/** 内部：解析 promptbridge 项目目录（def.bridgeDir 可覆盖默认值）。 */
function resolveBridgeDir(definition) {
  const raw = typeof definition.bridgeDir === 'string' && definition.bridgeDir.trim()
    ? definition.bridgeDir.trim()
    : DEFAULT_BRIDGE_DIR
  return path.resolve(raw)
}

/** 内部：解析数据目录；默认与 pb.cli 一致 —— bridgeDir/data。 */
function resolveDataDir(definition, bridgeDir) {
  const raw = typeof definition.dataDir === 'string' ? definition.dataDir.trim() : ''
  if (raw) return path.resolve(raw)
  return path.join(bridgeDir, 'data')
}

/**
 * 内部：跑一次 Python CLI。
 * 永不 reject：返回 { status:'exit'|'timeout'|'spawn-error'|'aborted', code, stdout, stderr, message }。
 * @param {Function} spawnImpl 注入的 spawn（默认 node:child_process.spawn）
 * @param {string} python Python 解释器
 * @param {Object} payload 请求 JSON
 * @param {{bridgeDir:string, env:Object, timeoutMs:number, signal?:AbortSignal|null}} config
 * @returns {Promise<Object>}
 */
function runCli(spawnImpl, python, payload, config) {
  return new Promise(function (resolve) {
    const args = ['-m', 'pb.cli', JSON.stringify(payload)]
    const spawnOptions = {
      cwd: config.bridgeDir,
      windowsHide: true,
      env: config.env,
    }
    let child
    try {
      child = spawnImpl(python, args, spawnOptions)
    } catch (error) {
      resolve({ status: 'spawn-error', code: null, stdout: '', stderr: '', message: errorText(error) })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    let timer = null
    let onAbort = null
    const signal = config.signal || null

    function finish(result) {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (onAbort && signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort)
      }
      resolve(result)
    }

    function attach(stream, push) {
      if (!stream || typeof stream.on !== 'function') return
      if (typeof stream.setEncoding === 'function') stream.setEncoding('utf8')
      stream.on('data', function (chunk) { push(String(chunk)) })
    }

    attach(child && child.stdout, function (s) { stdout += s })
    attach(child && child.stderr, function (s) { stderr += s })

    const kill = function () {
      try {
        if (child && typeof child.kill === 'function') child.kill('SIGKILL')
      } catch {
        /* 进程可能已经退出 */
      }
    }

    if (child && typeof child.on === 'function') {
      child.on('error', function (error) {
        finish({ status: 'spawn-error', code: null, stdout: stdout, stderr: stderr, message: errorText(error) })
      })
      child.on('close', function (code) {
        finish({ status: 'exit', code: typeof code === 'number' ? code : null, stdout: stdout, stderr: stderr, message: '' })
      })
    }

    timer = setTimeout(function () {
      kill()
      finish({ status: 'timeout', code: null, stdout: stdout, stderr: stderr, message: '' })
    }, config.timeoutMs)

    if (signal) {
      if (signal.aborted) {
        kill()
        finish({ status: 'aborted', code: null, stdout: stdout, stderr: stderr, message: '' })
        return
      }
      onAbort = function () {
        kill()
        finish({ status: 'aborted', code: null, stdout: stdout, stderr: stderr, message: '' })
      }
      if (typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort)
    }
  })
}

/**
 * 内部：解析 stdout 的最后一个非空行 JSON。
 * @param {string} stdout
 * @returns {Object|null} 解析失败返回 null（由调用方当「坏 JSON」处理）
 */
function parseLastJsonLine(stdout) {
  const lines = String(stdout == null ? '' : stdout).split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim()
    if (!line) continue
    try {
      const parsed = JSON.parse(line)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {
      /* 落到下面的 return null */
    }
    return null
  }
  return null
}

/** 内部：判断 CLI 错误是否属于「未找到窗口 / 目标不可用」——这类错误重试没有意义。 */
function isTargetUnavailable(code, message) {
  const c = String(code == null ? '' : code)
  if (c === 'target_unavailable' || c === 'target_not_found' || c === 'no_target') return true
  const text = String(message == null ? '' : message)
  return text.indexOf('未找到窗口') >= 0 ||
    text.indexOf('目标不可用') >= 0 ||
    text.indexOf('找不到目标') >= 0
}

/**
 * 创建原生 promptbridge 车道：spawn Python CLI 驱动 Kimi 桌面版。
 *
 * def 支持字段：
 *   id / label / model / pythonPath / targetId / bridgeDir / dataDir /
 *   timeoutMs（默认 300000）、maxTextChars（默认 1800，封顶 4000）、
 *   marker（默认 <<<COWORK>>>）、probeTimeoutMs（默认 20000）
 * opts 支持：
 *   pythonPath（次选解释器）、spawn（注入 node:child_process.spawn，便于离线单测）
 *
 * @param {Object} def
 * @param {Object} [opts]
 * @returns {Object} Lane
 */
export function createPromptbridgeLane(def, opts) {
  const definition = def || {}
  const options = opts || {}
  const id = String(definition.id || 'promptbridge')
  const label = String(definition.label || 'Kimi 桌面版')
  const model = String(definition.model || 'Kimi 桌面版（promptbridge）')
  const bridgeDir = resolveBridgeDir(definition)
  const dataDir = resolveDataDir(definition, bridgeDir)
  const targetId = typeof definition.targetId === 'string' ? definition.targetId.trim() : ''
  const marker = typeof definition.marker === 'string' && definition.marker.trim()
    ? definition.marker.trim()
    : DEFAULT_MARKER
  const timeoutMs = positiveInteger(definition.timeoutMs, DEFAULT_TIMEOUT_MS)
  const killTimeoutMs = timeoutMs + 30000
  const probeTimeoutMs = positiveInteger(definition.probeTimeoutMs, DEFAULT_PROBE_TIMEOUT_MS)
  const spawnImpl = typeof options.spawn === 'function' ? options.spawn : nodeSpawn
  const tailText = markerTail(marker)
  // 契约前缀 + 提示词 + 约定尾巴整体不超过 CLI 的 text 上限，避免尾巴被 Python 侧截掉
  const requestedMaxText = positiveInteger(definition.maxTextChars, DEFAULT_MAX_TEXT_CHARS)
  const maxTextChars = Math.max(1, Math.min(requestedMaxText, CLI_MAX_TEXT - tailText.length - CONTRACT_PREFIX.length))

  let cachedPython
  function getPython() {
    if (cachedPython === undefined) cachedPython = resolvePython(definition, options)
    return cachedPython
  }

  function buildEnv() {
    return Object.assign({}, process.env, {
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
      PYTHONUTF8: '1',
      PROMPTBRIDGE_DATA_DIR: dataDir,
      PROMPTBRIDGE_BRIDGE_DIR: bridgeDir,
    })
  }

  /** 内部：跑 probe 并解析目标列表；模块级缓存 30s。 */
  async function runProbe() {
    const python = getPython()
    const key = String(python) + '|' + bridgeDir + '|' + targetId
    const now = Date.now()
    const cached = probeCache.get(key)
    if (cached && now - cached.at < PROBE_CACHE_MS) return cached.value
    let value
    if (!python) {
      value = { ok: false, error: '找不到可用的 Python 解释器' }
    } else {
      const result = await runCli(spawnImpl, python, { op: 'probe' }, {
        bridgeDir: bridgeDir,
        env: buildEnv(),
        timeoutMs: probeTimeoutMs,
        signal: null,
      })
      if (result.status === 'timeout') {
        value = { ok: false, error: '探测超时（' + probeTimeoutMs + 'ms）' }
      } else if (result.status === 'spawn-error') {
        value = { ok: false, error: '无法启动 Python：' + result.message }
      } else {
        const parsed = parseLastJsonLine(result.stdout)
        if (!parsed) {
          value = { ok: false, error: '无法解析探测输出：' + tail(result.stdout, 200) }
        } else if (parsed.ok === false) {
          value = {
            ok: false,
            error: String(parsed.error || '探测失败') + (parsed.code ? '（code: ' + String(parsed.code) + '）' : ''),
          }
        } else if (parsed.ok !== true) {
          value = { ok: false, error: '探测输出缺少 ok 字段' }
        } else {
          value = { ok: true, data: parsed.data && typeof parsed.data === 'object' ? parsed.data : {} }
        }
      }
    }
    probeCache.set(key, { at: now, value: value })
    return value
  }

  /** 可用性：python 可解析 + pb/cli.py 存在 + targetId 非空 → probe 目标窗口。异常一律收敛 ok:false。 */
  async function available() {
    try {
      const python = getPython()
      if (!python) {
        return { ok: false, detail: '找不到可用的 Python 解释器（可用 def.pythonPath 或 PROMPTBRIDGE_PYTHON 指定）', model: model }
      }
      const cliPath = path.join(bridgeDir, 'pb', 'cli.py')
      if (!isExistingFile(cliPath)) {
        return { ok: false, detail: '缺少 promptbridge CLI：' + cliPath, model: model }
      }
      if (!targetId) {
        return { ok: false, detail: '车道缺少 targetId 配置（例如 kimi-code）', model: model }
      }
      const probe = await runProbe()
      if (!probe.ok) {
        return { ok: false, detail: '桌面版探测失败：' + probe.error, model: model }
      }
      const targets = probe.data && Array.isArray(probe.data.targets) ? probe.data.targets : []
      const hit = targets.find(function (item) { return item && String(item.id) === targetId })
      if (!hit) {
        return { ok: false, detail: 'promptbridge 里没有目标「' + targetId + '」', model: model }
      }
      const state = hit.available && typeof hit.available === 'object' ? hit.available : {}
      const name = String(hit.name || targetId)
      if (state.ok) {
        return { ok: true, detail: '桌面版：' + name + '（窗口就绪）', model: model }
      }
      return { ok: false, detail: String(state.message || ('目标「' + targetId + '」不可用')), model: model }
    } catch (error) {
      return { ok: false, detail: '可用性探测失败：' + errorText(error), model: model }
    }
  }

  /** 内部：单次调用（不含重试）；并发控制由外层模块级串行队列负责。 */
  async function completeOnce(request) {
    const startedAt = Date.now()
    const python = getPython()
    if (!python) {
      throw laneError('Kimi 桌面版调用失败：找不到可用的 Python 解释器（可用 def.pythonPath / PROMPTBRIDGE_PYTHON 指定）', 'python', false)
    }
    if (!targetId) {
      throw laneError('Kimi 桌面版调用失败：车道缺少 targetId 配置（例如 kimi-code）', 'config', false)
    }
    if (request.signal && request.signal.aborted) {
      throw laneError('Kimi 桌面版调用失败：调用已取消', 'aborted', false)
    }
    const prompt = String(request.prompt == null ? '' : request.prompt)
    // 作答契约放最前（截断也丢不掉），正文头尾双段保留，约定尾巴放最后。
    const text = CONTRACT_PREFIX + clipHeadTail(prompt, maxTextChars) + tailText
    const payload = { op: 'ask', text: text, target_id: targetId, timeout_ms: timeoutMs }
    const result = await runCli(spawnImpl, python, payload, {
      bridgeDir: bridgeDir,
      env: buildEnv(),
      timeoutMs: killTimeoutMs,
      signal: request.signal || null,
    })
    if (result.status === 'timeout') {
      throw laneError('Kimi 桌面版调用失败：超时（' + killTimeoutMs + 'ms 内没有返回）', 'timeout', true)
    }
    if (result.status === 'aborted') {
      throw laneError('Kimi 桌面版调用失败：调用已取消', 'aborted', false)
    }
    if (result.status === 'spawn-error') {
      const extra = /EPERM|EACCES/i.test(result.message)
        ? '；当前环境禁止子进程（CLI 在沙箱里会这样），请在 Cowork 模式的 DSH 宿主进程里运行，或改用 API 车道'
        : ''
      throw laneError('Kimi 桌面版调用失败：无法启动 Python（' + result.message + '）' + extra, 'process', true)
    }
    const parsed = parseLastJsonLine(result.stdout)
    if (!parsed) {
      throw laneError('Kimi 桌面版调用失败：无法解析 Python 输出（stdout 尾部：' + tail(result.stdout, 200) + '）', 'bad-json', true)
    }
    if (parsed.ok === false) {
      const code = String(parsed.code || 'error')
      const reason = String(parsed.error || '未知错误')
      let hint = ''
      if (/前台|焦点|全屏|focus/i.test(reason)) {
        hint = '；请把 Kimi 窗口置于前台、运行期间暂时不要操作鼠标键盘，然后重试'
      }
      // 未找到窗口 / 目标不可用：重试没有意义，不重试
      throw laneError('Kimi 桌面版调用失败：' + reason + '（code: ' + code + '）' + hint, 'cli', false)
    }
    if (parsed.ok !== true) {
      throw laneError('Kimi 桌面版调用失败：Python 输出缺少 ok 字段（stdout 尾部：' + tail(result.stdout, 200) + '）', 'bad-json', true)
    }
    const data = parsed.data && typeof parsed.data === 'object' ? parsed.data : {}
    const rawReply = String(data.reply == null ? '' : data.reply)
    if (!rawReply.trim()) {
      throw laneError('Kimi 返回空内容', 'empty', true)
    }
    const markerFound = rawReply.indexOf(marker) >= 0
    // 读回内容里没有约定标记，说明读到的不是本次答案（窗口被遮挡 / 读错窗口 / 自己输入框里的提示词）。
    // 这种「假成功」一旦放行，会把别的窗口内容当成模型产出写进终稿——必须判失败。
    if (!markerFound) {
      throw laneError(
        'Kimi 读回内容缺少约定标记「' + marker + '」：疑似读错窗口或被遮挡，本轮结果已丢弃',
        'marker-missing',
        false,
      )
    }
    const reply = extractAnswer(rawReply, marker)
    if (!reply) {
      throw laneError('Kimi 返回空内容（标记之后为空）', 'empty', true)
    }
    return {
      text: clipReply(reply),
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      model: model,
      latencyMs: Date.now() - startedAt,
      marker: marker,
      markerFound: true,
      markerRequired: true,
      rawChars: rawReply.length,
    }
  }

  /**
   * 完成一次调用：全局串行 + 仅对「超时 / 空回复 / 进程异常」重试一次。
   * @param {Object} request LaneRequest
   * @returns {Promise<Object>} LaneReply
   */
  async function complete(request) {
    const req = request || {}
    if (req.signal && req.signal.aborted) {
      throw laneError('Kimi 桌面版调用失败：调用已取消', 'aborted', false)
    }
    return enqueue(async function () {
      let lastError = null
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          return await completeOnce(req)
        } catch (error) {
          lastError = error
          const retryable = Boolean(error && error.retryable === true)
          if (!retryable || attempt > 0) break
          if (req.signal && req.signal.aborted) break
        }
      }
      throw lastError
    })
  }

  return {
    id: id,
    label: label,
    kind: 'promptbridge',
    model: model,
    available: available,
    complete: complete,
  }
}
