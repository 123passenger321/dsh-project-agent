/**
 * needs.mjs —— 任务需求分析（W1）。
 *
 * 职责：把用户的一句任务（中/英）拆解成「意图 + 市场分类 + GitHub 搜索词」。
 * 纯本地计算，不联网、不依赖任何第三方包。
 *
 * 对外契约（docs/CONTRACT.md §3.1）：
 *   export const INTENTS;
 *   export function analyzeTask(task, options = {});      // → Need
 *   export function scoreTextMatch(text, need);           // → { relevance, matched, categories }
 *   export function intentCategorySet(intentIds);         // → string[]
 */

/** 意图词典：每条 = { id, label, zh:[中文触发词], en:[英文触发词], categories:[市场分类], weight }。 */
export const INTENTS = [
  {
    id: 'browser',
    label: '浏览器自动化',
    zh: ['浏览器', '网页', '页面', '点击', '登录', '抓取', '爬取', '截图', '表单'],
    en: ['browser', 'webpage', 'web page', 'click', 'screenshot', 'scrape', 'crawl', 'playwright', 'puppeteer', 'selenium'],
    categories: ['browser', 'automation'],
    weight: 1.2,
  },
  {
    id: 'desktop',
    label: '桌面操作',
    zh: ['桌面', '窗口', '鼠标', '键盘', '系统级', '应用窗口', '录屏'],
    en: ['desktop', 'window', 'mouse', 'keyboard', 'system-level', 'screenshot tool'],
    categories: ['desktop', 'automation'],
    weight: 1.0,
  },
  {
    id: 'docs',
    label: '文档处理',
    zh: ['文档', '报告', '笔记', '说明', '排版', '写作', '生成文档'],
    en: ['document', 'docs', 'markdown', 'report', 'note', 'readme', 'writing', 'docx'],
    categories: ['docs'],
    weight: 1.1,
  },
  {
    id: 'data',
    label: '数据分析',
    zh: ['数据', '分析', '统计', '表格', '图表', '报表', '数据库', '清洗'],
    en: ['data', 'analytics', 'statistics', 'spreadsheet', 'chart', 'database', 'csv', 'json', 'dataset', 'report'],
    categories: ['data'],
    weight: 1.1,
  },
  {
    id: 'office',
    label: '办公文档',
    zh: ['excel', 'word', 'ppt', '幻灯片', '电子表格', '文档转换'],
    en: ['excel', 'word', 'powerpoint', 'ppt', 'slides', 'office', 'pdf', 'spreadsheet'],
    categories: ['office', 'docs'],
    weight: 1.0,
  },
  {
    id: 'code',
    label: '代码工程',
    zh: ['代码', '编程', '重构', '补全', '审查', '语法'],
    en: ['code', 'coding', 'refactor', 'completion', 'review', 'lint', 'typescript', 'javascript', 'python'],
    categories: ['code', 'dev'],
    weight: 1.1,
  },
  {
    id: 'git',
    label: 'Git 协作',
    zh: ['提交', '分支', '仓库', '合并', '拉取请求'],
    en: ['git', 'commit', 'branch', 'repo', 'repository', 'merge', 'pull request', 'github'],
    categories: ['git', 'dev'],
    weight: 1.0,
  },
  {
    id: 'test',
    label: '测试',
    zh: ['测试', '单元测试', '覆盖率', '断言', '回归'],
    en: ['test', 'testing', 'unit test', 'coverage', 'assert', 'e2e', 'integration'],
    categories: ['test', 'dev'],
    weight: 0.9,
  },
  {
    id: 'memory',
    label: '记忆',
    zh: ['记忆', '记忆库', '长期记忆', '备忘录', '知识库', '上下文', '跨会话'],
    en: ['memory', 'remember', 'notes', 'knowledge base', 'context', 'long-term', 'embedding', 'memories'],
    categories: ['memory'],
    weight: 1.2,
  },
  {
    id: 'search',
    label: '检索',
    zh: ['搜索', '检索', '查找', '全文搜索', '语义搜索', '索引'],
    en: ['search', 'retrieval', 'query', 'find', 'semantic search', 'rag', 'index'],
    categories: ['search', 'data'],
    weight: 1.1,
  },
  {
    id: 'voice',
    label: '语音',
    zh: ['语音', '朗读', '播报', '转录', '听写', '音频'],
    en: ['voice', 'speech', 'tts', 'transcribe', 'audio', 'whisper'],
    categories: ['voice'],
    weight: 0.9,
  },
  {
    id: 'vision',
    label: '视觉图像',
    zh: ['图像', '图片', '视觉', '识别', '截图理解', '像素'],
    en: ['image', 'vision', 'picture', 'ocr', 'screenshot analysis', 'detect'],
    categories: ['vision'],
    weight: 0.9,
  },
  {
    id: 'model',
    label: '模型接入',
    zh: ['模型', '大模型', '推理', '微调', '接口'],
    en: ['model', 'llm', 'inference', 'fine-tune', 'openai', 'deepseek', 'api'],
    categories: ['model', 'agi'],
    weight: 1.0,
  },
  {
    id: 'mcp',
    label: 'MCP 协议',
    zh: ['协议', '工具协议', '服务端'],
    en: ['mcp', 'model context protocol', 'server', 'protocol'],
    categories: ['mcp', 'dev'],
    weight: 1.0,
  },
  {
    id: 'automation',
    label: '自动化',
    zh: ['自动', '自动化', '定时', '批量', '脚本', '工作流', '一键'],
    en: ['automation', 'automate', 'automatic', 'batch', 'cron', 'schedule', 'script', 'workflow'],
    categories: ['automation'],
    weight: 1.2,
  },
  {
    id: 'security',
    label: '安全审计',
    zh: ['安全', '权限', '审计', '加密', '密钥', '漏洞', '沙箱'],
    en: ['security', 'permission', 'audit', 'encryption', 'secret', 'vulnerability', 'sandbox'],
    categories: ['security'],
    weight: 1.0,
  },
  {
    id: 'performance',
    label: '性能优化',
    zh: ['性能', '加速', '优化', '缓存', '并发', '延迟'],
    en: ['performance', 'speed', 'optimize', 'cache', 'concurrency', 'latency'],
    categories: ['performance', 'dev'],
    weight: 0.9,
  },
  {
    id: 'i18n',
    label: '国际化',
    zh: ['国际化', '本地化', '多语言', '语言包'],
    en: ['i18n', 'internationalization', 'localization', 'locale', 'l10n'],
    categories: ['i18n'],
    weight: 0.8,
  },
  {
    id: 'notify',
    label: '通知提醒',
    zh: ['通知', '提醒', '推送', '邮件', '告警', '消息'],
    en: ['notify', 'notification', 'alert', 'push', 'email', 'webhook'],
    categories: ['notify'],
    weight: 0.9,
  },
  {
    id: 'dev',
    label: '开发工具',
    zh: ['开发', '构建', '脚手架', '依赖', '发布', '调试', '命令行'],
    en: ['dev', 'develop', 'build', 'scaffold', 'dependency', 'publish', 'debug', 'cli'],
    categories: ['dev'],
    weight: 0.9,
  },
  {
    id: 'theme',
    label: '主题外观',
    zh: ['主题', '皮肤', '配色', '深色模式', '外观'],
    en: ['theme', 'skin', 'color scheme', 'dark mode', 'style'],
    categories: ['theme', 'ui'],
    weight: 0.6,
  },
  {
    id: 'agi',
    label: '智能体',
    zh: ['智能体', '代理', '自主', '规划', '思考', '推理链'],
    en: ['agi', 'agent', 'autonomous', 'planning', 'reasoning', 'thinking'],
    categories: ['agi', 'model'],
    weight: 0.8,
  },
  {
    id: 'usage',
    label: '用量统计',
    zh: ['用量', '用量统计', '计费', '成本', '额度'],
    en: ['usage', 'cost', 'quota', 'billing', 'token usage'],
    categories: ['usage', 'data'],
    weight: 0.8,
  },
  {
    id: 'market',
    label: '插件市场',
    zh: ['插件市场', '市场', '商店', '发现插件', '安装插件'],
    en: ['market', 'marketplace', 'registry', 'catalog', 'plugin store', 'discover'],
    categories: ['market'],
    weight: 1.0,
  },
  {
    id: 'ui',
    label: '界面交互',
    zh: ['界面', '交互', '按钮', '菜单', '布局', '前端'],
    en: ['ui', 'interface', 'button', 'menu', 'layout', 'frontend', 'component'],
    categories: ['ui'],
    weight: 0.8,
  },
  {
    id: 'translate',
    label: '翻译',
    zh: ['翻译', '中英', '译文', '多语互译'],
    en: ['translate', 'translation', 'language pair', 'bilingual'],
    categories: ['translate', 'i18n'],
    weight: 0.9,
  },
  {
    id: 'workflow',
    label: '工作流',
    zh: ['工作流', '流程', '编排', '流水线', '审批', '自动化流程'],
    en: ['workflow', 'pipeline', 'orchestration', 'process', 'approval'],
    categories: ['workflow', 'automation'],
    weight: 1.0,
  },
]

/** 常见但通常与本插件目标无关/低质的词，供打分阶段做负向参考。 */
const NEGATIVE_KEYWORDS = [
  'crypto',
  'nft',
  'casino',
  'gambling',
  'bitcoin',
  'airdrop',
  'seo spam',
  '赌博',
  '博彩',
  '代币',
]

const INTENT_BY_ID = new Map(INTENTS.map((intent) => [intent.id, intent]))
const CJK_RE = /[\u3400-\u9fff]/
const LATIN_RE = /[a-z]/i

const clamp01 = (value) => Math.min(1, Math.max(0, value))

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * 单个词典 token 是否命中文本。
 * 中文 token 用 includes；英文 token 要求词边界，避免 'pr' 命中 'project' 这类误报。
 */
function tokenHits(text, lowerText, token) {
  if (typeof token !== 'string' || token === '') return false
  if (CJK_RE.test(token)) return text.includes(token)
  const pattern = new RegExp(`(^|[^a-z0-9])${escapeRegExp(token)}([^a-z0-9]|$)`, 'i')
  return pattern.test(lowerText)
}

/** 识别文本语言：zh（含汉字）/ en（含拉丁字母），可同时命中。 */
function detectLanguages(text) {
  const languages = []
  if (CJK_RE.test(text)) languages.push('zh')
  if (LATIN_RE.test(text)) languages.push('en')
  return languages
}

/** 收集某条意图在文本里命中的 token（保持词典顺序）。 */
function collectHits(text, lowerText, intent) {
  const hits = []
  for (const token of intent.zh) {
    if (tokenHits(text, lowerText, token)) hits.push(token)
  }
  for (const token of intent.en) {
    if (tokenHits(text, lowerText, token)) hits.push(token)
  }
  return hits
}

/** 命中数 → 意图得分（0..1）：1 个 0.5、2 个 0.7、3 个 0.9、≥4 个 1。 */
function intentScore(hitCount) {
  if (hitCount <= 0) return 0
  return clamp01(0.5 + 0.2 * (hitCount - 1))
}

const round3 = (value) => Math.round(value * 1000) / 1000

const INTENT_QUERY_LIMIT = 3

/**
 * 分析任务文本，得到 Need。不联网。
 *
 * @param {string} task 用户任务；非字符串抛 TypeError。
 * @param {{maxQueries?:number, maxIntents?:number}} [options] maxQueries 默认 6（契约上限也是 6）。
 * @returns {object} Need，见 CONTRACT.md §2。
 */
export function analyzeTask(task, options = {}) {
  if (typeof task !== 'string') {
    throw new TypeError('analyzeTask(task): task 必须是字符串')
  }
  const opts = options && typeof options === 'object' ? options : {}
  const normalizedTask = task.replace(/\s+/g, ' ').trim()
  const lowerText = normalizedTask.toLowerCase()
  const languages = detectLanguages(normalizedTask)

  // 1) 逐条意图算命中与得分。
  const scored = []
  const matchedTokenByIntent = new Map()
  for (const intent of INTENTS) {
    const hits = collectHits(normalizedTask, lowerText, intent)
    if (hits.length === 0) continue
    scored.push({ intent, hits, score: intentScore(hits.length) })
    matchedTokenByIntent.set(intent.id, hits)
  }
  scored.sort((a, b) => b.score - a.score || b.intent.weight - a.intent.weight || a.intent.id.localeCompare(b.intent.id))

  const maxIntents = Number.isFinite(Number(opts.maxIntents)) ? Math.max(1, Math.trunc(Number(opts.maxIntents))) : 8
  const top = scored.slice(0, maxIntents)

  // 2) Need.intents（score 0..1）与 categories（市场分类并集）。
  const intents = top.map(({ intent, score }) => ({
    id: intent.id,
    label: intent.label,
    weight: intent.weight,
    score: round3(score),
  }))
  const categories = intentCategorySet(intents.map((intent) => intent.id))

  // 3) 英文关键词：命中的英文 token + 意图 id，小写去重。
  const keywords = []
  const keywordSeen = new Set()
  const pushKeyword = (value) => {
    const text = String(value).toLowerCase()
    if (text === '' || keywordSeen.has(text)) return
    keywordSeen.add(text)
    keywords.push(text)
  }
  for (const { intent, hits } of top) {
    for (const token of hits) {
      if (!CJK_RE.test(token) && token.length >= 2) pushKeyword(token)
    }
    pushKeyword(intent.id)
  }
  const keywordList = keywords.slice(0, 16)

  // 4) 搜索词：每个高强度意图一条 + 通用兜底；最多 6 条（options.maxQueries 可再收紧）。
  const maxQueries = Math.min(6, Math.max(1, Number.isFinite(Number(opts.maxQueries)) ? Math.trunc(Number(opts.maxQueries)) : 6))
  const queries = []
  const querySeen = new Set()
  const pushQuery = (query, kind, weight) => {
    if (query === '' || querySeen.has(query)) return
    querySeen.add(query)
    queries.push({ query, kind, weight: round3(clamp01(weight)) })
  }
  for (const { intent, score } of top) {
    if (queries.length >= Math.min(INTENT_QUERY_LIMIT, maxQueries)) break
    pushQuery(`deepseek harness plugin ${intent.id}`, 'search', 0.45 + 0.5 * score * clamp01(intent.weight / 1.2))
  }
  pushQuery('deepseek harness plugin', 'search', top.length > 0 ? 0.6 : 0.2)
  pushQuery('topic:dsh-plugin', 'topic', 0.45)
  pushQuery('topic:deepseek-harness', 'topic', 0.35)
  // 需要「工作流/自动化」类时再补一条更精准的搜索词。
  if (top.some(({ intent }) => intent.id === 'automation' || intent.id === 'workflow')) {
    pushQuery('deepseek harness plugin workflow automation', 'search', 0.55)
  }
  const queryList = queries.slice(0, maxQueries)

  // 5) 中文摘要。
  const summary = buildSummary(normalizedTask, top, languageIsChinese(languages))

  return {
    task: normalizedTask,
    languages,
    intents,
    queries: queryList,
    categories,
    keywords: keywordList,
    negativeKeywords: [...NEGATIVE_KEYWORDS],
    summary,
  }
}

function languageIsChinese(languages) {
  return languages.includes('zh')
}

function buildSummary(task, top, isChinese) {
  const labels = top.slice(0, 3).map(({ intent }) => intent.label)
  const shortTask = task.length > 48 ? `${task.slice(0, 48)}…` : task
  if (labels.length === 0) {
    return isChinese || task === '' ? '未识别出明确的能力需求，建议补充更具体的任务描述。' : 'No clear capability need detected; please clarify the task.'
  }
  const ability = `需要「${labels.join('、')}」能力`
  if (task === '') return `${ability}。`
  return `${ability}：${shortTask}`
}

/**
 * 候选文本（标题/描述/README 片段）与 Need 的匹配度。
 *
 * @param {string} text 候选文本；非字符串抛 TypeError。
 * @param {object} need Need（或至少带 intents/keywords/categories 的类 Need 对象）。
 * @returns {{relevance:number, matched:{intentId:string,token:string,weight:number}[], categories:string[]}}
 */
export function scoreTextMatch(text, need) {
  if (typeof text !== 'string') {
    throw new TypeError('scoreTextMatch(text, need): text 必须是字符串')
  }
  const lowerText = text.toLowerCase()
  const source = need && typeof need === 'object' ? need : {}
  const intentList = Array.isArray(source.intents) ? source.intents : []

  // 4.1 有 intents：按意图权重加权计算覆盖率。
  if (intentList.length > 0) {
    const matched = []
    let totalWeight = 0
    let matchedWeight = 0
    const matchedIntentIds = []
    for (const item of intentList) {
      const id = typeof item === 'string' ? item : item?.id
      const intent = INTENT_BY_ID.get(id)
      if (!intent) continue
      const rawWeight = Number(item?.weight)
      const weight = Number.isFinite(rawWeight) && rawWeight > 0 ? rawWeight : intent.weight
      const rawScore = Number(item?.score)
      const score = Number.isFinite(rawScore) ? clamp01(rawScore) : 0.7
      // 高分意图权重更高，但低分意图也保留基础权重，避免排序被 0 抹平。
      const effective = weight * (0.35 + 0.65 * score)
      totalWeight += effective
      const hits = collectHits(text, lowerText, intent)
      if (hits.length === 0) continue
      matchedWeight += effective
      matchedIntentIds.push(intent.id)
      for (const token of hits) {
        matched.push({ intentId: intent.id, token, weight: round3(effective) })
      }
    }
    const relevance = totalWeight > 0 ? round3(clamp01(matchedWeight / totalWeight)) : 0
    const categories = intentCategorySet(matchedIntentIds)
    return { relevance, matched, categories: categories.length > 0 ? categories : [] }
  }

  // 4.2 无 intents 时退化为关键词匹配（兼容 W2 手工构造的 Need）。
  const keywordList = Array.isArray(source.keywords) ? source.keywords.filter((item) => typeof item === 'string' && item !== '') : []
  if (keywordList.length > 0) {
    const matched = []
    for (const keyword of keywordList) {
      if (!tokenHits(text, lowerText, keyword)) continue
      matched.push({ intentId: 'keyword', token: keyword, weight: 1 })
    }
    const relevance = matched.length === 0 ? 0 : round3(clamp01((0.5 * matched.length) / Math.min(3, keywordList.length)))
    return { relevance, matched, categories: Array.isArray(source.categories) ? [...source.categories] : [] }
  }

  return { relevance: 0, matched: [], categories: Array.isArray(source.categories) ? [...source.categories] : [] }
}

/**
 * 把意图 id 列表映射成市场分类 id 并集（保持出现顺序、去重）。
 * @param {string[]} intentIds
 * @returns {string[]}
 */
export function intentCategorySet(intentIds) {
  if (!Array.isArray(intentIds)) return []
  const result = []
  const seen = new Set()
  for (const intentId of intentIds) {
    const intent = INTENT_BY_ID.get(intentId)
    if (!intent) continue
    for (const category of intent.categories) {
      if (category === '' || seen.has(category)) continue
      seen.add(category)
      result.push(category)
    }
  }
  return result
}
