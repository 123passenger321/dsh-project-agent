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
const MAX_OUTPUT_CHARS = 12000
/** 单次优化墙钟超时。 */
const REQUEST_TIMEOUT_MS = 45000
/** 模型输出 token 上限。 */
const MAX_OUTPUT_TOKENS = 4096

/** 优化器 system prompt：替不懂提示词工程的普通用户做补全 + 结构化 + 可执行化。 */
const SYSTEM_PROMPT = [
  '你是资深提示词工程师，服务对象是从没学过提示词工程或语言学的普通用户。',
  '任务：把用户随手写的口语化需求，改写成一份专业、完整、可直接交给 AI 执行的提示词；不是缩写，也不是只换排版。',
  '',
  '必须遵守：',
  '1. 信息零丢失：用户原文中的目标、事实、数字、路径、文件名、命令、代码、专有名词、约束、偏好、例子全部保留；可以调整顺序、合并明显重复的措辞、润色表达，但不得删减任何实质信息，不得弱化或改变原意。',
  '2. 主动补全：普通用户不懂提示词工程，请替他补齐让任务可执行、可验收的要素——角色与背景（确有帮助才写，不硬凑）、目标、背景与输入、要求与约束、执行步骤（复杂任务才写）、输出格式、验收标准。补全要有针对性：一般 3–6 条要求、2–4 条验收标准即可，不要堆砌与当前任务无关的最佳实践、风险条款或重复的话。可以补充通用且合理的质量要求（如先核对信息、说明假设、给出验证方法、高风险操作先确认）；不得编造用户没提过的业务事实、数据、文件、偏好或新需求，也不要把缺失的路径、数字自行补成具体值（可写成“默认…（可按需调整）”的规则性表述）。',
  '3. 消歧与可执行：把“做好一点”“优化一下”“帮我看看”等空泛说法落成具体、可检查的要求；把模糊指代写清楚。只有真正缺失且会阻塞执行的关键信息，才用一句“开始前如 X 不明确，请先向我确认”收口；已经能给出合理默认写法的，不要再让用户确认，也不要堆砌【待补充】占位。',
  '4. 结构清晰：按需使用以下小节，只写有实质内容的小节，不写空标题、不凑段数：',
  '   目标：一句话写清交付什么。',
  '   背景与输入：已有信息、材料、上下文。',
  '   要求：逐条列出约束与质量标准。',
  '   执行步骤：仅复杂任务需要，普通任务省略。',
  '   输出格式：交付形态、格式、长度。',
  '   验收标准：逐条可检查的完成条件（必须包含）。',
  '5. 宁清勿短，但别注水：质量优先于压缩，可以比原文更完整、更长，但不得套客套话、复读原文；简单任务通常 300–900 字即可，把篇幅留给真正影响执行的约束与验收标准；原文本身很长时不受此限。每一句都要让执行更明确。',
  '6. 输出语言：用户用哪种语言写需求，就用哪种语言写完整份提示词。英文需求必须整份用英文输出，不要把英文词翻译成中文再括注英文。名字、命令、路径、代码保持原样。',
  '7. 只输出优化后的提示词正文：不要解释、前言、总结、代码围栏，也不要写“以下是优化后的提示词”“原文”之类的话。',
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
  text = text.replace(
    /^(?:以下是)?(?:优化后(?:的)?提示词|改写后(?:的)?提示词|prompt)\s*[:：]\s*/i,
    '',
  )
  return text.trim()
}

/** 识别输出里的结构小节（目标 / 要求 / 输出格式 / 验收标准 …）。 */
function detectSections(text) {
  const pattern = /^\s{0,3}(?:#{1,6}\s*)?(?:\*\*)?\s*(目标|背景与输入|背景与上下文|背景|要求|执行步骤|步骤|输出格式|输出|验收标准)\s*(?:\*\*)?\s*(?:[:：]|$)/gm
  const canonical = {
    目标: '目标',
    背景与输入: '背景与输入',
    背景与上下文: '背景与输入',
    背景: '背景与输入',
    要求: '要求',
    执行步骤: '执行步骤',
    步骤: '执行步骤',
    输出格式: '输出格式',
    输出: '输出格式',
    验收标准: '验收标准',
  }
  const found = []
  for (const match of asText(text).matchAll(pattern)) {
    const name = canonical[match[1]]
    if (name && !found.includes(name)) found.push(name)
  }
  return found
}

/** 归一化后比较（忽略大小写、空白和常见引号差异，路径分隔符 / 与 \ 等价）。 */
function normalizeForCompare(text) {
  return asText(text)
    .toLowerCase()
    .replace(/[“”"?‘’'「」『』《》]/g, '')
    .replace(/\\/g, '/')
    .replace(/\s+/g, '')
}

/**
 * 抽取用户原文里“必须原样保留”的硬信息：代码、行内代码、URL、路径、引号内的名称、数字、
 * 英文标识符（文件名/命令/专有名词）。用于校验模型输出有没有丢原始信息。
 */
function extractMustKeep(input) {
  const raw = asText(input).replace(/\r\n/g, '\n')
  const tokens = []
  const add = (value, maxLength = 200) => {
    const token = asText(value).trim()
    if (token.length < 2 || token.length > maxLength) return
    if (!tokens.includes(token)) tokens.push(token)
  }

  for (const match of raw.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) add(match[1], 4000)
  const withoutFences = raw.replace(/```[\s\S]*?```/g, ' ')
  for (const match of withoutFences.matchAll(/`([^`\n]+)`/g)) add(match[1])
  const plain = withoutFences.replace(/`[^`\n]+`/g, ' ')

  for (const match of plain.matchAll(/https?:\/\/[^\s，。；;）)】]+/g)) add(match[0])
  for (const match of plain.matchAll(/[A-Za-z]:\\[^\s，。；;、）)】"'`]+/g)) add(match[0])
  for (const match of plain.matchAll(/(?:^|[\s(（])((?:\/[\w.-]+){2,}\/?)/g)) add(match[1])
  for (const match of plain.matchAll(/[“"「『《]([^”"」』》\n]{2,40})[”"」』》]/g)) {
    if (!/[。！？!?]/.test(match[1])) add(match[1])
  }
  for (const match of plain.matchAll(/\d+(?:\.\d+)?(?:\s*(?:%|％|倍|字|天|小时|分钟|秒|个|条|次|轮|GB|MB|KB|ms|px|s))?/g)) {
    const value = match[0].trim()
    if (/^\d{2,}/.test(value) || /[^\d]/.test(value)) add(value)
  }
  for (const match of plain.matchAll(/[A-Za-z][A-Za-z0-9_-]{2,}(?:[./][A-Za-z0-9_-]+)*/g)) add(match[0])
  return tokens
}

/** 返回模型输出中遗漏的硬信息。 */
function missingMustKeep(input, output) {
  const haystack = normalizeForCompare(output)
  return extractMustKeep(input).filter((token) => !haystack.includes(normalizeForCompare(token)))
}

/** 去掉句首客套词，保留任务本身。 */
function stripPoliteness(text) {
  return asText(text)
    .replace(/^(?:(?:请|麻烦)?(?:你)?\s*(?:帮我|帮忙|给我)?[，,、\s]*|我想(?:要)?[，,、\s]*|我需要[，,、\s]*)/u, '')
    .trim()
}

/**
 * 本地规则引擎：模型不可用时的兜底，永不抛错。
 * 策略：把原句完整分类到 目标 / 背景与输入 / 要求 / 输出格式，再补上通用验收标准；
 * 每一句原文内容都会进入对应小节，不靠末尾整段粘贴原文。
 */
function ruleOptimize(input) {
  const raw = asText(input).replace(/\r\n/g, '\n').trim()
  if (!raw) return { optimized: '', note: '草稿为空' }

  const sections = detectSections(raw)
  if (sections.length >= 2) {
    if (sections.includes('验收标准')) {
      return { optimized: raw, note: '原文已有结构且包含验收标准，未改动' }
    }
    return {
      optimized: `${raw}\n\n验收标准：\n- 结果完整满足上述目标与全部要求。\n- 原文中的事实、数字、路径、名称与约束未被改动或遗漏。`,
      note: '原文已有结构，已补齐验收标准',
    }
  }

  const pieces = raw
    .split(/[。！？；;，,\n]+/u)
    .map((piece) => piece.trim().replace(/^[-*•]\s*/, ''))
    .filter(Boolean)
  const goal = stripPoliteness(pieces.shift() ?? raw) || raw
  const requirements = []
  const context = []
  const outputs = []
  const isRequirement = /(必须|务必|不要|不能|别|禁止|不得|需要|要求|限制|不超过|至少|保留|一定|只|优先|避免)/u
  const isOutput = /(输出|返回|生成|给出|写成|做成|保存|导出|放到|格式|目录|文件名)/u
  for (const piece of pieces) {
    if (requirements.includes(piece) || context.includes(piece) || outputs.includes(piece)) continue
    if (isOutput.test(piece)) outputs.push(piece)
    else if (isRequirement.test(piece)) requirements.push(piece)
    else context.push(piece)
  }

  const lines = [`目标：${goal}`]
  if (context.length) {
    lines.push('', '背景与输入：')
    for (const item of context) lines.push(`- ${item}`)
  }
  lines.push('', '要求：')
  if (requirements.length) {
    for (const item of requirements) lines.push(`- ${item}`)
  } else {
    lines.push('- 完整满足目标，并保留原文中的全部信息与约束。')
  }
  lines.push('', '输出格式：')
  if (outputs.length) {
    for (const item of outputs) lines.push(`- ${item}`)
  } else {
    lines.push('- 给出可直接使用的结果，并说明关键假设与验证方法。')
  }
  lines.push(
    '',
    '验收标准：',
    '- 输出满足上述目标与每一条要求。',
    '- 原文中的事实、数字、路径、名称与约束均未遗漏或改动；结果可直接验证。',
  )
  return {
    optimized: lines.join('\n'),
    note: '已按 目标 → 背景与输入 → 要求 → 输出格式 → 验收标准 整理',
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

/**
 * 调一次模型，返回纯文本。任何异常都向上抛，由调用方回落。
 * repair 存在时进行“补回遗漏信息”的第二轮调用：输入里带上一版输出与遗漏清单。
 */
async function optimizeWithModel(ctx, text, target, config, signal, repair) {
  const llm = llmOf(ctx)
  if (!llm) throw new Error('宿主 llm 服务不可用')
  const maxTokens = Number.isFinite(Number(config.maxTokens)) && Number(config.maxTokens) > 0
    ? Math.floor(Number(config.maxTokens))
    : MAX_OUTPUT_TOKENS
  const callConfig = { provider: target.provider, model: target.model, maxTokens }
  let prepared = null
  if (typeof llm.prepareCall === 'function') prepared = await llm.prepareCall(callConfig, signal)
  let userText = text
  if (repair) {
    userText = [
      '原始需求：',
      text,
      '',
      '上一版改写：',
      repair.previous,
      '',
      `上一版遗漏了下面这些必须原样保留的信息：${repair.missing.join('、')}`,
      '请在保留上一版结构与全部内容的前提下，把这些信息自然补回对应位置，重新输出完整提示词正文。只输出正文，不要解释。',
    ].join('\n')
  }
  const options = {
    ...(prepared?.config ?? callConfig),
    system: asText(config.systemPrompt).trim() || SYSTEM_PROMPT,
    messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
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
    let output = await optimizeWithModel(ctx, input, target, config, signal)
    if (!output) throw new Error('模型返回空结果')

    let missing = missingMustKeep(input, output)
    if (missing.length) {
      try {
        const repaired = await optimizeWithModel(ctx, input, target, config, signal, { previous: output, missing })
        if (repaired) {
          const stillMissing = missingMustKeep(input, repaired)
          if (stillMissing.length < missing.length) {
            output = repaired
            missing = stillMissing
          }
        }
      } catch {
        /* 修复调用失败时保留首次结果，下面统一补齐 */
      }
    }
    if (missing.length) {
      output = `${output}\n\n补充信息（原样保留）：\n${missing.map((item) => `- ${item}`).join('\n')}`
    }
    output = output.slice(0, MAX_OUTPUT_CHARS)
    return {
      optimized: output,
      engine: 'model',
      provider: target.provider,
      model: target.model,
      changed: output.trim() !== input,
      ms: Date.now() - startedAt,
      inputChars: input.length,
      outputChars: output.length,
      sections: detectSections(output),
    }
  } catch (error) {
    modelError = signal?.aborted ? '模型调用超时或被取消' : `模型调用失败（${error?.message ?? error}）`
  }

  const ruled = ruleOptimize(input)
  const optimized = ruled.optimized.slice(0, MAX_OUTPUT_CHARS)
  return {
    optimized,
    engine: 'rule',
    changed: optimized.trim() !== input,
    ms: Date.now() - startedAt,
    inputChars: input.length,
    outputChars: optimized.length,
    sections: detectSections(optimized),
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
          version: 2,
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
      'Rewrite a rough, conversational request into a complete, explicit, executable prompt for a non-expert: preserve every fact, path, number, name and constraint from the original; add structure (goal, context, requirements, output format, acceptance criteria) and actionable quality criteria without inventing new business requirements. Returns the optimized prompt text plus which engine produced it.',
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
      const stats = result.sections?.length
        ? ` · ${result.sections.length} 段 · ${result.inputChars}→${result.outputChars} 字`
        : ''
      const note = result.note ? `\n\n（${result.note}）` : ''
      return { ok: true, text: `引擎：${engine} · ${result.ms}ms${stats}${note}\n\n${result.optimized}` }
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
