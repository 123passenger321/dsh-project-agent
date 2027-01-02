# plugins/ · 自写自动化工作台插件

这套插件是项目总管配套的「自动化工作台」，都在仓库里以 DSH bundle 形式提供，按需安装即可（不用全装）。与 DSH **0.4.0-rc.2** 对齐（0.4.0-rc.2 上自写插件均 active；旧的内置 `forge-github` Windows 修复已由官方合并，不再需要单独修复包）；不同版本的行为以 DSH 自身为准。

**首选搭配**：`notebook`（笔记本）、`aside`（插话）、`insight-radar`（疑点雷达）、`capability-guard`、`resume-guard`、`stuck-guard`、`token-lean`、`context-packer`、`github-downloader`；做代码评审页时加 `review-auto`（依赖 `preset/` 的「项目总管」预设）。

## 怎么安装

- 在 DSH 插件页（Plugins → 添加插件）选择下表的「安装目录」；或
- 在支持 `plugin_manager` 的会话里：`plugin_manager({ action: 'install_bundle', target: '<仓库绝对路径>/plugins/<slug>' })`。

注意两个「子目录即 bundle」的例外：
- `promptbridge` → 安装 `plugins/promptbridge/dsh-plugin`（Python 包 `pb/` 在旁边，不能只拷走 dsh-plugin）；
- `xiaotie` → 安装 `plugins/xiaotie/plugin`（悬浮贴脚本 `overlay/` 在旁边）。

其余目录根即 bundle。没装的插件对应工具不可用，不影响项目总管本体和其它插件。

## 目录

### 质量与自愈
| 目录 | 作用 |
|---|---|
| `capability-guard` | 能力优先闸门：常驻「开工先匹配已装 skill/插件、阶段复检」的纪律，防长会话退化为裸手写 |
| `bugfix-guard` | 缺陷修复类指令先自查再动手；信息不足先反问（最多 3 问、附默认假设），提供 `/selfcheck`、`/clarify` |
| `contract-guard` | 运行时契约兜底 + 会话日志扫描/安全修复工具（`contract_guard_scan` / `contract_guard_status`） |
| `resume-guard` | 断点守护 v0.2：长任务异常中断时保存断点、有限次自动续跑；先检测外部阻塞（如 cowork 对方额度耗尽）并暂停询问；用尽后留下中文中断档案（`resume_guard_status`） |
| `stuck-guard` | 卡死自愈：模型重复工具调用/长时间停滞/输出复读时纠错、折叠重复段或取消卡死轮次 |
| `anti-hallucination` | 抗幻觉闸门 v0.2：常驻证据纪律、工作区知识包自动注入、会话证据账本、交付前 `evidence_audit`；事实类任务通过 `agent/request` 自动降温，支持可选 logprobs 阈值（当前 DSH provider 不返回时不伪造分数） |
| `session-doctor` | 会话日志体检与自愈：启动时扫描并修复损坏的会话日志，保留备份 |
| `insight-radar` | 疑点雷达 v1.5：任务内自学习、联网关注（GitHub/arXiv/HF/OpenAlex 等）、疑点/学习卡片提醒、内容分类与项目大局观 |

### 上下文与省 token
| 目录 | 作用 |
|---|---|
| `notebook` | 双方可写的长期笔记本 v1.2：每个模型步骤前注入，右侧栏可编辑；`notebook_reflect` 支持 changelog 式 updates/removes 迭代 |
| `context-packer` | 上下文打包器：把历史对话 + 本地文件压成一份上下文包（handoff） |
| `session-query` | 会话内查询：检索当前会话（含已压缩掉的）历史，只返回精简片段 |
| `session-search` | 对话搜索：按关键词查当前工作区全部历史会话，右侧栏面板 |
| `cost-saver` | 省钱（v3）：新 system 消息用 replace 覆盖上一条，避免系统提示每轮重复累积 |
| `clm-lite` | 一次性上下文压缩（实验；`clm_probe` / `clm_compact`） |
| `token-lean` | 常驻输出精简指令：每轮追加「token 至少 -35%、质量不降」约束 |
| `prompt-optimizer` | 一键提示词优化：把草稿改写成结构化可执行提示词（`optimize_prompt`） |
| `multi-command` | `/multi` 一次连续运行多个斜杠指令 |

### 发现与外部工具
| 目录 | 作用 |
|---|---|
| `github-downloader` | GitHub 下载（raw/API/zip/Release/Gist/git）+ 纯直连（2026-12-19 已移除 Clash 兜底，raw 失败自动改用 GitHub 官方 API）+ 工作痕迹 + 缺能力先搜后下/装（`github_ensure` / `github_skill_search` / `github_download` / `github_install`） |
| `plugin-scout` | 插件发现：按需求到插件市场/GitHub 检索候选、健康检查与评分、固定版本安装 |
| `promptbridge` | 桌面 AI 自动多轮对话桥（Python + Windows OCR）：`promptbridge_*` 工具；需 Python 3，可设 `PROMPTBRIDGE_PYTHON` |
| `ouroboros-skill` | 把 Ouroboros「规格优先」流程注册为 DSH 技能（需本机装 Ouroboros） |
| `cowork` | **Kimi 协同模板（可离线复现）**：DSH × Kimi 双模型流水线，按权重拆子任务、双车道仲裁融合、溯源与自愈；`node plugins/cowork/cli.mjs --demo "<任务>"` 离线复现；真实跑道要 Kimi Work 本机控制端点（`KIMI_CONTROL_ENDPOINT_FILE` / `KIMI_SHARE_DIR` / `DAIMON_CONFIG_PATH`，默认 `~/.kimi/daimon/agents/main/state-root.lock`）或 Kimi API Key（`MOONSHOT_API_KEY`）；安装本目录还会新增「Cowork 协同 / Cowork 创造」两个预设，并让项目总管的 `cowork-tools` 行自动启用 |
| `xiaotie` | 「小贴」桌面悬浮状态贴的 Host 插件（本地桥 + 状态 + 审批桥接）；Windows 桌面使用，可用 `DSH_XIAOTIE_NO_SPAWN=1` 关闭自动拉起 |

### 界面 / 效率
| 目录 | 作用 |
|---|---|
| `command-skill-toggles` | 输入框上方「指令」「技能」按钮：逐项开关、批量启停 |
| `aside` | 右侧「插话」：不进入主线上下文的旁支小对话 |
| `preview-browser` | 预览浏览器模式：文档预览全屏、缩放、底部多页面栏 |
| `tab-tearoff` | 右侧栏页签拖出为大浮窗、溢出滚动 |
| `draft-keep` | 切换会话时保住输入框草稿图片与附件 |
| `slash-advance` | 斜杠输入交互：`/` 出菜单、执行后重开菜单 |
| `slash-stack` | 指令像技能一样插入成可叠加文本，回车走 `/multi` |
| `bsb-right-only` | 把第三方 `dsh-better-sidebar` 的底部工作台并入 DSH 原生右侧栏（需先装 `dsh-better-sidebar`） |
| `review-auto` | 代码评审页空白会话在首条消息发送前自动切到「项目总管」预设（`preset-project`，已合并代码评审）；只处理被 `forgeReview` 保留的 blank 会话，普通新会话不受影响 |

## 说明

- `cowork` 的 `cowork.mode.json` 与示例配置已去掉本机路径：Kimi 控制端点按环境变量/默认位置解析；**不要提交或分享 `state-root.lock`**（含本机访问令牌）。
- `plugins/cowork` 里的 PTC 插件名已按 0.4.0-rc.2 更新为 `@deepseek-ai/dsh-tool-registry-ptc`（旧名 `dsh-tool-executor-ptc` 在该版本不存在）。
- 这些插件最初是围绕 DSH 0.3.0-rc.3/rc.4 写的本机增强，包含对 DSH 内部行为的补丁/钩子；升级 DSH 后可能失效，装前请先确认版本兼容。
- 每个插件保留其原有 README / 测试（如有）。个别原 README 里的示例路径已改成 `<本目录>`、`<you>` 等占位；代码里依赖本机位置的地方已改成环境变量/配置或常见默认值。
