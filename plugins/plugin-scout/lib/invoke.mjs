/**
 * plugin-scout 工具调用适配层（W3）。
 *
 * 职责：
 *  - 从运行时 tools 服务读取工具定义列表（definitions）并按名称/前缀过滤；
 *  - 把模型（或用户）给的「近似工具名」解析成真实工具名（精确优先，其次唯一后缀）；
 *  - 通过 tools.execute 执行一次工具调用，并把 DSH 的结果形状适配成可渲染文本。
 *
 * 约定：预期失败一律返回 { ok:false, error:{code,message}, available? }，不 throw；
 *       只有调用方传了类型错误（如 options 不是对象）才 throw TypeError。
 */

const DEFAULT_LIMIT = 50
const DEFAULT_TIMEOUT_MS = 120_000

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/** 安全取字符串（数字/布尔转字符串，其余返回 ''）。 */
function textOf(value) {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'boolean') return String(value)
  return ''
}

/** 取错误消息文本。 */
function messageOf(error) {
  return textOf(error?.message) || textOf(error) || '未知错误'
}

/** 字符串数组去重，保序。 */
function stringList(value) {
  if (!Array.isArray(value)) return []
  const result = []
  const seen = new Set()
  for (const item of value) {
    const text = textOf(item)
    if (text === '' || seen.has(text)) continue
    seen.add(text)
    result.push(text)
  }
  return result
}

/**
 * 同步读取 tools.definitions(agent)。
 * @returns {{ok:true, definitions:object[]}|{ok:false, error:{code:string,message:string}}}
 */
function readDefinitionsSync(tools, agent) {
  if (!tools || typeof tools.definitions !== 'function') {
    return { ok: false, error: { code: 'tools-unavailable', message: '当前运行时没有可用的 tools.definitions 服务' } }
  }
  let definitions
  try {
    definitions = tools.definitions(agent)
  } catch (error) {
    return { ok: false, error: { code: 'tools-unavailable', message: `读取工具列表失败：${messageOf(error)}` } }
  }
  if (!Array.isArray(definitions)) {
    return { ok: false, error: { code: 'tools-unavailable', message: 'tools.definitions(agent) 未返回数组' } }
  }
  return { ok: true, definitions }
}

/** 异步版本（invokeTool 里兼容 definitions 返回 Promise 的实现）。 */
async function readDefinitions(tools, agent) {
  const result = readDefinitionsSync(tools, agent)
  if (!result.ok) return result
  let definitions = result.definitions
  try {
    if (definitions && typeof definitions.then === 'function') definitions = await definitions
  } catch (error) {
    return { ok: false, error: { code: 'tools-unavailable', message: `读取工具列表失败：${messageOf(error)}` } }
  }
  if (!Array.isArray(definitions)) {
    return { ok: false, error: { code: 'tools-unavailable', message: 'tools.definitions(agent) 未返回数组' } }
  }
  return { ok: true, definitions }
}

/** 把工具定义归一化成 [{name,description,parameters}]，过滤无效条目。 */
function normalizeDefinitions(definitions) {
  const result = []
  const seen = new Set()
  for (const definition of definitions) {
    if (!isObject(definition)) continue
    const name = textOf(definition.name)
    if (name === '' || seen.has(name)) continue
    seen.add(name)
    result.push({
      name,
      description: typeof definition.description === 'string' ? definition.description : '',
      // parameters 原样带出（不做 schema 归一化）。
      parameters: definition.parameters ?? null,
    })
  }
  return result
}

/** 按 options 过滤并截断工具列表。 */
function filterTools(toolList, options = {}) {
  const names = stringList(options.names)
  const prefixes = stringList(options.prefixes)
  let list = toolList
  if (names.length > 0) {
    // 按调用方给出的顺序输出，便于 UI/提示稳定。
    const byName = new Map(list.map((tool) => [tool.name, tool]))
    list = names.map((name) => byName.get(name)).filter(Boolean)
  }
  if (prefixes.length > 0) list = list.filter((tool) => prefixes.some((prefix) => tool.name.startsWith(prefix)))
  const total = list.length
  const rawLimit = Number(options.limit)
  const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.trunc(rawLimit))) : DEFAULT_LIMIT
  return { tools: list.slice(0, limit), total }
}

/**
 * 解析工具名：精确优先（含大小写不敏感），否则唯一后缀匹配。
 * @param {string} requested
 * @param {string[]} availableNames
 * @returns {string|null}
 */
export function resolveToolName(requested, availableNames) {
  const wanted = textOf(requested)
  const names = stringList(availableNames)
  if (wanted === '' || names.length === 0) return null

  // 1) 精确匹配（先后区分大小写，再忽略大小写）。
  if (names.includes(wanted)) return wanted
  const lowerWanted = wanted.toLowerCase()
  const exactInsensitive = names.filter((name) => name.toLowerCase() === lowerWanted)
  if (exactInsensitive.length === 1) return exactInsensitive[0]

  // 2) 唯一后缀匹配：requested 是某个可用工具名的后缀。
  const suffixMatches = names.filter((name) => name.endsWith(wanted))
  if (suffixMatches.length === 1) return suffixMatches[0]
  if (suffixMatches.length > 1) return null

  const suffixInsensitive = names.filter((name) => name.toLowerCase().endsWith(lowerWanted))
  if (suffixInsensitive.length === 1) return suffixInsensitive[0]

  // 多个候选时视为歧义，返回 null，让调用方展示 available 列表。
  return null
}

/**
 * 列出当前会话可见的工具。
 * @param {{tools:object, agent:any}} api
 * @param {{names?:string[], prefixes?:string[], limit?:number}} [options]
 * @returns {{ok:true, tools:object[], total:number}|{ok:false, error:{code:string,message:string}}}
 */
export function listAvailableTools(api, options = {}) {
  if (!isObject(api)) throw new TypeError('listAvailableTools({ tools, agent }) 需要对象参数')
  const opts = isObject(options) ? options : {}
  const read = readDefinitionsSync(api.tools, api.agent)
  if (!read.ok) return read
  const available = normalizeDefinitions(read.definitions)
  const filtered = filterTools(available, opts)
  return { ok: true, tools: filtered.tools, total: filtered.total }
}

/**
 * 调用一个工具。
 *
 * 返回的 ok:true 表示「调用协议成功」；若工具自己报告失败（result.isError===true），
 * 仍然返回 ok:true 且 isError:true，让渲染层展示工具返回的错误文本。
 * 只有协议层问题（未知工具、无结果、超时、执行异常、result.error）才是 ok:false。
 *
 * @param {{tools:object, agent:any, signal?:AbortSignal, callId?:string, name:string,
 *          arguments?:object, timeoutMs?:number}} api
 * @returns {Promise<object>}
 */
export async function invokeTool(api) {
  if (!isObject(api)) throw new TypeError('invokeTool({ tools, agent, name, ... }) 需要对象参数')
  const { tools, agent, signal, callId, name, timeoutMs } = api
  const args = api.arguments

  // 1) 读取定义并解析真实工具名。
  const read = await readDefinitions(tools, agent)
  if (!read.ok) return read
  const available = normalizeDefinitions(read.definitions).map((tool) => tool.name)
  const resolved = resolveToolName(name, available)
  if (resolved === null) {
    return {
      ok: false,
      error: {
        code: 'unknown-tool',
        message: `未找到工具「${textOf(name) || '未命名'}」；可先查看可见工具列表，或先安装对应插件。`,
      },
      available: available.slice(0, 50),
    }
  }

  if (!tools || typeof tools.execute !== 'function') {
    return { ok: false, error: { code: 'tools-unavailable', message: '当前运行时没有可用的 tools.execute 服务' }, available }
  }

  // 2) 参数序列化（循环引用等在这里拦截，避免 execute 内部报错不清晰）。
  let argsText
  try {
    argsText = JSON.stringify(args ?? {})
  } catch (error) {
    return {
      ok: false,
      error: { code: 'invalid-arguments', message: `工具参数无法序列化为 JSON：${messageOf(error)}` },
      available,
    }
  }
  if (typeof argsText !== 'string') argsText = '{}'

  // 3) 组合超时信号：外部 signal（可取消） + 超时。
  const rawTimeout = Number(timeoutMs)
  const timeout = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.trunc(rawTimeout) : DEFAULT_TIMEOUT_MS
  let timeoutSignal = null
  try {
    if (typeof AbortSignal.timeout === 'function') timeoutSignal = AbortSignal.timeout(timeout)
  } catch {
    timeoutSignal = null
  }
  let combined = timeoutSignal
  if (signal && typeof AbortSignal.any === 'function' && timeoutSignal) {
    try {
      combined = AbortSignal.any([signal, timeoutSignal])
    } catch {
      combined = timeoutSignal
    }
  } else if (signal && !timeoutSignal) {
    combined = signal
  }

  const call = {
    id: textOf(callId) || 'scout-1',
    name: resolved,
    arguments: argsText,
  }

  // 4) 执行。
  let response
  try {
    response = await tools.execute({ calls: [call], signal: combined, agent })
  } catch (error) {
    const aborted =
      combined?.aborted === true ||
      timeoutSignal?.aborted === true ||
      signal?.aborted === true ||
      error?.name === 'AbortError' ||
      error?.name === 'TimeoutError' ||
      textOf(error?.code) === 'ABORT_ERR'
    if (aborted) {
      const timedOut = timeoutSignal?.aborted === true || error?.name === 'TimeoutError'
      const message = timedOut ? `工具调用超时（${timeout}ms）` : '工具调用被取消（abort）'
      return { ok: false, error: { code: 'timeout', message }, available }
    }
    return { ok: false, error: { code: 'invoke-failed', message: messageOf(error) }, available }
  }

  // 5) 适配 results[0].result。
  const results = Array.isArray(response?.results) ? response.results : []
  const rawResult = results.length > 0 ? results[0]?.result : undefined
  if (rawResult === undefined || rawResult === null) {
    return { ok: false, error: { code: 'no-result', message: '工具执行未返回结果' }, available }
  }

  const content = extractContent(rawResult)
  const text = content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
  const resultError = isObject(rawResult) ? rawResult.error : undefined
  if (resultError) {
    const message =
      typeof resultError === 'string'
        ? resultError
        : textOf(resultError.message) || text || '工具返回错误'
    return { ok: false, error: { code: 'tool-error', message }, available }
  }

  return {
    ok: true,
    text,
    content,
    isError: isObject(rawResult) ? rawResult.isError === true : false,
    tool: resolved,
  }
}

/** 从工具结果里提取 content 数组。 */
function extractContent(rawResult) {
  if (typeof rawResult === 'string') return [{ type: 'text', text: rawResult }]
  if (!isObject(rawResult)) return []
  if (Array.isArray(rawResult.content)) return rawResult.content
  if (typeof rawResult.content === 'string') return [{ type: 'text', text: rawResult.content }]
  return []
}
