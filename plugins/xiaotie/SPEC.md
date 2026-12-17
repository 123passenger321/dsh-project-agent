# 小贴（Xiaotie）— DSH 桌面悬浮状态贴 · 实现规格 v1

> 本文件是唯一架构契约。所有实现者先读完本文件，再动文件。
> 工作目录：<仓库中的 xiaotie 目录>
> 交付根目录：xiaotie\

## 1. 产品目标（用户原话拆解）

用户用语：小贴用于 DSH 工作时显示「工作状态」和「申请」；优先级最高（置顶）；玩游戏也显示；可调透明度；页面没有 DSH 时自动打开小贴。

落地定义：
1. 原生置顶贴：独立于 DSH 页面的桌面小窗，TopMost + 无边框 + 半透明，覆盖普通窗口、无边框全屏游戏；不抢焦点、可鼠标穿透。
2. 工作状态：当前会话是「空闲 / 正在工作」；工作中显示最近活动（如“生成回复”“工具完成”“收到指令”）、持续时长、会话标题。
3. 申请：显示 DSH 的审批请求（工具名 + 原因），可直接点「允许 / 拒绝」；在贴内应答后 DSH 继续执行。
4. 可调透明度：托盘菜单 / Ctrl+滚轮调节（35%–100%），记忆位置与透明度。
5. 自动出现：DSH 启动时由插件自动拉起小贴（单实例）；当检测不到 DSH 页面/窗口时小贴自动显示；DSH 未运行时显示「DSH 未运行」并提供「打开 DSH」。

架构：DSH Host 插件（进程内桥）+ 独立 PowerShell WinForms 悬浮窗（客户端）。
插件运行在 DSH 的 Node 模式 Host 进程（不是 Electron 主进程，不能 import electron）；因此贴窗用系统 PowerShell 实现，插件只负责数据、审批与拉起。

## 2. 目录与写入边界（严格遵守，禁止越界）

xiaotie/
  SPEC.md                     由 Lead 维护
  README.md                   由 Lead 维护（最终交付说明，中文）
  plugin/                     plugin-dev 独占
    package.json  cordis.patch.yml  index.js
    lib/bridge.mjs  lib/status.mjs  lib/approvals.mjs  lib/overlay.mjs  lib/config.mjs
    locale/en.json  locale/zh.json  icon.svg
  overlay/                    overlay-dev 独占
    Xiaotie.ps1（单文件起步，可拆 $PSScriptRoot 下的 .ps1 模块）
    README.md（内部结构与调参说明）
  scripts/
    install.ps1  uninstall.ps1        plugin-dev
    mock-bridge.mjs                    overlay-dev
    verify.ps1                        verifier
  test/
    *.test.mjs                        plugin-dev
  test-artifacts/                     verifier（截图、日志）
不修改 DSH 安装目录下任何文件；不改 DSH 的 app.asar；不写 profile（安装由 Lead 最后执行）。

## 3. Host 插件契约（plugin-dev）

### 3.1 包与加载
package.json（ESM，零依赖，type 为 module）：
- name 为 @local/xiaotie，version 0.1.0，private true
- exports："." 指向 "./index.js"；"./locale/*.json" 指向 "./locale/*.json"；"./icon" 指向 "./icon.svg"
- files 列出全部运行文件
- dsh.bundle.patch："./cordis.patch.yml"
cordis.patch.yml：
    - insert:
        - id: xiaotie
          name: '@local/xiaotie'
          config: {}
index.js：export function apply(ctx, config) { ... }；所有 listener 用 ctx.effect(...)/ctx.on(...) 注册并在 unload 时释放（关闭桥监听、删除 bridge.json；不杀已拉起的贴进程）。
可选 export const name = 'xiaotie'。v1 不要 export Config（默认配置 + 环境变量覆盖即可）。

### 3.2 已验证的 DSH 事件 API（照此实现，不要臆造）
- ctx.on('session/event', (session, event) => {})：全局监听。session 有 .id、.meta?.cwd；event 有 { type, data, time }。
  常见 type：turn/start、turn/end、user/message、assistant/message、tool/result、approval/asked、approval/decided。
- ctx.on('api-session/status', (sessionId, running) => {})：agent 运行状态；sessionId 即会话 id。
- ctx.on('api-session/activity', (sessionId, time) => {})：仅新用户消息触发。
- ctx.on('api-session/added', (summary) => {})：会话摘要（含 title、sessionId、cwd 等，做防御式读取）。
- 审批应答者（waterfall，必须 prepend，否则排在内置远程应答者之后收不到请求）：
  ctx.on('approval/request', async (req, next) => outcome, { prepend: true })
  - req: { agent, toolName, callId?, reason?, displayReason?, signal }；req.agent.id 与 req.agent.session.id 均为会话 id；req.signal 是 AbortSignal。
  - 返回值只能是 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'；委派给 DSH 页面用 return next()。
  - 语义：只有贴在线且用户应答才消费；未连接/超时/被撤销一律 next() 交还内置应答者（页面弹窗）。Abort 时返回 'cancelled'。
- 清理：ctx.effect(() => { ...; return () => {...} }, 'xiaotie:bridge')。

### 3.3 状态模型（lib/status.mjs）
维护 Map<sessionId, 状态对象>：
{ id, title, cwd, running, phase: 'idle'|'working', activity, activityAt, phaseSince,
  lastEventType, lastEventAt, pendingApprovals }
- running 由 api-session/status 更新；turn/start 与 turn/end 也校正 phase。
- 展示会话选择：优先 running=true；否则 activityAt 最大的会话；无会话则 null。
- activity 中文映射：turn/start→“开始本轮”，turn/end→“本轮结束”，user/message→“收到指令”，
  assistant/message→“生成回复”，tool/result→“工具完成”，approval/asked→“等待审批”，
  approval/decided→“审批已处理”，其他→event.type。
- 标题：优先 api-session/added 的 title，其次 session 的 title 字段，再次 cwd 的 basename，最后 sessionId 前 8 位。

### 3.4 本地桥（lib/bridge.mjs）
- HTTP 服务绑定 127.0.0.1:0（随机端口），仅本机。
- 鉴权：每个 bridge 进程生成 32 hex token；请求头 x-xiaotie-token 必须匹配；GET /health 除外。
- 状态文件（默认）：%LOCALAPPDATA%\DSH\Xiaotie\bridge.json；可用环境变量 DSH_XIAOTIE_DIR 覆盖目录。内容：
  { schema:1, port, token, pid, startedAt, version, exePath, pluginDir, overlayDir, profile }
  - exePath 取 process.execPath（即 DeepSeek Harness.exe，供贴「打开 DSH」）。
  - 写完 fsync；dispose 时删除该文件。
- 接口（全部 JSON、UTF-8；无 token/错 token → 401）：
  - GET /state → 200：
    { ok:true, now, version:'0.1.0',
      dsh:{ pid, exePath, startedAt },
      overlay:{ connected, lastSeenAt },
      current:{ sessionId, title, phase:'idle'|'working', running, activity, activityAt,
                phaseSince, pendingApprovals } | null,
      sessions:[{ sessionId, title, phase, running, activityAt, pendingApprovals }],
      approvals:[{ id, toolName, reason, displayReason, callId, sessionId, sessionTitle,
                   requestedAt, ageMs }] }
  - POST /heartbeat body { overlaid?: true, version?: string } → { ok:true, now }；更新 overlay.connected=true。
  - POST /decision body { id, decision:'allowed-once'|'rejected' } → { ok:true }；id 不存在/已结算 → 409 { ok:false, error:'stale' }。
  - GET /health → { ok:true, pid, version }（无 token 校验，供 verify 用）。
- 连接判定：最近 5s 内有 heartbeat 视为在线。
- 审批保留期：默认不超时（approvalTimeoutMs = 0），贴在线时一直等用户应答；等待中贴掉线（约 5 秒无心跳）或被隐藏/退出时 next() 交还页面，并从待办移除。

### 3.5 审批桥接（lib/approvals.mjs）
1. 收到 req；若贴未在线或 takeoverApprovals 为 false → return next()。
2. 生成 id，存入 pending 并写入状态；等待三者最先发生：
   - bridge /decision 命中 → 采用该 decision；
   - req.signal abort → 返回 'cancelled'；
   - 兜底超时（默认关闭）或等待中贴掉线 → 移除待办并 return next()。
3. 返回对应 outcome；从 pending 移除。多请求并存按 id 区分。

### 3.6 自动拉起贴（lib/overlay.mjs）
- apply 后延时约 1200ms spawn：
  powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File <overlayDir>\Xiaotie.ps1 -BridgeFile <stateDir>\bridge.json
  - spawn 选项：detached:true, windowsHide:true, stdio:'ignore'；child.unref()。
  - 单实例由贴内部 Mutex 保证；插件不杀贴进程（DSH 退出后贴继续显示“DSH 未运行”）。
- 环境变量：DSH_XIAOTIE_NO_SPAWN=1 关闭拉起；DSH_XIAOTIE_OVERLAY 指定脚本路径。
- 找不到脚本时 ctx.logger.warn 记录，不抛。

### 3.7 安装器（scripts/install.ps1 / uninstall.ps1；参考 cowork/install.mjs 的做法）
- 目标 profile：默认 $env:DSH_PROFILE_DIR，否则 $HOME\.dsh\profiles\desktop。
- 备份 package.json（.xiaotie-backup-<时间戳>）→ dependencies 加 "@local/xiaotie": "link:<workspace>/xiaotie/plugin"（正斜杠）→
  dsh.profile.bundles 去重追加 @local/xiaotie → 创建 junction node_modules\@local\xiaotie 指向 plugin 目录 →
  输出中文结果与“重启 DSH 后生效”。
- 幂等；支持 -DryRun/-Check/-Uninstall；失败给中文原因并退出码非 0。
- 由 Lead 实际执行安装，plugin-dev 只交付脚本。

### 3.8 单测（test/*.test.mjs，node --test）
Fake ctx：实现 on/off/effect/logger/emit 与可注入 sessions；启动 bridge 到随机端口后：
- /state 正常、无 token 401；
- 模拟 approval/request：贴 heartbeat→取 state→POST decision=allowed-once → 返回 allowed-once；
- 贴不在线 → 立即 next()；
- 超时 → next()；
- abort → cancelled；
- 退出后 bridge.json 删除、端口关闭。
禁止联网、禁止依赖真实 DSH。

## 4. 悬浮贴契约（overlay-dev）

### 4.1 运行形态
- Windows PowerShell 5.1 单实例脚本（Mutex Global\DSH-Xiaotie-Overlay；已存在则退出）。
- WinForms + GDI+：无边框、无任务栏图标、TopMost、HWND_TOPMOST；不抢焦点（ShowWindow SW_SHOWNOACTIVATE / ShowWithoutActivation）。
- 记住窗口位置、透明度、鼠标穿透、显示状态：%LOCALAPPDATA%\DSH\Xiaotie\overlay.json。
- 日志：同目录 overlay.log（滚动，≤1MB）。

### 4.2 视觉与交互
- 收起态 210×62：只有状态圆点 + “DSH” + 一句话状态（工作中/空闲/等待审批/DSH 未运行），保持小体积不挡视线；
  审批或手动展开时变成 340×248 详情卡（展开/收起保持窗口右边缘不动）。圆角 14px；深色玻璃底 #14161C，透明度默认 0.88（0.35–1.0）。
- 结构：左侧状态圆点（工作中绿色呼吸、空闲灰、审批琥珀、DSH未运行红）；右上角小按钮：折叠/展开、菜单。
  详情卡两行：标题“DSH · <会话标题>”，第二行活动文案 + 已用时长；收起态不显示会话标题与活动。
- 审批态：琥珀标题条“审批请求 · <工具名>”，原因最多 3 行省略，按钮「允许」「拒绝」（Alt+A / Alt+D）；
  处理中禁用按钮。
- 拖拽移动（整窗拖动）；右键菜单；托盘图标（运行时用 System.Drawing 生成，不依赖 ico 文件）：
  显示/隐藏、透明度（40/55/70/80/88/95）、鼠标穿透、打开 DSH、退出。
- Ctrl+滚轮调透明度；Ctrl+Alt+L 切换鼠标穿透（WS_EX_TRANSPARENT|WS_EX_LAYERED）。
- 点击穿透时仍保留托盘菜单可恢复。
- 「打开 DSH」：优先 bridge.json 的 exePath，其次环境变量 DSH_EXE_PATH / DSH_NODE_EXECUTABLE；spawn 后不自抢焦点。

### 4.3 数据与行为
- 读取 -BridgeFile 参数（默认 %LOCALAPPDATA%\DSH\Xiaotie\bridge.json），每 2s 检测文件变化重连。
- 轮询 GET /state（800ms，带 x-xiaotie-token），POST /heartbeat（3s）。连续 3 次失败 → 「DSH 未运行/桥断开」态，仍每 2s 重试。
- 审批：POST /decision；失败或 409 则刷新状态。
- DSH 窗口检测：EnumWindows 找标题含 “DeepSeek Harness” 的可见窗口，每 2s。若不存在且 autoShowOnNoPage（默认 true）→
  强制显示置顶（不抢焦点）；若存在则维持用户当前显示状态（默认常显，不自动隐藏）。
- 时间本地化：全部简体中文；用 mm:ss 或 “1分12秒”。
- 纯 mock 模式：-Mock 内置演示状态机（无 DSH 也可截图验收）：每 6s 在 空闲→工作中→审批请求→处理中 轮转；
  允许/拒绝会清除审批并写日志。

### 4.4 mock-bridge.mjs（overlay-dev 提供）
零依赖 Node 脚本：node xiaotie/scripts/mock-bridge.mjs [--dir <dir>]；写 bridge.json（随机端口/token），
提供与 3.4 完全一致的接口；内置状态机与 2 个演示审批；用于贴联调与截图。

## 5. 验收（verifier 执行，Lead 复核）
1. 语法：node --check 全部 .mjs；PowerShell 解析检查。
2. 插件单测 node --test xiaotie/test/ 全绿。
3. mock 联调：起 mock-bridge → 起 overlay → 截图 4 个状态（空闲/工作中/审批/DSH未运行），
   read_image 检查可读性、置顶、透明度差异。
4. 实际安装后：bridge.json 出现、/state 200、overlay 进程运行（需 Lead 在安装/重启后执行；verifier 写好 verify.ps1）。
5. 交付物：README（安装/使用/卸载/限制：独占全屏游戏无法覆盖、DSH 需重启一次、透明度为整窗透明度）。

## 6. 约定
- 全中文用户可见文案；代码注释中文。
- 不使用第三方依赖；不联网。
- 所有脚本对路径含空格健壮（加引号）。
- 完成自己部分后跑通自己的验收，向 Lead 报告：文件清单、测试命令与结果、剩余风险。

## 7. 交付修订（v1.1，实现与上文差异以此为准）

联调后对 v1 契约做了以下修订：

1. **活动文案**（改 3.3）：除 7 种精确映射外，新增 `tool/call`、`assistant/stream`、`step/start`；未列出的类型按 `assistant/*`、`tool/*`、`step/*` 族兜底；`session-log-*`、`session/*` 等底层记录事件返回空串（不覆盖上一条活动）。原文“未知事件原样返回 event.type”作废——界面上不再出现英文事件名。
2. **标题**（补 3.3）：新增 `session/title` 事件 → 标题；插件加载时用 `sessionTitle.get(session)` 与 `agents.list()` 补齐既有会话的标题和运行状态（`agent.status === 'running'`）。否则在长回合中途加载插件会一直显示「空闲」。
3. **展示会话选择**（改 3.3）：运行中优先、最近活动次之；同类里优先主会话（`session.header.origin !== 'subagent'`），子代理不抢占展示。
4. **拉起贴**（改 3.6）：**不使用 `detached: true`**——Windows 上 `DETACHED_PROCESS` 会让 `powershell.exe` 没有控制台并在约 200ms 内以退出码 0 结束，贴根本起不来。改为绝对路径 `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` + `windowsHide: true` + `stdio: 'ignore'` + `unref()`。诊断写到 `<StateDir>\plugin.log`。
5. **体检**（补 4.4）：新增 `scripts/verify.ps1`，只读检查 profile 安装、bridge `/health`、贴心跳并打印当前会话。
6. **安装方式**（改 3.7）：实际交付由 DSH `plugin_manager install_bundle` 完成（目录 link，profile 中 `@local/xiaotie` 已启用）；`scripts/install.ps1` 保留为离线备用安装器与 `-Check` 体检。
7. **测试运行方式**：本机沙箱内 `node --test` 会因禁止创建子进程报 EPERM，改为逐个 `node test/*.test.mjs` 执行（每个文件独立可跑）。

## 8. v1.2 修复（2026-11-16 联调反馈）

1. **标题退化**：插件加载可能早于会话恢复，`api-session/added` 拿不到标题时一直显示 cwd 末段目录名。
   状态库新增 `resolveTitle(sessionId)` 注入（`sessionTitle.get(session)`，10 秒缓存），`titleOf` 顺序变为：
   外部实时标题 > api-session/added > 会话 title > cwd 末段 > 会话 id。
2. **审批超时后状态不一致**：贴内 30 秒无应答交还页面后，活动仍停在 `approval/asked` 的「等待审批」，与「暂无待处理审批」矛盾。
   审批模块新增 `onFallback(entry)`（仅 TIMED_OUT 触发），插件侧把活动改写为「审批已交还页面」；页面处理完后由 `approval/decided` 覆盖为「审批已处理」。
3. **重复信息**：贴详情里「活动」行与标题下方的活动文案重复，且活动文案里又拼了「· 已用 X」，一句话出现三次。
   活动文案不再拼时长；详情卡只保留 `状态 / 会话 / 已用` 三行。
4. **审批可见性**：贴被托盘隐藏时收到审批会自动显示并置顶；自动显示**每条审批只触发一次**（按 approval id 判断），避免每次轮询把用户手动隐藏又强行弹出来。
5. **标题优先级**：实时 `sessionTitle` 优先于 `api-session/added` 摘要（摘要可能比后续改名旧），其次才是会话 title / cwd / id。
6. **缓存回收**：`titleCache` 随会话淘汰（prune）与 reset 一起清理，避免长期运行留下无用条目。

## 9. v1.3 修复（2026-11-17）

截图问题：DSH 页面弹着审批框，贴却显示「审批已交还页面」+「暂无待处理审批」，两个入口状态割裂。

根因：贴在线时也会在 30 秒后把审批 `next()` 交还页面，导致「贴里还没处理完、页面又弹一个」。

修复：
- `approvalTimeoutMs` 默认改为 `0`（不限时）：贴在线时审批一直留在贴里等用户处理；
- 等待期间每 2 秒探测贴是否在线，掉线/退出才交还页面并触发 `onFallback`；
- 贴被托盘隐藏时**停止心跳**（约 5 秒后插件判定离线），审批自动交还页面——「藏起贴」即表示不想被审批打断；
- 这样页面和贴不会同时出现同一个审批，状态也不再自相矛盾。

## 10. v1.4：模型提问提示（2026-11-23）

需求：模型在工作时提问（`ask_user_question`）也要在贴里提示。

实现：
- 新增 `lib/questions.mjs`，以 `prepend` 挂在 `user-questions/request` 上（与审批同一套「贴在线 → 接管；离线/隐藏 → 交还」策略，默认不超时，等待中掉线才交还）。
- 只接管**单问题**；多问题整批交还页面（服务端要求一次回答所有问题，贴里做多题交互代价高）。
- 贴内交互：单问题且有 1–3 个选项时显示选项按钮，点一下即作答；无选项 / 多题 / 选项过多时显示问题文本 + 「在页面回答」按钮（`POST /question-release`）。
- 桥新增：`GET /state.question`、`POST /answer {id, selected[]}`、`POST /question-release {id}`。
- 贴 UI：新增蓝色状态点与提问卡（`HasQuestion`），提问到达时与审批一样自动展开/显示（每条只自动弹一次）；`Alt` 快捷键不占用。
- 配置：`DSH_XIAOTIE_QUESTIONS=0` 关闭接管；`DSH_XIAOTIE_QUESTIONS_TIMEOUT_MS` 兜底超时（默认 0）。

## 11. v1.5：中文乱码与升级重启（2026-11-23）

1. **乱码根因**：PowerShell 5.1 的 `Invoke-RestMethod` 会按响应的 `Content-Type` 猜编码；桥（或任何 mock/第三方实现）没写 `charset` 时，UTF-8 的中文被按 Latin-1 解码成 `æ¨¡å...`。
   修复：贴改用 `HttpWebRequest` 读原始字节 + `StreamReader(UTF8)`，并自行 `ConvertFrom-Json`；已验证不带 `charset` 的桥也能正确显示中文。
2. **升级卡在旧界面**：旧贴进程会一直占着单实例互斥体，插件新拉起的贴因「已有一个实例」直接退出，导致界面永远停在旧版本（必须手动 taskkill）。
   修复：插件在拉起前用 CIM 结束命令行含 `Xiaotie.ps1` 的 powershell（只在宿主进程执行，不受工具沙箱限制，且不会误伤其它 PowerShell）；随后等待 700ms 再启动新贴。

## 12. v1.6：多任务列表与完成提示（2026-11-27）

1. **多任务只显示一个**：状态库早就维护了 `sessions[]`，但贴只渲染 `current`。
   修复：`sessionView` 增加 `activity`/`phaseSince`，快照增加 `runningCount`；贴的详情卡改成会话列表（最多 4 行：状态点 + 标题 + 运行中/空闲 + 已用），收起态在多个任务同时运行时显示「N 个任务」。
2. **任务完成提示**：状态库在 `running true→false` 时记一条 `completed { seq, sessionId, title, at, durationSec }`（序号递增，避免重复提示）；贴轮询发现新序号后弹 8 秒绿色「✓ 任务完成」，托盘同时弹通知；点提示只收起提示，不启动 DSH。
3. **防重复**：贴首次绑定桥时只记录当前序号不弹历史；换桥（插件重启）时清空序号。

## 13. v1.6.1：只显示有用的（2026-11-27）

截图问题：详情列表里出现「session-」这类无意义会话，且空闲会话也占位置。

- 列表**只列运行中**的会话，且运行中 ≥2 个时才显示（1 个时标题行已显示，列表属于重复）；
- **子代理会话不进列表**，也不计入「任务完成」提示（`origin === 'subagent'`）；
- `shortSessionId` 先去掉 `session-` 前缀再截断，标题不再退化成 "session-"；列表/提示里纯 8 位 id 标题显示为「未命名会话」；
- 状态库 `sessionView` 增加 `origin` 字段。
