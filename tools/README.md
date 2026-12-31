# tools/

## dsh-sync.mjs — DSH 升级后自动同步本仓库

DSH 出新版后，内置创造模式（cordis）预设的插件清单、依赖版本、接口都可能变化。这个脚本把本仓库的 `preset/`、`forge-github-win-fix/`（若仍存在）、文档版本号与 `.dsh-version` 同步到本机已安装的 DSH 版本，并做静态校验。

项目总管预设自带 `preset/skills/dsh-sync/SKILL.md`：别人下载本仓库并安装 `preset/` 后，新会话发现本机 DSH 版本与 `.dsh-version` 不一致时会按该技能自动运行本脚本（先 `--check` 再同步），所以也能在每次 DSH 更新时自动同步这个 agent；前提是保留完整仓库（`preset/` 与 `tools/` 同级）。

```powershell
node tools/dsh-sync.mjs --check          # 只检查
node tools/dsh-sync.mjs                  # 同步（不提交）
node tools/dsh-sync.mjs --push           # 同步并 git commit + push
node tools/dsh-sync.mjs --version X.Y.Z  # 指定目标版本（仍需本机模板）
node tools/dsh-sync.mjs --dsh-dir <dir>  # 指定 @deepseek-ai/dsh 包目录（默认读 DSH_INSTALL_DIR 或常见安装路径）
```

做的事：
1. 读取本机 DSH 版本与内置文件（Desktop 的 `app.asar` 用 DSH 自带 Electron 以 `ELECTRON_RUN_AS_NODE=1` 读取，可用 `DSH_EXE` 指定可执行文件）。
2. 用新版内置 `dsh-web-app/presets/cordis.patch.yml`（创造模式）重建本仓库 `preset/cordis.patch.yml`：保留 `preset/persona.md`、项目技能目录（skill-filesystem 第二项）、`cowork-tools` 条件行与项目身份（id/name/description/order）。并校验 persona 同步。
3. `forge-github-win-fix/`：若新版内置 `forge-github` 仍有 Windows 换行 bug（src/gh.ts 仍用 `query=` 参数），按新版 `lib/index.js` 重打补丁并更新依赖；若上游已修复（0.4.0-rc.2 起），只提示不再需要。
4. 替换文档中的旧 DSH 版本号、自增 `preset/package.json` 版本、写 `.dsh-version`、扫描 `plugins/` 是否用了已移除的 DSH API（如 `agent/request-error`、`agentCarrier`、`ctx.on(..., true)` 等）。
5. `--push`：`git add -A`、提交并 `git push origin HEAD`。

限制：
- 只做「仓库侧」同步；已安装到 DSH profile 的 bundle 需在插件页重载（或 `plugin_manager` 重新启用）后生效。
- 预设重建依赖内置模板的文本结构；若 DSH 改了结构，脚本会报错并跳过写入，需手动对照新版 `presets/cordis.patch.yml`。
- 静态 API 扫描只做提示，不代表编译期检查。

## workspace-knowledge.mjs — 生成工作区知识包

扫描工作区关键文件（README / AGENTS / 包清单等）与少量目录概览，写入 `.dsh/knowledge/INDEX.md` 与 `facts.json`（含 sha256），供项目总管预设的 `anti-hallucination` 插件自动注入系统上下文，也供 agent 引用事实。

```powershell
node tools/workspace-knowledge.mjs --workspace <dir>   # 生成/刷新
node tools/workspace-knowledge.mjs --print            # 只打印不写文件
node tools/workspace-knowledge.mjs --check            # 检查是否过期（过期退出码 1）
```

## tools/lora/ — 防幻觉 LoRA 演示与选择性评测

本地微调演示工具链：`export-dataset.mjs`（只收确认问答导出 train/eval）、`train_qlora.py`（LoRA/QLoRA，支持 `--dry-run`）、`predict.py`（真实 token logprob 置信度）、`eval_selective.mjs`（覆盖率/选择性准确率/弃答率）。详见 [`lora/README.md`](lora/README.md)。演示数据明确标注 `demo:true, confirmed:false`，不是用户确认数据；LoRA 只作用于本地开放模型，不改 DSH 云端权重。

## 每周巡检（维护者可选）

可在 DSH 里用 `schedule_create` 建一个每周周末的定时任务（例如 `target: new`、`RRULE:FREQ=WEEKLY;BYDAY=SU`，Asia/Shanghai 20:00）。prompt 要点：

- 在仓库根检查 `git status/diff` 与 `preset/`、`plugins/`、`tools/` 的本机改动，并运行 `node tools/dsh-sync.mjs --check`；
- 改动大（persona/预设/技能变更、插件功能改动 ≥2 文件或 ≥30 行、DSH 版本变化、新增/删除插件）→ 同步、验证（语法检查 + 插件测试 + `--check`）并 `git commit && git push origin main`；
- 改动小（错别字/单行注释等）→ 只报告，不推送；同步时绝不把本机绝对路径或密钥提交进仓库。
