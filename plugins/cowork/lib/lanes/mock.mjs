/**
 * cowork/lib/lanes/mock.mjs — 离线演示车道
 * 目标：无网络、无 API Key 时也能产出可读的中文 Markdown，保证 demo 全流程跑通。
 * 约定：同一输入必然产出同一文本（不使用 Math.random），便于测试断言与复现；
 *       Kimi 侧偏叙述且篇幅更长，DSH 侧偏工程化且更紧凑。
 */

import { charCount } from '../types.mjs'

const MIN_CHARS = 300
const MAX_CHARS = 900
const FENCE = String.fromCharCode(96, 96, 96)
const STYLE_ENGINEERING = 'engineering'
const STYLE_NARRATIVE = 'narrative'

/** 工程化风格：分点、代码块、验收标准。 */
const ENG_POINTS = [
  '先把输入与输出写清楚：明确本步依赖的上游数据、输出字段与格式，避免下游二次返工。',
  '把复杂逻辑拆成可单测的纯函数，编排层只负责串联，方便后续替换实现。',
  '所有外部依赖都加超时与降级分支，单点失败只影响当前步骤，不扩散到全流程。',
  '用固定小样例自测边界：空输入、超长输入、非法字符，各跑一遍再交付。',
  '对外契约先定字段再写代码，字段缺失时给出默认值，而不是让调用方猜。',
  '日志与错误统一出口，文案用简体中文，方便非开发同学也能看懂。',
]

const ENG_DETAILS = [
  '接口边界：输入做一次归一化，输出保持结构稳定，字段缺失时回落到默认值。',
  '错误处理：一律以数据形式返回 { ok:false, error }，由上层决定是否重试。',
  '可观测性：耗时与 token 统计随结果回传，便于后续做性价比评估。',
  '依赖方向：核心模块不反向依赖界面层，保证可以单独跑测试。',
  '幂等性：同一输入重复执行结果一致，方便做离线回归。',
]

const ENG_RISKS = [
  '若上游数据格式不稳定，先落一层归一化，再进入核心逻辑。',
  '若两侧产出冲突，保留结构化对比表，并把取舍理由写进说明。',
  '若执行环境缺少依赖，提供离线兜底路径，保证 demo 可跑通。',
  '若任务范围膨胀，先锁定最小可交付版本，再逐步补充。',
]

const ENG_ACCEPTANCE = [
  '主流程可离线跑通，单侧失败不影响另一侧与最终结果。',
  '产出为简体中文 Markdown，结构完整、可以直接评审。',
  '关键路径有单测覆盖，边界条件有兜底。',
  '错误信息可读，不含密钥等敏感内容。',
]

/** 叙述风格：背景、脉络、中文润色段落、更长。 */
const NAR_BACKGROUND = [
  '这类任务的价值不在一次成稿，而在于把背景、约束与目标之间的张力讲明白，读者才知道结论从何而来。',
  '先不急着给结论，先把材料摊开来看：哪些是事实，哪些是判断，哪些还需要补证据。',
  '多数时候，难点并不在写，而在取舍——同样的事实可以有完全不同的叙述顺序。',
  '对中文读者来说，节奏比信息密度更重要；句子短一点，脉络反而更清楚。',
]

const NAR_PARAGRAPHS = [
  '从整体看，这个问题可以分成三层：第一层是事实与约束，第二层是可选方案，第三层是取舍后的结论。把三层分开写，读者就不会在中途迷失方向。',
  '沿着这条线索往下走，会发现真正决定成败的往往不是某个技巧，而是前后文是否自洽：前一段提出的问题，后一段要能接得住。',
  '如果换一个角度看，这件事更像一次编辑而非创作：素材已经在那里，需要的是排序、删减，以及一句能收住全篇的收尾。',
  '当然，叙述也不能一味铺陈。每个段落最好只承担一个任务，段末留一句小结，读者才有继续往下读的支点。',
  '把读者想象成一个愿意配合、但时间有限的同事：你替他省下的每一次回想，都会变成他对这篇文章的耐心。',
]

const NAR_EXTRAS = [
  '再往下想一层，真正需要读者记住的往往只有一两个判断，其余段落都是在为这两个判断搭台阶，台阶稳了，结论才站得住。',
  '表达上的克制同样重要：能用一个例子说明的，就不必铺三段道理；例子具体了，抽象概念自己会浮出来。',
  '如果材料之间存在冲突，不妨把冲突摆到台面上，标明各自依据，再给出倾向性判断，这比强行抹平更有说服力。',
  '节奏上可以留一点空白：在一段密集论述之后，用一句短句收束，读者会获得一次呼吸，也更容易记住落点。',
  '需要提醒的是，结构清晰不等于面面俱到；把与主题无关的枝节果断剪掉，留下来的内容才有机会被读完。',
  '最后回看开头提出的问题，如果结尾能给出正面回应，整篇文字就形成了闭环，读者也会更愿意相信前面的铺陈。',
]

const NAR_QUOTES = [
  '好的协同不是把两份答案简单叠加，而是让各自擅长的部分各自发光。',
  '先把话说清楚，再谈说得好听；次序反了，读者会替我们感到疲惫。',
  '判断力体现在删掉什么，而不是加上什么。',
  '一篇文字的自洽，来自于它敢对自己提出的问题作出回答。',
]

const NAR_POLISH = [
  '把术语第一次出现时的解释补上，后面再提就可以直接用了；长句拆成两短句，语气会更稳。',
  '少用「非常」「十分」这类副词，把力气留给动词；能用具体名词的地方，就不用抽象名词。',
  '段与段之间加一句过渡，读者就不会觉得思路是跳着走的；结尾回扣开头，结构就闭合了。',
  '同一段里只保留一个主句，其余内容降为从句或并列句，阅读负担会明显下降。',
]

const NAR_SUMMARY = [
  '先把事实与判断分开，再把取舍写清楚，最后给一句可执行的下一步。',
  '用背景铺路、用脉络收束、用一句总结让读者记住落点。',
  '不追求面面俱到，而是让每一段都回答一个明确的问题。',
  '让结构承担一部分表达任务，文字本身就不必那么用力。',
]

const FILLERS = [
  '以上判断基于当前可见信息，若后续补充材料，结论需要同步复核。',
  '为保证可复现，这里刻意把步骤写成固定顺序，便于逐条对照检查。',
  '如果时间有限，优先完成主路径，再补充边界与异常分支。',
]

/** 内部：稳定字符串哈希（FNV-1a 变体），保证同一输入同一结果。 */
function hashText(text) {
  let hash = 2166136261
  const source = String(text == null ? '' : text)
  for (let i = 0; i < source.length; i += 1) {
    hash ^= source.charCodeAt(i)
    hash = Math.imul(hash, 16777619) >>> 0
  }
  return hash >>> 0
}

/** 内部：按种子选一个元素。 */
function pickOne(list, seed) {
  if (!Array.isArray(list) || list.length === 0) return ''
  return list[hashText(seed) % list.length]
}

/** 内部：按种子选 count 个互不重复的元素。 */
function pickMany(list, seed, count) {
  const out = []
  if (!Array.isArray(list) || list.length === 0) return out
  const used = {}
  const target = Math.min(count, list.length)
  for (let i = 0; i < target; i += 1) {
    let index = hashText(seed + '#i' + i) % list.length
    let guard = 0
    while (used[index]) {
      index = (index + 1) % list.length
      guard += 1
      if (guard > list.length) break
    }
    used[index] = true
    out.push(list[index])
  }
  return out
}

/** 内部：把多行文本压成一行（去空行、句间留空格）。 */
function collapseWhitespace(text) {
  return String(text == null ? '' : text)
    .split('\n')
    .map(function (line) { return line.trim() })
    .filter(function (line) { return line.length > 0 })
    .join(' ')
}

/** 内部：取前 limit 个码点。 */
function firstChars(text, limit) {
  const chars = Array.from(String(text == null ? '' : text))
  if (chars.length <= limit) return chars.join('')
  return chars.slice(0, limit).join('')
}

/** 内部：去掉标签后的冒号前缀。 */
function stripLabelPrefix(text) {
  let out = String(text == null ? '' : text).trim()
  if (out.charAt(0) === ':' || out.charAt(0) === '：') out = out.slice(1).trim()
  return out
}

/** 内部：清理提取到的标题（去掉「第 1/8 步：」「（类型：…）」等前缀后缀）。 */
function cleanupTitle(text) {
  let out = String(text == null ? '' : text).trim()
  if (out.indexOf('第 ') === 0) {
    const stepIndex = out.indexOf('步：')
    if (stepIndex > 0) out = out.slice(stepIndex + 2).trim()
  }
  const typeIndex = out.indexOf('（类型：')
  if (typeIndex > 0) out = out.slice(0, typeIndex).trim()
  return out
}

/** 内部：从 prompt 中提取【标签】内容（支持标签独占一行、内容在下一行的情况）。 */
function extractTagged(prompt, keys, maxChars) {
  const lines = String(prompt == null ? '' : prompt).split('\n')
  for (const key of keys) {
    const bracket = '【' + key + '】'
    for (let i = 0; i < lines.length; i += 1) {
      const index = lines[i].indexOf(bracket)
      if (index < 0) continue
      let rest = stripLabelPrefix(lines[i].slice(index + bracket.length))
      if (!rest) {
        const collected = []
        for (let j = i + 1; j < lines.length; j += 1) {
          const candidate = lines[j].trim()
          if (!candidate) {
            if (collected.length) break
            continue
          }
          if (candidate.charAt(0) === '【') break
          collected.push(candidate)
          if (collected.join(' ').length >= 120) break
        }
        rest = collected.join(' ').trim()
      }
      rest = cleanupTitle(rest)
      if (rest) return maxChars ? firstChars(rest, maxChars) : rest
    }
  }
  for (const key of keys) {
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed.indexOf(key) !== 0) continue
      let rest = trimmed.slice(key.length).trim()
      if (rest.charAt(0) !== ':' && rest.charAt(0) !== '：') continue
      rest = stripLabelPrefix(rest)
      if (rest) return maxChars ? firstChars(cleanupTitle(rest), maxChars) : cleanupTitle(rest)
    }
  }
  return ''
}

/** 内部：从 prompt 里识别总任务与当前步骤标题。 */
function detectTitles(prompt) {
  const text = String(prompt == null ? '' : prompt)
  const flat = collapseWhitespace(text)
  const fallback = firstChars(flat, 80) || '未命名任务'
  const task = extractTagged(text, ['总任务', '原始任务', '任务描述', '任务'], 120) || fallback
  const goal = extractTagged(text, ['本步目标', '本步任务', '子任务目标', '子任务标题', '目标', '标题', '子任务'], 80) || task
  return { taskTitle: task, goalTitle: goal }
}

/** 内部：按侧选择文风（dsh 偏工程化，kimi 偏叙述）。 */
function styleOf(def) {
  const id = String(def && def.id ? def.id : '').toLowerCase()
  const persona = String(def && def.persona ? def.persona : '').toLowerCase()
  if (id.indexOf('dsh') >= 0) return STYLE_ENGINEERING
  if (id.indexOf('kimi') >= 0) return STYLE_NARRATIVE
  if (persona.indexOf('kimi') >= 0) return STYLE_NARRATIVE
  if (persona.indexOf('写作') >= 0 || persona.indexOf('润色') >= 0 || persona.indexOf('中文') >= 0) return STYLE_NARRATIVE
  return STYLE_ENGINEERING
}

/** 内部：工程化风格正文。 */
function buildEngineering(ctx) {
  const seed = ctx.seed
  const lines = []
  const points = pickMany(ENG_POINTS, seed + '#points', 3)
  const details = pickMany(ENG_DETAILS, seed + '#details', 4)
  const risks = pickMany(ENG_RISKS, seed + '#risks', 2)
  lines.push('### ' + ctx.goalTitle)
  lines.push('')
  lines.push('> 车道：' + ctx.label + '（离线演示模型）｜总任务：' + ctx.taskTitle)
  lines.push('')
  lines.push('**一、目标拆解**')
  lines.push('')
  lines.push('围绕「' + ctx.taskTitle + '」，本步聚焦「' + ctx.goalTitle + '」，目标是产出可直接进入评审的工程化方案。')
  lines.push('')
  for (let i = 0; i < points.length; i += 1) lines.push((i + 1) + '. ' + points[i])
  lines.push('')
  lines.push('**二、实现要点**')
  lines.push('')
  for (const item of details) lines.push('- ' + item)
  lines.push('')
  lines.push('**三、关键代码骨架**')
  lines.push('')
  lines.push(FENCE + 'js')
  lines.push('// ' + ctx.goalTitle)
  lines.push('export async function runStep(input) {')
  lines.push('  // 1. 校验入参，失败时返回可读错误而不是抛出')
  lines.push('  // 2. 核心逻辑拆成纯函数，便于单测与替换')
  lines.push('  // 3. 输出结构化结果，交由上层仲裁与融合')
  lines.push('  return { ok: true, data: input }')
  lines.push('}')
  lines.push(FENCE)
  lines.push('')
  lines.push('**四、验收标准**')
  lines.push('')
  for (const item of pickMany(ENG_ACCEPTANCE, seed + '#accept', 3)) lines.push('- [ ] ' + item)
  lines.push('')
  lines.push('**五、风险与对策**')
  lines.push('')
  for (const item of risks) lines.push('- ' + item)
  return lines.join('\n')
}

/**
 * 叙述风格正文。
 * @param {Object} ctx 上下文
 * @param {number} [targetChars] 期望达到的字符数（用于保证 Kimi 侧篇幅更长）
 */
function buildNarrative(ctx, targetChars) {
  const seed = ctx.seed
  const lines = []
  const target = Number.isFinite(targetChars) && targetChars > 0 ? targetChars : 0
  const paragraphs = pickMany(NAR_PARAGRAPHS, seed + '#paras', 3)
  const polishes = pickMany(NAR_POLISH, seed + '#polish', 2)
  lines.push('## ' + ctx.goalTitle)
  lines.push('')
  lines.push('> Kimi 视角：先把背景与脉络铺开，再把结论收拢成可用的文字。')
  lines.push('')
  lines.push('### 背景')
  lines.push('')
  lines.push('围绕「' + ctx.taskTitle + '」，' + pickOne(NAR_BACKGROUND, seed + '#bg'))
  lines.push('')
  lines.push('### 脉络梳理')
  lines.push('')
  for (const paragraph of paragraphs) {
    lines.push('')
    lines.push(paragraph)
  }
  lines.push('')
  lines.push('> ' + pickOne(NAR_QUOTES, seed + '#quote'))
  lines.push('')
  lines.push('### 中文表达润色')
  lines.push('')
  lines.push('落到「' + ctx.goalTitle + '」这一层，表达上刻意把长句拆开、把术语放回上下文里解释：' + polishes[0])
  if (polishes[1]) {
    lines.push('')
    lines.push(polishes[1])
  }
  const extraPool = pickMany(NAR_EXTRAS, seed + '#extras', NAR_EXTRAS.length)
  let extraIndex = 0
  while (target > 0 && charCount(lines.join('\n')) < target && extraIndex < extraPool.length) {
    if (extraIndex === 0) {
      lines.push('')
      lines.push('### 再补一层')
    }
    lines.push('')
    lines.push(extraPool[extraIndex])
    extraIndex += 1
  }
  lines.push('')
  lines.push('### 小结')
  lines.push('')
  lines.push('总的来说，本步的落点是：' + pickOne(NAR_SUMMARY, seed + '#summary') + '据此可以继续推进，把「' + ctx.goalTitle + '」的结论交给下一环节。')
  return lines.join('\n')
}

/** 内部：把正文长度收敛到 300~900 字。 */
function ensureLength(text, ctx) {
  let out = text
  let guard = 0
  while (charCount(out) < MIN_CHARS && guard < 8) {
    out = out + '\n\n' + pickOne(FILLERS, ctx.seed + '#fill' + guard)
    guard += 1
  }
  if (charCount(out) > MAX_CHARS) {
    const lines = out.split('\n')
    while (lines.length > 1 && charCount(lines.join('\n')) > MAX_CHARS) lines.pop()
    while (lines.length > 1) {
      const last = lines[lines.length - 1].trim()
      if (!last || last.charAt(0) === '#' || (last.charAt(0) === '*' && last.length < 20)) lines.pop()
      else break
    }
    out = lines.join('\n').trim()
    if (charCount(out) > MAX_CHARS) out = Array.from(out).slice(0, MAX_CHARS).join('').trim()
  }
  return out
}

/**
 * 创建离线演示车道。
 * @param {{id?:string,label?:string,model?:string,persona?:string}} def
 * @param {Object} [opts]
 * @returns {Object} Lane
 */
export function createMockLane(def, opts) {
  const definition = def || {}
  const style = styleOf(definition)
  const id = String(definition.id || 'mock')
  const label = String(definition.label || (style === STYLE_NARRATIVE ? 'Kimi' : 'DSH'))
  const model = String(definition.model || 'mock-model')

  /** 离线演示模型永远可用：不联网、不需要 Key。 */
  async function available() {
    return { ok: true, detail: '离线演示模型（不联网）', model: model }
  }

  /** 生成确定性中文 Markdown 产出。 */
  async function complete(request) {
    const req = request || {}
    const prompt = String(req.prompt == null ? '' : req.prompt)
    const system = typeof req.system === 'string' ? req.system : ''
    const titles = detectTitles(prompt)
    const seed = hashText(id + '|' + system + '|' + prompt)
    const ctx = { seed: seed, taskTitle: titles.taskTitle, goalTitle: titles.goalTitle, label: label }
    let text = ''
    if (style === STYLE_NARRATIVE) {
      // 以工程化版本的篇幅作为参照，保证叙述侧的产出更长（更接近真实写作模型的风格）
      const referenceText = ensureLength(buildEngineering(Object.assign({}, ctx, { label: 'DSH' })), ctx)
      const targetChars = Math.min(MAX_CHARS, charCount(referenceText) + 40)
      text = buildNarrative(ctx, targetChars)
    } else {
      text = buildEngineering(ctx)
    }
    text = ensureLength(text, ctx)
    const chars = charCount(text)
    const promptChars = charCount(system) + charCount(prompt)
    const usage = {
      promptTokens: Math.max(1, Math.round(promptChars / 1.6)),
      completionTokens: Math.max(1, Math.round(chars / 1.6)),
      totalTokens: 0,
    }
    usage.totalTokens = usage.promptTokens + usage.completionTokens
    return {
      text: text,
      usage: usage,
      model: model,
      latencyMs: 120 + Math.round(chars / 3),
    }
  }

  return {
    id: id,
    label: label,
    kind: 'mock',
    model: model,
    available: available,
    complete: complete,
  }
}
