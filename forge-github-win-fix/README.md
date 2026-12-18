# forge-github-win-fix

「代码评审」页 GitHub 数据源的 Windows 修复 bundle（包名 `@local/dsh-forge-github-win`，版本 0.1.0）。详细说明见 [docs/DETAIL.md](docs/DETAIL.md)。

## 问题

DSH 内置 `@deepseek-ai/dsh-experimental-forge-github@0.3.0-rc.4` 在 Windows 上把多行 GraphQL 文档作为 `gh api graphql -f query=...` 参数传给 `execa`。Node.js 在 Windows 不使用 shell 时会拒绝含换行的参数：

`The command and its arguments cannot contain a line break on Windows without a shell`

因此「代码评审」页读取 github.com 列表失败。

## 修复

- 在 `ghRunner` 调用 `execa(config.ghCommand, ...)` 之前调用 `normalizeGhArgs(args)`。
- 仅 Windows（`process.platform === 'win32'`）生效；只对以 `query=` 开头的参数，把 `\r?\n` 替换为空格；其他参数（如正文）与其他平台保持不变。
- 导出 `normalizeGhArgs(args, platform = process.platform)` 纯函数；`index.js` 除补丁外与内置 `lib/index.js` 完全一致。
- 同时提供上游源码级补丁 `upstream-fix.patch`（针对 `packages/experimental/forge-github/src/gh.ts`）。

## 安装与启用

先在本目录装依赖（本地目录 bundle 被 `plugin_manager` link 进 profile 时，不会自动把依赖装进 profile）：

```powershell
pnpm install --prod    # 或 npm install --omit=dev
```

然后由 profile 管理者用 `plugin_manager` 的 `install_bundle` 安装本目录（或在 DSH 插件页添加本目录）。安装后 bundle 的 `cordis.patch.yml` 自动：

1. 把内置 `forge-github` 行覆盖为 `disabled: true`；
2. 插入 `forge-github-win` 行（`name: '@local/dsh-forge-github-win'`），默认即 `ghCommand: "gh"`、`hosts: ["github.com"]`。

重新组合或启用后打开「代码评审」页即可验证（需本机 `gh` 已安装并 `gh auth login`）；停用/移除本 bundle 后内置行恢复。

## 文件

| 文件 | 说明 |
|---|---|
| `index.js` | 打补丁后的单文件 bundle（ESM） |
| `cordis.patch.yml` | 禁用内置行 + 插入 `forge-github-win` |
| `package.json` | bundle 清单（`dsh.bundle.patch`、exports、files、依赖） |
| `upstream-fix.patch` | 上游 `src/gh.ts` unified diff |
| `test/normalize.test.mjs` | `node:test` 单元测试（10 项） |
| `test/integration.test.mjs` | Windows 集成测试（假 `gh` 的 `.cmd` shim 复现原错误并验证修复） |
| `LICENSE.upstream` | 上游 `@deepseek-ai/dsh-experimental-forge-github` 的 MIT 许可 |
| `locale/en.json`、`locale/zh.json` | 插件元数据与详情页路径 |
| `docs/DETAIL.md` | 功能、安装、内容、限制 |
| `icon.svg` | 原创图标 |

## 自检

```powershell
node --check index.js
node --test
git apply --check upstream-fix.patch   # 在上游仓库根目录、src/gh.ts 为 0.3.0-rc.4（或 rc.3）时
```

已验证：`node --check index.js` 退出码 0；`node --test` 单元测试 10/10 + Windows 集成测试通过（Node v24.22.3）。

## 限制

- 单元测试只验证纯函数与接线；集成测试用假 `gh`（`.cmd`）验证参数与 provider 调用，不访问真实 GitHub；真实页面读取取决于 `gh` 登录与网络。
- 只针对 Windows 的 `query=` 参数换行问题；含换行的其他参数仍可能被 Node 拒绝（有意不改，避免破坏正文）。
- `index.js` 基线为 0.3.0-rc.4 内置 `lib/index.js`（与 rc.3 内容一致）；`upstream-fix.patch` 基于 0.3.0-rc.4 的 `src/gh.ts`（rc.3 同）；上游尚未合入。
