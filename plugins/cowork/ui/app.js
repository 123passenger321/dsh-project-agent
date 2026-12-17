/**
 * Cowork 本地工作台前端。
 * 零第三方依赖：SSE 实时进度、轻量 Markdown 渲染、报告与历史。
 */

const KIND_LABELS = {
  analysis: '分析', coding: '编码', review: '审查', writing: '写作',
  long_context: '长文通读', translation: '翻译', ideation: '创意',
  factcheck: '事实核查', other: '通用',
}

const SIDE_LABELS = { dsh: 'DSH', kimi: 'Kimi' }
const SSE_EVENTS = ['lane:availability', 'plan', 'subtask:start', 'side:done', 'judge', 'merge', 'final', 'error', 'log', 'run:done']

// 反引号在模板里不好写，这里用字符码生成，供 Markdown 解析用。
const BACKTICK = String.fromCharCode(96)
const FENCE = BACKTICK + BACKTICK + BACKTICK
const INLINE_CODE = new RegExp(BACKTICK + '([^' + BACKTICK + ']+)' + BACKTICK, 'g')

const CHIPS = [
  '为 Cowork 双模型协同工作台写一份一页纸发布计划',
  '把下面的会议记录压缩成 5 条可执行结论',
  '审查这段并发代码的风险并给出修复建议',
  '把这份中文技术文档翻译成英文并统一术语',
]

const state = {
  availability: [],
  config: null,
  plan: null,
  runId: null,
  running: false,
  result: null,
  finalText: '',
  judges: new Map(),
  merges: new Map(),
  startedAt: 0,
  ticker: null,
  poller: null,
  sse: null,
  finishing: false,
  toastTimer: null,
}

const $ = (sel, root = document) => root.querySelector(sel)
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel))

const el = {}
function cacheDom() {
  Object.assign(el, {
    task: $('#task'),
    runBtn: $('#run-btn'),
    runLabel: $('#run-btn .btn-label'),
    runHint: $('#run-hint'),
    mode: $('#mode-select'),
    refresh: $('#refresh-btn'),
    chips: $('#chips'),
    planList: $('#plan-list'),
    planMeta: $('#plan-meta'),
    liveList: $('#live-list'),
    liveMeta: $('#live-meta'),
    logBox: $('#log-box'),
    logList: $('#log-list'),
    final: $('#final'),
    copyBtn: $('#copy-btn'),
    downloadBtn: $('#download-btn'),
    reportBox: $('#report-box'),
    reportBody: $('#report-body'),
    historyList: $('#history-list'),
    historyMeta: $('#history-meta'),
    outputDir: $('#output-dir'),
    toast: $('#toast'),
  })
}

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]))
}

function fmtDuration(ms) {
  const n = Number(ms) || 0
  if (n < 1000) return n + 'ms'
  const s = n / 1000
  if (s < 60) return s.toFixed(1) + 's'
  const m = Math.floor(s / 60)
  return m + '分' + Math.round(s % 60) + '秒'
}

function fmtTokens(value) {
  const n = Number(value) || 0
  if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M'
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k'
  return String(n)
}

function fmtTime(ts) {
  const n = Number(ts)
  if (!Number.isFinite(n) || n <= 0) return '—'
  try {
    return new Date(n).toLocaleString('zh-CN', { hour12: false })
  } catch {
    return new Date(n).toISOString()
  }
}

function short(text, max = 120) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  return s.length > max ? s.slice(0, max) + '…' : s
}

function toast(message, kind = 'info') {
  if (!el.toast) return
  el.toast.textContent = message
  el.toast.dataset.kind = kind
  el.toast.hidden = false
  clearTimeout(state.toastTimer)
  state.toastTimer = setTimeout(() => { el.toast.hidden = true }, 3600)
}

function appendLog(text) {
  if (!el.logList) return
  const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false })
  const li = document.createElement('li')
  const t = document.createElement('span')
  t.className = 't'
  t.textContent = stamp
  li.appendChild(t)
  li.appendChild(document.createTextNode(String(text)))
  el.logList.appendChild(li)
  while (el.logList.children.length > 200) el.logList.removeChild(el.logList.firstChild)
  if (el.logBox) {
    const summary = $('summary', el.logBox)
    if (summary) summary.textContent = '事件日志（' + el.logList.children.length + '）'
  }
}

/* ------------------------------------------------------------------ */
/* 轻量 Markdown 渲染（标题/列表/代码块/表格/引用）                      */
/* ------------------------------------------------------------------ */

function inlineFormat(text) {
  let s = esc(text)
  s = s.replace(INLINE_CODE, '<code>$1</code>')
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
  s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>')
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
  return s
}

function splitRow(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim())
}

function isTableSep(line) {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line)
}

function renderTable(header, rows) {
  const head = header.map((cell) => '<th>' + inlineFormat(cell) + '</th>').join('')
  const body = rows.map((row) => '<tr>' + row.map((cell) => '<td>' + inlineFormat(cell) + '</td>').join('') + '</tr>').join('')
  return '<table><thead><tr>' + head + '</tr></thead><tbody>' + body + '</tbody></table>'
}

function renderMarkdown(source) {
  const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n')
  const html = []
  let paragraph = []
  let i = 0

  const flushParagraph = () => {
    if (paragraph.length === 0) return
    html.push('<p>' + inlineFormat(paragraph.join(' ')) + '</p>')
    paragraph = []
  }

  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()

    // 围栏代码块
    if (trimmed.startsWith(FENCE)) {
      flushParagraph()
      const lang = trimmed.slice(FENCE.length).trim()
      const buffer = []
      i += 1
      while (i < lines.length && !lines[i].trim().startsWith(FENCE)) {
        buffer.push(lines[i])
        i += 1
      }
      i += 1
      const langAttr = lang ? ' data-lang="' + esc(lang) + '"' : ''
      html.push('<pre><code' + langAttr + '>' + esc(buffer.join('\n')) + '</code></pre>')
      continue
    }

    // 空行
    if (trimmed === '') {
      flushParagraph()
      i += 1
      continue
    }

    // 标题
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*)$/)
    if (heading) {
      flushParagraph()
      const level = heading[1].length
      const text = heading[2].replace(/\s+#+\s*$/, '')
      html.push('<h' + level + '>' + inlineFormat(text) + '</h' + level + '>')
      i += 1
      continue
    }

    // 分隔线
    const compact = trimmed.replace(/\s/g, '')
    if (compact.length >= 3 && /^[-*_]+$/.test(compact)) {
      flushParagraph()
      html.push('<hr />')
      i += 1
      continue
    }

    // 表格
    if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      flushParagraph()
      const header = splitRow(line)
      i += 2
      const rows = []
      while (i < lines.length && lines[i].trim() !== '' && lines[i].includes('|')) {
        rows.push(splitRow(lines[i]))
        i += 1
      }
      html.push(renderTable(header, rows))
      continue
    }

    // 引用
    if (/^\s{0,3}>/.test(line)) {
      flushParagraph()
      const buffer = []
      while (i < lines.length && /^\s{0,3}>/.test(lines[i])) {
        buffer.push(lines[i].replace(/^\s{0,3}>\s?/, ''))
        i += 1
      }
      html.push('<blockquote>' + renderMarkdown(buffer.join('\n')) + '</blockquote>')
      continue
    }

    // 列表
    const unordered = line.match(/^\s{0,3}[-*+]\s+(.*)$/)
    const ordered = line.match(/^\s{0,3}(\d+)[.)]\s+(.*)$/)
    if (unordered || ordered) {
      flushParagraph()
      const isOrdered = Boolean(ordered)
      const items = []
      while (i < lines.length) {
        const m = isOrdered
          ? lines[i].match(/^\s{0,3}(\d+)[.)]\s+(.*)$/)
          : lines[i].match(/^\s{0,3}[-*+]\s+(.*)$/)
        if (!m) break
        items.push(inlineFormat(isOrdered ? m[2] : m[1]))
        i += 1
      }
      const tag = isOrdered ? 'ol' : 'ul'
      html.push('<' + tag + '>' + items.map((item) => '<li>' + item + '</li>').join('') + '</' + tag + '>')
      continue
    }

    // 普通段落
    paragraph.push(trimmed)
    i += 1
  }

  flushParagraph()
  return html.join('\n')
}

/* ------------------------------------------------------------------ */
/* 权重展示（与引擎同源的近似值，仅供 UI 展示）                          */
/* ------------------------------------------------------------------ */

function clampN(value, low, high, fallback) {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback
  return Math.min(high, Math.max(low, n))
}

function computeWeights(subtask) {
  const weights = (state.config && state.config.weights) || {}
  const kinds = weights.capability || {}
  const defaults = weights.default || { dsh: 0.5, kimi: 0.5 }
  const zhBoost = weights.zhBoost || {}
  const kind = subtask && subtask.kind ? subtask.kind : 'other'
  const cap = {
    dsh: clampN(kinds.dsh && kinds.dsh[kind], 0, 1, clampN(defaults.dsh, 0, 1, 0.5)),
    kimi: clampN(kinds.kimi && kinds.kimi[kind], 0, 1, clampN(defaults.kimi, 0, 1, 0.5)),
  }
  if (subtask && subtask.zhOutput) {
    cap.dsh = Math.max(0, cap.dsh + (Number(zhBoost.dsh) || 0))
    cap.kimi = Math.max(0, cap.kimi + (Number(zhBoost.kimi) || 0))
  }
  const total = cap.dsh + cap.kimi
  if (!(total > 0)) return { dsh: 0.5, kimi: 0.5 }
  return { dsh: cap.dsh / total, kimi: cap.kimi / total }
}

function pct(value) {
  return Math.round(clampN(value, 0, 1, 0.5) * 100)
}

/* ------------------------------------------------------------------ */
/* 顶部体检                                                            */
/* ------------------------------------------------------------------ */

function setLamp(side, availability) {
  const lamp = document.getElementById('lamp-' + side)
  if (!lamp) return
  const detailEl = document.getElementById('lamp-' + side + '-detail')
  const entry = availability.find((item) => item && item.side === side)
  if (!entry) {
    lamp.dataset.state = 'unknown'
    if (detailEl) detailEl.textContent = '状态未知'
    return
  }
  const detail = String(entry.detail || '')
  if (entry.ok) {
    if (/mock|演示/i.test(detail)) {
      lamp.dataset.state = 'demo'
      if (detailEl) detailEl.textContent = '演示模式'
    } else {
      lamp.dataset.state = 'ok'
      if (detailEl) detailEl.textContent = entry.model || '可用'
    }
  } else {
    lamp.dataset.state = 'off'
    if (detailEl) detailEl.textContent = detail || '不可用'
  }
  lamp.title = [entry.label || SIDE_LABELS[side], entry.model, detail].filter(Boolean).join(' · ')
}

function renderLamps(availability) {
  const list = Array.isArray(availability) ? availability : []
  setLamp('dsh', list)
  setLamp('kimi', list)
  const usable = list.filter((item) => item && item.ok).length
  if (!el.runHint) return
  if (list.length === 0) {
    el.runHint.textContent = '运行时状态未知：可以先点「重新体检」，或直接用「演示」模式离线跑通。'
  } else if (usable > 0) {
    el.runHint.textContent = '当前 ' + usable + ' 侧可用；至少一侧可用即可开跑。'
  } else {
    el.runHint.textContent = '两侧都不可用：切到「演示」模式可以离线跑通完整流程。'
  }
}

async function loadStatus() {
  renderLamps([])
  try {
    const res = await fetch('/api/status?mode=' + encodeURIComponent(el.mode.value), { cache: 'no-store' })
    const data = await res.json().catch(() => ({}))
    if (!res.ok || data.ok === false) throw new Error(data.error || 'HTTP ' + res.status)
    state.availability = Array.isArray(data.availability) ? data.availability : []
    state.config = data.config || null
    renderLamps(state.availability)
    if (el.outputDir && data.outputDir) el.outputDir.textContent = data.outputDir
    if (Array.isArray(data.warnings) && data.warnings.length > 0) appendLog('配置警告：' + data.warnings.join('；'))
    appendLog('体检完成：' + state.availability.map((item) => SIDE_LABELS[item.side] + (item.ok ? '可用' : '不可用')).join(' · '))
  } catch (error) {
    renderLamps([])
    appendLog('体检失败：' + (error && error.message ? error.message : String(error)))
    toast('体检失败：' + (error && error.message ? error.message : String(error)), 'error')
  }
}

/* ------------------------------------------------------------------ */
/* 计划卡片                                                            */
/* ------------------------------------------------------------------ */

function buildStars(weight) {
  const n = Math.round(clampN(weight, 1, 5, 3))
  return '<span class="on">' + '★'.repeat(n) + '</span><span class="off">' + '☆'.repeat(5 - n) + '</span>'
}

function weightBarsHtml(subtask) {
  const w = computeWeights(subtask)
  return '' +
    '<div class="wbar"><span class="wlabel dsh">DSH</span><span class="track"><span class="fill dsh" style="width:' + pct(w.dsh) + '%"></span></span><span class="pct">' + pct(w.dsh) + '%</span></div>' +
    '<div class="wbar"><span class="wlabel kimi">Kimi</span><span class="track"><span class="fill kimi" style="width:' + pct(w.kimi) + '%"></span></span><span class="pct">' + pct(w.kimi) + '%</span></div>'
}

function buildPlanCard(subtask) {
  const card = document.createElement('article')
  card.className = 'card plan-card'
  card.id = 'plan-' + subtask.id
  const kind = subtask.kind || 'other'
  const weight = Math.round(clampN(subtask.weight, 1, 5, 3))
  card.innerHTML = '' +
    '<div class="card-top">' +
      '<span class="tid">' + esc(subtask.id) + '</span>' +
      '<span class="badge kind-' + esc(kind) + '">' + esc(KIND_LABELS[kind] || '通用') + '</span>' +
      '<span class="stars" title="重要度 ' + weight + '/5">' + buildStars(weight) + '</span>' +
      (subtask.needsLongContext ? '<span class="badge">长上下文</span>' : '') +
    '</div>' +
    '<h3 class="card-title">' + esc(subtask.title || '（未命名子任务）') + '</h3>' +
    '<div class="weight-bars">' + weightBarsHtml(subtask) + '</div>'
  card.title = String(subtask.prompt || subtask.title || '')
  return card
}

function renderPlan(plan) {
  if (!plan || !Array.isArray(plan.subtasks)) return
  state.plan = plan
  if (el.planList) {
    el.planList.innerHTML = ''
    for (const subtask of plan.subtasks) el.planList.appendChild(buildPlanCard(subtask))
  }
  if (el.planMeta) {
    const planner = plan.meta && plan.meta.planner === 'llm' ? '模型拆解' : '启发式拆解'
    el.planMeta.textContent = plan.subtasks.length + ' 个子任务 · ' + planner
  }
  for (const subtask of plan.subtasks) ensureLiveCard(subtask)
}

/* ------------------------------------------------------------------ */
/* 实时车道卡片                                                        */
/* ------------------------------------------------------------------ */

function laneHtml(side) {
  return '' +
    '<div class="lane" data-side="' + side + '" data-state="idle">' +
      '<span class="lane-dot" aria-hidden="true"></span>' +
      '<span class="lane-name">' + SIDE_LABELS[side] + '</span>' +
      '<span class="lane-text">等待开工</span>' +
      '<span class="lane-time"></span>' +
    '</div>'
}

function ensureLiveCard(subtask) {
  if (!el.liveList || !subtask || !subtask.id) return null
  const existing = document.getElementById('live-' + subtask.id)
  if (existing) return existing
  const empty = $('.empty', el.liveList)
  if (empty) empty.remove()
  const card = document.createElement('article')
  card.className = 'card live-card'
  card.id = 'live-' + subtask.id
  card.dataset.status = 'pending'
  card.innerHTML = '' +
    '<div class="live-head">' +
      '<span class="tid">' + esc(subtask.id) + '</span>' +
      '<h3>' + esc(subtask.title || '') + '</h3>' +
      '<span class="status-chip">等待</span>' +
    '</div>' +
    '<div class="lanes">' + laneHtml('dsh') + laneHtml('kimi') + '</div>' +
    '<div class="live-foot"><span class="judge-line"></span><span class="winner-line"></span><span class="merge-note"></span></div>'
  el.liveList.appendChild(card)
  return card
}

function liveCard(id) {
  return document.getElementById('live-' + id)
}

function setLane(id, side, laneState, text, time) {
  const card = liveCard(id)
  if (!card) return
  const lane = card.querySelector('.lane[data-side="' + side + '"]')
  if (!lane) return
  lane.dataset.state = laneState
  const textEl = lane.querySelector('.lane-text')
  if (textEl) textEl.textContent = text || ''
  const timeEl = lane.querySelector('.lane-time')
  if (timeEl) timeEl.textContent = time || ''
}

function setCardStatus(id, status, chipText) {
  const card = liveCard(id)
  if (!card) return
  card.dataset.status = status
  const chip = card.querySelector('.status-chip')
  if (chip) chip.textContent = chipText
}

function setCardFoot(id, judgeText, winnerText, noteText) {
  const card = liveCard(id)
  if (!card) return
  if (judgeText !== undefined) {
    const node = card.querySelector('.judge-line')
    if (node) node.textContent = judgeText
  }
  if (winnerText !== undefined) {
    const node = card.querySelector('.winner-line')
    if (node) node.textContent = winnerText
  }
  if (noteText !== undefined) {
    const node = card.querySelector('.merge-note')
    if (node) node.textContent = noteText
  }
}

function sideLatencyText(ok, latencyMs, errorText) {
  if (!ok) return '失败：' + short(errorText || '未知错误', 80)
  return '完成 ' + fmtDuration(latencyMs)
}

function bothLanesSettled(id) {
  const card = liveCard(id)
  if (!card) return false
  return $$('.lane', card).every((lane) => lane.dataset.state === 'ok' || lane.dataset.state === 'fail')
}

/* ------------------------------------------------------------------ */
/* 事件处理                                                            */
/* ------------------------------------------------------------------ */

function subtaskIdOf(data) {
  if (!data || typeof data !== 'object') return null
  return data.subtaskId || (data.subtask && data.subtask.id) || data.id || null
}

function handleEvent(type, data) {
  const payload = data && typeof data === 'object' ? data : {}
  switch (type) {
    case 'lane:availability': {
      const list = Array.isArray(payload.availability) ? payload.availability : (Array.isArray(payload) ? payload : null)
      if (list) {
        state.availability = list
        renderLamps(list)
        appendLog('车道可用性：' + list.map((item) => SIDE_LABELS[item.side] + (item.ok ? '可用' : '不可用')).join(' · '))
      }
      break
    }
    case 'plan': {
      const plan = payload.plan || payload
      if (plan && Array.isArray(plan.subtasks)) {
        renderPlan(plan)
        appendLog('计划完成：' + plan.subtasks.length + ' 个子任务')
        updateLiveMeta()
      }
      break
    }
    case 'subtask:start': {
      const id = subtaskIdOf(payload)
      if (!id) break
      const subtask = payload.subtask || (state.plan && state.plan.subtasks.find((item) => item.id === id)) || { id }
      ensureLiveCard(subtask)
      setCardStatus(id, 'running', '两侧开工')
      setLane(id, 'dsh', 'running', '运行中…', '')
      setLane(id, 'kimi', 'running', '运行中…', '')
      appendLog(id + ' 同时开工：' + short(subtask.title || '', 60))
      break
    }
    case 'side:done': {
      const id = subtaskIdOf(payload)
      if (!id) break
      const side = payload.side
      if (side !== 'dsh' && side !== 'kimi') break
      const ok = payload.ok !== false && !payload.error
      const latency = payload.latencyMs ?? payload.latency ?? payload.durationMs ?? 0
      setLane(id, side, ok ? 'ok' : 'fail', sideLatencyText(ok, latency, payload.error), ok ? fmtDuration(latency) : '')
      appendLog(id + ' ' + SIDE_LABELS[side] + (ok ? ' 完成 ' + fmtDuration(latency) : ' 失败：' + short(payload.error || '', 80)))
      if (bothLanesSettled(id)) setCardStatus(id, 'running', '待仲裁')
      break
    }
    case 'judge': {
      const id = subtaskIdOf(payload)
      if (!id) break
      const list = Array.isArray(payload.judgments) ? payload.judgments : (payload.judgment ? [payload.judgment] : [])
      if (list.length > 0) {
        state.judges.set(id, list)
        const parts = list.map((item) => SIDE_LABELS[item.side] + ' ' + Number(item.score ?? 0).toFixed(2))
        setCardFoot(id, '评分：' + parts.join(' · '), undefined, undefined)
        appendLog(id + ' 评分：' + parts.join(' · '))
      }
      break
    }
    case 'merge': {
      const merge = payload.merge || payload
      const id = merge.subtaskId || subtaskIdOf(payload)
      if (!id) break
      state.merges.set(id, merge)
      const winner = merge.winner || '—'
      const confidence = Number(merge.confidence)
      const winText = '胜出 ' + (SIDE_LABELS[winner] || winner) + (Number.isFinite(confidence) ? ' · 置信度 ' + pct(confidence) + '%' : '')
      const note = Array.isArray(merge.notes) ? merge.notes.join('；') : (merge.notes || '')
      setCardFoot(id, undefined, winText, note ? short(note, 90) : '')
      setCardStatus(id, 'done', '已融合')
      appendLog(id + ' 仲裁：' + winText)
      updateLiveMeta()
      break
    }
    case 'final': {
      const text = payload.finalMarkdown || payload.markdown
      if (typeof text === 'string' && text.trim()) {
        state.finalText = text
        if (el.final) el.final.innerHTML = renderMarkdown(text)
        if (el.copyBtn) el.copyBtn.disabled = false
        if (el.downloadBtn) el.downloadBtn.disabled = false
      }
      appendLog('融合完成，正在整理最终稿…')
      break
    }
    case 'error': {
      const message = (payload.error && (payload.error.message || payload.error)) || payload.message || '未知错误'
      appendLog('错误：' + short(message, 200))
      toast('运行出错：' + short(message, 120), 'error')
      break
    }
    case 'log': {
      const message = payload.message || payload.text || payload
      if (typeof message === 'string' && message) appendLog(message)
      break
    }
    case 'run:done': {
      closeSse()
      fetchResult(true)
      break
    }
    default:
      break
  }
}

function updateLiveMeta() {
  if (!el.liveMeta) return
  if (!state.plan) {
    el.liveMeta.textContent = state.running ? '正在拆解任务…' : '—'
    return
  }
  const total = state.plan.subtasks.length
  const merged = state.merges.size
  const elapsed = state.startedAt && state.running ? ' · ' + fmtDuration(Date.now() - state.startedAt) : ''
  el.liveMeta.textContent = '已融合 ' + merged + '/' + total + elapsed
}

/* ------------------------------------------------------------------ */
/* SSE 与轮询                                                          */
/* ------------------------------------------------------------------ */

function closeSse() {
  if (state.sse) {
    try { state.sse.close() } catch { /* 忽略 */ }
    state.sse = null
  }
}

function connectSse(runId) {
  closeSse()
  const source = new EventSource('/api/run/' + encodeURIComponent(runId) + '/events')
  state.sse = source
  for (const type of SSE_EVENTS) {
    source.addEventListener(type, (event) => {
      let data = {}
      try { data = JSON.parse(event.data) } catch { data = {} }
      try {
        handleEvent(type, data)
      } catch (error) {
        appendLog('事件处理异常：' + (error && error.message ? error.message : String(error)))
      }
    })
  }
  source.onerror = () => {
    if (!state.running) closeSse()
    // 运行中：浏览器会自动带 Last-Event-ID 重连，服务端补发漏掉的事件
  }
}

function startTicker() {
  stopTicker()
  state.ticker = setInterval(() => {
    updateLiveMeta()
    if (!state.running) stopTicker()
  }, 300)
}

function stopTicker() {
  if (state.ticker) clearInterval(state.ticker)
  state.ticker = null
}

function startPoller() {
  stopPoller()
  state.poller = setInterval(() => { fetchResult(false) }, 5000)
}

function stopPoller() {
  if (state.poller) clearInterval(state.poller)
  state.poller = null
}

/* ------------------------------------------------------------------ */
/* 启动 / 结束一次运行                                                  */
/* ------------------------------------------------------------------ */

function resetForRun() {
  state.running = true
  state.plan = null
  state.runId = null
  state.result = null
  state.finalText = ''
  state.judges.clear()
  state.merges.clear()
  state.startedAt = Date.now()
  state.finishing = false
  if (el.planList) el.planList.innerHTML = '<p class="empty">正在拆解任务…</p>'
  if (el.liveList) el.liveList.innerHTML = '<p class="empty">等待计划…</p>'
  if (el.planMeta) el.planMeta.textContent = '正在拆解任务…'
  if (el.liveMeta) el.liveMeta.textContent = '—'
  if (el.final) el.final.innerHTML = '<p class="empty">两侧正在同时工作，最终稿稍后出现。</p>'
  if (el.reportBody) el.reportBody.innerHTML = '<p class="empty">运行中…</p>'
  if (el.copyBtn) el.copyBtn.disabled = true
  if (el.downloadBtn) el.downloadBtn.disabled = true
  if (el.logList) el.logList.innerHTML = ''
  if (el.reportBox) el.reportBox.open = false
  appendLog('任务已提交，开始协同…')
}

async function startRun() {
  if (state.running) return
  const task = el.task.value.trim()
  if (!task) {
    toast('先写一句任务描述。', 'warn')
    el.task.focus()
    return
  }
  resetForRun()
  el.runBtn.disabled = true
  el.runLabel.textContent = '协同运行中…'
  el.task.disabled = true
  try {
    const res = await fetch('/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task, mode: el.mode.value }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status)
    state.runId = data.runId
    appendLog('运行 id：' + data.runId + '（模式：' + (data.mode || el.mode.value) + '）')
    startTicker()
    startPoller()
    connectSse(data.runId)
    loadHistory()
  } catch (error) {
    finishRun()
    appendLog('启动失败：' + (error && error.message ? error.message : String(error)))
    toast('启动失败：' + (error && error.message ? error.message : String(error)), 'error')
  }
}

async function fetchResult(fromDoneEvent) {
  if (!state.runId || state.finishing) return
  const runId = state.runId
  try {
    const res = await fetch('/api/run/' + encodeURIComponent(runId), { cache: 'no-store' })
    if (res.status === 202) {
      if (fromDoneEvent) appendLog('结果还在生成中，稍后自动刷新…')
      return
    }
    const data = await res.json().catch(() => ({}))
    if (!res.ok || data.ok === false) {
      // 运行本身失败（例如两侧都没有 Key）：收尾并显示中文错误，不能一直转圈。
      if (res.status === 500 && typeof data.error === 'string' && data.error) {
        state.finishing = true
        appendLog('运行失败：' + data.error)
        if (el.final) el.final.innerHTML = '<p class="empty">这次运行失败：' + esc(data.error) + '</p>'
        toast('运行失败：' + short(data.error, 120), 'error')
        finishRun()
        return
      }
      const message = (data && data.error) || 'HTTP ' + res.status
      throw new Error(typeof message === 'string' ? message : '读取结果失败')
    }
    state.finishing = true
    renderResult(data)
    finishRun()
    loadHistory()
  } catch (error) {
    state.finishing = false
    appendLog('读取结果失败：' + (error && error.message ? error.message : String(error)))
  }
}

function renderResult(result) {
  state.result = result
  if (result.plan) renderPlan(result.plan)
  applyResultState(result)

  const text = typeof result.finalMarkdown === 'string' ? result.finalMarkdown : ''
  state.finalText = text
  if (el.final) {
    el.final.innerHTML = text.trim()
      ? renderMarkdown(text)
      : '<p class="empty">这次运行没有返回最终稿，可以查看下方报告与事件日志。</p>'
  }
  if (el.copyBtn) el.copyBtn.disabled = !text.trim()
  if (el.downloadBtn) el.downloadBtn.disabled = !text.trim()
  renderReport(result)
  if (el.planMeta && result.plan) {
    const planner = result.plan.meta && result.plan.meta.planner === 'llm' ? '模型拆解' : '启发式拆解'
    el.planMeta.textContent = result.plan.subtasks.length + ' 个子任务 · ' + planner
  }
  if (el.liveMeta) {
    const stats = result.stats || {}
    el.liveMeta.textContent = '完成 · 用时 ' + fmtDuration(stats.durationMs ?? ((result.finishedAt || 0) - (result.startedAt || 0)))
  }
  if (Array.isArray(result.warnings) && result.warnings.length > 0) appendLog('运行警告：' + result.warnings.join('；'))
  appendLog('运行结束：' + ((result.stats && result.stats.durationMs) ? fmtDuration(result.stats.durationMs) : '完成'))
}

function applyResultState(result) {
  if (!result || !result.plan || !Array.isArray(result.plan.subtasks)) return
  const results = result.results || {}
  const merges = result.merges || {}
  const judges = result.judgments || {}
  for (const subtask of result.plan.subtasks) {
    ensureLiveCard(subtask)
    const sides = Array.isArray(results[subtask.id]) ? results[subtask.id] : []
    for (const item of sides) {
      if (!item || (item.side !== 'dsh' && item.side !== 'kimi')) continue
      const ok = item.ok !== false
      setLane(subtask.id, item.side, ok ? 'ok' : 'fail', sideLatencyText(ok, item.latencyMs, item.error), ok ? fmtDuration(item.latencyMs) : '')
    }
    const judgeList = Array.isArray(judges[subtask.id]) ? judges[subtask.id] : []
    if (judgeList.length > 0) {
      setCardFoot(subtask.id, '评分：' + judgeList.map((item) => SIDE_LABELS[item.side] + ' ' + Number(item.score ?? 0).toFixed(2)).join(' · '))
      state.judges.set(subtask.id, judgeList)
    }
    const merge = merges[subtask.id]
    if (merge) {
      state.merges.set(subtask.id, merge)
      const winner = merge.winner || '—'
      const confidence = Number(merge.confidence)
      setCardFoot(subtask.id, undefined,
        '胜出 ' + (SIDE_LABELS[winner] || winner) + (Number.isFinite(confidence) ? ' · 置信度 ' + pct(confidence) + '%' : ''),
        Array.isArray(merge.notes) ? merge.notes.join('；') : (merge.notes || ''))
      setCardStatus(subtask.id, 'done', '已融合')
    } else {
      setCardStatus(subtask.id, 'error', '未融合')
    }
  }
}

function finishRun() {
  state.running = false
  state.finishing = false
  stopTicker()
  stopPoller()
  closeSse()
  if (el.runBtn) el.runBtn.disabled = false
  if (el.runLabel) el.runLabel.textContent = '双方同时开工'
  if (el.task) el.task.disabled = false
}

/* ------------------------------------------------------------------ */
/* 运行报告                                                            */
/* ------------------------------------------------------------------ */

function winnerDistribution(stats) {
  const winners = stats.winners
  if (!winners) return '—'
  if (Array.isArray(winners)) {
    const counts = { dsh: 0, kimi: 0 }
    for (const side of winners) if (counts[side] !== undefined) counts[side] += 1
    return 'DSH ' + counts.dsh + ' · Kimi ' + counts.kimi
  }
  if (typeof winners === 'object') {
    return ['dsh', 'kimi']
      .filter((side) => winners[side] !== undefined)
      .map((side) => SIDE_LABELS[side] + ' ' + winners[side])
      .join(' · ') || '—'
  }
  return String(winners)
}

function tokenTotal(stats) {
  if (typeof stats.tokens === 'number') return stats.tokens
  if (stats.tokens && typeof stats.tokens === 'object') {
    if (Number.isFinite(stats.tokens.totalTokens)) return stats.tokens.totalTokens
    return Object.values(stats.tokens).reduce((acc, n) => acc + (Number(n) || 0), 0)
  }
  return 0
}

function artifactsOf(result) {
  const artifacts = result && result.artifacts
  if (!artifacts) return []
  if (Array.isArray(artifacts)) return artifacts.map(String)
  if (typeof artifacts === 'object') return Object.values(artifacts).map(String)
  return []
}

function renderReport(result) {
  if (!el.reportBody) return
  const stats = result.stats || {}
  const plan = result.plan || { subtasks: [] }
  const durationMs = stats.durationMs ?? ((result.finishedAt || 0) - (result.startedAt || 0))
  const laneCalls = stats.laneCalls ?? '—'
  const subtaskCount = stats.subtasks ?? plan.subtasks.length
  const artifacts = artifactsOf(result)

  const html = []
  html.push('<div class="stat-grid">' +
    '<div class="stat"><div class="k">耗时</div><div class="v">' + fmtDuration(durationMs) + '</div></div>' +
    '<div class="stat"><div class="k">调用次数</div><div class="v">' + esc(laneCalls) + '</div></div>' +
    '<div class="stat"><div class="k">Token</div><div class="v">' + fmtTokens(tokenTotal(stats)) + '</div></div>' +
    '<div class="stat"><div class="k">子任务</div><div class="v">' + esc(subtaskCount) + '</div></div>' +
    '<div class="stat"><div class="k">胜出分布</div><div class="v">' + esc(winnerDistribution(stats)) + '</div></div>' +
  '</div>')

  if (plan.subtasks.length > 0) {
    const merges = result.merges || {}
    html.push('<h3>权重与胜出</h3>')
    html.push('<table><thead><tr><th>子任务</th><th>类型</th><th>重要度</th><th>DSH</th><th>Kimi</th><th>胜出</th></tr></thead><tbody>')
    for (const subtask of plan.subtasks) {
      const weights = computeWeights(subtask)
      const merge = merges[subtask.id]
      const winner = merge && merge.winner ? (SIDE_LABELS[merge.winner] || merge.winner) : '—'
      html.push('<tr>' +
        '<td>' + esc(subtask.id) + ' ' + esc(short(subtask.title || '', 26)) + '</td>' +
        '<td>' + esc(KIND_LABELS[subtask.kind] || '通用') + '</td>' +
        '<td class="num">' + esc(Math.round(clampN(subtask.weight, 1, 5, 3))) + '</td>' +
        '<td class="num">' + pct(weights.dsh) + '%</td>' +
        '<td class="num">' + pct(weights.kimi) + '%</td>' +
        '<td>' + esc(winner) + '</td>' +
      '</tr>')
    }
    html.push('</tbody></table>')
  }

  const warnings = Array.isArray(result.warnings) ? result.warnings : []
  if (warnings.length > 0) {
    html.push('<h3>警告</h3><ul>' + warnings.map((item) => '<li class="warn">' + esc(item) + '</li>').join('') + '</ul>')
  }

  if (result.outputDir || artifacts.length > 0) {
    html.push('<h3>产物</h3>')
    if (result.outputDir) html.push('<p>目录：<code>' + esc(result.outputDir) + '</code></p>')
    if (artifacts.length > 0) html.push('<ul>' + artifacts.map((file) => '<li><code>' + esc(file) + '</code></li>').join('') + '</ul>')
  }

  el.reportBody.innerHTML = html.join('')
}

/* ------------------------------------------------------------------ */
/* 历史运行                                                            */
/* ------------------------------------------------------------------ */

async function loadHistory() {
  try {
    const res = await fetch('/api/runs?limit=9', { cache: 'no-store' })
    const data = await res.json().catch(() => ({}))
    if (!res.ok || data.ok === false) throw new Error(data.error || 'HTTP ' + res.status)
    const runs = Array.isArray(data.runs) ? data.runs : []
    if (el.historyMeta) el.historyMeta.textContent = runs.length > 0 ? '共 ' + (data.total ?? runs.length) + ' 次' : ''
    if (el.historyList) {
      el.historyList.innerHTML = ''
      if (runs.length === 0) {
        el.historyList.innerHTML = '<li class="empty">还没有历史运行。</li>'
      } else {
        for (const run of runs) {
          const li = document.createElement('li')
          const btn = document.createElement('button')
          btn.type = 'button'
          btn.className = 'history-item'
          btn.dataset.run = run.runId
          const task = document.createElement('span')
          task.className = 'h-task'
          task.textContent = run.task || '（未记录任务）'
          const meta = document.createElement('span')
          meta.className = 'h-meta'
          meta.textContent = [run.runId, fmtTime(run.startedAt), fmtDuration(run.durationMs)].filter(Boolean).join(' · ')
          btn.appendChild(task)
          btn.appendChild(meta)
          btn.addEventListener('click', () => loadRun(run.runId))
          li.appendChild(btn)
          el.historyList.appendChild(li)
        }
      }
    }
  } catch {
    if (el.historyMeta) el.historyMeta.textContent = '读取失败'
  }
}

async function loadRun(runId) {
  if (state.running) {
    toast('当前还有运行在进行中，等它结束再看历史。', 'warn')
    return
  }
  try {
    const res = await fetch('/api/run/' + encodeURIComponent(runId), { cache: 'no-store' })
    if (res.status === 202) {
      toast('这次运行还在进行中。', 'warn')
      return
    }
    const data = await res.json().catch(() => ({}))
    if (!res.ok || data.ok === false) throw new Error(data.error || 'HTTP ' + res.status)
    state.runId = data.runId || runId
    state.plan = null
    state.judges.clear()
    state.merges.clear()
    state.finalText = ''
    if (el.planList) el.planList.innerHTML = '<p class="empty">正在读取历史运行…</p>'
    if (el.liveList) el.liveList.innerHTML = ''
    renderResult(data)
    if (el.task && data.task) el.task.value = data.task
    if (el.reportBox) el.reportBox.open = false
    toast('已载入历史运行 ' + (data.runId || runId), 'ok')
    window.scrollTo({ top: 0, behavior: 'smooth' })
  } catch (error) {
    toast('读取历史运行失败：' + (error && error.message ? error.message : String(error)), 'error')
  }
}

/* ------------------------------------------------------------------ */
/* 复制与下载                                                          */
/* ------------------------------------------------------------------ */

async function copyFinal() {
  if (!state.finalText) return
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(state.finalText)
    } else {
      const area = document.createElement('textarea')
      area.value = state.finalText
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.appendChild(area)
      area.select()
      document.execCommand('copy')
      document.body.removeChild(area)
    }
    toast('最终稿已复制。', 'ok')
  } catch {
    toast('复制失败，请手动全选复制。', 'error')
  }
}

function downloadFinal() {
  if (!state.finalText) return
  const blob = new Blob([state.finalText], { type: 'text/markdown;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = 'cowork-' + (state.runId || 'result') + '.md'
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/* ------------------------------------------------------------------ */
/* 初始化                                                              */
/* ------------------------------------------------------------------ */

function renderChips() {
  if (!el.chips) return
  el.chips.innerHTML = ''
  for (const text of CHIPS) {
    const chip = document.createElement('button')
    chip.type = 'button'
    chip.className = 'chip'
    chip.textContent = text
    chip.addEventListener('click', () => {
      el.task.value = text
      el.task.focus()
    })
    el.chips.appendChild(chip)
  }
}

function init() {
  cacheDom()
  renderChips()

  el.runBtn.addEventListener('click', startRun)
  el.refresh.addEventListener('click', () => { loadStatus(); loadHistory() })
  el.mode.addEventListener('change', () => { loadStatus() })
  el.copyBtn.addEventListener('click', copyFinal)
  el.downloadBtn.addEventListener('click', downloadFinal)

  el.task.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault()
      startRun()
    }
  })

  window.addEventListener('beforeunload', () => { closeSse() })

  loadStatus()
  loadHistory()
}

init()
