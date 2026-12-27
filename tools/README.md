# tools/

## dsh-sync.mjs — DSH 升级后自动同步本仓库

DSH 出新版后，内置 PTC 预设的插件清单、依赖版本、接口都可能变化。这个脚本把本仓库的 `preset/`、`forge-github-win-fix/`（若仍存在）、文档版本号与 `.dsh-version` 同步到本机已安装的 DSH 版本，并做静态校验。

```powershell
node tools/dsh-sync.mjs --check          # 只检查
node tools/dsh-sync.mjs                  # 同步（不提交）
node tools/dsh-sync.mjs --push           # 同步并 git commit + push
node tools/dsh-sync.mjs --version X.Y.Z  # 指定目标版本（仍需本机模板）
node tools/dsh-sync.mjs --dsh-dir <dir>  # 指定 @deepseek-ai/dsh 包目录（默认读 DSH_INSTALL_DIR 或常见安装路径）
```

做的事：
1. 读取本机 DSH 版本与内置文件（Desktop 的 `app.asar` 用 DSH 自带 Electron 以 `ELECTRON_RUN_AS_NODE=1` 读取，可用 `DSH_EXE` 指定可执行文件）。
2. 用新版内置 `dsh-web-app/presets/ptc.patch.yml` 重建 `preset/cordis.patch.yml`：保留 `preset/persona.md`、项目技能目录（skill-filesystem 第二项）、`cowork-tools` 条件行与项目身份（id/name/description/order）。并校验 persona 同步。
3. `forge-github-win-fix/`：若新版内置 `forge-github` 仍有 Windows 换行 bug（src/gh.ts 仍用 `query=` 参数），按新版 `lib/index.js` 重打补丁并更新依赖；若上游已修复（0.4.0-rc.1 起），只提示不再需要。
4. 替换文档中的旧 DSH 版本号、自增 `preset/package.json` 版本、写 `.dsh-version`、扫描 `plugins/` 是否用了已移除的 DSH API（如 `agent/request-error`、`agentCarrier`、`ctx.on(..., true)` 等）。
5. `--push`：`git add -A`、提交并 `git push origin HEAD`。

限制：
- 只做「仓库侧」同步；已安装到 DSH profile 的 bundle 需在插件页重载（或 `plugin_manager` 重新启用）后生效。
- 预设重建依赖内置模板的文本结构；若 DSH 改了结构，脚本会报错并跳过写入，需手动对照新版 `ptc.patch.yml`。
- 静态 API 扫描只做提示，不代表编译期检查。
