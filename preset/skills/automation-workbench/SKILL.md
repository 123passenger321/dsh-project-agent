---
name: automation-workbench
description: 自写自动化工作台（DSH 本机插件套件）的使用与巡检指南：该什么时候用笔记本、能力闸门、断点守护、卡死自愈、会话体检、上下文打包、疑点雷达、省 token、运维体检 ops-audit、巡检自愈、插件发现、桌面 AI 桥。开工、长任务、巡检、排查故障时先读。
---

# 自动化工作台（automation-workbench）

「自动化工作台」是仓库 `plugins/` 下的一套自写 DSH 插件。本机装了就直接用（工具名以当前会话实际能看到的为准）；没装的跳过，不假设存在，也不影响项目总管本体。

## 按阶段选工具
- **开工前**：`notebook_list` 读长期规则；`capability_list` / capability-map 做能力匹配；`context_sources` / `context_build` 打包历史与本地材料；`session_query` / `session_search` 查历史对话；含糊需求先 `ask_user_question`，缺陷类先 `bugfix_clarify_check` / `bugfix_guard_status`。
- **三件常用件**：**笔记本**（`notebook_add` / `notebook_list`）只记纲领性规则与偏好，每步自动注入；**插话**（aside，右侧小对话）放旁支问题，读写独立、不污染主线上下文；**疑点雷达**（`insight_doubt` / `insight_learn` / `insight_watch` / `insight_status`）记疑点、学习卡片与联网关注，怀疑或不确定时先记一条。
- **执行中**：用当前模式工具并行读取/检索、合并命令或脚本批量读写验；长任务 `todo_write` + `goal`；续跑先看 `resume_guard_status`；被 stuck-guard 拦截（重复调用/原地打转）就换路线；上下文紧张用 `/compact` 或 `clm_probe` / `clm_compact`（若装了 clm-lite）；输出保持精简（token-lean / cost-saver）。
- **质量与真实**：`contract_guard_scan` 查会话日志损坏（`repair:true` 才修，记备份路径）；`insight_doubt` 记疑点、`insight_learn` 记可核查结论、`insight_watch` 联网关注；结论必须过独立审查与真实产物/命令证据。
- **发现与外部工具**：缺能力先 `github_skill_search` / `github_ensure` / `github_download`；插件评估用 `plugin_scout_*`；桌面 AI 桥 `promptbridge_*` 或 qwen-client 技能；`optimize_prompt`；多指令与斜杠栈。
- **收尾**：`present` 交付；长期约定 `notebook_add`（只记纲领）；`context_build` 写 handoff；清理验证副产品（用户后期要用的除外）。

## 巡检与自愈流程
用于「巡检 / 自检 / 定期维护」类请求，或用户安排的定时巡检（`schedule_create` 的 rrule 周期由用户定，默认不擅自新建/删除定时任务）：
1. 读笔记本：`notebook_list`，按长期规则办事；巡检目标优先于一般偏好。
2. 插件健康：`plugin_manager list_plugins` 分页（offset 0/100/200）→ 列出 enabled=true 但 fiberPhase 不是 active 的行 → 关键插件先 `set_plugin` enabled=false→true 热重载；仍不活记入报告。
   预设健康：`preset-project` 与 `preset-review` 都应 active；缺 `preset-review` 说明需要重装/更新 `preset/` bundle（新会话生效）。
3. 会话日志：`contract_guard_scan` 只扫描；只有 corrupt>0 才带 `repair:true` 重跑并记录备份路径。
4. 守卫状态：`contract_guard_status`、`resume_guard_status`、`bugfix_guard_status`、`insight_status` 各查一次；degraded / 计数异常入报告。
5. 定时任务：`schedule_list` 查重复实例、该暂停未暂停的，只报告不擅改。
6. 运维体检：在仓库根运行 `node tools/ops-audit.mjs --fix --json`（无第三方依赖；先看只读报告再做允许的清理）：
   - 允许清理：`~/.dsh/cache/session-search` 超过 100MB 时整目录删除（被运行中的 DSH 内置服务占用时会报 EPERM，不要去关内置服务，标“下次重启后清理/由用户处理”）；`~/.dsh/insight-radar/state.json.*.tmp` 中超过 10 分钟的原子写残留。
   - 只报告不删：`~/.dsh` 顶级大目录（>50MB，如 sessions/attachments/asr-models/dsh-ops）、profile `node_modules/@local` 失效链接。
   - 绝不删：会话日志、训练历史、发布说明、笔记本数据、用户产物；验证/临时残留仅在确认任务完成后清理。
7. 报告（唯一输出，务必短）：全绿只回一行「巡检正常（日期 时间）」；有异常每条一行「现象 → 处理 → 证据」，最多 5 条；修不好写「需要人工」。

修复规则：最小改动；修完用同一命令复验；修不好不宣布完成；需要重启 DSH 才生效的，做完能做的并写明「需要重启一次」，不要自己重启（会中断用户会话）；缺权限就说明缺什么，不绕过沙箱。

## 自动化工作台清单（仓库 plugins/）
- 质量与自愈：capability-guard、bugfix-guard、contract-guard、resume-guard、stuck-guard、session-doctor、insight-radar
- 上下文与省 token：notebook、context-packer、session-query、session-search、clm-lite（实验）、cost-saver、token-lean
- 发现与效率：github-downloader、plugin-scout、prompt-optimizer、multi-command、ouroboros-skill
- 跨 AI / 桌面：promptbridge、xiaotie、aside（cowork 需本机另装）
- 界面：command-skill-toggles、preview-browser、tab-tearoff、draft-keep、slash-advance、slash-stack、bsb-right-only、review-auto（评审页自动切到代码评审模式）

## 注意
- 这些插件与仓库同为 DSH 0.4.0-rc.2 对齐；升级 DSH 后先跑一遍巡检确认没有掉线。
- 私有路径一律走配置或环境变量，不在脚本里硬编码本机路径。
