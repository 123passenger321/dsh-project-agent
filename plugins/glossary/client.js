/**
 * 术语点击解释插件 —— 浏览器半边。
 *
 * 做法（不碰对话 DOM，避免和 React 抢节点）：
 *   1. 用 CSS Custom Highlight API 给正文里命中的术语加虚线底注（只加高亮，不改 DOM）；
 *   2. 点击时用 caretRangeFromPoint 拿到落点在文本里的字符偏移，判断是否落在某个术语上；
 *   3. 命中就在点击位置旁边弹一张卡片：先给词典解释，再按上下文补一句「文中含义」。
 *
 * 只处理「正文类」文本节点（p/li/td/blockquote/标题/行内 code），跳过代码块、链接、按钮等。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-glossary',
  factory(require) {
    const NS = 'dsh-glossary'
    const API = '/api/terms'
    const MAX_SCAN_NODES = 4000
    const MAX_RANGES = 800
    const CONTEXT_CHARS = 220
    const EXPLAIN_TIMEOUT_MS = 15000
    /** 同一个词最多在几条「输出」里标注；一次输出里出现多次只算一次。 */
    const MAX_OUTPUTS_PER_TERM = 5
    /** 一条输出（一条消息 / 一个正文块）的边界；先认对话轮次属性，再退到块级元素。 */
    const OUTPUT_SELECTOR = '[data-chat-turn],[data-message-id],article'

    /** 接口拿不到时的最小兜底词典（保证离线也有东西可点）。 */
    const FALLBACK_TERMS = [
      { id: 'wer', term: 'WER', aliases: ['wer'], category: 'metric', categoryLabel: '指标', en: 'Word Error Rate', zh: '词错误率：编辑距离除以参考词数，越低越好；1.0 表示错误数等于参考长度。' },
      { id: 'ctc', term: 'CTC', aliases: ['ctc'], category: 'model', categoryLabel: '模型', en: 'Connectionist Temporal Classification', zh: '不需要帧级标注的序列损失/解码：每帧预测词，再用 blank 和去重复合并成句子。' },
      { id: 'blank', term: 'blank', aliases: [], category: 'model', categoryLabel: '模型', en: '', zh: 'CTC 里的空输出：表示这帧没有新词；blank 占比过高说明模型不敢输出。' },
      { id: 'oracle', term: 'oracle', aliases: [], category: 'metric', categoryLabel: '指标', en: '', zh: '用真实标签当解码输入的「上限对照」，只反映对齐/标签误差，不代表模型能力。' },
      { id: 'bbox', term: 'bbox', aliases: ['边界框'], category: 'data', categoryLabel: '数据', en: 'bounding box', zh: '边界框：手在画面里的矩形位置，用来裁剪或补位置信息。' },
      { id: 'npy', term: 'npy', aliases: ['.npy'], category: 'data', categoryLabel: '数据', en: '', zh: 'NumPy 单数组文件，项目里一般是一条样本的关键点序列。' },
      { id: 'npz', term: 'npz', aliases: ['.npz'], category: 'data', categoryLabel: '数据', en: '', zh: 'NumPy 压缩归档，一个文件里装多个数组（特征、长度、标签）。' },
      { id: 'mediapipe', term: 'MediaPipe', aliases: ['mediapipe'], category: 'tool', categoryLabel: '工具', en: '', zh: 'Google 的手/姿态关键点检测框架，从视频抽 2D 手部关键点。' },
      { id: 'wilor', term: 'WiLoR', aliases: ['wilor'], category: 'model', categoryLabel: '模型', en: '', zh: '单张图回归 3D 手部姿态的模型，能补 3D 手型与朝向。' },
      { id: 'epoch', term: 'epoch', aliases: [], category: 'task', categoryLabel: '流程', en: '', zh: '训练轮：训练集完整过一遍算 1 个 epoch。' },
    ]

    const CANDIDATE_RE = /(?<![A-Za-z0-9_])(?:[a-z][a-z0-9]*(?:_[a-z0-9]+)+|(?:[A-Z][a-z0-9]+){2,}|[A-Za-z0-9_.-]+\.(?:py|js|ts|json|npy|npz|pt|pth|avi|mp4|log|csv|md))(?![A-Za-z0-9_])/g

    const STOP_WORDS = new Set(['api', 'url', 'http', 'https', 'json', 'id', 'ui', 'ux', 'ok', 'cpu', 'gpu', 'ssh'])

    let installed = false
    let terms = FALLBACK_TERMS.slice()
    let known = new Map()
    let knownRe = null
    let card = null
    let cardTerm = ''
    let cardContext = ''
    let explainAbort = null
    let observer = null
    let scanTimer = 0
    let styleEl = null
    let rangesKnown = []
    let rangesCandidate = []
    /** 文本节点 → 已标注的行（只记录真正划了线、可点击的那些）。 */
    let painted = new Map()
    /** 词（小写）→ 已标注过它的「输出」集合；一次输出里出现多次只记一次。 */
    let termOutputs = new Map()
    /** 输出容器 → 稳定编号。 */
    let outputIds = new WeakMap()
    let nextOutputId = 1
    let hoverCursor = false

    const S = {
      known: 'background: color-mix(in srgb, var(--dsw-alias-brand-primary, #4b8bf5) 13%, transparent); text-decoration: underline dotted; text-underline-offset: 3px; text-decoration-thickness: 1px;',
      candidate: 'text-decoration: underline dotted; text-underline-offset: 3px; text-decoration-color: color-mix(in srgb, var(--dsw-alias-label-secondary, #888) 65%, transparent);',
    }

    function escapeRe(value) {
      return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }

    function clip(text, limit) {
      const chars = Array.from(String(text == null ? '' : text))
      if (chars.length <= limit) return chars.join('')
      return chars.slice(0, Math.max(0, limit - 1)).join('') + '…'
    }

    function hasOwn(obj, key) {
      return Object.prototype.hasOwnProperty.call(obj, key)
    }

    // ---------- 词典与匹配 ----------

    function buildMatchers(rows) {
      const nextKnown = new Map()
      const literals = []
      const seen = new Set()
      for (const entry of Array.isArray(rows) ? rows : []) {
        if (!entry || !entry.term) continue
        const names = [entry.term].concat(Array.isArray(entry.aliases) ? entry.aliases : [])
        for (const raw of names) {
          const value = String(raw == null ? '' : raw).trim()
          if (!value || value.length > 40) continue
          const key = value.toLowerCase()
          if (!seen.has(key)) {
            seen.add(key)
            literals.push(value)
          }
          nextKnown.set(key, entry)
        }
      }
      literals.sort((a, b) => b.length - a.length)
      known = nextKnown
      knownRe = literals.length
        ? new RegExp('(?<![A-Za-z0-9_])(?:' + literals.map(escapeRe).join('|') + ')(?![A-Za-z0-9_])', 'gi')
        : null
    }

    /** 一段文本里所有可点击的片段（词典命中 + 看起来像术语的标识符）。 */
    function collect(text) {
      const out = []
      if (!text) return out
      if (knownRe) {
        knownRe.lastIndex = 0
        let match
        while ((match = knownRe.exec(text))) {
          const value = match[0]
          out.push({ start: match.index, end: match.index + value.length, term: value, kind: 'known', entry: known.get(value.toLowerCase()) || null })
        }
      }
      CANDIDATE_RE.lastIndex = 0
      let candidate
      while ((candidate = CANDIDATE_RE.exec(text))) {
        const value = candidate[0]
        if (STOP_WORDS.has(value.toLowerCase())) continue
        if (known.has(value.toLowerCase())) continue
        const start = candidate.index
        const end = start + value.length
        if (out.some((row) => row.start < end && start < row.end)) continue
        out.push({ start, end, term: value, kind: 'candidate', entry: null })
      }
      return out
    }

    // ---------- DOM 扫描 ----------

    function isProse(node) {
      const el = node.parentElement
      if (!el) return false
      if (el.closest('pre,textarea,input,select,option,button,a,script,style,noscript,svg,[contenteditable="true"],[role="menu"],[role="tablist"],.dsh-term-card')) return false
      return !!el.closest('p,li,td,th,blockquote,h1,h2,h3,h4,h5,h6,dd,dt')
    }

    function collectNodes(root) {
      const nodes = []
      if (!root || !root.isConnected) return nodes
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          const value = node.nodeValue
          if (!value || value.trim().length < 2) return NodeFilter.FILTER_REJECT
          if (!/[A-Za-z\u4e00-\u9fff]/.test(value)) return NodeFilter.FILTER_REJECT
          return isProse(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
        },
      })
      let node = null
      while ((node = walker.nextNode())) {
        nodes.push(node)
        if (nodes.length >= MAX_SCAN_NODES) break
      }
      return nodes
    }

    /** 取文本节点所属的「输出」编号：同一条消息里的多处出现算同一次。 */
    function outputKeyOf(node) {
      const el = node.parentElement
      if (!el) return 'none'
      const box = el.closest(OUTPUT_SELECTOR) || el.closest('p,li,td,th,blockquote,h1,h2,h3,h4,h5,h6,dd,dt')
      if (!box) return 'none'
      let id = outputIds.get(box)
      if (!id) {
        id = nextOutputId
        nextOutputId += 1
        outputIds.set(box, id)
      }
      return String(id)
    }

    /** 给一批文本节点补高亮（只加 Range，不改 DOM）；同一个词超过「输出条数」上限就不再标。 */
    function addNodes(nodes) {
      let added = 0
      for (const node of nodes) {
        if (!node.isConnected) continue
        if (rangesKnown.length + rangesCandidate.length >= MAX_RANGES) break
        const value = node.nodeValue || ''
        const inCode = node.parentElement && node.parentElement.tagName === 'CODE'
        const found = collect(value)
        if (inCode && !found.length && value.trim().length <= 40) {
          found.push({ start: 0, end: value.length, term: value.trim(), kind: 'candidate', entry: null })
        }
        const rows = []
        const outputKey = outputKeyOf(node)
        for (const row of found) {
          const key = row.term.toLowerCase()
          let outputs = termOutputs.get(key)
          if (!outputs) {
            outputs = new Set()
            termOutputs.set(key, outputs)
          }
          if (!outputs.has(outputKey) && outputs.size >= MAX_OUTPUTS_PER_TERM) continue
          try {
            const range = document.createRange()
            range.setStart(node, row.start)
            range.setEnd(node, row.end)
            if (row.kind === 'known') rangesKnown.push(range)
            else rangesCandidate.push(range)
            outputs.add(outputKey)
            rows.push(row)
            added += 1
          } catch (error) {
            /* 节点在扫描中途被替换：跳过 */
          }
        }
        if (rows.length) painted.set(node, rows)
      }
      if (added) paintHighlights()
      return added
    }

    function paintHighlights() {
      if (!window.CSS || !window.CSS.highlights || typeof window.Highlight !== 'function') return
      try {
        window.CSS.highlights.set('dsh-term', rangesKnown.length ? new window.Highlight(...rangesKnown) : new window.Highlight())
        window.CSS.highlights.set('dsh-term-ai', rangesCandidate.length ? new window.Highlight(...rangesCandidate) : new window.Highlight())
      } catch (error) {
        /* 高亮失败不影响点击 */
      }
    }

    function rebuildAll() {
      rangesKnown = []
      rangesCandidate = []
      painted = new Map()
      termOutputs = new Map()
      addNodes(collectNodes(document.body))
    }

    let pendingFull = false

    function scheduleScan(full) {
      if (full) pendingFull = true
      if (scanTimer) return
      scanTimer = window.setTimeout(() => {
        scanTimer = 0
        if (!pendingFull) return
        pendingFull = false
        rebuildAll()
      }, 320)
    }

    // ---------- 命中判定 ----------

    function caretRangeAt(x, y) {
      try {
        if (document.caretRangeFromPoint) return document.caretRangeFromPoint(x, y)
        if (document.caretPositionFromPoint) {
          const position = document.caretPositionFromPoint(x, y)
          if (!position || !position.offsetNode) return null
          const range = document.createRange()
          range.setStart(position.offsetNode, position.offset)
          range.setEnd(position.offsetNode, position.offset)
          return range
        }
      } catch (error) {
        return null
      }
      return null
    }

    function hitTest(x, y) {
      const range = caretRangeAt(x, y)
      if (!range) return null
      const node = range.startContainer
      if (!node || node.nodeType !== Node.TEXT_NODE) return null
      if (!isProse(node)) return null
      const value = node.nodeValue || ''
      const offset = Math.min(Math.max(range.startOffset, 0), value.length)
      const rows = painted.get(node)
      if (!rows || !rows.length) return null
      let hit = rows.find((row) => row.start <= offset && offset <= row.end)
      if (!hit) {
        hit = rows
          .map((row) => ({ row, distance: Math.min(Math.abs(row.start - offset), Math.abs(row.end - offset)) }))
          .filter((item) => item.distance <= 2)
          .sort((a, b) => a.distance - b.distance)[0]?.row || null
      }
      if (!hit) return null
      const block = node.parentElement && node.parentElement.closest('p,li,td,th,blockquote,h1,h2,h3,h4,h5,h6,dd,dt')
      return { row: hit, node, offset, block, x, y }
    }

    /** 取术语所在的整句（能在卡片里看到它在原文里的位置）。 */
    function sentenceOf(hit) {
      const block = hit.block
      if (!block) return ''
      let before = ''
      try {
        const pre = document.createRange()
        pre.selectNodeContents(block)
        pre.setEnd(hit.node, hit.offset)
        before = pre.toString()
      } catch (error) {
        before = ''
      }
      const text = String(block.innerText || block.textContent || '').replace(/\s+/g, ' ').trim()
      if (!text) return ''
      const index = Math.max(0, Math.min(before.replace(/\s+/g, ' ').length, text.length))
      let start = index
      let end = Math.min(text.length, index + hit.row.term.length)
      while (start > 0 && !/[。！？；\n]/.test(text[start - 1])) start -= 1
      while (end < text.length && !/[。！？；\n]/.test(text[end])) end += 1
      const sentence = text.slice(start, end).trim()
      return clip(sentence || text, CONTEXT_CHARS)
    }

    // ---------- 卡片 ----------

    function ensureStyle() {
      if (styleEl) return
      styleEl = document.createElement('style')
      styleEl.setAttribute('data-dsh-glossary', '1')
      styleEl.textContent = [
        '::highlight(dsh-term) { ' + S.known + ' }',
        '::highlight(dsh-term-ai) { ' + S.candidate + ' }',
        '.dsh-term-card { position: fixed; z-index: 2147483000; width: 340px; max-width: calc(100vw - 24px); box-sizing: border-box;',
        '  padding: 12px 14px 12px; border-radius: 12px; border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35));',
        '  background: var(--dsw-alias-bg-base, #fff); color: var(--dsw-alias-label-primary, #1f2328);',
        '  box-shadow: 0 12px 32px rgba(0,0,0,.18); font-size: 12.5px; line-height: 1.6; }',
        '.dsh-term-card .t-head { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }',
        '.dsh-term-card .t-term { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 13px; font-weight: 600;',
        '  padding: 1px 7px; border-radius: 6px; background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,.12)); word-break: break-all; }',
        '.dsh-term-card .t-chip { font-size: 11px; color: var(--dsw-alias-label-secondary, #6b7280); border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.3));',
        '  border-radius: 999px; padding: 0 7px; flex: 0 0 auto; }',
        '.dsh-term-card .t-close { margin-left: auto; border: none; background: transparent; color: var(--dsw-alias-label-secondary, #6b7280);',
        '  cursor: pointer; font-size: 15px; line-height: 1; padding: 2px 4px; border-radius: 6px; }',
        '.dsh-term-card .t-close:hover { background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,.14)); }',
        '.dsh-term-card .t-zh { color: var(--dsw-alias-label-primary, #1f2328); }',
        '.dsh-term-card .t-ai { margin-top: 8px; padding-top: 8px; border-top: 1px dashed var(--dsw-alias-border-l1, rgba(127,127,127,.3)); }',
        '.dsh-term-card .t-label { font-size: 11px; color: var(--dsw-alias-label-secondary, #6b7280); margin-right: 6px; }',
        '.dsh-term-card .t-ai-text { color: var(--dsw-alias-label-primary, #1f2328); }',
        '.dsh-term-card .t-ai-text.is-pending { color: var(--dsw-alias-label-secondary, #6b7280); font-style: italic; }',
        '.dsh-term-card .t-ctx { margin-top: 8px; font-size: 11.5px; color: var(--dsw-alias-label-secondary, #6b7280);',
        '  border-left: 2px solid var(--dsw-alias-border-l1, rgba(127,127,127,.35)); padding-left: 8px; max-height: 96px; overflow: auto; }',
        '.dsh-term-card .t-ctx mark { background: transparent; color: var(--dsw-alias-brand-primary, #4b8bf5); font-weight: 600; }',
      ].join('\n')
      document.head.appendChild(styleEl)
    }

    function el(tag, className, text) {
      const node = document.createElement(tag)
      if (className) node.className = className
      if (text != null) node.textContent = text
      return node
    }

    function closeCard() {
      if (explainAbort) {
        try {
          explainAbort.abort()
        } catch (error) {
          /* 忽略 */
        }
        explainAbort = null
      }
      if (card && card.parentNode) card.parentNode.removeChild(card)
      card = null
      cardTerm = ''
      cardContext = ''
    }

    function placeCard(anchor) {
      if (!card) return
      const rect = card.getBoundingClientRect()
      const gap = 10
      let left = anchor.x - Math.min(60, rect.width / 3)
      left = Math.max(8, Math.min(left, window.innerWidth - rect.width - 8))
      let top = anchor.y + gap
      if (top + rect.height > window.innerHeight - 8) {
        const above = anchor.y - rect.height - gap * 3
        top = above > 8 ? above : Math.max(8, window.innerHeight - rect.height - 8)
      }
      card.style.left = Math.round(left) + 'px'
      card.style.top = Math.round(top) + 'px'
      card.style.visibility = 'visible'
    }

    function renderContext(target, sentence, term) {
      target.textContent = ''
      if (!sentence) return
      const index = sentence.toLowerCase().indexOf(String(term).toLowerCase())
      if (index < 0) {
        target.textContent = sentence
        return
      }
      target.appendChild(document.createTextNode(clip(sentence.slice(0, index), 80)))
      const mark = el('mark', null, sentence.slice(index, index + term.length))
      target.appendChild(mark)
      target.appendChild(document.createTextNode(clip(sentence.slice(index + term.length), 140)))
    }

    function openCard(hit, sentence) {
      ensureStyle()
      const term = hit.row.term
      const entry = hit.row.entry
      const isSame = card && cardTerm === term && cardContext === sentence
      if (isSame) {
        closeCard()
        return
      }
      closeCard()
      cardTerm = term
      cardContext = sentence

      card = el('div', 'dsh-term-card')
      card.style.visibility = 'hidden'
      card.addEventListener('mousedown', (event) => event.stopPropagation())

      const head = el('div', 't-head')
      head.appendChild(el('span', 't-term', term))
      head.appendChild(el('span', 't-chip', entry ? entry.categoryLabel || '术语' : '按上下文'))
      const close = el('button', 't-close', '×')
      close.type = 'button'
      close.title = '关闭'
      close.addEventListener('click', closeCard)
      head.appendChild(close)
      card.appendChild(head)

      const zh = el('div', 't-zh', entry && entry.zh ? entry.zh : '词典里没有这一条，正在按上下文解释…')
      card.appendChild(zh)

      const ai = el('div', 't-ai')
      const aiLabel = el('span', 't-label', '文中含义')
      const aiText = el('span', 't-ai-text is-pending', '正在按上下文解释…')
      ai.appendChild(aiLabel)
      ai.appendChild(aiText)
      card.appendChild(ai)

      if (sentence) {
        const ctx = el('div', 't-ctx')
        renderContext(ctx, sentence, term)
        card.appendChild(ctx)
      }

      document.body.appendChild(card)
      placeCard(hit)

      if (explainAbort) explainAbort.abort()
      const controller = new AbortController()
      explainAbort = controller
      const timer = window.setTimeout(() => controller.abort(), EXPLAIN_TIMEOUT_MS)
      const payload = { term, context: sentence || '' }
      fetch(API, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      })
        .then((response) => response.json())
        .then((data) => {
          if (!card || controller !== explainAbort) return
          const explanation = data && typeof data.explanation === 'string' ? data.explanation.trim() : ''
          const source = data && data.source
          if (explanation) {
            aiText.classList.remove('is-pending')
            aiText.textContent = explanation
          } else {
            aiText.classList.remove('is-pending')
            aiText.textContent = entry && entry.zh ? '（模型不可用，以上为词典解释）' : '暂时无法解释这个词'
          }
          aiLabel.textContent = source === 'model' ? '文中含义' : source === 'glossary' ? '词典解释' : '未解释'
          placeCard(hit)
        })
        .catch((error) => {
          if (!card || controller !== explainAbort) return
          aiText.classList.remove('is-pending')
          aiText.textContent = entry && entry.zh ? '（上下文解释没取到，以上为词典解释）' : '上下文解释没取到，稍后再点一次'
          placeCard(hit)
        })
        .finally(() => window.clearTimeout(timer))
    }

    // ---------- 事件 ----------

    function onClick(event) {
      if (!installed || event.defaultPrevented || event.button !== 0) return
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
      const selection = window.getSelection()
      if (selection && !selection.isCollapsed) return
      if (card && card.contains(event.target)) return
      const hit = hitTest(event.clientX, event.clientY)
      if (!hit) {
        if (card) closeCard()
        return
      }
      event.preventDefault()
      event.stopPropagation()
      openCard(hit, sentenceOf(hit))
    }

    let lastMove = 0
    function onMove(event) {
      if (!installed) return
      const now = Date.now()
      if (now - lastMove < 160) return
      lastMove = now
      const target = event.target
      const inProse = target && target.closest && target.closest('p,li,td,th,blockquote,h1,h2,h3,h4,h5,h6,code')
      if (!inProse) {
        if (hoverCursor) {
          hoverCursor = false
          document.documentElement.style.cursor = ''
        }
        return
      }
      const hit = hitTest(event.clientX, event.clientY)
      if (hit && !hoverCursor) {
        hoverCursor = true
        document.documentElement.style.cursor = 'pointer'
      } else if (!hit && hoverCursor) {
        hoverCursor = false
        document.documentElement.style.cursor = ''
      }
    }

    function onKeydown(event) {
      if (event.key === 'Escape' && card) {
        closeCard()
        event.stopPropagation()
      }
    }

    function onScroll() {
      if (card) closeCard()
    }

    // ---------- 装载 ----------

    function loadTerms() {
      return fetch(API, { headers: { accept: 'application/json' } })
        .then((response) => response.json())
        .then((data) => {
          const rows = data && Array.isArray(data.terms) ? data.terms : []
          if (!rows.length) return
          terms = rows
          buildMatchers(terms)
          rebuildAll()
        })
        .catch(() => {
          /* 接口不可用时保留兜底词典 */
        })
    }

    function install() {
      if (installed) return () => {}
      installed = true
      ensureStyle()
      buildMatchers(terms)
      rebuildAll()
      loadTerms()

      document.addEventListener('click', onClick, true)
      document.addEventListener('mousemove', onMove, true)
      document.addEventListener('keydown', onKeydown, true)
      window.addEventListener('scroll', onScroll, true)
      window.addEventListener('resize', onScroll)

      if (typeof MutationObserver === 'function') {
        observer = new MutationObserver((records) => {
          let full = false
          for (const record of records) {
            if (record.removedNodes && record.removedNodes.length) full = true
            if (record.addedNodes && record.addedNodes.length) {
              for (const node of record.addedNodes) {
                if (node.nodeType === Node.ELEMENT_NODE && !node.closest('.dsh-term-card')) addNodes(collectNodes(node))
              }
            }
          }
          if (full) {
            pendingFull = true
            scheduleScan('full')
          }
        })
        observer.observe(document.body, { childList: true, subtree: true, characterData: false })
      }

      return uninstall
    }

    function uninstall() {
      installed = false
      if (scanTimer) window.clearTimeout(scanTimer)
      scanTimer = 0
      if (observer) observer.disconnect()
      observer = null
      document.removeEventListener('click', onClick, true)
      document.removeEventListener('mousemove', onMove, true)
      document.removeEventListener('keydown', onKeydown, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onScroll)
      closeCard()
      rangesKnown = []
      rangesCandidate = []
      painted = new Map()
      termOutputs = new Map()
      if (window.CSS && window.CSS.highlights) {
        try {
          window.CSS.highlights.delete('dsh-term')
          window.CSS.highlights.delete('dsh-term-ai')
        } catch (error) {
          /* 忽略 */
        }
      }
      if (styleEl && styleEl.parentNode) styleEl.parentNode.removeChild(styleEl)
      styleEl = null
      document.documentElement.style.cursor = ''
    }

    return {
      inject: [],
      apply(ctx) {
        ctx.effect(() => install(), 'dsh-glossary: decorate chat terms')
      },
    }
  },
})
