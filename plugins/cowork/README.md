# Cowork · DSH × Kimi 双模型协同工作台

> 你给一个任务，DSH 与 Kimi 同时开工：先按类型与重要度把任务拆成加权子任务，两侧并行产出，
> 再按「子任务重要度 × 模型能力权重」打分仲裁，最后把胜出内容与落选方的独到内容融合成一份终稿。

这不是「两个模型各写一遍让你自己挑」，而是一条可复现的流水线：

- **分工有依据**：DSH 偏工程实现、代码审查、结构化分析；Kimi 偏长文通读、中文写作、资料归纳、翻译润色。
- **权重可解释**：每个子任务都有类型、重要度和两侧权重，报告里逐项列出，可调。
- **失败可降级**：任意一侧挂掉，另一侧独立完成，结果标注「单侧产出」，不会整条流水线崩。
- **离线可演示**：没有任何 API Key 时，`--demo` 用内置 mock 车道跑完整流程，用来验收机制本身。
- **可溯源**（v0.2）：每次运行都落 `trace.json` / `TRACE.md`，写清谁参与了哪个子任务、用了哪个模型、回复指纹是多少、有没有被采纳。
- **会自愈**（v0.2）：Kimi 缺席/受损、车道探测失败、索引坏了、预算超过墙钟，都先暂停再修复，修不好才报错。

---

## 1. 三十秒上手（离线，不需要 Key）

```bash
cd cowork
node cli.mjs --demo "帮我规划智能眼镜项目：1. 梳理竞品与需求；2. 实现离线识别核心代码；3. 写一篇中文总结报告"
```

你会看到：计划表（每个子任务一行，含类型与两侧权重）→ 两侧进度 → 仲裁结果 → 融合终稿 →
「分歧与取舍」表 → 产物目录（`.cowork/runs/<runId>/final.md` 与 `report.md`）。

看网页版：

```bash
node server.mjs          # 打开 http://127.0.0.1:8788
# 或双击 start.bat
```

> 需要 Node 20+（DSH 桌面版自带 Node，在 `~/.dsh/dsh-runtimes/.../node/bin/node.exe`，或用 `load_workspace_dependencies` 查路径；不在 PATH 时用它的绝对路径运行 `node cli.mjs --demo "任务"`）。

## 2. 真正双模型跑起来

设置两侧的 Key（**只从环境变量或本地文件读取，绝不写进配置文件的示例里**）：

```powershell
# PowerShell（当前窗口有效）
$env:DEEPSEEK_API_KEY = "sk-..."    # DSH 侧，模型 deepseek-chat
$env:MOONSHOT_API_KEY = "sk-..."    # Kimi 侧，模型 kimi-k2-0905-preview

# 永久生效
[Environment]::SetEnvironmentVariable("DEEPSEEK_API_KEY", "sk-...", "User")
[Environment]::SetEnvironmentVariable("MOONSHOT_API_KEY", "sk-...", "User")
```

```bash
node cli.mjs --doctor            # 先体检：配置来源 + 两侧可用性 + 模型名
node cli.mjs "把这份会议纪要整理成执行摘要，并给出三项风险"
```

`--doctor` 会明确告诉你缺哪个环境变量、哪一侧 401、哪一侧网络不通；两边都不可用时退出码为 1。

### 换模型 / 换厂商

两侧都是 **OpenAI 兼容** 车道，改 `cowork.config.json` 即可，例如：

```json
{
  "sides": {
    "kimi": {
      "label": "Kimi",
      "role": "长上下文通读、中文写作、资料归纳",
      "lane": {
        "type": "openai",
        "baseUrl": "https://api.moonshot.cn/v1",
        "model": "kimi-latest",
        "apiKeyEnv": "MOONSHOT_API_KEY",
        "maxTokens": 12000,
        "timeoutMs": 240000
      }
    }
  }
}
```

任何 OpenAI 兼容端点（DeepSeek、Moonshot、通义、智谱、本地 Ollama / vLLM）都能当一侧；
`apiKeyFile` 可指向一个只存 Key 的文件（相对路径以配置文件目录为基准）。

## 3. 两个专属模式：Cowork 协同 / Cowork 创造

安装一次，DSH 的模式选择器里会多出两个模式，其他模式不受影响：

| 模式 | 基于 | 工具面 | 什么时候用 |
|---|---|---|---|
| **Cowork 协同** | 内置 PTC 预设 | `run_code` 程序化调用 + fs/搜索/计划/子代理等完整工具面 | 代码实现、分析、长文整理、日常交付：先写一个 PTC 程序收集材料，再交给流水线 |
| **Cowork 创造** | 创造模式（Cordis） | `tool_cordis` 运行时检查 + 插件/预设开发技能 + 插件管理器 + 同一套 `cowork_*` | 造 DSH 插件 / Agent 预设 / Cordis 组合，并写中文文档、说明与安装/回滚路径 |

两者**共用同一套引擎与权重配置**（同一份 `lib/`、同一份 `cowork.config.json`、同样的 4 个 `cowork_*` 工具、同样的产物目录），
区别只在「工具面」与「模式人格」：协同模式偏执行与验证，创造模式偏造物与文档。

### 零 Key 默认：DSH 账号模型 + Kimi Work 本机控制

v0.3 起，Cowork 模式默认配置 `cowork.mode.json` 使用：

| 侧 | 车道 | 说明 |
|---|---|---|
| DSH | `host-llm`（`deepseek-account` / `deepseek-flash`） | 使用 **DSH 自己的登录账号** 调模型，不需要 `DEEPSEEK_API_KEY` |
| Kimi | `kimi-control`（`control.v1`） | 连接**正在运行的 Kimi Work**，复用当前登录态与当前模型；不操作窗口、不使用 OCR，不需要 `MOONSHOT_API_KEY` |

前提是 DSH 已登录、Kimi Work 正在运行且已发布本机控制端点。车道每次调用都会从 `endpointFile` 指向的 `state-root.lock` 动态读取临时端点和令牌，不写死端口或令牌。
`cowork.mode.json` 不再写死路径：端点按 `sides.kimi.lane.endpointFile`（可留空）→ `KIMI_CONTROL_ENDPOINT_FILE` → `DAIMON_CONFIG_PATH` → `KIMI_SHARE_DIR` → 默认 `~/.kimi/daimon/agents/main/state-root.lock` 的顺序解析。**不要复制、提交或分享 `state-root.lock`，其中含本机访问令牌。**

`kimi-control` 的隔离与权限约束：

- 每次调用创建独立会话，`activate: false`，不抢占当前窗口；
- 只接受同一 `conversationKey + turnId` 的完成事件，不读取历史消息；
- 只提取可见正文，过滤思考与工具部分；
- 默认 `permissionMode: "manual"`，并通过会话指令限制为纯文本任务；需要文件或工具操作时不要把它当自动化执行车道；
- 初始化或调用失败会如实报错，**不会静默降级成 mock**。

覆盖优先级：**项目里的 `cowork.config.json` > 插件目录的 `cowork.mode.json` > 内置默认值**（深合并，只写要改的字段）。例如改用 Moonshot API：

```json
{ "sides": { "kimi": { "lane": { "type": "openai", "apiKeyEnv": "MOONSHOT_API_KEY" } } } }
```

**第一次使用检查清单（重启 DSH 后）**：

1. 新建会话，模式选 **Cowork 协同**（或 Cowork 创造）；
2. 先问一句「cowork 状态」：Kimi 侧应显示 `kimi-control`、`control.v1` 和「无窗口 / 无 OCR」；DSH 侧应显示 `host-llm` 与可用 provider；
3. 再提交任务。Kimi 窗口不会被聚焦或自动输入，这是正常现象；
4. 跑完查看产物目录中的 `trace.json` / `TRACE.md`：两侧参与度、回复指纹、采纳情况与会话/轮次标识都可核查。

若 DSH 侧显示「宿主 llm 未注册 provider」或缺服务，先确认 DSH 已登录且模型能正常对话；仍不行就在项目里放 `cowork.config.json` 覆盖成 API 车道。

### 旧桌面车道的定位

`promptbridge` 仍保留为**显式回退**，但不再是默认方案。旧版依赖窗口焦点、逐字输入和 OCR，可能读到历史内容或错误窗口；`kimi-control` 用独立会话和轮次标识取代了这套易脆流程。
只有明确需要旧桌面桥时才使用 `config.desktop.example.json`；运行期间需保持窗口可用，并遵守该示例自己的标记与预算约束。

### 每个任务一个单独文件夹

输出布局已改为 **一个任务一个文件夹**：`<outputDir>/<任务标题>-<runId>/`，里面直接是 `plan.json / results.json / merges.json / final.md / report.md / run.json`，
不再套一层 `runs/`。`index.json` 仍在 `<outputDir>/` 根上，`--list-runs` / `--show` / 网页历史都从索引里找 `outputDir`，旧布局也兼容。
关闭方式：`output.perTaskFolder: false`。

### Kimi 的三种接入方式

| 路线 | 配置 | 现象 | 适合 |
|---|---|---|---|
| Kimi Work 本机控制（默认） | `lane.type: "kimi-control"` | 后台连接当前客户端，独立会话、按轮次取回正文，**不打开或聚焦窗口** | 已登录 Kimi Work，希望免 Key、稳定协同 |
| Moonshot API | `lane.type: "openai"` + `MOONSHOT_API_KEY` | 后台 HTTP 调用，**不打开任何窗口** | 需要独立 API 配额或指定 API 模型 |
| 旧桌面桥（显式回退） | `lane.type: "promptbridge"` + `targetId: "kimi-code"` | 打开/聚焦窗口、逐字输入、OCR 读回 | 明确需要旧桌面自动化时 |

本机控制与 API 路线都不需要操作 Kimi 窗口。DSH 侧可继续使用 `host-llm` 账号车道；如果改成 API，则另需 `DEEPSEEK_API_KEY` 或相应厂商凭证。

### 排查：为什么「没看到 Kimi 窗口动，结果就出来了」

1. 默认 `kimi-control` 和 `openai` 都是后台调用，没有窗口动作，这是正常现象；
2. 在模式里问「cowork 状态」/调 `cowork_status`，确认 Kimi 侧车道类型、模型与可用性；
3. 如果 `kimi-control` 不可用，确认 Kimi Work 正在运行、`endpointFile` 指向本机当前的 `state-root.lock`，然后重试；不要手工复用旧令牌；
4. 只有显式使用 `promptbridge` 才应看到窗口操作；如果对话里没有产物，检查实际产物目录和运行报告。

### 单侧不会再伪装成「融合结果」

`auto` 模式下只要有一侧不可用，`cowork_run` 会**直接报错中止**，并列出是哪一侧、为什么、怎么修——
不会再悄悄退化成「DSH 自己写完，看起来像双模型」。确实只要单侧时显式传 `allowSingleSide: true`（或配置 `fusion.allowSingleSide: true`），
此时终稿顶部会打「⚠ 本次不是双模型融合结果」横幅，报告里也会记一条警告。

| 工具 | 作用 |
|---|---|
| `cowork_run` | 跑完整协同流水线，返回最终稿 + 产物目录 + 统计 + **溯源段**；支持 `mode: "demo"` |
| `cowork_plan` | 只做离线启发式拆解，返回计划表（不调用任何模型） |
| `cowork_status` | 环境体检：配置来源、两侧车道与可用性、最近一次运行 |
| `cowork_runs` | 列出历史运行；传 `runId` 查看某次最终稿、参与度与产物（含 trace） |
| `cowork_doctor` | v0.2：只读体检（配置/车道/桌面前提/目录/索引/插件文件/locale/时间预算） |
| `cowork_repair` | v0.2：自愈修复（暂停留痕 → 参照上次正常 → 白名单修复 → 复检 → 重跑建议） |

### 一次性安装

```bash
node install.mjs --check     # 体检：profile、link 依赖、bundle 条目、node_modules 链接、预设行
node install.mjs --dry-run   # 预览将要做的事，不写文件
node install.mjs             # 安装（自动备份 profile 的 package.json）
node install.mjs --default   # 可选：把 Cowork 设为默认模式
node install.mjs --uninstall # 卸载（保留备份）
```

安装器只做三件事：profile 的 `package.json` 加一条 `link:` 依赖和一个 bundle 条目、在 `node_modules/@local` 建目录链接；
不调用包管理器、不碰项目文件，写入前备份、写后回读校验。装完**重启 DSH**，在模式选择器里选 **Cowork 协同** 或 **Cowork 创造**（下面是两者的区别）。

### Cowork 协同：先收集，再协同（PTC）

这个模式的工具面与内置 PTC 预设一致（含 `run_code`），和 `cowork_*` 的配合方式是：

- 要读很多文件、探多个配置、串多个工具调用 → 写**一个** PTC 程序一次做完，只返回精简摘要；
- 拿到材料后交给 `cowork_run`：Kimi 侧负责长文通读与中文成稿，DSH 侧负责实现、核查与结构化；
- 不要用一串零碎调用去"喂"任务；PTC 程序 + 一次 `cowork_run` 更快也更省上下文。

```js
// run_code 程序里：并行收集材料 → 一次性交给协同流水线
const [a, b] = await Promise.all([tools.read({ file_path: 'A.md' }), tools.read({ file_path: 'B.md' })])
const run = await tools.cowork_run({ task: '把这两份材料整理成给管理层的中文内参', mode: 'auto' })
console.log(run.text.slice(0, 1200))
```

### Cowork 创造：造物流程（工具面基于创造模式）

创造模式自带 `tool_cordis` 运行时检查、Cordis 插件/Agent 预设开发技能与插件管理器工具；Cowork 创造 在这个工具面上再挂 `cowork_*`：

1. **先读后造**：用 `tool_cordis`、技能和包 README 读清现有组合与 entry-list 方言，别猜行 id 和配置。
2. **按性质拆**：实现与组合接线留给 DSH 侧；插件 README、locale 文案、长文档审读交给 Kimi 侧，在计划里写明。
3. **大交付走流水线**：`cowork_run` 一次产出「插件代码 + 中文文档」；单文件补丁和问答直接做。
4. **按宿主方式验收**：manifest（`package.json` 的 `exports` / `files`）、entry-list YAML、locale JSON、技能路径、加载路径，逐项核对。
5. **给出安装/回滚**：改了哪些文件、要重启什么、怎么撤销；没验证过的（重启后效果、UI 渲染）要如实说明。

> 区分：创造模式的工具面**没有** `run_code`（PTC 工具执行器），它靠 `tool_cordis` + 开发技能造物；协同模式才有 `run_code`，靠一个程序批量收集再交付。

只想在某个项目里临时用、不想装模式？用第 1、2 节的 CLI / 网页版，三者共用同一套 `lib/` 引擎。

## 3.5 v0.2：Kimi 保底参与、全程溯源、出问题自愈

上一版有三个真问题，v0.2 就是冲着它们改的：

1. **看不见 Kimi 干活**：引擎按波次顺序消耗 `kimiMaxCallsPerRun`，重要子任务经常轮不到 Kimi；Kimi 失败/跳过只在 `warnings` 里留一句，终稿看不出谁写的。
2. **读到别的窗口也算成功**：桌面车道 OCR 没命中约定标记时会把屏幕上的其它内容当答案，直接写进终稿（实测出现过整篇乱码终稿）。
3. **出错只报一句**：车道、索引、配置、预算无论哪个坏掉，用户只得到一条错误，不会回到上次正常的配置去修。

### 3.5.1 权重：静态能力 × 历史证据 + Kimi 保底份额

- **保底份额** `weights.kimiMinShare`（默认 0.34）：按子任务**重要度质量占比**算，不是按调用次数。引擎先用
  `pickKimiSubtasks()` 排序：`重要度 = 子任务权重 × Kimi 亲和度`，自动跳过「Kimi 明显不占优」的工程/代码类子任务，
  按重要度依次入选，直到覆盖达标或预算用完。达不到份额时出 `belowTarget` 警告，并提示调大 `kimiMaxCallsPerRun`。
- **历史证据** `weights.evidence`（默认开，`influence: 0.25`）：同一插件版本的历史胜率做乘子，冷启动中性 0.5，
  乘子夹在 0.6–1.4。它只影响「这一块更信谁」，不替代内容评分。
- **可解释**：`explainWeights()` 现在返回 `cap / zh / evidence / evidenceWinRate / reliability / weight / final / reason`，
  报告里能直接读成「能力 0.62 · 中文 +0.12 · 证据 ×1.08（胜率 62%） · 可靠 1」。

### 3.5.2 溯源：每次运行三件套

| 产物 | 内容 |
|---|---|
| `trace.json` | 机器可读：`cowork-trace/v1`，runId / 模式 / 插件版本 / 配置指纹 / 两侧车道模型 / 逐子任务逐侧的 prompt 与回复 sha256、`requestId`、`conversationKey`、`turnId`、传输协议、字数、耗时、token、仲裁分、采纳方与 `attendance` |
| `TRACE.md` | 给人看：参与度判定 + 中文表格（子任务 × 权重 × 两侧参与 × 采纳 × 指纹短码）+ 逐侧明细 + 修复建议 |
| `trace-ledger.jsonl` | 跨运行追加，只留检索必需字段；自愈靠它找「同一插件版本上一次正常」 |

**参与度判定**（`attendance.verdict`）五种，`cowork_run` 返回文本固定带这一段，Kimi 0 次调用也会写清原因：

- `both-participated`：Kimi 调用全部可用且覆盖达标——正常融合；
- `kimi-degraded`：Kimi 有调用但部分失败，或覆盖低于保底份额——终稿带横幅 + 修复建议；
- `kimi-absent`：Kimi 一次都没调用或全部失败；
- `single-side`：本来只配了一侧；
- `kimi-not-needed`（v0.3.2）：任务级路由判定本轮不需要 Kimi，按策略单侧完成——不是故障，不触发自愈。

网页工作台：`GET /api/run/<runId>/trace` 直接返回该次 `trace.json`。

### 3.5.3 自愈：暂停 → 参照 → 白名单修复 → 复检 → 重跑

`cowork_doctor`（只读）检查配置、车道与运行前提：配置文件可解析、关键字段合法、两侧车道可用、产物目录可写、
`index.json` 可解析、插件主文件齐全、locale 键齐全、**Kimi 预算不超墙钟**。`kimi-control` 由能力探测确认；
只有显式使用 `promptbridge` 时才额外检查 python、桥目录、目标校准与窗口状态。

`cowork_repair` 做五件事：

1. 写 `paused-run.json` 暂停当前运行（已落盘的子任务结果不丢）；
2. 从 `trace-ledger.jsonl` 找同一插件版本最近一次「两侧都正常」的运行，比对配置指纹差异；
3. 只执行**白名单**动作：`rebuild-index`（按运行目录重建索引）、`cap-kimi-budget`（本次运行把 Kimi 调用数收敛到墙钟内）、
   `ensure-output-dir`、`clear-locks`、`reprobe-lanes`。**不改你的项目文件，也不改你的配置文件**；需要你改的项进 `needsHuman`；
4. 复检 doctor，返回 `configPatch`（例如 `{"limits":{"kimiMaxCallsPerRun":1}}`）与重跑提示；
5. 追加 `.cowork/repair-ledger.json`。

模式预置协议（`cordis.patch.yml`）已经写明：看到 `kimi-degraded / kimi-absent / single-side / 车道失败 / 工具异常`，
**立即暂停当前任务**，先 `cowork_doctor` 再 `cowork_repair`，修好后用同一任务重跑，并在最终答复里报告修了什么；
这一步**预授权、无需再问用户**，但修复动作受白名单约束。`kimi-not-needed` 是例外：它是路由主动跳过，**不跑自愈、不重跑**。

### 3.5.4 回退桌面车道（promptbridge）的两个关键修补

- **头尾双段截断**：正文保头 62% + 尾 38%，超长时插入省略说明，整体仍受 `pb.cli` 的 4000 字上限约束。
- **必须有约定标记**：读回内容里没有 `<<<COWORK>>>` 就判失败，避免把别的窗口 OCR 当答案。引擎侧另有回复可用性闸门。

### 3.5.5 怎么验证 v0.3

```bash
# 1) 全部单元测试与预设结构校验
for f in test/*.test.mjs; do node "$f" || exit 1; done
node scripts/check-preset.mjs

# 2) 离线跑一遍，看溯源三件套
node cli.mjs --demo "给训练平台写三条中文界面文案"

# 3) 模式里：先体检，再跑
#    cowork_doctor → cowork_run → 看返回里的「溯源」段 → cowork_runs{runId} 复核
```

真实 `kimi-control` 验收应同时检查：`attendance.verdict == "both-participated"`、Kimi 回复指纹非空、每次 `turnId` 不同、
`merge.adoptedSides` 包含 `kimi`。默认 `kimiMaxCallsPerRun: 2` 与 6 分钟时间预算是保守上限；实际延迟随任务与模型变化，
仍受 `cowork_run` 的 10 分钟总墙钟约束。

## 3.6 v0.3.2：任务级路由——这类任务不再拉 Kimi

Kimi 只在「它自己能拿到材料」的长上下文中文任务里上场。v0.3.2 在拆计划之前先做一次路由判定（`lib/routing.mjs`），
命中下面任一条就**只用 DSH 跑完整流水线**，判定记为 `kimi-not-needed`（按策略单侧，**不是故障**：不触发自愈，也不要求重跑）：

- **本地材料是唯一来源**：任务提到 docx / pdf / xlsx / 附件 / 工作区，且要短中文成品或字数受限的摘写——Kimi 车道没有文件工具，读不到原稿；
- **字数硬约束的中文成品**：`不超过 200 字` / `100 字以内` / `压缩到…字`——这类是确定性约束，DSH 单侧一次过的把握更高，引擎侧还有 `lib/output-constraints.mjs` 收口；
- **长中文原文已经贴在任务里**（默认 ≥ `routing.longContextChars` = 3000 中文字符）且交付物很短：再传给 Kimi 只是重复搬运；
- **熔断**：Kimi 最近 `window` 次里尝试 ≥ `minAttempts` 次、成功率低于 `minOkRate`（默认 6 / 3 / 34%），先跳过，避免「修复 → 重跑 → 再失败」的循环。

反选与强制：

```text
cowork_run { task: "...", kimi: "auto" }   # 默认：按上面的规则判定
cowork_run { task: "...", kimi: "off" }    # 本轮只跑 DSH
cowork_run { task: "...", kimi: "on" }     # 强制双模型（也覆盖熔断）
```

任务原文里写「不要用 Kimi」「只跑 DSH」等价于 `off`；写「必须让 Kimi 参与」等价于 `on`。
配置项在 `cowork.mode.json` / `cowork.config.json` 的 `routing` 段：

```json
{ "routing": { "kimiPolicy": "auto", "longContextChars": 3000,
  "circuitBreaker": { "enabled": true, "window": 6, "minAttempts": 3, "minOkRate": 0.34 } } }
```

判定结果会写进 `run.stats.routing`、`trace.json`、`TRACE.md`，`cowork_plan` 也会预先标注；`cowork_status` 显示当前策略与最近一次的路由结论。
如果任务只给了本地文件路径而没有贴正文，`use` 分支会附一条警告：两条车道都没有文件工具，请把正文放进 `task`，或直接传 `kimi:"off"` 让 DSH 用工具完成。

## 3.7 v0.3.3：重要度 + 权重占优——简单任务省 Kimi，重要任务双管齐下

v0.3.2 解决「Kimi 拿不到材料还硬要调」；v0.3.3 再解决「值不值得调」：

- **任务重要度**（`assessTaskImportance`，0..1）：从任务原文和计划规模打分。模型训练 / 训练平台 / 微调 / 评测 / 上线 / 迁移 / 论文 / 系统设计 / 用户强调「重要、关键、务必」等提高分数；润色、压缩、摘要、简介、表格、草稿、单步小改等降低分数。默认 `高 ≥ 0.68`、`低 ≤ 0.45`。
- **权重占优**（`assessKimiDominance`）：用引擎实际的 `sideWeights` 公式（能力 + 中文加成 + 历史证据）逐子任务算分，得到「Kimi 胜出子任务的权重占比」。默认阈值 `dominance.minKimiShare = 0.45`：低于它说明大部分子任务 DSH 占优。
- **决策**：
  - 重要度高 → **强制 Kimi 至少参与一个子任务**（`forceKimi`），即使 DSH 占优；这就是「模型训练这类任务双管齐下」；
  - 重要度低 **且** DSH 占优 → **跳过 Kimi**（判定 `kimi-not-needed`，不触发自愈）；
  - 其余情况（Kimi 占优、占比接近、中等重要度）→ 保留 Kimi。

优先级从高到低：任务里明确「不要用 Kimi」/ `routing.kimiPolicy=never` → 本地材料与字数硬约束（v0.3.2 规则）→ 重要度强制 → 熔断 → 权重占优 → 默认。也就是说，**本地文件读不到、或字数硬约束这类确定性任务仍会跳过 Kimi**，重要度只在「材料可传、约束不硬」的任务上决定是否双管齐下。

示例：

```text
"根据大创书完成项目简介（200 字以内）"        → 重要度 0.10（低），字数约束 → 跳过 Kimi
"实现一个 CSV 解析函数并补两个单测"           → 重要度 0.35（低），DSH 占优 → 跳过 Kimi
"搭建模型训练平台：数据清洗/训练/评测/上线"    → 重要度 0.90（高），DSH 占优 → 强制 Kimi 参与
"帮我规划智能眼镜项目：竞品/代码/中文总结"      → 重要度 0.40，权重接近 → 保留 Kimi
```

配置（`cowork.mode.json` / `cowork.config.json`）：

```json
{ "routing": {
  "importance": { "highThreshold": 0.68, "lowThreshold": 0.45, "forceKimi": true },
  "dominance": { "minKimiShare": 0.45 }
} }
```

`forceKimi: false` 可关闭「重要任务强制」；`minKimiShare` 越低越容易判定 DSH 占优。路由结论（重要度分数/等级、Kimi 权重占比、是否强制）会写进运行输出、`trace.json`、`TRACE.md` 与 `run.report.md`。

## 4. 它是怎么工作的

```
任务文本
  │
  ├─ ① 拆解：LLM 规划（可用时）→ 失败/关闭时用启发式清单解析
  │    产出：子任务[]（id / kind / weight 1..5 / dependsOn / zhOutput）
  │
  ├─ ② 权重：能力矩阵 + 中文加成 + 历史证据乘子 → 归一化成两侧权重（和=1）
  │    DSH：coding .82 / review .78 / analysis .72；Kimi：long_context .92 / writing .85
  │    v0.2 还会先挑出 Kimi 负责的子任务（重要度 × 亲和度，保底 kimiMinShare=0.34）
  │
  ├─ ③ 并行：按 dependsOn 分波次，波次内 runPool 并发；DSH 全程参与，Kimi 只跑入选子任务
  │    （预算 kimiMaxCallsPerRun + 墙钟 kimiTimeBudgetMs 双约束，跳过的写进溯源而不是刷 warnings）
  │    单侧失败 → 记录 SideResult{ok:false,error}，另一侧继续
  │
  ├─ ④ 评分：LLM 评审（可用时）+ 启发式兜底（完整性/结构/任务相关/中文表达四维）
  │
  ├─ ⑤ 仲裁：finalScore = score × (1 - influence + 2·influence·sideWeight)，influence 默认 0.35
  │
  ├─ ⑥ 融合：胜出正文为主 + 落选方「独有块」按相似度阈值嫁接（默认 <0.55 收录）
  │    重要度越高，嫁接预算越大：maxGrafts = 2 + round(weight)，夹取 [2, 8]
  │
  ├─ ⑦ 终稿：有合成车道时再合成一篇连贯中文终稿；否则确定性拼装
  │    v0.2：合成侧按参与度判定来选（Kimi 本轮坏了就用 DSH），合成结果同样过质量闸门
  │
  └─ ⑧ 溯源：trace.json + TRACE.md 落盘，trace-ledger.jsonl 追加；判定不是 both-participated
       就打横幅并给出 cowork_repair 的修复建议
```

### 关于权重的两条明确结论

1. **子任务重要度不乘进两侧权重**：同一子任务上两侧共享同一个重要度常量，乘进去不改变胜出方，只会让报告更难解释。
   它真正影响的是：终稿章节排序、嫁接预算、报告展示。
2. **能力权重只决定「这一块更信谁」**，内容质量仍由评分决定：finalScore 是二者的乘积形式，
   `fusion.capabilityInfluence` 控制「能力偏好」的强度（0 = 纯看内容质量，1 = 能力几乎决定一切）。

## 4.1 长文怎么省钱：上下文蒸馏（DSH 读、Kimi 写）

Kimi 侧按 token 计费，长上下文还会拉低精度；DSH 侧读中文长文更稳。所以引擎在**发给 Kimi 之前**先做一层蒸馏：

- `context.enabled`（默认 true）：开关；
- `context.forSides`（默认只对 Kimi）：只给 Kimi 压缩，DSH 侧永远读原文；
- `context.thresholdChars`（默认 6000）：提示词超过这个长度才压缩，短任务直通；
- `context.budgetChars.kimi`（默认 4000 字符）：压缩后的硬上限；
- `context.mode`：`heuristic`（纯离线抽取：数字、约束、引用、与子任务关键词相关的单元）/ `llm`（用 DSH 侧模型写简报）/ `auto`（有 prep 车道就先 LLM，失败回退 heuristic）；
- `context.prepLane`：做压缩的侧（默认 DSH）。

压缩产物是结构化简报（任务目标 / 必守约束 / 关键事实与数字 / 材料要点 / 原始引用锚点），不是简单截断——数字、单位、约束、路径、代码块优先保留。
效果可度量：`run.stats.compression` 记录输入字数、发送字数、节省比例、token 节省与**命中率**（子任务关键词在简报中的覆盖比例），
运行报告有「上下文压缩」一节，事件流里有 `prep` 事件（含 inChars / outChars / coverage）。

实测（demo 车道，1.9 万字材料、5 个子任务、heuristic 模式、预算 2500 字）：

| 指标 | 数值 |
|---|---|
| Kimi 侧累计发送 | 96,677 字 → **5,404 字**（省 94.4%） |
| 估算 token | 43,139 → **2,463**（省 40,676） |
| 命中率 | **100%**（子任务关键词全覆盖） |
| 单次提示 | 约 19,300 字 → 989~1,223 字 |

也就是说 Kimi 每次只读约 1/17 的材料，关键数字（92.4%、200ms、120 万、2026 Q2）与 4 条硬约束全部保留。真实 API 车道同样走这条蒸馏路径。

调法：

- 更省：`budgetChars.kimi` 降到 2000~2500；
- 更准：升到 6000~8000，或把 `mode` 设成 `llm` 让 DSH 写更聪明的简报；
- 完全离线/可复现：`mode: "heuristic"`；
- 建议只压缩 Kimi 侧；把 DSH 加进 `forSides` 通常不划算（DSH 读长文本来就更稳）。

搜索顺序：`--config <路径>` → 环境变量 `COWORK_CONFIG` → `./cowork.config.json` → `./.cowork/config.json` → 内置默认值。
样例见 `config.example.json`，完整默认值见 `lib/config.mjs` 的 `DEFAULT_CONFIG`。

| 字段 | 默认 | 说明 |
|---|---|---|
| `sides.dsh` / `sides.kimi` | 见样例 | `label`、`role`（写进 system prompt）、`lane` |
| `lane.type` | `openai`（CLI 内置默认）；`kimi-control`（Cowork 模式的 Kimi 默认） | `openai` / `host-llm`（DSH 账号模型）/ `kimi-control`（Kimi Work 本机控制）/ `promptbridge`（旧桌面回退）/ `command` / `mock` |
| `lane.baseUrl` / `model` / `apiKeyEnv` | 见样例 | OpenAI 兼容端点与 Key 环境变量 |
| `lane.endpointFile` / `permissionMode` | 本机 `state-root.lock` / `manual` | `kimi-control` 动态读取端点；令牌不会写入配置或日志 |
| `weights.capability[side][kind]` | 见样例 | 9 类任务的能力分（0..1） |
| `weights.zhBoost` | `{dsh:0, kimi:0.12}` | 要求中文产出时的加成 |
| `weights.minWeight` / `maxWeight` | `0.05` / `5` | 归一化后的上下限 |
| `fusion.capabilityInfluence` | `0.35` | 能力偏好强度（0..1） |
| `fusion.graftThreshold` | `0.55` | 落选方内容相似度低于它才嫁接（越低收得越多） |
| `fusion.blendScoreGap` | `0.08` | 分差小于它视为「两侧接近」，做互补合并 |
| `fusion.synthesize` / `synthSide` | `true` / `null` | 是否用模型合成终稿；null = 自动挑可用侧 |
| `planner.mode` | `auto` | `auto` / `llm` / `heuristic` |
| `judge.mode` | `auto` | `auto` / `llm` / `heuristic` |
| `limits.concurrency` | `3` | 同时进行的子任务数 |
| `limits.maxSubtasks` | `8` | 子任务数量上限（1..24） |
| `output.dir` | `.cowork` | 产物目录 |
| `demo.enabled` | `false` | 为 true 时 `auto` 会被强制成 `demo` |

常见调法：

- 想让 Kimi 更重：提高 `weights.capability.kimi` 或 `weights.zhBoost.kimi`；
- 想让内容质量压倒能力偏好：把 `fusion.capabilityInfluence` 调到 0.1~0.2；
- 想多收落选方的补充：`fusion.graftThreshold` 调到 0.45 左右；
- 想更快更省：`limits.maxSubtasks` 降到 3~4、`limits.concurrency` 提到 4~5。

## 6. 三个入口

### 命令行 `cli.mjs`

```bash
node cli.mjs "任务文本" [--demo|--mock] [--config 路径] [--out 目录]
              [--json] [--quiet] [--doctor] [--sides dsh,kimi]
              [--planner heuristic|llm] [--concurrency N] [--no-synth]
              [--list-runs] [--show RUNID] [--help]
```

退出码：成功 `0`，参数错误 `2`，运行失败 `1`。`--json` 输出机器可读摘要，适合脚本/定时任务。

### 网页工作台 `server.mjs`

默认 `http://127.0.0.1:8788`（被占用自动 +1 并打印实际地址）。一屏完成：输入任务 → 看计划与两侧实时进度 → 看融合终稿 → 复制/下载 Markdown。

| 路由 | 说明 |
|---|---|
| `GET /` | 工作台界面 |
| `GET /api/status` | 两侧可用性体检 |
| `POST /api/run` | `{task, mode}` → `{runId}`，后台执行 |
| `GET /api/run/:id/events` | SSE 事件流（带序号，支持 `Last-Event-ID` 断线补发） |
| `GET /api/run/:id` | 运行结果 |
| `GET /api/runs` | 历史运行索引 |

`mode` 只有三个值：`auto`（真实车道）、`demo` / `mock`（两侧 mock，离线）。

### 专属模式（`index.js` + `cordis.patch.yml`）

见第 3 节。两个模式共用这个插件入口，只在该模式的会话内注册工具，不影响其他模式；相对产物目录与配置路径优先按会话工作目录解析，拿不到时退回插件目录，绝对路径原样使用（同一基目录下的 `../` 越界会被拒绝）；单次运行 10 分钟超时；异常统一转成中文错误文本，不会让 DSH 崩。

## 7. 产物长什么样

```
.cowork/
  index.json                 # 历史运行索引（CLI/网页共用）
  runs/<runId>/
    plan.json                # 计划：子任务、类型、重要度、两侧权重
    results.json             # 两侧原始产出与耗时/token（keepRaw 可关）
    merges.json              # 仲裁结果、嫁接块、取舍说明
    final.md                 # 融合终稿（可直接交付）
    report.md                # 运行报告：权重表、逐项分数、胜出方、耗时、token
    run.json                 # 运行摘要
```

`report.md` 里能直接回答三个问题：这块为什么是它赢？两边差多少？这一趟花了多少 token？

## 8. 测试与验收

在普通终端中逐文件运行全部测试，并校验预设结构：

```bash
for f in test/*.test.mjs; do node "$f" || exit 1; done
node scripts/check-preset.mjs   # 应输出 PRESET_OK
```

| 文件 | 覆盖 |
|---|---|
| `config.test.mjs` | 默认值、深合并、夹取、配置搜索、坏 JSON 降级 |
| `weights.test.mjs` | 能力取值、归一化和为 1、中文加成、长文/编码偏好 |
| `plan.test.mjs` | 清单拆解、通用模板确定性、id/权重/依赖清洗、JSON 容错、渲染 |
| `fuse.test.mjs` | 相似度、分块、加权仲裁、嫁接、单侧/双侧失败降级、无合成拼装 |
| `lanes.test.mjs` | demo、mock、OpenAI、command、旧工具车道、未知类型与并发池 |
| `kimi-control.test.mjs` | 能力检查、独立会话、turnId 匹配、正文过滤、提前到达事件与错误事件 |
| `engine.test.mjs` | 全流程、产物落盘、硬门禁、宿主车道、上下文蒸馏、预算与输出目录 |
| `plugin.test.mjs` | 插件注册 6 个工具及主要调用路径 |
| `trace.test.mjs` | 溯源、参与度、doctor、自愈与 `kimi-control` 配置合法性 |
| `preset.test.mjs` | 预设结构、安装/幂等/卸载/备份、Windows 目录链接与 dry-run |

本次交付复验结果：**100 通过 / 0 失败 / 0 跳过**，预设校验为 `PRESET_OK`。
真实连接另完成 1 次哨兵问答（4794 ms，严格返回 `KIMI_CONTROL_OK`）和 3 次完整 Cowork 流水线验收；
三次均为 `both-participated`、回复指纹非空、`turnId` 互不重复且 Kimi 内容被采纳。**这三次的 DSH 侧为 mock，只验证 Cowork 引擎与真实 Kimi，不代表 DSH `host-llm` 宿主账号车道已完成实机验收。**

## 9. 故障排查

| 现象 | 原因与处理 |
|---|---|
| `两侧模型都不可用` | 先 `--doctor`；确认 DSH 凭证/宿主服务和 Kimi Work 本机控制通道，或用 `--demo` 验证机制。 |
| `401 / 403` | API Key 无效或无该模型权限；本机控制端返回 401/403 时应重新读取当前端点文件，不复用旧令牌。 |
| 单侧一直超时 | 调大 `lane.timeoutMs`；Kimi 长文任务建议 ≥240s。 |
| `kimi-control` 不可用 | 启动并登录 Kimi Work，核对 `endpointFile`；用 `cowork_status` / `cowork_doctor` 查看缺失能力或连接错误。 |
| `spawn EPERM` | 当前环境禁止子进程。`command` / `promptbridge` 需普通终端；`openai` 与 `kimi-control` 不依赖该子进程路径。 |
| 端口被占用 | server 自动 +1 并在日志里打印实际地址。 |
| 跑完没看到 Kimi 窗口动 | 默认 `kimi-control` 和 API 都是后台车道，没有窗口动作，属正常；看 `trace.json` 验证真实参与。 |
| 旧桌面桥报「未找到窗口」 | 仅在使用 `promptbridge` 回退时适用：启动客户端并检查目标校准；更推荐切回 `kimi-control`。 |
| 回答里没有跑流水线 | 在对话里直接说「用 cowork_run 重跑」，并检查产物目录与运行报告。 |
| 结果太空泛 | 把任务写具体（目标/对象/交付物/约束），或把 `limits.maxSubtasks` 提到 6~8。 |
| 模式装不上 | 先跑 `node install.mjs --check`；确认 profile 的 bundles 含 `@local/cowork`、目录链接存在；改过 profile 后重启 DSH。 |

## 10. 设计取舍与已知限制

- **默认走 Kimi Work 本机控制**：依赖正在运行且兼容 `control.v1` 的客户端；客户端退出或能力缺失时如实不可用，不伪造 mock 产出。
- **旧桌面桥仅作显式回退**：窗口校准与 OCR 慢且脆，不再是推荐路径。
- **不用流式 token 进度**：进度粒度是「子任务/单侧完成」；`kimi-control` 只接收本轮最终完成事件。
- **不做跨运行记忆**：每次调用使用独立会话；产物留档可回看，需要跨任务材料时显式提供上下文。
- **启发式评分只做兜底**：没有评审模型时偏保守；需要模型评审时配置 `judge.mode` 与相应车道。
- **demo 模式跳过终稿合成**：mock 仅用于机制演示；真实车道保持正常融合路径。

## 11. 目录结构

```
cowork/
  cli.mjs                 命令行
  server.mjs              本地网页 + SSE + 历史索引
  index.js                DSH 插件入口（6 个 cowork_* 工具）
  cordis.patch.yml        Cowork 协同 / Cowork 创造两个预设
  cowork.mode.json        模式默认：host-llm + kimi-control
  install.mjs             安装 / 卸载 / 体检脚本
  scripts/check-preset.mjs 预设结构校验
  ui/                     工作台前端（无 CDN）
  lib/
    engine.mjs            编排：计划 → 并行 → 仲裁 → 融合 → 落盘
    config.mjs            配置加载与归一化
    trace.mjs             指纹、turnId、采纳与参与度溯源
    selfheal.mjs          体检与白名单修复
    lanes/                openai / host-llm / kimi-control / promptbridge / command / mock
  test/                   node:test 用例
  config.host-llm.example.json 零 Key 本机控制配置样例
  CONTRACT.md             模块契约
```

---

## Kimi 的能力请求（COWORK-TOOLS）

Kimi 车道（kimi-control / promptbridge）运行在 Kimi 客户端里，**没有 DSH 工具权限**。为了让 Kimi 工作时也能用上 DSH 的能力，v0.3 增加了单向契约 + 执行回路：

1. Kimi 侧系统提示里列出**真实可点名的工具名**（pwsh / read / glob / grep / write / edit / web_fetch / web_search / skill / notebook_*）。
2. Kimi 需要时在正文末尾写：
   ```
   COWORK-TOOLS
   - tool: pwsh
     args: {"command":"Get-ChildItem ..."}
     why: 需要列出目录
   ```
3. `lib/engine.mjs` 的 `parseToolRequests()` 拆块（容忍代码围栏、OCR 残写、YAML 嵌套 args、key=value），`executeToolRequests()` 用 DSH 工具通道逐条执行（最多 3 条、结果截断 1200 字），把结果拼进提示词**再问 Kimi 一轮**要最终答案；第二轮失败保留第一轮答案。
4. 报告新增「**Kimi 请求的能力（由 DSH 执行）**」小节，逐条标 ✅ 已执行 / ⚠️ 执行失败 / ⚠️ 未执行，并给出结果摘要。

验收（子进程、真实 Kimi 调用）：Kimi 点名 `pwsh` → 执行 ✅ → 回喂后给出最终清单；见工作区 `notebook-plugin/kimi-loop-harness.mjs`。

> 改了 `lib/` 后需要重启 DSH 才会生效（插件在宿主进程内，模块会被缓存）。

---

想改行为？先看 `CONTRACT.md`（模块边界与签名），再看 `lib/engine.mjs`（编排）与 `lib/fuse.mjs`（仲裁与嫁接）。
调权重不用改代码，改 `cowork.config.json` 就够了。
