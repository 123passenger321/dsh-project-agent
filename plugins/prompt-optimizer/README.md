# 提示词优化器 · @local/dsh-prompt-optimizer

给 DSH 输入框加一个「优化提示词」按钮：点一下，把随手写的草稿交给“提示词工程师”视角的模型，**补全、结构化、改写成一份可直接执行的提示词**，并整段替换回输入框；10 秒内可一键撤销。

## 变更记录

- **1.2.0**：重写改写策略——从“压缩成三段”改为“补全 + 结构化 + 可执行 + 原始信息零丢失”；新增硬信息保留校验（路径、数字、代码、专名等遗漏时自动让模型补一轮，仍缺失则补在文末）；完成后按钮旁直接显示“已优化 · N 段 · 原字数→新字数 · 10 秒内可撤销”，失败原因也直接显示，不再只藏在悬停提示里。
- 1.1.0：输出改简洁——三段封顶（目标／要求／输出），没内容的段省略，总长 ≤ 原文 1.5 倍，占位最多 2 处；规则引擎同步收紧，工具描述与文案跟着改。
- 1.0.0：首版（四段式，偏长）。

## 按钮在哪

输入框工具栏**最左侧**，`+` 号按钮之后、模型选择器（`DeepSeek-V4.1-Flash · Max`）左边的空白处：

```
[ 优化提示词 ]  +   …            DeepSeek-V4.1-Flash Max ⌄   🎤   ↑
```

- 草稿为空，或输入框正处于提交中（`adjudicating / claimed / submitting / sending`）时按钮**禁用**（半透明、不可点）。
- 点一下：按钮变成「优化中」→ 完成后变成「撤销」，旁边显示效果摘要，10 秒后回到「优化提示词」。
- 失败时按钮显示「重试」，旁边的提示直接显示具体原因。

## 它会做什么

它假设用户没学过提示词工程或语言学，负责替用户把需求写“专业”：

1. **补全**：在符合原意的前提下，补齐角色与背景（有明确帮助才写）、目标、背景与输入、要求与约束、执行步骤（复杂任务才写）、输出格式、验收标准；可以补通用的质量要求（先核对信息、说明假设、给出验证方法、高风险操作先确认等），**不编造用户没提过的业务事实、数据、文件、偏好或新需求**。
2. **结构化**：按需输出「目标 / 背景与输入 / 要求 / 执行步骤 / 输出格式 / 验收标准」小节，不写空标题、不凑段数；「验收标准」必须有。
3. **可执行**：把“做好一点 / 优化一下 / 帮我看看”这类空泛说法落成具体、可检查的要求；模糊指代写清楚；缺失关键信息时用一句“开始前如 X 不明确，请先向我确认”收口，而不是到处堆【待补充】。
4. **信息零丢失**：原文中的目标、事实、数字、路径、文件名、命令、代码、专有名词、约束、偏好、例子全部保留；允许润色、调整顺序、合并重复措辞，但不删减实质信息、不改变原意。
5. **宁清勿短**：质量优先于压缩。可以比原文更完整、更长，但不注水、不套客套话、不复读原文。

保护性校验：模型输出后会用确定性规则检查原文中的硬信息（代码块、行内代码、URL、路径、引号内名称、数字、英文标识符/文件名/命令）是否还在；有遗漏会自动发起一轮“把遗漏信息补回”的修复调用，仍缺失则追加在文末的「补充信息（原样保留）」小节，确保不丢。

## 两种引擎（模型优先，规则兜底）

| 引擎 | 什么时候用 | 说明 |
|---|---|---|
| 模型（`engine: "model"`） | 宿主账号模型可用时 | 默认取「设置 → 模型」里的默认选择（`provider` / `model`），每次点击**额外发一次模型请求**（遗漏硬信息时最多再补一轮）；45 秒超时；默认 `maxTokens: 4096` |
| 本地规则（`engine: "rule"`） | 模型不可用 / 超时 / 返回空 | 把原句完整分类到 目标 / 背景与输入 / 要求 / 输出格式，再补齐通用验收标准；原句信息全部保留，不再在末尾整段粘贴原文；按钮旁会写明「本地规则整理」 |

模型调用走 DSH 自己的 llm 服务（`prepareCall` + `stream`），不需要额外 API Key。想换模型或调参，在 `cordis.patch.yml` 的行里加配置即可（不用改代码）：

```yaml
- insert:
    - id: prompt-optimizer
      name: '@local/dsh-prompt-optimizer'
      config:
        provider: deepseek-account
        model: deepseek-flash
        maxTokens: 4096
```

## 已知取舍（重要）

- **整段替换会移除草稿里的内联引用卡片**（`inputActions.setDraft` 的既定语义）。撤销只恢复**文字**，不恢复卡片。
- 优化期间如果你继续打字，结果**不会覆盖**你的新输入，按钮旁显示「草稿在优化期间被改动，结果未覆盖」。
- 每次点击确实会多花一次模型请求的额度（多数情况 1 次，硬信息遗漏时最多 2 次）；不想用就禁用插件（见下）。
- 模型补充的通用质量要求属于提示词工程层面的补全，不是用户原话；如需严格只保留原意，可把 `systemPrompt` 配成自己的版本。

## 同一个实现也给 agent 用

插件同时注册了工具 `optimize_prompt`，参数 `text`，返回优化后的提示词与使用的引擎——和按钮是同一条代码路径，不会两套逻辑。

## 安装 / 关闭 / 卸载

```powershell
# 安装（指向 bundle 目录）
plugin_manager install_bundle target=<本目录>
# 关闭（按钮立即消失）
plugin_manager set_plugin target=include:dsh-prompt-optimizer enabled=false
# 彻底卸载
plugin_manager remove_bundle @local/dsh-prompt-optimizer
```

改完 `client.js` / `index.js` 后：`set_plugin` 关开一次即可热重载；宿主半边（`index.js`）若没生效，重启 DSH 一次。

## 目录

| 文件 | 作用 |
|---|---|
| `index.js` | Host 半边：`/api/prompt-optimizer` 路由、模型调用与修复补全、回落规则引擎、`optimize_prompt` 工具 |
| `client.js` | 浏览器半边：`conversation.input.left` 按钮、状态机、效果摘要、撤销 |
| `cordis.patch.yml` | 安装时插入的插件行 |
| `locale/zh.json` · `locale/en.json` | 插件管理页里显示的名称与说明 |
| `package.json` | 清单：`dsh.bundle.patch` + `dsh.client` |

## 接口契约（自己排查时用）

- `GET /api/prompt-optimizer` → `{ ok, ready, provider, model, source, limits }`（就绪探针）
- `POST /api/prompt-optimizer { text }` → `{ ok, optimized, engine, changed, ms, inputChars, outputChars, sections, note?, provider?, model? }`
- 失败 → `{ ok: false, code, error }`，`code ∈ EMPTY_TEXT / TEXT_TOO_LONG / INVALID_JSON / METHOD_NOT_ALLOWED / INTERNAL`

页面 `fetch('/api/prompt-optimizer')` 走的是 DSH Connection 的 exact Fetch 路由；如果返回 404，说明路由没注册上（插件行比 connection 服务先激活），确认 `index.js` 里注册包在 `ctx.inject(['connection'], …)` 内。
