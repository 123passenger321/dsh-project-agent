/**
 * 术语点击解释插件 —— Host 半边。
 *
 * 职责只有两件：
 *   1. GET  /api/terms  把词典发给页面（页面自己负责高亮与点击命中）；
 *   2. POST /api/terms  给一个「术语 + 它的上下文句子」，用宿主模型回一句
 *      「它在这个句子里指什么」；模型不可用时退回词典解释，不报错。
 *
 * 注意：页面 fetch 必须注册在 Connection 的 exact Fetch 路由上，并且要等
 * connection 就绪再注册，否则插件行先于 web/runtime 行激活时会静默丢路由。
 */
import { CATEGORY_LABEL, TERMS } from './glossary.js'

export const name = 'dsh-glossary'

const API_PATH = '/api/terms'
const DATA_VERSION = 1
const MAX_BODY_BYTES = 64 * 1024
const MAX_TERM_CHARS = 80
const MAX_CONTEXT_CHARS = 600
const MAX_OUTPUT_TOKENS = 220
const CACHE_LIMIT = 400
const REQUEST_TIMEOUT_MS = 9000

const SYSTEM_PROMPT = [
  '你是一个术语解释器。用户会给你一个「术语」和它出现的那句「上下文」。',
  '任务：用中文说清这个术语在**这个句子里**指什么、衡量什么或控制什么。',
  '规则：',
  '1. 只用 1~2 句，不超过 80 字，不要套话、不要列点。',
  '2. 必须贴着上下文说，不要只给百科式泛泛定义。',
  '3. 术语是文件名/函数名时，说明它在这段分析里干什么。',
  '4. 上下文不足以判断时，直接说明「在这句里只看到它作为……出现」。',
  '5. 不要复述用户原句，不要加「这个术语的意思是」这类前缀。',
].join('\n')

class GlossaryError extends Error {
  constructor(message, code = 'glossary/error') {
    super(message)
    this.name = 'GlossaryError'
    this.code = code
  }
}

const cache = new Map()

function clip(text, limit) {
  const chars = Array.from(String(text == null ? '' : text))
  if (chars.length <= limit) return chars.join('')
  return chars.slice(0, Math.max(0, limit - 1)).join('') + '…'
}

function json(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

async function readJson(request) {
  let raw = ''
  try {
    raw = await request.text()
  } catch (error) {
    throw new GlossaryError('读取请求体失败', 'glossary/bad-body')
  }
  if (raw.length > MAX_BODY_BYTES) throw new GlossaryError('请求体太大', 'glossary/body-too-large')
  if (!raw.trim()) return {}
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw new GlossaryError('请求体不是合法 JSON', 'glossary/bad-json')
  }
}

/** 对外发的词典（去掉内部字段，补上中文分类）。 */
function publicTerms() {
  return TERMS.map((entry) => ({
    id: entry.id,
    term: entry.term,
    aliases: Array.isArray(entry.aliases) ? entry.aliases : [],
    category: entry.category,
    categoryLabel: CATEGORY_LABEL[entry.category] || '术语',
    en: entry.en || '',
    zh: entry.zh || '',
  }))
}

/** 按主写法或别名找词条（忽略大小写与首尾空白）。 */
function lookup(term) {
  const needle = String(term || '').trim().toLowerCase()
  if (!needle) return null
  for (const entry of TERMS) {
    const names = [entry.term, ...(Array.isArray(entry.aliases) ? entry.aliases : [])]
    for (const name of names) {
      if (String(name).toLowerCase() === needle) return entry
    }
  }
  return null
}

/** 默认模型：配置 > 宿主默认选择。 */
function resolveTarget(ctx, config) {
  const provider = String((config && config.provider) || '').trim()
  const model = String((config && config.model) || '').trim()
  if (provider && model) return { provider, model }
  try {
    const selection = ctx.get('agentDefaultModel')
    if (selection && typeof selection.currentSelection === 'function') {
      const current = selection.currentSelection()
      const p = String((current && current.provider) || '').trim()
      const m = String((current && current.model) || '').trim()
      if (p && m) return { provider: p, model: m }
    }
  } catch (error) {
    /* 没有默认模型服务时继续往下走 */
  }
  return null
}

function failureDetail(reason) {
  if (!reason) return '无返回'
  const failure = reason.failure || reason
  const code = failure && failure.code ? String(failure.code) : ''
  const message = failure && failure.message ? String(failure.message) : ''
  const detail = [code, message].filter(Boolean).join(': ')
  return clip(detail || JSON.stringify(reason), 160)
}

/** 调一次宿主模型，只取纯文本。 */
async function callModel(ctx, config, term, context, signal) {
  let llm = null
  try {
    llm = ctx.get('llm')
  } catch (error) {
    llm = null
  }
  if (!llm || typeof llm.stream !== 'function') {
    throw new GlossaryError('宿主模型服务不可用', 'glossary/no-llm')
  }
  const target = resolveTarget(ctx, config)
  if (!target) throw new GlossaryError('还没有可用的默认模型', 'glossary/no-model')

  const callConfig = { provider: target.provider, model: target.model, maxTokens: MAX_OUTPUT_TOKENS }
  const messages = [
    {
      role: 'user',
      id: 'glossary-explainer',
      content: [{ type: 'text', text: '术语：' + term + '\n上下文：' + context }],
      source: { kind: 'user' },
    },
  ]
  let prepared = null
  if (typeof llm.prepareCall === 'function') prepared = await llm.prepareCall(callConfig, signal)
  const request = Object.assign({}, prepared && prepared.config ? prepared.config : callConfig, {
    messages,
    system: SYSTEM_PROMPT,
    temperature: 0.2,
    signal,
  })
  const stream = prepared && typeof prepared.stream === 'function' ? prepared.stream(request) : llm.stream(request)

  let collected = ''
  let terminal = null
  for await (const chunk of stream) {
    if (!chunk || typeof chunk !== 'object') continue
    if (chunk.type === 'text-delta') collected += String(chunk.text == null ? '' : chunk.text)
    else if (chunk.type === 'block-end' && chunk.block && chunk.block.type === 'text' && !collected) {
      collected = String(chunk.block.text == null ? '' : chunk.block.text)
    } else if (chunk.type === 'finish') {
      terminal = chunk.reason
      break
    }
  }
  if (terminal && terminal.kind && terminal.kind !== 'stop') {
    throw new GlossaryError('模型调用失败（' + failureDetail(terminal) + '）', 'glossary/model-stop')
  }
  const output = collected.trim()
  if (!output) throw new GlossaryError('模型返回了空内容', 'glossary/empty')
  return clip(output, 400)
}

function rememberCache(key, value) {
  if (!value) return
  cache.set(key, value)
  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}

/** /api/terms 的请求处理。 */
function createHandler(ctx, config) {
  const settings = config && typeof config === 'object' ? config : {}

  return async function handleFetch(request) {
    const method = String(request.method || 'GET').toUpperCase()
    try {
      if (method === 'GET' || method === 'HEAD') {
        return json(200, {
          ok: true,
          version: DATA_VERSION,
          count: TERMS.length,
          terms: publicTerms(),
        })
      }
      if (method !== 'POST') {
        return json(405, { ok: false, code: 'glossary/method', error: '不支持的请求方法：' + method })
      }

      const body = await readJson(request)
      const term = clip(String(body.term == null ? '' : body.term).trim(), MAX_TERM_CHARS)
      if (!term) return json(400, { ok: false, code: 'glossary/no-term', error: '缺少 term' })
      const context = clip(String(body.context == null ? '' : body.context).trim(), MAX_CONTEXT_CHARS)

      const entry = lookup(term)
      const dictionary = entry
        ? {
            term: entry.term,
            category: entry.category,
            categoryLabel: CATEGORY_LABEL[entry.category] || '术语',
            en: entry.en || '',
            zh: entry.zh || '',
          }
        : null

      const cacheKey = term.toLowerCase() + '\u0000' + context
      const hit = cache.get(cacheKey)
      if (hit) return json(200, { ok: true, term, dictionary, explanation: hit.text, source: hit.source, cached: true })

      // 没有上下文就没有「文中含义」可讲，直接给词典解释。
      if (!context) {
        return json(200, {
          ok: true,
          term,
          dictionary,
          explanation: dictionary ? dictionary.zh : '',
          source: dictionary ? 'glossary' : 'none',
          cached: false,
        })
      }

      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
      try {
        const explanation = await callModel(ctx, settings, term, context, controller.signal)
        rememberCache(cacheKey, { text: explanation, source: 'model' })
        return json(200, { ok: true, term, dictionary, explanation, source: 'model', cached: false })
      } catch (error) {
        const fallback = dictionary ? dictionary.zh : ''
        return json(200, {
          ok: true,
          term,
          dictionary,
          explanation: fallback,
          source: fallback ? 'glossary' : 'none',
          cached: false,
          warning: clip((error && error.message) || String(error), 200),
        })
      } finally {
        clearTimeout(timer)
      }
    } catch (error) {
      return json(500, {
        ok: false,
        code: (error && error.code) || 'glossary/error',
        error: clip((error && error.message) || String(error), 300),
      })
    }
  }
}

/**
 * Host 插件入口。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} [config]
 */
export function apply(ctx, config) {
  const settings = config && typeof config === 'object' ? config : {}
  if (settings.enabled === false) return
  const handler = createHandler(ctx, settings)

  ctx.inject(['connection'], (scope) => {
    scope.effect(
      () =>
        scope.connection.fetch.register({
          path: API_PATH,
          methods: ['GET', 'POST'],
          requestBody: 'buffered',
          fetch: handler,
        }),
      'dsh-glossary: /api/terms',
    )
  })
}
