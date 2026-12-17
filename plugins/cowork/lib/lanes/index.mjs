/**
 * cowork/lib/lanes/index.mjs — 车道工厂、注册表与并发池
 * 负责：按类型创建车道、按配置装配两侧车道、并发探测可用性、并发执行池。
 * 设计原则：单侧失败不拖垮整体，错误以数据形式交给上层处理。
 */

import { SIDES } from '../types.mjs'
import { createOpenAILane } from './openai.mjs'
import { createMockLane } from './mock.mjs'
import { createCommandLane } from './command.mjs'
// 【弃用】tool 车道：本机 DSH 版本禁止插件 tools.execute 直接调用非 run_code 工具（PTC 限制），
// 真实会话里调用 promptbridge_ask 会报 unknown tool；Kimi 桌面版请改用 type='promptbridge'。
import { createToolLane } from './tool.mjs'
import { createHostLlmLane } from './host-llm.mjs'
import { createPromptbridgeLane } from './promptbridge.mjs'
import { createKimiControlLane } from './kimi-control.mjs'

const SUPPORTED_TYPES = ['openai', 'mock', 'command', 'kimi-control', 'promptbridge', 'tool', 'host-llm']

/** 内部：未知侧回落到通用标签。 */
function defaultSideLabel(side) {
  if (side === 'dsh') return 'DSH'
  if (side === 'kimi') return 'Kimi'
  return String(side || '车道')
}

/** 内部：确定注册表包含哪些侧（保持 dsh / kimi 在前）。 */
function sidesOf(config) {
  const configured = config && config.sides && typeof config.sides === 'object' ? Object.keys(config.sides) : []
  const ordered = []
  for (const side of SIDES) {
    if (configured.length === 0 || configured.indexOf(side) >= 0) ordered.push(side)
  }
  for (const side of configured) {
    if (ordered.indexOf(side) < 0) ordered.push(side)
  }
  return ordered
}

/** 内部：为某一侧构造离线 mock 定义（demo 模式与降级共用）。 */
function mockDefinition(side, config) {
  const sidesConf = config && config.sides && typeof config.sides === 'object' ? config.sides : {}
  const sideConf = sidesConf[side] && typeof sidesConf[side] === 'object' ? sidesConf[side] : {}
  const laneConf = sideConf.lane && typeof sideConf.lane === 'object' ? sideConf.lane : {}
  const label = String(sideConf.label || defaultSideLabel(side))
  const model = side === 'dsh' ? 'dsh-mock' : (side === 'kimi' ? 'kimi-mock' : 'mock-model')
  return {
    type: 'mock',
    id: side,
    label: label,
    model: model,
    persona: side,
  }
}

/**
 * 按类型创建单个车道。
 * @param {{type:string}} def 车道定义
 * @param {Object} [opts] 透传选项（configPath / cwd / env / apiKey 等）
 * @returns {Object} Lane
 */
export function createLane(def, opts) {
  if (!def || typeof def !== 'object') throw new Error('创建车道失败：缺少车道定义 def')
  const type = typeof def.type === 'string' ? def.type.trim().toLowerCase() : ''
  if (!type) throw new Error('创建车道失败：车道定义缺少 type（支持 ' + SUPPORTED_TYPES.join(' / ') + '）')
  const options = opts || {}
  if (type === 'openai') return createOpenAILane(def, options)
  if (type === 'mock') return createMockLane(def, options)
  if (type === 'command') return createCommandLane(def, options)
  if (type === 'kimi-control') return createKimiControlLane(def, options)
  if (type === 'promptbridge') return createPromptbridgeLane(def, options)
  // 弃用：PTC 限制下 tools.execute 调不动 promptbridge_ask，仅保留给旧配置兜底
  if (type === 'tool') return createToolLane(def, options)
  if (type === 'host-llm') return createHostLlmLane(def, options)
  throw new Error('未知车道类型「' + type + '」：仅支持 ' + SUPPORTED_TYPES.join(' / '))
}

/** 内部：构造一个如实不可用的车道（初始化失败时使用，绝不伪装成 mock 产出）。 */
function createUnavailableLane(def, reason) {
  const definition = def || {}
  const kind = String(definition.kind || definition.type || 'tool')
  const message = '车道初始化失败（' + kind + '）：' + (reason || '未知错误')
  const model = String(definition.model || definition.toolName || 'tool')
  return {
    id: String(definition.id || 'tool'),
    label: String(definition.label || definition.id || 'tool'),
    kind: kind,
    model: model,
    available: async function () {
      return { ok: false, detail: message, model: model }
    },
    complete: async function () {
      throw new Error(message)
    },
  }
}

/**
 * 按配置装配 DSH / Kimi 两侧车道。
 * @param {Object} config 已加载的配置对象
 * @param {{mode?:'auto'|'demo'|'mock', configPath?:string, cwd?:string, env?:Object, apiKey?:string, invokeTool?:Function, llm?:Object, log?:Function}} [opts]
 * @returns {{get:(side:string)=>Object, lanes:Map<string,Object>, availability:()=>Promise<Array<Object>>, sides:string[], mode:string, initNotes:Object}}
 */
export function createLaneRegistry(config, opts) {
  const options = opts || {}
  const rawMode = String(options.mode || 'auto').trim().toLowerCase()
  const mode = rawMode === 'demo' || rawMode === 'mock' ? 'demo' : 'auto'
  const sides = sidesOf(config)
  const lanes = new Map()
  const initNotes = {}

  for (const side of sides) {
    const mockDef = mockDefinition(side, config)
    // 注册表自身的 opts（含 invokeTool / llm / configPath）必须透传给每个车道
    const laneOptions = Object.assign({}, options, { side: side })
    if (mode === 'demo') {
      // demo / mock 模式强制走离线 mock（包括 tool / host-llm 车道），但标签仍显示 DSH / Kimi
      lanes.set(side, createMockLane(mockDef, laneOptions))
      continue
    }
    const sidesConf = config && config.sides && typeof config.sides === 'object' ? config.sides : {}
    const sideConf = sidesConf[side] && typeof sidesConf[side] === 'object' ? sidesConf[side] : {}
    const laneDef = sideConf.lane && typeof sideConf.lane === 'object' ? sideConf.lane : null
    if (!laneDef) {
      initNotes[side] = '配置缺少 sides.' + side + '.lane，已降级为离线 mock 车道'
      lanes.set(side, createMockLane(mockDef, laneOptions))
      continue
    }
    const merged = Object.assign({}, laneDef, {
      id: side,
      label: String(sideConf.label || laneDef.label || defaultSideLabel(side)),
    })
    const laneType = String(merged.type || '').trim().toLowerCase()
    try {
      lanes.set(side, createLane(merged, laneOptions))
    } catch (error) {
      const reason = error && error.message ? error.message : String(error)
      if (laneType === 'kimi-control' || laneType === 'promptbridge' || laneType === 'tool' || laneType === 'host-llm') {
        // 真实车道在 auto 模式下如实不可用：绝不降级成 mock 假产出
        initNotes[side] = '车道初始化失败，保持如实不可用：' + reason
        lanes.set(side, createUnavailableLane(merged, reason))
      } else {
        initNotes[side] = '车道初始化失败，已降级为离线 mock：' + reason
        lanes.set(side, createMockLane(mockDef, laneOptions))
      }
    }
  }

  /** 取某一侧车道；未知侧给出中文错误。 */
  function get(side) {
    const key = String(side == null ? '' : side)
    const lane = lanes.get(key)
    if (!lane) {
      throw new Error('未知车道侧「' + key + '」：可用车道为 ' + Array.from(lanes.keys()).join(' / '))
    }
    return lane
  }

  /** 并发探测两侧可用性；任何失败都收敛为 ok:false，不抛出。 */
  async function availability() {
    const entries = Array.from(lanes.entries())
    return Promise.all(entries.map(async function (entry) {
      const side = entry[0]
      const lane = entry[1]
      try {
        const result = await lane.available()
        const ok = Boolean(result && result.ok)
        let detail = result && result.detail != null ? String(result.detail) : (ok ? '可用' : '不可用')
        if (initNotes[side]) detail = detail + '；' + initNotes[side]
        return {
          side: side,
          id: lane.id,
          label: lane.label,
          model: lane.model,
          ok: ok,
          detail: detail,
        }
      } catch (error) {
        return {
          side: side,
          id: lane && lane.id ? lane.id : side,
          label: lane && lane.label ? lane.label : side,
          model: lane && lane.model ? lane.model : '',
          ok: false,
          detail: '可用性探测失败：' + (error && error.message ? error.message : String(error)),
        }
      }
    }))
  }

  return {
    get: get,
    lanes: lanes,
    availability: availability,
    sides: sides,
    mode: mode,
    initNotes: initNotes,
  }
}

/**
 * 并发池：并发执行 worker，结果顺序与输入一致。
 * 单个 worker 抛错不影响其它项，错误作为该项结果返回 { __error }。
 * @param {Array} items 输入数组
 * @param {number} limit 并发上限（<=0 时按 1 处理）
 * @param {(item:any, index:number)=>Promise<any>} worker 执行函数
 * @returns {Promise<Array<any>>}
 */
export async function runPool(items, limit, worker) {
  if (typeof worker !== 'function') throw new Error('runPool 需要一个 worker 函数')
  const list = Array.isArray(items) ? items : []
  if (list.length === 0) return []
  const parsedLimit = Math.floor(Number(limit))
  const concurrency = Math.max(1, Math.min(Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 1, list.length))
  const results = new Array(list.length)
  let nextIndex = 0

  async function runOne() {
    while (true) {
      const index = nextIndex
      nextIndex += 1
      if (index >= list.length) return
      try {
        results[index] = await worker(list[index], index)
      } catch (error) {
        results[index] = {
          __error: error && error.message ? error.message : String(error),
          index: index,
        }
      }
    }
  }

  const runners = []
  for (let i = 0; i < concurrency; i += 1) runners.push(runOne())
  await Promise.all(runners)
  return results
}
