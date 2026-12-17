/**
 * cowork/lib/lanes/command.mjs — 命令行车道
 * 把任意命令行程序当作一侧模型：prompt 走 stdin（默认）或作为参数传入（{prompt} 占位替换）。
 * 用途：接入 DSH CLI、promptbridge 等本地工具，无需网络与 API Key。
 */

import { spawn, spawnSync } from 'node:child_process'

const DEFAULT_TIMEOUT_MS = 180000
const KILL_GRACE_MS = 2000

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

/** 内部：保留尾部若干字符（用于 stdout / stderr 摘要）。 */
function tailText(text, limit) {
  const raw = String(text == null ? '' : text).trim()
  const chars = Array.from(raw)
  if (chars.length <= limit) return raw
  return '……' + chars.slice(-limit).join('')
}

/** 内部：截断命令描述，避免把超长 prompt 写进日志。 */
function describeCommand(command, args) {
  const full = command + (args && args.length ? ' ' + args.join(' ') : '')
  return tailText(full, 240)
}

/** 内部：Windows 下 .cmd / .bat 需要 shell 才能启动。 */
function needsShellFor(definition, command) {
  if (definition && definition.shell === true) return true
  if (process.platform !== 'win32') return false
  const lower = command.toLowerCase()
  return lower.endsWith('.cmd') || lower.endsWith('.bat')
}

/** 内部：探测命令是否可执行（--version 优先，失败再 which / where）。 */
function probeCommand(command, cwd, useShell) {
  const options = { cwd: cwd || undefined, timeout: 5000, windowsHide: true, encoding: 'utf8', shell: useShell }
  let result
  try {
    result = spawnSync(command, ['--version'], options)
  } catch (error) {
    return { ok: false, detail: '命令探测异常：' + command + '（' + errorText(error) + '）' }
  }
  if (!result.error) {
    const stdout = String(result.stdout == null ? '' : result.stdout).trim()
    const firstLine = stdout.split('\n')[0].trim()
    if (result.status === 0) {
      return { ok: true, detail: '命令可用：' + command + (firstLine ? '（' + firstLine + '）' : '') }
    }
    return { ok: true, detail: '命令可执行：' + command + '（--version 退出码 ' + result.status + '）' }
  }
  if (result.error.code === 'ENOENT') {
    const whichCommand = process.platform === 'win32' ? 'where' : 'which'
    let found = null
    try {
      found = spawnSync(whichCommand, [command], { timeout: 5000, windowsHide: true, encoding: 'utf8' })
    } catch (error) {
      found = null
    }
    if (found && !found.error && found.status === 0) {
      const firstPath = String(found.stdout == null ? '' : found.stdout)
        .split('\n')
        .map(function (line) { return line.trim() })
        .filter(Boolean)[0]
      return { ok: true, detail: '命令已在 PATH 中：' + (firstPath || command) }
    }
    return { ok: false, detail: '找不到可执行命令：' + command + '（请检查命令名或 PATH）' }
  }
  return { ok: false, detail: '命令探测失败：' + command + '（' + errorText(result.error) + '）' }
}

/** 内部：真正执行命令，收集 stdout / stderr，超时或取消时 kill。 */
function runProcess(definition, options, request) {
  return new Promise(function (resolve, reject) {
    const command = String(definition.command == null ? '' : definition.command).trim()
    if (!command) {
      reject(new Error('命令行车道缺少 command 配置'))
      return
    }
    const prompt = String(request.prompt == null ? '' : request.prompt)
    const baseArgs = Array.isArray(definition.args) ? definition.args.map(String) : []
    const via = definition.promptVia === 'arg' ? 'arg' : 'stdin'
    let args = baseArgs
    if (via === 'arg') {
      let replaced = false
      args = baseArgs.map(function (item) {
        if (item.indexOf('{prompt}') < 0) return item
        replaced = true
        return item.split('{prompt}').join(prompt)
      })
      if (!replaced) args = baseArgs.concat([prompt])
    }
    const env = Object.assign({}, process.env)
    const envSources = [options.env, definition.env]
    for (const source of envSources) {
      if (!source || typeof source !== 'object') continue
      for (const key of Object.keys(source)) env[key] = String(source[key])
    }
    const timeoutMs = positiveInteger(definition.timeoutMs, positiveInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS))
    const useShell = needsShellFor(definition, command)
    const startedAt = Date.now()
    let child = null
    try {
      child = spawn(command, args, {
        cwd: definition.cwd || options.cwd || undefined,
        env: env,
        shell: useShell,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      reject(new Error('命令启动失败：' + command + '（' + errorText(error) + '）'))
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let aborted = false
    let killTimer = null
    const externalSignal = request.signal

    function onAbort() {
      aborted = true
      try { child.kill('SIGKILL') } catch (error) { /* 已退出则忽略 */ }
    }

    const timeoutTimer = setTimeout(function () {
      timedOut = true
      try { child.kill('SIGTERM') } catch (error) { /* 已退出则忽略 */ }
      killTimer = setTimeout(function () {
        try { child.kill('SIGKILL') } catch (error) { /* 已退出则忽略 */ }
      }, KILL_GRACE_MS)
    }, timeoutMs)

    function cleanup() {
      clearTimeout(timeoutTimer)
      if (killTimer) clearTimeout(killTimer)
      if (externalSignal && typeof externalSignal.removeEventListener === 'function') {
        externalSignal.removeEventListener('abort', onAbort)
      }
    }

    if (externalSignal) {
      if (externalSignal.aborted) onAbort()
      else if (typeof externalSignal.addEventListener === 'function') {
        externalSignal.addEventListener('abort', onAbort, { once: true })
      }
    }
    if (child.stdout) {
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', function (chunk) { stdout += String(chunk) })
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', function (chunk) { stderr += String(chunk) })
    }
    child.on('error', function (error) {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error('命令启动失败：' + command + '（' + errorText(error) + '）'))
    })
    child.on('close', function (code, signal) {
      if (settled) return
      settled = true
      cleanup()
      const latencyMs = Date.now() - startedAt
      const described = describeCommand(command, args)
      if (timedOut) {
        reject(new Error('命令执行超时（上限 ' + timeoutMs + 'ms，已运行 ' + latencyMs + 'ms）：' + described + '；stderr 尾部：' + (tailText(stderr, 600) || '（空）')))
        return
      }
      if (aborted) {
        reject(new Error('命令已取消：' + described))
        return
      }
      if (code !== 0) {
        const signalPart = signal ? '（信号 ' + signal + '）' : ''
        reject(new Error('命令退出码 ' + (code == null ? 'null' : code) + signalPart + '：' + described + '；stderr 尾部：' + (tailText(stderr, 800) || '（空）')))
        return
      }
      resolve({
        text: stdout.trim(),
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        model: String(definition.model || command),
        latencyMs: latencyMs,
      })
    })
    if (child.stdin) {
      child.stdin.on('error', function () { /* 子进程提前退出可能触发 EPIPE，忽略 */ })
      try {
        if (via === 'stdin') child.stdin.end(prompt)
        else child.stdin.end()
      } catch (error) { /* 忽略写入失败 */ }
    }
  })
}

/**
 * 创建命令行车道。
 * @param {{id?:string,label?:string,model?:string,command?:string,args?:string[],cwd?:string,env?:Object,promptVia?:'stdin'|'arg',timeoutMs?:number,shell?:boolean}} def
 * @param {{cwd?:string, env?:Object, timeoutMs?:number}} [opts]
 * @returns {Object} Lane
 */
export function createCommandLane(def, opts) {
  const definition = def || {}
  const options = opts || {}
  const id = String(definition.id || 'command')
  const label = String(definition.label || id)
  const model = String(definition.model || definition.command || 'command')

  /** 检查命令是否可执行；失败只返回原因，不抛出。 */
  async function available() {
    const command = String(definition.command == null ? '' : definition.command).trim()
    if (!command) return { ok: false, detail: '未配置 command，无法使用命令行车道', model: model }
    const result = probeCommand(command, definition.cwd || options.cwd, needsShellFor(definition, command))
    return { ok: result.ok, detail: result.detail, model: model }
  }

  /** 执行命令并返回 LaneReply；失败抛出中文错误，由上层降级。 */
  async function complete(request) {
    return runProcess(definition, options, request || {})
  }

  return {
    id: id,
    label: label,
    kind: 'command',
    model: model,
    available: available,
    complete: complete,
  }
}
