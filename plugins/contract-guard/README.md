# @local/dsh-contract-guard · DSH 运行时契约兜底

> 给 DSH 核心补一层**运行时的参数契约**：插件/命令把字符串等非 UserMessage 值传给
> `agent.followup/steer/inject`，或直接向 `Session` 追加 `agent/inbox/spliced` 时，
> 不再写坏 v4 会话日志；已经写坏的日志可以被扫描、定位并安全修复。

- 版本：`0.1.0`　·　零第三方依赖（只用 `node:fs/os/path/zlib/crypto`）　·　ESM
- 不改 `app.asar`、不改 DSH 安装目录：全部通过本机插件层的运行时补丁实现。

---

## 1. 要解决的问题（2026-12-03 真实事故）

DSH 核心的两处写入路径都不校验参数类型：

| 位置 | 事实 |
|---|---|
| `dsh-agent-loop` 的 `send/followup/steer/inject` → `inbox.splice` → `session.append("agent/inbox/spliced", splice)` | 传进来的值原样进入 `data.inserted` |
| `dsh-session` 的 `Session.append(type, data, ...opts)` | 所有会话事件的唯一落盘入口，不做形状校验 |
| `dsh-session-format-v3-to-v4` 读取侧 | `inserted`/`messages` 必须是消息对象数组，否则抛 `requires message objects` |

于是「把 string 传给 `agent.followup()`」会让整条会话在下次打开时被判损坏。
本插件把兜底点选在 **`Session.prototype.append`**——所有会话事件的唯一公共落盘入口。

---

## 2. 三层机制

### Layer A：运行时 append 兜底（核心）

插件加载时，以及每次 `agent/created` 时，取 `agent.session` 的原型包一次
`Session.prototype.append`，用 `Symbol.for('dsh-contract-guard.append')` 标记，重复调用只包一次。
**已有 agent 与后续新建 agent 都覆盖**（Session 原型共享，因此新会话自动生效）。

| 事件类型 | 字段 | 处理 |
|---|---|---|
| `agent/inbox/spliced` | `data.inserted` | 不是数组→**包成单元素数组**（单个合法消息对象也会被包，否则 v4 抛 `requires message array`）；每项：合法消息对象→原样；`string/number/boolean/bigint/null`→包成合法 UserMessage；**数组/函数/undefined→抛 TypeError** |
| `session/title-llm-request` | `data.messages` | 同上（单条消息同样包成数组） |
| `user/message` | `data` 本身 | 原语→UserMessage；合法对象原样 |
| `system/message`、`assistant/message`、`tool/result`、`developer/message` | `data.message` | 必须是消息对象；原语无法安全推断 role→抛 TypeError |
| 其余事件（`turn/start`、`session/end-seed`、`permission/preset` 等） | `data` 本身 | **必须是 JSON 对象**：原语/数组/null 在原 `append` 之前抛 TypeError（官方读取侧同样报 `requires an object`）；对象原样通过，其余字段不碰 |

合法 UserMessage 的形状与归一化产物：

    { id: randomUUID(), role: 'user', content: [{ type: 'text', text: String(v ?? '') }], source: { kind: 'user' } }

对象项校验（缺任一字段即拒绝，而不是写坏日志）：`id` 非空字符串、`role === 'user'`、
`content` 数组、`source.kind` 非空字符串。

**关键顺序**：所有校验/归一化都在调用原 `append` 之前完成；抛出的 TypeError 带
`Symbol.for('dsh-contract-guard.type-error')` 标记，便于上层区分「契约拒绝」与「核心自己的错误」。
兜底代码自身出错时**只降级、不阻断**：记 `degraded`，原样放行原参数。

数组批量形式同样处理：`session.append([[type, data, opts], ...])` 会逐项归一化；
任一坏项（如函数/数组项）在调用原 append 之前抛错，绝不写入。

### Layer B：通用参数守门（用户选择 B 范围）

对**已核实签名**的公开方法加参数类型校验。合法调用零改动（返回值、`this` 与原方法完全一致）；
非法参数在原方法执行前抛清晰 TypeError，并写事件日志。

| 方法 | 校验内容 | 依据 |
|---|---|---|
| `Agent.send(message, target, wakeup)` | message 必须是合法 UserMessage（复用 `missingMessageFields`：id/role=`user`/content 数组/source.kind）；target ∈ `next-turn`/`next-step`；wakeup 为 boolean | `dsh-agent-loop/lib/index.js:573` |
| `Agent.followup/steer/inject(input)` | input 必须是合法 UserMessage（与 `Session.append` 兜底共用同一套形状判定） | 同上 `:579-587` |
| `Agent.cancel(cause, options)` | options 必须是对象（cause 允许任意 AbortReason，不做限制） | 同上 `:588` |
| `AgentRegistry.get(id)` | id 非空字符串 | `dsh-agent/lib/index.js:720` |
| `AgentRegistry.list()` | 不接受参数 | 同上 `:727` |
| `AgentRegistry.currentInitiator()` | 不接受参数 | 同上 `:499` |
| `Session.append(type, data, ...opts)` | 见 Layer A（含批量） | `dsh-session/lib/index.js:1561` |
| `tools.register(definition)` | definition 为对象、name 非空字符串、description 若存在须为字符串 | 本机已安装插件的实际调用形状 |
| `commands.register(definition)` | name/description 非空、handler 为函数、input.hint 若存在须非空 | `dsh-commands/lib/index.js:149` 的 `normalizeDefinition` |

### Layer C：审计与修复（工具）

- `contract_guard_scan`：递归扫描 `<root>/<会话>/session.v4.jsonl.zstd`，默认 `root=~/.dsh/sessions`，
  默认最多 500 个文件；**默认只报告**。`repair:true` 时：
  1. 备份 `<file>.bak-contract-guard-<YYYYMMDD-HHmmss>`；
  2. **header 帧逐字节保留**，只把可安全归一化的原语包成 UserMessage（不猜）；
  3. 事件重压为一个带校验和的 zstd 帧；
  4. 临时文件 + `fsync` + 原子 `rename`；
  5. 修复后自检（重新解码 + 重扫），并把摘要写入 `~/.dsh/contract-guard/last-scan.json`。
- `contract_guard_status`：版本、`guard`（`guarded|degraded|disabled`）、降级原因、
  已包装原型数、各方法列表、归一化/拒绝/修复计数、最近扫描、事件日志路径，以及三份清单：
  `guardedMethods`（扁平已守门方法名）、`skippedMethods`（扁平未覆盖方法名）、
  `skipped`（未覆盖方法 + 原因）。

事件日志：`~/.dsh/contract-guard/events.jsonl`（超过 1 MB 轮转为 `.jsonl.1`）。
每条含 `time/version/kind/scope/event/字段/索引/值类型/调用栈前 5-6 帧`。
**日志失败绝不影响 append 主流程**（内部全 try/catch）。

---

## 3. 配置（cordis.patch.yml 中的 `config`）

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 关掉后不包装任何方法（`status` 显示 `disabled`） |
| `repairOnWrite` | `true` | `false` = 只审计不修改：仍校验并拒绝非法值，但不改写入内容 |
| `scanOnStart` | `true` | 启动后 8 秒做一次**只读**扫描，`unref` 定时器，不影响启动 |
| `logEvents` | `true` | 是否写事件日志 |
| `includeInPrompt` | `true` | 是否加系统提示短规则（order 43） |
| `stateDir` | `~/.dsh/contract-guard` | 事件日志与 `last-scan.json` 的位置 |
| `eventLogPath` | `<stateDir>/events.jsonl` | 单独指定事件日志 |
| `scanRoot` | `~/.dsh/sessions` | 默认扫描根 |
| `scanMaxFiles` | `500` | 默认单次扫描文件上限 |

---

## 4. 覆盖 / 未覆盖（未核实签名一律不盲包）

`contract_guard_status().skipped` 与下表一致：

| 未覆盖 | 原因 |
|---|---|
| `Session.commit` / `Session.publicationEntry` | 核心内部提交原语，未核实公开签名；公共落盘入口 `append` 已覆盖 |
| `AgentRegistry.register / enter / withInitiator / runWithInitiator` | Cordis 生命周期原语，返回的 effect disposer 身份被框架依赖，包装会改 teardown 顺序；参数由核心构造 |
| `Agent.runMaintenance / runTurn / wakeDriver / setPhase` | 内部驱动方法，包装会干扰状态机 |
| `SessionStore` / `SessionPreparation` 的 `create/fork/open` | 未在本机核心提取中核实完整公开签名 |
| `tools.unregister` / `commands.unregister` | 卸载必须与注册返回的 disposer 完全对应，包装会破坏 identity |
| `ctx.on / ctx.emit / ctx.effect` | Cordis 框架方法，不是 DSH 公开契约，改包会影响所有插件 |

安全护栏：只包装真正的类原型；若拿到的「原型」是 `Object.prototype`/`Function.prototype`
（说明核心形状已变），直接拒绝并在 `status` 里降级，绝不污染全局。

---

## 5. 安装

    plugin_manager install_bundle target=contract-guard/bundle

安装前自检：

    <node> --check contract-guard/bundle/index.js
    <node> --test contract-guard/bundle/test/guard.test.mjs

热重载（本机实测方式）：`plugin_manager set_plugin target=include:dsh-contract-guard enabled=false`
再 `enabled=true`；连续改代码建议 `remove_bundle @local/dsh-contract-guard` + `install_bundle`。

---

## 6. 自验记录（2026-12-03 本机实测）

- `node --check index.js`：通过（exit 0）
- `node --test test/guard.test.mjs`：**30 tests / 30 pass / 0 fail**
  - DESIGN `4 七项：归一化、合法对象原样、缺字段拒绝、数组/函数提前拒绝、
    假 Session 只包一次、fixture 扫描-修复-再扫描、status 形状
  - 第 2 轮补强：单条消息对象包成数组（1c/1d）、非消息事件 data 非对象提前拒绝（3c）、
    `guardedMethods`/`skippedMethods` 字段（7）、`messageArgument` 复用 UserMessage 形状 +
    bugfix-guard `userMessage` 真实形状回归（B5）
  - 另加：B 范围四个方法的守门、事件日志、日志失败不影响 append、degraded 降级与恢复、
    apply 覆盖已有/新建 agent、`scan` 递归与 `maxFiles`
- **官方校验 worker 端到端**（复制真实会话 `session-ccc18669…`，注入一条坏
  `agent/inbox/spliced`）：
  - 坏文件：`{"worker":{"ok":false,"message":"agent/inbox/spliced requires message objects"}}`
  - 经本插件 `repairSessionFile` 修复后：`{"worker":{"ok":true,"result":{...}}}`
  - 自检：`corrupt 0`，`seq` 连续，header 帧逐字节保留，备份文件已生成
- **官方 worker 回归（第 2 轮）**，均基于真实会话 header + 连续 seq：
  - `inserted` 是**单个合法消息对象**（非数组）：修复前 `ok:false "agent/inbox/spliced requires message array"`；
    经 `repairSessionFile` 包成数组后 `ok:true`，自检 `corrupt 0`，备份已生成
  - `turn/start` 的 `data` 是字符串：官方 worker `ok:false "turn/start requires an object"`；
    插件把该项标 `unrepairable`（`repaired 0`、不生成备份、不改文件）——不猜、不伪装修好

---

## 7. 边界与风险

- 这是**运行时补丁**：依赖 `Session.prototype.append`、`Agent.send/followup/steer/inject/cancel`、
  `AgentRegistry.get/list/currentInitiator`、`tools.register`、`commands.register` 仍存在。
  核心升级后若形状变化，插件自动降级为 `degraded`（只审计、不拦截），并在 status 里标明原因，
  **不会让 DSH 启动失败**。
- 归一化会把原语变成「用户消息」并记入日志，语义上是**兜底而不是修复调用方**；
  插件/命令仍应自己构造合规 UserMessage。
- 修复会改变文件帧边界（多帧合并为一帧），与上次事故修复做法一致；官方 worker 校验通过。
- **不自动修复历史日志**：默认只扫描；修复必须显式 `repair:true`。
- `tools.register` 的完整定义形状未在本机核心提取中核实，因此只校验「对象 + name + description」，
  其余字段原样放行，避免误伤现有插件。
