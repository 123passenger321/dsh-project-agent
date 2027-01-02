# dsh-anti-hallucination · 抗幻觉闸门

给 DSH 加一层证据纪律与交付前自检，针对「模型把没根据的话说成事实」和长对话/长任务误差累积：

1. **常驻系统提示段**（order 44）：取证后回答、未验证要标明、不确定先自查再提问、长任务防漂移、不假装有 logprobs。
2. **工作区知识包注入**：当前工作区存在 `.dsh/knowledge/INDEX.md` 时自动注入（截断到 `maxKnowledgeChars`）；没有就静默跳过。
3. **证据账本**：监听 `session/event` 的 `tool/call`、`tool/result`、`assistant/message`，在内存中记录本会话的工具调用、参数与结果（最多 120 条）。
4. **evidence_audit 工具**：抽取文本里的路径、数字、命令、URL，对照证据账本 / 工作区文件 / 知识包检查，返回已核实与未验证清单。
5. **事实类任务降温（v0.2.0）**：监听 `agent/request`，当最近一条用户消息像事实/代码/核查任务时，把 `temperature` 降到 `factTemperature`（默认 0.2）；其余字段（provider/model/reasoningEffort 等）原样保留；非事实/创作类任务不改。
6. **logprobs 可选适配（v0.2.0）**：若 `llm/stream` 的流里真的带 logprobs，统计平均 logprob 与低置信 token 比例，超阈值时在审计报告里提示复核；当前 DSH 内置 DeepSeek provider 不请求也不返回 logprobs，此时不编造分数，按证据信号判定。
7. **长对话防漂移（v0.3.0）**：统计真实用户轮数与会话压缩事件（`compaction/end`、`compaction/prune`）；达到 `driftWarnTurns`（默认 5 轮）或发生过压缩后，每次组装系统提示都动态注入再取证提醒：历史助手消息与压缩摘要都不是证据，涉及路径/数字/版本/命令/配置字段必须重读文件或重跑命令，且本轮交付前必须调用 `evidence_audit`。插件中途加载时会从会话已有事件补算轮数与压缩次数。
8. **输出前审计要求 + 回答自动审计（v0.3.0）**：长对话模式下动态提示会显示「本轮尚未调用 / 已调用 evidence_audit」；每轮 `turn/end` 时插件自动用现有证据账本、工作区文件和知识包审计最后一条助手回答，若发现未验证项，会在后续上下文列出具体条目并要求补证或标「未验证」。**注意**：DSH 没有提供拦截或改写出站助手消息的钩子，所以这里的“强制”是系统提示硬性要求 + 事后自动审计 + 后续上下文纠偏，不能阻止当轮未经审计的文本先显示给用户。

配套：技能 `preset/skills/anti-hallucination/SKILL.md` + 知识包生成脚本 `tools/workspace-knowledge.mjs` + LoRA 演示工具 `tools/lora/` + 多轮回归测试 `test/audit.test.mjs`。

## 安装

bundle 目录即本目录，用 DSH 插件管理或 `github_install(target=<本目录>)` 安装。

## 配置（`cordis.patch.yml`）

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | true | 总开关 |
| `includeInPrompt` | true | 注入常驻提示段 |
| `workspaceKnowledge` | true | 注入 `.dsh/knowledge/INDEX.md` |
| `maxKnowledgeChars` | 2400 | 知识包注入上限（200–12000） |
| `promptOrder` | 44 | 系统提示顺序 |
| `temperatureControl` | true | 事实任务自动降温 |
| `factTemperature` | 0.2 | 事实任务目标温度（0–2） |
| `logprobsThreshold` | true | 启用可选 logprobs 阈值评估 |
| `logprobThreshold` | -1.5 | 平均 logprob 低于此值触发复核 |
| `lowConfidenceRatio` | 0.25 | 低于阈值的 token 占比超过此值触发复核 |
| `logprobMinTokens` | 20 | 至少收集到这么多 token 才判定 |
| `driftGuard` | true | 长对话轮数/压缩后注入防漂移提醒 |
| `driftWarnTurns` | 5 | 达到该用户轮数后进入长对话模式（1–100） |
| `autoAudit` | true | 每轮结束自动审计最后一条助手回答并在上下文提示未验证项 |

## 边界与风险

- **`agent/request` 是 DSH 已标记 deprecated 的 hook**（官方文档写“不要新增监听器”且暂无替代 API）。当前 DSH 0.4.0-rc.2 仍可工作；DSH 升级后需重测，若返回报错或不再触发，温度控制会静默降级，不影响其他功能。
- **logprobs 当前拿不到**：DSH 内置 DeepSeek provider 的协议里没有 logprobs 字段，所以这项只是兼容未来 provider/代理的可选适配；没收到数据时不产生分数、不伪造置信度。
- 抽取与匹配是启发式：路径存在性可硬校验，数字/命令/URL 只检查是否出现在证据或知识包中，仍需语义判断。
- 证据账本只存内存，会话重启后清空；跨会话的项目事实靠工作区知识包补足。
- 温度控制只对“事实类任务”的启发式识别生效，可能漏判或误判；可用 `temperatureControl` 或 `factTemperature` 调整。
- **自动审计不是硬拦截**：`turn/end` 时审计的是最后一条助手文本，结果只能进入下一轮上下文；若模型未调用 `evidence_audit`，用户仍会先看到当轮回答。审计本身也是启发式（只核对路径/数字/命令/URL 是否出现在证据账本、工作区文件或知识包），不能判断语义正确性。
- 轮数与压缩次数在插件加载时会从会话事件补算；但证据账本仍是内存数据，插件重载后旧工具证据会丢失，自动审计可能把旧回答里的数字/路径全部标为未验证（偏保守，需模型重查到证据后才会消失）。
