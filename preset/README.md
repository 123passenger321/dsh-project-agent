# @local/dsh-project-agent

DSH agent preset bundle，一次安装提供两个模式：「项目总管」（Project Lead，preset id `project`，order 6）与「代码评审」（Code Review，preset id `review`，order 7）。

以内置创造模式（cordis）预设为基线：项目总管增加一份中文工作协议（persona）、`project-lead` 技能（四张清单：开工 / 团队 / 核验 / 交付与交接）、`dsh-sync` 技能（DSH 升级后同步本仓库）与 `anti-hallucination` 技能（防幻觉：证据账本、三栏交付、不确定闸门、长任务防漂移、降温/logprobs/LoRA 边界），并可选挂载 `@local/cowork`；代码评审模式使用 `review-persona.md` 与 `code-review` 技能（只读取证、按严重度输出带证据的 findings、复用防幻觉纪律）。

## 安装

在 DSH 插件管理器中安装本目录（`preset/`），或在支持 `plugin_manager` 的会话里：

```
plugin_manager({ action: 'install_bundle', target: '<本目录的绝对路径>' })
```

安装后新建会话，在模式选择器里选择「项目总管」或「代码评审」。如果安装了仓库的 `plugins/review-auto`，评审页里被 `forgeReview` 保留的空白会话会在第一条消息前自动切到「代码评审」。详见 [docs/DETAIL.md](docs/DETAIL.md)。

## 包含内容

- `cordis.patch.yml`：`insert` 两条 `@deepseek-ai/dsh-agent-preset` 声明——`preset-project`（id `project`）与 `preset-review`（id `review`），插件列表与内置创造模式（cordis）一致（含 `tool-cordis`，不包含旧 PTC/run_code 行）；
- `persona.md`：项目总管工作协议（与 patch 内 `persona.prefix` 一致）；`review-persona.md`：代码评审工作协议；
- `skills/code-review/SKILL.md`：代码评审清单（先定范围与取证，按正确性、安全、兼容性、测试与性能检查，按严重度输出含证据的 findings 与明确结论）；
- `skills/project-lead/SKILL.md`：开工、团队、核验、交付与交接四张清单；
- `skills/automation-workbench/SKILL.md`：自写自动化工作台（仓库 `plugins/` 插件套件：笔记本、插话、疑点雷达、各类守卫、cowork 模板等）的使用与巡检/自愈流程；
- `skills/dsh-sync/SKILL.md`：DSH 升级后自动同步：比对当前 DSH 版本与仓库根 `.dsh-version`，运行 `<仓库根>/tools/dsh-sync.mjs` 重建预设/更新文档/校验（需从本仓库安装完整目录，`tools/` 与 `preset/` 同级）；
- `skills/anti-hallucination/SKILL.md`：防幻觉纪律与流程（证据账本与三栏输出、不确定先查再问、工作区知识包、长任务防漂移、边界说明）；配套仓库根 `tools/workspace-knowledge.mjs`、`tools/lora/` 与 `plugins/anti-hallucination`（`evidence_audit`、事实任务降温、可选 logprobs 阈值）；
- `locale/*.json`、`docs/DETAIL.md`、`icon.svg`：插件管理器的标题、描述、详情与图标。

## 可选配套

- `@local/cowork`：`cowork-tools` 行只在当前 profile 能解析到该包时启用；未安装时自动禁用，无需任何本机路径配置。本包不安装它。
- `plugins/review-auto`：客户端插件，监听评审页空白会话并将其自动切到 `review` 模式；本包不安装它，需要时按根 README 安装。

## 限制

- 配置型 bundle，无运行时 `index.js`；
- 依赖 DSH 内置的创造模式插件名（如 `tool-cordis`），DSH 大版本升级后若插件改名需同步更新 `cordis.patch.yml`；
- 仅提供预设与技能，不安装其它插件、不改 profile；代码评审页仍依赖本机 GitHub CLI（`gh`）并登录；`dsh-sync` 自动升级需要同仓库的 `tools/dsh-sync.mjs` 与 `.dsh-version`，只单独复制 `preset/` 时技能会提示补全完整仓库。

## English

A configuration-only DSH agent preset bundle (`@local/dsh-project-agent`) with two presets: **Project Lead** (`project`) and **Code Review** (`review`). Both mirror the built-in Creator (cordis) tool surface. Project Lead adds a Chinese working protocol, `project-lead` and `anti-hallucination` skills, and optionally mounts `@local/cowork` when that package resolves in the current profile. Code Review adds a read-only, evidence-first review protocol and the `code-review` skill; pair it with `plugins/review-auto` to auto-switch blank review-page sessions.

License: MIT
