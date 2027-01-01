# @local/dsh-github-downloader

DSH 插件 bundle：用六种方式下载 GitHub 文件（raw / API / zip 归档 / Release / Gist / git），
纯直连（2026-12-19 已移除 Clash 兜底，raw 不可达时自动改用 GitHub 官方 API），并记录工作痕迹；带 **9 个模型工具**、右侧栏页面「网络 · 工作痕迹」和任务评估 / GitHub 技能检索。

> v1.2.0：缺能力可一步直下——`github_ensure`（评估→检索→直接下载），`github_skill_search` 默认也按
> `autoDownload` 直下。v1.3.0：新增 `github_install`，下载到 DSH 插件 bundle 后可直接安装（拒绝无构建产物的源码目录）；
> `github_download` / `github_ensure` 支持 `install:true` 下载后自动装。

- 安装：`plugin_manager { action: "install_bundle", target: "<此目录>" }`。
- 更新：改了 bundle 代码后，用 `plugin_manager { action: "set_plugin", target: "include:dsh-github-downloader", enabled: false }` 再 `enabled: true` 即可热重载（2026-11-30 实测）。
- 详细说明：[../README.md](../README.md)、[../INSTALL.md](../INSTALL.md)。
- 测试：`node --test --test-isolation=none test/parse.test.mjs test/zip.test.mjs test/download.test.mjs test/manager.test.mjs test/plugin.test.mjs test/client.test.mjs test/bundle.test.mjs test/network.test.mjs test/skills.test.mjs`（42 个，全部离线）。
