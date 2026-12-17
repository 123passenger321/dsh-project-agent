/**
 * cowork/lib/lanes/host-llm.mjs — 宿主 LLM 车道
 * 用 DSH 自己的账号模型作为一侧模型（零 API Key），由宿主注入 ctx.llm 服务。
 *
 * 约束：只在 DSH 会话内可用；纯 Node 进程里 available() 会如实返回不可用，
 *       complete() 抛中文错误，由引擎记为该侧失败并降级处理。
 */

import { cleanModelText } from '../text-clean.mjs'

const DEFAULT_PROVIDER = 'deepseek-account'
const DEFAULT_MODEL = 'deepseek-flash'
const REASONING_KIND_RE = /^(?:reasoning|thinking|analysis|reasoning-delta|thinking-delta|analysis-delta)$/i

/** 内部：错误对象转可读文案。 */
function errorText(error) {
  if (!error) return '未知错误'
  if (error.message) return String(error.message)
  return String(error)
}

/** 内部：判断分片是否为结束标记。 */
function isFinishChunk(chunk) {
  return Boolean(chunk) && (chunk.kind === 'finish' || chunk.type === 'finish')
}

/** 内部：判断分片是否为错误标记。 */
function isErrorChunk(chunk) {
  return Boolean(chunk) && (chunk.kind === 'error' || chunk.type === 'error')
}

/** 内部：从错误分片中拼出可读错误文本（含 code）。 */
function errorTextOfChunk(chunk) {
  const failure = chunk && chunk.failure && typeof chunk.failure === 'object' ? chunk.failure : null
  let message = ''
  if (failure && failure.message) message = String(failure.message)
  else if (typeof chunk.message === 'string' && chunk.message) message = chunk.message
  else if (chunk.error) {
    const error = chunk.error
    if (typeof error === 'string') message = error
    else if (error && error.message) message = String(error.message)
    else message = String(error)
  }
  if (!message) message = '模型调用失败'
  let code = chunk.code
  if (code == null && failure) code = failure.code
  if (code == null && chunk.error && typeof chunk.error === 'object') code = chunk.error.code
  return code ? message + '（code: ' + String(code) + '）' : message
}

function isReasoningBlock(block) {
  if (!block || typeof block !== 'object') return false
  return REASONING_KIND_RE.test(String(block.kind || block.type || ''))
}

/**
 * 内部：从任意形态的分片中容错提取文本；显式思考分片不进入用户正文。
 * 候选顺序：字符串 chunk → chunk.text → chunk.delta → chunk.textDelta →
 *           chunk.content（数组内各 block.text / 字符串）→ chunk.block.text → chunk.value.text。
 */
function extractText(chunk) {
  if (chunk == null) return ''
  if (typeof chunk === 'string') return chunk
  if (typeof chunk !== 'object' || isReasoningBlock(chunk)) return ''
  if (typeof chunk.text === 'string') return chunk.text
  if (typeof chunk.delta === 'string') return chunk.delta
  if (typeof chunk.textDelta === 'string') return chunk.textDelta
  if (typeof chunk.content === 'string') return chunk.content
  if (Array.isArray(chunk.content)) {
    let merged = ''
    for (const block of chunk.content) {
      if (isReasoningBlock(block)) continue
      if (typeof block === 'string') merged += block
      else if (block && typeof block.text === 'string') merged += block.text
    }
    if (merged) return merged
  }
  if (chunk.block && !isReasoningBlock(chunk.block) && typeof chunk.block.text === 'string') return chunk.block.text
  if (chunk.value && !isReasoningBlock(chunk.value) && typeof chunk.value.text === 'string') return chunk.value.text
  return ''
}

/**
 * 创建宿主 LLM 车道。
 * @param {{id?:string,label?:string,provider?:string,model?:string,timeoutMs?:number,temperature?:number,maxTokens?:number}} def
 * @param {{llm?:{stream?:Function}, log?:Function}} [opts]
 * @returns {Object} Lane
 */
export function createHostLlmLane(def, opts) {
  const definition = def || {}
  const options = opts || {}
  const id = String(definition.id || 'host-llm')
  const label = String(definition.label || id)
  const provider = String(definition.provider || DEFAULT_PROVIDER)
  const model = String(definition.model || DEFAULT_MODEL)
  const llm = options.llm && typeof options.llm === 'object' ? options.llm : null

  /** 可用性：没有宿主 llm 服务时如实返回不可用（不抛出）。 */
  async function available() {
    if (!llm) {
      return { ok: false, detail: '缺少宿主 llm 服务（只在 DSH 会话内可用）', model: model }
    }
    if (typeof llm.stream !== 'function') {
      return { ok: false, detail: '宿主 llm 服务缺少 stream 方法', model: model }
    }
    return {
      ok: true,
      detail: '宿主账号模型：' + provider + '/' + model + '（无需 API Key）',
      model: model,
    }
  }

  /** 调用宿主 llm.stream，收集文本并归一化为 LaneReply。 */
  async function complete(request) {
    const req = request || {}
    if (!llm) throw new Error('宿主模型车道只在 DSH 会话内可用：缺少 llm 服务')
    if (typeof llm.stream !== 'function') throw new Error('宿主模型车道不可用：llm 服务缺少 stream 方法')
    const system = typeof req.system === 'string' ? req.system : ''
    const prompt = String(req.prompt == null ? '' : req.prompt)
    const contentText = system ? system + '\n\n' + prompt : prompt
    const streamOptions = {
      provider: provider,
      model: model,
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: contentText }],
        },
      ],
      signal: req.signal,
    }
    if (definition.temperature !== undefined && definition.temperature !== null) {
      const temperature = Number(definition.temperature)
      if (Number.isFinite(temperature)) streamOptions.temperature = temperature
    }
    if (definition.maxTokens !== undefined && definition.maxTokens !== null) {
      const maxTokens = Number(definition.maxTokens)
      if (Number.isFinite(maxTokens) && maxTokens > 0) streamOptions.maxTokens = Math.floor(maxTokens)
    }
    const startedAt = Date.now()
    let text = ''
    try {
      for await (const chunk of llm.stream(streamOptions)) {
        if (isErrorChunk(chunk)) throw new Error('宿主模型调用失败：' + errorTextOfChunk(chunk))
        if (isFinishChunk(chunk)) break
        text += extractText(chunk)
      }
    } catch (error) {
      const message = errorText(error)
      if (message.indexOf('宿主模型') === 0) throw error
      throw new Error('宿主模型调用失败：' + message)
    }
    const latencyMs = Date.now() - startedAt
    const cleaned = cleanModelText(text)
    if (!cleaned) {
      throw new Error('宿主模型没有返回可用的正文内容（provider/model 或账号登录可能有问题）')
    }
    return {
      text: cleaned,
      rawText: cleaned === text.trim() ? '' : text,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      model: model,
      latencyMs: latencyMs,
    }
  }

  return {
    id: id,
    label: label,
    kind: 'host-llm',
    model: model,
    available: available,
    complete: complete,
  }
}
