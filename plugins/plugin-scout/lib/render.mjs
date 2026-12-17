/**
 * plugin-scout 结果渲染（W3）。
 *
 * 输入：各工具 execute 返回的 payload（data 部分）。
 * 输出：Markdown 友好的中文文本，长度 ≤ 12000 字符，末尾附「下一步」建议。
 *
 * 原则：
 *  - 纯函数、不联网、不抛异常：字段缺失/类型异常时降级展示；
 *  - 未知 payload 用 JSON.stringify 截断展示；
 *  - 所有输出都经过 truncate，保证不会超过上限。
 */

/** 单条渲染文本上限（字符数）。 */
export const RENDER_LIMIT = 12000

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const listOf = (value) => (Array.isArray(value) ? value : [])

const VERDICT_LABELS = Object.freeze({
  huge: '极大提升',
  useful: '有用',
  marginal: '边缘',
  reject: '不推荐',
})

const APPLICATION_LABELS = Object.freeze({
  applied: '已安装',
  'restart-required': '安装成功但需重启',
  overridden: '已覆盖安装',
  failed: '失败',
  cancelled: '已取消',
  skipped: '已跳过',
})

// ---------------------------------------------------------------- 基础工具

/** 安全取字符串。 */
function textOf(value) {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'boolean') return String(value)
  return ''
}

/** 单行化并截断。 */
function oneLine(value, max = 160) {
  const text = textOf(value).replace(/\s+/g, ' ')
  if (text === '') return ''
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** 表格单元格：单行化 + 转义竖线。 */
function cell(value, max = 80) {
  const text = oneLine(value, max) || '—'
  return text.replace(/\|/g, '\\|')
}

/** 错误消息文本。 */
function messageOf(error) {
  if (typeof error === 'string') return error.trim() || '未知错误'
  return textOf(error?.message) || textOf(error) || '未知错误'
}

/** 安全 JSON 序列化（循环引用等降级）。 */
function safeStringify(value) {
  try {
    const json = JSON.stringify(value, null, 2)
    return typeof json === 'string' ? json : String(value)
  } catch (error) {
    return `[无法序列化的数据：${messageOf(error)}]`
  }
}

/** 时间戳/ISO 字符串 → ISO；无法解析时原样返回。 */
function formatTime(value) {
  if (value === null || value === undefined || value === '') return ''
  if (typeof value === 'number' && Number.isFinite(value)) {
    try {
      return new Date(value).toISOString()
    } catch {
      return String(value)
    }
  }
  const text = textOf(value)
  if (text === '') return ''
  const date = new Date(text)
  return Number.isNaN(date.getTime()) ? text : date.toISOString()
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
 * 截断到 n 个字符（含省略号）。
 * @param {string} text
 * @param {number} [n]
 * @returns {string}
 */
export function truncate(text, n = RENDER_LIMIT) {
  const source = typeof text === 'string' ? text : safeStringify(text)
  const rawLimit = Number(n)
  const limit = Number.isFinite(rawLimit) ? Math.max(0, Math.trunc(rawLimit)) : RENDER_LIMIT
  if (source.length <= limit) return source
  if (limit === 0) return ''
  if (limit === 1) return '…'
  return `${source.slice(0, limit - 1)}…`
}

/** JSON 代码块（内部已截断）。 */
function jsonBlock(value, max = 8000) {
  return `\`\`\`json\n${truncate(safeStringify(value), max)}\n\`\`\``
}

/** 未知 payload 的降级展示。 */
function unknownPayload(payload) {
  return `> 无法识别的 payload，原始数据如下：\n\n${jsonBlock(payload)}`
}

/** 收尾：先给正文留出建议的长度预算，再拼「下一步」，保证整体 ≤ 上限且建议在末尾。 */
function finish(body, suggestion) {
  const tip = textOf(suggestion) || '可以继续用其它 plugin_scout 工具完成下一步。'
  const tail = `\n\n**下一步**：${tip}\n`
  const budget = Math.max(0, RENDER_LIMIT - tail.length)
  const head = truncate(String(body).trim(), budget)
  return truncate(`${head}${tail}`)
}

/** 统一的安全渲染包装：build 抛错也能产出可读文本。 */
function safeRender(title, suggestion, build) {
  let body
  try {
    body = build()
  } catch (error) {
    body = `## ${title}\n\n> 渲染失败：${messageOf(error)}`
  }
  if (body === undefined || body === null || body === '') body = `## ${title}\n\n_（暂无数据）_`
  return finish(body, suggestion)
}

// ---------------------------------------------------------------- 候选/来源小视图

/** 从候选条目（候选本身或 {candidate, score} 包装）提取展示信息。 */
function candidateView(item) {
  const base = isObject(item) ? item : {}
  const candidate = isObject(base.candidate) ? base.candidate : base
  const scoreObject = isObject(base.score) ? base.score : isObject(candidate.score) ? candidate.score : null
  const rawTotal = scoreObject?.total ?? base.total ?? (typeof base.score === 'number' ? base.score : undefined)
  const total = Number.isFinite(Number(rawTotal)) ? Number(rawTotal) : null
  const verdict = textOf(scoreObject?.verdict) || textOf(base.verdict) || textOf(candidate.verdict)
  const scoreDelta = stringList(scoreObject?.deltaTools)
  const candidateDelta = stringList(candidate.deltaTools ?? base.deltaTools)
  const reasons = listOf(scoreObject?.reasons)
    .map((reason) => oneLine(isObject(reason) ? reason.text : reason, 120))
    .filter(Boolean)
  return {
    name:
      textOf(candidate.fullName) ||
      textOf(candidate.name) ||
      textOf(candidate.title) ||
      textOf(base.name) ||
      '未知插件',
    description: oneLine(
      textOf(candidate.description?.zh) ||
        textOf(candidate.description?.en) ||
        textOf(candidate.description) ||
        textOf(base.description),
      160,
    ),
    stars: Number.isFinite(Number(candidate.stars))
      ? Number(candidate.stars)
      : Number.isFinite(Number(base.stars))
        ? Number(base.stars)
        : null,
    updatedAt: textOf(candidate.updatedAt) || textOf(base.updatedAt),
    installSpec: textOf(candidate.installSpec) || textOf(base.installSpec),
    score: total,
    verdict,
    verdictLabel: VERDICT_LABELS[verdict] ?? '',
    deltaTools: scoreDelta.length > 0 ? scoreDelta : candidateDelta,
    reasons,
    risks: stringList(scoreObject?.risks).length > 0 ? stringList(scoreObject.risks) : stringList(base.risks),
  }
}

/** 来源统计行。 */
function sourceLine(source) {
  if (typeof source === 'string') return source
  if (!isObject(source)) return textOf(source) || '未知来源'
  const kind = textOf(source.kind) || textOf(source.source) || '来源'
  const ref = textOf(source.ref) || textOf(source.url) || textOf(source.name)
  const parts = [ref ? `${kind}（${ref}）` : kind]
  if (Number.isFinite(Number(source.count))) parts.push(`${Number(source.count)} 个`)
  if (Number.isFinite(Number(source.durationMs))) parts.push(`${Number(source.durationMs)}ms`)
  if (source.cached === true) parts.push('缓存命中')
  if (source.error) parts.push(`❌ ${messageOf(source.error)}`)
  return parts.join(' · ')
}

/** 错误行。 */
function errorLine(item) {
  if (typeof item === 'string') return oneLine(item, 300)
  if (!isObject(item)) return oneLine(textOf(item) || '未知错误', 300)
  const source = textOf(item.source) || textOf(item.kind) || textOf(item.ref)
  const code = textOf(item.code)
  const message = oneLine(item.message || item.text || safeStringify(item), 300)
  const head = `${source ? `${source}：` : ''}${code ? `[${code}] ` : ''}`
  return `${head}${message}`.trim() || '未知错误'
}

/** ledger 条目的展示行。 */
function ledgerLines(entry) {
  if (!isObject(entry)) return [`- ${oneLine(entry, 200)}`]
  const lines = []
  const fields = [
    ['名称', entry.name],
    ['全名', entry.fullName],
    ['版本', entry.version],
    ['安装规格', entry.installSpec],
    ['判定', VERDICT_LABELS[textOf(entry.verdict)] ?? entry.verdict],
    ['评分', entry.score],
    ['使用次数', entry.uses],
    ['安装时间', entry.installedAt ? formatTime(entry.installedAt) : ''],
    ['最近使用', entry.lastUsedAt ? formatTime(entry.lastUsedAt) : ''],
    ['来源', entry.source],
  ]
  for (const [label, value] of fields) {
    if (value === undefined || value === null || value === '') continue
    lines.push(`- ${label}：${typeof value === 'number' ? value : oneLine(value, 200)}`)
  }
  const tools = stringList(entry.tools)
  if (tools.length > 0) lines.push(`- 工具：${tools.map((name) => `\`${name}\``).join('、')}`)
  return lines
}

/** 状态里的 manager 摘要。 */
function managerSummary(manager) {
  if (manager === undefined || manager === null) return ''
  if (typeof manager === 'boolean') return manager ? '✅ 可用' : '❌ 不可用'
  if (typeof manager === 'string') return manager
  if (!isObject(manager)) return textOf(manager)
  const parts = []
  const available = manager.available ?? manager.ok ?? (typeof manager.installBundle === 'function' ? true : undefined)
  if (available === true) parts.push('✅ 可用')
  else if (available === false) parts.push('❌ 不可用')
  if (textOf(manager.version)) parts.push(`版本 ${textOf(manager.version)}`)
  const bundleCount = Array.isArray(manager.bundles)
    ? manager.bundles.length
    : Number.isFinite(Number(manager.bundleCount))
      ? Number(manager.bundleCount)
      : null
  if (bundleCount !== null) parts.push(`已装 ${bundleCount} 个 bundle`)
  if (manager.error) parts.push(`错误：${messageOf(manager.error)}`)
  if (parts.length === 0) parts.push(oneLine(safeStringify(manager), 300))
  return parts.join('；')
}

/** 状态里的索引摘要。 */
function indexSummary(item) {
  if (typeof item === 'string') return item
  if (!isObject(item)) return textOf(item) || '未知索引'
  const label = textOf(item.url) || textOf(item.title) || textOf(item.name) || '未知索引'
  const parts = [label]
  if (item.ok === false) {
    parts.push(`❌ ${messageOf(item.error) || '不可达'}`)
  } else {
    const count = Number.isFinite(Number(item.count))
      ? Number(item.count)
      : Array.isArray(item.entries)
        ? item.entries.length
        : Array.isArray(item.plugins)
          ? item.plugins.length
          : null
    parts.push(count === null ? '✅ 可达' : `${count} 个插件`)
  }
  return parts.join('：')
}

/** 自动流程步骤行。 */
function autoStepLine(step) {
  if (typeof step === 'string') return oneLine(step, 300)
  if (!isObject(step)) return oneLine(textOf(step) || safeStringify(step), 300)
  const label = textOf(step.label) || textOf(step.text) || textOf(step.message) || textOf(step.action)
  const tool = textOf(step.tool) || textOf(step.name) || textOf(step.step)
  const status = step.ok === false ? '❌' : step.ok === true ? '✅' : ''
  let head = label || tool
  if (label && tool && label !== tool) head = `${label}（${tool}）`
  const line = [status, head].filter(Boolean).join(' ')
  if (step.error) return oneLine(`${line} 错误：${messageOf(step.error)}`, 300)
  return oneLine(line || safeStringify(step), 300)
}

/** 安装建议。 */
function installSuggestion(p) {
  const code = textOf(p?.error?.code)
  const byCode = {
    'needs-confirmation': '先向用户确认安装，再以 confirm:true 重新调用 plugin_scout_install。',
    'manager-unavailable': '当前运行时没有插件管理器；请在 DSH desktop 中确认 pluginManager 服务可用后重试。',
    'no-install-spec': '该候选没有 installSpec；先执行 plugin_scout_inspect，或改用 name@version 形式的目标。',
    'incompatible-version': '该插件与当前 DSH 版本不兼容；请升级 DSH 或换一个兼容候选。',
    'build-blocked': '安装脚本被安全策略阻止；请检查并通过 approvedBuilds 后重试。',
    'not-bundle': '该包不是 DSH bundle；请换一个候选插件。',
    'already-installed': '插件已安装；如需升级请指定新版本，或先 plugin_scout_remove。',
    'not-found': '找不到该包；核对包名/版本后重试。',
    network: '网络访问失败；检查网络与代理后重试。',
    timeout: '安装超时；稍后重试或检查注册表可达性。',
    'operation-error': '安装过程抛出异常；查看日志后重试。',
    'invalid-name': '请提供要移除的插件名（例如 @scope/pkg）后重试。',
    cancelled: '如仍需安装，请重新发起并确认。',
  }
  if (code && byCode[code]) return byCode[code]
  const application = textOf(p?.application)
  if (application === 'applied') return '可以立即用 plugin_scout_invoke 调用其工具；或用 plugin_scout_list 查看已安装插件。'
  if (application === 'restart-required') return '请重启 DSH 运行时/会话，重启后再调用该插件的工具。'
  if (application === 'overridden') return '核对版本与工具是否生效；确认无误后可直接调用其工具。'
  if (application === 'failed') return '查看错误信息修复后重试；也可以换一个候选插件。'
  if (application === 'cancelled') return '如仍需安装，请重新发起并确认。'
  return '按上面的提示补充参数后重试。'
}

/** 调用建议。 */
function invokeSuggestion(p) {
  if (p?.ok === false) {
    const code = textOf(p?.error?.code)
    if (code === 'unknown-tool') return '从上面的「可用工具」里选择一个，或先 plugin_scout_list 查看已安装插件提供了哪些工具。'
    if (code === 'timeout') return '工具执行超时；可以增大 timeout_ms 后重试，或换用更轻量的工具。'
    if (code === 'invalid-arguments') return '参数无法转成 JSON；检查 arguments 是否包含循环引用或函数值。'
    if (code === 'tools-unavailable') return '当前会话没有可用的 tools 服务；请确认运行时环境后重试。'
    return '检查错误信息与参数后重试，或换一个工具。'
  }
  if (p?.isError === true) return '工具返回了错误输出；检查参数或前置条件后重试。'
  return '调用成功；可以继续用同一工具，或换用其它工具完成后续任务。'
}

/** 自动流程建议。 */
function autoSuggestion(p) {
  if (p?.ok === false) return '根据上面的失败步骤调整任务描述或 confirm 参数后重试。'
  if (isObject(p?.invoke) || isObject(p?.invoked)) return '结果符合预期即可继续后续任务；否则换一个工具或候选插件。'
  return '可以用 plugin_scout_invoke 直接调用已安装插件的工具。'
}

// ---------------------------------------------------------------- 8 个渲染函数

/**
 * 渲染 plugin_scout_status 的 payload。
 * @param {any} payload
 * @returns {string}
 */
export function renderStatus(payload) {
  const p = isObject(payload) ? payload : null
  const suggestion =
    textOf(p?.nextStep) ||
    (p && p.ok === false
      ? '按上面的失败项修复配置后，再运行 plugin_scout_status 复查。'
      : '可以运行 plugin_scout_find { task } 按任务需求发现插件。')

  return safeRender('plugin-scout 状态', suggestion, () => {
    if (!p) return unknownPayload(payload)
    const looksLikeStatus =
      p.ok !== undefined ||
      p.manager !== undefined ||
      p.indexes !== undefined ||
      p.github !== undefined ||
      p.ledger !== undefined ||
      p.runtime !== undefined ||
      p.runtimeVersion !== undefined ||
      p.tools !== undefined ||
      p.version !== undefined
    if (!looksLikeStatus) return unknownPayload(payload)

    const lines = ['## plugin-scout 状态', '']
    lines.push(`- 总体：${p.ok === false ? '❌ 异常' : '✅ 正常'}`)

    const runtime = textOf(p.runtimeVersion) || textOf(p.runtime) || textOf(p.version)
    if (runtime) lines.push(`- 运行时版本：${runtime}`)

    const manager = managerSummary(p.manager)
    if (manager) lines.push(`- 插件管理器：${manager}`)

    const indexes = listOf(p.indexes)
    if (indexes.length > 0) {
      lines.push('- 市场索引：')
      for (const item of indexes) lines.push(`  - ${indexSummary(item)}`)
    }

    if (p.github !== undefined) {
      const github = isObject(p.github) ? p.github : null
      const parts = []
      if (!github) parts.push(textOf(p.github) || '未知')
      else {
        if (github.token === true || github.authenticated === true) parts.push('已配置 token')
        else if (github.token === false) parts.push('未配置 token（限流 60 次/小时）')
        const rate = isObject(github.rate) ? github.rate : github
        const known = rate?.known !== false && rate?.remaining !== null && rate?.remaining !== undefined
        const remaining = Number(rate?.remaining)
        const limit = Number(rate?.limit)
        if (known && Number.isFinite(remaining)) {
          parts.push(`限流剩余 ${remaining}${Number.isFinite(limit) && limit > 0 ? `/${limit}` : ''}`)
        } else {
          parts.push('限流状态未知（尚未发起 GitHub 请求）')
        }
        if (rate?.reset) parts.push(`重置时间 ${formatTime(rate.reset)}`)
        if (github.error) parts.push(`错误：${messageOf(github.error)}`)
      }
      if (parts.length > 0) lines.push(`- GitHub：${parts.join('；')}`)
    }

    if (p.ledger !== undefined) {
      const ledger = p.ledger
      const count = Array.isArray(ledger?.entries)
        ? ledger.entries.length
        : Number.isFinite(Number(ledger?.count))
          ? Number(ledger.count)
          : Array.isArray(ledger)
            ? ledger.length
            : null
      const parts = []
      if (count !== null) parts.push(`已记录 ${count} 个插件`)
      if (isObject(ledger) && textOf(ledger.path)) parts.push(`文件：${textOf(ledger.path)}`)
      if (isObject(ledger) && ledger.error) parts.push(`读取告警：${messageOf(ledger.error)}`)
      lines.push(`- 安装账本（ledger）：${parts.length > 0 ? parts.join('；') : '空'}`)
    }

    if (p.tools !== undefined) {
      const tools = p.tools
      const count = Array.isArray(tools)
        ? tools.length
        : Number.isFinite(Number(tools?.total))
          ? Number(tools.total)
          : Number.isFinite(Number(tools?.count))
            ? Number(tools.count)
            : null
      lines.push(`- 可见工具：${count === null ? '未知' : `${count} 个`}`)
    }

    const messages = listOf(p.warnings).concat(listOf(p.errors))
    if (messages.length > 0) {
      lines.push('', '**提示**：')
      for (const item of messages) lines.push(`- ${errorLine(item)}`)
    }
    return lines.join('\n')
  })
}

/**
 * 渲染 plugin_scout_find 的 payload。
 * @param {any} payload
 * @returns {string}
 */
export function renderFind(payload) {
  const p = isObject(payload) ? payload : null
  const candidates = listOf(p?.candidates)
  const suggestion =
    textOf(p?.nextStep) ||
    (candidates.length > 0
      ? '用 plugin_scout_inspect 查看候选详情，再以 confirm:true 安装最匹配的一个。'
      : '换一种更具体的任务描述重试，或稍后再试（市场索引/GitHub 可能限流）。')

  return safeRender('插件发现结果', suggestion, () => {
    if (!p) return unknownPayload(payload)
    const lines = ['## 插件发现结果', '']

    const task = textOf(p.task) || textOf(p.need?.task)
    if (task) lines.push(`- 任务：${oneLine(task, 200)}`)
    const summary = textOf(p.need?.summary)
    if (summary) lines.push(`- 能力需求：${oneLine(summary, 200)}`)
    const categories = listOf(p.need?.categories).map((item) => textOf(item)).filter(Boolean)
    if (categories.length > 0) lines.push(`- 相关分类：${categories.join('、')}`)

    const sources = listOf(p.sources)
    if (sources.length > 0) {
      lines.push('', '**来源统计**：')
      for (const source of sources) lines.push(`- ${sourceLine(source)}`)
    }

    if (candidates.length === 0) {
      lines.push('', '未找到候选插件。')
    } else {
      lines.push('', `**候选（共 ${candidates.length} 个，按匹配度排序）**：`)
      candidates.forEach((item, index) => {
        const view = candidateView(item)
        const heading = [`${index + 1}. **${view.name}**`]
        if (view.verdictLabel) heading.push(`— ${view.verdictLabel}`)
        if (view.score !== null) heading.push(`（${view.score} 分）`)
        lines.push('', heading.join(' '))
        const facts = []
        if (view.stars !== null) facts.push(`⭐ ${view.stars}`)
        if (view.updatedAt) facts.push(`更新于 ${formatTime(view.updatedAt)}`)
        if (view.score !== null) facts.push(`评分 ${view.score}`)
        if (facts.length > 0) lines.push(`   - ${facts.join(' · ')}`)
        if (view.description) lines.push(`   - ${view.description}`)
        if (view.deltaTools.length > 0) {
          lines.push(`   - 新增工具：${view.deltaTools.map((name) => `\`${name}\``).join('、')}`)
        }
        if (view.reasons.length > 0) lines.push(`   - 评分理由：${view.reasons.slice(0, 3).join('；')}`)
        if (view.risks.length > 0) lines.push(`   - ⚠️ 风险：${view.risks.slice(0, 3).join('；')}`)
        if (view.installSpec) lines.push(`   - 安装规格：\`${view.installSpec}\``)
      })
    }

    const errors = listOf(p.errors)
    if (errors.length > 0) {
      lines.push('', '**抓取告警**：')
      for (const item of errors) lines.push(`- ${errorLine(item)}`)
    }

    return lines.join('\n')
  })
}

/**
 * 渲染 plugin_scout_inspect 的 payload（Inspection 或 { inspection, score }）。
 * @param {any} payload
 * @returns {string}
 */
export function renderInspect(payload) {
  const raw = isObject(payload) ? payload : null
  const inspection = isObject(raw?.inspection) ? raw.inspection : raw
  const scoreObject = isObject(raw?.score) ? raw.score : isObject(inspection?.score) ? inspection.score : null

  const looksLikeInspection = isObject(inspection) && Boolean(
    textOf(inspection.fullName) ||
      textOf(inspection.id) ||
      isObject(inspection.pkg) ||
      Array.isArray(inspection.declaredTools) ||
      textOf(inspection.installSpec) ||
      Array.isArray(inspection.patchFiles) ||
      isObject(inspection.security),
  )

  const suggestion = (() => {
    if (textOf(raw?.nextStep)) return textOf(raw.nextStep)
    if (looksLikeInspection && textOf(inspection.installSpec)) {
      return `确认无误后执行 plugin_scout_install { target: "${textOf(inspection.installSpec)}", confirm: true } 安装。`
    }
    if (looksLikeInspection) return '该插件缺少可用安装规格；请核对包名/版本，或换用其它候选。'
    return '检查失败；请换一个候选，或核对 inspect 目标后重试。'
  })()

  return safeRender('插件检查', suggestion, () => {
    if (!looksLikeInspection) {
      const error = isObject(raw?.error) ? raw.error : null
      if (error) {
        return [
          '## 插件检查失败',
          '',
          `- 错误码：\`${textOf(error.code) || 'unknown'}\``,
          `- 原因：${oneLine(error.message, 400) || '未知'}`,
        ].join('\n')
      }
      return unknownPayload(payload)
    }

    const title = textOf(inspection.fullName) || textOf(inspection.id) || textOf(inspection.pkg?.name) || '未知插件'
    const lines = [`## 插件检查：${title}`, '']

    lines.push(`- 结果：${inspection.ok === false ? '❌ 失败' : '✅ 通过'}`)
    if (textOf(inspection.sourceKind)) lines.push(`- 来源类型：${textOf(inspection.sourceKind)}`)
    if (textOf(inspection.version)) lines.push(`- 版本：${textOf(inspection.version)}`)
    if (textOf(inspection.commit)) lines.push(`- 提交：\`${textOf(inspection.commit).slice(0, 12)}\``)
    if (textOf(inspection.packageDir)) lines.push(`- 包目录：${textOf(inspection.packageDir)}`)
    lines.push(`- 是否 bundle：${inspection.isBundle === true ? '✅ 是' : inspection.isBundle === false ? '❌ 否（不可安装）' : '未知'}`)
    if (textOf(inspection.installSpec)) lines.push(`- 安装规格：\`${textOf(inspection.installSpec)}\``)

    if (isObject(inspection.pkg)) {
      const pkg = inspection.pkg
      lines.push('', '**package.json 关键字段**：')
      if (textOf(pkg.name)) lines.push(`- 名称：${textOf(pkg.name)}`)
      if (textOf(pkg.version)) lines.push(`- 版本：${textOf(pkg.version)}`)
      if (textOf(pkg.description)) lines.push(`- 描述：${oneLine(pkg.description, 300)}`)
      if (textOf(pkg.license)) lines.push(`- 许可证：${textOf(pkg.license)}`)
      if (isObject(pkg.engines) && textOf(pkg.engines.dsh)) lines.push(`- engines.dsh：${textOf(pkg.engines.dsh)}`)
    }

    const declaredTools = stringList(inspection.declaredTools)
    const toolRows = listOf(inspection.tools)
    if (declaredTools.length > 0) {
      lines.push('', `**声明工具（${declaredTools.length} 个）**：`)
      for (const name of declaredTools) {
        const row = toolRows.find((item) => isObject(item) && (textOf(item.module) === name || textOf(item.name) === name))
        lines.push(`- \`${name}\`${row && textOf(row.id) ? `（id：${textOf(row.id)}）` : ''}`)
      }
    } else {
      lines.push('', '**声明工具**：未声明。')
    }

    if (isObject(inspection.security)) {
      const level = textOf(inspection.security.level) || 'unknown'
      const levelLabel = level === 'ok' ? '✅ 通过' : level === 'warn' ? '⚠️ 有告警' : level === 'risk' ? '⛔ 有风险' : level
      lines.push('', `**安全检查**：${levelLabel}`)
      for (const flag of listOf(inspection.security.flags)) {
        if (!isObject(flag)) continue
        const severity = textOf(flag.severity) || 'info'
        const code = textOf(flag.code) || 'flag'
        const text = oneLine(flag.text || safeStringify(flag), 300)
        const evidence = textOf(flag.evidence)
        lines.push(`- [${severity}] ${code}：${text}${evidence ? `（证据：${oneLine(evidence, 120)}）` : ''}`)
      }
    }

    const patchFiles = listOf(inspection.patchFiles)
    if (patchFiles.length > 0) {
      lines.push('', `**补丁文件（${patchFiles.length} 个）**：`)
      for (const file of patchFiles) {
        const path = textOf(file?.path) || '（未知路径）'
        if (file?.error) lines.push(`- ${path}：❌ ${oneLine(file.error, 200)}`)
        else {
          const rowCount = listOf(file?.rows).length
          lines.push(`- ${path}：${rowCount} 行${Array.isArray(file?.tools) && file.tools.length > 0 ? `，工具 ${stringList(file.tools).join('、')}` : ''}`)
        }
      }
    }

    if (isObject(inspection.compatibility)) {
      const compatibility = inspection.compatibility
      lines.push('', '**兼容性**：' + (compatibility.ok === true ? '✅ 兼容' : compatibility.ok === false ? `❌ ${oneLine(compatibility.reason || '不兼容', 200)}` : '未知'))
    }

    if (Array.isArray(inspection.notes) && inspection.notes.length > 0) {
      lines.push('', '**备注**：')
      for (const note of inspection.notes) lines.push(`- ${oneLine(note, 300)}`)
    }

    const fetchErrors = listOf(inspection.fetchErrors)
    if (fetchErrors.length > 0) {
      lines.push('', '**抓取失败**：')
      for (const file of fetchErrors) {
        lines.push(`- ${textOf(file?.path) || '未知文件'}：${oneLine(file?.message, 200) || '未知错误'}`)
      }
    }

    if (scoreObject) {
      lines.push('', '**评分**：')
      const total = Number(scoreObject.total)
      if (Number.isFinite(total)) lines.push(`- 总分：${total}`)
      if (textOf(scoreObject.verdict)) lines.push(`- 判定：${VERDICT_LABELS[textOf(scoreObject.verdict)] ?? textOf(scoreObject.verdict)}`)
      const deltaTools = stringList(scoreObject.deltaTools)
      if (deltaTools.length > 0) lines.push(`- 新增工具：${deltaTools.map((name) => `\`${name}\``).join('、')}`)
    }

    return lines.join('\n')
  })
}

/**
 * 渲染 plugin_scout_install 的 payload（InstallResult）。
 * @param {any} payload
 * @returns {string}
 */
export function renderInstall(payload) {
  const p = isObject(payload) ? payload : null
  const suggestion = textOf(p?.nextStep) || installSuggestion(p)

  return safeRender('插件安装结果', suggestion, () => {
    if (!p) return unknownPayload(payload)
    const looksLikeInstall =
      p.ok !== undefined ||
      p.application !== undefined ||
      p.bundle !== undefined ||
      p.ledger !== undefined ||
      p.error !== undefined ||
      p.packageResult !== undefined
    if (!looksLikeInstall) return unknownPayload(payload)

    const application = textOf(p.application) || (p.ok === true ? 'applied' : p.ok === false ? 'failed' : '')
    const label = APPLICATION_LABELS[application] ?? (application || '未知状态')
    const mark = p.ok === false ? '❌ 失败' : p.ok === true ? '✅ 成功' : 'ℹ️ 未执行'
    const lines = ['## 插件安装结果', '']
    lines.push(`- 结果：${mark}（${label}）`)
    if (application) lines.push(`- application：\`${application}\``)
    if (textOf(p.bundle)) lines.push(`- 插件：${textOf(p.bundle)}`)
    if (textOf(p.version)) lines.push(`- 版本：${textOf(p.version)}`)
    if (Number.isFinite(Number(p.score))) lines.push(`- 评分：${Number(p.score)}`)

    if (isObject(p.ledger)) {
      lines.push('', '**已写入安装账本（ledger）**：')
      for (const line of ledgerLines(p.ledger)) lines.push(line)
    }

    if (p.error) {
      lines.push('', `**错误**：\`${textOf(p.error.code) || 'unknown'}\` ${oneLine(p.error.message, 400)}`)
    }

    if (p.packageResult !== undefined && isObject(p.packageResult) && Object.keys(p.packageResult).length > 0) {
      lines.push('', '**管理器返回**：', '', jsonBlock(p.packageResult, 2000))
    }

    return lines.join('\n')
  })
}

/** 从 content 数组里提取文本（渲染用，不校验 type）。 */
function extractRenderText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => (isObject(part) && part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n')
}

/**
 * 渲染 plugin_scout_invoke 的 payload。
 * @param {any} payload
 * @returns {string}
 */
export function renderInvoke(payload) {
  const p = isObject(payload) ? payload : null
  const suggestion = textOf(p?.nextStep) || invokeSuggestion(p)

  return safeRender('工具调用结果', suggestion, () => {
    if (!p) return unknownPayload(payload)
    const looksLikeInvoke =
      p.ok !== undefined ||
      p.tool !== undefined ||
      p.text !== undefined ||
      p.content !== undefined ||
      p.error !== undefined ||
      p.available !== undefined ||
      p.isError !== undefined
    if (!looksLikeInvoke) return unknownPayload(payload)

    const ok = p.ok !== false
    const lines = ['## 工具调用结果', '']
    lines.push(`- 结果：${ok ? '✅ 成功' : '❌ 失败'}`)
    if (textOf(p.tool)) lines.push(`- 工具：\`${textOf(p.tool)}\``)
    if (p.isError === true) lines.push('- 工具报告错误：⚠️ 是（下方是工具自身的错误输出）')

    const output = textOf(p.text) || extractRenderText(p.content)
    if (output) {
      lines.push('', '**输出**：', '', '```text', truncate(output, 6000), '```')
    } else if (ok) {
      lines.push('', '_（工具没有返回文本输出）_')
    }

    if (p.error) {
      lines.push('', `**错误**：\`${textOf(p.error.code) || 'unknown'}\` ${oneLine(p.error.message, 400)}`)
    }

    const available = stringList(p.available)
    if (available.length > 0) {
      lines.push('', '**可用工具**：')
      for (const name of available.slice(0, 30)) lines.push(`- \`${name}\``)
    }

    return lines.join('\n')
  })
}

/**
 * 渲染 plugin_scout_auto 的 payload。
 * @param {any} payload
 * @returns {string}
 */
export function renderAuto(payload) {
  const p = isObject(payload) ? payload : null
  const suggestion = textOf(p?.nextStep) || autoSuggestion(p)

  return safeRender('自动发现与调用', suggestion, () => {
    if (!p) return unknownPayload(payload)
    const looksLikeAuto =
      p.ok !== undefined ||
      p.task !== undefined ||
      p.install !== undefined ||
      p.installed !== undefined ||
      p.invoke !== undefined ||
      p.invoked !== undefined ||
      p.steps !== undefined ||
      p.candidates !== undefined
    if (!looksLikeAuto) return unknownPayload(payload)

    const lines = ['## 自动发现与调用', '']
    lines.push(`- 结果：${p.ok === false ? '❌ 未完成' : '✅ 完成'}`)
    if (textOf(p.task)) lines.push(`- 任务：${oneLine(p.task, 200)}`)

    const install = isObject(p.install) ? p.install : isObject(p.installed) ? p.installed : null
    if (install) {
      const label = textOf(install.bundle) || textOf(install.name) || '（未知插件）'
      const state = APPLICATION_LABELS[textOf(install.application)] ?? (install.ok === false ? '失败' : '已安装')
      const extra = []
      if (textOf(install.version)) extra.push(`版本 ${textOf(install.version)}`)
      if (Number.isFinite(Number(install.score))) extra.push(`评分 ${Number(install.score)}`)
      lines.push(`- 安装：${install.ok === false ? '❌' : '✅'} ${label}（${state}${extra.length > 0 ? `，${extra.join('，')}` : ''}）`)
      if (install.error) {
        lines.push(`  - 安装错误：\`${textOf(install.error.code) || 'unknown'}\` ${oneLine(install.error.message, 300)}`)
      }
    }

    const invoke = isObject(p.invoke) ? p.invoke : isObject(p.invoked) ? p.invoked : null
    if (invoke) {
      const label = textOf(invoke.tool) || textOf(invoke.name) || '（未知工具）'
      const ok = invoke.ok !== false
      const length = (textOf(invoke.text) || extractRenderText(invoke.content)).length
      lines.push(`- 调用：${ok ? '✅' : '❌'} \`${label}\`${length > 0 ? `，输出 ${length} 字符` : ''}`)
      if (invoke.error) {
        lines.push(`  - 调用错误：\`${textOf(invoke.error.code) || 'unknown'}\` ${oneLine(invoke.error.message, 300)}`)
      }
    }

    const steps = listOf(p.steps)
    if (steps.length > 0) {
      lines.push('', '**执行步骤**：')
      steps.forEach((step, index) => lines.push(`${index + 1}. ${autoStepLine(step)}`))
    }

    const candidates = listOf(p.candidates)
    if (candidates.length > 0) {
      lines.push('', `**候选（共 ${candidates.length} 个）**：`)
      for (const item of candidates.slice(0, 8)) {
        const view = candidateView(item)
        const suffix = view.score !== null ? `（${view.score} 分${view.verdictLabel ? `，${view.verdictLabel}` : ''}）` : ''
        lines.push(`- ${view.name}${suffix}`)
      }
    }

    return lines.join('\n')
  })
}

/** 列表行视图。 */
function listItemView(item) {
  if (!isObject(item)) {
    return { name: cell(item), version: '—', score: '—', verdict: '—', uses: '—', lastUsedAt: '—' }
  }
  const name = textOf(item.name) || textOf(item.id) || textOf(item.fullName) || textOf(item.bundle) || '—'
  const version = textOf(item.version) || '—'
  const score = Number.isFinite(Number(item.score)) ? String(Math.round(Number(item.score))) : '—'
  const verdictText = textOf(item.verdict)
  const verdict = VERDICT_LABELS[verdictText] ?? (verdictText || '—')
  const uses = Number.isFinite(Number(item.uses)) ? String(Number(item.uses)) : '—'
  const lastUsedAt = item.lastUsedAt
    ? formatTime(item.lastUsedAt)
    : item.installedAt
      ? `安装于 ${formatTime(item.installedAt)}`
      : '—'
  return {
    name: cell(name, 60),
    version: cell(version, 20),
    score,
    verdict: cell(verdict, 20),
    uses,
    lastUsedAt: cell(lastUsedAt, 40),
  }
}

/**
 * 渲染 plugin_scout_list 的 payload（bundles 或 ledger entries）。
 * @param {any} payload
 * @returns {string}
 */
export function renderList(payload) {
  const p = isObject(payload) ? payload : null
  const bundles = listOf(p?.bundles)
  const entries = bundles.length > 0 ? bundles : listOf(p?.entries)
  const suggestion =
    textOf(p?.nextStep) ||
    (entries.length > 0
      ? '可以用 plugin_scout_invoke 调用已安装插件的工具；不需要的用 plugin_scout_remove 移除。'
      : '先用 plugin_scout_find + plugin_scout_install 安装一个插件。')

  return safeRender('已安装插件', suggestion, () => {
    if (!p) return unknownPayload(payload)
    const looksLikeList = p.bundles !== undefined || p.entries !== undefined || p.warnings !== undefined || p.count !== undefined
    if (!looksLikeList) return unknownPayload(payload)

    const lines = ['## 已安装插件', '']
    lines.push(`- 数量：${entries.length}`)

    const warnings = stringList(p.warnings)
    if (warnings.length > 0) {
      lines.push('', '**提示**：')
      for (const warning of warnings) lines.push(`- ${oneLine(warning, 300)}`)
    }

    if (entries.length === 0) {
      lines.push('', '暂无已安装插件。')
      return lines.join('\n')
    }

    lines.push('', '| # | 名称 | 版本 | 评分 | 判定 | 使用 | 最近使用 |', '|---|---|---|---|---|---|---|')
    entries.forEach((item, index) => {
      const view = listItemView(item)
      lines.push(`| ${index + 1} | ${view.name} | ${view.version} | ${view.score} | ${view.verdict} | ${view.uses} | ${view.lastUsedAt} |`)
    })
    return lines.join('\n')
  })
}

/**
 * 渲染 plugin_scout_remove 的 payload（InstallResult）。
 * @param {any} payload
 * @returns {string}
 */
export function renderRemove(payload) {
  const p = isObject(payload) ? payload : null
  const suggestion =
    textOf(p?.nextStep) ||
    (p?.ok === false
      ? '核对插件名后重试；如果插件并未安装，可先用 plugin_scout_list 查看。'
      : '如需要可重新安装该插件；其 ledger 记录已同步清理。')

  return safeRender('插件移除结果', suggestion, () => {
    if (!p) return unknownPayload(payload)
    const looksLikeRemove =
      p.ok !== undefined || p.application !== undefined || p.bundle !== undefined || p.name !== undefined || p.error !== undefined
    if (!looksLikeRemove) return unknownPayload(payload)

    const application = textOf(p.application) || (p.ok === false ? 'failed' : 'applied')
    const label = application === 'applied' ? '已移除' : APPLICATION_LABELS[application] ?? application
    const lines = ['## 插件移除结果', '']
    lines.push(`- 结果：${p.ok === false ? '❌ 失败' : '✅ 成功'}（${label}）`)
    const bundle = textOf(p.bundle) || textOf(p.name)
    if (bundle) lines.push(`- 插件：${bundle}`)
    if (p.error) lines.push('', `**错误**：\`${textOf(p.error.code) || 'unknown'}\` ${oneLine(p.error.message, 400)}`)
    return lines.join('\n')
  })
}
