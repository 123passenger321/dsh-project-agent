# @local/dsh-project-agent

DSH agent preset bundle：「项目总管」（Project Lead，preset id `project`，order 6）。

以内置 PTC 预设为基线，增加一份中文工作协议（persona）与 `project-lead` 技能（四张清单：开工 / 团队 / 核验 / 交付与交接），并可选挂载 `@local/cowork`。

## 安装

在 DSH 插件管理器中安装本目录（`preset/`），或在支持 `plugin_manager` 的会话里：

```
plugin_manager({ action: 'install_bundle', target: '<本目录的绝对路径>' })
```

安装后新建会话，在模式选择器里选择「项目总管」。详见 [docs/DETAIL.md](docs/DETAIL.md)。

## 包含内容

- `cordis.patch.yml`：`insert` 一条 `preset-project`（`@deepseek-ai/dsh-agent-preset`）声明，插件列表与内置 PTC 预设一致；
- `persona.md`：项目总管工作协议（与 patch 内 `persona.prefix` 一致）；
- `skills/project-lead/SKILL.md`：开工、团队、核验、交付与交接四张清单；
- `skills/automation-workbench/SKILL.md`：自写自动化工作台（仓库 `plugins/` 插件套件：笔记本、插话、疑点雷达、各类守卫、cowork 模板等）的使用与巡检/自愈流程；
- `locale/*.json`、`docs/DETAIL.md`、`icon.svg`：插件管理器的标题、描述、详情与图标。

## 可选配套

`@local/cowork`：`cowork-tools` 行只在当前 profile 能解析到该包时启用；未安装时自动禁用，无需任何本机路径配置。本包不安装它。

## 限制

- 配置型 bundle，无运行时 `index.js`；
- 依赖 DSH 内置的 PTC 插件名，DSH 大版本升级后若插件改名需同步更新 `cordis.patch.yml`；
- 仅提供预设与技能，不安装其它插件、不改 profile。

## English

A configuration-only DSH agent preset bundle: **Project Lead** (`@local/dsh-project-agent`). It mirrors the built-in PTC tool surface, adds a Chinese working protocol and the bundled `project-lead` skill (kickoff, team, verification, delivery & handoff checklists), and optionally mounts `@local/cowork` only when that package resolves in the current profile.

License: MIT
