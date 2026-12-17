# 提示词优化器 · @local/dsh-prompt-optimizer

给 DSH 输入框加一个「优化提示词」按钮：**一键把随手写的草稿改短、改明确**，并整段替换回输入框；10 秒内可以撤销。

## 变更记录

- **1.1.0**：输出改简洁——三段封顶（目标／要求／输出），没内容的段省略，总长 ≤ 原文 1.5 倍，占位最多 2 处；规则引擎同步收紧，工具描述与文案跟着改。
- 1.0.0：首版（四段式，偏长）。

## 按钮在哪

输入框工具栏**最左侧**，`+` 号按钮之后、模型选择器（`DeepSeek-V4.1-Flash · Max`）左边的空白处：

```
[ 优化提示词 ]  +   …            DeepSeek-V4.1-Flash Max ⌄   🎤   ↑
```

- 草稿为空，或输入框正处于提交中（`adjudicating / claimed / submitting / sending`）时按钮**禁用**（半透明、不可点）。
- 点一下：按钮变成「优化中」→ 完成后变成「撤销」，10 秒后回到「优化提示词」。
- 失败时按钮显示「重试」，鼠标悬停能看到具体原因。

## 它会做什么

把草稿改写成最多三段（没内容的段直接省略）：

1. **目标**：一行
2. **要求**：每条一行，最多 5 条，只写你提过的约束
3. **输出**：一行，交付形态与验收方式

保护性规则：路径、文件名、命令、代码、专有名词、数字**一律保留原文**；缺关键信息才用 `【待补充：…】` 占位（最多 2 处），**不编造需求**；总长不超过原文 **1.5 倍**——宁短勿长。

## 两种引擎（模型优先，规则兜底）

| 引擎 | 什么时候用 | 说明 |
|---|---|---|
| 模型（`engine: "model"`） | 宿主账号模型可用时 | 默认取「设置 → 模型」里的默认选择（`provider` / `model`），每次点击**额外发一次模型请求**；45 秒超时 |
| 本地规则（`engine: "rule"`） | 模型不可用 / 超时 / 返回空 | 抽出目标与硬性要求、补上验收，**原文完整保留在末尾**；按钮气泡会写明「本地规则整理」 |

模型调用走 DSH 自己的 llm 服务（`prepareCall` + `stream`），不需要额外 API Key。想换模型或调参，在 `cordis.patch.yml` 的行里加配置即可（不用改代码）：

```yaml
- insert:
    - id: prompt-optimizer
      name: '@local/dsh-prompt-optimizer'
      config:
        provider: deepseek-account
        model: deepseek-flash
        maxTokens: 2048
```

## 已知取舍（重要）

- **整段替换会移除草稿里的内联引用卡片**（`inputActions.setDraft` 的既定语义）。撤销只恢复**文字**，不恢复卡片。
- 优化期间如果你继续打字，结果**不会覆盖**你的新输入，按钮显示「草稿在优化期间被改动，结果未覆盖」。
- 每次点击确实会多花一次模型请求的额度；不想用就禁用插件（见下）。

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
| `index.js` | Host 半边：`/api/prompt-optimizer` 路由、模型调用与回落、`optimize_prompt` 工具 |
| `client.js` | 浏览器半边：`conversation.input.left` 按钮、状态机、撤销 |
| `cordis.patch.yml` | 安装时插入的插件行 |
| `locale/zh.json` · `locale/en.json` | 插件管理页里显示的名称与说明 |
| `package.json` | 清单：`dsh.bundle.patch` + `dsh.client` |

## 接口契约（自己排查时用）

- `GET /api/prompt-optimizer` → `{ ok, ready, provider, model, source, limits }`（就绪探针）
- `POST /api/prompt-optimizer { text }` → `{ ok, optimized, engine, changed, ms, note?, provider?, model? }`
- 失败 → `{ ok: false, code, error }`，`code ∈ EMPTY_TEXT / TEXT_TOO_LONG / INVALID_JSON / METHOD_NOT_ALLOWED / INTERNAL`

页面 `fetch('/api/prompt-optimizer')` 走的是 DSH Connection 的 exact Fetch 路由；如果返回 404，说明路由没注册上（插件行比 connection 服务先激活），确认 `index.js` 里注册包在 `ctx.inject(['connection'], …)` 内。
