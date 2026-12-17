// @local/dsh-capability-guard — 能力优先闸门
// 解决的问题：DSH 一开始会用已装插件/skill，长会话后段退回裸手写（shell/python 重做已有能力）。
// 做法：常驻系统提示段（纪律 + 精简地图）+ capability-map 技能（完整地图）+ capability_list 工具 + /cap 指令。
// 零第三方依赖，只用 Node 内置模块。

import { randomUUID } from 'node:crypto'

export const name = 'dsh-capability-guard'
export const inject = ['systemPrompt']

const VERSION = '0.1.0'
const DEFAULT_ORDER = 41
const SECTION_NAME = 'capability-guard'

const DEFAULTS = { enabled: true, includeInPrompt: true, promptOrder: DEFAULT_ORDER }

export function normalizeConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  const order = Number(c.promptOrder)
  return {
    enabled: c.enabled !== false,
    includeInPrompt: c.includeInPrompt !== false,
    promptOrder: Number.isFinite(order) && order > 0 ? order : DEFAULT_ORDER,
  }
}

// —— 完整能力地图（技能 capability-map 的正文，也由 capability_list 返回）——
export const MAP_TEXT = [
  '# 本机能力地图（DSH）',
  '',
  '原则：能用现成能力的一步，不要用 shell/python 手写重做；先匹配、再用、用完说明。',
  '',
  '## 技能（用 skill 工具加载全文后再执行）',
  '- dsh-ladder：查本机历史会话、以前怎么做的、跨会话搜索 → 开工对齐、避免重复劳动。',
  '- office / office-docx / office-xlsx / office-pptx：创建、读取、编辑、校验 Office 文档、表格、幻灯片、PDF。',
  '- ouroboros：目标模糊、要验收标准、跨多文件高风险改造 → 采访→Seed→执行/评估（配 ouroboros_* 工具）。',
  '- qwen-client：千问桌面端参与（第二意见、文献调研、跨模型审查、中文长文）。',
  '- diagnose-windows-sandbox-acl：Windows 上 DSH 沙箱访问被拒、工作区写入/列目录失败时先跑它。',
  '',
  '## 插件工具（直接调用）',
  '- github_ensure / github_skill_search：缺能力时先搜 GitHub 现成方案并直下，不要凭空造。',
  '- github_download / github_list_files / github_resolve：取仓库、目录、单文件、release。',
  '- github_install：把本地 bundle 或 npm 插件装进当前 profile（会改 profile，需确认）。',
  '- plugin_scout_find / plugin_scout_inspect / plugin_scout_install：插件市场候选评估与安装。',
  '- notebook_add / notebook_ask / notebook_reflect / notebook_list：长期规则与偏好。阻塞本轮的待拍板问题用 ask_user_question 弹问话框；notebook_ask 只记不阻塞、需跨会话长期留存的事项。',
  '- insight_doubt / insight_learn / insight_watch / insight_status：疑点、风险、学习卡片、联网关注。',
  '- bugfix_clarify_check / bugfix_guard_status 与 /selfcheck、/clarify：缺陷修复先自查、信息不足先反问。',
  '- resume_guard_status：任务被中断后续跑前查断点。',
  '- agent_teams_* / subagent / subagent_fork：多角色并行、独立审查、互不依赖的子任务。',
  '- wincu 的 windows_computer_use_*：桌面应用、浏览器页面、Excel/Office GUI 操作。',
  '- promptbridge_*：把任务发给桌面 AI 应用并取回答复。',
  '- optimize_prompt：把粗糙请求改写成可执行提示词。',
  '- load_workspace_dependencies：取本机 Python/Node 路径与内置库，别猜解释器。',
  '- all_mcp_resources / read_mcp_resource：ouroboros、wincu 之外的 MCP 资源。',
  '',
  '## 判断规则',
  '1. 任务与某个 skill 描述相符 → 第一步加载它，不要只看摘要就动手。',
  '2. 用户点名 skill / 插件 / 指令 → 必须用。',
  '3. 需要真实产物、真实数字、真实命令输出 → 先跑命令取证，不凭印象。',
  '4. 连续 2 次失败或切换方向 → 复检一遍地图，别在旧路径上硬撑。',
  '5. 能力明显适用却没用 → 回复里写一句原因，不许静默跳过。',
].join('\n')

// —— 常驻系统提示（短、命令式；完整地图在技能里）——
export const PROMPT_TEXT = [
  '【能力优先闸门（dsh-capability-guard，默认开启）】',
  '本机已装 45 个插件和 10 个技能。默认路线是「先复用已有能力，再手写」：能用现成的一步，不要用 shell/python 重做。',
  '1) 开工第一轮先做能力匹配：任务命中某个 skill 就先调 skill 读全文，命中某个插件工具就直接用；用户点名的一律必须用。',
  '2) 长会话防退化：每完成一个子任务、连续 2 次失败、或切换方向时，重新过一遍能力地图——会话后半段最容易退回裸手写。',
  '3) 用了要说：明显适用的能力没用，在回复里写一句原因；不许静默跳过。',
  '4) 不够用先找再造：github_skill_search / plugin_scout_find 找现成方案，找不到再自研。',
  '5) 完整地图：加载技能 capability-map，或调工具 capability_list；用户输入 /cap 可强制做一次能力匹配。',
  '能力地图摘要：',
  '- 历史会话/以前做法 → skill dsh-ladder',
  '- Office 文档/表格/PPT/PDF → skill office / office-docx / office-xlsx / office-pptx',
  '- 模糊需求、要验收标准 → skill ouroboros + ouroboros_* 工具',
  '- 千问桌面端 → skill qwen-client；Windows 沙箱被拒 → skill diagnose-windows-sandbox-acl',
  '- GitHub 下载/安装/搜现成 → github_ensure / github_download / github_install / github_skill_search',
  '- 桌面与浏览器操作 → wincu 的 windows_computer_use_*；桌面 AI 转达 → promptbridge_*',
  '- 长期规则与偏好 → notebook_add / notebook_reflect；开工前有实质歧义 → ask_user_question 问话框（notebook_ask 仅限非阻塞长期决策）',
  '- 疑点/风险/学习卡片 → insight_doubt / insight_learn / insight_watch',
  '- 缺陷修复 → bugfix_clarify_check 与 /selfcheck；中断续跑 → resume_guard_status',
  '- 多角色并行与独立审查 → agent_teams_* / subagent',
  '- 插件候选评估 → plugin_scout_find / plugin_scout_inspect',
].join('\n')

export function buildUserMessage(text) {
  return { id: randomUUID(), role: 'user', content: [{ type: 'text', text: String(text || '') }], source: { kind: 'user' } }
}

export const CAP_DEMAND = [
  '【能力匹配】先对照技能 capability-map（或工具 capability_list）过一遍本任务，',
  '列出 3-8 条可用能力：能力名 → 本任务里具体用在哪一步 → 是否已用。',
  '已用过的标「已用」，不要重复执行；匹配到没用的立刻补上。',
  '然后继续本任务，不要只输出匹配清单就停。',
].join('')

export function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig)
  if (!cfg.enabled) return

  if (cfg.includeInPrompt) {
    try {
      ctx.effect(() => ctx.systemPrompt.section({ name: SECTION_NAME, order: cfg.promptOrder, text: PROMPT_TEXT }))
    } catch { /* 系统提示不可用不能让插件挂掉 */ }
  }

  ctx.inject(['skills'], (scope) => {
    try {
      scope.effect(() => scope.skills.register({
        name: 'capability-map',
        description: '本机已装 skill 与插件的完整能力地图：按场景查该用哪个工具，避免手写重复实现。',
        whenToUse: '开工做能力匹配、长任务阶段复检、或想找现成能力替代手写时加载。',
        content: MAP_TEXT,
        source: 'custom',
        invocation: { modelInvocable: true, userInvocable: true },
      }))
    } catch { /* 技能注册失败不影响提示段 */ }
  })

  ctx.inject(['commands'], (scope) => {
    try {
      scope.effect(() => scope.commands.register({
        name: 'cap',
        description: '能力匹配：让当前会话对照能力地图做一次匹配，列出可用能力并继续执行。',
        input: { hint: '可选：本轮想额外考虑的方向' },
        handler: (invocation) => {
          try {
            const agent = invocation && invocation.agent
            if (!agent || typeof agent.followup !== 'function') return { kind: 'error', text: '当前会话不支持追加消息。' }
            const extra = String((invocation && invocation.rawInput) || '').trim()
            agent.followup(buildUserMessage(CAP_DEMAND + (extra ? ('\n补充方向：' + extra) : '')))
            return { kind: 'ok', text: '已发起能力匹配。' }
          } catch (error) {
            return { kind: 'error', text: '能力匹配失败：' + (error && error.message ? error.message : String(error)) }
          }
        },
      }))
    } catch { /* 命令注册失败不影响提示段 */ }
  })

  ctx.inject(['tools'], (scope) => {
    try {
      scope.effect(() => scope.tools.register({
        name: 'capability_list',
        description: 'Return the full local capability map (installed skills and plugin tools with when-to-use rules), so you can match the current task without relying on memory.',
        parameters: {},
        timeoutMs: 10000,
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, value) => [{ type: 'text', text: (value && typeof value.text === 'string') ? value.text : JSON.stringify(value, null, 2) }],
        },
        async execute() {
          return { text: MAP_TEXT, version: VERSION, promptOrder: cfg.promptOrder }
        },
      }))
    } catch { /* 工具注册失败不影响提示段 */ }
  })
}
