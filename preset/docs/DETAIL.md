# 项目总管与代码评审（Project Lead & Code Review）

`@local/dsh-project-agent` 是一个配置型 agent preset bundle：安装后在模式选择器里多出「项目总管」（id `project`）与「代码评审」（id `review`）两个模式。两者以内置创造模式（cordis）预设的工具面为基线：项目总管把“先匹配能力、复杂任务组队、高效执行、真实核验、带证据交付”写成工作协议；代码评审把“先定范围与取证、按严重度输出带证据的 findings、复用防幻觉纪律”写成工作协议。

## 功能

- **项目总管人格（persona）**：`config.plugins` 里的 `persona` 前缀是一份中文工作协议，覆盖开工澄清、能力匹配、组队与写作用域、高效执行、独立审查、真实性核验、token 节制、交付与交接。
- **代码评审人格（review persona）**：默认只读评审，确认审查对象后读 diff、上下文与测试，按 blocker/high/medium/low 报告带 `path:line` 与命令证据的 findings，并给出明确结论；用户要求修复时才做最小改动并复跑测试。
- **project-lead 技能**：随包分发 `skills/project-lead/SKILL.md`，包含开工清单、团队清单、核验清单、交付与交接清单。
- **code-review 技能**：随包分发 `skills/code-review/SKILL.md`，包含评审范围、检查维度、严重度定义、证据要求、输出模板与常用命令示例。
- **anti-hallucination 技能**：随包分发 `skills/anti-hallucination/SKILL.md`，规定证据账本与三栏交付、不确定时先自查再提问、工作区知识包优先、长任务防漂移与能力边界；配套插件可对事实类任务降温并可选消费 logprobs，仓库 `tools/lora/` 提供本地 LoRA 演示与选择性评测工具。preset 的 `skill-filesystem` 会把本包的 `skills/` 追加到技能目录中（与内置 dsh-doc 等技能并存）。
- **完整的创造模式工具面**：从内置创造模式（cordis）预设复制全部插件行（bash/pwsh 平台互斥、文件、搜索、后台任务、定时、技能、goal、planning、compaction、subagent、ask-user、todo、web、tool-cordis 运行时检查、present、插件管理、插件市场等），不改行为。
- **可选的 cowork 工具行**：`cowork-tools` 行指向 `@local/cowork`，仅当当前 profile 能解析到该包时启用；未安装时该行被禁用，其余功能不受影响。

## 安装与启用

1. 确认当前 profile 已安装 `@deepseek-ai/dsh-agent-preset` 及内置创造模式（cordis）预设依赖的插件（官方桌面版自带）。可选：已安装并启用 `@local/cowork`。
2. 用插件管理器安装本地 bundle（`plugin_manager` 的 `install_bundle`，目标指向本目录 `preset/`），或在 Plugins 页面安装本目录。
3. 安装后在新建会话的模式选择器里选择「项目总管」（preset id `project`，order 6）或「代码评审」（preset id `review`，order 7）。若还要在评审页自动切换为代码评审，再安装仓库的 `plugins/review-auto` bundle。
4. 已有会话继续使用启动时的插件版本，改动后请新建会话验证。

不需要修改任何本机路径：技能目录通过 `package.json` 解析；cowork 配置使用相对值（`outputDir: .cowork`、`baseConfig: cowork.mode.json`）。

## 包内文件

| 文件 | 说明 |
|---|---|
| `package.json` | 包清单；声明 `dsh.bundle.patch` 与 exports（locale、icon、package.json） |
| `cordis.patch.yml` | `insert` 两条声明：`preset-project` 与 `preset-review`（均为 `@deepseek-ai/dsh-agent-preset`） |
| `persona.md` | 项目总管人格文本（与 `cordis.patch.yml` 的 `persona.prefix` 相同，便于审阅） |
| `review-persona.md` | 代码评审人格文本（同上） |
| `skills/project-lead/SKILL.md` | 四张清单技能 |
| `skills/code-review/SKILL.md` | 代码评审清单技能 |
| `skills/dsh-sync/SKILL.md` | DSH 升级后同步本仓库（调用 `tools/dsh-sync.mjs`，需完整仓库） |
| `skills/anti-hallucination/SKILL.md` | 防幻觉纪律；配套 `tools/workspace-knowledge.mjs` 与 `plugins/anti-hallucination` |
| `locale/zh.json`、`locale/en.json` | 插件管理器的标题、描述、详情文档路径 |
| `docs/DETAIL.md` | 本说明 |
| `icon.svg` | 原创图标（≤256 KB） |
| `README.md` | 简短说明 |

## 可选配套：@local/cowork

`cordis.patch.yml` 中 `cowork-tools` 行的 `disabled` 是一个 `!!js` 表达式：尝试从当前 profile 的 `baseUrl` 解析 `@local/cowork`，解析成功则启用（提供 `cowork_*` 工具），抛错则禁用。

- 本包不包含也不安装 `@local/cowork`；没有它时 preset 仍可正常使用，只是没有 `cowork_*` 工具。
- 已装 cowork 的用户无需任何本机路径配置；`outputDir: '.cowork'`、`defaultMode: 'auto'`、`baseConfig: 'cowork.mode.json'` 与 cowork 自带的 preset-cowork 一致。
- 若 cowork 的版本或 Config 变化导致无法激活，`cowork-tools` 行会报错或停用，不影响其它插件行。

## 限制

- 本包是配置型 bundle：没有运行时 `index.js`，不注册新工具、服务或 UI；能力取决于 DSH 安装中存在的内置插件名。如果 DSH 版本重命名或移除了某个内置插件，对应行会激活失败，需要按新版本调整 `cordis.patch.yml`。
- 依赖 `!!js` 的 `baseUrl` 解析（技能目录与 cowork 探测），要求 Loader 在评估表达式时提供 `baseUrl`；旧版 DSH 可能不兼容。
- 不自动安装 `@local/cowork`，也不修改 profile；安装与启用需由用户或负责人执行。
- 未内置 MCP、浏览器等额外工具；需要时自行安装对应插件。
- 本包构建时只做了静态校验（YAML/JSON 可解析、无本机私有路径）；在目标机器上的实际激活与界面显示需安装后验证。

## 自动化工作台技能

`skills/automation-workbench/SKILL.md` 配套仓库 `plugins/` 下的自写 DSH 插件套件（笔记本、插话、疑点雷达、能力闸门、断点守护、卡死自愈、契约守卫、会话体检、上下文打包、省 token、GitHub 下载器、插件侦察、Kimi 协同 cowork 模板、桌面 AI 桥、评审自动切换等），写明按阶段该用哪个工具，以及「巡检与自愈流程」：插件健康分页检查与热重载、会话日志体检、守卫状态、定时任务核对、产物卫生、`node tools/ops-audit.mjs --fix` 安全清理、短报告格式。工具名以当前会话实际可见为准；没装的插件跳过。

## DSH 升级同步技能

`skills/dsh-sync/SKILL.md` 告诉 agent：新会话发现本机 DSH 版本与仓库根 `.dsh-version` 不一致（或用户说 DSH 升级了）时，从技能目录向上 3 级定位仓库根，先跑 `tools/dsh-sync.mjs --check`，再运行同步并按需重载预设。只安装了 `preset/` 而缺 `tools/` 时会提示下载完整仓库，不会伪造结果。

## 防幻觉技能

`skills/anti-hallucination/SKILL.md` 要求：事实走证据账本（`path:line`、命令+退出码），没取证标“未验证”，交付分清「工作区事实｜推断与建议｜待确认」；不确定先自查补证，仍不确定且影响方向或不可逆再用 `ask_user_question`；长任务关键结论前重读来源防漂移，交付前用 `evidence_audit` 自检。项目事实优先看工作区知识包 `.dsh/knowledge/INDEX.md`（用仓库 `tools/workspace-knowledge.mjs` 生成），插件 `plugins/anti-hallucination` 会在存在时自动注入并维护会话证据账本。DSH 不暴露 logprobs，本机制只做可观察证据信号的工程管控，不改模型权重。
