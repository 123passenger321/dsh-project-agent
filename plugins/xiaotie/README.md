# 小贴（Xiaotie）· DSH 桌面悬浮状态贴

一个独立于 DSH 页面的 Windows 悬浮小窗：**始终置顶**，随时显示 DSH 在不在、在不在忙、有没有等你审批；可调透明度、可鼠标穿透，DSH 一启动就自动出现，检测不到 DSH 窗口时也会自动弹出。收起时只有一枚小小的「DSH」胶囊，不挡视线。

```
┌──────────────────────────┐
│  ●   DSH           ⌄  ≡  │   ← 绿点呼吸=工作中，灰=空闲
│      工作中 · 1分12秒     │   ← 状态 + 本阶段时长
└──────────────────────────┘
```

收起时只有 DSH + 状态点 + 一句话状态（210×62）；出现审批或手动展开时才变成 340×248 的详情卡：

```
┌──────────────────────────────────┐
│ ●  审批请求 · Write          ⌃  ≡ │
│    等待你的选择                    │
│    ┌ 原因 ────────────────────┐   │
│    │ 即将覆盖文件 ……，是否允许？ │   │
│    └──────────────────────────┘   │
│    会话：xxx · 已等待 8 秒         │
│    [ 允许 Alt+A ]  [ 拒绝 Alt+D ] │
└──────────────────────────────────┘
```

---

## 现在就能用（本机已安装）

已经通过 DSH 的插件管理器装进当前 `desktop` profile 并启用，插件以目录链接方式指向本仓库：

- 插件行：`include:xiaotie`（module `@local/xiaotie`）
- 运行中的贴会自己连上 DSH 的本地桥；DSH 重启后 1.2 秒内自动重新拉起。

如果贴没有出现：**重启一次 DSH**（关闭再打开 DeepSeek Harness），插件会随启动自动加载并拉起小贴。之后每次开机打开 DSH 都会自动出现，不需要任何额外操作。

自检一条命令：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File xiaotie\scripts\verify.ps1
```

---

## 怎么用

| 操作 | 方式 |
| --- | --- |
| 移动 | 按住卡片空白处拖动 |
| 收起 / 展开 | 右上角 `⌃` / `⌄` 按钮 |
| 功能菜单 | 右上角 `≡`：显示/隐藏、透明度、鼠标穿透、打开 DSH、退出 |
| 调透明度 | 菜单里选，或 **Ctrl + 滚轮**（35% – 100%） |
| 鼠标穿透 | `Ctrl+Alt+L` 切换（穿透后仍可从托盘菜单恢复） |
| 批准审批 | 点「允许」或 `Alt+A` |
| 拒绝审批 | 点「拒绝」或 `Alt+D` |
| 回答模型提问 | 点问题卡里的选项；没有选项时点「在页面回答」 |
| 托盘图标 | 显示/隐藏、透明度、鼠标穿透、打开 DSH、退出 |

状态圆点：

- **灰色**：空闲
- **绿色呼吸**：工作中（显示最近活动与已用时长）
- **琥珀色**：有审批请求等你处理
- **蓝色**：模型在等你回答问题
- **红色**：DSH 未运行 / 本地桥断开（贴会保留在桌面并每 2 秒重连）

---

## 自动行为

1. **DSH 启动 → 自动拉起贴**：插件加载后延时约 1.2 秒启动贴；贴是单实例，重复启动会自动退出。插件拉起前会先结束旧的贴进程，所以升级脚本或重启 DSH 后不会停在旧界面。
2. **始终置顶**：`TopMost` + 定时重申 `HWND_TOPMOST`，覆盖普通窗口与无边框全屏（含无边框全屏游戏）。
3. **没有 DSH 页面时自动显示**：每 2 秒枚举窗口找标题含 `DeepSeek Harness` 的可见窗口；找不到且贴被隐藏时，自动重新显示（不抢焦点）。
4. **审批接管**：贴在线（心跳新鲜）时，插件作为第一顺位应答者接管审批，**一直留在贴里等你处理、不会超时**；点允许/拒绝后 DSH 立即继续。贴被托盘隐藏时遇到审批会**自动显示**；只有贴被隐藏/退出/桥断开（约 5 秒无心跳）时才交还 DSH 页面，并在贴上标注「审批已交还页面」。如果确实需要兜底超时，可设 `DSH_XIAOTIE_APPROVAL_TIMEOUT_MS`（默认 `0` = 不限）。
5. **模型提问也弹提示**：模型调用 `ask_user_question` 时，单问题会直接进贴——显示问题与选项，点一下选项即作答；没有选项或一次问多个问题时，贴里会显示问题并提供「在页面回答」。同样不会超时；贴隐藏/离线才交还页面。
6. **多任务一起看**：多个任务同时在跑时，展开详情显示**运行中**任务列表（最多 4 个，每行 状态点 + 标题 + 已用）；空闲/陈旧会话与子代理不占位置，只有一个任务时标题行已足够，不再重复列表。
7. **任务完成提示**：任一任务从运行变为空闲，贴会弹出绿色「✓ 任务完成 · 会话名 · 用时 X」，约 8 秒后自动恢复（点一下可提前收起）；托盘同时弹一条系统通知。
5. **记住状态**：位置、透明度、鼠标穿透、显示状态存到 `%LOCALAPPDATA%\DSH\Xiaotie\overlay.json`。
6. **DSH 退出后**：贴通常会留在桌面显示「DSH 未运行」并每 2 秒重连；如果它随 DSH 一起被系统结束，下次启动 DSH 时会自动重新拉起。

---

## 配置（环境变量）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `DSH_XIAOTIE_DISABLED` | 未设置 | `1` 关闭插件（不建桥、不接管审批、不拉起贴） |
| `DSH_XIAOTIE_NO_SPAWN` | 未设置 | `1` 不自动拉起贴（只手动启动） |
| `DSH_XIAOTIE_APPROVALS` | `1` | `0` 不接管审批，只做状态展示 |
| `DSH_XIAOTIE_QUESTIONS` | `1` | `0` 不接管模型提问（提问只在 DSH 页面出现） |
| `DSH_XIAOTIE_QUESTIONS_TIMEOUT_MS` | `0` | 贴内提问兜底超时；`0`=不限 |
| `DSH_XIAOTIE_APPROVAL_TIMEOUT_MS` | `0` | 贴内审批兜底超时；`0`=不限（推荐），>0 时超时交还页面 |
| `DSH_XIAOTIE_HEARTBEAT_GRACE_MS` | `5000` | 多久没心跳视为贴离线 |
| `DSH_XIAOTIE_DIR` | `%LOCALAPPDATA%\DSH\Xiaotie` | 桥接文件、配置、日志目录 |
| `DSH_XIAOTIE_OVERLAY` | 插件同级 `overlay\Xiaotie.ps1` | 指定贴脚本路径 |
| `DSH_EXE_PATH` | 未设置 | 「打开 DSH」在 bridge.json 无 exePath 时的兜底可执行文件（未设置时再尝试 `DSH_NODE_EXECUTABLE`） |

手动启动贴（调试用）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File xiaotie\overlay\Xiaotie.ps1
# 无 DSH 也能看效果：
powershell -NoProfile -ExecutionPolicy Bypass -File xiaotie\overlay\Xiaotie.ps1 -Mock
```

`-Mock` 内置状态机（空闲 → 工作中 → 审批 → 处理中），不连 DSH 也能演示和截图。

---

## 目录与实现

```
xiaotie/
  plugin/                 DSH Host 插件（进程内）
    index.js              入口：事件 → 状态、桥、审批、拉起
    lib/status.mjs        会话状态模型（标题/阶段/活动/待办审批）
    lib/bridge.mjs        127.0.0.1 随机端口 HTTP 桥（token 鉴权）
    lib/approvals.mjs     approval/request waterfall 第一顺位应答者
    lib/questions.mjs     user-questions/request waterfall 第一顺位应答者
    lib/overlay.mjs       自动拉起贴（绝对 powershell、非 detached）
    lib/config.mjs        配置解析（默认值 + 环境变量）
  overlay/                Windows PowerShell 5.1 + WinForms + GDI+
    Xiaotie.ps1           主流程：轮询、心跳、托盘、菜单、审批、自动显示
    Xiaotie.Native.ps1    C# 窗体/绘制/托盘/鼠标穿透（Add-Type）
  scripts/
    install.ps1           手动安装进 profile（plugin_manager 之外的备用方式）
    uninstall.ps1         卸载
    verify.ps1            体检
    mock-bridge.mjs       联调用的本地 mock 桥（零依赖）
  test/                   node --test 单测（状态/桥/审批/拉起）
  SPEC.md                 实现规格（内部契约）
```

数据流：DSH Host 插件订阅 `session/event`、`api-session/status`、`api-session/activity`、`api-session/added`、`approval/request` → 维护状态并开本地桥 → 贴每 0.8 秒 `GET /state`、每 3 秒 `POST /heartbeat`；贴内应答 `POST /decision` 回到插件 → 审批结果返回 DSH。

安全边界：桥只监听 `127.0.0.1` 随机端口，除 `/health` 外都要求 `x-xiaotie-token`（32 位十六进制、每次启动随机）。贴脚本与插件都在本机用户权限下运行，不联网。

---

## 安装 / 卸载 / 测试

本机已经用 DSH 的插件管理器装好，日常无需再操作。需要重装或换机器时：

**方式 A（推荐，DSH 内）**：让 DSH 的 Agent 执行 `plugin_manager install_bundle`，目标填本目录的绝对路径：

```
<本目录>/plugin
```

**方式 B（离线脚本）**：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File xiaotie\scripts\install.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File xiaotie\scripts\install.ps1 -Check
```

卸载：

```
plugin_manager remove_bundle  @local/xiaotie
# 或
powershell -NoProfile -ExecutionPolicy Bypass -File xiaotie\scripts\uninstall.ps1
```

测试（需要 Node 20+，DSH 自带运行时也可）：

```powershell
$node = "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
& $node xiaotie\test\status.test.mjs
& $node xiaotie\test\bridge.test.mjs
& $node xiaotie\test\approvals.test.mjs
& $node xiaotie\test\overlay.test.mjs
& $node xiaotie\test\plugin.test.mjs
```

> 注：在本机沙箱里 `node --test` 会被禁止创建子进程（EPERM），所以逐个文件直接执行；每个文件都能独立跑完。

---

## 排障

| 现象 | 排查 |
| --- | --- |
| 贴没出现 | 先跑 `scripts\verify.ps1`；看 `%LOCALAPPDATA%\DSH\Xiaotie\overlay.log`；确认 DSH 重启过以加载插件 |
| 贴显示「DSH 未运行」 | DSH 进程已退出，或插件被禁用；重新打开 DSH 即可，贴会自动重连 |
| 审批不弹在贴里 | 贴离线（超过 5 秒没心跳）或 `DSH_XIAOTIE_APPROVALS=0`；此时审批照旧在 DSH 页面弹出 |
| 插件日志 | `%LOCALAPPDATA%\DSH\Xiaotie\plugin.log`（拉起/退出记录） |
| 贴日志 | `%LOCALAPPDATA%\DSH\Xiaotie\overlay.log`（超过 1MB 自动滚动为 `.log.1`） |
| 手动确认桥 | `curl http://127.0.0.1:<port>/health`（端口见 `bridge.json`） |

---

## 已知限制

1. **独占全屏（exclusive fullscreen）游戏无法覆盖**：这是 Windows 合成器的限制，任何普通置顶窗口都盖不上去（除非做游戏内注入）。把游戏改成「无边框全屏 / 窗口化」即可正常显示。
2. 贴是 PowerShell + WinForms，冷启动约 1–2 秒；之后常驻内存，几乎无感。
3. 透明度是**整窗**透明度：文字与背景一起变淡（35%–100%）。
4. 同时有多个会话在跑时，贴只展示一个「当前会话」：运行中优先 → 主会话优先（子代理不抢占）→ 最近活动优先。
5. 「打开 DSH」按钮会启动 `DeepSeek Harness.exe`；若 DSH 已有单实例锁，通常表现为聚焦已有窗口。
6. 贴随 DSH 启动而拉起；如果希望开机就常驻而不启动 DSH，需要额外把它放进启动项（未默认开启）。
