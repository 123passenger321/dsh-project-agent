/**
 * cowork/lib/lanes/openai.mjs — OpenAI 兼容车道
 * 适配 DeepSeek / Moonshot 等兼容 /chat/completions 的服务。
 * 安全约定：所有错误信息一律脱敏，绝不回显 API Key。
 */

import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { postJSON } from '../http.mjs'
import { charCount, tail } from '../types.mjs'

const DEFAULT_TIMEOUT_MS = 180000
const DEFAULT_RETRIES = 1
const MODELS_TIMEOUT_MS = 3000
const CHAT_PATH = '/chat/completions'
const MODELS_PATH = '/models'

/** 内部：正整数归一化。 */
function positiveInteger(value, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.floor(n)
}

/** 内部：非负整数归一化（重试次数允许 0）。 */
function nonNegativeInteger(value, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return fallback
  return Math.floor(n)
}

/** 内部：截掉 URL 末尾斜杠，并兼容用户直接填写完整 chat 地址的情况。 */
function normalizeBaseUrl(raw) {
  let text = String(raw == null ? '' : raw).trim()
  while (text.length > 1 && text.charAt(text.length - 1) === '/') text = text.slice(0, -1)
  if (text.endsWith(CHAT_PATH)) text = text.slice(0, -CHAT_PATH.length)
  while (text.length > 1 && text.charAt(text.length - 1) === '/') text = text.slice(0, -1)
  return text
}

/** 内部：读取配置中的环境变量名。 */
function envNameOf(def) {
  return def && typeof def.apiKeyEnv === 'string' ? def.apiKeyEnv.trim() : ''
}

/** 内部：读取 apiKeyFile（相对路径基于配置文件目录，其次当前工作目录）。 */
function readKeyFile(filePath, options) {
  const raw = String(filePath == null ? '' : filePath).trim()
  if (!raw) return ''
  try {
    let absolute = raw
    if (!isAbsolute(raw)) {
      const baseDir = options && options.configPath
        ? dirname(resolve(String(options.configPath)))
        : process.cwd()
      absolute = resolve(baseDir, raw)
    }
    return String(readFileSync(absolute, 'utf8')).trim()
  } catch (error) {
    return ''
  }
}

/** 内部：按优先级解析 Key：opts.apiKey > def.apiKey > 环境变量 > apiKeyFile。 */
function resolveApiKey(def, options) {
  const definition = def || {}
  const opts = options || {}
  if (opts.apiKey) {
    const fromOpts = String(opts.apiKey).trim()
    if (fromOpts) return fromOpts
  }
  if (definition.apiKey) {
    const fromDef = String(definition.apiKey).trim()
    if (fromDef) return fromDef
  }
  const envName = envNameOf(definition)
  if (envName && process.env && process.env[envName]) {
    const fromEnv = String(process.env[envName]).trim()
    if (fromEnv) return fromEnv
  }
  if (definition.apiKeyFile) return readKeyFile(definition.apiKeyFile, opts)
  return ''
}

/** 内部：脱敏（把出现的 Key 替换成 ***）。 */
function redact(text, secret) {
  const raw = String(text == null ? '' : text)
  if (!secret) return raw
  return raw.split(secret).join('***')
}

/** 内部：错误对象转可读文案。 */
function errorText(error) {
  if (!error) return '未知错误'
  if (error.message) return String(error.message)
  return String(error)
}

/** 内部：缺少 Key 时的提示（available 用，不发任何请求）。 */
function missingKeyDetail(def) {
  const envName = envNameOf(def)
  if (envName) return '缺少环境变量 ' + envName
  return '缺少 API Key（可设置环境变量，或在配置中提供 apiKey / apiKeyFile）'
}

/** 内部：缺少 Key 时 complete 抛出的中文错误。 */
function missingKeyError(def, label) {
  const envName = envNameOf(def)
  const envHint = envName ? '请设置环境变量 ' + envName + '，' : ''
  return '车道「' + label + '」缺少 API Key：' + envHint + '或在配置中提供 apiKey / apiKeyFile'
}

/** 内部：token 粗略估算（接口未返回 usage 时兜底）。 */
function estimateTokens(chars) {
  return Math.max(1, Math.round(Number(chars) / 1.6))
}

/** 内部：把接口返回的 usage 归一化为 Usage。 */
function normalizeUsage(rawUsage, system, prompt, text) {
  const source = rawUsage && typeof rawUsage === 'object' ? rawUsage : {}
  let promptTokens = Number(source.prompt_tokens)
  let completionTokens = Number(source.completion_tokens)
  let totalTokens = Number(source.total_tokens)
  if (!Number.isFinite(promptTokens) || promptTokens < 0) {
    promptTokens = estimateTokens(charCount(system) + charCount(prompt))
  }
  if (!Number.isFinite(completionTokens) || completionTokens < 0) {
    completionTokens = estimateTokens(charCount(text))
  }
  if (!Number.isFinite(totalTokens) || totalTokens <= 0) {
    totalTokens = promptTokens + completionTokens
  }
  return {
    promptTokens: Math.round(promptTokens),
    completionTokens: Math.round(completionTokens),
    totalTokens: Math.round(totalTokens),
  }
}

/** 内部：GET {baseUrl}/models 探测，3 秒超时，只返回状态码。 */
async function probeModels(modelsUrl, key, timeoutMs) {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(function () {
    timedOut = true
    try { controller.abort() } catch (error) { /* 忽略 */ }
  }, timeoutMs)
  const startedAt = Date.now()
  try {
    const response = await fetch(modelsUrl, {
      method: 'GET',
      headers: {
        authorization: 'Bearer ' + key,
        accept: 'application/json',
      },
      signal: controller.signal,
    })
    try { await response.text() } catch (error) { /* 丢弃响应体即可 */ }
    return { status: response.status }
  } catch (error) {
    const elapsedMs = Date.now() - startedAt
    const reason = timedOut
      ? '请求超时（' + elapsedMs + 'ms）'
      : (error && error.message ? error.message : String(error))
    throw new Error('无法连接 ' + modelsUrl + '：' + reason)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 创建 OpenAI 兼容车道。
 * @param {{id?:string,label?:string,baseUrl?:string,model?:string,apiKeyEnv?:string,apiKey?:string,apiKeyFile?:string,temperature?:number,maxTokens?:number,timeoutMs?:number,retries?:number}} def
 * @param {{apiKey?:string, configPath?:string, cwd?:string}} [opts]
 * @returns {Object} Lane
 */
export function createOpenAILane(def, opts) {
  const definition = def || {}
  const options = opts || {}
  const id = String(definition.id || 'openai')
  const label = String(definition.label || id)
  const model = String(definition.model || '')
  const baseUrl = normalizeBaseUrl(definition.baseUrl)
  const timeoutMs = positiveInteger(definition.timeoutMs, positiveInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS))
  const retries = nonNegativeInteger(definition.retries, nonNegativeInteger(options.retries, DEFAULT_RETRIES))

  /** 可用性探测：无 Key 直接返回，不发请求；任何异常都收敛为 ok:false。 */
  async function available() {
    const key = resolveApiKey(definition, options)
    if (!key) return { ok: false, detail: missingKeyDetail(definition), model: model }
    if (!baseUrl) return { ok: false, detail: '未配置 baseUrl，无法探测接口', model: model }
    try {
      const result = await probeModels(baseUrl + MODELS_PATH, key, MODELS_TIMEOUT_MS)
      if (result.status === 200) {
        return { ok: true, detail: label + ' · ' + (model || '默认模型') + ' 接口可用', model: model }
      }
      if (result.status === 401 || result.status === 403) {
        return { ok: false, detail: 'API Key 无效或无权访问（HTTP ' + result.status + '）', model: model }
      }
      return { ok: false, detail: '接口返回 HTTP ' + result.status + '，请检查 baseUrl 与模型配置', model: model }
    } catch (error) {
      return { ok: false, detail: redact(errorText(error), key), model: model }
    }
  }

  /** 发起一次非流式补全。缺 Key / 接口异常时抛出中文错误，由上层降级。 */
  async function complete(request) {
    const req = request || {}
    const startedAt = Date.now()
    const key = resolveApiKey(definition, options)
    if (!key) throw new Error(missingKeyError(definition, label))
    if (!baseUrl) throw new Error('车道「' + label + '」未配置 baseUrl，无法发起请求')

    const system = typeof req.system === 'string' ? req.system : ''
    const prompt = String(req.prompt == null ? '' : req.prompt)
    const body = {
      model: model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: prompt },
      ],
      stream: false,
    }
    const maxTokens = positiveInteger(req.maxTokens, positiveInteger(definition.maxTokens, 0))
    if (maxTokens > 0) body.max_tokens = maxTokens
    const temperatureSource = req.temperature != null ? req.temperature : definition.temperature
    const temperature = Number(temperatureSource)
    if (Number.isFinite(temperature) && temperature >= 0) body.temperature = temperature

    let response
    try {
      response = await postJSON(baseUrl + CHAT_PATH, body, {
        headers: { authorization: 'Bearer ' + key },
        timeoutMs: timeoutMs,
        retries: retries,
        signal: req.signal,
      })
    } catch (error) {
      throw new Error('车道「' + label + '」请求失败：' + redact(errorText(error), key))
    }
    const latencyMs = Date.now() - startedAt
    const data = response.json
    if (response.status === 401 || response.status === 403) {
      throw new Error('车道「' + label + '」鉴权失败（HTTP ' + response.status + '）：API Key 无效或无权限，请检查 ' + (envNameOf(definition) || 'API Key') + ' 配置')
    }
    if (response.status === 429) {
      throw new Error('车道「' + label + '」请求被限流或额度不足（HTTP 429），请稍后重试')
    }
    if (response.status >= 500) {
      throw new Error('车道「' + label + '」服务暂时不可用（HTTP ' + response.status + '）：' + redact(tail(response.text, 240), key))
    }
    if (response.status >= 400) {
      throw new Error('车道「' + label + '」接口返回 HTTP ' + response.status + '：' + redact(tail(response.text, 240), key))
    }
    if (!data || typeof data !== 'object') {
      throw new Error('车道「' + label + '」返回的不是合法 JSON：' + redact(tail(response.text, 240), key))
    }
    const choices = Array.isArray(data.choices) ? data.choices : []
    const first = choices[0] || {}
    const message = first.message || {}
    let text = typeof message.content === 'string' ? message.content : ''
    if (!text && typeof first.text === 'string') text = first.text
    if (!text) throw new Error('车道「' + label + '」响应缺少 choices[0].message.content')
    return {
      text: text,
      usage: normalizeUsage(data.usage, system, prompt, text),
      model: typeof data.model === 'string' && data.model ? data.model : model,
      latencyMs: latencyMs,
    }
  }

  return {
    id: id,
    label: label,
    kind: 'openai',
    model: model,
    available: available,
    complete: complete,
  }
}
