/**
 * 任务拆分：启发式拆分（离线可用、确定性）+ LLM 拆分 + 校验 + Markdown 渲染。
 * 纯函数模块：不读文件、不发网络请求、不打印日志；LLM 由调用方以 Lane 形式注入。
 */
import { clamp, KIND_LABELS, TASK_KINDS } from './types.mjs'
import { sideWeights } from './weights.mjs'
import { approxCharRequirement } from './output-constraints.mjs'

const DEFAULT_MAX_SUBTASKS = 8
/** 识别不到结构时使用的通用五段模板。 */
const DEFAULT_TEMPLATE = ['需求理解', '核心分析', '方案设计', '风险与验证', '中文成稿']

const SUMMARY_PATTERN = /汇总|总结|成稿|终稿|最终报告|总报告|总稿|定稿|合并|收尾/
const POLISH_PATTERN = /润色|排版|格式整理|美化|校对/
const BOOST_PATTERN = /必须|务必|核心|关键|最重要|优先/
const OPTIONAL_PATTERN = /可选|附加|附录|补充说明|次要|顺带/

/** 类型识别规则，按优先级从高到低匹配。 */
const KIND_RULES = [
  ['translation', /翻译|译成|译为|中译英|英译中|translate/i],
  ['review', /审查|评审|风险|漏洞|隐患|复核|审计|合规|把关|检查|review/i],
  ['factcheck', /事实|核查|核对|查证|引用|出处|来源|真伪|数据验证|fact/i],
  ['long_context', /通读|长文|全文|长文档|资料|背景|文献|上下文|研读|仔细阅读/],
  ['coding', /实现|代码|编码|开发|编写|重构|调试|修复|接口|\bAPI\b|单元测试|部署|算法|脚本/i],
  ['ideation', /创意|点子|头脑风暴|灵感|构思|起名|命名|slogan|brainstorm/i],
  ['writing', /写作|撰写|文案|报告|总结|成稿|稿|润色|摘要|宣传|介绍|新闻|公文|营销/],
  ['analysis', /分析|拆解|梳理|评估|对比|调研|研究|归纳|理解|需求|设计|方案|规划|定位|诊断/],
]

/** 行首的显式编号 / 标题 / 清单标记。 */
const LINE_MARK_RE = /^\s*(?:#{1,6}\s+|[-*+]\s+\[[ xX]\]\s*|[-*+]\s+|\d{1,2}\s*[.、)）:：]\s*|[（(]\s*\d{1,2}\s*[)）]\s*)/
/** 行内编号标记（用于「1. 梳理需求；2. 实现代码」这种单行写法）。 */
const INLINE_MARK_SPLIT_RE = /(?:^|[\s；;，,。：:])(?:\d{1,2}\s*[.、)）:：](?!\d)|[（(]\s*\d{1,2}\s*[)）])/g
const LIST_MARK = /^\s*(?:[-*+]|\d{1,2}[.、)）])\s+/

/** 简单字符串散列，用于生成可复现的计划 id。 */
function hashText(text) {
  const source = String(text ?? '')
  let hash = 5381
  for (let i = 0; i < source.length; i++) {
    hash = ((hash * 33) ^ source.charCodeAt(i)) >>> 0
  }
  return hash.toString(36)
}

function charCountOf(text) {
  return Array.from(String(text ?? '')).length
}

/** 清洗单条要求的文本：去编号、去首尾标点。 */
function cleanItemText(raw) {
  let text = String(raw ?? '').replace(/\r/g, ' ').trim()
  text = text.replace(/^[\s；;，,。、:：\-–—]+/g, '').replace(/[\s；;，,。、:：\-–—]+$/g, '')
  text = text.replace(/^(?:\d{1,2}\s*[.、)）:：]|[（(]\s*\d{1,2}\s*[)）])\s*/, '')
  text = text.replace(/^[一二三四五六七八九十]+\s*[、.．)）]\s*/, '')
  return text.trim()
}

/** 把一段文字压成适合做子任务标题的短句。 */
function toTitle(text, max = 60) {
  const clean = cleanItemText(String(text ?? '').replace(/\s+/g, ' '))
  const chars = Array.from(clean)
  if (chars.length <= max) return clean
  const head = chars.slice(0, max).join('')
  const cut = head.replace(/[，,；;。.、][^，,；;。.、]*$/, '').trim()
  return cut || head
}

/** 解析行内编号清单，如「1. 梳理需求；2. 实现代码」。 */
function extractInlineNumbered(text) {
  const parts = String(text ?? '').split(INLINE_MARK_SPLIT_RE)
  if (parts.length < 3) return []
  // 编号前的引导语（如「项目：」「步骤如下：」）只当背景，不作为子任务
  const items = []
  for (let i = 1; i < parts.length; i++) {
    const body = cleanItemText(parts[i])
    if (body) items.push(toTitle(body))
  }
  return items.length >= 2 ? items : []
}

/** 解析按行的编号 / 标题 / 清单。 */
function extractLineItems(text) {
  const items = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const mark = line.match(LINE_MARK_RE)
    if (!mark) continue
    const body = cleanItemText(line.slice(mark[0].length))
    if (body) items.push(toTitle(body))
  }
  return items.length >= 2 ? items : []
}

/** 解析用中文分号 / 换行分隔的多段要求。 */
function extractSeparatedItems(text) {
  const parts = String(text ?? '').split(/[；;\n]+/).map(part => part.trim()).filter(Boolean)
  if (parts.length < 2) return []
  const substantive = parts.filter(part => charCountOf(part) >= 4)
  if (substantive.length < 2) return []
  return substantive.map(part => toTitle(part))
}

/** 依次尝试：显式编号清单 → 分号/换行分段 → 通用模板。 */
function detectStructure(taskText) {
  const inline = extractInlineNumbered(taskText)
  if (inline.length >= 2) return { items: inline, source: 'numbered' }
  const lines = extractLineItems(taskText)
  if (lines.length >= 2) return { items: lines, source: 'numbered' }
  const separated = extractSeparatedItems(taskText)
  if (separated.length >= 2) return { items: separated, source: 'separator' }
  return { items: [], source: 'template' }
}

/** 推断子任务类型。 */
function inferKind(title, taskText = '') {
  const haystack = String(title ?? '')
  for (const [kind, pattern] of KIND_RULES) {
    if (pattern.test(haystack)) return kind
  }
  // 标题没有信号时，退一步看整条任务；但仍以标题为准，避免整条任务关键词污染
  if (!haystack && taskText) {
    for (const [kind, pattern] of KIND_RULES) {
      if (pattern.test(String(taskText))) return kind
    }
  }
  return 'other'
}

/** 推断子任务重要度 1..5：含关键语、位置靠前提高；润色/可选类降低。 */
function inferWeight(title, index) {
  let weight = 3
  if (BOOST_PATTERN.test(title)) weight += 1
  if (/最重要|最关键|最优先/.test(title)) weight = 5
  if (index < 2) weight += 1
  if (POLISH_PATTERN.test(title)) weight -= 1
  if (OPTIONAL_PATTERN.test(title)) weight -= 1
  return Math.round(clamp(weight, 1, 5, 3))
}

/** 推断是否需要通读长材料。 */
function inferNeedsLongContext(kind, title) {
  if (kind === 'long_context') return true
  return /通读|全文|长文|长材料|背景资料|文献|上下文/.test(String(title ?? ''))
}

/** 推断是否要求中文产出（仅显式要求英文输出时例外）。 */
function inferZhOutput(title) {
  return !/中译英|译成英|译为英|输出英文|英文版|英文稿/.test(String(title ?? ''))
}

/** 生成自包含的子任务 prompt。单步任务必须直接交付成品，不能退化成需求分析。 */
function buildSubtaskPrompt({ taskText, title, index, total, kind, weight, needsLongContext, zhOutput }) {
  const kindLabel = KIND_LABELS[kind] || '通用'
  const direct = total === 1
  const lengthReq = direct ? approxCharRequirement(taskText) : null
  const lines = [
    '【总任务】',
    String(taskText ?? '').trim() || '（未提供任务描述）',
    '',
    '【本步目标】',
    '第 ' + (index + 1) + '/' + total + ' 步：' + title + '（类型：' + kindLabel + '｜重要度：' + weight + '/5）',
    direct
      ? '本步就是完整任务：直接交付用户要求的最终成品，不要改写为需求理解、任务分析、计划或报告模板。'
      : '只聚焦本步，不要重复其它步骤的工作。',
    '',
    '【前置产出】',
    '{{PREVIOUS}}',
    '如果没有前置产出（本步不依赖其它步骤），直接开始即可。',
  ]
  if (needsLongContext) {
    lines.push('', '【上下文提示】', '本步涉及长材料，请先通读再下结论，必要时引用原文要点。')
  }
  lines.push('', '【产出要求：Markdown、简体中文】')
  if (direct) {
    lines.push(
      '- 严格服从【总任务】的语言、格式、篇幅、条数与内容要求，这些要求优先于任何通用模板；',
      '- 只输出最终成品，不展示规划、推理、自我提示或执行过程；',
      '- 除非用户明确要求，不添加任务回显、分歧表、出处表、假设清单或额外章节。',
    )
    if (lengthReq) {
      lines.push('- 篇幅硬约束：去除 Markdown 标记和空白后的正文须为 ' + lengthReq.min + '～' + lengthReq.max + ' 字；写完自行核对，超出就压缩后再输出。')
    }
  } else {
    lines.push(
      '- 用 Markdown 组织内容，标题层级清晰，便于直接进入终稿；',
      '- 篇幅与重要度匹配（重要度 ' + weight + '/5）；',
      '- 给出可执行的结论与关键细节，不罗列思考过程；',
      '- 信息不足时明确写出假设与待确认项。',
    )
  }
  if (!zhOutput) {
    lines.push('- 若目标语言不是中文，正文可用目标语言，但解释仍用简体中文。')
  }
  return lines.join('\n')
}

/** 保证 prompt 自包含：缺哪个模块就补哪个。 */
function ensurePrompt({ prompt, taskText, title, index, total, kind, weight, needsLongContext, zhOutput }) {
  const source = String(prompt ?? '').trim()
  const hasAll = ['【总任务】', '【本步目标】', '【前置产出】', '【产出要求：Markdown、简体中文】']
    .every(marker => source.includes(marker))
  if (hasAll) {
    if (source.includes('{{PREVIOUS}}')) return source
    return source.replace('【前置产出】', '【前置产出】\n{{PREVIOUS}}')
  }
  const canonical = buildSubtaskPrompt({ taskText, title, index, total, kind, weight, needsLongContext, zhOutput })
  return source ? canonical + '\n\n【模型补充要求】\n' + source : canonical
}

/** 取第一行非空文本。 */
function firstLine(text) {
  const line = String(text ?? '').split(/\r?\n/).map(item => item.trim()).find(Boolean) || ''
  return line.replace(/^#{1,6}\s+/, '').replace(/^[\-*+>]+\s*/, '').trim()
}

function deriveTitle(taskText) {
  const clean = firstLine(taskText).replace(/^\d{1,2}\s*[.、)）:：]\s*/, '').trim()
  const chars = Array.from(clean || '未命名任务')
  return chars.length > 40 ? chars.slice(0, 40).join('') + '…' : (clean || '未命名任务')
}

function deriveGoal(taskText) {
  const sentence = String(taskText ?? '')
    .split(/[。；;\n]/)
    .map(item => item.trim().replace(/^\d{1,2}\s*[.、)）:：]\s*/, '').replace(/^[（(]\s*\d{1,2}\s*[)）]\s*/, ''))
    .find(Boolean) || ''
  const chars = Array.from(sentence)
  return chars.length > 80 ? chars.slice(0, 80).join('') + '…' : (sentence || '完成用户任务')
}

function cleanPlanText(value, max = 80) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim().replace(/^#{1,6}\s+/, '')
  const chars = Array.from(text)
  return chars.length > max ? chars.slice(0, max).join('') + '…' : text
}

/** 子任务去重时使用的标题键。 */
function titleKey(title) {
  return String(title ?? '').toLowerCase().replace(/[\s，,。.；;：:！!？?、（）()【】\[\]]/g, '')
}

function nextFreeId(used) {
  let index = 1
  while (used.has('T' + index)) index += 1
  return 'T' + index
}

/** 解析 maxSubtasks：opts 优先，其次 config，最后默认 8。 */
function resolveMaxSubtasks(opts) {
  const candidates = [
    opts?.maxSubtasks,
    opts?.config?.limits?.maxSubtasks,
    opts?.config?.planner?.maxSubtasks,
  ]
  for (const value of candidates) {
    if (Number.isFinite(value) && value >= 1) return Math.min(50, Math.floor(value))
  }
  return DEFAULT_MAX_SUBTASKS
}

/** 规范化类型：英文 kind、中文标签、常见别名都接受，非法回落 other。 */
function normalizeKind(value) {
  const text = String(value ?? '').trim()
  const lower = text.toLowerCase()
  if (TASK_KINDS.includes(lower)) return lower
  const byLabel = Object.keys(KIND_LABELS).find(key => KIND_LABELS[key] === text)
  if (byLabel) return byLabel
  const alias = {
    代码: 'coding', 编码: 'coding', 实现: 'coding', 工程: 'coding',
    审查: 'review', 评审: 'review', 风险: 'review',
    写作: 'writing', 文案: 'writing', 总结: 'writing', 报告: 'writing',
    分析: 'analysis', 拆解: 'analysis',
    翻译: 'translation', 创意: 'ideation', 头脑风暴: 'ideation',
    事实核查: 'factcheck', 核查: 'factcheck',
    长文: 'long_context', 通读: 'long_context', 长文通读: 'long_context',
  }
  return alias[text] || 'other'
}

/** 规范化重要度：接受数字或字符串，夹取到 1..5。 */
function normalizeWeight(value) {
  let number = value
  if (typeof number === 'string') {
    const matched = number.match(/\d+(?:\.\d+)?/)
    number = matched ? Number(matched[0]) : NaN
  }
  if (!Number.isFinite(number)) return 3
  return Math.round(clamp(number, 1, 5, 3))
}

/** 规范化依赖列表：数组或分隔字符串。 */
function normalizeDepList(value) {
  if (Array.isArray(value)) return value.map(item => String(item ?? '').trim()).filter(Boolean)
  if (typeof value === 'string') {
    return value.split(/[,，;；、\s]+/).map(item => item.trim()).filter(Boolean)
  }
  return []
}

/** 把任意来源的子任务规范成内部结构。 */
function normalizeRawSubtask(raw) {
  if (typeof raw === 'string') {
    const title = toTitle(raw)
    return {
      id: '', title, prompt: '', kind: inferKind(title),
      weight: 3, dependsOn: [], needsLongContext: false, zhOutput: true, deliverables: [],
    }
  }
  const source = raw && typeof raw === 'object' ? raw : {}
  const title = toTitle(source.title ?? source.name ?? source.step ?? source.summary ?? '')
  const prompt = String(source.prompt ?? source.instruction ?? source.description ?? source.detail ?? '').trim()
  const kind = source.kind !== undefined ? normalizeKind(source.kind) : inferKind(title, prompt)
  return {
    id: String(source.id ?? '').trim(),
    title,
    prompt,
    kind,
    weight: normalizeWeight(source.weight),
    dependsOn: normalizeDepList(source.dependsOn ?? source.depends_on ?? source.blockedBy),
    needsLongContext: source.needsLongContext === undefined
      ? inferNeedsLongContext(kind, title)
      : Boolean(source.needsLongContext),
    zhOutput: source.zhOutput === undefined ? inferZhOutput(title) : Boolean(source.zhOutput),
    deliverables: Array.isArray(source.deliverables)
      ? source.deliverables.map(item => String(item ?? '').trim()).filter(Boolean)
      : [],
  }
}

/** 去掉依赖里的环（发现环时丢掉后指向的那条边）。 */
function breakCycles(subtasks) {
  const byId = new Map(subtasks.map(item => [item.id, item]))
  const state = new Map()
  const visit = (id) => {
    const status = state.get(id)
    if (status === 1) return true
    if (status === 2) return false
    state.set(id, 1)
    const node = byId.get(id)
    if (node) {
      const kept = []
      for (const dep of node.dependsOn) {
        if (!byId.has(dep) || dep === id) continue
        if (visit(dep)) continue
        if (!kept.includes(dep)) kept.push(dep)
      }
      node.dependsOn = kept
    }
    state.set(id, 2)
    return false
  }
  for (const item of subtasks) visit(item.id)
}

/**
 * 启发式拆分：纯函数、确定性（计划 id 由任务文本散列得到）。
 * opts 支持 { config, maxSubtasks, title, goal }。
 */
export function planHeuristic(task, opts = {}) {
  const taskText = String(task ?? '').trim()
  const structure = detectStructure(taskText)
  const maxSubtasks = resolveMaxSubtasks(opts)
  // 短而明确的任务直接让双模型完成同一成品；显式清单仍按用户结构拆分。
  const direct = !structure.items.length && (maxSubtasks === 1 || charCountOf(taskText) <= 240)
  const items = structure.items.length
    ? structure.items
    : (direct ? [deriveTitle(taskText) || '直接完成用户任务'] : DEFAULT_TEMPLATE.slice())
  const picked = items.slice(0, maxSubtasks)
  const total = picked.length
  const subtasks = picked.map((title, index) => {
    const kind = inferKind(title, taskText)
    const weight = inferWeight(title, index)
    const needsLongContext = inferNeedsLongContext(kind, title)
    const zhOutput = inferZhOutput(title)
    return {
      id: 'T' + (index + 1),
      title,
      prompt: buildSubtaskPrompt({
        taskText, title, index, total, kind, weight, needsLongContext, zhOutput,
      }),
      kind,
      weight,
      dependsOn: [],
      needsLongContext,
      zhOutput,
      deliverables: [],
    }
  })
  // 「汇总/成稿/最终报告」类依赖其它所有子任务
  for (const subtask of subtasks) {
    if (SUMMARY_PATTERN.test(subtask.title) && total > 1) {
      subtask.dependsOn = subtasks.filter(item => item.id !== subtask.id).map(item => item.id)
    }
  }
  const structured = structure.source !== 'template'
  const derivedTitle = structured && picked.length >= 2
    ? toTitle(picked[0], 24) + ' 等 ' + picked.length + ' 项任务'
    : deriveTitle(taskText)
  const derivedGoal = structured && picked.length >= 2
    ? '分 ' + picked.length + ' 步完成：' + picked.map(item => toTitle(item, 20)).join(' → ')
    : deriveGoal(taskText)
  const plan = {
    id: 'plan-' + hashText(taskText),
    task: taskText,
    title: cleanPlanText(opts?.title, 80) || derivedTitle,
    goal: cleanPlanText(opts?.goal, 120) || derivedGoal,
    subtasks,
    meta: { planner: 'heuristic', createdAt: Date.now(), notes: [] },
  }
  return validatePlan(plan, opts)
}

/** 校验/修补计划：补 id、去重、裁到 maxSubtasks、夹取 weight、kind 回落 other、依赖只留存在 id 且去环。 */
export function validatePlan(plan, opts = {}) {
  const source = plan && typeof plan === 'object' ? plan : {}
  const baseTask = String(source.task ?? opts?.task ?? '').trim()
  const maxSubtasks = resolveMaxSubtasks(opts)
  const rawSubtasks = Array.isArray(source.subtasks) ? source.subtasks : []

  const built = []
  const usedIds = new Set()
  const seenTitles = new Map()
  const idRemap = new Map()

  for (const raw of rawSubtasks) {
    if (!raw) continue
    const normalized = normalizeRawSubtask(raw)
    if (!normalized.title && !normalized.prompt) continue
    if (!normalized.title) normalized.title = toTitle(firstLine(normalized.prompt) || '子任务')
    const key = titleKey(normalized.title)
    if (seenTitles.has(key)) {
      const keptId = seenTitles.get(key)
      if (normalized.id) idRemap.set(normalized.id, keptId)
      continue
    }
    if (built.length >= maxSubtasks) continue
    let id = normalized.id
    if (!id || usedIds.has(id)) {
      id = nextFreeId(usedIds)
      if (normalized.id) idRemap.set(normalized.id, id)
    }
    usedIds.add(id)
    seenTitles.set(key, id)
    built.push({ rawId: normalized.id, rawPrompt: normalized.prompt, item: { ...normalized, id } })
  }

  if (!built.length) {
    const title = deriveTitle(baseTask) || '完成用户任务'
    built.push({
      rawId: '',
      rawPrompt: '',
      item: {
        id: 'T1', title, kind: 'other', weight: 3, dependsOn: [],
        needsLongContext: false, zhOutput: true, deliverables: [],
      },
    })
    usedIds.add('T1')
  }

  const idSet = new Set(built.map(entry => entry.item.id))
  const resolveDep = (dep) => {
    const text = String(dep ?? '').trim()
    if (!text) return ''
    const mapped = idRemap.get(text) ?? text
    return idSet.has(mapped) ? mapped : ''
  }
  for (const entry of built) {
    const deps = []
    for (const dep of entry.item.dependsOn) {
      const id = resolveDep(dep)
      if (id && id !== entry.item.id && !deps.includes(id)) deps.push(id)
    }
    entry.item.dependsOn = deps
  }
  breakCycles(built.map(entry => entry.item))

  const total = built.length
  const subtasks = built.map((entry, index) => {
    const item = entry.item
    return {
      id: item.id,
      title: item.title,
      prompt: ensurePrompt({
        prompt: entry.rawPrompt,
        taskText: baseTask,
        title: item.title,
        index,
        total,
        kind: item.kind,
        weight: item.weight,
        needsLongContext: item.needsLongContext,
        zhOutput: item.zhOutput,
      }),
      kind: TASK_KINDS.includes(item.kind) ? item.kind : 'other',
      weight: normalizeWeight(item.weight),
      dependsOn: item.dependsOn,
      needsLongContext: Boolean(item.needsLongContext),
      zhOutput: item.zhOutput !== false,
      deliverables: Array.isArray(item.deliverables) ? item.deliverables : [],
    }
  })

  const meta = source.meta && typeof source.meta === 'object' ? source.meta : {}
  const planId = typeof source.id === 'string' && source.id.trim()
    ? source.id.trim()
    : 'plan-' + hashText(baseTask)
  return {
    id: planId,
    task: baseTask,
    title: cleanPlanText(source.title, 80) || deriveTitle(baseTask),
    goal: cleanPlanText(source.goal, 120) || deriveGoal(baseTask),
    subtasks,
    meta: {
      planner: meta.planner === 'llm' ? 'llm' : 'heuristic',
      createdAt: Number.isFinite(meta.createdAt) ? meta.createdAt : Date.now(),
      notes: Array.isArray(meta.notes) ? meta.notes.map(item => String(item ?? '')).filter(Boolean) : [],
    },
  }
}

/**
 * 容错解析模型返回的计划 JSON：去掉 ```json 包裹，截取第一个 { 到最后一个 }。
 * 解析失败或结构不可用返回 null。
 */
export function parsePlanJSON(text, task, opts = {}) {
  if (!text || typeof text !== 'string') return null
  const stripped = text.replace(/```[a-zA-Z]*\n?/g, '').replace(/```/g, '')
  const start = stripped.indexOf('{')
  const end = stripped.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let raw
  try {
    raw = JSON.parse(stripped.slice(start, end + 1))
  } catch {
    try {
      // 轻量容错：去掉对象/数组末尾的多余逗号
      raw = JSON.parse(stripped.slice(start, end + 1).replace(/,\s*([}\]])/g, '$1'))
    } catch {
      return null
    }
  }
  const root = raw && typeof raw === 'object' ? raw : null
  if (!root) return null
  const container = root.plan && typeof root.plan === 'object' ? root.plan : root
  const rawList = Array.isArray(container.subtasks)
    ? container.subtasks
    : (Array.isArray(root.subtasks) ? root.subtasks : (Array.isArray(raw) ? raw : null))
  if (!rawList || !rawList.length) return null
  const plan = {
    id: 'plan-' + hashText(String(task ?? container.task ?? '')),
    task: String(task ?? container.task ?? ''),
    title: container.title ?? '',
    goal: container.goal ?? '',
    subtasks: rawList,
    meta: { planner: 'llm', createdAt: Date.now(), notes: [] },
  }
  const validated = validatePlan(plan, opts)
  if (!validated.subtasks.length || !validated.subtasks.every(item => item.title)) return null
  return validated
}

/** 规划用提示词：强约束 JSON，只输出 JSON 对象。 */
function buildPlannerPrompt(taskText, opts) {
  const maxSubtasks = resolveMaxSubtasks(opts)
  const system = [
    '你是任务规划专家，负责把用户任务拆成可并行执行的子任务，供两个模型分别完成。',
    '只输出一个 JSON 对象，不要输出 Markdown 代码块、解释或任何多余文字。',
    'JSON 结构：',
    '{"title":"任务标题","goal":"一句话目标","subtasks":[{"id":"T1","title":"中文短标题","prompt":"发给模型的完整指令","kind":"analysis","weight":3,"dependsOn":[],"needsLongContext":false,"zhOutput":true}]}',
    'kind 只能是：' + TASK_KINDS.join(' / ') + '。',
    'weight 为 1..5 的整数，越重要越大；最多 2 个子任务可以标 5。',
    'dependsOn 填前置子任务的 id，没有依赖就填空数组。',
    'prompt 必须自包含：写清总任务背景、本步目标、前置产出占位 {{PREVIOUS}}、以及「产出要求：Markdown、简体中文」。',
    '子任务数量 2..' + maxSubtasks + ' 个，粒度均匀、互不重复。',
  ].join('\n')
  const prompt = [
    '【用户任务】',
    String(taskText ?? '').trim() || '（未提供任务描述）',
    '',
    '【拆分要求】',
    '1. 按执行顺序拆成 ' + Math.min(2, maxSubtasks) + '..' + maxSubtasks + ' 个子任务；',
    '2. 汇总/成稿/最终报告类子任务要依赖其它子任务；',
    '3. 只输出 JSON。',
  ].join('\n')
  return { system, prompt }
}

/**
 * LLM 拆分：llm 为 null 时直接走启发式；调用或解析失败时回退启发式，
 * 并在 plan.meta.notes 记录原因。不抛异常。
 */
export async function planWithLLM(task, llm, opts = {}) {
  const fallback = (reason) => {
    const result = planHeuristic(task, opts)
    if (reason) result.meta.notes.push(reason)
    return result
  }
  // 单步任务无需再花一次模型调用做“拆分”，也避免 2..1 的矛盾提示。
  if (!llm || resolveMaxSubtasks(opts) === 1) return fallback('')
  let reply
  try {
    const payload = buildPlannerPrompt(task, opts)
    if (typeof llm === 'function') {
      reply = await llm({ ...payload, temperature: 0.2, maxTokens: 2000, meta: { purpose: 'plan' } })
    } else if (typeof llm.complete === 'function') {
      reply = await llm.complete({ ...payload, temperature: 0.2, maxTokens: 2000, meta: { purpose: 'plan' } })
    } else {
      return fallback('规划车道不可用（缺少 complete 方法），已回退启发式拆分')
    }
  } catch (error) {
    return fallback('规划模型调用失败（' + (error?.message || '未知错误') + '），已回退启发式拆分')
  }
  const text = typeof reply === 'string' ? reply : String(reply?.text ?? reply?.content ?? '')
  const parsed = parsePlanJSON(text, task, opts)
  if (!parsed) return fallback('规划模型输出无法解析或不合规，已回退启发式拆分')
  const result = validatePlan(parsed, opts)
  if (!result.subtasks.length) return fallback('规划模型输出子任务为空，已回退启发式拆分')
  return result
}

/** 渲染计划为中文 Markdown 表格（含类型、重要度、两侧权重）。 */
export function renderPlanMarkdown(plan, config = null) {
  const source = plan && typeof plan === 'object' ? plan : {}
  const subtasks = Array.isArray(source.subtasks) ? source.subtasks : []
  const cfg = config ?? (source.meta && typeof source.meta === 'object' ? source.meta.config : null)
  const cell = (value) => String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim()
  const lines = []
  lines.push('### 计划：' + (source.title || '未命名任务'))
  if (source.goal) lines.push('> 目标：' + source.goal)
  lines.push('')
  lines.push('- 规划模式：' + (source.meta?.planner === 'llm' ? 'LLM 规划' : '启发式规划'))
  lines.push('- 子任务数量：' + subtasks.length)
  lines.push('')
  lines.push('| # | 子任务 | 类型 | 重要度 | 两侧权重（DSH / Kimi） | 依赖 |')
  lines.push('|---|---|---|---|---|---|')
  subtasks.forEach((subtask, index) => {
    const weights = sideWeights(cfg && typeof cfg === 'object' ? cfg : {}, subtask)
    const deps = Array.isArray(subtask.dependsOn) && subtask.dependsOn.length
      ? subtask.dependsOn.join('、')
      : '—'
    lines.push(
      '| ' + cell(subtask.id || 'T' + (index + 1)) +
      ' | ' + cell(subtask.title) +
      ' | ' + (KIND_LABELS[subtask.kind] || '通用') +
      ' | ' + (subtask.weight ?? 3) + '/5' +
      ' | ' + weights.dsh.toFixed(2) + ' / ' + weights.kimi.toFixed(2) +
      ' | ' + cell(deps) + ' |',
    )
  })
  const notes = source.meta?.notes
  if (Array.isArray(notes) && notes.length) {
    lines.push('')
    lines.push('备注：')
    for (const note of notes) lines.push('- ' + note)
  }
  return lines.join('\n')
}
