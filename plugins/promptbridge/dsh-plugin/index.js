/**
 * PromptBridge —— DSH Host 插件：把「桌面 AI 自动多轮对话桥」暴露为模型可调用的工具。
 *
 * 设计：
 *   - 本文件只是薄适配层（Node 侧），真正的自动化能力在 ../pb（Python）里；
 *   - 通过 `python -m pb.cli` 以「stdin 传 JSON、stdout 回 JSON」通信，不启动 Web 服务；
 *   - 目标 AI 的回复用 Windows OCR 读取，长任务（goal 驱动的多轮）派生子进程后台执行，
 *     `promptbridge_wait` 轮询进度，`promptbridge_transcript` 读回完整对话。
 *   - API Key 存在 DSH 凭据服务（credentials）里，运行子进程时通过环境变量注入，不落盘。
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = HERE
const DEFAULT_BRIDGE_DIR = path.resolve(HERE, '..')
const CRED_KEY = 'promptbridge.llm'

export const name = 'promptbridge'
export const inject = ['tools']

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 把模型返回的结构压成一段文本：优先给人看的摘要，其次 JSON。 */
function renderValue(value, limit = 12000) {
  let text
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value)
  } catch {
    text = String(value)
  }
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}…（已截断，共 ${text.length} 字符）`
}

/**
 * 注册一个工具。参数用 dsh-tools 的 schema DSL（字段名 → 字段声明）。
 * @param {object} def 工具定义
 * @returns {object} 可直接交给 ctx.tools.register 的定义
 */
function tool(def) {
  return {
    name: def.name,
    description: def.description,
    parameters: def.parameters ?? {},
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: renderValue(value) }],
    },
    execute: async (args, exec) => def.execute(args ?? {}, exec),
  }
}

export function apply(ctx, config = {}) {
  const bridgeDir = path.resolve(config.bridgeDir || DEFAULT_BRIDGE_DIR)
  const pythonPath = config.pythonPath || process.env.PROMPTBRIDGE_PYTHON || 'python'
  const dataDir = config.dataDir || path.join(bridgeDir, 'data')
  const defaultTimeoutMs = Number(config.callTimeoutMs) || 180000
  let logger = console
  if (typeof ctx.logger === 'function') {
    try {
      logger = ctx.logger('promptbridge')
    } catch {
      logger = console
    }
  }
  const log = logger

  /** 读取 DSH 凭据里的 API Key（可选服务；没有就跳过）。 */
  async function storedApiKey() {
    const credentials = ctx.get('credentials')
    if (!credentials) return undefined
    try {
      const record = await credentials.readRecord(CRED_KEY)
      if (record && record.kind === 'api-key' && record.key) return record.key
    } catch (error) {
      log.warn?.(`读取 PromptBridge 凭据失败：${error?.message ?? error}`)
    }
    return undefined
  }

  /**
   * 调用 Python CLI：stdin 写 JSON，stdout 读一行 JSON。
   * @param {object} request {op, ...}
   * @param {{timeoutMs?: number, signal?: AbortSignal}} [options]
   * @returns {Promise<object>} CLI 返回的 data
   */
  async function callCli(request, options = {}) {
    const timeoutMs = clamp(Number(options.timeoutMs) || defaultTimeoutMs, 1000, 600000)
    // API Key 存在 DSH 凭据里，每次调用现取（改 Key 立即生效，不重启插件）
    const apiKey = await storedApiKey()
    return new Promise((resolve, reject) => {
      let settled = false
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        fn(value)
      }

      const child = spawn(pythonPath, ['-m', 'pb.cli'], {
        cwd: bridgeDir,
        windowsHide: true,
        env: {
          ...process.env,
          PYTHONIOENCODING: 'utf-8',
          PYTHONUNBUFFERED: '1',
          PYTHONUTF8: '1',
          PROMPTBRIDGE_DATA_DIR: dataDir,
          PROMPTBRIDGE_BRIDGE_DIR: bridgeDir,
          ...(apiKey ? { PROMPTBRIDGE_API_KEY: apiKey } : {}),
        },
      })

      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          /* ignore */
        }
        finish(reject, new Error(`PromptBridge 调用超时（${Math.round(timeoutMs / 1000)}s）：${request.op}`))
      }, timeoutMs)

      let stdout = ''
      let stderr = ''
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        stdout += chunk
      })
      child.stderr.on('data', (chunk) => {
        stderr += chunk
        if (stderr.length > 20000) stderr = stderr.slice(-20000)
      })
      child.on('error', (error) => {
        finish(reject, new Error(`无法启动 Python（${pythonPath}）：${error.message}`))
      })
      child.on('close', (code) => {
        const line = stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
          .pop()
        let parsed
        try {
          parsed = line ? JSON.parse(line) : undefined
        } catch {
          parsed = undefined
        }
        if (!parsed) {
          const detail = stderr.trim().slice(-1500) || stdout.trim().slice(-1500) || '无输出'
          return finish(
            reject,
            new Error(`PromptBridge CLI 未返回 JSON（exit=${code}）：${detail}`),
          )
        }
        if (parsed.ok === false) {
          const error = new Error(parsed.error || 'PromptBridge 操作失败')
          error.code = parsed.code
          return finish(reject, error)
        }
        finish(resolve, parsed.data)
      })

      const payload = JSON.stringify(request)
      child.stdin.on('error', () => {
        /* 子进程可能已退出，close 里会给出结论 */
      })
      child.stdin.end(payload, 'utf8')
    })
  }

  // ------------------------------------------------------------ 工具定义
  const tools = []

  tools.push(
    tool({
      name: 'promptbridge_status',
      description:
        'Check the PromptBridge bridge: whether Python, Windows OCR and the LLM key are ready, and which desktop-AI targets exist with their availability. Call this first before using any other promptbridge tool.',
      parameters: {
        include_windows: {
          type: 'boolean',
          description: 'Also list visible windows you could calibrate as a target.',
        },
      },
      execute: async (args) => {
        const data = await callCli({ op: 'probe' }, { timeoutMs: 60000 })
        if (args.include_windows) {
          const wins = await callCli({ op: 'windows' }, { timeoutMs: 20000 })
          return { ...data, windows: wins.windows, windows_count: wins.count }
        }
        return data
      },
    }),
  )

  tools.push(
    tool({
      name: 'promptbridge_windows',
      description:
        'List top-level windows with hwnd, title, process and screen rectangle. Use it to find the desktop AI app window to calibrate or capture.',
      parameters: {
        include_minimized: {
          type: 'boolean',
          description: 'Include minimized windows too (default false).',
        },
      },
      execute: async (args) =>
        callCli({ op: 'windows', include_hidden: Boolean(args.include_minimized) }, { timeoutMs: 20000 }),
    }),
  )

  tools.push(
    tool({
      name: 'promptbridge_capture',
      description:
        'Capture a screenshot of a window or screen rectangle and save it as a PNG the caller can view, optionally with Windows OCR text. Use it to see the desktop AI app and pick the input box and chat regions.',
      parameters: {
        hwnd: { type: 'integer', description: 'Window handle from promptbridge_windows.' },
        rect: {
          type: 'object',
          description: 'Screen rectangle {left, top, width, height} in physical pixels.',
          properties: {
            left: { type: 'integer', required: true },
            top: { type: 'integer', required: true },
            width: { type: 'integer', required: true },
            height: { type: 'integer', required: true },
          },
          additionalProperties: false,
        },
        ocr: { type: 'boolean', description: 'Also run OCR and return the text.' },
        max_width: { type: 'integer', description: 'Downscale wide images; default 1600.' },
      },
      execute: async (args) =>
        callCli(
          {
            op: 'capture',
            hwnd: args.hwnd,
            rect: args.rect,
            ocr: Boolean(args.ocr),
            max_width: args.max_width,
          },
          { timeoutMs: 90000 },
        ),
    }),
  )

  tools.push(
    tool({
      name: 'promptbridge_save_target',
      description:
        'Create or update a desktop-AI target profile: window match plus the calibrated input-box, chat region and exclusion regions. Regions are screen rectangles in physical pixels as seen in promptbridge_capture. Set delete=true to remove a profile.',
      parameters: {
        id: { type: 'string', required: true, description: 'Stable id, e.g. "deepseek-desktop".' },
        delete: { type: 'boolean', description: 'Delete this profile instead of saving it.' },
        name: { type: 'string', description: 'Display name.' },
        old_id: { type: 'string', description: 'Rename an existing profile by its previous id.' },
        window_title: { type: 'string', description: 'Window title substring (case-insensitive).' },
        process_name: { type: 'string', description: 'Optional process name, e.g. "DeepSeek.exe".' },
        input_box: {
          type: 'object',
          description: 'Rect of the chat input box.',
          properties: {
            left: { type: 'integer', required: true },
            top: { type: 'integer', required: true },
            width: { type: 'integer', required: true },
            height: { type: 'integer', required: true },
          },
          additionalProperties: false,
        },
        chat_region: {
          type: 'object',
          description: 'Rect of the message list to read replies from.',
          properties: {
            left: { type: 'integer', required: true },
            top: { type: 'integer', required: true },
            width: { type: 'integer', required: true },
            height: { type: 'integer', required: true },
          },
          additionalProperties: false,
        },
        exclude_regions: {
          type: 'array',
          description: 'Rects inside chat_region to ignore (e.g. your own bubbles).',
          items: { type: 'object', additionalProperties: true },
        },
        send_key: {
          type: 'string',
          enum: ['enter', 'ctrl+enter', 'button'],
          description: 'How the app sends a message; default enter.',
        },
        read_mode: {
          type: 'string',
          enum: ['ocr', 'clipboard', 'uia'],
          description: 'How replies are read; default ocr.',
        },
        reply_timeout_ms: { type: 'integer', description: 'Max wait for one reply, default 180000.' },
        settle_ms: { type: 'integer', description: 'Quiet period that ends a reply, default 1500.' },
      },
      execute: async (args) => {
        if (args.delete) return callCli({ op: 'delete_target', id: args.id }, { timeoutMs: 20000 })
        const { old_id, delete: _del, ...rest } = args
        return callCli({ op: 'save_target', profile: rest, old_id }, { timeoutMs: 30000 })
      },
    }),
  )

  tools.push(
    tool({
      name: 'promptbridge_ask',
      description:
        'Send ONE prompt to a desktop AI app and return its reply. Use it for a single question relay; for a goal that may need several rounds, use promptbridge_run instead. Requires a calibrated desktop target or the built-in demo target.',
      parameters: {
        text: { type: 'string', required: true, description: 'The exact message to send.' },
        target_id: { type: 'string', description: 'Target profile id; omit to use the default.' },
        timeout_ms: { type: 'integer', description: 'Max wait for the reply, default 180000.' },
      },
      execute: async (args) =>
        callCli(
          { op: 'ask', text: args.text, target_id: args.target_id, timeout_ms: args.timeout_ms },
          { timeoutMs: clamp(Number(args.timeout_ms) || 180000, 5000, 600000) + 15000 },
        ),
    }),
  )

  tools.push(
    tool({
      name: 'promptbridge_run',
      description:
        'Start a goal-driven auto dialogue with a desktop AI app in the background. A prompt engineer model writes the first prompt, the reply is read back, and each round rewrites the prompt from the full history until the goal is met or max_rounds is reached. Returns a session_id immediately; follow with promptbridge_wait, then promptbridge_transcript.',
      parameters: {
        goal: {
          type: 'string',
          required: true,
          description: 'What must be achieved, with verifiable output and constraints.',
        },
        context: { type: 'string', description: 'Background the target AI does not know.' },
        target_id: { type: 'string', description: 'Target profile id; omit to use the default.' },
        max_rounds: { type: 'integer', description: 'Round cap, default from settings (6).' },
        forbid_phrases: {
          type: 'array',
          description: 'Words that must not appear in generated prompts.',
          items: { type: 'string' },
        },
        extra_instructions: { type: 'string', description: 'Extra guidance for the prompt engineer.' },
        dry_run: {
          type: 'boolean',
          description: 'Only generate the first prompt; do not send anything.',
        },
      },
      execute: async (args) =>
        callCli(
          {
            op: 'run_start',
            goal: args.goal,
            context: args.context,
            target_id: args.target_id,
            max_rounds: args.max_rounds,
            forbid_phrases: args.forbid_phrases,
            extra_instructions: args.extra_instructions,
            dry_run: Boolean(args.dry_run),
          },
          { timeoutMs: 60000 },
        ),
    }),
  )

  tools.push(
    tool({
      name: 'promptbridge_wait',
      description:
        'Wait for a running auto dialogue to finish or to reach the timeout, returning the current status: status, round, last judgement (achieved / missing) and a short reply excerpt. Poll again to keep waiting.',
      parameters: {
        session_id: { type: 'string', required: true, description: 'From promptbridge_run.' },
        timeout_ms: {
          type: 'integer',
          description: 'How long to wait before returning progress; default 60000, max 180000.',
        },
      },
      execute: async (args, exec) => {
        const budget = clamp(Number(args.timeout_ms) || 60000, 2000, 180000)
        const startedAt = Date.now()
        const deadline = startedAt + budget
        let last
        for (;;) {
          if (exec?.signal?.aborted) break
          last = await callCli({ op: 'run_status', session_id: args.session_id }, { timeoutMs: 30000 })
          const terminal = ['done', 'error', 'stopped'].includes(last.status)
          if (terminal || Date.now() >= deadline) break
          await sleep(1500)
        }
        return { ...last, waited_ms: Date.now() - startedAt, terminal: ['done', 'error', 'stopped'].includes(last?.status) }
      },
    }),
  )

  tools.push(
    tool({
      name: 'promptbridge_transcript',
      description:
        'Read the full round-by-round record of an auto dialogue: each round prompt, the target reply, and the judge verdict. Use it to report results or to decide the next goal.',
      parameters: {
        session_id: { type: 'string', required: true, description: 'From promptbridge_run.' },
        max_chars: {
          type: 'integer',
          description: 'Max characters kept per prompt/reply; default 2000.',
        },
      },
      execute: async (args) =>
        callCli(
          { op: 'run_transcript', session_id: args.session_id, max_chars: args.max_chars },
          { timeoutMs: 30000 },
        ),
    }),
  )

  tools.push(
    tool({
      name: 'promptbridge_stop',
      description: 'Request a running auto dialogue to stop after its current step.',
      parameters: {
        session_id: { type: 'string', required: true, description: 'From promptbridge_run.' },
      },
      execute: async (args) =>
        callCli({ op: 'run_stop', session_id: args.session_id }, { timeoutMs: 20000 }),
    }),
  )

  tools.push(
    tool({
      name: 'promptbridge_configure',
      description:
        'Configure the PromptBridge brain: the OpenAI-compatible LLM used to write and judge prompts (base_url, model, api_key), the default target, and the default round cap. The api_key is stored in DSH credentials, not in a file.',
      parameters: {
        base_url: { type: 'string', description: 'e.g. https://api.deepseek.com' },
        model: { type: 'string', description: 'e.g. deepseek-chat' },
        api_key: { type: 'string', description: 'Stored in DSH credentials and injected at run time.' },
        clear_api_key: { type: 'boolean', description: 'Remove the stored key.' },
        default_target_id: { type: 'string', description: 'Target profile used when a call omits target_id.' },
        default_max_rounds: { type: 'integer', description: 'Default round cap, 1-30.' },
      },
      execute: async (args) => {
        const saved = {}
        const credentials = ctx.get('credentials')
        if (args.clear_api_key) {
          if (!credentials) throw new Error('当前 profile 没有 credentials 服务，无法清除凭据')
          await credentials.deleteRecord(CRED_KEY)
          saved.api_key = 'cleared'
        } else if (args.api_key) {
          if (!credentials) {
            throw new Error(
              '当前 profile 没有 credentials 服务：请改用 Web 控制台「设置」填写，或设置环境变量 PROMPTBRIDGE_API_KEY',
            )
          }
          await credentials.modifyRecord(CRED_KEY, async () => ({
            kind: 'api-key',
            key: String(args.api_key),
          }))
          saved.api_key = 'stored'
        }

        const llmPatch = {}
        if (args.base_url !== undefined) llmPatch.base_url = String(args.base_url)
        if (args.model !== undefined) llmPatch.model = String(args.model)
        if (Object.keys(llmPatch).length > 0) {
          saved.llm = await callCli({ op: 'set_llm', ...llmPatch }, { timeoutMs: 30000 })
        }

        const settingsPatch = {}
        if (args.default_target_id !== undefined) settingsPatch.default_target_id = String(args.default_target_id)
        if (args.default_max_rounds !== undefined) settingsPatch.default_max_rounds = Number(args.default_max_rounds)
        if (Object.keys(settingsPatch).length > 0) {
          saved.settings = await callCli({ op: 'set_settings', ...settingsPatch }, { timeoutMs: 30000 })
        }

        const probe = await callCli({ op: 'probe' }, { timeoutMs: 60000 })
        return { ...saved, status: { llm: probe.llm, default_target_id: probe.default_target_id } }
      },
    }),
  )

  for (const definition of tools) {
    ctx.effect(() => ctx.tools.register(definition))
  }

  log.info?.(`PromptBridge 已注册 ${tools.length} 个工具（bridgeDir=${bridgeDir}）`)
}
