# dsh-project-agent

给 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 用的项目工作增强包：

| 目录 | 是什么 | 给谁 |
|---|---|---|
| [`preset/`](preset/README.md) | **项目总管** agent 预设：在内置创造模式（cordis）之上固化一整套项目工作方式，附带 `project-lead`、`dsh-sync`（DSH 升级自动同步）与 `anti-hallucination`（防幻觉/证据核验）技能 | 想让 DSH 当项目总管的人 |
| [`plugins/`](plugins/README.md) | **自写自动化工作台插件**（31 个 DSH bundle）：笔记本、插话、疑点雷达、能力闸门、断点守护、卡死自愈、契约守卫、抗幻觉闸门、会话体检、上下文打包、省 token、GitHub 下载器、插件侦察、Kimi 协同（cowork 模板/可离线复现）、桌面 AI 桥、界面增强等 | 想把自己整套自动化工作方式装进 DSH 的人（按需装） |
| [`tools/`](tools/README.md) | **DSH 升级自动同步工具** `dsh-sync.mjs`、工作区知识包脚本 `workspace-knowledge.mjs` 与防幻觉 LoRA 演示工具链 `tools/lora/` | 维护本仓库 / 想一键跟上 DSH 新版的人 |

三部分互不依赖，可以只装需要的。

## 项目总管（`preset/`）做了什么

以内置创造模式（cordis）预设为基线，换上一份中文工作协议（persona）并加 `project-lead`、`dsh-sync` 与 `anti-hallucination` 技能：

- **开工先做能力匹配**：先列出命中的 skill / 插件 / 工具 / 角色，能用现成的不手写，相关 skill 先加载；含糊决策先问，缺陷修复先自查。
- **复杂任务默认组队**：`agent_teams_*`（按需 3–5 人，写清交付物、验收标准、写作用域）或 `subagent` / `subagent_fork` 并行；简单任务自己做。
- **执行用当前模式工具**：互不依赖的读取/检索并行发，多步操作合并成一条命令或脚本；只看摘要，不复述长输出。
- **独立核验、真实性优先**：结论依赖真实产物/数字/命令输出时必须取证；实现者不能兼任审查者；未验证不报通过。
- **防幻觉与证据纪律**：常驻证据纪律（先取证、未验证要标明、不确定先自查再提问），工作区知识包 `.dsh/knowledge/INDEX.md` 自动注入；配套 `anti-hallucination` 技能与 `plugins/anti-hallucination`（证据账本 + 交付前 `evidence_audit` + 事实任务降温 + 可选 logprobs 阈值），以及 `tools/lora/` 本地 LoRA 演示与选择性评测。
- **跨 AI 协同只认真实调用**：`cowork_*`、`promptbridge_*`、`qwen-client` 等要留溯源证据、必要时活体检测；不把单侧结果说成双模型结果。
- **省 token 与交付**：短输出、精炼证据、大文件先检索/摘要、handoff 交接；`present` 交付文件 + 证据（路径/命令/退出码）+ 未验证项与风险；任务产物放独立文件夹、副产物事后清理、长期约定只记纲领进笔记本。
- **自动化工作台**：配套 `automation-workbench` 技能，写明 `plugins/` 里自写插件的按阶段用法与「巡检与自愈流程」（插件健康检查/热重载、会话日志体检、守卫状态、定时任务核对、产物卫生、短报告格式）。
- **DSH 升级自动同步**：内置 `dsh-sync` 技能与 persona 规则——每次新会话开工若发现本机 DSH 版本与仓库 `.dsh-version` 不一致（或用户说 DSH 升级了），就加载技能运行仓库根的 `tools/dsh-sync.mjs` 重建预设/更新文档并校验；需要完整仓库（`preset/` 与 `tools/` 同级）。
- 技能目录从当前 profile 动态解析；**不含任何写死的本机路径**。
- 检测到当前 profile 装了 `@local/cowork` 时，自动挂上 `cowork_*` 工具；没装则跳过。
- 工具面跟随内置创造模式（cordis）预设（`tools/dsh-sync.mjs` 会按新版内置 cordis 模板重建）。

安装后新建会话，在模式选择器里选择 **项目总管**。

## 自动化工作台（`plugins/`）

`plugins/` 是自写的 DSH 自动化插件套件，每个子目录一个 bundle，**按需安装**。三大常用件：

- **笔记本** `plugins/notebook`：用户与 DSH 双方可写的长期笔记本，每个模型步骤前自动注入（`notebook_add` / `notebook_list` / `notebook_reflect`）。
- **插话** `plugins/aside`：右侧旁支小对话，读写独立、不进入主线上下文。
- **疑点雷达** `plugins/insight-radar`：任务内自学习、联网关注、疑点/学习卡片提醒（`insight_doubt` / `insight_learn` / `insight_watch`）。

其余见 [`plugins/README.md`](plugins/README.md) 的分类表。装了 `plugins/cowork` 后，项目总管预设的 `cowork-tools` 条件行会自动启用（能解析到 `@local/cowork` 即挂载）；cowork 支持离线复现实验：`node plugins/cowork/cli.mjs --demo "<任务>"`（不需要任何 API Key）。

## 代码评审（Windows）

DSH **0.4.0-rc.2 起**内置 `forge-github` 已修复 Windows 换行问题（GraphQL 请求改为经 stdin 的 `--input -` 传递），**不再需要额外的修复包**；0.3.0-rc.x 时代的 `forge-github-win-fix/` 已从本仓库移除（需要可从 git 历史找回），请同时卸载旧的 `@local/dsh-forge-github-win` bundle、恢复内置 `forge-github` 行。

使用「代码评审」页仍需本机有 GitHub CLI 并登录：

```powershell
winget install GitHub.cli
gh auth login
```

> 登录后 `gh auth status` 若提示缺少 `read:org`（变更请求列表查询需要），执行 `gh auth refresh -h github.com -s read:org` 补授权；只读的计数查询不需要该权限。

## 环境要求

- DSH Desktop 或 Web **0.4.0-rc.2**（本仓库对齐的版本；升级 DSH 后运行 `node tools/dsh-sync.mjs` 同步）
- Windows / macOS / Linux（`preset/` 与 `plugins/` 跨平台；cowork 的 Kimi 控制车道仅 Windows）
- Node.js ≥ 20（桌面版自带 Node 亦可），以及 pnpm / npm（可选：跑测试或更新依赖）

## 安装

### 0) 自动化工作台插件（可选，按需）

`plugins/` 下每个子目录是一个独立 DSH bundle，在 DSH 插件页添加对应目录，或用 `install_bundle` 指向它即可；目录说明与安装例外见 [`plugins/README.md`](plugins/README.md)。建议至少装：`notebook`、`aside`、`insight-radar`、`capability-guard`、`resume-guard`、`stuck-guard`、`token-lean`、`context-packer`、`github-downloader`。想试 Kimi 协同再装 `cowork`（离线 demo 可直接复现；真实跑道需要 Kimi Work 本机控制通道或 API Key）。

### 1) 项目总管 preset

在 DSH 插件页（Plugins → 添加插件）选择 `preset/` 目录；或在支持 `plugin_manager` 的会话里：

```text
plugin_manager({ action: 'install_bundle', target: '<仓库目录>/preset' })
```

无第三方依赖，全部插件引用 DSH 内置包。安装后新开一个会话即可在模式选择器里看到「项目总管」。想让「DSH 升级后自动同步」生效，请克隆/下载完整仓库（`preset/` 与 `tools/` 都在）再安装 `preset/`；只单独拷贝 `preset/` 时 `dsh-sync` 技能会提示缺少同步脚本。

### 2) 代码评审页依赖

安装并登录 GitHub CLI（见上节）；不需要额外插件。

## DSH 升级后自动同步（`tools/dsh-sync.mjs`）

DSH 每次升级后（新版本会改内置预设的插件清单、依赖版本或移除旧 API）。项目总管预设自带 `dsh-sync` 技能：升级后的新会话发现版本不一致会按技能自动同步；也可以手动运行：

```powershell
# 只检查，不改文件
node tools/dsh-sync.mjs --check

# 同步：预设按新版内置创造模式（cordis）模板重建、文档版本号、preset 版本、.dsh-version
node tools/dsh-sync.mjs

# 同步并提交推送到 GitHub
node tools/dsh-sync.mjs --push
```

- 自动读取本机已安装的 DSH 版本（`DSH_INSTALL_DIR` 或 `app.asar`，需要时用 DSH 自带 Electron 读取）和内置模板。
- 用新版内置 `presets/cordis.patch.yml`（创造模式）重建本仓库 `preset/cordis.patch.yml`，保留 `persona.md`、项目技能目录与 `cowork-tools` 条件行，并校验 persona 同步。
- 若 `forge-github-win-fix/` 还在：新版内置 `forge-github` 仍有换行 bug 时自动重打补丁/更新依赖；上游已修复时只提示「不再需要」。
- 替换 README/技能里的 DSH 版本号、自增 `preset/package.json` 版本、写 `.dsh-version`；扫描插件是否用了已移除的 DSH API。
- 同步后在 DSH 插件页重载 bundle（或 `plugin_manager set_plugin` 重新启用 `include:preset-project` 等），新会话生效。
- 详细说明见 [`tools/README.md`](tools/README.md)。

## 路径与自定义（换电脑不用改代码）

- `preset/` 的技能目录在加载时从当前 profile 解析（`@local/dsh-project-agent/package.json` 所在目录 + `skills/`），不写死任何用户名或盘符。
- 可选 `@local/cowork` 行在运行期检测：能解析到 `@local/cowork` 才挂载。
- 改 persona / 技能：编辑 `preset/cordis.patch.yml`（同步 `persona.md`）或 `preset/skills/*/SKILL.md`（`project-lead`、`automation-workbench`），然后在插件页重载/重装 bundle；新会话生效。
- 自写插件里的可配置项：`INSIGHT_TRAINING_RUNS`（疑点雷达的可选训练目录）、`PROMPTBRIDGE_PYTHON` / `PROMPTBRIDGE_BRIDGE_DIR`（PromptBridge 的 Python 与目录）、`KIMI_CONTROL_ENDPOINT_FILE` / `KIMI_SHARE_DIR` / `DAIMON_CONFIG_PATH`（cowork 的 Kimi 控制端点；默认 `~/.kimi/daimon/agents/main/state-root.lock`）、`DSH_XIAOTIE_NO_SPAWN` / `DSH_XIAOTIE_OVERLAY` / `DSH_EXE_PATH`（小贴）、`CLASH_VERGE_EXE`（GitHub 下载器）、`OUROBOROS_EXE` / PATH 中的 `ouroboros`。都不写死本机路径。
- 团队与跨 AI 能力来自宿主侧 DSH 插件（如 `@nanmicoder/dsh-agent-teams`、cowork、promptbridge 等）：装了就可用，没装不影响 preset 本体。

## 验证

```powershell
node tools/dsh-sync.mjs --check          # 版本/预设/文档/API 自检
node plugins/cowork/cli.mjs --demo "测试"   # cowork 离线流水线（可选）
```

- `dsh-sync.mjs --check` 会报告：preset 是否与当前内置创造模式（cordis）模板一致、persona 是否同步、文档版本号、插件 API 静态扫描。
- 安装后可在 `plugin_manager` 里确认：`include:preset-project` 为 `active`；内置 `include:forge-github` 为 `active`（0.4.0-rc.2+ 不再有 `forge-github-win`）。

## 已知限制

- 「代码评审」页仍受 `gh` 自身影响（未安装、未登录、网络/代理）。
- 团队 / 跨 AI 协同能力依赖对应宿主插件是否存在；没有时相应工具不可用。
- `plugins/cowork` 的 Kimi 真实车道需要 Kimi Work 运行时提供本机控制端点（或给 Kimi 配 API Key）；离线 `--demo` 只复现流水线机制，不代表真实模型效果。
- 未在其它 DSH 版本与 macOS/Linux 上实测。

## 许可

- 本仓库：MIT，见 [LICENSE](LICENSE)。
