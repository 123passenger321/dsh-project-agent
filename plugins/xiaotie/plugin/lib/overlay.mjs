/**
 * 小贴悬浮贴的自动拉起（SPEC 3.6）。
 *
 * apply 之后延时约 1200ms 用系统 PowerShell 启动单文件贴脚本：
 *   powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File <overlayDir>\Xiaotie.ps1 -BridgeFile <stateDir>\bridge.json
 * spawn 选项：detached:true, windowsHide:true, stdio:'ignore'，随后 child.unref()。
 *
 * 约定：
 *   - 单实例由贴内部 Mutex 保证，插件不杀贴进程（DSH 退出后贴继续显示「DSH 未运行」）；
 *   - DSH_XIAOTIE_NO_SPAWN=1 关闭拉起；DSH_XIAOTIE_OVERLAY 指定脚本路径；
 *   - 找不到脚本只记录一条 warn，不抛异常。
 */
import { spawn as nodeSpawn, execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'

/** 拉起失败的现场线索写到 <StateDir>/plugin.log，方便没有控制台时排查。 */
function diagnose(stateDir, message) {
  if (!stateDir) return
  try {
    mkdirSync(stateDir, { recursive: true })
    appendFileSync(path.join(stateDir, 'plugin.log'), '[' + new Date().toISOString() + '] ' + message + '\n', 'utf8')
  } catch {
    // 诊断日志失败不影响主流程
  }
}

/** 优先用绝对路径启动 Windows PowerShell，避免宿主 PATH 差异。 */
function powershellExe() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
  const absolute = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  try {
    if (existsSync(absolute)) return absolute
  } catch {
    // 忽略，回退到 PATH
  }
  return 'powershell.exe'
}

function wrapLogger(logger) {
  const noop = () => {}
  if (!logger || typeof logger !== 'object') return { info: noop, warn: noop, error: noop }
  return {
    info: typeof logger.info === 'function' ? logger.info.bind(logger) : noop,
    warn: typeof logger.warn === 'function' ? logger.warn.bind(logger) : noop,
    error: typeof logger.error === 'function' ? logger.error.bind(logger) : noop,
  }
}

function errorText(error) {
  if (error && typeof error.message === 'string' && error.message !== '') return error.message
  return String(error)
}

/**
 * 创建贴进程启动器。
 * @param {{
 *   config: object,
 *   logger?: object,
 *   spawn?: Function,
 *   exists?: (file: string) => boolean,
 *   setTimeout?: Function,
 *   clearTimeout?: Function,
 * }} options
 */
export function createOverlayLauncher(options) {
  const opts = options && typeof options === 'object' ? options : {}
  const config = opts.config && typeof opts.config === 'object' ? opts.config : {}
  const logger = wrapLogger(opts.logger)
  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : nodeSpawn
  const fileExists = typeof opts.exists === 'function' ? opts.exists : existsSync
  const setTimer = typeof opts.setTimeout === 'function' ? opts.setTimeout : setTimeout
  const clearTimer = typeof opts.clearTimeout === 'function' ? opts.clearTimeout : clearTimeout

  const script = typeof config.overlayScript === 'string' ? config.overlayScript : ''
  const bridgeFile = typeof config.bridgeFile === 'string' ? config.bridgeFile : ''
  const stateDir = bridgeFile === '' ? '' : path.dirname(bridgeFile)
  const overlayDir = typeof config.overlayDir === 'string' && config.overlayDir !== ''
    ? config.overlayDir
    : script === '' ? '' : path.dirname(script)
  const spawnOverlay = config.spawnOverlay !== false
  const delayMs = Number.isFinite(config.spawnDelayMs) && config.spawnDelayMs >= 0 ? Math.trunc(config.spawnDelayMs) : 1200

  let timer = null
  let child = null
  /** 测试可注入：跳过真实的进程清理与小睡。 */
  const killStale = typeof opts.killStale === 'function' ? opts.killStale : killStaleOverlay
  const pause = typeof opts.pause === 'function' ? opts.pause : sleepSync

  /** PowerShell 启动参数（数组形式交给 spawn，路径含空格也安全）。 */
  function buildArgs() {
    return [
      '-NoProfile',
      '-ExecutionPolicy', 'Bypass',
      '-WindowStyle', 'Hidden',
      '-File', script,
      '-BridgeFile', bridgeFile,
    ]
  }

  /** 同步小睡：给旧贴进程留出退出、释放单实例互斥体的时间。 */
  function sleepSync(ms) {
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
    } catch (error) {
      // 极少数环境不支持 Atomics.wait：不等待，交给单实例兜底
    }
  }

  /**
   * 结束旧的贴进程（升级脚本后重启贴）。
   * 只杀命令行里带 Xiaotie.ps1 的 powershell，避免误伤用户的其它 PowerShell。
   * 由 DSH 宿主进程执行，不受工具沙箱限制。
   */
  function killStaleOverlay() {
    try {
      const command = 'Get-CimInstance Win32_Process -Filter "Name=\'powershell.exe\'" | ' +
        'Where-Object { $_.CommandLine -like "*Xiaotie.ps1*" } | ' +
        'ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }'
      execFileSync(powershellExe(), ['-NoProfile', '-NonInteractive', '-Command', command], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 8000,
      })
      diagnose(stateDir, '已清理旧的贴进程（如有）')
      return true
    } catch (error) {
      // CIM/Stop-Process 可能对个别进程返回非零，但旧贴通常已被清掉；继续拉起新贴即可
      logger.warn('[小贴] 清理旧贴进程返回非零（可能已清理）：' + errorText(error))
      diagnose(stateDir, '清理旧贴进程返回非零（可能已清理）：' + errorText(error))
      return true
    }
  }

  /** 立刻拉起一次；返回子进程或 null（已关闭 / 脚本缺失 / 启动失败）。 */
  function launch() {
    timer = null
    if (!spawnOverlay) return null
    if (script === '') {
      logger.warn('[小贴] 未配置贴脚本路径，跳过自动拉起')
      diagnose(stateDir, '未配置贴脚本路径，跳过自动拉起')
      return null
    }
    if (!fileExists(script)) {
      logger.warn('[小贴] 找不到贴脚本，跳过自动拉起：' + script)
      diagnose(stateDir, '找不到贴脚本，跳过自动拉起：' + script)
      return null
    }
    try {
      // 先结束旧贴：否则新进程会因单实例直接退出，界面永远停在旧版本
      if (killStale()) pause(700)
      const exe = powershellExe()
      // 不能用 detached：Windows 上 DETACHED_PROCESS 让 powershell.exe 无控制台，
      // 进程会在 200ms 内以 0 退出（贴根本起不来）。普通 spawn + unref 已足够。
      const spawned = spawnFn(exe, buildArgs(), {
        windowsHide: true,
        stdio: 'ignore',
        cwd: overlayDir === '' ? undefined : overlayDir,
      })
      child = spawned
      if (spawned && typeof spawned.on === 'function') {
        spawned.on('error', (error) => {
          logger.warn('[小贴] 拉起贴进程失败：' + errorText(error))
          diagnose(stateDir, '拉起贴进程失败：' + errorText(error))
        })
        spawned.on('exit', (code, signal) => {
          diagnose(stateDir, '贴进程退出 code=' + String(code) + ' signal=' + String(signal))
        })
      }
      if (spawned && typeof spawned.unref === 'function') spawned.unref()
      logger.info('[小贴] 已拉起悬浮贴：' + script)
      diagnose(stateDir, '已拉起悬浮贴 pid=' + (spawned && spawned.pid ? spawned.pid : '?') + ' exe=' + exe + ' args=' + buildArgs().join(' | '))
      return spawned
    } catch (error) {
      logger.warn('[小贴] 拉起贴进程异常：' + errorText(error))
      diagnose(stateDir, '拉起贴进程异常：' + errorText(error))
      return null
    }
  }

  /** 按 spawnDelayMs 延时拉起（幂等：已经排过队就复用）。 */
  function schedule() {
    if (!spawnOverlay) return null
    if (timer) return timer
    diagnose(stateDir, '已排队拉起，延时 ' + delayMs + 'ms')
    timer = setTimer(() => {
      launch()
    }, delayMs)
    if (timer && typeof timer.unref === 'function') timer.unref()
    return timer
  }

  /** 取消尚未触发的拉起；已拉起的贴进程不杀。 */
  function cancel() {
    if (timer === null) return false
    clearTimer(timer)
    timer = null
    return true
  }

  return {
    schedule,
    cancel,
    launch,
    buildArgs,
    getChild: () => child,
    getScript: () => script,
  }
}
