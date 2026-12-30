import test from 'node:test'
import assert from 'node:assert/strict'
import {
  answerAlgorithmTopic,
  buildBigPicture,
  classifyContentType,
  detectAlerts,
  inferDimensions,
  extractHtmlArticle,
  extractSurface,
  summarizeArticle,
  extractTopics,
  findingFromWebItem,
  localizeAutoFinding,
  localizeTrainingFinding,
  mergeFindings,
  mergeWeb,
  normalizeFinding,
  normalizeState,
  publicSession,
  parseArxiv,
  parseOpenAlex,
  sourceFromUrl,
  VERSION,
  isChineseText,
  isFreshPublished,
  isProjectRelevant,
  isWebTopicRelevant,
  parsePublishedAt,
  isRelevantItem,
  isSearchableTopic,
  learnFromMessages,
  sanitizeSession,
} from '../lib/core.mjs'

test('泛化词（bug/ops_glob）不能当主题，手语/疑点主题可用', () => {
  assert.equal(isSearchableTopic('bug'), false)
  assert.equal(isSearchableTopic('ops_glob'), false)
  assert.equal(isSearchableTopic('path'), false)
  assert.equal(isSearchableTopic('@local/dsh-insight-radar@1.0.0'), false)
  assert.equal(isSearchableTopic('Promise.all'), false)
  assert.equal(isSearchableTopic('needsClarify=true'), false)
  assert.equal(isSearchableTopic('手语识别'), true)
  assert.equal(isSearchableTopic('疑点雷达'), true)
  const topics = extractTopics('修复bug，疑点雷达要跟手语系统上下文相关')
  assert.ok(topics.includes('疑点雷达'))
  assert.ok(!topics.includes('bug'))
})

test('自学习只收具体事实，标题/表格/工具旁白不进卡片', () => {
  const messages = [
    { role: 'user', text: '修复疑点雷达的bug，让它跟手语系统上下文相关', at: new Date().toISOString() },
    { role: 'assistant', text: '## 自查\n| 项 | 结果 |\n| --- | --- |\n已调用工具完成修复。', at: new Date().toISOString() },
    { role: 'assistant', text: 'node --test 11/11 通过；文件在 C:/work/insight_radar/bundle/client.js。', at: new Date().toISOString() },
  ]
  const learned = learnFromMessages(messages, { maxCards: 3 })
  assert.ok(learned.cards.length >= 1)
  for (const card of learned.cards) {
    assert.ok(!/^[#|]/.test(card.statement))
    assert.ok(!/已调用工具/.test(card.statement))
  }
  assert.ok(learned.cards.some((card) => /11\/11|client\.js/.test(card.statement)))
  assert.ok(!learned.topics.includes('bug'))
})

test('泛化主题不会产生疑点提醒', () => {
  const cards = [{ topic: 'bug', statement: 'bug 是缺陷', evidence: '对话·用户任务' }]
  const web = [{
    topic: 'bug',
    title: 'BUG 英文单词释义',
    snippet: 'bug 是昆虫，也是程序错误',
    url: 'https://dictionary.cambridge.org/dictionary/english/bug',
  }]
  assert.deepEqual(detectAlerts({ cards, webItems: web, existing: [], sessionId: 's1' }), [])
})

test('sanitizeSession 清掉 bug/词典垃圾，保留手语主题', () => {
  const session = {
    armed: true,
    stats: { turns: 1 },
    topics: [{ name: 'bug', hits: 3 }, { name: '手语识别', hits: 2 }],
    cards: [
      { kind: 'self', topic: 'bug', statement: '## 自查', evidence: '对话·助手' },
      { kind: 'self', topic: '手语识别', statement: '手语识别准确率 92%', evidence: '对话·助手结论' },
    ],
    web: [
      { topic: 'bug', title: 'BUG 英文单词释义', url: 'https://dictionary.cambridge.org/dictionary/english/bug' },
      { topic: '手语识别', title: '手语识别最新进展', url: 'https://example.com/sign', snippet: '模型准确率提升', publishedAt: new Date().toISOString() },
    ],
    alerts: [
      { title: '网络最新内容对「bug」发出风险信号：bug' },
      { title: '手语识别风险' },
    ],
  }
  const clean = sanitizeSession(session)
  assert.equal(clean.cards.length, 1)
  assert.equal(clean.web.length, 1)
  assert.equal(clean.alerts.length, 1)
  assert.equal(clean.cards[0].topic, '手语识别')
})

test('中文与相关性过滤：英文词典页淘汰，中文手语结果保留', () => {
  assert.equal(isChineseText('BUG is a defect'), false)
  assert.equal(isChineseText('手语识别模型准确率提升'), true)
  assert.equal(isRelevantItem({
    topic: '手语识别',
    title: 'BUG 英文单词释义',
    snippet: 'bug 是昆虫',
    url: 'https://dictionary.cambridge.org/dictionary/english/bug',
  }, ['手语识别']), false)
  assert.equal(isRelevantItem({
    topic: '手语识别',
    title: '手语识别最新进展',
    snippet: '模型准确率提升',
    url: 'https://example.com/sign',
  }, ['手语识别']), true)
})
test('项目主题/相关性：拒绝 M4 汽车与代码标识，保留视觉/NLP 模型', () => {
  assert.equal(isSearchableTopic('M4 · BiLSTM-CTC · RTMW · rtwm（399 维）'), false)
  assert.equal(isSearchableTopic('RTMW'), true)
  assert.equal(isSearchableTopic('pickSession'), false)
  assert.equal(isSearchableTopic('比如视觉识别模型'), false)
  assert.equal(isProjectRelevant('宝马 M4 汽车报价'), false)
  assert.equal(isProjectRelevant('手语识别 RTMPose 姿态估计'), true)
  assert.equal(isRelevantItem({
    topic: 'M4',
    title: '宝马 M4 报价',
    snippet: '汽车之家',
    url: 'https://example.com/bmw',
  }, ['M4']), false)
  assert.equal(isRelevantItem({
    topic: '手语识别',
    title: '手语识别新模型 RTMPose 发布',
    snippet: '姿态估计准确率提升',
    url: 'https://example.com/sign',
  }, ['手语识别']), true)
})

test('自学习可产出多张项目卡片', () => {
  const messages = [
    { role: 'user', text: '手语识别双流融合：RTMW 和 MediaPipe 两套姿态模型做权重调度', at: new Date().toISOString() },
    { role: 'assistant', text: '双流融合已移到 02 页，v1.4.64，前端 51 项 + 融合 7 项测试全过。', at: new Date().toISOString() },
    { role: 'assistant', text: '手语翻译 NLP 模型使用 Transformer，WER 指标需要继续优化。', at: new Date().toISOString() },
  ]
  const learned = learnFromMessages(messages, { maxCards: 8 })
  assert.ok(learned.cards.length >= 2)
  assert.ok(learned.cards.every((card) => !/宝马|BMW|汽车/.test(card.statement)))
})
test('发布时间解析与项目主题门槛', () => {
  assert.ok(parsePublishedAt('周日, 05 7月 2026 16:26:00 GMT') > 0)
  assert.equal(isFreshPublished('2026-12-01T00:00:00Z', Date.parse('2026-12-03T00:00:00Z'), 7), true)
  assert.equal(isFreshPublished('2026-11-01T00:00:00Z', Date.parse('2026-12-03T00:00:00Z'), 7), false)
  assert.equal(isFreshPublished(undefined, new Date('2026-12-03T00:00:00Z').getTime(), 7), false)
  assert.equal(isWebTopicRelevant('视觉识别模型', 'DeepSeek-R1 发布，模型能力提升'), false)
  assert.equal(isWebTopicRelevant('视觉识别模型', 'RTMPose 手部关键点检测'), true)
  assert.equal(isWebTopicRelevant('NLP 模型', 'NLP 大模型 Transformer'), true)
})

test('sanitizeSession 丢弃过期网页和过期宽展卡片', () => {
  const old = new Date(Date.now() - 30 * 86400000).toISOString()
  const fresh = new Date().toISOString()
  const session = {
    cards: [
      { kind: 'extended', topic: '姿态估计', statement: '「姿态估计」最新动态：RTMPose 新版本', evidence: '网络来源：x', publishedAt: fresh, at: fresh },
      { kind: 'extended', topic: '姿态估计', statement: '「姿态估计」最新动态：旧内容', evidence: '网络来源：y', publishedAt: old, at: fresh },
    ],
    web: [
      { topic: '姿态估计', title: 'RTMPose 新版本', snippet: '姿态估计更新', url: 'https://example.com/a', publishedAt: fresh },
      { topic: '姿态估计', title: 'RTMPose 旧教程', snippet: '姿态估计教程', url: 'https://example.com/b', publishedAt: old },
      { topic: 'NLP 模型', title: 'DeepSeek-R1 发布，NLP 大模型性能对标 o1 正式版', snippet: 'NLP 大模型 2025年发布', url: 'https://example.com/r1', publishedAt: fresh },
    ],
    alerts: [],
    topics: [],
    stats: {},
  }
  const clean = sanitizeSession(session)
  assert.equal(clean.cards.length, 1)
  assert.equal(clean.web.length, 1)
})
test('旧模型旧年份内容不进入网络关注', () => {
  assert.equal(isRelevantItem({
    topic: 'NLP 模型',
    title: 'DeepSeek-R1 发布，NLP 大模型性能对标 o1 正式版',
    snippet: 'NLP 大模型 2025年发布，能力提升',
    url: 'https://example.com/r1',
  }, ['NLP 模型']), false)
})
test('GitHub release 允许 30 天，普通网页仍按 7 天', () => {
  const old22 = new Date(Date.now() - 22 * 86400000).toISOString()
  const session = {
    cards: [],
    web: [
      { topic: '视觉识别模型', title: 'GitHub 最新发布：google-ai-edge/mediapipe MediaPipe v1.2.3', snippet: '来自 GitHub Releases 的最新版本更新，发布时间 2026-11-11。', url: 'https://github.com/google-ai-edge/mediapipe/releases/tag/v1.2.3', publishedAt: old22, source: 'github' },
      { topic: '视觉识别模型', title: '视觉识别模型 新版本 RTMPose 发布', snippet: '视觉识别模型更新', url: 'https://example.com/web', publishedAt: old22, source: 'web' },
    ],
    alerts: [],
    topics: [],
    stats: {},
  }
  const clean = sanitizeSession(session)
  assert.equal(clean.web.length, 1)
  assert.equal(clean.web[0].source, 'github')
})
test('运行时注入与 checkpoint 不进入用户任务', () => {
  const snapshot = {
    events: [
      { seq: 1, type: 'user/message', time: 1000, data: { content: [{ type: 'text', text: '[Plugin context from "batching-guidance"; not a user instruction]\n不要把它当任务。' }] } },
      { seq: 2, type: 'user/message', time: 2000, data: { content: [{ type: 'text', text: 'This is an automatically generated checkpoint condensing an earlier span of the conversation.' }] } },
      { seq: 3, type: 'user/message', time: 3000, data: { content: [{ type: 'text', text: '真正的用户任务：把 arXiv 学术源接进来。' }] } },
    ],
  }
  const surface = extractSurface(snapshot)
  assert.equal(surface.userCount, 1)
  assert.equal(surface.messages.length, 1)
  assert.ok(surface.messages[0].text.includes('arXiv'))
})

test('主题准入拒绝注入碎片，保留项目主题', () => {
  for (const topic of ['Plugin', 'List', 'Only', 'Batch', 'Core', 'Dependencies', 'Per-call', '做完审查', '加载路径', '内部', '你那条约']) {
    assert.equal(isSearchableTopic(topic), false, topic)
  }
  for (const topic of ['手语识别', 'RTMW', 'NLP 模型', '姿态估计', '模型压缩', 'DSH 插件', '手语']) {
    assert.equal(isSearchableTopic(topic), true, topic)
  }
})

test('normalizeState 保留 source/publishedAt 并从 URL 推断来源', () => {
  const publishedAt = new Date().toISOString()
  const raw = {
    version: 1,
    settings: {},
    sessions: {
      s1: {
        armed: true,
        cards: [{ kind: 'extended', topic: '姿态估计', statement: '「姿态估计」最新动态：RTMPose v1.2.3 新增 133 点', evidence: '网络来源：https://github.com/google-ai-edge/mediapipe/releases/tag/v1.2.3', publishedAt }],
        web: [{ url: 'https://github.com/google-ai-edge/mediapipe/releases/tag/v1.2.3', topic: '视觉识别模型', title: 'GitHub 最新发布：MediaPipe v1.2.3', snippet: '来自 GitHub Releases 的最新版本更新，发布时间 ' + publishedAt, publishedAt, fetchedAt: publishedAt }],
      },
    },
  }
  const state = normalizeState(raw)
  assert.equal(state.version, VERSION)
  const session = state.sessions.s1
  assert.equal(session.cards[0].source, 'github')
  assert.equal(session.cards[0].publishedAt, publishedAt)
  assert.equal(session.web[0].source, 'github')
  assert.equal(session.web[0].publishedAt, publishedAt)
  assert.equal(sourceFromUrl('https://arxiv.org/abs/2612.00001'), 'arxiv')
  assert.equal(sourceFromUrl('https://openalex.org/W123'), 'openalex')
})

test('mergeWeb 命中同一 URL 时回填 source 而不是永久跳过', () => {
  const state = normalizeState({ sessions: { s1: { armed: true, web: [{ url: 'https://github.com/google-ai-edge/mediapipe/releases/tag/v1.2.3', topic: '视觉识别模型', title: 'GitHub 最新发布：MediaPipe v1.2.3', snippet: '来自 GitHub Releases 的最新版本更新，发布时间 2026-12-02。', publishedAt: new Date().toISOString(), fetchedAt: new Date().toISOString() }] } } })
  const session = state.sessions.s1
  session.web[0].source = ''
  const added = mergeWeb(session, [{ url: 'https://github.com/google-ai-edge/mediapipe/releases/tag/v1.2.3', topic: '视觉识别模型', title: 'GitHub 最新发布：MediaPipe v1.2.3', snippet: '来自 GitHub Releases 的最新版本更新，发布时间 2026-12-02。', publishedAt: new Date().toISOString(), source: 'github' }])
  assert.equal(added.length, 0)
  assert.equal(session.web[0].source, 'github')
})

test('arXiv/OpenAlex 解析与英文学术相关性', () => {
  const arxiv = '<feed><entry><title>Sign Language Recognition with RTMPose</title><id>https://arxiv.org/abs/2612.00001</id><summary>We present a hand pose and sign language recognition model.</summary><published>2026-12-02T00:00:00Z</published></entry></feed>'
  const arxivItems = parseArxiv(arxiv)
  assert.equal(arxivItems.length, 1)
  assert.equal(arxivItems[0].url, 'https://arxiv.org/abs/2612.00001')
  assert.ok(arxivItems[0].snippet.includes('sign language'))
  const openalex = { results: [{ title: 'Hand Pose Estimation with MediaPipe', id: 'https://openalex.org/W1', publication_date: '2026-12-01', abstract_inverted_index: { We: [0], propose: [1], 'pose': [2] } }] }
  const openalexItems = parseOpenAlex(openalex)
  assert.equal(openalexItems.length, 1)
  assert.ok(openalexItems[0].snippet.includes('pose'))
  const item = { topic: '姿态估计', title: 'arXiv 新论文：Human Pose Estimation with RTMPose', snippet: '摘要：We present pose estimation and hand pose recognition.', url: 'https://arxiv.org/abs/2612.00001', publishedAt: new Date().toISOString(), source: 'arxiv' }
  assert.equal(isRelevantItem(item, ['姿态估计'], { allowEnglish: true }), true)
  assert.equal(isRelevantItem(item, ['姿态估计']), false)
})

test('学术源 14 天宽限，普通网页仍 7 天', () => {
  const fresh = new Date(Date.now() - 10 * 86400000).toISOString()
  const old = new Date(Date.now() - 20 * 86400000).toISOString()
  const session = {
    cards: [],
    web: [
      { topic: '姿态估计', title: 'arXiv 新论文：Human Pose Estimation with RTMPose', snippet: '摘要：We present pose estimation.', url: 'https://arxiv.org/abs/1', publishedAt: fresh, source: 'arxiv' },
      { topic: '姿态估计', title: 'arXiv 新论文：Old Pose Estimation', snippet: '摘要：We present pose estimation.', url: 'https://arxiv.org/abs/2', publishedAt: old, source: 'arxiv' },
      { topic: '姿态估计', title: 'RTMPose 旧教程', snippet: '姿态估计教程', url: 'https://example.com/web', publishedAt: old, source: 'web' },
    ],
    alerts: [], topics: [], stats: {},
  }
  const clean = sanitizeSession(session)
  assert.equal(clean.web.length, 1)
  assert.equal(clean.web[0].source, 'arxiv')
})
test('学术源按主题精度过滤：对象姿态/语言学页面不进来', () => {
  const base = { url: 'https://arxiv.org/abs/1', publishedAt: new Date().toISOString(), source: 'arxiv' }
  assert.equal(isRelevantItem({ ...base, topic: '姿态估计', title: 'arXiv 新论文：6D Object Pose Distributions', snippet: '摘要：object pose estimation with world models' }, ['姿态估计'], { allowEnglish: true }), false)
  assert.equal(isRelevantItem({ ...base, topic: '姿态估计', title: 'arXiv 新论文：Human Hand Pose Estimation with RTMPose', snippet: '摘要：human hand pose and keypoint estimation' }, ['姿态估计'], { allowEnglish: true }), true)
  assert.equal(isRelevantItem({ ...base, topic: '视觉识别模型', title: 'OpenAlex 新论文：The Interfaces of Phonology in Sign Languages', snippet: '摘要：linguistics and phonology' }, ['视觉识别模型'], { allowEnglish: true }), false)
  assert.equal(isRelevantItem({ ...base, topic: '视觉识别模型', title: 'OpenAlex 新论文：Sign Language Recognition with MediaPipe', snippet: '摘要：deep learning model for sign language recognition' }, ['视觉识别模型'], { allowEnglish: true }), true)
})
test('文章抽取与 DQN/DQNOA 简化输出', () => {
  const html = '<html><head><meta property="og:title" content="DQNOA 文章"></head><body><div id="js_content"><p>DQNOA 是一种新型元启发式算法，灵感来自 DQN，用 9 种启发式算子。</p><p>DQN 用神经网络近似 Q 值，并使用经验回放与目标网络稳定训练。</p></div></body></html>'
  const article = extractHtmlArticle(html, 'https://mp.weixin.qq.com/s/example')
  assert.equal(article.title, 'DQNOA 文章')
  assert.ok(article.text.includes('DQNOA'))
  const result = summarizeArticle(article)
  assert.equal(result.kind, 'article')
  assert.ok(result.summary.includes('DQNOA'))
  assert.ok(result.keyPoints.length >= 1)
  assert.ok(result.algorithms.some((note) => note.key === 'dqn' || /DQN/.test(note.name)))
  const topic = answerAlgorithmTopic('DQN')
  assert.equal(topic.kind, 'topic')
  assert.ok(topic.keyPoints.length >= 1)
})
test('P0 findings 一级模型与类型保真', () => {
  const at = new Date().toISOString()
  const raw = {
    version: 2,
    sessions: {
      s1: {
        armed: true,
        cards: [{ kind: 'custom', topic: '手语识别', statement: '手语识别 支持 123 个关键点', at }],
        alerts: [{ kind: 'signal', title: '「手语识别」信号：接口弃用', detail: '旧接口弃用', url: 'https://example.com/a', at, ack: false }],
        findings: [{ category: 'C3', type: 'opportunity', title: '新工具发现', summary: '一个可用的新工具', why: '能减少训练时间', action: '试用', source: 'test', url: 'https://example.com/tool', tier: 'inbox', status: 'new' }],
        lastWatch: { at, fetched: 10, added: 2, dropped: 8, dropReasons: { freshness: 3, relevance: 4, duplicate: 1, other: 0 }, sources: { arxiv: 2 }, errors: [] },
      },
    },
  }
  const state = normalizeState(raw)
  assert.equal(state.migratedFrom, 2)
  const again = normalizeState(JSON.parse(JSON.stringify(state)))
  const session = again.sessions.s1
  assert.equal(again.version, VERSION)
  assert.equal(again.migratedFrom, null)
  assert.equal(session.cards[0].kind, 'custom')
  assert.equal(session.alerts[0].kind, 'signal')
  assert.equal(session.alerts[0].url, 'https://example.com/a')
  assert.equal(session.findings.length, 1)
  assert.equal(session.findings[0].title, '新工具发现')
  assert.equal(session.lastWatch.dropReasons.relevance, 4)
  const view = publicSession(session)
  assert.equal(view.counts.findings, 1)
  assert.equal(view.counts.findingsNew, 1)
  assert.equal(view.findings[0].category, 'C3')
  const duplicate = mergeFindings(session, [{ key: session.findings[0].key, category: 'C3', type: 'opportunity', title: '新工具发现', summary: '更新后的说明', source: 'test', url: 'https://example.com/tool' }], 200)
  assert.equal(duplicate.length, 0)
  assert.equal(session.findings.length, 1)
  assert.equal(session.findings[0].summary, '更新后的说明')
})
test('自动发现评分与分流', () => {
  const fresh = { topic: '姿态估计', title: 'RTMPose 新版本发布', snippet: '姿态估计和手部关键点更新', url: 'https://github.com/google-ai-edge/mediapipe/releases/tag/v1.3.0', source: 'github', publishedAt: new Date().toISOString() }
  const finding = findingFromWebItem(fresh)
  assert.ok(finding)
  assert.equal(finding.category, 'C3')
  assert.equal(finding.contentType, 'repo')
  assert.ok(finding.dimensions.includes('model_choice'))
  assert.equal(finding.macro, true)
  assert.ok(finding.score >= 78)
  assert.match(finding.title, /工具库|代码仓库/)
  assert.match(finding.intro, /版本|代码仓库/)
  assert.match(finding.why, /模型选型/)
  assert.ok(finding.concepts.length >= 1)
  assert.match(finding.action, /可以怎么用|初步方向/)
  assert.equal(finding.tier, 'realtime')
  const paper = findingFromWebItem({ topic: '姿态估计', title: 'arXiv 新论文：Human Pose Estimation with RTMPose', snippet: 'We present human pose keypoint estimation.', url: 'https://arxiv.org/abs/1', source: 'arxiv', publishedAt: new Date().toISOString() })
  assert.ok(paper)
  assert.equal(paper.contentType, 'paper')
  assert.ok(paper.dimensions.length >= 1)
  assert.match(paper.title, /Human Pose Estimation with RTMPose/)
  assert.ok(!/arXiv 新论文/.test(paper.title))
  assert.match(paper.intro, /参考|方向/)
  assert.match(paper.why, /模型|结构|训练|数据|端侧/)
  assert.ok(paper.concepts.length >= 1)
  assert.match(paper.action, /全局建议/)
  const risk = findingFromWebItem(Object.assign({}, fresh, { risk: true, url: 'https://github.com/google-ai-edge/mediapipe/releases/tag/v1.2.3' }))
  assert.equal(risk.type, 'risk')
})
test('旧英文卡片加载时重建成新叙事并带维度标签', () => {
  const old = {
    key: 'web:https://arxiv.org/abs/2',
    category: 'C1',
    type: 'opportunity',
    title: 'arXiv 新论文：Some English Title',
    summary: 'English abstract about sign language recognition and hand pose.',
    why: '与「姿态估计」相关；来源 arxiv',
    action: '打开原文，判断是否用于手语项目',
    source: 'arxiv',
    url: 'https://arxiv.org/abs/2',
    localized: false,
  }
  const localized = localizeAutoFinding(old)
  assert.equal(localized.localized, true)
  assert.equal(localized.title, 'Some English Title')
  assert.equal(localized.contentType, 'paper')
  assert.ok(Array.isArray(localized.dimensions) && localized.dimensions.length >= 1)
  assert.match(localized.intro, /参考|方向/)
  assert.notEqual(localized.why, '')
  assert.ok(localized.concepts.length >= 1)
  assert.match(localized.action, /全局建议/)
  const training = localizeTrainingFinding({ key: 'training:x', title: '训练异常：M3', summary: '最佳 dev WER 56.2%，blank 96.0%；状态 interrupted', why: '', action: '', localized: false })
  assert.match(training.why, /问题/)
  assert.match(training.action, /初步方向/)
  assert.match(training.intro, /训练/)
  assert.ok(training.concepts.length >= 1)
})

test('内容类型 + 项目维度双标签：论文/数据集/工具库/资讯', () => {
  const now = new Date().toISOString()
  const paper = findingFromWebItem({
    topic: '视觉识别模型',
    title: 'arXiv 新论文：KiMamba-FS: Kinematic Keyframe Selection and Text-Guided Mamba for Few-Shot Sign Language Recognition',
    snippet: 'Abstract: We propose a Mamba-based temporal architecture for few-shot sign language recognition with a lightweight decoder.',
    url: 'https://arxiv.org/abs/2612.00002',
    source: 'arxiv',
    publishedAt: now,
  })
  assert.ok(paper)
  assert.equal(paper.contentType, 'paper')
  assert.ok(paper.dimensions.includes('architecture'))
  assert.equal(paper.macro, true)
  assert.match(paper.title, /KiMamba-FS/)
  assert.match(paper.action, /全局建议/)
  const dataset = findingFromWebItem({
    topic: '视觉识别模型',
    title: 'arXiv 新论文：ISL-Connect: A Large-Scale Real-World Indian Sign Language Dataset Collected from Deaf Signers',
    snippet: 'Abstract: We release a large Indian sign language dataset with signer-independent splits and annotations.',
    url: 'https://arxiv.org/abs/2612.00003',
    source: 'arxiv',
    publishedAt: now,
  })
  assert.ok(dataset)
  assert.equal(dataset.contentType, 'dataset')
  assert.equal(dataset.category, 'C2')
  assert.ok(dataset.dimensions.includes('data'))
  const noise = findingFromWebItem({
    topic: 'NLP 模型',
    title: 'HF 每日论文：WebSearchActions: Harnessing Site Search Endpoints for Agentic and Federated Search',
    snippet: 'Abstract: LLM agents increasingly search on their own while they solve a task.',
    url: 'https://huggingface.co/papers/2612.26861',
    source: 'hf',
    publishedAt: now,
  })
  assert.equal(noise, null)
  assert.equal(classifyContentType({ source: 'github', title: 'GitHub 最新发布：google-ai-edge/mediapipe MediaPipe v1.5.0' }), 'repo')
  assert.equal(classifyContentType({ source: 'E:\\x\\summary.json', category: 'C7', title: '训练观察' }), 'internal')
  assert.ok(inferDimensions('lightweight quantized pose estimation transformer').includes('deployment'))
  assert.ok(inferDimensions('continuous sign language recognition with CTC and beam search').includes('training'))
})

test('旧状态迁移：清掉模板噪声，保留真论文并重算分类', () => {
  const now = new Date().toISOString()
  const raw = {
    version: 3,
    sessions: {
      s1: {
        armed: true,
        web: [
          { topic: '视觉识别模型', title: 'arXiv 新论文：KiMamba-FS: Kinematic Keyframe Selection and Text-Guided Mamba for Few-Shot Sign Language Recognition', snippet: '摘要：We propose a Mamba-based architecture for few-shot sign language recognition.', url: 'https://arxiv.org/abs/2612.00002', publishedAt: now, source: 'arxiv' },
          { topic: 'NLP 模型', title: 'HF 每日论文：Geometric Decomposition of Reasoning Logic in Latent Spaces', snippet: '摘要：latent chain-of-thought LLM reasoning methods', url: 'https://huggingface.co/papers/2612.28819', publishedAt: now, source: 'hf' },
        ],
        findings: [
          { key: 'web:https://arxiv.org/abs/2612.00002', category: 'C1', type: 'opportunity', title: '论文观察：手语识别', summary: '旧模板', source: 'arxiv', url: 'https://arxiv.org/abs/2612.00002', localized: true, tier: 'digest', status: 'new' },
          { key: 'web:https://huggingface.co/papers/2612.28819', category: 'C1', type: 'opportunity', title: '论文观察：大语言模型', summary: '旧模板', source: 'hf', url: 'https://huggingface.co/papers/2612.28819', localized: true, tier: 'digest', status: 'new' },
          { key: 'web:https://example.com/old-template', category: 'C1', type: 'opportunity', title: '论文观察：注意力模型', summary: '旧模板', source: 'arxiv', url: 'https://example.com/old-template', localized: true, tier: 'digest', status: 'new' },
          { key: 'query:dqn', category: 'C1', type: 'reference', title: 'DQN 算法', summary: '强化学习算法说明', source: '本地算法说明', url: '', localized: false, tier: 'inbox', status: 'new' },
        ],
      },
    },
  }
  const state = normalizeState(raw)
  const session = state.sessions.s1
  assert.equal(state.migratedFrom, 3)
  assert.equal(session.web.length, 1)
  assert.equal(session.findings.length, 2)
  const kept = session.findings.find((f) => f.key.indexOf('2612.00002') >= 0)
  assert.ok(kept)
  assert.equal(kept.contentType, 'paper')
  assert.ok(kept.dimensions.length >= 1)
  assert.match(kept.title, /KiMamba-FS/)
  assert.notEqual(kept.why, '')
  assert.ok(session.findings.some((f) => f.key === 'query:dqn'))
})

test('项目大局观：只聚合宏观维度，排除内部记录与已忽略', () => {
  const view = buildBigPicture([
    { id: 'a', title: 'KiMamba-FS', contentType: 'paper', dimensions: ['architecture', 'training'], macro: true, score: 90, status: 'new', action: '全局建议：x' },
    { id: 'b', title: 'ISL-Connect', contentType: 'dataset', dimensions: ['data'], macro: true, score: 80, status: 'new', action: '全局建议：y' },
    { id: 'c', title: '训练观察', contentType: 'internal', dimensions: ['training'], macro: false, score: 86, status: 'new', action: '初步方向' },
    { id: 'd', title: '已忽略的论文', contentType: 'paper', dimensions: ['architecture'], macro: true, score: 99, status: 'dismissed', action: 'x' },
  ])
  assert.equal(view.length, 5)
  const arch = view.find((g) => g.id === 'architecture')
  assert.equal(arch.count, 1)
  assert.equal(arch.items[0].title, 'KiMamba-FS')
  const training = view.find((g) => g.id === 'training')
  assert.equal(training.count, 1)
  assert.ok(training.items.every((item) => item.title !== '训练观察'))
  assert.equal(view.find((g) => g.id === 'data').items[0].title, 'ISL-Connect')
  const session = normalizeState({ sessions: { s1: { armed: true, findings: [{ key: 'web:https://arxiv.org/abs/9', category: 'C1', type: 'opportunity', title: 'x', source: 'arxiv', url: 'https://arxiv.org/abs/9', localized: true }] } } })
  assert.ok(Array.isArray(session.sessions.s1.findings))
  assert.ok(Array.isArray(publicSession(session.sessions.s1).bigPicture))
})
