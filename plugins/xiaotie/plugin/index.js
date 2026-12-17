/**
 * 小贴（Xiaotie）—— DSH Host 插件入口。
 *
 * 插件跑在 DSH 的 Node 模式 Host 进程里（不是 Electron 主进程，不能 import electron），
 * 所以这里只做四件事：
 *   1. 订阅 DSH 事件，维护会话状态（lib/status.mjs）；
 *   2. 起一个只监听 127.0.0.1 的本地 HTTP 桥，把状态与审批暴露给悬浮贴（lib/bridge.mjs）；
 *   3. 作为 waterfall 应答者接管审批请求，贴在线时由贴内应答（lib/approvals.mjs）；
 *   4. 启动约 1.2 秒后用 PowerShell 自动拉起悬浮贴（lib/overlay.mjs）。
 *
 * 卸载（unload）时：关闭桥监听、删除 bridge.json、把未决审批交还 DSH 页面；
 * 不杀已经拉起的贴进程——DSH 退出后贴会自己显示「DSH 未运行」。
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveConfig } from './lib/config.mjs'
import { createStatusStore } from './lib/status.mjs'
import { createBridge } from './lib/bridge.mjs'
import { createApprovals } from './lib/approvals.mjs'
import { createQuestions } from './lib/questions.mjs'
import { createOverlayLauncher } from './lib/overlay.mjs'

/** 插件名（Cordis 用它做日志与配置定位，可选但推荐）。 */
export const name = 'xiaotie'

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url))
const EFFECT_LABEL = 'xiaotie:bridge'

function errorText(error) {
  if (error && typeof error.message === 'string' && error.message !== '') return error.message
  return String(error)
}

/** 把宿主的 logger（可能是对象、也可能是需要名字的函数）统一成 info/warn/error。 */
function makeLogger(ctx) {
  const noop = () => {}
  const fallback = { info: noop, warn: noop, error: noop }
  let target = ctx && typeof ctx === 'object' ? ctx.logger : null
  if (typeof target === 'function') {
    try {
      target = target('xiaotie')
    } catch (error) {
      target = null
    }
  }
  if (!target || typeof target !== 'object') return fallback
  return {
    info: typeof target.info === 'function' ? target.info.bind(target) : noop,
    warn: typeof target.warn === 'function' ? target.warn.bind(target) : noop,
    error: typeof target.error === 'function' ? target.error.bind(target) : noop,
  }
}

/** 注册一个 DSH 事件监听；失败只记日志，绝不让插件加载失败。 */
function registerEvent(ctx, eventName, listener, options, logger) {
  try {
    const disposer = ctx.on(eventName, listener, options)
    return typeof disposer === 'function' ? disposer : null
  } catch (error) {
    logger.warn('[小贴] 注册事件监听失败（' + eventName + '）：' + errorText(error))
    return null
  }
}

/**
 * 把插件挂载前就已经存在的会话补进状态模型。
 * 标题与运行状态来自标题服务与 Agent 现状；否则长回合中途加载插件时，
 * 贴会一直显示「空闲」，直到下一次 turn/start 或状态变化。
 */
function seedLiveSessions(ctx, status, logger) {
  try {
    const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
    if (!agents || typeof agents.list !== 'function') return
    const titleService = typeof ctx.get === 'function' ? ctx.get('sessionTitle') : undefined
    for (const agent of agents.list()) {
      const session = agent && agent.session ? agent.session : undefined
      if (!session || typeof session.id !== 'string') continue
      let title = ''
      try {
        const view = titleService && typeof titleService.get === 'function' ? titleService.get(session) : undefined
        if (view && typeof view.title === 'string') title = view.title
      } catch (error) {
        title = ''
      }
      const cwd = session.meta && typeof session.meta.cwd === 'string' ? session.meta.cwd : ''
      const origin = session.header && typeof session.header.origin === 'string' ? session.header.origin : ''
      status.applySessionSummary({ sessionId: session.id, title, cwd, origin })
      if (agent.status === 'running') status.setRunning(session.id, true)
    }
  } catch (error) {
    logger.warn('[小贴] 初始化已有会话失败：' + errorText(error))
  }
}

/**
 * 插件入口。
 * @param {object} ctx Cordis 上下文
 * @param {object} [rawConfig] cordis.patch.yml 里传入的 config（v1 允许为空）
 */
export async function apply(ctx, rawConfig) {
  const logger = makeLogger(ctx)
  const settings = resolveConfig(rawConfig, process.env, { pluginDir: PLUGIN_DIR })

  if (!settings.enabled) {
    logger.info('[小贴] 已被配置关闭（DSH_XIAOTIE_DISABLED=1），不启动')
    return
  }

  const status = createStatusStore({
    maxSessions: settings.maxSessions,
    // 会话标题以 sessionTitle 服务为准：插件加载时可能还没恢复会话，
    // 只靠 api-session/added 会一直退化成 cwd 末段目录名。
    resolveTitle: (sessionId) => {
      try {
        const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
        const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
        if (!agent || !agent.session) return ''
        const titleService = typeof ctx.get === 'function' ? ctx.get('sessionTitle') : undefined
        if (!titleService || typeof titleService.get !== 'function') return ''
        const view = titleService.get(agent.session)
        return view && typeof view.title === 'string' ? view.title : ''
      } catch (error) {
        return ''
      }
    },
  })
  seedLiveSessions(ctx, status, logger)

  // approvals 需要在构造时就知道「贴是否在线」，而那个判断由 bridge 提供；
  // 先声明变量、再赋值，闭包读到的是同一个绑定。
  /** @type {{isOverlayOnline: () => boolean} | null} */
  let bridge = null

  const approvals = createApprovals({
    config: settings,
    logger,
    isOverlayOnline: () => (bridge ? bridge.isOverlayOnline() : false),
    sessionTitle: (sessionId) => status.titleOf(sessionId),
    onAdded: (entry) => status.addPending(entry.sessionId, entry.id),
    onRemoved: (entry) => status.removePending(entry.sessionId, entry.id),
    // 超时交还页面后改写活动文案，避免贴一直显示「等待审批」却没有任何待办
    onFallback: (entry) => status.setActivity(entry.sessionId, '审批已交还页面'),
  })

  const questions = createQuestions({
    config: settings,
    logger,
    isOverlayOnline: () => (bridge ? bridge.isOverlayOnline() : false),
    sessionTitle: (sessionId) => status.titleOf(sessionId),
    onAdded: (entry) => status.setActivity(entry.sessionId, '等待回答'),
    onFallback: (entry) => status.setActivity(entry.sessionId, '提问已交还页面'),
  })

  const bridgeInstance = createBridge({ config: settings, status, approvals, questions, logger })
  bridge = bridgeInstance

  try {
    await bridgeInstance.start()
  } catch (error) {
    logger.warn('[小贴] 本地桥启动失败，审批将全部交还 DSH 页面：' + errorText(error))
  }

  const launcher = createOverlayLauncher({ config: settings, logger })

  // 所有监听与资源都挂在同一个 effect 下，unload 时统一释放
  ctx.effect(() => {
    const disposers = []
    const add = (disposer) => {
      if (typeof disposer === 'function') disposers.push(disposer)
    }

    add(registerEvent(ctx, 'session/event', (session, event) => {
      try {
        status.applySessionEvent(session, event)
      } catch (error) {
        logger.warn('[小贴] 处理 session/event 失败：' + errorText(error))
      }
    }, undefined, logger))

    add(registerEvent(ctx, 'api-session/status', (sessionId, running) => {
      try {
        status.setRunning(sessionId, running)
      } catch (error) {
        logger.warn('[小贴] 处理 api-session/status 失败：' + errorText(error))
      }
    }, undefined, logger))

    add(registerEvent(ctx, 'api-session/activity', (sessionId, time) => {
      try {
        status.touchActivity(sessionId, time)
      } catch (error) {
        logger.warn('[小贴] 处理 api-session/activity 失败：' + errorText(error))
      }
    }, undefined, logger))

    add(registerEvent(ctx, 'api-session/added', (summary) => {
      try {
        status.applySessionSummary(summary)
      } catch (error) {
        logger.warn('[小贴] 处理 api-session/added 失败：' + errorText(error))
      }
    }, undefined, logger))

    // 必须 prepend：否则排在内置的远程/页面应答者之后，根本收不到请求
    add(registerEvent(ctx, 'approval/request', (request, next) => approvals.handle(request, next), { prepend: true }, logger))
    // 模型提问（ask_user_question）同样先经过贴；多问题/贴离线时交还页面
    add(registerEvent(ctx, 'user-questions/request', (request, next) => questions.handle(request, next), { prepend: true }, logger))

    // 延时拉起悬浮贴（找不到脚本只 warn）
    launcher.schedule()

    logger.info('[小贴] 已就绪：桥 127.0.0.1:' + bridgeInstance.port +
      '，接管审批=' + (settings.takeoverApprovals ? '是' : '否') +
      '，自动拉起=' + (settings.spawnOverlay ? '是' : '否'))

    return () => {
      // 1) 取消尚未触发的拉起（已拉起的贴进程保留）
      try {
        launcher.cancel()
      } catch (error) {
        logger.warn('[小贴] 取消拉起失败：' + errorText(error))
      }
      // 2) 注销事件监听（Cordis 也会随 fiber 自动释放，这里显式兜底）
      for (const dispose of disposers.splice(0)) {
        try {
          dispose()
        } catch (error) {
          // fiber 可能已经开始卸载，忽略
        }
      }
      // 3) 未决审批 / 提问全部交还 DSH 页面
      try {
        approvals.dispose()
      } catch (error) {
        logger.warn('[小贴] 释放待办审批失败：' + errorText(error))
      }
      try {
        questions.dispose()
      } catch (error) {
        logger.warn('[小贴] 释放待办提问失败：' + errorText(error))
      }
      // 4) 关闭桥端口并删除 bridge.json
      return bridgeInstance.dispose()
    }
  }, EFFECT_LABEL)
}
