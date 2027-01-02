# dsh-project-agent

给 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 用的一套「项目总管 Agent」增强包：把**防幻觉、生产运维、代码评审**收进同一个 Agent，并附带可自行安装的自动化工作台插件。

## 同一 Agent 的三件套

| 能力 | 落地位置 | 你会得到什么 |
|---|---|---|
| **防幻觉** | `preset/`（项目总管 persona + `anti-hallucination` 技能）、`plugins/anti-hallucination`、`tools/workspace-knowledge.mjs`、`tools/lora/` | 常驻证据纪律与「事实 / 推断 / 待确认」三栏交付；工作区知识包注入；会话证据账本与交付前 `evidence_audit`；不确定先查再问；长任务防漂移；可选 LoRA 演示与选择性评测（不伪造 logprobs） |
| **生产运维** | `preset/skills/automation-workbench`、`tools/ops-audit.mjs`、三日巡检定时任务、`plugins/` 工作台套件 | 巡检与自愈流程（插件健康、会话日志、守卫状态、定时任务、缓存/临时文件、`.dsh` 大目录与失效链接）；`ops-audit` 默认只读、`--fix` 只清理明确允许的两类内容；`notebook`、`guards`、`insight-radar` 等按需启用 |
| **代码评审** | `preset/` 项目总管（已合并代码评审）+ `code-review` 技能、`plugins/review-auto` | 同一个 Agent 也能评审：评审页会话自动切到项目总管；先定范围与取证、按 blocker/high/medium/low 输出带 `path:line` 与命令证据的 findings，给明确结论；用户要求修复时才做最小改动并复跑测试 |

## 目录

| 目录 | 是什么 |
|---|---|
| [`preset/`](preset/README.md) | **全能项目总管**（已合并代码评审）单预设 agent preset bundle（`@local/dsh-project-agent`） |
| [`plugins/`](plugins/README.md) | **自写自动化工作台插件**（32 个 DSH bundle）：笔记本、插话、疑点雷达、能力闸门、断点守护、卡死自愈、契约守卫、抗幻觉闸门、会话体检、上下文打包、省 token、GitHub 下载器、插件侦察、Kimi 协同（cowork 模板）、桌面 AI 桥、界面增强、评审自动切换等 |
| [`tools/`](tools/README.md) | 运维体检 `ops-audit.mjs`、DSH 升级自动同步 `dsh-sync.mjs`、工作区知识包 `workspace-knowledge.mjs`、防幻觉 LoRA 演示 `tools/lora/` |

三部分互不依赖，可以只装需要的。**最小可用**：装 `preset/` + `plugins/review-auto/`（评审自动切换）+ 本机 `gh`。

## 快速安装

### 1) 安装 preset（先做这一步）

在 DSH 插件页（Plugins → 添加插件）选择 `preset/` 目录；或在支持 `plugin_manager` 的会话里：

```text
plugin_manager({ action: 'install_bundle', target: '<仓库目录>/preset' })
```

安装后新开一个会话，模式选择器里会有「项目总管」一个预设（已融合代码评审能力）。想让「DSH 升级后自动同步」生效，请克隆/下载完整仓库（`preset/` 与 `tools/` 同级）再安装 `preset/`。

### 2) 安装评审自动切换插件（推荐）

```text
plugin_manager({ action: 'install_bundle', target: '<仓库目录>/plugins/review-auto' })
```

之后打开「代码评审」页：被评审页保留的空白会话（`retainedBy.forgeReview > 0` 且尚未开始对话）会在第一条消息发送前自动切到 `project`（项目总管）模式；普通新会话不受影响。评审页仍依赖 GitHub CLI：

```powershell
winget install GitHub.cli
gh auth login
```

> 若 `gh auth status` 提示缺少 `read:org`（变更请求列表查询需要），执行 `gh auth refresh -h github.com -s read:org`；只读计数查询不需要该权限。

DSH **0.4.0-rc.2 起**内置 `forge-github` 已修复 Windows 换行问题，不再需要额外修复包；旧的 `forge-github-win-fix/` 已从本仓库移除（需要可从 git 历史找回），请同时卸载旧的 `@local/dsh-forge-github-win` bundle、恢复内置 `forge-github` 行。

### 3) 自动化工作台插件（可选，按需）

`plugins/` 下每个子目录是一个独立 DSH bundle（例外与安装说明见 [`plugins/README.md`](plugins/README.md)）。建议至少装：`notebook`、`aside`、`insight-radar`、`capability-guard`、`resume-guard`、`stuck-guard`、`token-lean`、`context-packer`、`github-downloader`；做代码评审页加 `review-auto`。

## 项目总管（`preset/`）做了什么

以内置创造模式（cordis）预设为工具面基线，固化的是一套交付工作方式：

- **开工先做能力匹配**：先列出命中的 skill / 插件 / 工具 / 角色，能用现成的不手写，相关 skill 先加载；含糊决策先问，缺陷修复先自查。
- **复杂任务默认组队**：`agent_teams_*`（按需 3–5 人，写清交付物、验收标准、写作用域）或 `subagent` / `subagent_fork` 并行；简单任务自己做。
- **执行用当前模式工具**：互不依赖的读取/检索并行发，多步操作合并成一条命令或脚本；只看摘要，不复述长输出。
- **独立核验、真实性优先**：结论依赖真实产物/数字/命令输出时必须取证；实现者不能兼任审查者；未验证不报通过。
- **防幻觉与证据纪律**：常驻证据纪律（先取证、未验证要标明、不确定先自查再提问），工作区知识包 `.dsh/knowledge/INDEX.md` 自动注入；配套 `anti-hallucination` 技能与 `plugins/anti-hallucination`（证据账本 + 交付前 `evidence_audit` + 事实任务降温 + 可选 logprobs 阈值），以及 `tools/lora/` 本地 LoRA 演示与选择性评测。
- **生产运维与巡检**：`automation-workbench` 技能规定巡检/自愈步骤；`tools/ops-audit.mjs` 给出可重复的运维体检；建议配一个三日定时巡检（见下）。
- **跨 AI 协同只认真实调用**：`cowork_*`、`promptbridge_*`、`qwen-client` 等要留溯源证据、必要时活体检测；不把单侧结果说成双模型结果。
- **省 token 与交付**：短输出、精炼证据、大文件先检索/摘要、handoff 交接；`present` 交付文件 + 证据（路径/命令/退出码）+ 未验证项与风险；任务产物放独立文件夹、副产物事后清理、长期约定只记纲领进笔记本。
- **DSH 升级自动同步**：`dsh-sync` 技能与 persona 规则——新会话发现本机 DSH 版本与仓库 `.dsh-version` 不一致（或用户说 DSH 升级了）时，运行 `tools/dsh-sync.mjs` 按新版内置 cordis 模板重建单一预设（`preset-project`）并校验。
- 技能目录从当前 profile 动态解析；**不含任何写死的本机路径**。检测到当前 profile 装了 `@local/cowork` 时，自动挂上 `cowork_*` 工具；没装则跳过。

## 代码评审（已并入项目总管）

`preset/` 只声明一个预设 `project`（「项目总管」，order 6），同时覆盖交付与代码评审：

- 收到代码评审请求或从「代码评审」页发起对话时，先加载 `code-review` 技能；默认只读评审，只有用户明确要求修复时才做最小改动。
- 先确认审查对象（PR/MR 编号或 URL、commit/分支、diff 范围）与验收标准，读 diff、上下文、测试与 CI 证据；按 severity 报告 findings（文件:行、问题、触发条件/复现、证据、最小修复建议），区分「事实 / 推断 / 待确认」，最后给明确结论（approve / request changes / comment）。

`plugins/review-auto` 只处理评审页保留的 blank 会话，自动切到 `project`；每个会话只尝试一次、失败只告警不循环；普通新会话和已开始的会话不受影响。

## 生产运维：`tools/ops-audit.mjs` 与三日巡检

无第三方依赖，默认只读；全绿只回一行「运维体检正常（时间）」，有异常最多 5 行。

```powershell
node tools/ops-audit.mjs                # 只读摘要
node tools/ops-audit.mjs --json         # 完整 JSON 报告
node tools/ops-audit.mjs --fix          # 执行允许的清理后复查
node --test tools/test/ops-audit.test.mjs
```

检查：DSH 版本一致性；`~/.dsh/cache/session-search` 缓存体积；`~/.dsh/insight-radar/state.json.*.tmp` 临时残留；`~/.dsh` 顶级大目录（>50MB 仅报告）；profile `@local` 失效链接（仅报告）；git 状态。

`--fix` 只清理两类内容：

1. `~/.dsh/cache/session-search` 超过 100MB 时整目录删除（可重建缓存）。该目录由内置 `dsh-session-search-sqlite` 打开；DSH 运行时会占用（`EPERM`），脚本会报告被占用、不反复重试。若删除后内置服务仍开启，索引会按会话历史自动重建。
2. `~/.dsh/insight-radar/state.json.*.tmp` 中 mtime 超过 10 分钟的原子写临时残留（最近 10 分钟保留，`state.json` 本体不删）。

**绝不删除**会话日志、笔记本数据、训练历史、用户产物；大目录与失效链接只报告。详细说明与定时巡检 prompt 见 [`tools/README.md`](tools/README.md)。

## 自动化工作台（`plugins/`）

`plugins/` 是自写的 DSH 自动化插件套件，每个子目录一个 bundle，**按需安装**。三大常用件：

- **笔记本** `plugins/notebook`：用户与 DSH 双方可写的长期笔记本，每个模型步骤前自动注入（`notebook_add` / `notebook_list` / `notebook_reflect`）。
- **插话** `plugins/aside`：右侧旁支小对话，读写独立、不进入主线上下文。
- **疑点雷达** `plugins/insight-radar`：任务内自学习、联网关注、疑点/学习卡片提醒（`insight_doubt` / `insight_learn` / `insight_watch`）。

其余见 [`plugins/README.md`](plugins/README.md) 的分类表。装了 `plugins/cowork` 后，项目总管预设的 `cowork-tools` 条件行会自动启用（能解析到 `@local/cowork` 即挂载）；cowork 支持离线复现实验：`node plugins/cowork/cli.mjs --demo "<任务>"`（不需要任何 API Key）。

## DSH 升级后自动同步（`tools/dsh-sync.mjs`）

```powershell
node tools/dsh-sync.mjs --check          # 只检查，不改文件
node tools/dsh-sync.mjs                  # 同步单一预设、文档版本号与 .dsh-version
node tools/dsh-sync.mjs --push           # 同步并提交推送到 GitHub
```

- 自动读取本机已安装的 DSH 版本（`DSH_INSTALL_DIR` 或 `app.asar`，需要时用 DSH 自带 Electron 读取）和内置模板。
- 用新版内置 `presets/cordis.patch.yml`（创造模式）重建 `preset/cordis.patch.yml`，保留 `preset/persona.md`、项目技能目录与 `cowork-tools` 条件行，并校验 persona 同步。
- 若 `forge-github-win-fix/` 还在：新版内置 `forge-github` 仍有换行 bug 时自动重打补丁/更新依赖；上游已修复时只提示「不再需要」。
- 替换文档中的 DSH 版本号、自增 `preset/package.json` 版本、写 `.dsh-version`；扫描插件是否用了已移除的 DSH API。
- 同步后在 DSH 插件页重载预设 bundle 并确认 `preset-project` 为 `active`，新会话生效。
- 详细说明见 [`tools/README.md`](tools/README.md)。

## 路径与自定义（换电脑不用改代码）

- `preset/` 的技能目录在加载时从当前 profile 解析（`@local/dsh-project-agent/package.json` 所在目录 + `skills/`），不写死任何用户名或盘符。
- 可选 `@local/cowork` 行在运行期检测：能解析到 `@local/cowork` 才挂载。
- 改 persona / 技能：编辑 `preset/persona.md` 后运行 `node tools/dsh-sync.mjs` 同步 `preset/cordis.patch.yml`，或直接编辑技能文件，然后在插件页重载/重装 bundle；新会话生效。
- 可配置项：`INSIGHT_TRAINING_RUNS`、`PROMPTBRIDGE_PYTHON` / `PROMPTBRIDGE_BRIDGE_DIR`、`KIMI_CONTROL_ENDPOINT_FILE` / `KIMI_SHARE_DIR` / `DAIMON_CONFIG_PATH`、`DSH_XIAOTIE_NO_SPAWN` / `DSH_XIAOTIE_OVERLAY` / `DSH_EXE_PATH`、`OUROBOROS_EXE`。都不写死本机路径。
- 团队与跨 AI 能力来自宿主侧 DSH 插件（如 `@nanmicoder/dsh-agent-teams`、cowork、promptbridge 等）：装了就可用，没装不影响 preset 本体。

## 环境要求

- DSH Desktop 或 Web **0.4.0-rc.2**（升级 DSH 后运行 `node tools/dsh-sync.mjs` 同步）
- Windows / macOS / Linux（`preset/` 与 `plugins/` 跨平台；cowork 的 Kimi 控制车道仅 Windows）
- Node.js ≥ 20（桌面版自带 Node 亦可），运行 ops-audit / dsh-sync 不需要安装额外依赖
- 使用「代码评审」页需要 GitHub CLI `gh` 并登录

## 验证

```powershell
node tools/dsh-sync.mjs --check
node --test tools/test/ops-audit.test.mjs
node --test plugins/review-auto/test/client.test.mjs
node --test plugins/prompt-optimizer/test/client.test.mjs plugins/prompt-optimizer/test/host.test.mjs
```

- 安装后可在 `plugin_manager` 里确认：`include:preset-project` 与 `include:dsh-review-auto` 为 `active`（旧 `include:preset-review` 已移除）；内置 `include:forge-github` 为 `active`。
- 代码评审（已并入项目总管）与自动切换插件已做逻辑单元测试；真实评审页的客户端端到端需在桌面 UI 中确认。

## 已知限制

- 「代码评审」页仍受 `gh` 自身影响（未安装、未登录、网络/代理）。
- `preset-project` 是配置型预设，能力取决于 DSH 内置插件名；DSH 大版本升级后若内置插件改名，需运行 `dsh-sync` 或手动调整。
- DSH 0.4.0-rc.2 下直接修改 profile 配置里的 `agent-preset-registry.default`（非 volatile 字段）会热重载预设注册表，导致正在运行且自带工具注册表的旧预设会话（如内置 `ptc`）报 `TOOL_REGISTRY_UNAVAILABLE`；切换默认模式请只改 volatile 的 `selectedDefault`，若改过 `default` 请重启 DSH 后再继续会话。
- 团队 / 跨 AI 协同能力依赖对应宿主插件是否存在；没有时相应工具不可用。
- `plugins/cowork` 的 Kimi 真实车道需要 Kimi Work 运行时提供本机控制端点（或给 Kimi 配 API Key）；离线 `--demo` 只复现流水线机制，不代表真实模型效果。
- 未在其它 DSH 版本与 macOS/Linux 上实测。

## 反馈与问题

发现 bug、安装问题或想要新能力，请在本仓库的 [Issues](https://github.com/123passenger321/dsh-project-agent/issues) 反馈（附 DSH 版本、操作步骤、报错与已尝试的排查）。

## 许可

- 本仓库：MIT，见 [LICENSE](LICENSE)。
