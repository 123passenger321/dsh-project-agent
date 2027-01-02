# tools/

## dsh-sync.mjs — DSH 升级后自动同步本仓库

DSH 出新版后，内置创造模式（cordis）预设的插件清单、依赖版本、接口都可能变化。这个脚本把本仓库 `preset/` 中的双预设（`preset-project` 项目总管 + `preset-review` 代码评审）、文档版本号与 `.dsh-version` 同步到本机已安装的 DSH 版本，并做静态校验。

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
2. 用新版内置 `dsh-web-app/presets/cordis.patch.yml`（创造模式）重建本仓库 `preset/cordis.patch.yml`：保留 `preset/persona.md` 与 `preset/review-persona.md`、项目技能目录（skill-filesystem 第二项）、`cowork-tools` 条件行与两个预设身份（`project` order 6、`review` order 7）。并校验两份 persona 与 patch 同步。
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

## ops-audit.mjs — 生产运维体检与安全清理

无第三方依赖的 ESM 脚本。默认只读，输出一行摘要（全绿一行 `运维体检正常（时间）`，异常最多 5 条）；`--json` 输出完整报告；`--fix` 只执行两种明确允许的清理。

```powershell
node tools/ops-audit.mjs                          # 只读摘要
node tools/ops-audit.mjs --json                   # 完整 JSON 报告
node tools/ops-audit.mjs --fix                    # 执行允许的清理并复查
node tools/ops-audit.mjs --dsh-home <dir> --profile <dir> --repo <dir>
node --test tools/test/ops-audit.test.mjs         # 5 个单元测试
```

报告内容：DSH 版本一致性（`.dsh-version` vs 本机安装，含 app.asar 读取）、`~/.dsh/cache/session-search` 缓存大小、`~/.dsh/insight-radar/state.json.*.tmp` 临时残留、`~/.dsh` 顶级大目录（>50MB 只报告）、profile `node_modules/@local` 失效链接（只报告不删除）与 git 状态。

`--fix` 的清理边界：

- `~/.dsh/cache/session-search` 超过 100MB（或 `--cache-limit-mb`）时整目录删除（可重建缓存）。该目录由内置 `@deepseek-ai/dsh-session-search-sqlite` 打开；DSH 运行时会占用（EPERM），脚本会报告“被占用”，不会反复重试。关闭/重启 DSH 后或由用户手动清空即可。注意删除后若内置服务仍开启，会很快重建索引，体积取决于会话历史。
- `~/.dsh/insight-radar/state.json.*.tmp` 中 mtime 超过 10 分钟的原子写临时残留文件（最近 10 分钟保留，`state.json` 本体不删）。
- 绝不删除会话日志、笔记本数据、训练历史、用户产物；大目录与失效链接只报告。

## 每三天运维巡检（维护者可选）

可在 DSH 里用 `schedule_create` 建一个每三天的定时任务（`RRULE:FREQ=DAILY;INTERVAL=3`，Asia/Shanghai 20:00），prompt 要点：

- 运行 `node tools/ops-audit.mjs --fix --json`（先看只读报告，再做允许的清理），按 6 步巡检流程核对插件健康（`plugin_manager`）、会话日志（`contract_guard_scan`）、守卫状态（`contract_guard_status`/`resume_guard_status`/`bugfix_guard_status`/`insight_status`）、定时任务与产物卫生；
- 在仓库根检查 `git status/diff` 与 `preset/`、`plugins/`、`tools/` 的本机改动，并运行 `node tools/dsh-sync.mjs --check`；
- 改动大（persona/预设/技能变更、插件功能改动 ≥2 文件或 ≥30 行、DSH 版本变化、新增/删除插件）→ 同步、验证（语法检查 + 插件测试 + `--check`）并 `git commit && git push origin main`；
- 改动小（错别字/单行注释等）→ 只报告，不推送；同步时绝不把本机绝对路径或密钥提交进仓库。
