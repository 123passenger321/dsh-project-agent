/**
 * Cowork 共享类型（JSDoc 形式，运行时零成本）。
 * 所有模块只依赖这里定义的结构，禁止在模块之间传递未声明的字段。
 *
 * @typedef {'dsh'|'kimi'} Side
 * @typedef {'analysis'|'coding'|'review'|'writing'|'long_context'|'translation'|'ideation'|'factcheck'|'other'} TaskKind
 *
 * @typedef {Object} Subtask
 * @property {string} id            稳定 id，形如 T1 / T2
 * @property {string} title         一句话标题（中文）
 * @property {string} prompt        发给两侧模型的完整子任务指令（含任务背景与产出要求）
 * @property {TaskKind} kind        任务类型，决定能力权重
 * @property {number} weight        子任务重要度 1..5，越大越重要
 * @property {string[]} dependsOn   前置子任务 id，按波次执行
 * @property {boolean} needsLongContext 是否需要通读长材料
 * @property {boolean} zhOutput     是否要求中文产出
 * @property {string[]} [deliverables] 该子任务的显式交付物说明（可选）
 *
 * @typedef {Object} Plan
 * @property {string} id
 * @property {string} task          用户原始任务
 * @property {string} title         任务标题
 * @property {string} goal          任务目标（一句话）
 * @property {Subtask[]} subtasks
 * @property {Object} meta          { planner:'llm'|'heuristic', createdAt, notes:[] }
 *
 * @typedef {Object} LaneRequest
 * @property {string} system
 * @property {string} prompt
 * @property {number} [maxTokens]
 * @property {number} [temperature]
 * @property {AbortSignal} [signal]
 * @property {Object} [meta]        透传信息（subtaskId/side 等，便于 mock 与日志）
 *
 * @typedef {Object} Usage
 * @property {number} promptTokens
 * @property {number} completionTokens
 * @property {number} totalTokens
 *
 * @typedef {Object} LaneReply
 * @property {string} text
 * @property {Usage} usage
 * @property {string} model
 * @property {number} latencyMs
 *
 * @typedef {Object} Lane
 * @property {string} id
 * @property {string} label
 * @property {string} kind          'openai'|'mock'|'command'
 * @property {string} model
 * @property {() => Promise<{ok:boolean, detail:string, model?:string}>} available
 * @property {(req: LaneRequest) => Promise<LaneReply>} complete
 *
 * @typedef {Object} SideResult
 * @property {Side} side
 * @property {string} text
 * @property {boolean} ok
 * @property {string} [error]
 * @property {number} latencyMs
 * @property {Usage} usage
 * @property {Object} [prep]   该侧收到的提示词压缩记录（inChars/outChars/savedRatio/coverage/mode）
 *
 * @typedef {Object} Judgment
 * @property {Side} side
 * @property {number} score       0..1 内容质量
 * @property {number} weight      该侧在该子任务上的合成权重（能力 × 重要度，归一化后）
 * @property {number} finalScore  score 经权重影响后的仲裁分
 * @property {string[]} reasons
 *
 * @typedef {Object} Graft
 * @property {Side} from
 * @property {string} text
 * @property {number} similarity
 *
 * @typedef {Object} MergeResult
 * @property {string} subtaskId
 * @property {Side} winner
 * @property {number} confidence  0..1
 * @property {string} merged      该子任务合并后正文（Markdown）
 * @property {Graft[]} grafts     从落选方嫁接进来的补充内容
 * @property {string[]} notes     取舍说明（给人看的一句话）
 *
 * @typedef {Object} RunEvent
 * @property {string} type        'plan'|'subtask:start'|'side:done'|'judge'|'merge'|'final'|'error'|'log'|'lane:availability'
 * @property {number} at         epoch ms
 * @property {Object} data
 *
 * @typedef {Object} RunResult
 * @property {string} runId
 * @property {number} startedAt
 * @property {number} finishedAt
 * @property {string} task
 * @property {Plan} plan
 * @property {Object<string, SideResult[]>} results   按 subtaskId 分组的两侧原始结果
 * @property {Object<string, Judgment[]>} judgments
 * @property {Object<string, MergeResult>} merges
 * @property {string} finalMarkdown
 * @property {string} reportMarkdown
 * @property {Object} stats      { durationMs, laneCalls, tokens, winners, subtasks }
 * @property {string[]} warnings
 */

export const SIDES = ['dsh', 'kimi']

export const TASK_KINDS = [
  'analysis', 'coding', 'review', 'writing', 'long_context',
  'translation', 'ideation', 'factcheck', 'other',
]

export const KIND_LABELS = {
  analysis: '分析',
  coding: '编码',
  review: '审查',
  writing: '写作',
  long_context: '长文通读',
  translation: '翻译',
  ideation: '创意',
  factcheck: '事实核查',
  other: '通用',
}

/** 生成短 id（允许随机）。 */
export function uid(prefix = '') {
  const t = Date.now().toString(36)
  const r = Math.random().toString(36).slice(2, 7)
  return prefix + t + r
}

/** 数值夹取：非法值回落到 fallback。 */
export function clamp(value, low, high, fallback) {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback
  if (typeof n !== 'number' || !Number.isFinite(n)) return fallback
  return Math.min(high, Math.max(low, n))
}

/** 保留尾部 n 个字符，超长时加省略号。 */
export function tail(text, n) {
  const s = String(text ?? '')
  if (s.length <= n) return s
  return '…' + s.slice(-n)
}

/** 按码点计字数（中文友好）。 */
export function charCount(text) {
  return Array.from(String(text ?? '')).length
}

/** 取正文字符数（去空白）。 */
export function bodyChars(text) {
  return String(text ?? '').replace(/\s+/g, '').length
}
