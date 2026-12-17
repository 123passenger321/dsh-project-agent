/**
 * dsh-ouroboros-skill —— 把 Ouroboros 注册成 DSH 技能。
 *
 * 只做一件事：ctx.skills.register(...)，于是它出现在输入框斜杠菜单的「技能」区，
 * 中文描述、用户和模型都可调用。真正的 Ouroboros 执行交给已安装的 dsh-ouroboros
 * MCP 工具（mcp__ouroboros__*）或本机 ouroboros.exe。
 */
export const name = 'dsh-ouroboros-skill'
export const inject = ['skills']

const CONTENT = `# Ouroboros（规格优先工作流）

Ouroboros 可直接使用：CLI 为 PATH 中的 ouroboros（也可用环境变量 OUROBOROS_EXE 指定可执行文件；以下按 0.65.7 说明），
LLM 后端默认为本地 Ollama 的 OpenAI 兼容接口（例如 qwen2.5:1.5b），
DSH 里已挂载 mcp__ouroboros__* 工具。

## 什么时候用

- 目标模糊、没有验收标准 → 先 mcp__ouroboros__ouroboros_interview（一次一个问题，追问到清楚）。
- 跨多个文件、换框架/语言/存储/API 的高风险改造 → mcp__ouroboros__ouroboros_start_auto（后台跑，用 job_status / job_wait / job_result 跟踪）。
- 目标、约束、验收标准都已谈清楚 → mcp__ouroboros__ouroboros_generate_seed（可传 session_context 跳过采访）。
- 已有 Seed 文件 → mcp__ouroboros__ouroboros_start_execute_seed（seed_path 指向 .yaml）。
- 要验证完成度 → ouroboros_start_evaluate；反复修不好/两难选择 → ouroboros_lateral_think。

## 最小用法（DSH 内）

1. ouroboros_start_auto { goal: "<目标>", cwd: "<项目目录>", skip_run: true, max_interview_rounds: 2 }
2. 轮询 ouroboros_job_wait / ouroboros_job_status；结束后用 ouroboros_job_result 拿 Seed 路径。
3. Seed 默认写到 ~/.ouroboros/seeds/*.yaml，可用 ouroboros_start_execute_seed 执行。

## CLI 兜底

- 只出规格：ouroboros auto "<目标>" --skip-run --runtime host
- 出规格并执行：ouroboros auto "<目标>" --runtime host
- 配置：~/.ouroboros/config.yaml（llm.backend=litellm，models.default=openai/qwen2.5:1.5b）
- 质量不够时把 models.default 换成 openai/deepseek-r1:8b（Ollama 已有），或接真实 API Key。

## 注意

- 本地 1.5B 模型的采访质量一般，Seed 里的 open_questions 可能偏笼统；重要任务先换 8B 或 API Key。
- --runtime host 表示执行阶段交给宿主（DSH）分派；纯 CLI 下通常只生成 Seed，不会自己写代码。
- Ouroboros 是「先定验收标准再动手」，不要拿它处理一句话就能改完的小任务。
`

export function apply(ctx) {
  ctx.effect(
    () =>
      ctx.skills.register({
        name: 'ouroboros',
        description: '用 Ouroboros 规格优先流程（采访→Seed 验收标准→执行/评估）把模糊需求变成可验证任务，并调用本机 Ouroboros（MCP/CLI）。',
        whenToUse: '当用户说“用 Ouroboros / ooo / 出规格 / 写 Seed / 执行 Seed”，或要把一个模糊目标变成带验收标准的可执行任务时。',
        content: CONTENT,
        source: 'custom',
        invocation: { modelInvocable: true, userInvocable: true },
      }),
    'dsh-ouroboros-skill: register',
  )
}
