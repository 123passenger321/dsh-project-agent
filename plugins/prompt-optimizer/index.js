/**
 * DSH 提示词优化器（Prompt Optimizer）—— Host 半边。
 *
 * 三件事：
 *   1. /api/prompt-optimizer：页面按钮读写（Connection 的 exact Fetch 路由）；
 *   2. 优化引擎：优先用宿主账号模型（ctx.llm），失败一律回落本地规则引擎；
 *   3. agent 工具 optimize_prompt：与按钮同一个实现，方便 agent 复用。
 *
 * 设计约束（本机实测过的事实）：
 *   - 页面 fetch 必须注册在 Connection 的 exact Fetch 路由上，且要 ctx.inject 等就绪，否则 404；
 *   - 模型调用用 prepareCall + prepared.stream，逐 chunk 取 text-delta，finish.reason.kind 必须为 stop；
 *   - llm / agentDefaultModel 任一缺失都不得抛错，直接走规则引擎，按钮永远不是死路。
 */

/** 页面读写路由。 */
const API_PATH = '/api/prompt-optimizer'
/** 单次请求接受的最长草稿。 */
const MAX_INPUT_CHARS = 12000
/** 模型输出上限（字符）。 */
const MAX_OUTPUT_CHARS = 6000
/** 单次优化墙钟超时。 */
const REQUEST_TIMEOUT_MS = 45000
/** 模型输出 token 上限。 */
const MAX_OUTPUT_TOKENS = 2048

/** 优化器 system prompt：要求模型只输出优化后的提示词正文。 */
const SYSTEM_PROMPT = [
  '你是提示词优化器。把用户口语化的需求改写成更短、更明确、可直接执行的提示词。',
  '规则：',
  '1. 只输出提示词正文：不要解释、前言、总结、代码围栏。',
  '2. 结构最多三段，没内容的段直接省略（不要写空标题）：',
  '   目标：一行。',
  '   要求：每条一行，最多 5 条，只写用户提过的约束。',
  '   输出：一行，写交付形态与验收方式。',
  '3. 宁短勿长：客套、重复、背景铺陈全删；总长不超过原文的 1.5 倍。',
  '4. 保留原意与全部约束，不添加用户没提过的需求；路径、命令、代码、专有名词、数字照抄不译。',
  '5. 缺关键信息才用【待补充：…】占位，最多 2 处，其余留白不编造。',
  '6. 用用户原消息的语言输出。',
].join('\n')

/** 稳定的 JSON 响应。 */
function json(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/** 失败响应。 */
function fail(status, code, error) {
  return json(status, { ok: false, code, error })
}

/** 把任意值收敛成字符串。 */
function asText(value) {
  return typeof value === 'string' ? value : ''
}

/** 合并超时信号与上游信号。 */
function withDeadline(ms, upstream) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('timeout')), ms)
  const relay = () => controller.abort(upstream?.reason)
  if (upstream) {
    if (upstream.aborted) controller.abort(upstream.reason)
    else upstream.addEventListener('abort', relay, { once: true })
  }
  return {
    signal: controller.signal,
    done() {
      clearTimeout(timer)
      if (upstream) upstream.removeEventListener('abort', relay)
    },
  }
}

/** 去掉模型常见的包装：代码围栏、标题前缀、前后的说明性客套。 */
function unwrapModelOutput(raw) {
  let text = asText(raw).replace(/\r\n/g, '\n').trim()
  const fence = /^```[a-zA-Z0-9_-]*\n([\s\S]*?)\n?```$/.exec(text)
  if (fence) text = fence[1].trim()
  text = text.replace(/^(优化后(的)?提示词|改写后(的)?提示词|prompt)\s*[:：]\s*/i, '')
  return text.trim()
}

/**
 * 本地规则引擎：模型不可用时的兜底，永不抛错。
 * 策略：抽出一句话目标与硬性要求，补上交付与验收，原文完整保留在末尾供核对。
 */
function ruleOptimize(input) {
  const raw = asText(input).replace(/\r\n/g, '\n').trim()
  if (!raw) return { optimized: '', note: '草稿为空' }
  const head = raw.split('\n').map((line) => line.trim()).find(Boolean) ?? raw
  const alreadyStructured = /(^|\n)\s*(#{1,6}\s|[-*•]\s|\d+[.)、]\s)/.test(raw)
  const constraints = []
  for (const piece of raw.split(/[。；;\n]/)) {
    const line = piece.trim()
    if (!line) continue
    if (line === head) continue
    if (!/(必须|不要|不能|需要|要求|限制|不超过|至少|格式|字数|语言|输出|风格|口吻|禁止|别)/.test(line)) continue
    if (constraints.includes(line)) continue
    constraints.push(line)
    if (constraints.length >= 5) break
  }
  const parts = [`目标：${head}`, '', '要求：']
  if (constraints.length) {
    for (const line of constraints) parts.push(`- ${line}`)
  } else {
    parts.push('- 按原文执行，不改动用户给出的约束。')
  }
  parts.push('', '原文：', raw)
  return {
    optimized: parts.join('\n'),
    note: alreadyStructured ? '原文已有结构，已补齐目标与要求' : '已按 目标 → 要求 整理',
  }
}

/** 取宿主 llm 服务（可能不存在）。 */
function llmOf(ctx) {
  try {
    const llm = ctx.get('llm')
    return llm && typeof llm.stream === 'function' ? llm : null
  } catch {
    return null
  }
}

/** 解析 provider/model：配置 → 默认模型选择 → 第一个已注册 provider 的首个模型。 */
async function resolveTarget(ctx, config) {
  const provider = asText(config.provider).trim()
  const model = asText(config.model).trim()
  if (provider && model) return { provider, model, source: 'config' }

  try {
    const selection = ctx.get('agentDefaultModel')
    if (selection && typeof selection.currentSelection === 'function') {
      const current = selection.currentSelection()
      const p = asText(current?.provider).trim()
      const m = asText(current?.model).trim()
      if (p && m) return { provider: p, model: m, source: 'default' }
    }
  } catch {
    /* 忽略：继续往下探 */
  }

  const llm = llmOf(ctx)
  if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') return null
  try {
    const providers = llm.listProviders() || []
    for (const entry of providers) {
      const p = asText(entry?.id ?? entry?.provider).trim()
      if (!p) continue
      const models = (await llm.listModels(p)) || []
      const m = asText(models[0]?.id ?? models[0]?.model).trim()
      if (m) return { provider: p, model: m, source: 'first-provider' }
    }
  } catch {
    /* 忽略：探测失败按不可用处理 */
  }
  return null
}

/** 调一次模型，返回纯文本。任何异常都向上抛，由调用方回落。 */
async function optimizeWithModel(ctx, text, target, config, signal) {
  const llm = llmOf(ctx)
  if (!llm) throw new Error('宿主 llm 服务不可用')
  const maxTokens = Number.isFinite(Number(config.maxTokens)) && Number(config.maxTokens) > 0
    ? Math.floor(Number(config.maxTokens))
    : MAX_OUTPUT_TOKENS
  const callConfig = { provider: target.provider, model: target.model, maxTokens }
  let prepared = null
  if (typeof llm.prepareCall === 'function') prepared = await llm.prepareCall(callConfig, signal)
  const options = {
    ...(prepared?.config ?? callConfig),
    system: asText(config.systemPrompt).trim() || SYSTEM_PROMPT,
    messages: [{ role: 'user', content: [{ type: 'text', text }] }],
    signal,
  }
  const stream = prepared ? prepared.stream(options) : llm.stream(options)
  let collected = ''
  let terminal
  for await (const chunk of stream) {
    if (!chunk || typeof chunk !== 'object') continue
    if (chunk.type === 'text-delta') collected += asText(chunk.text)
    else if (chunk.type === 'block-end' && chunk.block?.type === 'text') {
      const whole = asText(chunk.block.text)
      // 适配器只发 block-end 时兜底取一次，避免重复拼接。
      if (!collected && whole) collected = whole
    } else if (chunk.type === 'finish') {
      terminal = chunk.reason
      break
    }
  }
  if (terminal && terminal.kind !== 'stop') throw new Error(`模型未正常结束：${terminal.kind}`)
  return unwrapModelOutput(collected)
}

/** 统一优化入口：模型优先，失败/为空一律回落规则引擎。按钮与 agent 工具共用。 */
async function optimize(ctx, config, text, signal) {
  const input = asText(text).replace(/\r\n/g, '\n').trim()
  if (!input) throw Object.assign(new Error('草稿为空，先写点内容再优化'), { code: 'EMPTY_TEXT' })
  if (input.length > MAX_INPUT_CHARS) {
    throw Object.assign(new Error(`草稿太长（${input.length} 字），上限 ${MAX_INPUT_CHARS} 字`), { code: 'TEXT_TOO_LONG' })
  }

  const startedAt = Date.now()
  let modelError = ''
  try {
    const target = await resolveTarget(ctx, config)
    if (!target) throw new Error('没有可用的宿主账号模型')
    const output = await optimizeWithModel(ctx, input, target, config, signal)
    if (output) {
      return {
        optimized: output.slice(0, MAX_OUTPUT_CHARS),
        engine: 'model',
        provider: target.provider,
        model: target.model,
        changed: output.trim() !== input,
        ms: Date.now() - startedAt,
      }
    }
    modelError = '模型返回空结果'
  } catch (error) {
    modelError = signal?.aborted ? '模型调用超时或被取消' : `模型调用失败（${error?.message ?? error}）`
  }

  const ruled = ruleOptimize(input)
  return {
    optimized: ruled.optimized.slice(0, MAX_OUTPUT_CHARS),
    engine: 'rule',
    changed: ruled.optimized.trim() !== input,
    ms: Date.now() - startedAt,
    note: `${modelError}，已改用本地规则引擎整理：${ruled.note}`,
  }
}

/** 读取 JSON 请求体。 */
async function readJson(request) {
  let raw = ''
  try {
    raw = await request.text()
  } catch {
    return { ok: false }
  }
  if (!raw.trim()) return { ok: true, value: {} }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false }
    return { ok: true, value: parsed }
  } catch {
    return { ok: false }
  }
}

/** /api/prompt-optimizer 的请求处理。 */
function createHandler(ctx, config) {
  return async function handleFetch(request) {
    const method = (request.method || 'GET').toUpperCase()
    try {
      if (method === 'GET' || method === 'HEAD') {
        const target = await resolveTarget(ctx, config).catch(() => null)
        return json(200, {
          ok: true,
          version: 1,
          ready: Boolean(target),
          provider: target?.provider ?? null,
          model: target?.model ?? null,
          source: target?.source ?? null,
          limits: { maxInputChars: MAX_INPUT_CHARS, maxOutputChars: MAX_OUTPUT_CHARS },
        })
      }
      if (method !== 'POST') return fail(405, 'METHOD_NOT_ALLOWED', `不支持的请求方法：${method}`)

      const body = await readJson(request)
      if (!body.ok) return fail(400, 'INVALID_JSON', '请求体不是合法的 JSON 对象')
      const text = asText(body.value.text)
      const deadline = withDeadline(REQUEST_TIMEOUT_MS, request.signal)
      try {
        const result = await optimize(ctx, config, text, deadline.signal)
        return json(200, { ok: true, ...result })
      } finally {
        deadline.done()
      }
    } catch (error) {
      const code = asText(error?.code) || 'INTERNAL'
      const status = code === 'EMPTY_TEXT' ? 400 : code === 'TEXT_TOO_LONG' ? 413 : 500
      return fail(status, code, error?.message ?? String(error))
    }
  }
}

/** agent 工具：与按钮同一实现。 */
function createTool(ctx, config) {
  return {
    name: 'optimize_prompt',
    description:
      'Rewrite a rough, conversational request into a shorter, explicit, executable prompt (goal → requirements → output). Use it when the user asks to polish or optimize a prompt. Returns the optimized prompt text plus which engine produced it.',
    parameters: {
      text: { type: 'string', required: true, description: 'The rough prompt or request to optimize, in the user language.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => {
        const text = typeof value?.text === 'string' ? value.text : JSON.stringify(value, null, 2)
        return [{ type: 'text', text }]
      },
    },
    execute: async (args, exec) => {
      const result = await optimize(ctx, config, args?.text, exec?.signal)
      const engine = result.engine === 'model' ? `模型 ${result.provider}/${result.model}` : '本地规则引擎'
      const note = result.note ? `\n\n（${result.note}）` : ''
      return { ok: true, text: `引擎：${engine} · ${result.ms}ms${note}\n\n${result.optimized}` }
    },
  }
}

/**
 * Host 插件入口。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} [config]
 */
export const name = 'dsh-prompt-optimizer'

export function apply(ctx, config) {
  const settings = config && typeof config === 'object' ? config : {}
  const handler = createHandler(ctx, settings)

  // 页面 fetch 必须走 Connection 的 exact Fetch 路由；必须等 connection 就绪再注册，否则静默丢路由。
  ctx.inject(['connection'], (scope) => {
    scope.effect(
      () =>
        scope.connection.fetch.register({
          path: API_PATH,
          methods: ['GET', 'POST'],
          requestBody: 'buffered',
          fetch: handler,
        }),
      'dsh-prompt-optimizer: /api/prompt-optimizer',
    )
  })

  // agent 工具与按钮共用同一实现。
  ctx.inject(['tools'], (scope) => {
    scope.effect(() => scope.tools.register(createTool(ctx, settings)), 'dsh-prompt-optimizer: optimize_prompt')
  })
}
