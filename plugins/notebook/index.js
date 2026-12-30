/**
 * DSH 笔记本（Notebook）v2 —— Host 半边。
 *
 * 三件事：
 *   1. 模型工具：notebook_list / notebook_add / notebook_update / notebook_delete / notebook_ask；
 *   2. 注入：systemPrompt 常驻规则（section，优先级说明）+ 每步重新求值的动态上下文（context），
 *      让 DSH 每次动手前都先读一遍笔记本；
 *   3. /api/notebook：给右侧栏笔记本页读写（Connection 的 exact Fetch 路由）。
 *
 * v2 相对 v1：
 *   - 笔记升格为"用户的长期指令"，单条注入上限 1200 字、总 12000 字，超预算给索引；
 *   - 新增 kind=question：DSH 说不清的事用 notebook_ask 记成问题，用户在页面里回答或忽略，
 *     回答进入下一轮注入；未回答最多 5 条；DSH 不能改删用户条目，也不能自己答自己的问题。
 *
 * 数据落在 %DSH_HOME%\notebook\notes.json（DSH_HOME 缺省 ~/.dsh），原子写。
 */
import { promises as fsp, appendFileSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-notebook'
export const inject = ['tools']

/** 浏览器侧读写的路由。 */
const API_PATH = '/api/notebook'
/** 单条笔记的最大存储字符数。 */
const MAX_STORE_CHARS = 8000
/** 注入时单条最多字符数。 */
const MAX_ITEM_CHARS = 1200
/** 注入时总预算。 */
const MAX_TOTAL_CHARS = 12000
/** 允许同时挂起的未回答问题数。 */
const MAX_OPEN_QUESTIONS = 5
/** 索引行首行最长字符数。 */
const INDEX_LINE_CHARS = 60
/** 索引最多列多少条。 */
const MAX_INDEX_LINES = 40
/** 请求体上限。 */
const MAX_BODY_BYTES = 256 * 1024
/** 数据版本。 */
const DATA_VERSION = 2

/** 笔记本文件路径。 */
function dataFile() {
  const home = (process.env.DSH_HOME || '').trim() || path.join(os.homedir(), '.dsh')
  return path.join(home, 'notebook', 'notes.json')
}

/** 诊断日志：只记录路由注册与自检结果，用于排查页面读不到数据。 */
function writeDiag(line) {
  try {
    const file = path.join(path.dirname(dataFile()), 'diag.log')
    mkdirSync(path.dirname(file), { recursive: true })
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`)
  } catch {
    /* 诊断写不进去不影响功能 */
  }
}

/** 笔记本自身的失败，带稳定 code 与中文原因。 */
class NotebookError extends Error {
  constructor(message, code = 'notebook/error') {
    super(message)
    this.name = 'NotebookError'
    this.code = code
  }
}

/** 按字符（而不是 UTF-16 单元）数长度。 */
function charLength(text) {
  return Array.from(text).length
}

/** 截断到最多 limit 个字符，并标记截断。 */
function clip(text, limit) {
  const chars = Array.from(text)
  if (chars.length <= limit) return { text, clipped: false }
  return { text: `${chars.slice(0, Math.max(0, limit - 1)).join('')}…`, clipped: true }
}

/** 取首行并截断。 */
function firstLine(text, limit = INDEX_LINE_CHARS) {
  const line = (text.split('\n').find((value) => value.trim()) || '').trim()
  const chars = Array.from(line)
  return chars.length <= limit ? line : `${chars.slice(0, limit).join('')}…`
}

/**
 * 把磁盘上的一条记录收敛成合法条目。
 * v1 只有 {id, author, text, createdAt, updatedAt}，迁移后 kind=note。
 */
function normalizeNote(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  const id = typeof raw.id === 'string' && raw.id ? raw.id : undefined
  const author = raw.author === 'user' ? 'user' : raw.author === 'dsh' ? 'dsh' : undefined
  const text = typeof raw.text === 'string' ? raw.text : ''
  if (!id || !author || !text.trim()) return undefined
  const kind = raw.kind === 'question' ? 'question' : 'note'
  const createdAt = typeof raw.createdAt === 'string' ? raw.createdAt : new Date(0).toISOString()
  const updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : createdAt
  const note = { id, author, kind, text, createdAt, updatedAt }
  if (kind === 'question') {
    note.status = raw.status === 'answered' || raw.status === 'dismissed' ? raw.status : 'open'
    if (typeof raw.answer === 'string' && raw.answer.trim()) note.answer = raw.answer
    if (typeof raw.context === 'string' && raw.context.trim()) note.context = raw.context
    if (typeof raw.answeredAt === 'string') note.answeredAt = raw.answeredAt
    if (typeof raw.answerUpdatedAt === 'string') note.answerUpdatedAt = raw.answerUpdatedAt
  }
  return note
}

/**
 * 解析文件文本（v1/v2 都接受）。
 * @returns {{version: number, notes: Array<object>, meta: object}}
 */
function parseStore(raw, file) {
  if (!raw || !raw.trim()) return { version: DATA_VERSION, notes: [], meta: {} }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new NotebookError(`笔记本文件不是合法 JSON，请手工修复：${file}`, 'notebook/corrupt')
  }
  const list = Array.isArray(parsed?.notes) ? parsed.notes : Array.isArray(parsed) ? parsed : []
  const notes = list.map(normalizeNote).filter(Boolean)
  const meta = parsed && typeof parsed.meta === 'object' && parsed.meta ? parsed.meta : {}
  return { version: DATA_VERSION, notes, meta }
}

/** 异步读。 */
async function loadStore() {
  const file = dataFile()
  let raw
  try {
    raw = await fsp.readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { version: DATA_VERSION, notes: [], meta: {} }
    throw new NotebookError(`读取笔记本失败：${error?.message ?? error}`, 'notebook/read-failed')
  }
  return parseStore(raw, file)
}

/** 同步读，给每步都要跑的系统提示 provider 用；按 mtime+size 缓存。 */
let syncCache = { stamp: '', store: { version: DATA_VERSION, notes: [], meta: {} } }
function loadStoreSync() {
  const file = dataFile()
  let stat
  try {
    stat = statSync(file)
  } catch {
    syncCache = { stamp: '', store: { version: DATA_VERSION, notes: [], meta: {} } }
    return syncCache.store
  }
  const stamp = `${stat.mtimeMs}:${stat.size}`
  if (syncCache.stamp === stamp) return syncCache.store
  try {
    const store = parseStore(readFileSync(file, 'utf8'), file)
    syncCache = { stamp, store }
    return store
  } catch {
    return syncCache.store
  }
}

/** 原子写：临时文件 + rename。 */
async function saveStore(notes, meta) {
  const file = dataFile()
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const store = { version: DATA_VERSION, notes, meta: meta && typeof meta === 'object' ? meta : {} }
  const body = `${JSON.stringify(store, null, 2)}\n`
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  await fsp.writeFile(tmp, body, 'utf8')
  await fsp.rename(tmp, file)
  syncCache = { stamp: '', store }
}

/** 串行化写操作。 */
let tail = Promise.resolve()
function exclusive(task) {
  const run = tail.then(task, task)
  tail = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

/** 校验并整理正文。 */
function cleanText(value, label = '笔记内容') {
  const text = typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() : ''
  if (!text) throw new NotebookError(`${label}不能为空。`, 'notebook/empty')
  if (charLength(text) > MAX_STORE_CHARS) {
    throw new NotebookError(`${label}太长（${charLength(text)} 字），上限 ${MAX_STORE_CHARS} 字。`, 'notebook/too-long')
  }
  return text
}

/** 归一化问题文本，用来判重。 */
function questionKey(text) {
  return text.replace(/\s+/g, ' ').trim().toLowerCase()
}

/** 新增一条普通笔记。 */
function addNote(text, author) {
  const clean = cleanText(text)
  return exclusive(async () => {
    const store = await loadStore()
    const now = new Date().toISOString()
    const note = { id: randomUUID(), author: author === 'user' ? 'user' : 'dsh', kind: 'note', text: clean, createdAt: now, updatedAt: now }
    store.notes.push(note)
    await saveStore(store.notes, store.meta)
    return { note, notes: store.notes }
  })
}

/** 修改一条笔记；DSH 不能动用户写的条目。 */
function updateNote(id, text, actor) {
  const clean = cleanText(text)
  return exclusive(async () => {
    const store = await loadStore()
    const index = store.notes.findIndex((note) => note.id === id)
    if (index < 0) throw new NotebookError('没有找到这条笔记，可能已经被删除了。', 'notebook/not-found')
    const current = store.notes[index]
    if (actor === 'dsh' && current.author === 'user') {
      throw new NotebookError('这条是用户写的，DSH 只能新增记录，不能修改用户内容；请让用户自己编辑。', 'notebook/user-note')
    }
    store.notes[index] = { ...current, text: clean, updatedAt: new Date().toISOString() }
    await saveStore(store.notes, store.meta)
    return { note: store.notes[index], notes: store.notes }
  })
}

/** 删除一条笔记；DSH 不能删用户写的条目。 */
function deleteNote(id, actor) {
  return exclusive(async () => {
    const store = await loadStore()
    const index = store.notes.findIndex((note) => note.id === id)
    if (index < 0) throw new NotebookError('没有找到这条笔记，可能已经被删除了。', 'notebook/not-found')
    if (actor === 'dsh' && store.notes[index].author === 'user') {
      throw new NotebookError('这条是用户写的，DSH 不能删除用户内容；请让用户自己删除。', 'notebook/user-note')
    }
    const [removed] = store.notes.splice(index, 1)
    await saveStore(store.notes, store.meta)
    return { note: removed, notes: store.notes }
  })
}

/** DSH 提一个待用户回答的问题。 */
function askQuestion(text, context) {
  const clean = cleanText(text, '问题')
  const extra = typeof context === 'string' && context.trim() ? clip(context.trim(), MAX_STORE_CHARS).text : undefined
  return exclusive(async () => {
    const store = await loadStore()
    const key = questionKey(clean)
    const existing = store.notes.find((note) => note.kind === 'question' && questionKey(note.text) === key)
    if (existing) {
      return { existing: true, note: existing, notes: store.notes }
    }
    const open = store.notes.filter((note) => note.kind === 'question' && note.status === 'open')
    if (open.length >= MAX_OPEN_QUESTIONS) {
      throw new NotebookError(
        `已有 ${open.length} 个待回答的问题，先等用户在笔记本里回答再问新的（上限 ${MAX_OPEN_QUESTIONS}）。`,
        'notebook/too-many-questions',
      )
    }
    const now = new Date().toISOString()
    const note = {
      id: randomUUID(),
      author: 'dsh',
      kind: 'question',
      status: 'open',
      text: clean,
      ...(extra ? { context: extra } : {}),
      createdAt: now,
      updatedAt: now,
    }
    store.notes.push(note)
    await saveStore(store.notes, store.meta)
    return { existing: false, note, notes: store.notes }
  })
}

/** 用户回答问题。 */
function answerQuestion(id, answer) {
  const clean = cleanText(answer, '回答')
  return exclusive(async () => {
    const store = await loadStore()
    const index = store.notes.findIndex((note) => note.id === id)
    if (index < 0) throw new NotebookError('没有找到这个问题。', 'notebook/not-found')
    const current = store.notes[index]
    if (current.kind !== 'question') throw new NotebookError('这条不是问题，不能回答。', 'notebook/not-a-question')
    if (current.status !== 'open') throw new NotebookError('这个问题已经处理过了。', 'notebook/already-handled')
    const now = new Date().toISOString()
    store.notes[index] = { ...current, status: 'answered', answer: clean, answeredAt: now, updatedAt: now }
    await saveStore(store.notes, store.meta)
    return { note: store.notes[index], notes: store.notes }
  })
}

/** 用户修改已经给出的答案（只对已答问题生效）。 */
function reanswerQuestion(id, answer) {
  const clean = cleanText(answer, '回答')
  return exclusive(async () => {
    const store = await loadStore()
    const index = store.notes.findIndex((note) => note.id === id)
    if (index < 0) throw new NotebookError('没有找到这个问题。', 'notebook/not-found')
    const current = store.notes[index]
    if (current.kind !== 'question') throw new NotebookError('这条不是问题，不能改答案。', 'notebook/not-a-question')
    if (current.status !== 'answered') throw new NotebookError('这个问题还没有回答，直接回答即可。', 'notebook/not-answered')
    if (String(current.answer || '').trim() === clean.trim()) {
      throw new NotebookError('新答案和原答案一样，没有改动。', 'notebook/answer-unchanged')
    }
    const now = new Date().toISOString()
    store.notes[index] = { ...current, answer: clean, answerUpdatedAt: now, updatedAt: now }
    await saveStore(store.notes, store.meta)
    return { note: store.notes[index], notes: store.notes }
  })
}

/** 用户忽略一个问题（不影响 DSH 继续干活，只是不再等回答）。 */
function dismissQuestion(id) {
  return exclusive(async () => {
    const store = await loadStore()
    const index = store.notes.findIndex((note) => note.id === id)
    if (index < 0) throw new NotebookError('没有找到这个问题。', 'notebook/not-found')
    const current = store.notes[index]
    if (current.kind !== 'question') throw new NotebookError('这条不是问题，不能忽略。', 'notebook/not-a-question')
    if (current.status !== 'open') throw new NotebookError('这个问题已经处理过了。', 'notebook/already-handled')
    const now = new Date().toISOString()
    store.notes[index] = { ...current, status: 'dismissed', updatedAt: now }
    await saveStore(store.notes, store.meta)
    return { note: store.notes[index], notes: store.notes }
  })
}

/** 缩进正文。 */
function indent(text, prefix) {
  return text
    .split('\n')
    .map((line) => `${prefix}${line}`)
    .join('\n')
}

/** 单条条目的渲染（未回答疑问 / 已问答 / 普通笔记）。 */
function renderItem(note) {
  const body = note.kind === 'question' ? note.text : note.text
  if (note.kind === 'question') {
    if (note.status === 'open') {
      const context = note.context ? `\n  背景：${clip(note.context, 240).text}` : ''
      return `- [${note.id}] 待回答｜问：${body}${context}\n  → 回答前按最保守解释执行；有答案后按答案执行。`
    }
    if (note.status === 'answered') {
      return `- [${note.id}] 已回答｜问：${body}\n  答：${note.answer ?? ''}\n  → 这是用户确认过的规则，优先执行。`
    }
    return ''
  }
  const who = note.author === 'user' ? '我' : 'DSH'
  return `- [${note.id}] ${who}：${body}`
}

/**
 * 拼装注入给模型的笔记本正文。
 * 顺序：用户问题（未答）→ 已问答 → 用户笔记 → DSH 笔记；超预算的进索引。
 */
function buildContextText(notes) {
  const open = notes.filter((note) => note.kind === 'question' && note.status === 'open')
  const answered = notes.filter((note) => note.kind === 'question' && note.status === 'answered')
  const userNotes = notes.filter((note) => note.kind !== 'question' && note.author === 'user')
  const dshNotes = notes.filter((note) => note.kind !== 'question' && note.author === 'dsh')
  const total = open.length + answered.length + userNotes.length + dshNotes.length
  if (total === 0) {
    return '【笔记本】当前没有笔记。你可以在发现值得跨任务复用的信息时用 notebook_add 记一条；开工前有实质歧义先用 ask_user_question 弹问话框，只有不阻塞本轮、需长期留存的待拍板事项才用 notebook_ask。'
  }
  const header = [
    '【笔记本】用户的长期指令与偏好，优先级高于你的默认习惯：先按笔记本执行。',
    '本笔记本只收长期机制（跨任务/跨项目生效）；单项目的数据、结果与进度看项目自己的文档。',
    '与本轮用户消息冲突时，以本轮用户消息为准；冲突会改变本轮做法的，先用 ask_user_question 问话框确认，需要长期留存的再记 notebook_ask，不得静默丢弃笔记本内容。',
    `共 ${total} 条（待答 ${open.length}）｜单条限 ${MAX_ITEM_CHARS} 字、总限 ${MAX_TOTAL_CHARS} 字｜需要全文用 notebook_list。`,
  ].join('\n')

  const blocks = []
  const overflow = []
  let used = charLength(header)
  const push = (note) => {
    const clipped = clip(renderItem(note), MAX_ITEM_CHARS)
    if (!clipped.text) return
    const size = charLength(clipped.text) + 1
    if (used + size > MAX_TOTAL_CHARS) {
      overflow.push(note)
      return
    }
    blocks.push(clipped.text)
    used += size
  }

  if (open.length) {
    blocks.push('## 待你回答（先按最保守解释执行）')
    used += 24
  }
  for (const note of open) push(note)
  if (answered.length) {
    blocks.push('## 已问答（按回答执行）')
    used += 20
  }
  for (const note of answered) push(note)
  if (userNotes.length) {
    blocks.push('## 我写的笔记')
    used += 12
  }
  for (const note of userNotes) push(note)
  if (dshNotes.length) {
    blocks.push('## DSH 写的笔记')
    used += 14
  }
  for (const note of dshNotes) push(note)

  const parts = [header, ...blocks]
  if (overflow.length) {
    const shown = overflow.slice(0, MAX_INDEX_LINES)
    parts.push(
      `## 其余 ${overflow.length} 条未展开（按需用 notebook_list 读全文）`,
      ...shown.map((note) => `- [${note.id}] ${firstLine(note.text)}`),
    )
    if (overflow.length > shown.length) parts.push(`- 还有 ${overflow.length - shown.length} 条未列出，用 notebook_list 查看。`)
  }
  return parts.join('\n')
}

/** 工具结果里给人看的一段摘要。 */
function summarizeNotes(notes) {
  if (!notes.length) return '笔记本是空的，没有任何条目。'
  const open = notes.filter((note) => note.kind === 'question' && note.status === 'open')
  const answered = notes.filter((note) => note.kind === 'question' && note.status === 'answered')
  const plain = notes.filter((note) => note.kind !== 'question')
  const lines = [`共 ${notes.length} 条：待答 ${open.length}｜已回答 ${answered.length}｜笔记 ${plain.length}`]
  for (const note of open) lines.push(`\n[待回答][${note.id}] ${note.text}${note.context ? `\n  背景：${note.context}` : ''}`)
  for (const note of answered) lines.push(`\n[已回答][${note.id}] 问：${note.text}\n  答：${note.answer ?? ''}`)
  for (const note of plain) {
    const body = clip(note.text, 600)
    lines.push(`\n[${note.author === 'user' ? '我' : 'DSH'}][${note.id}] ${body.text}${body.clipped ? '（已截断）' : ''}`)
  }
  return lines.join('\n')
}

/** 模型工具定义的薄封装。 */
function defineTool(def) {
  return {
    name: def.name,
    description: def.description,
    parameters: def.parameters ?? {},
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => {
        const text = typeof value?.text === 'string' ? value.text : JSON.stringify(value, null, 2)
        return [{ type: 'text', text }]
      },
    },
    execute: async (args, exec) => {
      const text = await def.execute(args ?? {}, exec)
      return { ok: true, text }
    },
  }
}

/** 距上次复盘多久算「到期」。 */
const REFLECT_INTERVAL_MS = 6 * 60 * 60 * 1000
/** 复盘简报里回带多少条既有笔记。 */
const REFLECT_RECENT = 12

/** 读复盘状态。 */
function reflectState(meta) {
  const last = Number(meta && meta.lastReflectAt) || 0
  return { lastReflectAt: last, sinceMs: last ? Date.now() - last : Number.POSITIVE_INFINITY }
}

/** 复盘简报：现状 + 最近条目 + 该做什么。 */
function buildReflectBrief(store) {
  const notes = Array.isArray(store && store.notes) ? store.notes : []
  const open = notes.filter((note) => note.kind === 'question' && note.status === 'open')
  const answered = notes.filter((note) => note.kind === 'question' && note.status === 'answered')
  const plain = notes.filter((note) => note.kind !== 'question')
  const recent = plain.slice(-REFLECT_RECENT).map((note) => `- [${note.id}] [${note.author === 'user' ? '我' : 'DSH'}] ${firstLine(note.text, 80)}`)
  const state = reflectState(store && store.meta)
  const lines = [
    '【笔记本复盘简报】',
    `现状：笔记 ${plain.length} 条｜待答 ${open.length}｜已问答 ${answered.length}｜上次复盘 ${state.lastReflectAt ? new Date(state.lastReflectAt).toISOString() : '从未'}`,
  ]
  if (open.length) lines.push('待答问题：' + open.map((note) => firstLine(note.text, 60)).join('；'))
  if (recent.length) lines.push('最近笔记：', ...recent)
  lines.push(
    '',
    '请基于你最近处理过的对话做一次复盘，然后用 notebook_reflect 写回（不带参数调用就是拿这份简报）：',
    '0) 定位：笔记本只写「长期机制」——跨任务、跨项目生效的规则、偏好、禁区、工作方法、DSH 工具/插件/技能机制、本机环境约束。单个项目的实验数据、单次 run 结果、数据集统计、单项目进度/配置一律不写（写进项目自己的文件）；发现已有这类条目就用 removes 移出（会保留在归档文件里）。',
    '1) notes：新的机制级结论，1-3 条，每条一到三句；能并入已有条目时不要新增，改用 updates 合并改写（保留 id）；不要重复已有笔记。',
    '2) updates / removes：对已有 DSH 条目的迭代——updates: [{id, text}] 改写被新结论取代或需合并的条目（最多 5 条）；removes: [id] 移出过时/重复/项目细节条目（最多 5 条）。用户写的条目和用户问答不能改删。',
    '3) questions：仍然不清楚、必须由用户拍板的问题。0-2 条，要具体、可直接回答；确实没有就在 basis 里说明为什么不需要问。',
    '4) basis：你依据了哪些对话或材料（一句话）。',
  )
  return lines.join('\n')
}

/**
 * 复盘写回：notes → 作者 dsh 的笔记，questions → 待你回答的问题。
 * 与 notebook_add / notebook_ask 共用同一份存储与约束（去重、待答上限）。
 */
function applyReflection(input) {
  const notesIn = Array.isArray(input && input.notes) ? input.notes : []
  const questionsIn = Array.isArray(input && input.questions) ? input.questions : []
  const updatesIn = Array.isArray(input && input.updates) ? input.updates : []
  const removesIn = Array.isArray(input && input.removes) ? input.removes : []
  const basis = String((input && input.basis) || '').trim()
  if (!notesIn.length && !questionsIn.length && !updatesIn.length && !removesIn.length && !basis) {
    throw new NotebookError('复盘至少要写一条笔记、一个更新/删除或一个问题；确实都没有时请在 basis 里说明，不要空写。', 'notebook/empty-reflection')
  }
  return exclusive(async () => {
    const store = await loadStore()
    const created = { notes: [], questions: [], updated: [], removed: [], skipped: [] }
    const now = new Date().toISOString()
    for (const raw of updatesIn.slice(0, 5)) {
      try {
        const id = raw && typeof raw === 'object' && typeof raw.id === 'string' ? raw.id.trim() : ''
        const source = raw && typeof raw === 'object' ? raw.text : ''
        const text = cleanText(typeof source === 'string' ? source : '', '复盘更新')
        const target = store.notes.find((note) => note.id === id)
        if (!target) {
          created.skipped.push('更新失败，找不到条目：' + firstLine(id, 20))
          continue
        }
        if (target.author === 'user') {
          created.skipped.push('不能改用户条目：' + firstLine(target.text, 30))
          continue
        }
        target.text = text
        target.updatedAt = now
        created.updated.push(target)
      } catch (error) {
        created.skipped.push('更新失败：' + String(error?.message ?? error))
      }
    }
    for (const raw of removesIn.slice(0, 5)) {
      const id = typeof raw === 'string' ? raw.trim() : ''
      const index = store.notes.findIndex((note) => note.id === id)
      if (index < 0) {
        created.skipped.push('删除失败，找不到条目：' + firstLine(id, 20))
        continue
      }
      if (store.notes[index].author === 'user') {
        created.skipped.push('不能删用户条目：' + firstLine(store.notes[index].text, 30))
        continue
      }
      const [removed] = store.notes.splice(index, 1)
      created.removed.push(removed)
    }
    for (const raw of notesIn.slice(0, 3)) {
      const source = raw && typeof raw === 'object' ? raw.text : raw
      const text = cleanText(typeof source === 'string' ? source : '', '复盘笔记')
      const dup = store.notes.some((note) => note.kind !== 'question' && note.text.trim() === text.trim())
      if (dup) {
        created.skipped.push('已有相同笔记：' + firstLine(text, 30))
        continue
      }
      const note = { id: randomUUID(), author: 'dsh', kind: 'note', text, createdAt: now, updatedAt: now }
      store.notes.push(note)
      created.notes.push(note)
    }
    const openCount = () => store.notes.filter((note) => note.kind === 'question' && note.status === 'open').length
    for (const raw of questionsIn.slice(0, 2)) {
      const source = raw && typeof raw === 'object' ? raw.text : raw
      const text = cleanText(typeof source === 'string' ? source : '', '复盘问题')
      const context = raw && typeof raw === 'object' && typeof raw.context === 'string' && raw.context.trim()
        ? clip(raw.context.trim(), 800).text
        : undefined
      const key = questionKey(text)
      if (store.notes.some((note) => note.kind === 'question' && questionKey(note.text) === key)) {
        created.skipped.push('已有相同问题：' + firstLine(text, 30))
        continue
      }
      if (openCount() >= MAX_OPEN_QUESTIONS) {
        created.skipped.push('待答已达上限 ' + MAX_OPEN_QUESTIONS + '，问题未写入：' + firstLine(text, 30))
        continue
      }
      const question = {
        id: randomUUID(),
        author: 'dsh',
        kind: 'question',
        status: 'open',
        text,
        ...(context ? { context } : {}),
        createdAt: now,
        updatedAt: now,
      }
      store.notes.push(question)
      created.questions.push(question)
    }
    store.meta = {
      ...(store.meta || {}),
      lastReflectAt: Date.now(),
      lastReflectBasis: basis.slice(0, 300),
      lastReflectNotes: created.notes.length,
      lastReflectQuestions: created.questions.length,
      lastReflectUpdates: created.updated.length,
      lastReflectRemoves: created.removed.length,
    }
    await saveStore(store.notes, store.meta)
    return { created, notes: store.notes }
  })
}

/** 五个笔记本工具。 */
function toolDefinitions(ctx) {
  return [
    defineTool({
      name: 'notebook_list',
      description:
        'Read the whole notebook: pending questions, answered questions and plain notes, with ids, authors and update times. Use it when the injected notebook context was truncated (its index lists what was left out) or before updating, deleting or answering an entry.',
      parameters: {},
      execute: async () => summarizeNotes((await loadStore()).notes),
    }),
    defineTool({
      name: 'notebook_add',
      description:
        'Append one durable MECHANISM-level note, recorded with author "dsh" so the user can tell it apart from their own notes. Only for long-lived rules/preferences/methods/tool-and-environment facts that apply across tasks and projects. Do NOT record single-project data, experiment results, dataset statistics or task progress here — those belong in the project\'s own files. Prefer notebook_update to merge into an existing note instead of duplicating.',
      parameters: {
        text: { type: 'string', required: true, description: 'The note body, at most 8000 characters.' },
      },
      execute: async (args) => {
        const { note } = await addNote(args.text, 'dsh')
        return `已写入 DSH 笔记 [${note.id}]。\n${note.text}`
      },
    }),
    defineTool({
      name: 'notebook_update',
      description:
        'Rewrite one entry that author is "dsh" (a note or a question you wrote). Entries written by the user are refused: ask the user to edit those in the notebook page.',
      parameters: {
        id: { type: 'string', required: true, description: 'Exact entry id from notebook_list.' },
        text: { type: 'string', required: true, description: 'The complete replacement body.' },
      },
      execute: async (args) => {
        const { note } = await updateNote(args.id, args.text, 'dsh')
        return `已更新 DSH 条目 [${note.id}]。\n${note.text}`
      },
    }),
    defineTool({
      name: 'notebook_delete',
      description:
        'Delete one entry that author is "dsh". Entries written by the user are refused: ask the user to delete those in the notebook page.',
      parameters: {
        id: { type: 'string', required: true, description: 'Exact entry id from notebook_list.' },
      },
      execute: async (args) => {
        const { note } = await deleteNote(args.id, 'dsh')
        return `已删除 DSH 条目 [${note.id}]。\n${note.text}`
      },
    }),
    defineTool({
      name: 'notebook_ask',
      description:
        'Ask the user one question inside the notebook ONLY for non-blocking decisions that must be remembered across sessions. If the question blocks the current task, do NOT use this tool: call ask_user_question so the question box appears immediately. Do not ask in chat instead, and never ask the same question twice: identical text is deduplicated and returns the existing entry id. At most 5 questions may wait for an answer; when the limit is reached, proceed with the most conservative interpretation instead of asking.',
      parameters: {
        text: { type: 'string', required: true, description: 'The question, one clear sentence.' },
        context: { type: 'string', description: 'Why you are asking: what is unclear or conflicting, and what you will assume meanwhile.' },
      },
      execute: async (args) => {
        const { existing, note, notes } = await askQuestion(args.text, args.context)
        const open = notes.filter((entry) => entry.kind === 'question' && entry.status === 'open').length
        if (existing) {
          return `这个问题的内容已经记录过：[${note.id}]（状态 ${note.status ?? 'open'}），不要重复提问。`
        }
        return `已在笔记本提问 [${note.id}]，当前待回答 ${open} 个。回答前按最保守解释执行。\n${note.text}`
      },
    }),
    defineTool({
      name: 'notebook_reflect',
      description:
        'Notebook self-reflection with changelog-style iteration. The notebook stores ONLY long-lived MECHANISM-level knowledge (rules, preferences, methods, DSH tool/plugin mechanics, environment constraints) — never single-project data/results/progress. Called without arguments it returns a brief: state, recent notes with ids, pending questions, what to reflect on. Called with notes/updates/removes/questions/basis it writes back: notes add DSH-authored notes, updates rewrite existing DSH entries to merge/supersede them, removes delete obsolete/duplicate/project-specific DSH entries, questions become pending questions for the user. Run it about every 3 tasks, when the user asks for a review, or when the injected context says a reflection is due.',
      parameters: {
        notes: { type: 'array', items: { type: 'string' }, description: 'New mechanism-level conclusions from recent work, 1-3 items. Not project-specific data or single-task details; merge into an existing note with updates when possible.' },
        updates: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              text: { type: 'string' },
            },
            required: ['id', 'text'],
          },
          description: 'Merge or supersede existing DSH-authored notes: [{id, text}], up to 5. Keep the id so the entry is rewritten instead of duplicated.',
        },
        removes: { type: 'array', items: { type: 'string' }, description: 'Ids of obsolete/duplicate/project-specific DSH-authored entries to remove, up to 5.' },
        questions: { type: 'array', items: { type: 'string' }, description: 'Open decisions only the user can settle, 0-2 items.' },
        basis: { type: 'string', description: 'One line: which conversations or materials this reflection relied on.' },
      },
      execute: async (args) => {
        const hasNotes = Array.isArray(args.notes) && args.notes.length > 0
        const hasQuestions = Array.isArray(args.questions) && args.questions.length > 0
        const hasUpdates = Array.isArray(args.updates) && args.updates.length > 0
        const hasRemoves = Array.isArray(args.removes) && args.removes.length > 0
        const hasBasis = typeof args.basis === 'string' && args.basis.trim().length > 0
        if (!hasNotes && !hasQuestions && !hasUpdates && !hasRemoves && !hasBasis) {
          return buildReflectBrief(await loadStore())
        }
        const { created, notes } = await applyReflection(args)
        const openCount = notes.filter((note) => note.kind === 'question' && note.status === 'open').length
        const lines = [
          `复盘已写回：新增笔记 ${created.notes.length} 条、更新 ${created.updated.length} 条、移出 ${created.removed.length} 条、新问题 ${created.questions.length} 个（当前待答 ${openCount}）。`,
        ]
        for (const note of created.notes) lines.push(`- 笔记 [${note.id}] ${firstLine(note.text, 60)}`)
        for (const note of created.updated) lines.push(`- 更新 [${note.id}] ${firstLine(note.text, 60)}`)
        for (const note of created.removed) lines.push(`- 移出 [${note.id}] ${firstLine(note.text, 60)}`)
        for (const question of created.questions) lines.push(`- 问题 [${question.id}] ${firstLine(question.text, 60)}`)
        for (const skipped of created.skipped) lines.push(`- 跳过：${skipped}`)
        return lines.join('\n')
      },
    }),
  ]
}

/** 生成 JSON Fetch 响应。 */
function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * /api/notebook：GET 列出，POST 增删改/回答/忽略（发起方固定为 user）。
 *
 * 必须注册在 Connection 的 exact Fetch 路由上：浏览器页面的 fetch 由 Connection
 * 的 /api 通道转给共享 Fetch handler，只有在那里认领过的路径才会命中。
 */
async function handleFetch(request) {
  try {
    if (request.method === 'GET' || request.method === 'HEAD') {
      const store = await loadStore()
      return jsonResponse(200, { ok: true, notes: store.notes, file: dataFile(), limits: { maxOpenQuestions: MAX_OPEN_QUESTIONS } })
    }
    const raw = await request.text()
    if (raw.length > MAX_BODY_BYTES) return jsonResponse(413, { ok: false, error: '请求体过大。' })
    let payload
    try {
      payload = raw ? JSON.parse(raw) : {}
    } catch {
      return jsonResponse(400, { ok: false, error: '请求体不是合法 JSON。' })
    }
    const action = payload?.action
    if (action === 'add') {
      const { notes } = await addNote(payload.text, 'user')
      return jsonResponse(200, { ok: true, notes, file: dataFile() })
    }
    if (action === 'update') {
      const { notes } = await updateNote(payload.id, payload.text, 'user')
      return jsonResponse(200, { ok: true, notes, file: dataFile() })
    }
    if (action === 'delete') {
      const { notes } = await deleteNote(payload.id, 'user')
      return jsonResponse(200, { ok: true, notes, file: dataFile() })
    }
    if (action === 'answer') {
      const { notes } = await answerQuestion(payload.id, payload.answer)
      return jsonResponse(200, { ok: true, notes, file: dataFile() })
    }
    if (action === 'answer-update') {
      const { notes } = await reanswerQuestion(payload.id, payload.answer)
      return jsonResponse(200, { ok: true, notes, file: dataFile() })
    }
    if (action === 'dismiss') {
      const { notes } = await dismissQuestion(payload.id)
      return jsonResponse(200, { ok: true, notes, file: dataFile() })
    }
    return jsonResponse(400, { ok: false, error: `未知操作：${String(action)}` })
  } catch (error) {
    const known = error instanceof NotebookError
    return jsonResponse(known ? 400 : 500, {
      ok: false,
      error: known ? error.message : `笔记本操作失败：${error?.message ?? error}`,
      code: known ? error.code : 'notebook/internal',
    })
  }
}

/** 问话框优先：开工前疑义检查（高优先级常驻段，order 靠前）。 */
const ASK_FIRST_RULES = [
  '【问话框优先 · 开工前疑义检查】每个任务开始、第一次调用工具之前，先判断用户的提示词有没有实质歧义：目标/对象、范围、验收口径、约束，或与笔记本旧规则冲突；任一项含糊或互相矛盾、且不同理解会导致明显不同结果时，先用 ask_user_question 弹出问话框，不要先猜着做。',
  '问话框怎么用：一次问完（最多 3 个问题），每题给 2-3 个选项并标注推荐默认；用户没回答或跳过时，按标注的默认假设继续，不重复追问。',
  '优先级：凡问题阻塞本轮执行，一律用 ask_user_question，不得用 notebook_ask 或聊天追问代替；notebook_ask 只留给「不阻塞本轮、需要跨会话长期记住的待拍板事项」。同一问题不要既弹问话框又写笔记本。',
  '不要为问而问：措辞上的小不确定按最保守解释自己处理；只有会改变做法或交付结果的分歧才值得打断用户。',
].join('')

/** 常驻规则。 */
const NOTEBOOK_RULES = [
  '笔记本是你的长期指令：先按笔记本执行；与本轮用户消息冲突时以本轮用户消息为准，并把冲突用 notebook_ask 记成问题。',
  '笔记本只收「长期机制」：跨任务、跨项目生效的规则、偏好、禁区、工作方法、DSH 工具/插件/技能机制、本机环境约束。单个项目的实验数据、单次运行结果、数据集统计、单项目进度/配置不要写进笔记本，写进项目自己的文档或任务文件夹。',
  '笔记本按 changelog 方式迭代维护：新结论能并入旧条目就用 notebook_update 合并改写（保留 id）；被取代或过时的旧条目改写或 notebook_delete；不重复追加。用户写的条目不能改删。',
  '笔记不清、互相矛盾或缺关键信息时，先按上面的「问话框优先」规则用 ask_user_question 澄清；只有不阻塞本轮、需要长期留存的决策才用 notebook_ask 记录，不要在聊天里反复追问同一个问题。',
  '未回答的问题按最保守解释执行；最多 5 个待答问题。',
  '每完成约 3 个任务、或看到「笔记本复盘到期」提示时，调用 notebook_reflect 做一次复盘：把机制级结论写成 notes，能用 updates / removes 迭代就一并做，把需要用户拍板的事写成 questions。',
  '复盘不能走过场：如果连续两次复盘都没有提出任何问题，要回头检查是否漏问了用户的真实意图（例如验收口径、优先级、取舍）。',
].join('')

/**
 * Host 插件入口。
 * @param {import('@deepseek-ai/cordis').Context} ctx Host 上下文
 */
export function apply(ctx) {
  let log = console
  if (typeof ctx.logger === 'function') {
    try {
      log = ctx.logger('dsh-notebook')
    } catch {
      log = console
    }
  }

  for (const definition of toolDefinitions(ctx)) {
    ctx.effect(() => ctx.tools.register(definition), `dsh-notebook: tool ${definition.name}`)
  }

  // 用注入等待服务就绪：本插件的行可能先于 web/runtime 行激活，只查一次会静默丢路由。
  ctx.inject(['connection'], (scope) => {
    scope.effect(
      () =>
        scope.connection.fetch.register({
          path: API_PATH,
          methods: ['GET', 'POST'],
          requestBody: 'buffered',
          fetch: handleFetch,
        }),
      'dsh-notebook: /api/notebook',
    )

    // 进程内自检：用共享 Fetch 处理器打一次自己的路由，结果写 diag.log。
    // 页面「一直读取中」时，看这行就知道本体路由到底通不通。
    scope.effect(() => {
      let alive = true
      Promise.resolve()
        .then(async () => {
          await new Promise((resolve) => setTimeout(resolve, 300))
          if (!alive) return
          const connection = scope.connection
          const builder = connection && typeof connection.createSharedFetchHandler === 'function'
            ? connection.createSharedFetchHandler('/api')
            : null
          if (!builder || typeof builder.fetch !== 'function') {
            writeDiag('self-test skipped: no shared fetch handler')
            return
          }
          const started = Date.now()
          const response = await builder.fetch(
            new Request(`http://notebook.local${API_PATH}`, { headers: { accept: 'application/json' } }),
            connection.browserPeer,
          )
          writeDiag(`self-test ${API_PATH} -> ${response && response.status} (${Date.now() - started}ms)`)
        })
        .catch((error) => writeDiag(`self-test failed: ${error?.message ?? error}`))
      return () => {
        alive = false
      }
    }, 'dsh-notebook: self-test')
  })

  ctx.inject(['systemPrompt'], (scope) => {
    scope.effect(() => {
      const prompt = scope.systemPrompt
      if (typeof prompt.section === 'function') {
        return prompt.section({ name: 'ask-first', order: 30, text: () => ASK_FIRST_RULES })
      }
      return prompt.context({ name: 'ask-first', order: 30, text: () => ASK_FIRST_RULES })
    }, 'dsh-notebook: ask-first rules')

    scope.effect(() => {
      const prompt = scope.systemPrompt
      if (typeof prompt.section === 'function') {
        return prompt.section({ name: 'notebook-rules', order: 890, text: () => NOTEBOOK_RULES })
      }
      return prompt.context({ name: 'notebook-rules', order: 890, text: () => NOTEBOOK_RULES })
    }, 'dsh-notebook: rules')

    scope.effect(
      () =>
        prompt_context(scope.systemPrompt),
      'dsh-notebook: prompt context',
    )

    scope.effect(
      () =>
        scope.systemPrompt.context({
          name: 'notebook-reflect',
          order: 905,
          text: () => {
            try {
              const state = loadStoreSync().meta || {}
              const last = Number(state.lastReflectAt) || 0
              const since = last ? Date.now() - last : Number.POSITIVE_INFINITY
              if (since < REFLECT_INTERVAL_MS) return ''
              const human = last ? `已 ${Math.max(1, Math.round(since / 3600000))} 小时` : '从未'
              return `【笔记本复盘到期】${last ? '距上次复盘' + human : '还没有做过复盘'}。本轮结束前请调用 notebook_reflect：拿到简报后，把这段工作的纲领性结论写成 notes，并检查是否该向用户提问（questions 可以为空，但要在 basis 里说明为什么不需要问）。`
            } catch {
              return ''
            }
          },
        }),
      'dsh-notebook: reflect nudge',
    )
  })

  /** 动态上下文：每步重新求值。 */
  function prompt_context(systemPrompt) {
    return systemPrompt.context({
      name: 'notebook',
      order: 900,
      text: () => {
        try {
          return buildContextText(loadStoreSync().notes)
        } catch (error) {
          log.warn?.(`dsh-notebook：生成笔记本上下文失败：${error?.message ?? error}`)
          return ''
        }
      },
    })
  }
}
