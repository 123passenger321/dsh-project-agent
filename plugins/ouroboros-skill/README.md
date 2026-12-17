# @local/dsh-ouroboros-skill

把 **Ouroboros 规格优先流程**注册成 DSH 技能，出现在输入框斜杠菜单的「技能」区（中文描述）。

- 技能名：`ouroboros`
- 作用：告诉模型何时用 `mcp__ouroboros__*` 工具或本机 `ouroboros.exe` 做「采访 → Seed（验收标准）→ 执行/评估」。
- 依赖：`dsh-ouroboros` MCP 插件，以及 PATH 中的 `ouroboros` CLI（或用环境变量 `OUROBOROS_EXE` 指定可执行文件）。
- 安装：`plugin_manager { action: "install_bundle", target: "<本目录>" }`
- 卸载：`plugin_manager { action: "remove_bundle", target: "@local/dsh-ouroboros-skill" }`
