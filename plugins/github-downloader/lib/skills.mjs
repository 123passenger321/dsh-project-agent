/**
 * 任务评估 + GitHub 技能检索。
 *
 * 用户的目标：后续任务（cowork / ops / 造 agent）先做一次任务评估，
 * 再去 GitHub 上找能直接用的 skill / agent / 插件。
 *
 * 这里只做“读”的检索（GitHub Search API），不安装任何东西；
 * 下载/安装仍走 github_download 与 DSH 的 plugin_manager。
 */

const TERM_MAP = {
  手语: 'sign language',
  识别: 'recognition',
  训练: 'training',
  模型: 'model',
  数据集: 'dataset',
  视频: 'video',
  关键点: 'keypoint',
  语音: 'speech',
  翻译: 'translation',
  代理: 'proxy',
  下载: 'download',
  插件: 'plugin',
  技能: 'skill',
  智能体: 'agent',
  文档: 'document',
  写作: 'writing',
  办公: 'office',
  表格: 'spreadsheet',
  网页: 'web',
  前端: 'frontend',
  后端: 'backend',
  测试: 'test',
  部署: 'deploy',
  爬虫: 'crawler',
  知识库: 'knowledge base',
  检索: 'search',
  知识: 'knowledge',
  多模态: 'multimodal',
  评测: 'evaluation',
  优化: 'optimization',
  性能: 'performance',
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'about', 'task', 'make', 'build',
  'please', 'help', 'need', 'want', 'use', 'using', 'some', 'any', 'can', 'you', 'our', 'your',
  '一个', '需要', '可以', '帮我', '这个', '那个', '然后', '进行', '通过', '以及', '还有', '现在',
  '问题', '任务', '东西', '功能', '一下', '什么', '怎么', '如何', '请', '做', '让', '把', '对',
])

function normalize(text) {
  return String(text || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[，。；、！？：（）“”‘’【】《》,.!?;:()[\]{}"'`]/g, ' ')
    .trim()
}

export function extractKeywords(text, limit = 6) {
  const words = []
  const push = (word) => {
    const value = String(word || '').trim()
    if (!value || value.length < 2 || STOPWORDS.has(value.toLowerCase())) return
    if (!words.some((item) => item.toLowerCase() === value.toLowerCase())) words.push(value)
  }
  // 英文词优先
  for (const match of String(text || '').matchAll(/[A-Za-z][A-Za-z0-9_+#.-]{1,30}/g)) push(match[0])
  // 先把中文领域词映射成英文检索词（顺序稳定，避免被切片吃掉）
  const normalized = normalize(text)
  for (const [cn, en] of Object.entries(TERM_MAP)) if (normalized.includes(cn)) push(en)
  // 再补中文原文片段，方便 GitHub 直接匹配中文项目
  for (const chunk of normalized.split(/\s+/)) {
    if (!/[\u4e00-\u9fff]/.test(chunk)) continue
    for (const match of chunk.matchAll(/[\u4e00-\u9fff]{2,6}/g)) push(match[0])
  }
  return words.slice(0, Math.max(1, Math.min(10, limit)))
}

export function classifyTask(text) {
  const raw = String(text || '')
  const categories = []
  const add = (name, reason) => {
    if (!categories.some((item) => item.name === name)) categories.push({ name, reason })
  }
  if (/(训练|模型|数据|识别|语音|视觉|benchmark|train|model)/i.test(raw)) add('机器学习 / 数据处理', '涉及模型、训练或数据')
  if (/(插件|bundle|cordis|dsh|hook|扩展)/i.test(raw)) add('DSH 插件开发', '需要 DSH 扩展点或插件')
  if (/(agent|智能体|workflow|cowork|多智能体)/i.test(raw)) add('Agent / 工作流', '涉及 agent 编排或协作')
  if (/(下载|网络|代理|github|镜像|vpn|clash)/i.test(raw)) add('网络与下载', '涉及 GitHub 访问或代理')
  if (/(文档|写作|office|word|excel|ppt|报告)/i.test(raw)) add('文档 / 办公', '涉及交付文档')
  if (/(skill|技能|提示词|prompt)/i.test(raw)) add('技能 / 提示词', '涉及可复用技能')
  if (categories.length === 0) add('通用任务', '未命中特定领域，按任务关键词检索')
  return categories
}

export function buildQueries(task, kind = 'any') {
  const keywords = extractKeywords(task, 5)
  const focus = keywords.slice(0, 2).join(' ')
  const queries = []
  const add = (label, q) => {
    if (!queries.some((item) => item.q === q)) queries.push({ label, q })
  }
  const pools = {
    skill: [
      ['技能仓库', '"SKILL.md" agent in:readme'],
      ['DSH 技能', 'dsh skill in:readme'],
    ],
    agent: [
      ['Agent 预设', '"agent preset" in:readme'],
      ['DSH Agent', 'dsh agent in:readme'],
    ],
    plugin: [
      ['DSH 插件', '"dsh plugin" in:readme'],
      ['Cordis 插件', 'cordis plugin in:readme'],
    ],
  }
  const kinds = kind === 'any' ? ['plugin', 'skill', 'agent'] : [kind]
  for (const key of kinds) {
    for (const [label, q] of pools[key] || []) add(label, q)
  }
  if (focus) {
    add('任务关键词', focus + ' in:name,description,readme')
    if (kinds.length === 1 && kinds[0] !== 'plugin') add('关键词 + 插件', focus + ' plugin in:name,description')
  }
  return { keywords, queries: queries.slice(0, 4) }
}

export function inferKind(repo) {
  const text = [repo.full_name, repo.description, ...(Array.isArray(repo.topics) ? repo.topics : [])].join(' ').toLowerCase()
  if (/agent|智能体/.test(text)) return 'agent'
  if (/skill|技能/.test(text)) return 'skill'
  if (/plugin|bundle|插件|cordis/.test(text)) return 'plugin'
  return 'repo'
}

export function scoreRepo(repo, keywords) {
  const name = String(repo.full_name || '').toLowerCase()
  const description = String(repo.description || '').toLowerCase()
  const topics = (Array.isArray(repo.topics) ? repo.topics : []).map((item) => String(item).toLowerCase())
  const haystack = [name, description, topics.join(' ')].join(' ')
  let score = 0
  for (const keyword of keywords) {
    const value = String(keyword || '').toLowerCase()
    if (!value) continue
    if (name.includes(value)) score += 3
    else if (description.includes(value)) score += 2
    else if (topics.some((topic) => topic.includes(value))) score += 1.5
  }
  if (/(dsh|cordis|deepseek harness)/.test(haystack)) score += 2.5
  const stars = Number(repo.stargazers_count || 0)
  score += Math.min(3, Math.log10(stars + 1) * 1.4)
  const updated = Date.parse(repo.updated_at || '') || 0
  if (updated) {
    const days = (Date.now() - updated) / 86400000
    if (days <= 30) score += 1.5
    else if (days <= 180) score += 1
    else if (days <= 365) score += 0.5
  }
  if (Array.isArray(repo.topics) && repo.topics.length) score += 0.3
  return Math.round(score * 100) / 100
}

const cache = new Map()
const CACHE_TTL_MS = 10 * 60 * 1000

/**
 * @param {object} options
 * @param {(path: string) => Promise<any>} options.getJson 例如 http.getJson（只走直连；不再走 Clash 兜底）
 * @param {string} options.task 任务描述
 * @param {'any'|'plugin'|'skill'|'agent'} [options.kind]
 * @param {number} [options.limit]
 * @param {(error: any) => boolean} [options.isRateLimit]
 */
export async function searchSkills({ getJson, task, kind = 'any', limit = 8, apiBase = 'https://api.github.com', isRateLimit } = {}) {
  const text = String(task || '').trim()
  if (!text) throw new Error('task 不能为空。')
  const resolvedKind = ['any', 'plugin', 'skill', 'agent'].includes(kind) ? kind : 'any'
  const key = resolvedKind + '|' + text.toLowerCase()
  const cached = cache.get(key)
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return { ...cached.value, cached: true }

  const { keywords, queries } = buildQueries(text, resolvedKind)
  const seen = new Map()
  const notes = []
  for (const query of queries) {
    const path = apiBase + '/search/repositories?q=' + encodeURIComponent(query.q) + '&sort=stars&order=desc&per_page=' + Math.max(3, Math.min(20, Number(limit) || 8))
    try {
      const data = await getJson(path)
      const items = Array.isArray(data?.items) ? data.items : []
      for (const item of items) {
        if (!item || !item.full_name) continue
        const previous = seen.get(item.full_name)
        if (previous) {
          previous.matched.push(query.label)
          continue
        }
        seen.set(item.full_name, {
          fullName: item.full_name,
          url: item.html_url || 'https://github.com/' + item.full_name,
          description: String(item.description || '').slice(0, 240),
          stars: Number(item.stargazers_count || 0),
          updatedAt: item.updated_at || '',
          topics: Array.isArray(item.topics) ? item.topics.slice(0, 8) : [],
          defaultBranch: item.default_branch || '',
          kind: inferKind(item),
          matched: [query.label],
        })
      }
    } catch (error) {
      if (isRateLimit && isRateLimit(error)) {
        notes.push('GitHub 搜索触发限流（未登录 10 次/分钟）；本轮结果可能不完整。')
        break
      }
      notes.push('检索“' + query.label + '”失败：' + String(error?.message || error).slice(0, 160))
    }
  }
  const candidates = [...seen.values()]
    .map((item) => ({ ...item, score: scoreRepo({ full_name: item.fullName, description: item.description, topics: item.topics, stargazers_count: item.stars, updated_at: item.updatedAt }, keywords) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, Math.min(20, Number(limit) || 8)))

  const value = {
    task: text,
    kind: resolvedKind,
    keywords,
    categories: classifyTask(text),
    queries: queries.map((item) => item.label),
    candidates,
    notes,
  }
  cache.set(key, { at: Date.now(), value })
  if (cache.size > 50) cache.delete(cache.keys().next().value)
  return value
}

export function formatAssessment(result) {
  const lines = []
  lines.push('任务评估：' + result.task)
  lines.push(
    '领域：' +
      (result.categories.length ? result.categories.map((item) => item.name + '（' + item.reason + '）').join('；') : '未识别'),
  )
  lines.push('关键词：' + (result.keywords.length ? result.keywords.join(' · ') : '（无）'))
  lines.push('检索式：' + result.queries.join(' ｜ '))
  if (result.candidates.length) {
    lines.push('候选（按匹配分排序）：')
    result.candidates.forEach((item, index) => {
      lines.push(
        (index + 1) + '. [' + item.kind + '] ' + item.fullName + ' ★' + item.stars + ' · 匹配 ' + item.score + (item.updatedAt ? ' · 更新 ' + item.updatedAt.slice(0, 10) : ''),
      )
      if (item.description) lines.push('   ' + item.description)
      lines.push('   ' + item.url)
    })
    lines.push('直接取用：github_download({url:"<上面任一 URL>"})；要装成 DSH 插件则先看仓库里的 cordis.patch.yml。')
  } else {
    lines.push('没有找到高匹配仓库；可以换更具体的关键词，或先用 web_search 确认项目名。')
  }
  if (result.notes && result.notes.length) lines.push('备注：' + result.notes.join(' '))
  return lines.join('\n')
}
