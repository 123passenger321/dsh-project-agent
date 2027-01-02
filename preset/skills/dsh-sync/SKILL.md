---
name: dsh-sync
description: DSH 更新后同步「项目总管 / 代码评审」仓库：比对当前 DSH 版本与仓库根 .dsh-version，必要时运行 tools/dsh-sync.mjs 按新版内置创造模式（cordis）模板重建双预设、更新文档版本号与 .dsh-version 并校验。DSH 升级后或用户说 DSH 更新了时加载。
---

# DSH 升级同步（dsh-sync）

## 什么时候用

- 新会话开工发现当前 DSH 版本 ≠ 仓库根 `.dsh-version`（例如 DSH 刚升级）。
- 用户说「DSH 更新了 / 升级了」，或要求把项目总管同步到新版 DSH。
- 使用本仓库时：哪怕没听见用户提，也要在每条新任务开工顺手查一次版本是否一致。

## 定位仓库根

- 本技能文件位于 `<仓库根>/preset/skills/dsh-sync/SKILL.md`：从本技能所在目录向上 3 级即仓库根（`preset/skills/dsh-sync` → `preset` → 仓库根）。
- 也可从当前 profile 的 `@local/dsh-project-agent` 链接找到 `preset/package.json`，其上一级就是仓库根。
- 同步脚本是 `<仓库根>/tools/dsh-sync.mjs`。找不到它说明只安装了 `preset/`、缺少同仓库的 `tools/`：告诉用户克隆/下载完整仓库后再说，不要自己造脚本或伪造同步结果。

## 步骤

1. 只读检查：`node <仓库根>/tools/dsh-sync.mjs --check`。脚本找不到本机 DSH 安装时用 `DSH_EXE=<DSH 可执行文件>` 或 `--dsh-dir <@deepseek-ai/dsh 目录>` 指定；Windows 上 DSH 自带 Node 在 `~/.dsh/dsh-runtimes/.../node/bin/node.exe`（不在 PATH 时用绝对路径）。
2. 需要同步就运行 `node <仓库根>/tools/dsh-sync.mjs`：读取本机 DSH 版本与内置创造模式（cordis）模板，重建 `preset/cordis.patch.yml`（同时保留 `preset-project` 与 `preset-review` 两个预设，并校验 `persona.md` / `review-persona.md` 同步），更新文档里的 DSH 版本号、preset 版本、`.dsh-version`，扫描插件是否用了已移除的 DSH API。
3. 复验：再跑一次 `--check`，确认「预设校验问题」为空且报告为已同步/无需改动；改过 JS 就 `node --check`。
4. 需要发布到 GitHub 时：`node <仓库根>/tools/dsh-sync.mjs --push`（需要仓库 push 权限），或按仓库惯例提交推送。
5. 同步后提醒用户重载预设 bundle（插件页停用再启用，或 `plugin_manager` 重新启用 `preset/` bundle）并确认 `preset-project` 与 `preset-review` 都是 active；新会话才生效；需要重启 DSH 时只说明「需要重启一次」，不要自行重启。

## 边界

- 只同步仓库文件，不改本机已安装插件或 profile（用户明确要求时除外）。
- 预设重建依赖内置 `presets/cordis.patch.yml` 的文本结构；脚本报结构错误就停手，对照新版模板手动迁移并如实说明，不要猜着改。
- 不绕过沙箱/权限；失败就把报错和下一步写清。
