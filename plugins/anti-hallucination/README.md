# dsh-anti-hallucination · 抗幻觉闸门

给 DSH 加一层证据纪律与交付前自检，针对「模型把没根据的话说成事实」和长任务误差累积：

1. **常驻系统提示段**（order 44）：取证后回答、未验证要标明、不确定先自查再提问、长任务防漂移、不假装有 logprobs。
2. **工作区知识包注入**：当前工作区存在 `.dsh/knowledge/INDEX.md` 时自动注入（截断到 `maxKnowledgeChars`）；没有就静默跳过。
3. **证据账本**：监听 `session/event` 的 `tool/call`、`tool/result`、`assistant/message`，在内存中记录本会话的工具调用、参数与结果（最多 120 条）。
4. **evidence_audit 工具**：抽取文本里的路径、数字、命令、URL，对照证据账本 / 工作区文件 / 知识包检查，返回已核实与未验证清单。

配套：技能 `preset/skills/anti-hallucination/SKILL.md` + 知识包生成脚本 `tools/workspace-knowledge.mjs`。

## 安装

bundle 目录即本目录，用 DSH 插件管理或 `github_install(target=<本目录>)` 安装。

## 配置

见 `cordis.patch.yml`：`enabled` / `includeInPrompt` / `workspaceKnowledge` / `maxKnowledgeChars` / `promptOrder`。

## 边界

- DSH 不暴露 logprobs，插件无法给 token 概率打分；只做可观察证据信号的工程管控。
- 抽取与匹配是启发式：路径存在性可硬校验，数字/命令/URL 只检查是否出现在证据或知识包中，仍需语义判断。
- 证据账本只存内存，会话重启后清空；跨会话的项目事实靠工作区知识包补足。
