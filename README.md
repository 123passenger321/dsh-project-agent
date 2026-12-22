# dsh-project-agent

给 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 用的项目工作增强包：

| 目录 | 是什么 | 给谁 |
|---|---|---|
| [`preset/`](preset/README.md) | **项目总管** agent 预设：在内置 PTC 之上固化一整套项目工作方式，并附带 `project-lead` 技能 | 想让 DSH 当项目总管的人 |
| [`forge-github-win-fix/`](forge-github-win-fix/README.md) | **代码评审 Windows 修复**：修掉 Windows 上「代码评审」页读取 GitHub 列表失败的问题 | 在 Windows 上用 DSH「代码评审」页的人 |
| [`plugins/`](plugins/README.md) | **自写自动化工作台插件**（32 个 DSH bundle）：笔记本、插话、疑点雷达、能力闸门、断点守护、卡死自愈、契约守卫、会话体检、上下文打包、省 token、GitHub 下载器、插件侦察、Kimi 协同（cowork 模板/可离线复现）、桌面 AI 桥、界面增强等 | 想把自己整套自动化工作方式装进 DSH 的人（按需装） |

三部分互不依赖，可以只装需要的。

## 项目总管（`preset/`）做了什么

以内置 PTC 预设（`run_code`）为基线，换上一份中文工作协议（persona）并加一个 `project-lead` 技能：

- **开工先做能力匹配**：先列出命中的 skill / 插件 / 工具 / 角色，能用现成的不手写，相关 skill 先加载；含糊决策先问，缺陷修复先自查。
- **复杂任务默认组队**：`agent_teams_*`（按需 3–5 人，写清交付物、验收标准、写作用域）或 `subagent` / `subagent_fork` 并行；简单任务自己做。
- **执行默认走 PTC**：一次 `run_code` 批量完成读写验，只把摘要带回对话。
- **独立核验、真实性优先**：结论依赖真实产物/数字/命令输出时必须取证；实现者不能兼任审查者；未验证不报通过。
- **跨 AI 协同只认真实调用**：`cowork_*`、`promptbridge_*`、`qwen-client` 等要留溯源证据、必要时活体检测；不把单侧结果说成双模型结果。
- **省 token 与交付**：短输出、精炼证据、大文件先检索/摘要、handoff 交接；`present` 交付文件 + 证据（路径/命令/退出码）+ 未验证项与风险；任务产物放独立文件夹、副产物事后清理、长期约定只记纲领进笔记本。
- **自动化工作台**：配套 `automation-workbench` 技能，写明 `plugins/` 里自写插件的按阶段用法与「巡检与自愈流程」（插件健康检查/热重载、会话日志体检、守卫状态、定时任务核对、产物卫生、短报告格式）。
- 技能目录从当前 profile 动态解析；**不含任何写死的本机路径**。
- 检测到当前 profile 装了 `@local/cowork` 时，自动挂上 `cowork_*` 工具；没装则跳过。

安装后新建会话，在模式选择器里选择 **项目总管**。

## 自动化工作台（`plugins/`）

`plugins/` 是自写的 DSH 自动化插件套件，每个子目录一个 bundle，**按需安装**。三大常用件：

- **笔记本** `plugins/notebook`：用户与 DSH 双方可写的长期笔记本，每个模型步骤前自动注入（`notebook_add` / `notebook_list` / `notebook_reflect`）。
- **插话** `plugins/aside`：右侧旁支小对话，读写独立、不进入主线上下文。
- **疑点雷达** `plugins/insight-radar`：任务内自学习、联网关注、疑点/学习卡片提醒（`insight_doubt` / `insight_learn` / `insight_watch`）。

其余见 [`plugins/README.md`](plugins/README.md) 的分类表。装了 `plugins/cowork` 后，项目总管预设的 `cowork-tools` 条件行会自动启用（能解析到 `@local/cowork` 即挂载）；cowork 支持离线复现实验：`node plugins/cowork/cli.mjs --demo "<任务>"`（不需要任何 API Key）。

## 代码评审 Windows 修复（`forge-github-win-fix/`）做了什么

DSH 0.3.0-rc.4 的「代码评审」页通过 `gh api graphql` 读取 GitHub；内置实现把多行 GraphQL 查询直接作为参数传给 `execa`，Windows 上（当 `gh` 解析为 `.cmd` shim 或找不到 `gh` 时）被 execa 拒绝：

> The command and its arguments cannot contain a line break on Windows without a shell.

修复方式：复制内置 `@deepseek-ai/dsh-experimental-forge-github` 的单文件实现，在 `ghRunner` 里只对 `query=` 开头的参数把换行压成空格（GraphQL 空白不敏感），并在 bundle 的 patch 中禁用内置 `forge-github` 行、启用修复行 `forge-github-win`。同时附带可提给上游的 `upstream-fix.patch`。

使用「代码评审」页仍需本机有 GitHub CLI 并登录：

```powershell
winget install GitHub.cli
gh auth login
```

> 登录后 `gh auth status` 若提示缺少 `read:org`（变更请求列表查询需要），执行 `gh auth refresh -h github.com -s read:org` 补授权；只读的计数查询不需要该权限。

## 环境要求

- DSH Desktop 或 Web **0.3.0-rc.4**（内置包版本对齐；rc.3 亦可用，其它版本可能要同步改补丁或依赖版本）
- Windows 10/11（`forge-github-win-fix/` 只针对 Windows；`preset/` 跨平台）
- Node.js ≥ 20 与 pnpm / npm（安装修复包依赖与跑测试用）

## 安装

### 0) 自动化工作台插件（可选，按需）

`plugins/` 下每个子目录是一个独立 DSH bundle，在 DSH 插件页添加对应目录，或用 `install_bundle` 指向它即可；目录说明与安装例外见 [`plugins/README.md`](plugins/README.md)。建议至少装：`notebook`、`aside`、`insight-radar`、`capability-guard`、`resume-guard`、`stuck-guard`、`token-lean`、`context-packer`、`github-downloader`。想试 Kimi 协同再装 `cowork`（离线 demo 可直接复现；真实跑道需要 Kimi Work 本机控制通道或 API Key）。

### 1) 项目总管 preset

在 DSH 插件页（Plugins → 添加插件）选择 `preset/` 目录；或在支持 `plugin_manager` 的会话里：

```text
plugin_manager({ action: 'install_bundle', target: '<仓库目录>/preset' })
```

无第三方依赖，全部插件引用 DSH 内置包。安装后新开一个会话即可在模式选择器里看到「项目总管」。

### 2) 代码评审 Windows 修复

本地目录安装时 `plugin_manager` 只会 link 本目录，不会把它的依赖装进 profile，所以先装依赖：

```powershell
cd forge-github-win-fix
pnpm install --prod    # 或 npm install --omit=dev
```

再在 DSH 插件页添加 `forge-github-win-fix/` 目录（或 `install_bundle` 指向它）。bundle 的 patch 会自动：

1. 把内置 `forge-github` 行覆盖为 `disabled: true`；
2. 插入 `forge-github-win` 行（`@local/dsh-forge-github-win`），默认 `ghCommand: "gh"`、`hosts: ["github.com"]`。

随后在「代码评审」页读取 GitHub 即可。停用或移除本 bundle 后内置行恢复。

## 路径与自定义（换电脑不用改代码）

- `preset/` 的技能目录在加载时从当前 profile 解析（`@local/dsh-project-agent/package.json` 所在目录 + `skills/`），不写死任何用户名或盘符。
- 可选 `@local/cowork` 行在运行期检测：能解析到 `@local/cowork` 才挂载。
- `forge-github-win-fix/` 不改源码即可自定义：在 DSH 插件页该插件的配置里改 `ghCommand`（例如 `gh` 不在 PATH 时填绝对路径）或加 `hosts`（GitHub Enterprise），其余上限与内置版本一致。
- 改 persona / 技能：编辑 `preset/cordis.patch.yml`（同步 `persona.md`）或 `preset/skills/*/SKILL.md`（`project-lead`、`automation-workbench`），然后在插件页重载/重装 bundle；新会话生效。
- 自写插件里的可配置项：`INSIGHT_TRAINING_RUNS`（疑点雷达的可选训练目录）、`PROMPTBRIDGE_PYTHON` / `PROMPTBRIDGE_BRIDGE_DIR`（PromptBridge 的 Python 与目录）、`KIMI_CONTROL_ENDPOINT_FILE` / `KIMI_SHARE_DIR` / `DAIMON_CONFIG_PATH`（cowork 的 Kimi 控制端点；默认 `~/.kimi/daimon/agents/main/state-root.lock`）、`DSH_XIAOTIE_NO_SPAWN` / `DSH_XIAOTIE_OVERLAY` / `DSH_EXE_PATH`（小贴）、Clash 可执行路径 `CLASH_VERGE_EXE`（GitHub 下载器）、`OUROBOROS_EXE` / PATH 中的 `ouroboros`。都不写死本机路径。
- 团队与跨 AI 能力来自宿主侧 DSH 插件（如 `@nanmicoder/dsh-agent-teams`、cowork、promptbridge 等）：装了就可用，没装不影响 preset 本体。

## 验证

```powershell
# 修复包单元测试（10 项）+ Windows 集成测试（假 gh 的 .cmd shim）
cd forge-github-win-fix; pnpm install --prod; node --test
```

- `normalize.test.mjs`：`query=` 多行/CRLF 压缩、非 `query` 参数不动、平台隔离、不修改输入、导出与接线。
- `integration.test.mjs`（Windows）：先用真实 `execa` + `.cmd` 假 `gh` 复现原始换行报错，再验证修复后的 provider 能拿到列表/计数，且 `gh` 缺失时返回失败对象而不是换行异常。
- 安装后可在 `plugin_manager` 里确认：`include:preset-project` 为 `active`；`include:forge-github` 为 `disabled`、`include:forge-github-win` 为 `active`。

## 已知限制

- `forge-github-win-fix/index.js` 是 0.3.0-rc.4 内置 `lib/index.js` 的拷贝 + 补丁（与 rc.3 的 `lib/index.js` 内容相同，rc.4 仍未修复）；DSH 升级后需要重新对照，或推动上游合入 `upstream-fix.patch`。
- 「代码评审」页仍受 `gh` 自身影响（未安装、未登录、网络/代理）。本修复只解决 Windows 参数换行问题。
- 团队 / 跨 AI 协同能力依赖对应宿主插件是否存在；没有时相应工具不可用。
- `plugins/cowork` 的 Kimi 真实车道需要 Kimi Work 运行时提供本机控制端点（或给 Kimi 配 API Key）；离线 `--demo` 只复现流水线机制，不代表真实模型效果。
- 未在其它 DSH 版本与 macOS/Linux 上实测。

## 许可

- 本仓库：MIT，见 [LICENSE](LICENSE)。
- `forge-github-win-fix/index.js` 基于 `@deepseek-ai/dsh-experimental-forge-github`（MIT，Copyright (c) 2026 DeepSeek）修改，原许可随附于 [forge-github-win-fix/LICENSE.upstream](forge-github-win-fix/LICENSE.upstream)。
