/**
 * 疑点雷达 —— Host 半边。
 *
 * 三件事：
 *   1. 会话内自学习：读取当前会话 surface，抽取可核查结论与主题，落成学习卡片；
 *   2. 宽展学习 + 联网关注：由主题扩展查询词，从 Bing 中文 RSS 拉最新结果，去重入库；
 *   3. 疑点提醒：风险词 / 结论与网络信息冲突时生成提醒，并暴露 /api/insight-radar 给右侧栏。
 *
 * 启用是按会话的显式动作：用户在右侧栏点一次「启用本任务」才 armed；未启用时不做任何读写。
 * 数据落在 %DSH_HOME%/insight-radar/state.json（DSH_HOME 缺省 ~/.dsh），原子写。
 */
import { promises as fsp, readFileSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ackAlert,
  ackAllAlerts,
  addAlert,
  cleanTopic,
  domainContext,
  isChineseText,
  isRelevantItem,
  isWebTopicRelevant,
  mergeFindings,
  findingFromWebItem,
  scoreFinding,
  trainingDisplayName,
  normalizeFinding,
  isProjectRelevant,
  isFreshPublished,
  parsePublishedAt,
  answerAlgorithmTopic,
  extractHtmlArticle,
  summarizeArticle,
  PROJECT_QUERIES,
  isSearchableTopic,
  clip,
  defaultHome,
  detectAlerts,
  emptyState,
  ensureSession,
  extractSurface,
  extractTopic,
  firstLine,
  idOf,
  learnFromMessages,
  mergeCards,
  mergeTopics,
  mergeWeb,
  normalizeState,
  nowIso,
  parseRss,
  parseArxiv,
  parseOpenAlex,
  publicSession,
  riskHits,
  sessionSummary,
  stateFile,
  topicQueries,
} from './lib/core.mjs'

export const name = 'dsh-insight-radar'
export const inject = ['tools']

const API_PATH = '/api/insight-radar'
const MAX_BODY_BYTES = 256 * 1024
const TICK_MS = 15000

class RadarError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'RadarError'
    this.code = code || 'insight-radar/error'
  }
}

function json(status, payload) {
  return new Response(JSON.stringify(payload), {
    status: status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

function messageOf(error) {
  return error && typeof error.message === 'string' ? error.message : String(error)
}

function serviceOf(ctx, serviceName) {
  try {
    return ctx.get(serviceName)
  } catch {
    return undefined
  }
}

function sessionIdOf(exec) {
  if (!exec || typeof exec !== 'object') return ''
  if (exec.agent && typeof exec.agent.id === 'string') return exec.agent.id
  if (typeof exec.sessionId === 'string') return exec.sessionId
  if (exec.scope && typeof exec.scope.id === 'string') return exec.scope.id
  return ''
}

/** 原子写的 JSON 存储；同步读给每步都要跑的系统提示用。 */
function createStore(log) {
  const file = stateFile()
  let cached = null
  let stamp = 'missing'
  let tail = Promise.resolve()

  function currentStamp() {
    try {
      const st = statSync(file)
      return String(st.mtimeMs) + ':' + String(st.size)
    } catch {
      return 'missing'
    }
  }

  function loadSync() {
    const next = currentStamp()
    if (cached && next === stamp) return cached
    stamp = next
    if (next === 'missing') {
      cached = emptyState()
      return cached
    }
    try {
      cached = normalizeState(JSON.parse(readFileSync(file, 'utf8')))
    } catch (error) {
      if (cached) return cached
      cached = emptyState()
      log.warn('疑点雷达：读取状态失败：' + messageOf(error))
    }
    return cached
  }

  async function load() {
    try {
      const raw = await fsp.readFile(file, 'utf8')
      cached = normalizeState(JSON.parse(raw))
      stamp = currentStamp()
      return cached
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        cached = emptyState()
        stamp = 'missing'
        return cached
      }
      if (cached) return cached
      cached = emptyState()
      log.warn('疑点雷达：读取状态失败：' + messageOf(error))
      return cached
    }
  }

  async function save(state) {
    await fsp.mkdir(path.dirname(file), { recursive: true })
    const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp'
    try {
      await fsp.writeFile(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8')
      await fsp.rename(tmp, file)
    } catch (error) {
      try { await fsp.unlink(tmp) } catch { /* ignore */ }
      throw error
    }
    cached = state
    stamp = currentStamp()
    // 清理异常退出遗留的原子写临时文件（保留最近 10 分钟内的，避免误删并发写入）。
    try {
      const dir = path.dirname(file)
      const prefix = path.basename(file) + '.'
      const cutoff = Date.now() - 10 * 60 * 1000
      const entries = await fsp.readdir(dir)
      for (const entry of entries) {
        if (!entry.startsWith(prefix) || !entry.endsWith('.tmp')) continue
        const full = path.join(dir, entry)
        try {
          const st = await fsp.stat(full)
          if (st.mtimeMs < cutoff) await fsp.unlink(full)
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  function update(mutator) {
    const run = tail.then(async function () {
      const state = await load()
      const result = await mutator(state)
      await save(state)
      return result
    })
    tail = run.then(function () { return undefined }, function () { return undefined })
    return run
  }

  return { file: file, load: load, loadSync: loadSync, save: save, update: update }
}

function infoOf(item) {
  if (!item || typeof item !== 'object') return null
  const header = item.header && typeof item.header === 'object' ? item.header : item.session && item.session.header && typeof item.session.header === 'object' ? item.session.header : {}
  const id = typeof item.id === 'string' ? item.id : typeof item.sessionId === 'string' ? item.sessionId : typeof header.id === 'string' ? header.id : ''
  if (!id) return null
  const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : typeof header.title === 'string' ? header.title.trim() : ''
  const cwd = typeof header.cwd === 'string' ? header.cwd : typeof item.cwd === 'string' ? item.cwd : ''
  const updatedAt = typeof item.updatedAt === 'string' ? item.updatedAt : typeof item.updated_at === 'string' ? item.updated_at : typeof header.updatedAt === 'string' ? header.updatedAt : typeof header.updated_at === 'string' ? header.updated_at : ''
  const createdAt = typeof item.createdAt === 'string' ? item.createdAt : typeof item.created_at === 'string' ? item.created_at : typeof header.createdAt === 'string' ? header.createdAt : ''
  const live = item.live === true || (item.meta && item.meta.live === true)
  const turns = Number(item.messageCount || item.turns || (header && header.messageCount) || 0) || 0
  return { id: id, title: title, cwd: cwd, updatedAt: updatedAt, createdAt: createdAt, live: live, turns: turns }
}

async function listSessionInfo(ctx, state) {
  const out = []
  const seen = new Set()
  const sessionQuery = serviceOf(ctx, 'sessionQuery')
  if (sessionQuery && typeof sessionQuery.listSessions === 'function') {
    try {
      const found = await sessionQuery.listSessions()
      const items = Array.isArray(found) ? found : found && Array.isArray(found.items) ? found.items : []
      for (const item of items) {
        const info = infoOf(item)
        if (!info || seen.has(info.id)) continue
        seen.add(info.id)
        out.push(info)
      }
    } catch (error) {
      logWarn(ctx, '疑点雷达：列出会话失败：' + messageOf(error))
    }
  }
  for (const session of Object.values(state.sessions)) {
    if (!session || seen.has(session.id)) continue
    seen.add(session.id)
    out.push({ id: session.id, title: session.title, cwd: session.cwd, updatedAt: session.updatedAt, createdAt: session.createdAt, live: false, turns: 0 })
  }
  out.sort(function (a, b) {
    const ta = a.updatedAt ? Date.parse(a.updatedAt) : 0
    const tb = b.updatedAt ? Date.parse(b.updatedAt) : 0
    return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0)
  })
  return out.slice(0, 30)
}

function pickSession(_sessions, _state, requested) {
  return String(requested || '').trim()
}

function logWarn(ctx, text) {
  try {
    if (typeof ctx.logger === 'function') {
      const logger = ctx.logger('dsh-insight-radar')
      if (logger && typeof logger.warn === 'function') logger.warn(text)
    }
  } catch {
    /* ignore */
  }
}

async function readSessionTitle(ctx, sessionId) {
  const sessionQuery = serviceOf(ctx, 'sessionQuery')
  if (!sessionQuery || typeof sessionQuery.readTitleSnapshots !== 'function') return ''
  try {
    const rows = await sessionQuery.readTitleSnapshots([sessionId])
    const row = Array.isArray(rows)
      ? (rows.find(function (entry) { return entry && (entry.id === sessionId || entry.sessionId === sessionId) }) || rows[0])
      : null
    if (!row) return ''
    return String(row.title || (row.snapshot && row.snapshot.title) || (row.header && row.header.title) || '').trim()
  } catch {
    return ''
  }
}

/** 读取当前会话 surface，增量学习新消息。 */
async function scanSession(ctx, store, sessionId) {
  const sessionQuery = serviceOf(ctx, 'sessionQuery')
  if (!sessionQuery || typeof sessionQuery.readSurface !== 'function') {
    throw new RadarError('当前 DSH 版本没有提供会话读取服务（sessionQuery.readSurface）。')
  }
  const snapshot = await sessionQuery.readSurface(sessionId)
  const surface = extractSurface(snapshot)
  const current = await store.load()
  const existing = current.sessions[sessionId]
  if (!existing || !existing.armed) return { skipped: true, added: 0, scanned: 0 }

  let fresh = surface.messages
  if (existing.seenSeq > 0) {
    fresh = fresh.filter(function (m) { return m.seq > existing.seenSeq })
  }
  fresh = fresh.slice(-60)
  if (!fresh.length) {
    return store.update(function (state) {
      const session = state.sessions[sessionId]
      if (!session) return { skipped: true, added: 0, scanned: 0 }
      session.seenSeq = Math.max(session.seenSeq, surface.maxSeq)
      session.lastScanAt = nowIso()
      return { added: 0, scanned: 0 }
    })
  }
  const learned = learnFromMessages(fresh, { maxCards: 8 })
  const title = await readSessionTitle(ctx, sessionId)
  return store.update(function (state) {
    const session = state.sessions[sessionId]
    if (!session || !session.armed) return { skipped: true, added: 0, scanned: 0 }
    const added = mergeCards(session, learned.cards, state.settings.maxCards)
    mergeTopics(session, learned.topics)
    if (!session.title && title) session.title = title
    session.seenSeq = Math.max(session.seenSeq, surface.maxSeq)
    session.seenCount += fresh.length
    session.stats.turns = (session.stats.turns || 0) + fresh.length
    session.lastScanAt = nowIso()
    session.updatedAt = nowIso()
    session.lastError = ''
    return { added: added.length, scanned: fresh.length, topics: learned.topics.length }
  })
}

function bingUrl(query, fresh) {
  const suffix = fresh === false ? '' : '&qft=interval%3d%227%22'
  return 'https://cn.bing.com/search?q=' + encodeURIComponent(query) + '&format=rss&setlang=zh-cn&mkt=zh-CN' + suffix
}

async function fetchText(url, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(function () { controller.abort() }, Number(timeoutMs) || 12000)
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
        accept: 'application/rss+xml, application/xml, text/xml, */*',
      },
    })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const body = await res.text()
    if (!/<rss|<feed/i.test(body)) throw new Error('返回内容不是 RSS')
    return body
  } finally {
    clearTimeout(timer)
  }
}

async function fetchJson(url, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(function () { controller.abort() }, Number(timeoutMs) || 12000)
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        'user-agent': 'dsh-insight-radar/1.1 (+https://github.com)',
        accept: 'application/json',
      },
    })
    if (!response.ok) throw new Error('HTTP ' + response.status)
    return await response.json()
  } finally {
    clearTimeout(timer)
  }
}

const GITHUB_REPOS = [
  { repo: 'google-ai-edge/mediapipe', topic: '视觉识别模型' },
  { repo: 'open-mmlab/mmpose', topic: '姿态估计' },
]

const RELEASE_CACHE = new Map()

async function fetchGithubReleases(repo, topic, maxAgeDays) {
  const cacheKey = repo + '|' + topic + '|' + maxAgeDays
  const cached = RELEASE_CACHE.get(cacheKey)
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.items
  let data = null
  let lastError = null
  for (let attempt = 0; attempt < 2 && !data; attempt += 1) {
    const controller = new AbortController()
    const timer = setTimeout(function () { controller.abort() }, 12000)
    try {
      const response = await fetch('https://api.github.com/repos/' + repo + '/releases?per_page=3', {
        signal: controller.signal,
        headers: { 'user-agent': 'dsh-insight-radar', accept: 'application/vnd.github+json' },
      })
      if (!response.ok) throw new Error('HTTP ' + response.status)
      data = await response.json()
    } catch (error) {
      lastError = error
      await new Promise(function (resolve) { setTimeout(resolve, 500) })
    } finally {
      clearTimeout(timer)
    }
  }
  try {
    if (!data) throw lastError || new Error('GitHub fetch failed')
    const items = []
    for (const release of Array.isArray(data) ? data : []) {
      if (!release || release.draft) continue
      const published = Date.parse(release.published_at || '')
      if (!Number.isFinite(published)) continue
      if (!isFreshPublished(release.published_at, Date.now(), maxAgeDays)) continue
      const tag = String(release.name || release.tag_name || '').trim()
      const item = {
        id: idOf('release:' + repo + ':' + (release.tag_name || published)),
        topic: topic,
        title: 'GitHub 最新发布：' + repo + ' ' + tag + (release.prerelease ? '（预发布）' : ''),
        snippet: '来自 GitHub Releases 的最新版本更新，发布时间 ' + String(release.published_at || '') + '。',
        url: release.html_url || ('https://github.com/' + repo + '/releases'),
        publishedAt: new Date(published).toISOString(),
        source: 'github',
      }
      if (!isRelevantItem(item, [topic])) continue
      items.push(item)
    }
    RELEASE_CACHE.set(cacheKey, { at: Date.now(), items: items })
    return items
  } catch (error) {
    throw error
  }
}

const ARXIV_QUERIES = [
  { topic: '姿态估计', query: 'all:"pose estimation"' },
  { topic: '姿态估计', query: 'all:"human pose"' },
  { topic: '视觉识别模型', query: 'all:"sign language"' },
  { topic: '视觉识别模型', query: 'all:"hand gesture" OR all:"skeleton"' },
]

const OPENALEX_QUERIES = [
  { topic: '视觉识别模型', query: 'sign language' },
  { topic: '姿态估计', query: 'hand pose' },
]

const ACADEMIC_CACHE = new Map()

function academicCacheKey(kind, topic, maxAgeDays) {
  return kind + '|' + topic + '|' + maxAgeDays
}

async function fetchArxiv(topic, query, maxAgeDays) {
  const cacheKey = academicCacheKey('arxiv', topic, maxAgeDays)
  const cached = ACADEMIC_CACHE.get(cacheKey)
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.items
  const url = 'https://export.arxiv.org/api/query?search_query=' + encodeURIComponent(query) + '&start=0&max_results=6&sortBy=submittedDate&sortOrder=descending'
  const xml = await fetchText(url, 20000)
  const parsed = parseArxiv(xml, 6)
  const items = []
  for (const raw of parsed) {
    if (!raw.url || !raw.title) continue
    if (!isFreshPublished(raw.publishedAt, Date.now(), maxAgeDays)) continue
    const item = {
      id: idOf('arxiv:' + raw.url),
      topic: topic,
      title: 'arXiv 新论文：' + raw.title,
      snippet: raw.snippet ? '摘要：' + raw.snippet + '（来源：arXiv）' : '来源：arXiv',
      url: raw.url,
      publishedAt: raw.publishedAt ? new Date(Date.parse(raw.publishedAt)).toISOString() : null,
      source: 'arxiv',
    }
    if (!isRelevantItem(item, [topic], { allowEnglish: true })) continue
    const risk = riskHits(item.title + ' ' + item.snippet)
    items.push(Object.assign({}, item, { fetchedAt: nowIso(), risk: risk.length > 0, riskWords: risk }))
  }
  ACADEMIC_CACHE.set(cacheKey, { at: Date.now(), items: items })
  return items
}

async function fetchOpenAlex(topic, query, maxAgeDays) {
  const cacheKey = academicCacheKey('openalex', topic, maxAgeDays)
  const cached = ACADEMIC_CACHE.get(cacheKey)
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.items
  const from = new Date(Date.now() - maxAgeDays * 86400000).toISOString().slice(0, 10)
  const url = 'https://api.openalex.org/works?filter=title.search:' + encodeURIComponent(query) + ',from_publication_date:' + from + '&sort=publication_date:desc&per-page=6'
  const data = await fetchJson(url, 15000)
  const parsed = parseOpenAlex(data, 6)
  const items = []
  for (const raw of parsed) {
    if (!raw.url || !raw.title) continue
    if (!isFreshPublished(raw.publishedAt, Date.now(), maxAgeDays)) continue
    const item = {
      id: idOf('openalex:' + raw.url),
      topic: topic,
      title: 'OpenAlex 新论文：' + raw.title,
      snippet: raw.snippet ? '摘要：' + raw.snippet + '（来源：OpenAlex）' : '来源：OpenAlex',
      url: raw.url,
      publishedAt: raw.publishedAt,
      source: 'openalex',
    }
    if (!isRelevantItem(item, [topic], { allowEnglish: true })) continue
    const risk = riskHits(item.title + ' ' + item.snippet)
    items.push(Object.assign({}, item, { fetchedAt: nowIso(), risk: risk.length > 0, riskWords: risk }))
  }
  ACADEMIC_CACHE.set(cacheKey, { at: Date.now(), items: items })
  return items
}

function assertPublicUrl(value) {
  let url
  try { url = new URL(String(value || '').trim()) } catch { throw new RadarError('链接格式不对，请贴完整的 http(s) 地址。') }
  if (!/^https?:$/.test(url.protocol)) throw new RadarError('只支持 http/https 链接。')
  if (url.username || url.password) throw new RadarError('链接里不能带账号密码。')
  const host = url.hostname.toLowerCase()
  if (host === 'localhost' || host.endsWith('.local') || host === '::1' || host === '[::1]' || /^127\\./.test(host) || /^10\\./.test(host) || /^192\\.168\\./.test(host) || /^169\\.254\\./.test(host) || /^172\\.(1[6-9]|2[0-9]|3[01])\\./.test(host)) {
    throw new RadarError('这个链接指向本机/内网，专项查询只能抓公开网页。')
  }
  return url.href
}

async function fetchArticleHtml(url) {
  const controller = new AbortController()
  const timer = setTimeout(function () { controller.abort() }, 25000)
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
    })
    if (!response.ok) throw new RadarError('抓取文章失败：HTTP ' + response.status)
    const type = String(response.headers.get('content-type') || '')
    if (type && !/html|xml|text/i.test(type)) throw new RadarError('这个链接不是网页正文（' + type + '）。')
    const body = await response.text()
    if (!body || body.length < 100) throw new RadarError('页面正文是空的。')
    return body
  } catch (error) {
    if (error && error.name === 'RadarError') throw error
    throw new RadarError('抓取文章失败：' + messageOf(error))
  } finally {
    clearTimeout(timer)
  }
}

async function analyzeSpecialQuery(value) {
  const query = String(value || '').trim()
  if (!query) throw new RadarError('请输入文章链接或关键词。')
  if (query.length > 500) throw new RadarError('查询内容太长，请控制在 500 字以内。')
  let candidate = query
  if (!/^https?:\/\//i.test(candidate) && /^(mp\.weixin\.qq\.com|www\.|[a-z0-9.-]+\.[a-z]{2,})\//i.test(candidate)) candidate = 'https://' + candidate
  if (/^https?:\/\//i.test(candidate)) {
    const url = assertPublicUrl(candidate)
    const html = await fetchArticleHtml(url)
    const article = extractHtmlArticle(html, url)
    if (!article.text || article.text.length < 80) throw new RadarError('文章正文没有解析出来（可能需要登录或触发了反爬）；换一个公开链接试试。')
    return summarizeArticle(article)
  }
  const topic = answerAlgorithmTopic(query)
  if (topic) return topic
  const xml = await fetchText(bingUrl(query, false), 15000)
  const items = parseRss(xml, 6).filter(function (item) { return item && item.url && /^https?:/i.test(item.url) })
  if (!items.length) throw new RadarError('没有找到相关结果，换个关键词试试。')
  return {
    kind: 'search',
    title: '专项查询：' + query,
    summary: '找到 ' + items.length + ' 条公开结果，点标题查看原文。',
    keyPoints: [],
    algorithms: [],
    results: items.slice(0, 4).map(function (item) {
      return { title: item.title, url: item.url, snippet: item.snippet }
    }),
    fetchedAt: nowIso(),
  }
}

const TRAINING_RUNS_ROOT = process.env.INSIGHT_TRAINING_RUNS || ''
let TRAINING_CACHE = { at: 0, findings: [] }

function trainingTimeliness(finishedAt) {
  const ms = Date.parse(String(finishedAt || ''))
  if (!Number.isFinite(ms)) return 40
  const days = Math.max(0, (Date.now() - ms) / 86400000)
  if (days <= 2) return 100
  if (days <= 7) return 85
  if (days <= 14) return 68
  if (days <= 30) return 48
  return 25
}

async function scanTrainingFindings(maxAgeDays) {
  if (Date.now() - TRAINING_CACHE.at < 30 * 60 * 1000) return TRAINING_CACHE.findings
  let entries = []
  try {
    entries = await fsp.readdir(TRAINING_RUNS_ROOT, { withFileTypes: true })
  } catch {
    TRAINING_CACHE = { at: Date.now(), findings: [] }
    return []
  }
  const runs = []
  for (const entry of entries) {
    if (!entry.isDirectory || !entry.isDirectory()) continue
    const summaryPath = path.join(TRAINING_RUNS_ROOT, entry.name, 'summary.json')
    try {
      const st = await fsp.stat(summaryPath)
      if (Date.now() - st.mtimeMs > maxAgeDays * 86400000) continue
      const raw = JSON.parse(await fsp.readFile(summaryPath, 'utf8'))
      runs.push({ raw: raw, summaryPath: summaryPath, mtime: st.mtimeMs })
    } catch {
      /* skip unreadable run */
    }
  }
  runs.sort(function (a, b) { return b.mtime - a.mtime })
  const findings = []
  for (const run of runs.slice(0, 3)) {
    const s = run.raw || {}
    const id = String(s.id || path.basename(path.dirname(run.summaryPath)))
    const finished = s.finished_at || s.updated_at || s.started_at
    const best = Number(s.best && (s.best.value !== undefined ? s.best.value : s.best.dev_wer))
    const test = Number(s.best && (s.best.test_value !== undefined ? s.best.test_value : s.best.test_wer))
    const blank = Number(s.final && (s.final.dev_blank_ratio !== undefined ? s.final.dev_blank_ratio : (s.final.dev && s.final.dev.blank_ratio)))
    const bestText = Number.isFinite(best) ? (best * 100).toFixed(1) + '%' : '未记录'
    const testText = Number.isFinite(test) ? (test * 100).toFixed(1) + '%' : '未记录'
    const blankText = Number.isFinite(blank) ? (blank * 100).toFixed(1) + '%' : '未记录'
    const status = String(s.status || 'unknown')
    const done = Number(s.epochs_done) || 0
    const total = Number(s.epochs_total) || 0
    const failed = status === 'failed' || Boolean(s.error)
    const interrupted = failed || /interrupted|cancelled|killed/i.test(status)
    const running = status === 'running'
    const blankHigh = Number.isFinite(blank) && blank >= 0.95
    const risky = blankHigh || Number.isFinite(best) && best >= 1
    const shortRun = total > 0 && total <= 1
    const type = interrupted ? 'gap' : risky ? 'risk' : 'opportunity'
    const statusText = status === 'running' ? '运行中' : status === 'interrupted' ? '已中断' : status === 'failed' ? '失败' : status === 'completed' ? '已完成' : '未知状态'
    const title = '训练观察：' + trainingDisplayName(String(s.name || id)) + ' · 验证错误率 ' + bestText
    const summary = '最佳验证错误率 ' + bestText + '，测试错误率 ' + testText + '，空白帧占比 ' + blankText + '；状态 ' + statusText + '，' + done + '/' + total + ' 轮。'
    let why = ''
    let action = ''
    if (interrupted) {
      why = '问题：训练在 ' + done + '/' + total + ' 轮中断，当前验证错误率 ' + bestText + ' 只代表前 ' + done + ' 轮，不能直接当最终结论。'
      action = '初步方向：先看日志尾部错误栈，确认是显存、进程还是数据问题；从最近检查点续跑剩余轮次，再和完整实验对比。'
    } else if (running) {
      why = '问题：训练还在 ' + done + '/' + total + ' 轮，指标尚未收敛，现在改配置容易把问题归因错。'
      action = '初步方向：先等下一轮评估，重点看 dev WER 和 blank 是否继续下降；收敛前不要改配置。'
    } else if (blankHigh) {
      why = '问题：空白帧占比 ' + blankText + ' 偏高，模型可能塌缩到只输出空白标签，当前错误率不可信。'
      action = '初步方向：先做小样本过拟合，检查标签对齐、CTC 空白标签和学习率；仍异常就回退到上一稳定实验。'
    } else if (shortRun) {
      why = '问题：这次只跑了 ' + done + '/' + total + ' 轮，错误率 ' + bestText + ' 不足以判断模型好坏。'
      action = '初步方向：至少跑到 20-30 轮或触发早停，再和 M3 实验的 56.2% 基线对比；期间不要换数据。'
    } else {
      why = '问题：这次训练给出了可对比的基线，但还要确认稳定性和可复现性。'
      action = '初步方向：和历史最佳对比；提升就保留配置，变差就查数据、超参和随机种子差异。'
    }
    const scored = scoreFinding({ relevance: 90, actionability: 75, timeliness: trainingTimeliness(finished), confidence: 95, novelty: 60, penalty: 0 })
    if (scored.tier === 'dropped') continue
    const finding = normalizeFinding({
      key: 'training:' + id,
      category: 'C7',
      type: type,
      title: title,
      summary: summary,
      intro: '这是项目内部的一次真实训练记录，下面是自动整理出的状态和下一步。',
      concepts: [
        { term: '验证错误率', explain: '模型在验证集上的错误比例，越低越好。' },
        { term: '空白帧占比', explain: 'CTC 输出中空白标签的比例，过高可能说明模型塌缩。' },
      ],
      why: why,
      action: action,
      source: run.summaryPath,
      url: '',
      relevance: scored.relevance,
      actionability: scored.actionability,
      timeliness: scored.timeliness,
      confidence: scored.confidence,
      novelty: scored.novelty,
      penalty: scored.penalty,
      score: scored.score,
      impact: type === 'risk' || type === 'gap' ? 'high' : 'medium',
      tier: scored.tier,
      status: 'new',
      feedback: '',
      localized: true,
      gateReasons: [],
    })
    if (finding) findings.push(finding)
  }
  TRAINING_CACHE = { at: Date.now(), findings: findings }
  return findings
}

function sameLocalDay(a, b) {
  const x = new Date(a)
  const y = new Date(b)
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate()
}

const HF_CACHE = { at: 0, items: [] }

async function fetchHfPapers(maxAgeDays) {
  if (Date.now() - HF_CACHE.at < 10 * 60 * 1000) return HF_CACHE.items
  let data = null
  let lastError = null
  for (let attempt = 0; attempt < 2 && !data; attempt += 1) {
    try {
      data = await fetchJson('https://hf-mirror.com/api/daily_papers?limit=10', 15000)
    } catch (error) {
      lastError = error
      await new Promise(function (resolve) { setTimeout(resolve, 500) })
    }
  }
  if (!data) throw lastError || new Error('HF fetch failed')
  const rows = Array.isArray(data) ? data : (data && Array.isArray(data.papers) ? data.papers : [])
  const items = []
  for (const row of rows) {
    const paper = row && row.paper && typeof row.paper === 'object' ? row.paper : row
    if (!paper || !paper.title) continue
    const id = String(paper.id || '').trim()
    if (!id) continue
    const title = String(paper.title || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    const summary = String(paper.summary || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    const published = paper.publishedAt || paper.submittedOnDailyAt || paper.createdAt
    if (!isFreshPublished(published, Date.now(), maxAgeDays)) continue
    const text = title + ' ' + summary
    if (!/sign language|hand pose|hand gesture|hand reconstruction|hand shape|gesture|skeleton|keypoint|pose estimation|human pose|wilor|mediapipe|rtmpose|rtmw/i.test(text)) continue
    const topic = '视觉识别模型'
    const item = {
      id: idOf('hf:' + id),
      topic: topic,
      title: 'HF 每日论文：' + title,
      snippet: summary ? '摘要：' + summary + '（来源：HF 每日论文）' : '来源：HF 每日论文',
      url: 'https://huggingface.co/papers/' + encodeURIComponent(id),
      publishedAt: published ? new Date(Date.parse(published)).toISOString() : null,
      source: 'hf',
    }
    if (!isRelevantItem(item, [topic], { allowEnglish: true })) continue
    const risk = riskHits(item.title + ' ' + item.snippet)
    items.push(Object.assign({}, item, { fetchedAt: nowIso(), risk: risk.length > 0, riskWords: risk }))
  }
  HF_CACHE.at = Date.now()
  HF_CACHE.items = items
  return items
}

/** 按主题联网关注：Bing 中文 RSS + GitHub Releases + arXiv/OpenAlex 学术源。 */
async function watchWeb(ctx, store, sessionId, options) {
  const opts = options && typeof options === 'object' ? options : {}
  const state = await store.load()
  const session = state.sessions[sessionId]
  if (!session || !session.armed) throw new RadarError('疑点雷达未启用：请先在右侧栏点一次「启用本任务」。')
  const maxAgeDays = Number(state.settings.maxAgeDays) || 7

  const manual = typeof opts.query === 'string' ? cleanTopic(opts.query) : ''
  if (manual && !isSearchableTopic(manual)) {
    throw new RadarError('查询词太泛（如 bug / error / 代码），请换成与手语项目相关的具体主题。')
  }
  let topics = []
  if (manual) {
    topics = [manual]
  } else {
    topics = session.topics.map(function (t) { return t.name }).filter(function (t) { return isSearchableTopic(t) && isProjectRelevant(t) && isWebTopicRelevant(t, t) }).slice(0, 2)
    if (!topics.length) {
      topics = Array.from(new Set(session.cards.map(function (c) { return c.topic }).filter(function (t) { return isSearchableTopic(t) && isProjectRelevant(t) && isWebTopicRelevant(t, t) }))).slice(0, 2)
    }
  }

  const queries = []
  const seenQuery = new Set()
  function pushQuery(query, topic) {
    const text = String(query || '').trim()
    if (!text || seenQuery.has(text)) return
    seenQuery.add(text)
    queries.push({ query: text, topic: String(topic || '') })
  }
  if (manual) {
    pushQuery(manual + ' 最新 进展 问题', manual)
  } else {
    if (topics[0]) {
      const context = domainContext([topics[0]])
      const prefix = context && topics[0].indexOf(context) < 0 ? context + ' ' : ''
      pushQuery(prefix + topics[0] + ' 最新 进展 问题', topics[0])
    }
    for (const item of PROJECT_QUERIES) pushQuery(item.query, item.topic)
  }

  const items = []
  const errors = []
  const dropReasons = { freshness: 0, relevance: 0, duplicate: 0, other: 0 }
  for (const entry of queries.slice(0, 4)) {
    try {
      const xml = await fetchText(bingUrl(entry.query))
      const parsed = parseRss(xml, 6)
      for (const raw of parsed) {
        if (!isFreshPublished(raw.publishedAt, Date.now(), maxAgeDays)) { dropReasons.freshness += 1; continue }
        const publishedMs = parsePublishedAt(raw.publishedAt)
        const candidate = {
          topic: entry.topic || topics[0] || '手语项目',
          title: raw.title,
          snippet: raw.snippet,
          url: raw.url,
          publishedAt: publishedMs ? new Date(publishedMs).toISOString() : null,
        }
        if (!isRelevantItem(candidate, [candidate.topic].concat(topics))) { dropReasons.relevance += 1; continue }
        if (items.some(function (item) { return item.url === raw.url })) { dropReasons.duplicate += 1; continue }
        const risk = riskHits(raw.title + ' ' + raw.snippet)
        items.push({
          id: idOf('web:' + raw.url),
          topic: candidate.topic,
          title: raw.title,
          url: raw.url,
          snippet: raw.snippet,
          publishedAt: candidate.publishedAt,
          fetchedAt: nowIso(),
          risk: risk.length > 0,
          riskWords: risk,
        })
      }
    } catch (error) {
      errors.push(entry.query + ' -> ' + messageOf(error))
    }
  }

  const releaseAgeDays = Number(state.settings.maxReleaseAgeDays) || 30
  for (const source of GITHUB_REPOS) {
    try {
      const releases = await fetchGithubReleases(source.repo, source.topic, releaseAgeDays)
      for (const item of releases) {
        if (items.some(function (existing) { return existing.url === item.url })) { dropReasons.duplicate += 1; continue }
        const risk = riskHits(item.title + ' ' + item.snippet)
        items.push(Object.assign({}, item, { fetchedAt: nowIso(), risk: risk.length > 0, riskWords: risk }))
      }
    } catch (error) {
      errors.push('GitHub ' + source.repo + ' -> ' + messageOf(error))
    }
  }

  let localFindings = []
  try {
    localFindings = await scanTrainingFindings(30)
  } catch (error) {
    errors.push('训练历史 -> ' + messageOf(error))
  }

  const academicAgeDays = Number(state.settings.maxAcademicAgeDays) || 14
  try {
    const hfItems = await fetchHfPapers(academicAgeDays)
    for (const item of hfItems) {
      if (items.some(function (existing) { return existing.url === item.url })) { dropReasons.duplicate += 1; continue }
      items.push(item)
    }
  } catch (error) {
    errors.push('HF daily_papers -> ' + messageOf(error))
  }
  for (const spec of ARXIV_QUERIES) {
    try {
      const found = await fetchArxiv(spec.topic, spec.query, academicAgeDays)
      for (const item of found) {
        if (items.some(function (existing) { return existing.url === item.url })) { dropReasons.duplicate += 1; continue }
        items.push(item)
      }
    } catch (error) {
      errors.push('arXiv ' + spec.topic + ' -> ' + messageOf(error))
    }
  }
  for (const spec of OPENALEX_QUERIES) {
    try {
      const found = await fetchOpenAlex(spec.topic, spec.query, academicAgeDays)
      for (const item of found) {
        if (items.some(function (existing) { return existing.url === item.url })) { dropReasons.duplicate += 1; continue }
        items.push(item)
      }
    } catch (error) {
      errors.push('OpenAlex ' + spec.topic + ' -> ' + messageOf(error))
    }
  }

  return store.update(function (next) {
    const target = next.sessions[sessionId]
    if (!target || !target.armed) return { skipped: true, added: 0, alerts: 0, fetched: items.length, errors: errors }
    const added = mergeWeb(target, items, next.settings.maxWebItems)
    const addedFindings = []
    const nowAt = nowIso()
    let realtimeToday = target.findings.filter(function (finding) {
      return finding.tier === 'realtime' && finding.createdAt && sameLocalDay(finding.createdAt, nowAt)
    }).length
    for (const item of target.web) {
      const finding = findingFromWebItem(item)
      if (!finding) continue
      if (finding.tier === 'dropped') continue
      if (finding.tier === 'realtime' && realtimeToday >= 5) {
        finding.tier = 'digest'
        finding.gateReasons = Array.from(new Set(finding.gateReasons.concat(['daily_realtime_cap'])))
      } else if (finding.tier === 'realtime' && target.findings.some(function (old) {
        return old.category === finding.category && old.tier === 'realtime' && old.createdAt && sameLocalDay(old.createdAt, nowAt)
      })) {
        finding.tier = 'digest'
        finding.gateReasons = Array.from(new Set(finding.gateReasons.concat(['same_category_24h'])))
      }
      const got = mergeFindings(target, [finding], next.settings.maxFindings)
      if (got.length) {
        addedFindings.push(got[0])
        if (finding.tier === 'realtime') realtimeToday += 1
      }
    }
    for (const finding of localFindings) {
      if (!finding || finding.tier === 'dropped') continue
      if (finding.tier === 'realtime' && realtimeToday >= 5) {
        finding.tier = 'digest'
        finding.gateReasons = Array.from(new Set(finding.gateReasons.concat(['daily_realtime_cap'])))
      } else if (finding.tier === 'realtime' && target.findings.some(function (old) {
        return old.category === finding.category && old.tier === 'realtime' && old.createdAt && sameLocalDay(old.createdAt, nowAt)
      })) {
        finding.tier = 'digest'
        finding.gateReasons = Array.from(new Set(finding.gateReasons.concat(['same_category_24h'])))
      }
      const got = mergeFindings(target, [finding], next.settings.maxFindings)
      if (got.length) {
        addedFindings.push(got[0])
        if (finding.tier === 'realtime') realtimeToday += 1
      }
    }
    const extCards = added.slice(0, 2).map(function (item) {
      return {
        id: idOf('ext:' + item.url),
        kind: 'extended',
        topic: item.topic,
        statement: '「' + item.topic + '」最新动态：' + clip(String(item.title || ''), 100).text + (item.snippet ? '——' + clip(String(item.snippet), 80).text : ''),
        evidence: '网络来源：' + item.url,
        publishedAt: item.publishedAt,
        source: item.source,
        at: nowIso(),
        key: 'ext:' + item.url,
      }
    })
    if (extCards.length) mergeCards(target, extCards, next.settings.maxCards)
    const alerts = detectAlerts({ cards: target.cards, webItems: added, existing: target.alerts, sessionId: sessionId })
    let newAlerts = 0
    for (const alert of alerts) {
      if (addAlert(target, alert, next.settings.maxAlerts)) newAlerts += 1
    }
    const sourceCounts = {}
    for (const item of items) {
      const source = item.source || 'web'
      sourceCounts[source] = (sourceCounts[source] || 0) + 1
    }
    target.lastWebAt = nowIso()
    target.updatedAt = nowIso()
    target.lastWatch = {
      at: nowIso(),
      fetched: items.length,
      added: added.length,
      findingsAdded: addedFindings.length,
      dropped: Math.max(0, items.length - added.length),
      dropReasons: dropReasons,
      sources: sourceCounts,
      errors: errors.slice(0, 4),
    }
    target.lastError = errors.length
      ? '联网部分失败：' + errors[0]
      : (added.length ? '' : '本轮没有找到与手语项目（视觉识别 / NLP 模型 / 学术论文）相关的最新内容')
    return { fetched: items.length, added: added.length, findingsAdded: addedFindings.length, alerts: newAlerts, errors: errors, topics: topics, extended: extCards.length, sources: sourceCounts, dropReasons: dropReasons }
  })
}

async function tick(ctx, store) {
  const state = await store.load()
  const armed = Object.values(state.sessions).filter(function (s) { return s.armed })
  if (!armed.length) return
  const now = Date.now()
  for (const session of armed) {
    const lastScan = session.lastScanAt ? Date.parse(session.lastScanAt) : 0
    if (!lastScan || now - lastScan >= state.settings.intervalSec * 1000) {
      try {
        await scanSession(ctx, store, session.id)
      } catch (error) {
        await store.update(function (next) {
          const target = next.sessions[session.id]
          if (!target) return
          target.lastError = '读取对话失败：' + messageOf(error)
          target.lastScanAt = nowIso()
        })
      }
    }
    const lastWeb = session.lastWebAt ? Date.parse(session.lastWebAt) : 0
    if (!lastWeb || now - lastWeb >= state.settings.webIntervalSec * 1000) {
      try {
        await watchWeb(ctx, store, session.id, {})
      } catch (error) {
        await store.update(function (next) {
          const target = next.sessions[session.id]
          if (!target) return
          target.lastError = '联网关注失败：' + messageOf(error)
          target.lastWebAt = nowIso()
        })
      }
    }
  }
}

async function statePayload(ctx, store, url, extra) {
  const state = await store.load()
  const sessions = await listSessionInfo(ctx, state)
  const requested = url && url.searchParams ? String(url.searchParams.get('sessionId') || '') : ''
  const sessionId = pickSession(sessions, state, requested)
  const session = sessionId ? state.sessions[sessionId] : undefined
  const summary = url && url.searchParams ? url.searchParams.get('summary') === '1' : false
  return {
    ok: true,
    sessions: sessions,
    sessionId: sessionId,
    session: summary ? sessionSummary(session) : publicSession(session),
    settings: state.settings,
    file: store.file,
    service: { sessionQuery: Boolean(serviceOf(ctx, 'sessionQuery')) },
    now: nowIso(),
    ...(extra ? { result: extra } : {}),
  }
}

async function handleFetch(request, ctx, store) {
  try {
    const url = new URL(request.url, 'http://127.0.0.1')
    if (request.method === 'GET' || request.method === 'HEAD') {
      return json(200, await statePayload(ctx, store, url))
    }
    const raw = await request.text()
    if (raw.length > MAX_BODY_BYTES) return json(413, { ok: false, error: '请求体过大。' })
    let payload = {}
    try {
      payload = raw ? JSON.parse(raw) : {}
    } catch {
      return json(400, { ok: false, error: '请求体不是合法 JSON。' })
    }
    const action = String(payload && payload.action ? payload.action : '')
    const sessionId = String((payload && payload.sessionId) || url.searchParams.get('sessionId') || '')
    if (!sessionId) throw new RadarError('缺少 sessionId：请重新打开右侧栏后再试。')
    if (!url.searchParams.get('sessionId')) url.searchParams.set('sessionId', sessionId)

    if (action === 'query') {
      const query = String(payload && payload.query ? payload.query : '').trim()
      if (!query) throw new RadarError('请输入文章链接或关键词。')
      const result = await analyzeSpecialQuery(query)
      const saved = await store.update(function (state) {
        const session = ensureSession(state, sessionId, {})
        const finding = normalizeFinding({
          key: 'query:' + idOf(query.toLowerCase()),
          category: 'C1',
          type: 'reference',
          title: result.title || query,
          summary: result.summary || '',
          why: '用户专项查询：' + clip(query, 300).text,
          action: result.url ? '打开原文，判断是否采用' : '查看算法说明',
          source: result.host || (result.kind === 'topic' ? '本地算法说明' : '专项查询'),
          url: result.url || '',
          score: 0,
          impact: 'unknown',
          tier: 'inbox',
          status: 'new',
          feedback: '',
        })
        if (!finding) return { added: 0, id: '', total: session.findings.length }
        const added = mergeFindings(session, [finding], state.settings.maxFindings)
        session.updatedAt = nowIso()
        return { added: added.length, id: finding.id, total: session.findings.length }
      })
      return json(200, { ok: true, result: Object.assign({}, result, { findingId: saved.id }), finding: saved })
    }

    if (action === 'findings') {
      const incoming = payload && Array.isArray(payload.findings)
        ? payload.findings
        : (payload && payload.finding ? [payload.finding] : [])
      const result = await store.update(function (state) {
        const session = ensureSession(state, sessionId, {})
        const added = mergeFindings(session, incoming, state.settings.maxFindings)
        session.updatedAt = nowIso()
        return { added: added.length, total: session.findings.length }
      })
      return json(200, await statePayload(ctx, store, url, result))
    }

    if (action === 'feedback') {
      const target = String(payload.target || 'finding')
      const id = String(payload.id || '')
      const value = String(payload.value || '')
      if (!id) throw new RadarError('缺少反馈对象 id。')
      const result = await store.update(function (state) {
        const session = state.sessions[sessionId]
        if (!session) return { updated: false }
        if (target === 'finding') {
          const finding = session.findings.find(function (item) { return item.id === id || item.key === id })
          if (!finding) return { updated: false }
          finding.feedback = value
          if (value === 'adopted') finding.status = 'adopted'
          else if (value === 'dismissed') finding.status = 'dismissed'
          else if (value === 'seen') finding.status = 'seen'
          finding.updatedAt = nowIso()
          return { updated: true, id: finding.id, target: target, value: value }
        }
        const list = target === 'card' ? session.cards : target === 'web' ? session.web : []
        const item = list.find(function (entry) { return entry.id === id })
        if (!item) return { updated: false }
        item.feedback = value
        return { updated: true, id: item.id, target: target, value: value }
      })
      return json(200, await statePayload(ctx, store, url, result))
    }

    if (action === 'enable') {
      const sessionQuery = serviceOf(ctx, 'sessionQuery')
      if (!sessionQuery || typeof sessionQuery.readSurface !== 'function') throw new RadarError('当前 DSH 版本没有提供会话读取服务。')
      const infoList = await listSessionInfo(ctx, await store.load())
      const info = infoList.find(function (s) { return s.id === sessionId })
      const title = (info && info.title) || await readSessionTitle(ctx, sessionId)
      const snapshot = await sessionQuery.readSurface(sessionId)
      const userCount = extractSurface(snapshot).userCount
      if (!userCount) throw new RadarError('这次任务还没有开始（会话里没有用户任务消息）。先在对话里发出任务，再回来点一次「启用本任务」。')
      await store.update(function (state) {
        const session = ensureSession(state, sessionId, info || {})
        session.armed = true
        session.armedAt = nowIso()
        session.disabledAt = null
        if (title) session.title = title
        if (info && info.cwd) session.cwd = info.cwd
      })
      let scan = null
      try {
        scan = await scanSession(ctx, store, sessionId)
      } catch (error) {
        logWarn(ctx, '疑点雷达：启用后的首次扫描失败：' + messageOf(error))
        scan = { error: messageOf(error) }
      }
      return json(200, await statePayload(ctx, store, url, { enabled: true, scan: scan }))
    }

    if (action === 'disable') {
      const result = await store.update(function (state) {
        const session = ensureSession(state, sessionId, {})
        session.armed = false
        session.disabledAt = nowIso()
        return { disabled: true }
      })
      return json(200, await statePayload(ctx, store, url, result))
    }

    if (action === 'reset') {
      const result = await store.update(function (state) {
        const session = state.sessions[sessionId]
        if (!session) return { reset: false }
        session.armed = false
        session.disabledAt = nowIso()
        session.cards = []
        session.web = []
        session.alerts = []
        session.findings = []
        session.topics = []
        session.seenSeq = 0
        session.seenCount = 0
        session.lastScanAt = null
        session.lastWebAt = null
        session.lastError = ''
        session.stats = { turns: 0, cards: 0, web: 0, alerts: 0 }
        return { reset: true }
      })
      return json(200, await statePayload(ctx, store, url, result))
    }

    if (action === 'scan') {
      const result = await scanSession(ctx, store, sessionId)
      return json(200, await statePayload(ctx, store, url, result))
    }

    if (action === 'watch') {
      const result = await watchWeb(ctx, store, sessionId, { query: typeof payload.query === 'string' ? payload.query : '' })
      return json(200, await statePayload(ctx, store, url, result))
    }

    if (action === 'ack') {
      const id = String(payload.id || '')
      const result = await store.update(function (state) {
        const session = state.sessions[sessionId]
        if (!session) return { ack: false }
        return { ack: ackAlert(session, id) }
      })
      return json(200, await statePayload(ctx, store, url, result))
    }

    if (action === 'ackAll') {
      const result = await store.update(function (state) {
        const session = state.sessions[sessionId]
        if (!session) return { ack: 0 }
        return { ack: ackAllAlerts(session) }
      })
      return json(200, await statePayload(ctx, store, url, result))
    }

    if (action === 'settings') {
      const result = await store.update(function (state) {
        if (payload.intervalSec !== undefined) {
          const n = Math.floor(Number(payload.intervalSec))
          if (Number.isFinite(n)) state.settings.intervalSec = Math.min(3600, Math.max(15, n))
        }
        if (payload.webIntervalSec !== undefined) {
          const n = Math.floor(Number(payload.webIntervalSec))
          if (Number.isFinite(n)) state.settings.webIntervalSec = Math.min(3600, Math.max(60, n))
        }
        return { settings: state.settings }
      })
      return json(200, await statePayload(ctx, store, url, result))
    }

    return json(400, { ok: false, error: '未知操作：' + action })
  } catch (error) {
    const known = error instanceof RadarError
    return json(known ? 400 : 500, {
      ok: false,
      error: known ? error.message : '疑点雷达操作失败：' + messageOf(error),
      code: known ? error.code : 'insight-radar/internal',
    })
  }
}

function defineTool(def) {
  return {
    name: def.name,
    description: def.description,
    parameters: def.parameters || { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: function (_args, value) {
        return [{ type: 'text', text: value && typeof value.text === 'string' ? value.text : JSON.stringify(value) }]
      },
    },
    timeoutMs: 120000,
    isConcurrencySafe: function () { return false },
    execute: async function (args, exec) {
      const text = await def.execute(args || {}, exec)
      return { ok: true, text: text }
    },
  }
}

function toolDefinitions(ctx, store) {
  return [
    defineTool({
      name: 'insight_status',
      description: '查看当前会话「疑点雷达」状态：是否已启用、学习卡片数、网络关注数、未读疑点数。',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      execute: async function (_args, exec) {
        const id = sessionIdOf(exec)
        if (!id) return '无法确定当前会话。'
        const state = await store.load()
        const session = state.sessions[id]
        if (!session) return '当前任务还没有疑点雷达记录。请用户在右侧栏打开「疑点雷达」并点一次「启用本任务」。'
        const unread = session.alerts.filter(function (a) { return !a.ack }).length
        const findingsNew = session.findings.filter(function (f) { return f.status === 'new' }).length
        return ['疑点雷达：' + (session.armed ? '已启用' : '未启用'), '发现：' + session.findings.length + ' 条（新 ' + findingsNew + '）', '学习卡片：' + session.cards.length + ' 条', '网络关注：' + session.web.length + ' 条', '未读疑点：' + unread + ' 条', '最近扫描：' + (session.lastScanAt || '从未'), '最近联网：' + (session.lastWebAt || '从未'), session.lastError ? '最近错误：' + session.lastError : ''].filter(Boolean).join('\n')
      },
    }),
    defineTool({
      name: 'insight_learn',
      description: '给「疑点雷达」记录一张学习卡片：从对话里提炼的可核查结论、版本/接口/参数事实。只在用户已启用本任务时生效。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['statement'],
        properties: {
          statement: { type: 'string', description: '要记住的结论，一句话，可核查。' },
          topic: { type: 'string', description: '主题（库名/项目名/概念），省略时自动抽取。' },
          kind: { type: 'string', enum: ['self', 'extended', 'agent'], description: 'self=对话自学习，extended=宽展学习，agent=DSH 主动记录。' },
          evidence: { type: 'string', description: '证据或来源，例如文件路径、命令输出、链接。' },
          confidence: { type: 'number', description: '0-1 置信度，默认 0.7。' },
        },
      },
      execute: async function (args, exec) {
        const id = sessionIdOf(exec)
        if (!id) return '无法确定当前会话。'
        const state = await store.load()
        const session = state.sessions[id]
        if (!session || !session.armed) return '疑点雷达未启用：需要用户在右侧栏「疑点雷达」里对本任务点一次「启用本任务」。本次未记录。'
        const statement = clip(String(args.statement || '').trim(), 500).text
        if (!statement) return 'statement 不能为空。'
        const topic = cleanTopic(args.topic || extractTopic(statement))
        if (!topic) return '无法从 statement 抽取主题，请显式传 topic。'
        const kind = args.kind === 'self' || args.kind === 'extended' ? args.kind : 'agent'
        const confidence = Math.max(0, Math.min(1, Number(args.confidence) || 0.7))
        const card = {
          id: idOf('card:' + statement),
          kind: kind,
          topic: topic,
          statement: statement,
          evidence: clip(String(args.evidence || 'DSH 主动记录').trim(), 300).text,
          confidence: confidence,
          at: nowIso(),
        }
        const result = await store.update(function (next) {
          const target = next.sessions[id]
          if (!target || !target.armed) return null
          const added = mergeCards(target, [card], next.settings.maxCards)
          mergeTopics(target, [topic])
          target.updatedAt = nowIso()
          return { added: added.length, total: target.cards.length }
        })
        if (!result) return '疑点雷达刚刚被停用，本次未记录。'
        return result.added ? '已记录学习卡片「' + topic + '」，当前共 ' + result.total + ' 条。' : '这张卡片已存在（去重），当前共 ' + result.total + ' 条。'
      },
    }),
    defineTool({
      name: 'insight_finding',
      description: '记录一条对项目完善有帮助的发现（缺口/风险/机会/参考/行动），进入右侧「为你发现」。优先记录大局观层面的内容：模型选择、模型结构、训练方法、数据策略、端侧部署；写明对项目大局的意义（why）和全局建议（action），不要记零碎小技巧。只在用户已启用本任务时生效。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['title'],
        properties: {
          category: { type: 'string', enum: ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7'], description: 'C1 模型论文 / C2 数据集 / C3 工具库 / C4 训练方法 / C5 端侧 / C6 竞品政策 / C7 内部异常' },
          contentType: { type: 'string', enum: ['paper', 'repo', 'dataset', 'news', 'internal'], description: '内容类型：paper 论文文献 / repo 工具库 / dataset 数据集 / news 公开资讯 / internal 项目内部；省略时自动判断。' },
          dimensions: { type: 'array', items: { type: 'string', enum: ['model_choice', 'architecture', 'training', 'data', 'deployment'] }, description: '项目维度标签：model_choice 模型选择 / architecture 模型结构 / training 训练方法 / data 数据策略 / deployment 端侧部署；省略时自动判断。' },
          type: { type: 'string', enum: ['gap', 'risk', 'opportunity', 'reference', 'action'], description: '发现类型' },
          title: { type: 'string', description: '一句话标题' },
          summary: { type: 'string', description: '简要说明' },
          why: { type: 'string', description: '为什么对本项目有帮助' },
          action: { type: 'string', description: '下一步可执行动作' },
          source: { type: 'string', description: '来源/证据' },
          url: { type: 'string', description: '公开链接；没有就省略' },
          impact: { type: 'string', enum: ['high', 'medium', 'low', 'unknown'], description: '影响程度，默认 unknown' },
          confidence: { type: 'number', description: '0-1 置信度，默认 0.7' },
        },
      },
      execute: async function (args, exec) {
        const id = sessionIdOf(exec)
        if (!id) return '无法确定当前会话。'
        const state = await store.load()
        const session = state.sessions[id]
        if (!session || !session.armed) return '疑点雷达未启用：需要用户在右侧栏「疑点雷达」里对本任务点一次「启用本任务」。本次未记录。'
        const title = clip(String(args.title || '').trim(), 300).text
        if (!title) return 'title 不能为空。'
        const finding = normalizeFinding({
          key: 'tool:' + idOf(id + ':' + title),
          category: String(args.category || 'C1'),
          contentType: args.contentType ? String(args.contentType) : undefined,
          dimensions: Array.isArray(args.dimensions) ? args.dimensions : undefined,
          type: String(args.type || 'opportunity'),
          title: title,
          summary: String(args.summary || ''),
          why: String(args.why || ''),
          action: String(args.action || ''),
          source: String(args.source || 'DSH 主动记录'),
          url: String(args.url || ''),
          score: 0,
          impact: String(args.impact || 'unknown'),
          tier: 'inbox',
          status: 'new',
          feedback: '',
        })
        if (!finding) return '发现内容不完整。'
        const result = await store.update(function (next) {
          const target = next.sessions[id]
          if (!target || !target.armed) return null
          const added = mergeFindings(target, [finding], next.settings.maxFindings)
          target.updatedAt = nowIso()
          return { added: added.length, total: target.findings.length }
        })
        if (!result) return '疑点雷达刚刚被停用，本次未记录。'
        return result.added ? '已记录发现「' + title + '」，当前共 ' + result.total + ' 条。' : '这条发现已存在（去重），当前共 ' + result.total + ' 条。'
      },
    }),
    defineTool({
      name: 'insight_doubt',
      description: '给「疑点雷达」记一条疑点/风险提醒：发现矛盾、不确定、版本冲突、潜在问题时调用。只在用户已启用本任务时生效。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['title'],
        properties: {
          title: { type: 'string', description: '一句话疑点标题。' },
          detail: { type: 'string', description: '具体说明：冲突点、影响、需要核对什么。' },
          severity: { type: 'string', enum: ['high', 'medium', 'low'], description: '严重程度，默认 medium。' },
          evidence: { type: 'array', items: { type: 'string' }, description: '证据链接或文件路径，最多 6 条。' },
        },
      },
      execute: async function (args, exec) {
        const id = sessionIdOf(exec)
        if (!id) return '无法确定当前会话。'
        const state = await store.load()
        const session = state.sessions[id]
        if (!session || !session.armed) return '疑点雷达未启用：需要用户在右侧栏「疑点雷达」里对本任务点一次「启用本任务」。本次未记录。'
        const title = clip(String(args.title || '').trim(), 300).text
        if (!title) return 'title 不能为空。'
        const severity = args.severity === 'high' || args.severity === 'low' ? args.severity : 'medium'
        const evidence = Array.isArray(args.evidence) ? args.evidence.filter(function (e) { return typeof e === 'string' && e.trim() }).slice(0, 6) : []
        const alert = {
          id: idOf('doubt:' + title + ':' + String(args.detail || '')),
          severity: severity,
          kind: 'doubt',
          title: title,
          detail: clip(String(args.detail || '').trim(), 1200).text,
          evidence: evidence,
          at: nowIso(),
          ack: false,
          key: 'doubt:' + id + ':' + idOf(title),
        }
        const result = await store.update(function (next) {
          const target = next.sessions[id]
          if (!target || !target.armed) return null
          const added = addAlert(target, alert, next.settings.maxAlerts)
          target.updatedAt = nowIso()
          return { added: added, total: target.alerts.length }
        })
        if (!result) return '疑点雷达刚刚被停用，本次未记录。'
        return result.added ? '已记录疑点「' + title + '」，当前未读疑点 ' + result.total + ' 条中的一部分。' : '相同的疑点已存在，未重复记录。'
      },
    }),
    defineTool({
      name: 'insight_watch',
      description: '立即让「疑点雷达」联网关注一次：按主题（或指定 query）从 Bing 中文搜索 RSS 拉最新内容，去重并生成疑点提醒。只在用户已启用本任务时生效。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string', description: '可选：指定查询词；省略时用已学习到的主题。' },
        },
      },
      execute: async function (args, exec) {
        const id = sessionIdOf(exec)
        if (!id) return '无法确定当前会话。'
        const result = await watchWeb(ctx, store, id, { query: typeof args.query === 'string' ? args.query : '' })
        const lines = ['联网关注完成：抓取 ' + result.fetched + ' 条，新增 ' + result.added + ' 条，新增疑点 ' + result.alerts + ' 条。']
        if (result.errors && result.errors.length) lines.push('部分失败：' + result.errors.slice(0, 2).join('；'))
        return lines.join('\n')
      },
    }),
  ]
}

function radarRules(store, assembly) {
  const scope = assembly && assembly.scope && typeof assembly.scope === 'object' ? assembly.scope : {}
  const id = typeof scope.id === 'string' ? scope.id : ''
  if (!id) return ''
  const session = store.loadSync().sessions[id]
  if (!session || !session.armed) return ''
  return [
    '【疑点雷达】本次任务已启用。',
    '- 出现新的可核查结论（版本、接口、参数、行为）时，调用 insight_learn 记录（topic + statement）。',
    '- 发现矛盾、风险、不确定或与网络最新信息冲突时，调用 insight_doubt。',
    '- 需要联网核对最新内容时，调用 insight_watch（可带 query）。',
    '- 发现对项目有帮助的缺口/机会/工具/数据集/方法时，调用 insight_finding 记录到「为你发现」：自动带内容类型（论文文献/工具库/数据集/公开资讯/项目内部）和项目维度标签（模型选择/模型结构/训练方法/数据策略/端侧部署）。',
    '- insight_finding 优先记大局观内容：模型选择、模型结构、训练方法、数据策略、端侧部署；why 写清对项目大局的意义，action 写全局建议，不记零碎小技巧。',
    '- 不要重复记录；未启用时这些工具不会生效。',
  ].join('\n')
}

export const __test = { createStore, handleFetch, listSessionInfo, scanSession, watchWeb, fetchArxiv, fetchOpenAlex, fetchGithubReleases, fetchHfPapers, scanTrainingFindings }

export function apply(ctx) {
  let logger = console
  try {
    if (typeof ctx.logger === 'function') logger = ctx.logger('dsh-insight-radar')
  } catch {
    logger = console
  }
  const store = createStore(logger)
  store.load().then(function (state) {
    if (state.migratedFrom) return store.save(state)
    return undefined
  }).catch(function () { /* ignore */ })

  for (const definition of toolDefinitions(ctx, store)) {
    ctx.effect(function () { return ctx.tools.register(definition) }, 'dsh-insight-radar: tool ' + definition.name)
  }

  ctx.inject(['connection'], function (scope) {
    scope.effect(function () {
      return scope.connection.fetch.register({
        path: API_PATH,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: function (request) { return handleFetch(request, ctx, store) },
      })
    }, 'dsh-insight-radar: api')
  })

  ctx.inject(['systemPrompt'], function (scope) {
    scope.effect(function () {
      return scope.systemPrompt.context({
        name: 'insight-radar',
        order: 880,
        text: function (assembly) { return radarRules(store, assembly) },
      })
    }, 'dsh-insight-radar: rules')
  })

  ctx.effect(function () {
    const timer = setInterval(function () {
      tick(ctx, store).catch(function (error) {
        logWarn(ctx, '疑点雷达：定时任务失败：' + messageOf(error))
      })
    }, TICK_MS)
    return function () { clearInterval(timer) }
  }, 'dsh-insight-radar: loop')
}
