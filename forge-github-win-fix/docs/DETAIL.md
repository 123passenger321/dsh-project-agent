# GitHub 变更请求 · Windows 修复

本 bundle 为 DSH 内置的 `@deepseek-ai/dsh-experimental-forge-github@0.3.0-rc.4` 提供 Windows 修复，使「代码评审」页能够重新读取 github.com 的仓库与变更请求列表。

## 修复的问题

内置版本在 Windows 上会把多行 GraphQL 文档作为 `gh api graphql -f query=...` 的子进程参数传给 `execa`。Node.js 在 Windows 上不使用 shell 时拒绝含换行的参数，报错：

> The command and its arguments cannot contain a line break on Windows without a shell

结果「代码评审」页读取 github.com 列表失败。上游 master 的 `packages/experimental/forge-github/src/gh.ts` 仍未修复。

## 修复方式

- 以 0.3.0-rc.4 的 `lib/index.js`（单文件 bundle，与 rc.3 内容一致）为基线，在 `ghRunner` 调用 `execa` 之前调用 `normalizeGhArgs(args)`。
- 仅当 `platform === "win32"` 时生效：只处理以 `query=` 开头的参数，把其中的 `\r?\n` 替换为空格。GraphQL 对空白不敏感，查询语义不变。
- 其他参数（包括可能含换行的 `body=`、`--body` 等正文）不改动，避免破坏正文；非 Windows 平台原样返回。
- 参数无变化时返回原数组；有变化时返回新数组，不修改调用方传入的数组。
- `index.js` 末尾导出 `normalizeGhArgs`，可直接用于单元测试。
- 上游源码级修复见 `upstream-fix.patch`（针对 `packages/experimental/forge-github/src/gh.ts`），尚未提交上游。

## 安装与启用

1. 先在本目录执行 `pnpm install --prod`（或 `npm install --omit=dev`）安装依赖；本地目录 bundle 被 `plugin_manager` link 进 profile 时不会自动把它的依赖装进 profile。
2. 由 profile 管理者通过 `plugin_manager` 的 `install_bundle` 指向本目录安装（或在 DSH 插件页添加本目录）。本 bundle 不带安装脚本，也不修改 profile。
3. 安装后，`cordis.patch.yml` 先把内置 `forge-github` 行覆盖为 `disabled: true`，再插入 `forge-github-win` 行（`@local/dsh-forge-github-win`）。
4. 不写 `config` 时使用默认值：`ghCommand: "gh"`、`hosts: ["github.com"]`，其余上限与内置版本相同。
5. 重新组合或启用后，在「代码评审」页读取 github.com 的仓库/变更请求即可验证（需本机 `gh` 已安装并 `gh auth login`）。
6. 停用或移除本 bundle 后，内置 `forge-github` 行自动恢复。

## 包含内容

| 文件 | 说明 |
|---|---|
| `index.js` | 打补丁后的内置 `lib/index.js`；除补丁外与 0.3.0-rc.4 原文件一致 |
| `cordis.patch.yml` | 禁用内置行并插入 `forge-github-win` 行 |
| `package.json` | bundle 清单，`dsh.bundle.patch` 指向 `cordis.patch.yml` |
| `upstream-fix.patch` | 针对上游 `src/gh.ts` 的标准 unified diff |
| `test/normalize.test.mjs` | `node:test` 单元测试 |
| `locale/en.json`、`locale/zh.json` | 插件管理器的标题、描述与详情页路径 |
| `docs/DETAIL.md` | 本说明 |
| `icon.svg` | 原创图标 |
| `README.md` | 简短说明 |

## 验证

- `node --check index.js`（包内 `"type": "module"`）：通过。
- `node --test`：单元测试 10 项通过（覆盖多行/CRLF 的 `query=` 压缩与内容保留、非 `query` 参数不动、单行不变、平台隔离、默认平台取 `process.platform`、不修改输入、`ghRunner` 接线与导出）；Windows 集成测试用假 `gh` 的 `.cmd` shim 先复现原始换行报错，再验证修复后的 provider 返回列表/计数，`gh` 缺失时返回失败对象。
- `git apply --check upstream-fix.patch`：通过（基线为 0.3.0-rc.4 的 `src/gh.ts`，rc.3 亦通过）。
- 相对上游 `lib/index.js`：仅新增 `normalizeGhArgs` 函数块（JSDoc + 函数 + 末尾空行，共 22 行），`ghRunner` 的 `execa` 调用改为传入 `normalizeGhArgs(args)`，导出列表追加 `normalizeGhArgs`；去掉这三处改动后逐字节还原原文件。

## 限制与注意

- 这是 Windows 参数层的兼容修复，不改变 `gh` 的认证、网络、超时或 GitHub API 行为；`gh` 未登录、网络不可达或代理问题仍按 DSH / `gh` 原有方式处理。
- 只压平以 `query=` 开头的参数。若上游将 GraphQL 文档改到其他参数名，或出现其他以换行作为值的参数，本修复不会覆盖，需要同步调整。
- 依赖版本按原包 0.3.0-rc.4 固定；升级 DSH 后若内置实现变化，需要重新对照 `lib/index.js` 与 `src/gh.ts`。
- 单元测试通过抽取 `index.js` 中的 `normalizeGhArgs` 纯函数执行（单文件 bundle 的静态依赖只在 DSH 宿主内可解析），不启动真实 `gh` 进程；端到端的「代码评审」页读取需在安装后的 DSH 中验证。
- `upstream-fix.patch` 的行号以 0.3.0-rc.4 的 `src/gh.ts` 为准，其他版本可能需要 fuzz 或手工对齐。
- 本 bundle 用于本地安装，未发布到 npm。

## 可选配套

- `@local/cowork`：项目总管 preset 的可选 cowork 工具行。它与本修复互不依赖，不安装也不影响本 bundle。
