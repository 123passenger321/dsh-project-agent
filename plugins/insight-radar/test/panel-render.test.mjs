import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientSource = readFileSync(path.join(here, '..', 'client.js'), 'utf8')

function extractPanel() {
  const start = clientSource.indexOf('    function Panel(props) {')
  assert.ok(start >= 0, 'Panel not found')
  const brace = clientSource.indexOf('{', start)
  let depth = 0
  for (let i = brace; i < clientSource.length; i += 1) {
    if (clientSource[i] === '{') depth += 1
    else if (clientSource[i] === '}') {
      depth -= 1
      if (depth === 0) return clientSource.slice(start, i + 1)
    }
  }
  throw new Error('Panel braces not balanced')
}

function makeReact(queue) {
  let index = 0
  const React = {
    useState(initial) {
      const value = index < queue.length ? queue[index] : initial
      index += 1
      return [value, function () {}]
    },
    useEffect() {},
    useCallback(fn) { return fn },
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
  }
  return React
}

function loadPanel(React) {
  const S = new Proxy({}, { get() { return {} } })
  const factory = new Function(
    'React', 'h', 'S', 'api', 'fmtTime', 'severityStyle', 'kindLabel', 'alertKindLabel', 'getCurrentSessionId',
    'isCleanAlert', 'isCleanCard', 'isCleanWeb', 'sourceLabel', 'displayWebTitle', 'displayWebSnippet', 'categoryLabel',
    'contentTypeOf', 'contentTypeLabel', 'dimensionLabel', 'buildBigPicture', 'DIMENSION_GUIDES', 'DIMENSION_LABELS',
    extractPanel() + '\nreturn Panel;',
  )
  return factory(
    React,
    React.createElement,
    S,
    async function () { return {} },
    function () { return '刚刚' },
    function () { return {} },
    function () { return '自学习' },
    function () { return '风险' },
    function () { return 'session-test' },
    function () { return true },
    function () { return true },
    function () { return true },
    function () { return '来源' },
    function (item) { return item && item.title ? item.title : '观察' },
    function (item) { return item && item.snippet ? item.snippet : '' },
    function (value) { return value ? '发现' : '发现' },
    function (finding) { return finding && finding.contentType ? finding.contentType : 'news' },
    function (value) { return value === 'repo' ? '工具库' : value === 'paper' ? '论文文献' : '公开资讯' },
    function (value) { return value === 'model_choice' ? '模型选择' : value === 'architecture' ? '模型结构' : '端侧部署' },
    function (findings) {
      const list = Array.isArray(findings) ? findings : []
      return [
        { id: 'model_choice', label: '模型选择', question: '识别主干与关键点模型怎么选？', count: list.filter(function (f) { return f.macro && f.dimensions && f.dimensions.indexOf('model_choice') >= 0 }).length, items: [] },
        { id: 'architecture', label: '模型结构', question: '网络结构怎么调？', count: list.filter(function (f) { return f.macro && f.dimensions && f.dimensions.indexOf('architecture') >= 0 }).length, items: [] },
        { id: 'training', label: '训练方法', question: '训练策略怎么定？', count: 0, items: [] },
        { id: 'data', label: '数据策略', question: '数据与评测怎么配？', count: 0, items: [] },
        { id: 'deployment', label: '端侧部署', question: '便携眼镜端怎么落地？', count: 0, items: [] },
      ]
    },
    [{ id: 'model_choice', label: '模型选择' }, { id: 'architecture', label: '模型结构' }, { id: 'training', label: '训练方法' }, { id: 'data', label: '数据策略' }, { id: 'deployment', label: '端侧部署' }],
    { model_choice: '模型选择', architecture: '模型结构', training: '训练方法', data: '数据策略', deployment: '端侧部署' },
  )
}

const PAYLOAD = {
  sessionId: 'session-test',
  file: 'C:/tmp/insight-radar/state.json',
  settings: {},
  sessions: [{ id: 'session-test', title: '测试任务', live: true }],
  session: {
    id: 'session-test',
    title: '测试任务',
    armed: true,
    lastScanAt: new Date().toISOString(),
    lastWebAt: new Date().toISOString(),
    lastError: '',
    counts: { cards: 2, web: 1, alerts: 2, findings: 1, findingsNew: 1, unread: 1 },
    cards: [
      { id: 'c1', kind: 'self', topic: 'DSH', statement: 'DSH 支持插件', evidence: '对话', at: new Date().toISOString() },
      { id: 'c2', kind: 'extended', topic: 'Bing', statement: 'Bing RSS 可用', evidence: '测试', at: new Date().toISOString() },
    ],
    web: [
      { id: 'w1', topic: 'DSH', title: 'DSH 新版发布', url: 'https://example.com/dsh', snippet: '更新', fetchedAt: new Date().toISOString(), risk: true },
    ],
    findings: [
      { id: 'f1', key: 'f1', category: 'C3', contentType: 'repo', dimensions: ['model_choice', 'deployment'], macro: true, type: 'opportunity', title: '新工具发现', summary: '一个可用的新工具', intro: '这是测试简介。', concepts: [{ term: '测试概念', explain: '测试解释。' }], why: '属于模型选型层面的取舍', action: '全局建议：先做选型对比', source: 'test', url: 'https://example.com/tool', tier: 'inbox', status: 'new', score: 80, lastSeenAt: new Date().toISOString() },
      { id: 'f2', key: 'f2', category: 'C1', contentType: 'paper', dimensions: ['architecture'], macro: true, type: 'opportunity', title: 'KiMamba-FS', summary: '手语识别论文', intro: '属于手语识别方向的研究', concepts: [], why: '属于模型结构层面的设计', action: '全局建议：评估结构可迁移性', source: 'arxiv', url: 'https://arxiv.org/abs/1', tier: 'digest', status: 'new', score: 90, lastSeenAt: new Date().toISOString() },
    ],
    alerts: [
      { id: 'a1', severity: 'high', kind: 'risk', title: '风险提醒', detail: '检查版本', evidence: ['https://example.com/dsh'], at: new Date().toISOString(), ack: false },
      { id: 'a2', severity: 'low', kind: 'doubt', title: '已读疑点', detail: '', evidence: [], at: new Date().toISOString(), ack: true },
    ],
  },
}

test('Panel 初始未启用态渲染不抛错', () => {
  const Panel = loadPanel(makeReact([null, '', '', '', true]))
  const tree = Panel()
  assert.equal(tree.type, 'div')
  assert.ok(tree.children.length > 0)
  const text = JSON.stringify(tree)
  assert.ok(text.includes('专项查询'), 'special query section should render')
  assert.ok(text.includes('输入文章链接或关键词'), 'special query input should render')
})

test('Panel 已启用数据态渲染不抛错（覆盖 openAlerts/readAlerts/cardGroups）', () => {
  const Panel = loadPanel(makeReact([PAYLOAD, 'session-test', '', '', false]))
  const tree = Panel()
  assert.equal(tree.type, 'div')
  const text = JSON.stringify(tree)
  assert.ok(text.includes('风险提醒'), 'unread alert should render')
  assert.ok(text.includes('已读疑点'), 'read alerts should render')
  assert.ok(text.includes('自学习'), 'card groups should render')
  assert.ok(text.includes('为你发现'), 'findings section should render')
  assert.ok(text.includes('新工具发现'), 'finding card should render')
  assert.ok(text.includes('项目大局观'), 'big picture section should render')
  assert.ok(text.includes('模型选择'), 'dimension chips should render')
  assert.ok(text.includes('论文文献'), 'content type filter/label should render')
  assert.ok(text.includes('模型结构'), 'architecture dimension label should render')
  assert.ok(text.includes('只看这类'), 'big picture filter button should render')
})
