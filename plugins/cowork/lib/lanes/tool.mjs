/**
 * cowork/lib/lanes/tool.mjs — 工具车道
 * 通过 DSH 会话内的工具（如 promptbridge_ask）驱动桌面 AI（Kimi 桌面版），
 * 让用户真的看到目标窗口被打开 / 聚焦，而不是只拿到一段 API 文本。
 *
 * 约束：工具车道只在 DSH 会话内可用（需要注入 invokeTool）；在纯 Node 进程里运行时
 *       available() 会如实返回不可用，complete() 会抛出中文错误，由上层降级处理。
 */

const DEFAULT_TIMEOUT_MS = 420000

/** 内部：数字哨兵行（纯数字，OCR 几乎不会识别错），用于切片与去噪。 */
function makeSentinel() {
  const stamp = String(Date.now() % 100000).padStart(5, '0')
  const salt = String(Math.floor(Math.random() * 10000)).padStart(4, '0')
  return '[[' + stamp + '-' + salt + ']]'
}

/** 内部：宿主工具常把结果包成 JSON 文本（如 {"target_id":...,"reply":"..."}），这里先解包。 */
function unwrapToolPayload(text) {
  const body = String(text == null ? '' : text).trim()
  if (!body.startsWith('{') || !body.endsWith('}')) return body
  try {
    const obj = JSON.parse(body)
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      for (const key of ['reply', 'text', 'content', 'message', 'output', 'result']) {
        const value = obj[key]
        if (typeof value === 'string' && value.trim()) return value
      }
    }
  } catch {
    /* 不是 JSON：按原文处理 */
  }
  return body
}

/** 内部：桌面端 OCR 常见的界面噪声行（状态条、光标、输入区残留）。 */
const NOISE_PATTERNS = [
  /^\[\[\d{5,}-\d{1,}\]\]$/,
  /^工作了?\s*\d+\s*秒?\s*>?$/,
  /^工作\s*了\s*\d+\s*秒/,
  /^℃?0?以$/,
  /^0$/,
  /^[\s\-—_=·•]+$/,
]

/** 内部：归一化比较（去空白 + 小写），用于剔除被回显的提示词行。 */
function normLine(line) {
  return String(line || '').replace(/\s+/g, '').toLowerCase()
}

/**
 * 内部：清理桌面端读回的文本。
 * 去掉哨兵行、被回显/截断的提示词行、OCR 噪声行与首尾空白；行内去重保持原顺序。
 */
function cleanReply(text, promptLines, sentinel) {
  const prompts = (promptLines || []).map(normLine).filter(Boolean)
  const promptSet = new Set(prompts)
  const sentinelDigits = String(sentinel || '').replace(/\D/g, '')
  const isEcho = (line) => {
    if (!line) return false
    if (promptSet.has(line)) return true
    if (line.length < 6) return false
    // OCR 常把中文提示词截断/读错：一行是某条提示词的前缀也按回显处理
    return prompts.some((prompt) => prompt.startsWith(line) || line.startsWith(prompt))
  }
  const seen = new Set()
  const out = []
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '')
    const trimmed = line.trim()
    if (!trimmed) {
      if (out.length && out[out.length - 1] !== '') out.push('')
      continue
    }
    if (NOISE_PATTERNS.some((re) => re.test(trimmed))) continue
    if (sentinelDigits) {
      const digits = trimmed.replace(/\D/g, '')
      if (digits && digits === sentinelDigits) continue
    }
    const key = normLine(trimmed)
    if (isEcho(key)) continue
    if (seen.has(key)) continue
    seen.add(key)
    out.push(line.trim())
  }
  while (out.length && out[0] === '') out.shift()
  while (out.length && out[out.length - 1] === '') out.pop()
  return out.join('\n')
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

/** 内部：把失败原因包装成统一的中文错误，并对「未找到窗口」追加启动提示。 */
function buildCallError(reason) {
  const text = String(reason == null ? '' : reason).trim() || '未知错误'
  let message = 'Kimi 桌面版调用失败：' + text
  if (text.indexOf('未找到窗口') >= 0) message = message + '；请先启动 Kimi 客户端'
  return message
}

/**
 * 创建工具车道。
 * @param {{id?:string,label?:string,model?:string,toolName?:string,args?:Object,argName?:string,timeoutMs?:number}} def
 * @param {{invokeTool?:(toolName:string, args:Object, opts:{timeoutMs:number}) => Promise<{ok:boolean,text?:string,error?:string}>, log?:Function}} [opts]
 * @returns {Object} Lane
 */
export function createToolLane(def, opts) {
  const definition = def || {}
  const options = opts || {}
  const id = String(definition.id || 'tool')
  const label = String(definition.label || id)
  const toolName = typeof definition.toolName === 'string' ? definition.toolName.trim() : ''
  const model = String(definition.model || toolName || 'tool')
  const timeoutMs = positiveInteger(definition.timeoutMs, DEFAULT_TIMEOUT_MS)
  const invokeTool = typeof options.invokeTool === 'function' ? options.invokeTool : null

  /** 内部：按 def.args / def.argName 组装工具参数。 */
  function buildArgs(prompt, system) {
    const source = definition.args && typeof definition.args === 'object' && !Array.isArray(definition.args)
      ? definition.args
      : {}
    const args = Object.assign({}, source)
    if (definition.argName) {
      args[definition.argName] = prompt
      return args
    }
    for (const key of Object.keys(args)) {
      const value = args[key]
      if (typeof value !== 'string') continue
      args[key] = value.split('{{prompt}}').join(prompt).split('{{system}}').join(system)
    }
    return args
  }

  /** 可用性：没有工具调用器时如实返回不可用（不抛出）。 */
  async function available() {
    if (!invokeTool) {
      return { ok: false, detail: '缺少 DSH 工具调用器（只在插件/会话内可用）', model: model }
    }
    if (!toolName) {
      return { ok: false, detail: '工具车道缺少 toolName 配置', model: model }
    }
    return {
      ok: true,
      detail: '桌面版车道：通过工具 ' + toolName + ' 驱动，会打开/聚焦目标窗口',
      model: model,
    }
  }

  /** 通过工具调用驱动桌面 AI；失败抛出中文错误，由引擎记为该侧失败。 */
  async function complete(request) {
    const req = request || {}
    if (!invokeTool) throw new Error('工具车道只在 DSH 会话内可用：缺少工具调用器')
    if (!toolName) throw new Error('工具车道缺少 toolName 配置，无法调用桌面版')
    if (req.signal && req.signal.aborted) throw new Error('工具车道调用已取消')
    const system = typeof req.system === 'string' ? req.system : ''
    const prompt = String(req.prompt == null ? '' : req.prompt)
    // 加一行纯数字哨兵：桌面端 OCR 会读回整段聊天，靠哨兵切片才能拿到本轮回答。
    const sentinel = makeSentinel()
    const wirePrompt = sentinel + '\n' + prompt + '\n（正文回答即可，不要复述上面这行方括号编号。）'
    const args = buildArgs(wirePrompt, system)
    const startedAt = Date.now()
    let result
    try {
      result = await invokeTool(toolName, args, { timeoutMs: timeoutMs })
    } catch (error) {
      throw new Error(buildCallError(errorText(error)))
    }
    const latencyMs = Date.now() - startedAt
    if (!result || result.ok !== true) {
      const reason = result && result.error != null ? String(result.error) : '工具调用没有返回结果'
      throw new Error(buildCallError(reason))
    }
    const raw = unwrapToolPayload(
      typeof result.text === 'string' ? result.text : String(result.text == null ? '' : result.text),
    )
    // 先在哨兵处切片：只保留哨兵之后的内容，OCR 读到的历史对话一律丢弃。
    const sentinelDigits = sentinel.replace(/\D/g, '')
    const lines = raw.split(/\r?\n/)
    let cutAt = -1
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const digits = lines[i].replace(/\D/g, '')
      if (digits && digits === sentinelDigits) {
        cutAt = i
        break
      }
    }
    const body = cutAt >= 0 ? lines.slice(cutAt + 1).join('\n') : raw
    const cleaned = cleanReply(body, prompt.split(/\r?\n/), sentinel)
    if (!cleaned.trim()) {
      throw new Error(buildCallError('桌面端返回的是界面噪声或空文本（未读到有效回答）'))
    }
    if (cleaned.trim().length < 4) {
      throw new Error(buildCallError('桌面端回答过短，疑似只读到窗口残留：' + cleaned.trim()))
    }
    return {
      text: cleaned,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      model: model,
      latencyMs: latencyMs,
    }
  }

  return {
    id: id,
    label: label,
    kind: 'tool',
    model: model,
    available: available,
    complete: complete,
  }
}
