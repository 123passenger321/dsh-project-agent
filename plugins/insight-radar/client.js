/**
 * 疑点雷达 —— 浏览器半边。
 *
 * 在 DSH 右侧栏注册一个工具页（入口位置在「GitHub 下载器」之后、「更多工具」之前）。
 * 页面本身只做三件事：显示会话绑定、一键启停、展示学习卡片/网络关注/疑点提醒。
 * 不 require 任何 @deepseek-ai/* 包；只用平台共享的 react 与 --dsw-alias-* 主题变量。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-insight-radar',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const ID = '@local/dsh-insight-radar'
    const KIND = 'insight-radar'
    const API = '/api/insight-radar'
    const GUIDE_ID = 'insight-radar'
    const NS = 'insight-radar'
    const i18n = { t: (key) => key }
    const zh = {
      'tab.title': '疑点雷达',
      'guide.title': '疑点雷达',
      'guide.description': '任务中自学习 · 联网关注最新内容 · 发现疑点就提醒',
    }
    const en = {
      'tab.title': 'Insight Radar',
      'guide.title': 'Insight Radar',
      'guide.description': 'Self-learning in a task, live web watch, doubt alerts',
    }

    const S = {
      page: {
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        height: '100%',
        minHeight: 0,
        overflowY: 'auto',
        padding: '14px 16px 28px',
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 13,
        lineHeight: 1.55,
        boxSizing: 'border-box',
      },
      header: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 },
      title: { margin: 0, fontSize: 15, fontWeight: 600, letterSpacing: 0.2 },
      subtitle: { margin: '2px 0 0', fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      card: {
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: '10px 12px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 12,
        background: 'var(--dsw-alias-bg-layer-1)',
      },
      callout: {
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: '12px',
        border: '1px solid var(--dsw-alias-brand-primary)',
        borderRadius: 12,
        background: 'var(--dsw-alias-bg-layer-1)',
      },
      row: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      grow: { flex: 1, minWidth: 0 },
      muted: { margin: 0, fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      small: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' },
      findingTitle: { margin: 0, fontSize: 13, fontWeight: 600, lineHeight: 1.55 },
      findingBlock: {
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
        padding: '6px 8px',
        borderLeft: '2px solid var(--dsw-alias-border-l1)',
        borderRadius: 6,
        background: 'var(--dsw-alias-bg-layer-2)',
      },
      findingAction: { borderLeft: '2px solid var(--dsw-alias-brand-primary)' },
      findingLabel: { fontSize: 11, fontWeight: 600, color: 'var(--dsw-alias-label-secondary)' },
      conceptRow: { display: 'flex', alignItems: 'flex-start', gap: 8, lineHeight: 1.55 },
      conceptTerm: { flexShrink: 0, minWidth: 74, fontSize: 12, color: 'var(--dsw-alias-label-primary)' },
      sectionTitle: {
        margin: '6px 0 0',
        fontSize: 12,
        fontWeight: 600,
        color: 'var(--dsw-alias-label-secondary)',
        letterSpacing: 0.4,
      },
      button: {
        padding: '4px 10px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 8,
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        font: 'inherit',
        fontSize: 12,
        cursor: 'pointer',
      },
      primary: {
        padding: '6px 14px',
        border: '1px solid transparent',
        borderRadius: 9,
        background: 'var(--dsw-alias-brand-primary)',
        color: 'var(--dsw-alias-bg-base)',
        font: 'inherit',
        fontSize: 13,
        fontWeight: 600,
        cursor: 'pointer',
      },
      disabled: { opacity: 0.45, cursor: 'default' },
      select: {
        maxWidth: 260,
        padding: '4px 8px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 8,
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        fontSize: 12,
      },
      input: {
        flex: 1,
        minWidth: 120,
        padding: '8px 10px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 9,
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        fontSize: 12,
        outline: 'none',
      },
      chip: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        padding: '2px 8px',
        borderRadius: 999,
        border: '1px solid var(--dsw-alias-border-l1)',
        fontSize: 11,
        color: 'var(--dsw-alias-label-secondary)',
        background: 'var(--dsw-alias-bg-layer-1)',
      },
      chipOn: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        padding: '2px 8px',
        borderRadius: 999,
        border: '1px solid var(--dsw-alias-brand-primary)',
        fontSize: 11,
        color: 'var(--dsw-alias-brand-primary)',
        background: 'transparent',
      },
      item: {
        display: 'flex',
        flexDirection: 'column',
        gap: 5,
        padding: '8px 10px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 10,
        background: 'var(--dsw-alias-bg-layer-1)',
      },
      alertHigh: { border: '1px solid var(--dsw-alias-state-error-primary)' },
      alert: { border: '1px solid var(--dsw-alias-border-l1)' },
      alertTitle: { fontSize: 12, fontWeight: 600, margin: 0 },
      body: { margin: 0, fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      link: { color: 'var(--dsw-alias-brand-primary)', textDecoration: 'none', fontSize: 11, wordBreak: 'break-all' },
      empty: {
        padding: '10px 12px',
        borderRadius: 10,
        border: '1px dashed var(--dsw-alias-border-l1)',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: 12,
        textAlign: 'center',
      },
      error: {
        padding: '8px 10px',
        borderRadius: 10,
        border: '1px solid var(--dsw-alias-state-error-primary)',
        color: 'var(--dsw-alias-state-error-primary)',
        background: 'var(--dsw-alias-bg-layer-1)',
        fontSize: 12,
        whiteSpace: 'pre-wrap',
      },
      footer: { marginTop: 6, fontSize: 11, color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'pre-wrap', wordBreak: 'break-all' },
      kindSelf: { color: 'var(--dsw-alias-brand-primary)' },
      kindExt: { color: 'var(--dsw-alias-label-secondary)' },
    }

    async function api(method, payload, sessionId) {
      const url = API + (method === 'GET' && sessionId ? '?sessionId=' + encodeURIComponent(sessionId) : '')
      const init = { method: method, cache: 'no-store' }
      if (payload) {
        init.headers = { 'content-type': 'application/json' }
        init.body = JSON.stringify(payload)
      }
      const res = await fetch(url, init)
      const data = await res.json().catch(function () { return {} })
      if (!res.ok || !data.ok) throw new Error(data.error || 'HTTP ' + res.status)
      return data
    }

    function fmtTime(iso) {
      if (!iso) return '从未'
      const ms = Date.parse(iso)
      if (!Number.isFinite(ms)) return String(iso)
      const diff = Date.now() - ms
      if (diff < 60000) return '刚刚'
      if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前'
      if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前'
      return new Date(ms).toLocaleString()
    }

    function severityStyle(severity) {
      if (severity === 'high') return S.alertHigh
      return S.alert
    }

    function kindLabel(kind) {
      if (kind === 'extended') return '宽展'
      if (kind === 'web') return '网络'
      if (kind === 'agent') return 'DSH'
      return '自学习'
    }

    function alertKindLabel(kind) {
      if (kind === 'risk') return '风险'
      if (kind === 'conflict') return '冲突'
      if (kind === 'error') return '异常'
      return '疑点'
    }

    function RadarIcon(props) {
      const size = props && props.size ? props.size : 18
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('circle', { cx: 12, cy: 12, r: 9, opacity: 0.3 }),
        h('circle', { cx: 12, cy: 12, r: 5, opacity: 0.55 }),
        h('path', { d: 'M12 12 L19 5' }),
        h('circle', { cx: 12, cy: 12, r: 1.3, fill: 'currentColor', stroke: 'none' }),
        h('circle', { cx: 18.4, cy: 5.6, r: 1.2, fill: 'currentColor', stroke: 'none' }),
      )
    }

    function openPage(ctx) {
      let before
      try {
        before = ctx.sidebarRight.active ? ctx.sidebarRight.active() : undefined
      } catch {
        before = undefined
      }
      ctx.sidebarRight.openTab(KIND)
      if (before && before.id && before.kind === 'guide') {
        try {
          ctx.sidebarRight.close(before.id)
        } catch {
          /* 关不掉就留着 */
        }
      }
    }

    function getCurrentSessionId() {
      const ctx = ctxRef.ctx
      if (!ctx) return ''
      try {
        const mounted = ctx.sidebarRight && ctx.sidebarRight.mounted
        if (mounted && typeof mounted.getSnapshot === 'function') {
          const value = mounted.getSnapshot()
          if (typeof value === 'string' && value) return value
        }
      } catch (err) { /* ignore */ }
      try {
        const active = ctx.sidebarRight && typeof ctx.sidebarRight.active === 'function' ? ctx.sidebarRight.active() : null
        if (active && typeof active.sessionId === 'string' && active.sessionId) return active.sessionId
      } catch (err) { /* ignore */ }
      return ''
    }

const PROJECT_CLIENT_RE = /(手语|识别|视觉|模型|NLP|自然语言|大模型|LLM|Transformer|BERT|RTMPose|RTMW|MediaPipe|CTC|WER|姿态|关键点|数据集|训练|sign language|pose estimation|hand pose|vision transformer|language model)/i
    const NEGATIVE_CLIENT_RE = /(宝马|BMW|汽车|报价|试驾|螺丝|开户|银行|基金|股票|房产|彩票|汉典|笔顺|词典|字典)/i

    function sourceLabel(value) {
      const source = String(value || '')
      if (source === 'arxiv') return '预印本'
      if (source === 'hf') return '每日论文'
      if (source === 'openalex') return '学术索引'
      if (source === 'github') return '代码仓库'
      if (source === 'hn') return '技术社区'
      if (source === 'web') return '公开网页'
      if (/^https?:\/\//i.test(source)) return '公开来源'
      if (source.indexOf('训练历史') >= 0 || /^[A-Za-z]:[\\/]/.test(source)) return '训练历史'
      return '项目来源'
    }

    function categoryLabel(value) {
      const category = String(value || '')
      if (category === 'C1') return '模型论文'
      if (category === 'C2') return '数据集'
      if (category === 'C3') return '工具库'
      if (category === 'C4') return '训练方法'
      if (category === 'C5') return '端侧部署'
      if (category === 'C6') return '竞品政策'
      if (category === 'C7') return '内部异常'
      return '项目发现'
    }

    const CONTENT_TYPE_LABELS = { paper: '论文文献', repo: '工具库', dataset: '数据集', news: '公开资讯', internal: '项目内部' }
    const DIMENSION_LABELS = { model_choice: '模型选择', architecture: '模型结构', training: '训练方法', data: '数据策略', deployment: '端侧部署' }
    const DIMENSION_GUIDES = [
      { id: 'model_choice', label: '模型选择', question: '识别主干与关键点模型怎么选：继续 BiLSTM/CTC，还是换 Transformer/Mamba/图网络？关键点用 MediaPipe、RTMPose 还是 RTMW？' },
      { id: 'architecture', label: '模型结构', question: '网络结构怎么调：多流门控融合、时序主干、注意力/池化、CTC 输出头和深度宽度。' },
      { id: 'training', label: '训练方法', question: '训练策略怎么定：CTC/blank 惩罚/beam 解码、优化器与调度、数据增强、多数据集联合训练与词表统一。' },
      { id: 'data', label: '数据策略', question: '数据与评测怎么配：CE-CSL / NationalCSL / 新增 CSL 连续句如何混合、去重、划分，词表如何统一，WER 口径如何对齐。' },
      { id: 'deployment', label: '端侧部署', question: '便携眼镜端怎么落地：轻量化、量化、剪枝/蒸馏后的精度—延迟—内存取舍。' },
    ]

    function contentTypeOf(finding) {
      if (finding && CONTENT_TYPE_LABELS[String(finding.contentType || '')]) return String(finding.contentType)
      const category = String((finding && finding.category) || '')
      if (category === 'C7') return 'internal'
      if (category === 'C3') return 'repo'
      if (category === 'C2') return 'dataset'
      if (category === 'C1') return 'paper'
      const source = String((finding && finding.source) || '')
      if (source === 'github') return 'repo'
      if (source === 'arxiv' || source === 'hf' || source === 'openalex') return 'paper'
      if (/^[A-Za-z]:[\\/]/.test(source)) return 'internal'
      return 'news'
    }

    function contentTypeLabel(value) {
      return CONTENT_TYPE_LABELS[String(value || '')] || '公开资讯'
    }

    function dimensionLabel(value) {
      return DIMENSION_LABELS[String(value || '')] || ''
    }

    function buildBigPicture(findings) {
      const list = Array.isArray(findings) ? findings : []
      return DIMENSION_GUIDES.map(function (guide) {
        const items = list.filter(function (f) {
          return f && f.status !== 'dismissed' && f.macro === true && Array.isArray(f.dimensions) && f.dimensions.indexOf(guide.id) >= 0
        }).sort(function (a, b) {
          const sa = Number(a.score) || 0
          const sb = Number(b.score) || 0
          if (sb !== sa) return sb - sa
          return (Date.parse(b.lastSeenAt || b.updatedAt || '') || 0) - (Date.parse(a.lastSeenAt || a.updatedAt || '') || 0)
        })
        return {
          id: guide.id,
          label: guide.label,
          question: guide.question,
          count: items.length,
          items: items.slice(0, 3).map(function (f) {
            return { id: f.id, title: f.title, contentType: f.contentType, score: f.score, action: f.action, url: f.url }
          }),
        }
      })
    }

    function displayWebTitle(item) {
      const source = String(item && item.source ? item.source : '')
      const title = String(item && item.title ? item.title : '')
      if (source === 'arxiv' || source === 'hf' || source === 'openalex') return title.replace(/^(arXiv\s*新论文|HF\s*每日论文|OpenAlex\s*新论文)\s*[:：]\s*/i, '') || ('论文观察：' + (item.topic || '项目相关'))
      if (source === 'github') return title.replace(/^GitHub 最新发布：/, '代码仓库新版本：').replace(/^GitHub /, '')
      if (/[\u4e00-\u9fa5]/.test(title)) return title
      return '项目相关动态：' + (item.topic || '项目')
    }

    function displayWebSnippet(item) {
      const source = String(item && item.source ? item.source : '')
      if (source === 'arxiv' || source === 'hf' || source === 'openalex') return '来源：' + sourceLabel(source) + '，点开看原文。'
      return item && item.snippet ? String(item.snippet) : ''
    }

    function isCleanTopicName(value) {
      const topic = String(value || '').trim()
      if (!topic) return false
      if (/^(bug|bugs|error|errors|fix|issue|debug|test|tests|code|file|files|path|data|api|id|ops_glob|ops_bash|ops_grep|ops_read_files|await\s|tools\.|promise|ouroboros|dsh|deepseek|harness|cowork|kimi)$/i.test(topic)) return false
      if (/[的了把是在和与就都还也吗呢吧啊]$/.test(topic)) return false
      if (/[·×（）()【】\[\]]/.test(topic)) return false
      if (/^[a-z]+[A-Z]/.test(topic)) return false
      if (/^(比如|例如|增加|添加|支持|需要|可以|当前|这个是|那个是)/.test(topic)) return false
      if (/^(plugin|plugins|context|list|only|batch|core|dependencies|per-call|attempt|source|task|message|agent|teams|checkpoint|runtime|system|reminder|output|input|call|search|watch|learn|status|panel|slot|summary|result|error|warning|instruction|preference|handoff|conversation|session|event)s?$/i.test(topic)) return false
      if (NEGATIVE_CLIENT_RE.test(topic)) return false
      return topic.length >= 2
    }

    function hasChinese(value) {
      const text = String(value || '')
      const cjk = (text.match(/[\u4e00-\u9fa5]/g) || []).length
      const compact = text.replace(/\s+/g, '')
      return cjk >= 4 && cjk / Math.max(1, compact.length) >= 0.15
    }

const WEB_TOPIC_CLIENT_TERMS = {
      '视觉识别模型': ['视觉','图像','检测','分割','姿态','关键点','RTMPose','MediaPipe','mediapipe','YOLO','OpenPose','HRNet','ViTPose','MMPose','CNN','ViT','手势','手语','摄像头','vision','detection','segmentation','sign language','hand pose'],
      '姿态估计': ['姿态','关键点','RTMPose','RTMW','MMPose','MediaPipe','OpenPose','HRNet','YOLO','手部','骨骼','关节','pose','keypoint'],
      'NLP 模型': ['NLP','自然语言','语言模型','大模型','LLM','Transformer','transformers','BERT','GPT','文本','翻译','语义','language model','natural language'],
      '手语识别': ['手语','sign language'],
      '手语训练': ['手语','sign language'],
      'RTMW': ['RTMW'],
    }
    const EVERGREEN_CLIENT_RE = /(教程|入门|是什么|一文读懂|全攻略|攻略|下载|注册|官网|安装|课程|百科|简介|学习|基础|速成|指南|手册|文档|说明书|实验室|首页|主页|导航|论坛|社区|博客|公众号|素材|图片|字体|插画|视觉中国|重新定义|详解|原理|综述|解读|剖析|横评|选型|入门到精通)/i
    const STALE_CLIENT_RE = /(DeepSeek-R1|R1 正式版|o1 正式版|2025年|2024年|2023年|GPT-4(?!o)|GPT-3|Llama ?2|YOLOv5|OpenPose|BERT-base|ResNet50)/i

    function parsePublishedClient(value) {
      const text = String(value || '').trim()
      if (!text) return 0
      const direct = Date.parse(text)
      if (Number.isFinite(direct)) return direct
      const months = ['1月','2月','3月','4月','5月','6月','7月','8月','9月','10月','11月','12月']
      const m = text.match(/(\d{1,2})\s*(1月|2月|3月|4月|5月|6月|7月|8月|9月|10月|11月|12月)\s*(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/)
      if (!m) return 0
      const month = months.indexOf(m[2]) + 1
      if (!month) return 0
      return Date.UTC(Number(m[3]), month - 1, Number(m[1]), Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0))
    }

    function isFreshClient(value, maxAgeDays) {
      const published = parsePublishedClient(value)
      if (!published) return false
      const age = Date.now() - published
      return age >= -2 * 86400000 && age <= (Number(maxAgeDays) || 7) * 86400000
    }

    function isCleanCard(card) {
      if (!card || !isCleanTopicName(card.topic)) return false
      const statement = String(card.statement || '')
      if (/^#{1,6}\s/.test(statement) || /^\|/.test(statement)) return false
      if (/已调用工具|运行了代码|正在分析|已停止|已重试|已写入文件|已读取|后台任务/.test(statement)) return false
      if (card.kind === 'extended' && !isFreshClient(card.publishedAt, card.source === 'github' ? 30 : (card.source === 'arxiv' || card.source === 'openalex' || card.source === 'hf') ? 14 : 7)) return false
      if (card.kind === 'extended' && /^https?:/i.test(String(card.evidence || ''))) return false
      if (!hasChinese(statement)) return false
      if (NEGATIVE_CLIENT_RE.test(statement)) return false
      if (/助手/.test(String(card.evidence || ''))) {
        const concrete = /([A-Za-z]:[\\/]|\bnode\b|\bpnpm\b|\bpython\b|\d+\s*\/\s*\d+|v?\d+\.\d+\.\d+|@local\/|RTMPose|RTMW|MediaPipe|CTC|WER|Transformer|BERT|LLM|双流融合|模型融合)/.test(statement)
        if (!concrete) return false
      }
      if (card.kind === 'self' && !/用户任务/.test(String(card.evidence || '')) && !/([A-Za-z]:[\\/]|\bnode\b|\bpnpm\b|\d+\s*\/\s*\d+|v?\d+\.\d+\.\d+|RTMPose|RTMW|MediaPipe|CTC|WER|Transformer|BERT|LLM|双流融合|模型融合)/.test(statement)) return false
      return true
    }

    function isCleanWeb(item) {
      if (!item || !isCleanTopicName(item.topic)) return false
      if (/(dictionary\.cambridge|baike\.baidu|zhidao\.baidu|quora|weblio|merriam|iciba|youdao|zhihu|bugndev)/i.test(String(item.url || ''))) return false
      const text = String(item.title || '') + ' ' + String(item.snippet || '')
      const source = String(item.source || 'web')
      const academic = source === 'arxiv' || source === 'openalex' || source === 'hf'
      if (/英文单词|词典|在线翻译|翻译网站|是什么意思|百科|知乎|Quora|Cambridge|Merriam|Weblio|爱词霸|有道/i.test(text)) return false
      if (NEGATIVE_CLIENT_RE.test(text)) return false
      const topicTerms = WEB_TOPIC_CLIENT_TERMS[String(item.topic || '').trim()]
      if (!topicTerms) return false
      if (!topicTerms.some(function (term) { return text.indexOf(term) >= 0 })) return false
      if (EVERGREEN_CLIENT_RE.test(text)) return false
      if (STALE_CLIENT_RE.test(text)) return false
      if (!isFreshClient(item.publishedAt, source === 'github' ? 30 : academic ? 14 : 7)) return false
      if (!PROJECT_CLIENT_RE.test(text)) return false
      if (!academic && item.title && !hasChinese(item.title)) return false
      if (!academic && item.snippet && !hasChinese(item.snippet)) return false
      return academic || hasChinese(text)
    }

    function isCleanAlert(alert) {
      if (!alert) return false
      const title = String(alert.title || '')
      if (/「bug」|风险信号：bug|风险信号：Bug|英文单词|词典|翻译|是什么意思|百科/i.test(title)) return false
      if (/(dictionary\.cambridge|baike\.baidu|zhidao\.baidu|quora|zhihu|bugndev)/i.test((alert.evidence || []).join(' '))) return false
      if (alert.detail && !hasChinese(alert.detail)) return false
      if (NEGATIVE_CLIENT_RE.test(title + ' ' + String(alert.detail || ''))) return false
      return hasChinese(title)
    }

    function Panel(props) {
      const [data, setData] = React.useState(null)
      const [sessionId, setSessionId] = React.useState(function () { return (props && props.sessionId) || getCurrentSessionId() })
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const [loading, setLoading] = React.useState(true)
      const [specialQuery, setSpecialQuery] = React.useState('')
      const [specialBusy, setSpecialBusy] = React.useState(false)
      const [specialError, setSpecialError] = React.useState('')
      const [specialResult, setSpecialResult] = React.useState(null)
      const [findingFilter, setFindingFilter] = React.useState('all')
      const [dimensionFilter, setDimensionFilter] = React.useState('all')
      const [findingLimit, setFindingLimit] = React.useState(12)

      const load = React.useCallback(async function (sessionId) {
        try {
          const next = await api('GET', null, sessionId || '')
          setData(next)
          setError('')
        } catch (err) {
          setError(err && err.message ? err.message : String(err))
        } finally {
          setLoading(false)
        }
      }, [])

      React.useEffect(function () {
        let alive = true
        function sync() {
          const current = (props && props.sessionId) || getCurrentSessionId()
          if (alive && current) {
            setSessionId(function (previous) { return previous === current ? previous : current })
          }
        }
        sync()
        let unsubscribe = null
        try {
          const mounted = ctxRef.ctx && ctxRef.ctx.sidebarRight && ctxRef.ctx.sidebarRight.mounted
          if (mounted && typeof mounted.subscribe === 'function') unsubscribe = mounted.subscribe(sync)
        } catch (err) { /* ignore */ }
        const timer = setInterval(sync, 3000)
        window.addEventListener('focus', sync)
        return function () {
          alive = false
          clearInterval(timer)
          window.removeEventListener('focus', sync)
          if (typeof unsubscribe === 'function') unsubscribe()
        }
      }, [])

      React.useEffect(function () {
        if (!sessionId) return undefined
        void load(sessionId)
        const timer = setInterval(function () {
          void load(sessionId)
        }, 8000)
        return function () {
          clearInterval(timer)
        }
      }, [sessionId, load])

      const session = data && data.session ? data.session : null
      const activeId = sessionId
      const sessions = data && Array.isArray(data.sessions) ? data.sessions : []
      const sessionRow = sessions.find(function (item) { return item.id === sessionId })
      const sessionTitle = (sessionRow && sessionRow.title) || (session && session.title) || (sessionId ? sessionId.slice(0, 8) : '未识别到当前任务')

      async function act(action, extra) {
        if (!activeId) {
          setError('还没有选中会话。')
          return
        }
        setBusy(action)
        setError('')
        try {
          const payload = Object.assign({ action: action, sessionId: activeId }, extra || {})
          const next = await api('POST', payload, activeId)
          setData(next)
        } catch (err) {
          setError(err && err.message ? err.message : String(err))
        } finally {
          setBusy('')
        }
      }

      function renderAlert(alert) {
        return h(
          'div',
          { key: alert.id, style: Object.assign({}, S.item, severityStyle(alert.severity)) },
          h(
            'div',
            { style: S.row },
            h('span', { style: S.chip }, alertKindLabel(alert.kind)),
            alert.severity === 'high' ? h('span', { style: S.chipOn }, '高') : null,
            h('span', { style: S.small }, fmtTime(alert.at)),
            alert.ack ? h('span', { style: S.small }, '已读') : null,
            h('span', { style: S.grow }),
            alert.ack
              ? null
              : h('button', { type: 'button', style: S.button, disabled: busy === 'ack', onClick: function () { void act('ack', { id: alert.id }) } }, '知道了'),
          ),
          h('p', { style: S.alertTitle }, alert.title),
          alert.detail ? h('p', { style: S.body }, alert.detail) : null,
          alert.evidence && alert.evidence.length
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
                alert.evidence.map(function (url) {
                  return h('a', { key: url, href: url, target: '_blank', rel: 'noreferrer', style: S.link }, url)
                }),
              )
            : null,
        )
      }

      function renderCard(card) {
        return h(
          'div',
          { key: card.id, style: S.item },
          h(
            'div',
            { style: S.row },
            h('span', { style: card.kind === 'self' ? S.chipOn : S.chip }, kindLabel(card.kind)),
            card.topic ? h('span', { style: S.small }, card.topic) : null,
            h('span', { style: S.grow }),
            h('span', { style: S.small }, fmtTime(card.at)),
          ),
          h('p', { style: S.body }, card.statement),
          card.evidence ? h('p', { style: S.small }, card.evidence) : null,
        )
      }

      function renderWeb(item) {
        return h(
          'div',
          { key: item.id, style: S.item },
          h(
            'div',
            { style: S.row },
            h('span', { style: item.risk ? S.chipOn : S.chip }, item.risk ? '风险' : '观察'),
            item.topic ? h('span', { style: S.small }, item.topic) : null,
            h('span', { style: S.small }, sourceLabel(item.source)),
            h('span', { style: S.grow }),
            h('span', { style: S.small }, fmtTime(item.publishedAt || item.fetchedAt)),
          ),
          h('a', { href: item.url, target: '_blank', rel: 'noreferrer', style: Object.assign({}, S.link, { fontSize: 12, fontWeight: 600 }) }, displayWebTitle(item)),
          displayWebSnippet(item) ? h('p', { style: S.body }, displayWebSnippet(item)) : null,
        )
      }

      async function runSpecialQuery() {
        const value = String(specialQuery || '').trim()
        if (!value) {
          setSpecialError('请输入文章链接或关键词。')
          return
        }
        if (!activeId) {
          setSpecialError('还没有选中会话。')
          return
        }
        setSpecialBusy(true)
        setSpecialError('')
        setSpecialResult(null)
        try {
          const next = await api('POST', { action: 'query', query: value, sessionId: activeId }, activeId)
          if (!next || !next.result) throw new Error('查询没有返回结果。')
          setSpecialResult(next.result)
          await load(activeId)
        } catch (err) {
          setSpecialError(err && err.message ? err.message : String(err))
        } finally {
          setSpecialBusy(false)
        }
      }

      function renderSpecialResult(result) {
        if (!result) return null
        const algorithms = Array.isArray(result.algorithms) ? result.algorithms : []
        const keyPoints = Array.isArray(result.keyPoints) ? result.keyPoints : []
        const results = Array.isArray(result.results) ? result.results : []
        return h(
          'div',
          { style: S.card },
          h(
            'div',
            { style: S.row },
            h('span', { style: S.chipOn }, result.kind === 'topic' ? '算法简介' : result.kind === 'search' ? '搜索结果' : '文章解读'),
            result.host ? h('span', { style: S.small }, result.host) : null,
            h('span', { style: S.grow }),
            result.url ? h('a', { href: result.url, target: '_blank', rel: 'noreferrer', style: S.link }, '打开原文') : null,
          ),
          h('p', { style: { margin: 0, fontWeight: 600, fontSize: 13 } }, result.title || ''),
          result.summary ? h('p', { style: S.body }, result.summary) : null,
          algorithms.map(function (note) {
            return h(
              'div',
              { key: note.key || note.name, style: S.item },
              h(
                'div',
                { style: S.row },
                h('strong', { style: { fontSize: 12 } }, note.name),
                h('span', { style: S.small }, note.source || ''),
              ),
              h('p', { style: S.body }, note.oneLine),
              note.points && note.points.length
                ? h('ul', { style: { margin: '4px 0 0 18px', padding: 0 } }, note.points.slice(0, 6).map(function (point) { return h('li', { key: point }, point) }))
                : null,
            )
          }),
          keyPoints.length
            ? h(
                'div',
                { style: S.item },
                h('p', { style: S.small }, '文章要点'),
                h('ul', { style: { margin: '4px 0 0 18px', padding: 0 } }, keyPoints.slice(0, 6).map(function (point) { return h('li', { key: point }, point) })),
              )
            : null,
          results.length
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                results.map(function (item) {
                  return h(
                    'div',
                    { key: item.url, style: S.item },
                    h('a', { href: item.url, target: '_blank', rel: 'noreferrer', style: Object.assign({}, S.link, { fontSize: 12, fontWeight: 600 }) }, item.title || item.url),
                    item.snippet ? h('p', { style: S.body }, item.snippet) : null,
                  )
                }),
              )
            : null,
          !algorithms.length && !keyPoints.length && !results.length ? h('p', { style: S.small }, '没有更多可展示内容。') : null,
        )
      }

      function renderFinding(finding) {
        const typeLabel = finding.type === 'gap' ? '缺口' : finding.type === 'risk' ? '风险' : finding.type === 'opportunity' ? '机会' : finding.type === 'action' ? '行动' : '参考'
        const tierLabel = finding.tier === 'realtime' ? '实时' : finding.tier === 'digest' ? '简报' : finding.tier === 'dropped' ? '丢弃' : '入库'
        const statusLabel = finding.status === 'adopted' ? '已采纳' : finding.status === 'dismissed' ? '已忽略' : finding.status === 'seen' ? '已看' : '新'
        const contentType = contentTypeOf(finding)
        const dims = Array.isArray(finding.dimensions) ? finding.dimensions.filter(function (d) { return Boolean(DIMENSION_LABELS[d]) }) : []
        const whyLabel = finding.category === 'C7' ? '需要注意' : (finding.macro ? '对项目大局' : '问题')
        const actionLabel = finding.category === 'C7' ? '下一步' : (finding.macro ? '全局建议' : '可以怎么用')
        return h(
          'div',
          { key: finding.id, style: S.item },
          h(
            'div',
            { style: S.row },
            h('span', { style: S.chipOn }, contentTypeLabel(contentType)),
            dims.map(function (dim) { return h('span', { key: dim, style: S.chip }, dimensionLabel(dim)) }),
            h('span', { style: S.chip }, typeLabel),
            h('span', { style: S.chip }, tierLabel),
            finding.score ? h('span', { style: S.small }, '分数 ' + finding.score) : null,
            h('span', { style: S.grow }),
            h('span', { style: S.small }, statusLabel + ' · ' + fmtTime(finding.lastSeenAt || finding.updatedAt)),
          ),
          h('p', { style: S.findingTitle }, finding.title || ''),
          h('p', { style: S.small }, sourceLabel(finding.source)),
          finding.category === 'C7' && finding.summary ? h('p', { style: S.body }, finding.summary) : null,
          finding.category !== 'C7' && finding.intro
            ? h(
                'div',
                { style: S.findingBlock },
                h('span', { style: S.findingLabel }, '简介'),
                h('p', { style: S.body }, finding.intro),
              )
            : null,
          finding.category !== 'C7' && finding.viewpoint
            ? h(
                'div',
                { style: S.findingBlock },
                h('span', { style: S.findingLabel }, '核心观点'),
                h('p', { style: S.body }, finding.viewpoint),
              )
            : null,
          !finding.intro && finding.summary ? h('p', { style: S.body }, finding.summary) : null,
          finding.concepts && finding.concepts.length
            ? h(
                'div',
                { style: S.findingBlock },
                h('span', { style: S.findingLabel }, '核心概念'),
                h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                  finding.concepts.map(function (concept) {
                    return h(
                      'div',
                      { key: concept.term, style: S.conceptRow },
                      h('strong', { style: S.conceptTerm }, concept.term),
                      h('span', { style: S.small }, concept.explain),
                    )
                  }),
                ),
              )
            : null,
          finding.why && (finding.category === 'C7' || finding.macro || !finding.intro)
            ? h(
                'div',
                { style: S.findingBlock },
                h('span', { style: S.findingLabel }, whyLabel),
                h('p', { style: S.body }, finding.why.replace(/^问题：/, '').replace(/^对项目大局：/, '')),
              )
            : null,
          finding.action
            ? h(
                'div',
                { style: Object.assign({}, S.findingBlock, S.findingAction) },
                h('span', { style: S.findingLabel }, actionLabel),
                h('p', { style: S.body }, finding.action.replace(/^初步方向：/, '').replace(/^可以怎么用：/, '').replace(/^全局建议：/, '')),
              )
            : null,
          h(
            'div',
            { style: S.row },
            finding.url ? h('a', { href: finding.url, target: '_blank', rel: 'noreferrer', style: S.link }, '打开原文') : null,
            h('span', { style: S.grow }),
            finding.status === 'dismissed'
              ? h('span', { style: S.small }, '已忽略')
              : h('button', { type: 'button', style: S.button, disabled: Boolean(busy), onClick: function () { void act('feedback', { target: 'finding', id: finding.id, value: 'adopted' }) } }, '有用'),
            finding.status === 'dismissed'
              ? null
              : h('button', { type: 'button', style: S.button, disabled: Boolean(busy), onClick: function () { void act('feedback', { target: 'finding', id: finding.id, value: 'dismissed' }) } }, '忽略'),
          ),
        )
      }

      function renderBigPicture(guide) {
        const items = Array.isArray(guide.items) ? guide.items : []
        return h(
          'div',
          { key: guide.id, style: S.item },
          h(
            'div',
            { style: S.row },
            h('span', { style: S.chipOn }, guide.label),
            h('span', { style: S.small }, (guide.count || 0) + ' 条发现'),
            guide.count
              ? h('button', { type: 'button', style: S.button, onClick: function () { setFindingFilter('all'); setDimensionFilter(guide.id); setFindingLimit(12) } }, '只看这类')
              : null,
          ),
          h('p', { style: S.body }, guide.question || ''),
          items.length
            ? items.slice(0, 2).map(function (item) {
                return h(
                  'div',
                  { key: item.id || item.title, style: S.findingBlock },
                  h('span', { style: S.findingLabel }, contentTypeLabel(contentTypeOf(item)) + (item.score ? ' · 分数 ' + item.score : '')),
                  h('p', { style: { margin: 0, fontSize: 12, fontWeight: 600 } }, item.title || ''),
                  item.action
                    ? h('p', { style: S.small }, String(item.action).replace(/^全局建议：/, '').replace(/^可以怎么用：/, ''))
                    : null,
                )
              })
            : h('p', { style: S.small }, '暂无相关发现；联网或调用 insight_finding 后会按这个维度汇总。'),
        )
      }

      const counts = session && session.counts ? session.counts : { cards: 0, web: 0, alerts: 0, findings: 0, findingsNew: 0, unread: 0 }
      const alerts = session && Array.isArray(session.alerts) ? session.alerts.filter(isCleanAlert).sort(function (a, b) {
        if (a.ack !== b.ack) return a.ack ? 1 : -1
        return (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0)
      }) : []
      const cards = session && Array.isArray(session.cards) ? session.cards.filter(isCleanCard) : []
      const web = session && Array.isArray(session.web) ? session.web.filter(isCleanWeb) : []
      const findings = session && Array.isArray(session.findings) ? session.findings : []
      const findingsNew = findings.filter(function (finding) { return finding.status === 'new' }).length
      const unread = alerts.filter(function (a) { return !a.ack }).length
      const openAlerts = alerts.filter(function (a) { return !a.ack })
      const readAlerts = alerts.filter(function (a) { return a.ack })
      const cardGroups = [
        ['自学习', cards.filter(function (c) { return c.kind === 'self' })],
        ['宽展学习', cards.filter(function (c) { return c.kind === 'extended' })],
        ['DSH 主动记录', cards.filter(function (c) { return c.kind !== 'self' && c.kind !== 'extended' })],
      ].filter(function (group) { return group[1].length })
      const bigPicture = session && Array.isArray(session.bigPicture) && session.bigPicture.length
        ? session.bigPicture
        : buildBigPicture(findings)
      const typeTabs = ['all', 'paper', 'repo', 'dataset', 'news', 'internal'].map(function (id) {
        const count = id === 'all' ? findings.length : findings.filter(function (f) { return contentTypeOf(f) === id }).length
        return { id: id, label: id === 'all' ? '全部' : contentTypeLabel(id), count: count }
      }).filter(function (tab) { return tab.id === 'all' || tab.count > 0 })
      const hasDimensions = findings.some(function (f) { return Array.isArray(f.dimensions) && f.dimensions.length > 0 })
      const typedFindings = findingFilter === 'all' ? findings : findings.filter(function (f) { return contentTypeOf(f) === findingFilter })
      const visibleFindings = dimensionFilter === 'all' ? typedFindings : typedFindings.filter(function (f) { return Array.isArray(f.dimensions) && f.dimensions.indexOf(dimensionFilter) >= 0 })
      const shownFindings = visibleFindings.slice(0, findingLimit)

      return h(
        'div',
        { style: S.page },
        h(
          'div',
          { style: S.header },
          h(
            'div',
            null,
            h('h3', { style: S.title }, '疑点雷达'),
            h('p', { style: S.subtitle }, '任务中自学习 · 联网关注最新内容 · 发现疑点就提醒'),
          ),
          h('button', { type: 'button', style: S.button, onClick: function () { void load(activeId) } }, '刷新'),
        ),
        error ? h('div', { style: S.error }, error) : null,
        !sessionId ? h('div', { style: S.error }, '无法确定当前会话；请刷新页面或重新打开右侧栏。') : null,
        loading && !data ? h('p', { style: S.muted }, '正在读取疑点雷达…') : null,
        h(
          'div',
          { style: S.card },
          h(
            'div',
            { style: S.row },
            h('span', { style: S.small }, '目标任务'),
            h('span', { style: S.small }, sessionTitle),
            session && session.armed ? h('span', { style: S.chipOn }, '已启用') : h('span', { style: S.chip }, '未启用'),
          ),
          session && session.lastError ? h('p', { style: S.small }, session.lastError) : null,
        ),
        h('h4', { style: S.sectionTitle }, '专项查询'),
        h(
          'div',
          { style: S.row },
          h('input', {
            type: 'text',
            style: S.input,
            value: specialQuery,
            placeholder: '输入文章链接或关键词（例如微信文章 / DQN）',
            onChange: function (event) { setSpecialQuery(event.target.value) },
            onKeyDown: function (event) {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault()
                void runSpecialQuery()
              }
            },
          }),
          h(
            'button',
            {
              type: 'button',
              style: specialBusy ? Object.assign({}, S.primary, S.disabled) : S.primary,
              disabled: specialBusy || !activeId,
              onClick: function () { void runSpecialQuery() },
            },
            specialBusy ? '分析中…' : '查询',
          ),
        ),
        h('p', { style: S.small }, '输入链接会抓取正文并给出简版解释；输入算法名会直接给简介。'),
        specialError ? h('div', { style: S.error }, specialError) : null,
        specialResult ? renderSpecialResult(specialResult) : null,
        session && session.armed
          ? h(
              'div',
              { style: S.callout },
              h(
                'div',
                { style: S.row },
                h('span', { style: S.chipOn }, '学习中'),
                h('span', { style: S.small }, '发现 ' + findings.length + ' 条（新 ' + findingsNew + '） · 疑点 ' + alerts.length + ' 条（未读 ' + unread + '） · 网络 ' + web.length + ' 条'),
              ),
              h('p', { style: S.muted }, '最近扫对话：' + fmtTime(session.lastScanAt) + ' · 最近联网：' + fmtTime(session.lastWebAt)),
              session.lastWatch ? h('p', { style: S.small }, '最近一轮：抓取 ' + session.lastWatch.fetched + ' · 新增 ' + session.lastWatch.added + ' · 来源 ' + Object.keys(session.lastWatch.sources || {}).map(sourceLabel).join('/') + (session.lastWatch.dropReasons ? ' · 发现 +' + (session.lastWatch.findingsAdded || 0) + ' · 丢弃 时效' + session.lastWatch.dropReasons.freshness + '/相关' + session.lastWatch.dropReasons.relevance + '/重复' + session.lastWatch.dropReasons.duplicate : '') + (session.lastWatch.errors && session.lastWatch.errors.length ? ' · 部分失败' : '')) : null,
              h(
                'div',
                { style: S.row },
                h('button', { type: 'button', style: S.button, disabled: Boolean(busy), onClick: function () { void act('scan') } }, busy === 'scan' ? '扫描中…' : '立即扫对话'),
                h('button', { type: 'button', style: S.button, disabled: Boolean(busy), onClick: function () { void act('watch') } }, busy === 'watch' ? '联网中…' : '立即联网'),
                unread ? h('button', { type: 'button', style: S.button, disabled: Boolean(busy), onClick: function () { void act('ackAll') } }, '全部已读') : null,
                h('span', { style: S.grow }),
                h('button', { type: 'button', style: S.button, disabled: Boolean(busy), onClick: function () { void act('disable') } }, busy === 'disable' ? '停用中…' : '停用'),
              ),
            )
          : h(
              'div',
              { style: S.callout },
              h('p', { style: { margin: 0, fontWeight: 600 } }, '本任务尚未启用'),
              h('p', { style: S.muted }, '点一次下面的按钮，疑点雷达才会开始读取本次任务的对话、做自学习，并按主题联网关注最新内容；发现矛盾或风险会在面板和功能键角标提醒。'),
              h(
                'div',
                { style: S.row },
                h('button', { type: 'button', style: busy ? Object.assign({}, S.primary, S.disabled) : S.primary, disabled: Boolean(busy) || !activeId, onClick: function () { void act('enable') } }, busy === 'enable' ? '正在启用…' : '启用本任务'),
                h('span', { style: S.small }, '不会自动启用；随时可以停用。'),
              ),
            ),
        findings.length
          ? h('h4', { style: S.sectionTitle }, '项目大局观')
          : null,
        findings.length
          ? h('p', { style: S.small }, '只看对项目完善有全局影响的维度：模型选择 · 模型结构 · 训练方法 · 数据策略 · 端侧部署；零碎小技巧不进这里。')
          : null,
        findings.length
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } }, bigPicture.map(renderBigPicture))
          : null,
        h('h4', { style: S.sectionTitle }, '为你发现'),
        findings.length
          ? h(
              'div',
              { style: S.row },
              typeTabs.map(function (tab) {
                const active = findingFilter === tab.id
                return h(
                  'button',
                  {
                    key: tab.id,
                    type: 'button',
                    style: active
                      ? Object.assign({}, S.chipOn, { cursor: 'pointer', font: 'inherit' })
                      : Object.assign({}, S.chip, { cursor: 'pointer', font: 'inherit' }),
                    onClick: function () { setFindingFilter(tab.id); setFindingLimit(12) },
                  },
                  tab.label + ' ' + tab.count,
                )
              }),
            )
          : null,
        findings.length && hasDimensions
          ? h(
              'div',
              { style: S.row },
              [{ id: 'all', label: '全部维度' }].concat(DIMENSION_GUIDES.map(function (g) { return { id: g.id, label: g.label } })).map(function (tab) {
                const active = dimensionFilter === tab.id
                return h(
                  'button',
                  {
                    key: tab.id,
                    type: 'button',
                    style: active
                      ? Object.assign({}, S.chipOn, { cursor: 'pointer', font: 'inherit' })
                      : Object.assign({}, S.chip, { cursor: 'pointer', font: 'inherit' }),
                    onClick: function () { setDimensionFilter(tab.id); setFindingLimit(12) },
                  },
                  tab.label,
                )
              }),
            )
          : null,
        findings.length
          ? (shownFindings.length
              ? h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                  shownFindings.map(renderFinding),
                  visibleFindings.length > shownFindings.length
                    ? h('button', { type: 'button', style: S.button, onClick: function () { setFindingLimit(findingLimit + 12) } }, '展开更多（还有 ' + (visibleFindings.length - shownFindings.length) + ' 条）')
                    : null,
                )
              : h('div', { style: S.empty }, '这个分类下暂时没有发现；点上面的「全部」或切换维度查看其它条目。'))
          : h('div', { style: S.empty }, session && session.armed ? '还没有发现。点“立即联网”会按内容类型分类、标记项目维度并生成全局建议；专项查询会生成一条参考发现。' : '还没有发现。用上方专项查询生成一条参考发现。'),
        h('h4', { style: S.sectionTitle }, '疑点提醒'),
        openAlerts.length
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } }, openAlerts.map(renderAlert))
          : h(
              'div',
              { style: S.empty },
              session && session.armed
                ? (readAlerts.length ? '未读疑点已清空，已读的收在下面。' : '暂时没有疑点。')
                : '启用后才会开始产生提醒。',
            ),
        readAlerts.length
          ? h(
              'details',
              { style: S.item },
              h('summary', { style: S.small }, '已读疑点 ' + readAlerts.length + ' 条（点击展开）'),
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 } },
                readAlerts.slice(0, 30).map(renderAlert),
              ),
            )
          : null,
        h('h4', { style: S.sectionTitle }, '学习卡片'),
        cards.length
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              cardGroups.map(function (group) {
                return h(
                  'details',
                  { key: group[0], style: S.item },
                  h('summary', { style: S.small }, group[0] + ' ' + group[1].length + ' 条（点击展开）'),
                  h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 } },
                    group[1].map(renderCard),
                  ),
                )
              }),
            )
          : h('div', { style: S.empty }, session && session.armed ? '还没有学习卡片：等对话产生可核查结论，或点「立即扫对话」。' : '启用后从对话内容自动提炼。'),
        h('h4', { style: S.sectionTitle }, '网络关注'),
        web.length ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } }, web.map(renderWeb)) : h('div', { style: S.empty }, session && session.armed ? '还没有联网结果：点「立即联网」，或等下一个自动关注周期。' : '启用后才联网。'),
        h(
          'p',
          { style: S.footer },
          '联网来源：中文搜索 · 代码仓库 · 预印本 · 学术索引 · 每日论文（只读公开结果，不上传对话原文）。\n数据文件：' + (data && data.file ? data.file : '~/.dsh/insight-radar/state.json'),
        ),
      )
    }

    function PanelTitle() {
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } }, h(RadarIcon, { size: 14 }), '疑点雷达')
    }

    class PanelBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }

      static getDerivedStateFromError(error) {
        return { error: error }
      }

      render() {
        if (this.state.error) {
          return h('div', { style: S.error }, '疑点雷达面板渲染失败：' + String(this.state.error && this.state.error.message ? this.state.error.message : this.state.error))
        }
        return this.props.children
      }
    }

    function PanelSafe(props) {
      return h(PanelBoundary, null, h(Panel, props))
    }

    function GuideCard(props) {
      const [summary, setSummary] = React.useState(null)
      React.useEffect(function () {
        let alive = true
        async function refresh() {
          try {
            const currentId = getCurrentSessionId()
            if (!currentId) {
              if (alive) setSummary(null)
              return
            }
            const data = await api('GET', null, currentId)
            if (!alive) return
            setSummary(data && data.session ? data.session : null)
          } catch {
            /* 接口未就绪时静默 */
          }
        }
        void refresh()
        const timer = setInterval(function () {
          void refresh()
        }, 20000)
        const onFocus = function () {
          void refresh()
        }
        window.addEventListener('focus', onFocus)
        return function () {
          alive = false
          clearInterval(timer)
          window.removeEventListener('focus', onFocus)
        }
      }, [])
      const title = (props && props.title) || '疑点雷达'
      const description = (props && props.description) || '任务中自学习 · 联网关注最新内容 · 发现疑点就提醒'
      const unread = summary && summary.counts ? summary.counts.unread : 0
      const findingsNew = summary && summary.counts ? (summary.counts.findingsNew || 0) : 0
      const badge = unread + findingsNew
      const armed = summary ? summary.armed === true : false
      return h(
        'button',
        {
          type: 'button',
          onClick: function () {
            openPage(ctxRef.ctx)
          },
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            width: '100%',
            padding: '10px 12px',
            border: badge ? '1px solid var(--dsw-alias-state-error-primary)' : '1px solid var(--dsw-alias-border-l1)',
            borderRadius: 14,
            background: 'var(--dsw-alias-bg-layer-1)',
            color: 'inherit',
            font: 'inherit',
            textAlign: 'left',
            cursor: 'pointer',
          },
        },
        h(RadarIcon, null),
        h(
          'span',
          { style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: 1 } },
          h('span', { style: { fontSize: 13, fontWeight: 600 } }, title),
          h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, description),
        ),
        badge
          ? h('span', { style: { flex: '0 0 auto', padding: '1px 8px', borderRadius: 999, fontSize: 11, fontWeight: 600, background: 'var(--dsw-alias-state-error-primary)', color: 'var(--dsw-alias-bg-base)' } }, String(badge))
          : armed
            ? h('span', { style: { flex: '0 0 auto', padding: '1px 8px', borderRadius: 999, fontSize: 11, fontWeight: 600, border: '1px solid var(--dsw-alias-brand-primary)', color: 'var(--dsw-alias-brand-primary)' } }, '已启用')
            : null,
      )
    }

    const ctxRef = { ctx: null }

    return {
      inject: ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight'],
      apply(ctx) {
        ctxRef.ctx = ctx
        i18n.t = ctx.locale.bind(NS)
        ctx.effect(function () { return ctx.locale.register(NS, { zh: zh, en: en }) }, 'dsh-insight-radar: dictionaries')

        ctx.effect(
          function () {
            return ctx.sidebarRightTabs.register({
              id: ID,
              kind: KIND,
              title: function () { return i18n.t('tab.title') },
              guide: [
                {
                  id: GUIDE_ID,
                  order: 90,
                  title: function () { return i18n.t('guide.title') },
                  description: function () { return i18n.t('guide.description') },
                  icon: RadarIcon,
                },
              ],
            })
          },
          'dsh-insight-radar: tab type',
        )

        ctx.effect(
          function () {
            return ctx.slots.inject('sidebar.right.pane.tab', function () {
              return ctx.slots.register({ name: 'sidebar.right.pane.tab', key: ID, locale: NS }, PanelSafe)
            })
          },
          'dsh-insight-radar: page body',
        )

        // 兼容按 kind 查找 body 的旧版侧边栏实现（不同 DSH 版本 key 口径不同）。
        ctx.effect(
          function () {
            return ctx.slots.inject('sidebar.right.pane.tab', function () {
              return ctx.slots.register({ name: 'sidebar.right.pane.tab', key: KIND, locale: NS }, PanelSafe)
            })
          },
          'dsh-insight-radar: page body (kind key)',
        )

        ctx.effect(
          function () {
            return ctx.slots.inject('sidebar.right.pane.tab.title', function () {
              return ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: ID, locale: NS }, PanelTitle)
            })
          },
          'dsh-insight-radar: tab title',
        )

        ctx.effect(
          function () {
            return ctx.slots.inject('sidebar.right.pane.tab.title', function () {
              return ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: KIND, locale: NS }, PanelTitle)
            })
          },
          'dsh-insight-radar: tab title (kind key)',
        )

        ctx.effect(
          function () {
            return ctx.slots.inject('sidebar.right.tab.guide.entry', function () {
              return ctx.slots.register({ name: 'sidebar.right.tab.guide.entry', key: ID }, GuideCard)
            })
          },
          'dsh-insight-radar: guide card',
        )
      },
    }
  },
})
