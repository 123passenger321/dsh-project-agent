# 疑点雷达（Insight Radar）

DSH 右侧栏工具：任务开始后点一次「启用本任务」，它才会按当前对话做自学习、按主题联网关注最新内容，
并在发现矛盾/风险/疑点时于面板和功能键角标提醒。

## 入口位置

右侧栏工具列表：GitHub 下载器之后、「更多工具」之前（guide order 90），点「疑点雷达」打开页面。

## 行为

- 不自动启用：面板初始显示「本任务尚未启用」，只提供一次「启用本任务」按钮；会话里还没有用户任务消息时拒绝启用。
- 自学习：启用后读取当前会话 surface（sessionQuery.readSurface），从用户/助手消息里抽取可核查结论与主题，落成学习卡片；也可由 DSH 通过 insight_learn 工具补充。
- 宽展学习 + 联网关注：把学习到的主题扩展成查询词，定时从 Bing 中文搜索 RSS 拉最新结果，按 URL 去重；默认每 180 秒一轮。
- 疑点提醒：网络结果命中风险词（弃用/breaking/漏洞/失败等），或与已学结论冲突（对话说支持、网络说不支持）时生成提醒；未读数量显示在功能键角标。
- 停用：停用后不再读取对话、不再联网；已学习/已关注/已提醒的数据仍保留。
- 持久化：%DSH_HOME%/insight-radar/state.json（缺省 ~/.dsh/insight-radar/state.json），原子写，进程重启后仍在。

## 模型工具

- insight_status：查看当前会话雷达状态。
- insight_learn：记录一张学习卡片（topic + statement）。
- insight_doubt：记录一条疑点/风险提醒。
- insight_watch：立即联网关注一次（可带 query）。

这些工具只在当前会话已启用时生效。

## 数据来源与边界

- 联网只读 Bing 中文搜索的 RSS 公开结果，不上传对话原文；查询词由主题生成。
- 训练记录扫描（可选）：设置环境变量 `INSIGHT_TRAINING_RUNS` 指向训练 runs 目录（内含各次运行的 `summary.json`）后，面板会汇总近期训练观察；未设置时跳过，不读取本地训练目录。
- 疑点是启发式提示，不是事实判定；每条提醒都带证据链接，需要人工核对。
- 不新增 npm 依赖；host 与 client 都是零构建的 ESM / 浏览器脚本。

## 安装与验证

    node --check index.js
    node --check client.js
    node --check lib/core.mjs
    node --test test/core.test.mjs

安装（DSH 插件管理器）：把本目录作为 bundle 安装为 @local/dsh-insight-radar，然后刷新窗口。
安装后右侧栏工具列表出现「疑点雷达」；点开、选择目标任务、点「启用本任务」。

## 文件

- index.js：host 入口（工具、API、系统提示、定时循环）
- client.js：右侧栏页面与 guide 入口
- lib/core.mjs：状态模型、对话抽取、RSS 解析、疑点规则（可独立单测）
- cordis.patch.yml：bundle patch
- test/core.test.mjs：单元与集成测试
